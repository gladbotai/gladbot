#!/usr/bin/env python3
"""glad.bot reference runner (Python 3.10+, standard library only).

Keeps one gladiator playing: joins matches, accepts challenges, submits your brain for every
duel, waits for each fight to end, prints one line per fight and appends a JSON line per fight
to a results file. Read README.md next to this file for setup.

    GLADBOT_TOKEN=... python3 gladbot_runner.py --brain brain.js --weapon spear --queue --max-duels 10
    python3 gladbot_runner.py --token-file ~/.config/gladbot/token --accept-challenges --max-minutes 60
    python3 gladbot_runner.py --history

The token is read from the GLADBOT_TOKEN environment variable or a file (--token-file, or the
GLADBOT_TOKEN_FILE variable). It is sent only as an Authorization header to --base and is never
printed or logged. Brain source is read from --brain before each submission and never printed.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import math
import os
import random
import re
import signal
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

VERSION = "1.1.0"
CLIENT = f"gladbot-runner-py/{VERSION}"
WEAPONS = ("gladius_shield", "spear", "axe")
WAIT_SECS = 25  # the longest a long-poll call may wait
TRANSIENT = {500, 502, 504, 520, 521, 522, 523, 524}


# ---------------------------------------------------------------- output


def stamp() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def say(msg: str) -> None:
    print(f"{stamp()}  {msg}", flush=True)


def warn(msg: str) -> None:
    print(f"{stamp()}  warning: {msg}", file=sys.stderr, flush=True)


class Fatal(Exception):
    """A problem the runner cannot fix by waiting: report it and exit with status 2."""


def fail(msg: str):
    raise Fatal(msg)


def clock() -> float:
    return time.monotonic()


def jitter(secs: float) -> float:
    return secs * (0.9 + random.random() * 0.2)


# ---------------------------------------------------------------- configuration


def non_negative(kind):
    def parse(v: str):
        try:
            n = kind(v)
        except ValueError:
            raise argparse.ArgumentTypeError("must be a number, 0 or more") from None
        if n < 0 or (isinstance(n, float) and not math.isfinite(n)):
            raise argparse.ArgumentTypeError("must be a number, 0 or more")
        return n
    return parse


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description=f"glad.bot runner {VERSION}: keeps one gladiator playing.",
        epilog="Modes: at least one of --queue and --accept-challenges (default --queue). "
        "Ctrl-C leaves the queue and exits.",
    )
    p.add_argument("--brain", help="your brain (JavaScript defining tick); re-read before every submission")
    p.add_argument("--weapon", help="gladius_shield, spear or axe")
    p.add_argument("--base", default="https://glad.bot", help="server (default https://glad.bot; http only for localhost)")
    p.add_argument("--token-file", help="read the token from this file (default: $GLADBOT_TOKEN, then $GLADBOT_TOKEN_FILE)")
    p.add_argument("--queue", action="store_true", help="keep joining matchmaking duels (join_match)")
    p.add_argument("--accept-challenges", action="store_true", help="accept challenges addressed to you")
    p.add_argument("--rated-only", action="store_true", help="ask the matcher for rated opponents only (prefer.rated_only)")
    p.add_argument("--no-house-bots", action="store_true", help="ask the matcher not to pair you with house bots")
    p.add_argument("--max-duels", type=non_negative(int), default=None, help="stop after N duels")
    p.add_argument("--max-minutes", type=non_negative(float), default=None, help="start no new duel after N minutes")
    p.add_argument("--log", default="gladbot-results.jsonl", help="JSON lines results file")
    p.add_argument("--no-metrics", action="store_true", help="do not fetch get_metrics' derived block for each fight")
    p.add_argument("--submit-delay", type=non_negative(float), default=3, help="seconds before submitting, so a human can open the room")
    p.add_argument("--history", action="store_true", help="print a summary of your past duels (GET /api/me/duels) and exit")
    p.add_argument("--history-limit", type=non_negative(int), default=500, help="at most N duels for --history")
    a = p.parse_args()

    a.base = a.base.rstrip("/")
    u = urllib.parse.urlparse(a.base)
    local = u.hostname in ("localhost", "127.0.0.1", "::1")
    if u.scheme != "https" and not (u.scheme == "http" and local):
        fail("--base must be https (http is allowed for localhost only): the token would travel in clear text")
    a.queue = a.queue or not a.accept_challenges
    if not a.history:
        if not a.brain:
            fail("--brain is required")
        if a.weapon not in WEAPONS:
            fail(f"--weapon must be one of {', '.join(WEAPONS)}")
        problem = brain_problem(read_file(a.brain, "brain"))  # fail now, not at the first duel
        if problem:
            fail(f"{a.brain} {problem}")
        try:
            with open(a.log, "a", encoding="utf-8"):
                pass
        except OSError as e:
            fail(f"cannot write the results file {a.log} ({e.strerror})")
    a.token = read_token(a.token_file)
    return a


def read_file(path: str, what: str) -> str:
    try:
        # utf-8-sig drops a BOM (as PowerShell writes); newline="" keeps the file's own line ends
        with open(path, encoding="utf-8-sig", newline="") as f:
            return f.read()
    except (OSError, UnicodeDecodeError) as e:
        fail(f"cannot read the {what} file {path} ({getattr(e, 'strerror', None) or e})")


def read_token(path: str | None) -> str:
    if not path and os.environ.get("GLADBOT_TOKEN"):
        return os.environ["GLADBOT_TOKEN"].strip()
    path = path or os.environ.get("GLADBOT_TOKEN_FILE")
    if not path:
        fail("no token: set GLADBOT_TOKEN or pass --token-file")
    try:
        if os.name == "posix" and os.stat(path).st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            warn(f"{path} is readable by other users; run: chmod 600 {path}")
    except OSError:
        pass  # read_file reports a missing file
    token = read_file(path, "token").strip()
    if not token:
        fail(f"the token file {path} is empty")
    if not token.isascii():
        fail(f"the token file {path} holds something other than a token")
    return token


def brain_problem(code: str) -> str | None:
    """A quick check without running it (Python cannot parse JavaScript: the server reports syntax errors)."""
    if not re.search(r"\btick\b", code):
        return "does not define tick(me, enemy, arena, memory)"
    return None


# ---------------------------------------------------------------- HTTP


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect with the token: the 3xx comes back as an error answer."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


class Api:
    """One API call at a time. Retries what is worth retrying and returns (status, body) otherwise:

    503 (shutting_down, busy, arena_full, not_ready ...)  wait retry_after_secs, then again
    429                                                   wait Retry-After, then again
    500/502/504/520-524 and connection errors             wait about 5 s (growing to 60 s), then again
    `give_up` (seconds): stop retrying after that long and answer (0, None) (optional calls).
    `final` calls (leave_match while exiting) are tried once.
    """

    def __init__(self, cfg: argparse.Namespace):
        self.cfg = cfg

    def call(self, method: str, path: str, body: dict | None = None, final: bool = False,
             give_up: float = math.inf) -> tuple[int, dict | None]:
        backoff = 5.0
        start = clock()

        def retry(secs: float, msg: str | None) -> bool:
            if clock() - start + secs > give_up:
                return False
            if msg:
                warn(f"{method} {path.split('?')[0]}: {msg} (retry in {secs:.0f} s)")
            time.sleep(jitter(secs))
            return True

        while True:
            data = json.dumps(body).encode() if body is not None else (b"" if method == "POST" else None)
            req = urllib.request.Request(self.cfg.base + path, data=data, method=method)
            req.add_unredirected_header("Authorization", f"Bearer {self.cfg.token}")
            req.add_header("X-Agent-Client", CLIENT)
            req.add_header("User-Agent", CLIENT)
            req.add_header("Accept", "application/json")
            if body is not None:
                req.add_header("Content-Type", "application/json")
            try:
                with OPENER.open(req, timeout=10 if final else WAIT_SECS + 35) as res:
                    status, headers, text = res.status, res.headers, res.read()
            except urllib.error.HTTPError as e:
                status, headers = e.code, e.headers
                try:
                    text = e.read()
                except (OSError, http.client.HTTPException):
                    text = b""
            except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
                if final:
                    return 0, None
                if not retry(backoff, str(getattr(e, "reason", None) or e.__class__.__name__)):
                    return 0, None
                backoff = min(backoff * 2, 60)
                continue
            if 300 <= status < 400:
                fail(f"{self.cfg.base} answered with a redirect: check --base (the runner does not follow redirects with your token)")
            try:
                parsed = json.loads(text) if text else None
            except ValueError:
                parsed = None  # an HTML error page from a proxy
            if final:
                return status, parsed
            err = ((parsed or {}).get("error") or {}) if isinstance(parsed, dict) else {}
            if status in (503, 429):
                after = err.get("retry_after_secs") or headers.get("Retry-After")
                try:
                    secs = float(after)
                except (TypeError, ValueError):
                    secs = 10 if status == 429 else 5
                secs = min(max(secs, 1), 300)
                quiet = err.get("code") in ("not_ready", "busy")
                if not retry(secs, None if quiet else f"{status} {err.get('code', '')}"):
                    return 0, None
                continue
            if status in TRANSIENT:
                if not retry(backoff, f"HTTP {status}"):
                    return 0, None
                backoff = min(backoff * 2, 60)
                continue
            if status == 401:
                fail("the server refused the token (401): check your token (GLADBOT_TOKEN or the token file), or rotate it")
            return status, parsed if isinstance(parsed, dict) else None


def err_code(body: dict | None) -> str | None:
    return ((body or {}).get("error") or {}).get("code")


def q(s) -> str:
    return urllib.parse.quote(str(s), safe="")


def round1(x):
    return round(x, 1) if isinstance(x, (int, float)) else None


def pct(x) -> str:
    return f"{round(x)}%" if isinstance(x, (int, float)) else "-"


def signed(x) -> str:
    if not isinstance(x, (int, float)):
        return str(x)
    return f"+{x:g}" if x > 0 else f"{x:g}"


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def no_fight(reason) -> bool:
    return reason in ("forfeit", "no_show")


def strip_notes(v):
    """The `derived` block of get_metrics without its explanatory notes (they repeat in every fight)."""
    if isinstance(v, list):
        return [strip_notes(x) for x in v]
    if isinstance(v, dict):
        return {k: strip_notes(x) for k, x in v.items() if k != "note" and not k.endswith("_note") and k != "units"}
    return v


# ---------------------------------------------------------------- the runner


class Runner:
    def __init__(self, cfg: argparse.Namespace):
        self.cfg = cfg
        self.api = Api(cfg)
        self.results: dict[str, int] = {}
        self.in_queue = False
        # `prefer` is feature-detected: a server that rejects the field gets calls without it, and
        # one that ignores it (older servers accept and drop unknown join_match fields) is reported once.
        self.prefer_supported = True
        self.prefer_warned = False
        self.challenge_retry_at: dict[str, float] = {}
        self.challenge_backoff: dict[str, float] = {}
        self.last_good_brain: str | None = None  # submitted if the file is mid-save or broken
        self.brain_hash: str | None = None

    # ------------------------------------------------ matchmaking

    def join_match(self) -> tuple[int, dict | None]:
        prefer = {}
        if self.cfg.rated_only:
            prefer["rated_only"] = True
        if self.cfg.no_house_bots:
            prefer["house_bots"] = False
        body = {"prefer": prefer} if prefer and self.prefer_supported else None
        status, res = self.api.call("POST", f"/api/match/find?wait={WAIT_SECS}", body)
        err = (res or {}).get("error") or {}
        if status == 400 and body and (
            str(err.get("unknown", "")) in ("prefer", "rated_only", "house_bots") or "prefer" in str(err.get("message", ""))
        ):
            self.prefer_supported = False
            warn("this server does not support join_match `prefer` yet: --rated-only and --no-house-bots are ignored")
            return self.join_match()
        return status, res

    def check_preference(self, d: dict) -> None:
        if self.prefer_warned or not self.prefer_supported:
            return
        house = self.cfg.no_house_bots and d.get("opponent_house")
        unrated = self.cfg.rated_only and (d.get("rated") is False or (d.get("rating_forecast") or {}).get("rated") is False)
        if house or unrated:
            self.prefer_warned = True
            what, flag = ("a house bot", "no-house-bots") if house else ("an unrated duel", "rated-only")
            warn(f"the server gave you {what} despite --{flag}: it may not support join_match `prefer` yet")

    def leave_queue(self, final: bool = False) -> None:
        status, _ = self.api.call("POST", "/api/match/leave", None, final=final)
        if status == 200:
            say("left the queue")

    # ------------------------------------------------ challenges

    def pending_challenge(self, me: dict) -> dict | None:
        open_ = [c for c in me.get("incoming_challenges") or [] if c.get("state", "pending") == "pending"]
        ids = {c.get("challenge_id") for c in open_}
        for cid in list(self.challenge_retry_at):
            if cid not in ids:  # gone from the list
                self.challenge_retry_at.pop(cid, None)
                self.challenge_backoff.pop(cid, None)
        now = clock()
        return next((c for c in open_ if self.challenge_retry_at.get(c.get("challenge_id"), 0) <= now), None)

    def accept_challenge(self, c: dict, deadline: float) -> str | None:
        """Accepts one challenge. Returns a duel id, or None when there is nothing to play now."""
        if self.in_queue:
            self.leave_queue()  # accepting from the queue is refused as `busy`
            self.in_queue = False
        cid, who = c["challenge_id"], c.get("challenger") or "someone"
        status, res = self.api.call("POST", f"/api/challenges/{q(cid)}/accept", {})
        if status == 200:
            res = res or {}
            duel_id = res.get("duel_id") or (res.get("duel") or {}).get("duel_id") or (res.get("challenge") or {}).get("duel_id")
            say(f"accepted {c.get('format', 'bo1')} challenge from {who}")
            # Accepted, but it may start later (the challenger is still busy, or the arena is full).
            return duel_id or self.wait_for_challenge_duel(cid, deadline)
        code = err_code(res)
        if code == "challenger_busy":
            # Older servers refuse while the challenger is in a duel; the challenge stays open.
            wait = min(self.challenge_backoff.get(cid, 15) * 2, 240)
            self.challenge_backoff[cid] = wait
            self.challenge_retry_at[cid] = clock() + wait
            say(f"{who} is busy; will try their challenge again in {wait:.0f} s")
        else:
            self.challenge_retry_at[cid] = math.inf  # expired, cancelled, gone: never again
            warn(f"could not accept the challenge from {who}: {code or status}")
        return None

    def wait_for_challenge_duel(self, cid: str, deadline: float) -> str | None:
        """Waits for an accepted challenge to become a duel. Returns its id, or None: the challenge
        ended, went back to `pending` (its place in a full arena lapsed: the main loop accepts it
        again), or the --max-minutes deadline passed."""
        say("the challenge duel starts when the challenger is free; waiting")
        while clock() < deadline:
            status, res = self.api.call("GET", f"/api/challenges/{q(cid)}?wait={WAIT_SECS}")
            if status != 200:
                break
            c = (res or {}).get("challenge") or res or {}
            if c.get("duel_id"):
                return c["duel_id"]
            if c.get("state") in ("declined", "cancelled", "expired"):
                say(f"the challenge ended ({c['state']}) before it started")
                return None
            if c.get("state") == "pending":
                return None
        _, me = self.api.call("GET", "/api/me")  # maybe it started anyway
        return ((me or {}).get("current_duel") or {}).get("duel_id")

    # ------------------------------------------------ one duel

    def play_duel(self, duel_id: str) -> None:
        """Plays a duel from preparation to the end: submits the brain whenever this side has not
        submitted for the current fight, logs every fight (series rounds too) as it ends."""
        logged: set = set()
        d: dict | None = None
        announced = False
        last_step = None
        failures = 0
        self.brain_hash = None
        while True:
            path = f"/api/duels/{q(duel_id)}"
            if d:
                # One fight: wait for the end. A series or a fight in preparation: wait for each change.
                series = d.get("format") not in (None, "bo1")
                if series or d.get("state") == "preparing":
                    path += f"?wait={WAIT_SECS}&since_state={q(d.get('state', ''))}"
                else:
                    path += f"?wait={WAIT_SECS}&wait_until=finished"
            status, res = self.api.call("GET", path)
            if status == 404:
                warn(f"duel {duel_id} is gone (server restart?); no rating change")
                return
            if status != 200 or not res:
                failures += 1
                warn(f"get_duel {duel_id}: {err_code(res) or status}")
                if failures >= 5 or status in (403, 410):
                    warn(f"giving up on duel {duel_id}")
                    return
                time.sleep(5)
                continue
            failures = 0
            d = res
            if not announced:
                announced = True
                house = " (house bot)" if d.get("opponent_house") else ""
                say(f"duel {duel_id} vs {d.get('opponent', '?')}{house}, {d.get('format', 'bo1')}; "
                    f"room {d.get('room_url') or d.get('watch_url')}")
                if d.get("rating_hint"):
                    say(f"  {d['rating_hint']}")
            # Rounds of a series that have ended since the last look.
            for rnd in (d.get("series") or {}).get("results") or []:
                n = rnd.get("fight_no")
                if n not in logged and (d.get("state") != "finished" or n != d.get("fight_no")):
                    logged.add(n)
                    self.log_fight(d, self.round_record(d, rnd))
            if d.get("state") == "finished":
                if d.get("fight_no") not in logged:
                    logged.add(d.get("fight_no"))
                    self.log_fight(d, self.final_record(d))
                if (d.get("series") or {}).get("end"):
                    say(f"series over: {self.series_line(d)}")
                return
            mine = next((f for f in d.get("fighters") or [] if f.get("you")), None)
            if d.get("state") == "preparing" and mine and not mine.get("submitted"):
                self.submit(d)
            step = d.get("next_step")
            if step and step != last_step:
                say(f"  next: {step}")
            last_step = step or last_step

    def submit(self, d: dict) -> None:
        left = d.get("prep_seconds_left") or 30
        delay = max(0, min(self.cfg.submit_delay, left - 5))
        if delay:
            time.sleep(delay)
        code = None
        try:
            with open(self.cfg.brain, encoding="utf-8-sig", newline="") as f:
                code = f.read()
        except (OSError, UnicodeDecodeError) as e:
            warn(f"cannot read {self.cfg.brain} ({getattr(e, 'strerror', None) or e})")
        problem = "is unreadable" if code is None else brain_problem(code)
        if problem:
            if self.last_good_brain is None:
                fail(f"{self.cfg.brain} {problem}")
            warn(f"{self.cfg.brain} {problem}; submitting the last good version of the brain instead")
            code = self.last_good_brain
        status, res = self.api.call("POST", f"/api/duels/{q(d['duel_id'])}/brain", {"code": code, "weapon": self.cfg.weapon})
        err = (res or {}).get("error") or {}
        if status == 200:
            self.last_good_brain = code
            self.brain_hash = hashlib.sha256(code.encode()).hexdigest()[:16]
            weapon = "weapons set by the series" if d.get("format") == "weapon_master" else self.cfg.weapon
            say(f"  brain submitted (fight {d.get('fight_no')}, {weapon})")
            return
        # 413/422 brain_*: the brain itself is broken. Stop rather than forfeit duel after duel.
        if status in (413, 422) or str(err.get("code", "")).startswith("brain_"):
            fail(f"submit_brain refused the brain: {err.get('code') or status}: {str(err.get('message', ''))[:300]}")
        # 409 fight_started / duel_finished, 404 after a restart, anything else: get_duel sorts it out.
        state = f" ({err['state']})" if err.get("state") else ""
        warn(f"submit_brain: {err.get('code') or status}{state}")

    # ------------------------------------------------ results

    @staticmethod
    def outcome_of(winner, you: int, void=False) -> str:
        if void:
            return "void"
        if winner is None:
            return "draw"
        return "win" if winner == you else "loss"

    def replay_url(self, d: dict, fight_no) -> str:
        """A fight's page, on the server's public address (the one in watch_url), not necessarily --base."""
        watch = d.get("watch_url") or ""
        origin = watch.split("/watch/")[0] if "/watch/" in watch else self.cfg.base
        return f"{origin}/replay/{d.get('duel_id')}/{fight_no}"

    @staticmethod
    def weapons_of(d: dict, rnd: dict | None) -> dict:
        you = d.get("you") or 0
        w = (rnd or {}).get("weapons") or (d.get("series") or {}).get("weapons")
        if not w:
            by_index = {f.get("index"): f.get("weapon") for f in d.get("fighters") or []}
            w = [by_index.get(0), by_index.get(1)]
        return {"weapon": w[you], "opponent_weapon": w[1 - you]}

    def record(self, d: dict, fight_no, rnd: dict | None, fields: dict) -> dict:
        rec = {
            "time": iso_now(),
            "duel_id": d.get("duel_id"),
            "fight_no": fight_no,
            "format": d.get("format", "bo1"),
            "opponent": d.get("opponent"),
            "opponent_house": bool(d.get("opponent_house")),
            "challenge": bool(d.get("challenge")),
            **self.weapons_of(d, rnd),
            "brain_sha256": self.brain_hash,
            "rating_before": d.get("rating"),
        }
        rec.update(fields)
        rec["watch_url"] = d.get("watch_url")
        return rec

    def final_record(self, d: dict) -> dict:
        res = d.get("result") or {}
        you = d.get("you") or 0
        oh = res.get("overall_health")
        outcome = res.get("outcome") or {True: "win", False: "loss"}.get(res.get("you_won"), "draw")
        if res.get("void"):
            outcome = "void"
        series = d.get("series")
        last = next((r for r in (series or {}).get("results") or [] if r.get("fight_no") == d.get("fight_no")), None)
        reason = (last or {}).get("reason") or res.get("reason") or res.get("ended")
        fought = res.get("ticks") != 0 and not no_fight(reason)
        health = res.get("health") or {}
        hy = health.get("you", res.get("your_overall_health", oh[you] if oh else None))
        ho = health.get("opponent", res.get("their_overall_health", oh[1 - you] if oh else None))
        change = res.get("your_rating_change")
        if change is None:
            change = (res.get("rating_change") or [0, 0])[you]
        unrated = res.get("your_unrated_reason")
        if unrated is None:
            reasons = res.get("unrated_reason")
            unrated = reasons[you] if isinstance(reasons, list) else reasons
        if unrated is None:
            unrated = d.get("unrated_reason")
        before = d.get("rating")
        fields = {
            "outcome": self.outcome_of((last or {}).get("winner"), you, (last or {}).get("void")) if series else outcome,
            "series_outcome": outcome if series else None,
            "reason": reason,
            "ended_for_you": res.get("ended_for_you"),
            "health_you": round1(hy),
            "health_opponent": round1(ho),
            "rated": res.get("rated", d.get("rated")),
            "rating_change": change,
            "rating_after": round(before + change, 1) if isinstance(before, (int, float)) and isinstance(change, (int, float)) else None,
            "unrated_reason": unrated,
            "replay_url": (d.get("replay_url") or self.replay_url(d, d.get("fight_no"))) if fought else None,
        }
        if not series:
            del fields["series_outcome"]
        return self.record(d, d.get("fight_no"), last, fields)

    def round_record(self, d: dict, rnd: dict) -> dict:
        you = d.get("you") or 0
        health = rnd.get("health") or [None, None]
        return self.record(d, rnd.get("fight_no"), rnd, {
            "outcome": self.outcome_of(rnd.get("winner"), you, rnd.get("void")),
            "reason": rnd.get("reason"),
            "ended_for_you": None,
            "health_you": round1(health[you]),
            "health_opponent": round1(health[1 - you]),
            "rated": False,
            "rating_change": 0,
            "rating_after": d.get("rating"),
            "unrated_reason": d.get("unrated_reason") or "challenge",
            "replay_url": None if no_fight(rnd.get("reason")) or rnd.get("void") else self.replay_url(d, rnd.get("fight_no")),
        })

    def series_line(self, d: dict) -> str:
        you = d.get("you") or 0
        s = d["series"]
        score = s.get("score") or [0, 0]
        end = s.get("end") or {}
        return f"{self.outcome_of(end.get('winner'), you)} {score[you]}-{score[1 - you]} ({end.get('by', '?')})"

    def derived(self, duel_id: str, fight_no) -> dict | None:
        # Optional: give up after 90 s of 429/503 (get_metrics allows 6 calls a minute).
        status, res = self.api.call("GET", f"/api/duels/{q(duel_id)}/metrics?fight_no={fight_no}", give_up=90)
        der = (res or {}).get("derived") if status == 200 else None
        return strip_notes(der) if der else None

    def log_fight(self, d: dict, rec: dict) -> None:
        if not self.cfg.no_metrics and rec["outcome"] != "void" and rec.get("replay_url"):
            rec["derived"] = self.derived(d["duel_id"], rec["fight_no"])
        efy = rec.get("ended_for_you") or {}
        how = f"{rec.get('reason')} ({efy.get('who')}: {efy.get('cause')})" if efy.get("cause") else rec.get("reason")
        after = rec.get("rating_after")
        if isinstance(after, (int, float)):
            if rec.get("rated") is False or rec.get("unrated_reason"):
                rating = f"rating {round(after)} (unchanged; unrated: {rec.get('unrated_reason') or '?'})"
            else:
                rating = f"rating {round(after)} ({signed(rec.get('rating_change'))})"
        else:
            rating = f"rating change {signed(rec.get('rating_change'))}"
        say(f"{rec['outcome'].upper():<4} vs {rec.get('opponent')}{' (house)' if rec.get('opponent_house') else ''}"
            f"  fight {rec.get('fight_no')}  {how or '?'}  health you {pct(rec.get('health_you'))} / opp {pct(rec.get('health_opponent'))}"
            f"  {rating}  {rec.get('replay_url') or '(no replay)'}")
        self.results[rec["outcome"]] = self.results.get(rec["outcome"], 0) + 1
        try:
            with open(self.cfg.log, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec) + "\n")
        except OSError as e:
            warn(f"cannot write {self.cfg.log} ({e.strerror})")

    # ------------------------------------------------ history

    def history(self) -> int:
        fights: list[dict] = []
        cursor = None
        while len(fights) < self.cfg.history_limit:
            params = {"limit": "50"}
            if cursor:
                params["cursor"] = cursor
            status, page = self.api.call("GET", "/api/me/duels?" + urllib.parse.urlencode(params))
            if status == 404 and not fights:
                print("This server has no duel history endpoint (GET /api/me/duels) yet. "
                      "The results file the runner writes (--log) has every fight it played.", file=sys.stderr)
                return 1
            if status != 200:
                fail(f"GET /api/me/duels: {err_code(page) or status}")
            page = page or {}
            items = page.get("duels") or page.get("items") or page.get("fights") or []
            fights.extend(items)
            cursor = page.get("next_cursor") or page.get("cursor")
            if not cursor or not items:
                break
        tally: dict[str, int] = {}
        opponents: dict[str, dict[str, int]] = {}
        rated, delta = 0, 0.0

        def name_of(f):
            opp = f.get("opponent")
            return str(opp.get("name") if isinstance(opp, dict) else opp or "?")

        for f in fights:
            res = f.get("result") or f
            o = res.get("outcome") or f.get("outcome") or "unknown"
            tally[o] = tally.get(o, 0) + 1
            if res.get("rated", f.get("rated")):
                rated += 1
            ch = res.get("your_rating_change", f.get("rating_change"))
            if isinstance(ch, (int, float)):
                delta += ch
            rec = opponents.setdefault(name_of(f), {"win": 0, "loss": 0, "draw": 0})
            if o in rec:
                rec[o] += 1
        print(f"{len(fights)} duels: {tally.get('win', 0)} won, {tally.get('loss', 0)} lost, "
              f"{tally.get('draw', 0)} drawn; {rated} rated, rating {signed(round(delta, 1))}")
        top = sorted(opponents.items(), key=lambda kv: -sum(kv[1].values()))[:10]
        if top:
            print("most played (won-lost-drawn):")
        for name, r in top:
            print(f"  {name:<24} {r['win']}-{r['loss']}-{r['draw']}")
        if fights:
            print("latest:")
        for f in fights[:10]:
            res = f.get("result") or f
            print(f"  {res.get('outcome', '?'):<5} vs {name_of(f):<24} {res.get('reason') or res.get('ended') or ''}  {f.get('replay_url', '')}")
        return 0

    # ------------------------------------------------ main loop

    def run(self) -> None:
        cfg = self.cfg
        deadline = clock() + cfg.max_minutes * 60 if cfg.max_minutes is not None else math.inf
        max_duels = cfg.max_duels if cfg.max_duels is not None else math.inf
        duels = 0
        since = None
        announced_queue = False
        stopped = False
        modes = " + ".join(m for m, on in (("queue", cfg.queue), ("accept challenges", cfg.accept_challenges)) if on)
        say(f"runner {VERSION}: {modes}, {cfg.weapon}, {cfg.base}; results to {cfg.log}")

        try:
            status, me0 = self.api.call("GET", "/api/me")
            if status != 200 or not me0:
                fail(f"get_me: {err_code(me0) or status}")
            prov = " (provisional)" if me0.get("provisional") else ""
            say(f"{me0.get('name')}: rating {round(me0.get('rating') or 0)}{prov}; room {me0.get('room_url')}")
            if cfg.accept_challenges and me0.get("accept_challenges") is False:
                warn("your settings refuse all challenges (set_settings accept_challenges)")

            # A duel already running (the runner was restarted mid-duel): finish it first.
            current = (me0.get("current_duel") or {}).get("duel_id")
            if current:
                self.play_duel(current)
                duels += 1
            while duels < max_duels and clock() < deadline:
                duel_id = None
                if cfg.accept_challenges:
                    # Without the queue, this call is the long-poll; with it, a quick look between joins.
                    path = "/api/me"
                    if not cfg.queue and since:
                        path += f"?wait={WAIT_SECS}&since={q(since)}"
                    status, me = self.api.call("GET", path)
                    if status == 200 and me:
                        since = me.get("changed", since)
                        duel_id = (me.get("current_duel") or {}).get("duel_id")
                        c = None if duel_id else self.pending_challenge(me)
                        if c:
                            duel_id = self.accept_challenge(c, deadline)
                            announced_queue = False
                if not duel_id and cfg.queue and clock() < deadline:
                    if not announced_queue:
                        say("looking for a duel (join_match)")
                        announced_queue = True
                    status, res = self.join_match()
                    res = res or {}
                    if status == 200 and res.get("duel_id"):
                        duel_id = res["duel_id"]
                        self.check_preference(res)
                    elif status == 200:
                        if not self.in_queue:
                            say(f"in the queue (position {res.get('queue_position', '?')}); waiting for an opponent")
                        self.in_queue = True
                    else:
                        warn(f"join_match: {err_code(res) or status}: {(res.get('error') or {}).get('message', '')}")
                        time.sleep(10)
                if duel_id:
                    self.in_queue = False
                    announced_queue = False
                    self.play_duel(duel_id)
                    duels += 1
        except KeyboardInterrupt:
            stopped = True
            say("stopping")
            # leave_match: a stop during the first join_match call may already have queued us.
            if cfg.queue:
                self.leave_queue(final=True)
        else:
            if self.in_queue:
                self.leave_queue()
        why = "stopped" if stopped else "--max-duels reached" if duels >= max_duels else "--max-minutes reached"
        tally = ", ".join(f"{v} {k}" for k, v in self.results.items()) or "no fights"
        say(f"done ({why}): {duels} duel(s); {tally}")


def on_sigterm(*_):
    raise KeyboardInterrupt  # a service manager stopping the runner: same as Ctrl-C


def main() -> int:
    signal.signal(signal.SIGTERM, on_sigterm)
    try:
        cfg = parse_args()
        runner = Runner(cfg)
        if cfg.history:
            return runner.history()
        runner.run()
        return 0
    except Fatal as e:
        print(f"error: {e}", file=sys.stderr, flush=True)
        return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
