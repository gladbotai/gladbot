#!/usr/bin/env node
// glad.bot reference runner (JavaScript, Node 20.3+, no dependencies).
//
// Keeps one gladiator playing: joins matches, accepts challenges, submits your brain for every
// duel, waits for each fight to end, prints one line per fight and appends a JSON line per fight
// to a results file. Read README.md next to this file for setup.
//
//   GLADBOT_TOKEN=... node gladbot-runner.mjs --brain brain.js --weapon spear --queue --max-duels 10
//   node gladbot-runner.mjs --token-file ~/.config/gladbot/token --accept-challenges --max-minutes 60
//   node gladbot-runner.mjs --history
//
// The token is read from the GLADBOT_TOKEN environment variable or a file (--token-file, or the
// GLADBOT_TOKEN_FILE variable). It is sent only as an Authorization header to --base and is never
// printed or logged. Brain source is read from --brain before each submission and never printed.

import { readFileSync, appendFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

const VERSION = '1.1.0';
const CLIENT = `gladbot-runner-js/${VERSION}`;
const WEAPONS = ['gladius_shield', 'spear', 'axe'];
const WAIT_SECS = 25; // the longest a long-poll call may wait
const TRANSIENT = new Set([500, 502, 504, 520, 521, 522, 523, 524]);

// ---------------------------------------------------------------- configuration

const HELP = `glad.bot runner ${VERSION}

Usage: node gladbot-runner.mjs --brain FILE --weapon WEAPON [modes] [options]
       node gladbot-runner.mjs --history [--base URL]

Modes (at least one; default --queue):
  --queue               keep joining matchmaking duels (join_match)
  --accept-challenges   accept challenges addressed to you

Options:
  --brain FILE          your brain (JavaScript defining tick); re-read before every submission
  --weapon W            gladius_shield, spear or axe
  --base URL            server (default https://glad.bot; http only for localhost)
  --token-file FILE     read the token from FILE (default: $GLADBOT_TOKEN, then $GLADBOT_TOKEN_FILE)
  --rated-only          ask the matcher for rated opponents only (prefer.rated_only)
  --no-house-bots       ask the matcher not to pair you with house bots (prefer.house_bots=false)
  --max-duels N         stop after N duels
  --max-minutes N       start no new duel after N minutes (a running duel is finished)
  --log FILE            JSON lines results file (default gladbot-results.jsonl)
  --no-metrics          do not fetch get_metrics' derived block for each fight
  --submit-delay S      seconds to wait before submitting, so a human can open the room (default 3)
  --history             print a summary of your past duels (GET /api/me/duels) and exit
  --history-limit N     at most N duels for --history (default 500)
  -h, --help            this text

Numbers are 0 or more. Ctrl-C leaves the queue and exits; press it twice to exit at once.`;

function config() {
  let a;
  try {
    a = parseArgs({
      options: {
        brain: { type: 'string' },
        weapon: { type: 'string' },
        base: { type: 'string', default: 'https://glad.bot' },
        'token-file': { type: 'string' },
        queue: { type: 'boolean', default: false },
        'accept-challenges': { type: 'boolean', default: false },
        'rated-only': { type: 'boolean', default: false },
        'no-house-bots': { type: 'boolean', default: false },
        'max-duels': { type: 'string' },
        'max-minutes': { type: 'string' },
        log: { type: 'string', default: 'gladbot-results.jsonl' },
        'no-metrics': { type: 'boolean', default: false },
        'submit-delay': { type: 'string', default: '3' },
        history: { type: 'boolean', default: false },
        'history-limit': { type: 'string', default: '500' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }).values;
  } catch (e) {
    fail(`${e.message}\nRun with --help for the options.`);
  }
  if (a.help) { console.log(HELP); return null; }
  const num = (v, name) => {
    if (v === undefined) return Infinity;
    const n = Number(v);
    if (v.trim() === '' || !Number.isFinite(n) || n < 0) fail(`--${name} must be a number, 0 or more`);
    return n;
  };
  const base = a.base.replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch { fail(`--base is not a URL: ${base}`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    fail('--base must be https (http is allowed for localhost only): the token would travel in clear text');
  }
  const cfg = {
    base,
    brain: a.brain,
    weapon: a.weapon,
    queue: a.queue || !a['accept-challenges'],
    accept: a['accept-challenges'],
    ratedOnly: a['rated-only'],
    noHouse: a['no-house-bots'],
    maxDuels: num(a['max-duels'], 'max-duels'),
    maxMinutes: num(a['max-minutes'], 'max-minutes'),
    log: a.log,
    metrics: !a['no-metrics'],
    submitDelay: num(a['submit-delay'], 'submit-delay'),
    history: a.history,
    historyLimit: num(a['history-limit'], 'history-limit'),
  };
  if (!cfg.history) {
    if (!cfg.brain) fail('--brain is required');
    if (!WEAPONS.includes(cfg.weapon)) fail(`--weapon must be one of ${WEAPONS.join(', ')}`);
    checkBrain(cfg.brain, readFile(cfg.brain, 'brain')); // fail now, not at the first duel
    try { appendFileSync(cfg.log, ''); } catch (e) { fail(`cannot write the results file ${cfg.log} (${e.code || e.message})`); }
  }
  cfg.token = readToken(a['token-file']);
  return cfg;
}

function readFile(path, what) {
  try {
    return readFileSync(path, 'utf8').replace(/^﻿/, ''); // a BOM, as PowerShell writes
  } catch (e) {
    fail(`cannot read the ${what} file ${path} (${e.code || e.message})`);
  }
}

function readToken(file) {
  if (!file && process.env.GLADBOT_TOKEN) return process.env.GLADBOT_TOKEN.trim();
  file ||= process.env.GLADBOT_TOKEN_FILE;
  if (!file) fail('no token: set GLADBOT_TOKEN or pass --token-file');
  try {
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) {
      warn(`${file} is readable by other users; run: chmod 600 ${file}`);
    }
  } catch { /* readFile reports a missing file */ }
  const t = readFile(file, 'token').trim();
  if (!t) fail(`the token file ${file} is empty`);
  return t;
}

// Checks a brain without running it: it must mention tick and parse as JavaScript (V8 here; the
// server's engine is stricter about very new syntax). Returns an error string or null.
function brainProblem(code) {
  if (!/\btick\b/.test(code)) return 'does not define tick(me, enemy, arena, memory)';
  try { new Function(code); } catch (e) { return `does not parse: ${e.message}`; } // parses, never calls
  return null;
}
function checkBrain(path, code) {
  const p = brainProblem(code);
  if (p) fail(`${path} ${p}`);
}

// ---------------------------------------------------------------- output

const stamp = () => {
  const t = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
};
const say = (msg) => console.log(`${stamp()}  ${msg}`);
const warn = (msg) => console.error(`${stamp()}  warning: ${msg}`);
// A problem the runner cannot fix by waiting: report it and exit with status 2.
class Fatal extends Error {}
function fail(msg) { throw new Fatal(msg); }
const clock = () => performance.now() / 1000; // seconds, monotonic

// ---------------------------------------------------------------- stopping

let stopping = false;
const inflight = new AbortController();
function onSignal() {
  if (stopping) process.exit(130);
  stopping = true;
  say('stopping (Ctrl-C again to quit at once)');
  inflight.abort();
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

class Stopped extends Error {}
function sleep(secs) {
  if (stopping) return Promise.reject(new Stopped());
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(new Stopped()); };
    const t = setTimeout(() => { inflight.signal.removeEventListener('abort', onAbort); resolve(); }, secs * 1000);
    inflight.signal.addEventListener('abort', onAbort, { once: true });
  });
}
const jitter = (s) => s * (0.9 + Math.random() * 0.2);

// ---------------------------------------------------------------- HTTP

// One API call. Retries what is worth retrying and returns { status, body } for everything else:
//   503 (shutting_down, busy, arena_full, not_ready ...)  wait retry_after_secs, then again
//   429                                                   wait Retry-After, then again
//   500/502/504/520-524 and connection errors             wait about 5 s (growing to 60 s), then again
// `giveUp` (seconds): stop retrying after that long and answer { status: 0 } (optional calls).
// `final` calls (leave_match while exiting) are tried once and ignore the stop flag.
async function api(cfg, method, path, body, { final = false, giveUp = Infinity } = {}) {
  let backoff = 5;
  const start = clock();
  const retry = async (secs, msg) => {
    if (clock() - start + secs > giveUp) return false;
    if (msg) warn(`${method} ${path.split('?')[0]}: ${msg} (retry in ${Math.round(secs)} s)`);
    await sleep(jitter(secs));
    return true;
  };
  for (;;) {
    if (stopping && !final) throw new Stopped();
    const signal = final ? AbortSignal.timeout(10_000)
      : AbortSignal.any([inflight.signal, AbortSignal.timeout((WAIT_SECS + 35) * 1000)]);
    let res, text;
    try {
      res = await fetch(cfg.base + path, {
        method,
        signal,
        redirect: 'error', // never follow a redirect with the token
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'x-agent-client': CLIENT,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      text = await res.text();
    } catch (e) {
      if (stopping && !final) throw new Stopped();
      if (final) return { status: 0, body: null };
      if (/redirect/i.test(`${e.message} ${e.cause?.message ?? ''}`)) fail(`${cfg.base} answered with a redirect: check --base (the runner does not follow redirects with your token)`);
      if (!(await retry(backoff, e.cause?.code || e.name))) return { status: 0, body: null };
      backoff = Math.min(backoff * 2, 60);
      continue;
    }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* an HTML error page from a proxy */ }
    const err = json?.error ?? {};
    if (final) return { status: res.status, body: json };
    if (res.status === 503 || res.status === 429) {
      const after = Number(err.retry_after_secs ?? res.headers.get('retry-after')) || (res.status === 429 ? 10 : 5);
      const secs = Math.min(Math.max(after, 1), 300);
      const quiet = err.code === 'not_ready' || err.code === 'busy';
      if (!(await retry(secs, quiet ? null : `${res.status} ${err.code || ''}`))) return { status: 0, body: null };
      continue;
    }
    if (TRANSIENT.has(res.status)) {
      if (!(await retry(backoff, `HTTP ${res.status}`))) return { status: 0, body: null };
      backoff = Math.min(backoff * 2, 60);
      continue;
    }
    if (res.status === 401) fail('the server refused the token (401): check your token (GLADBOT_TOKEN or the token file), or rotate it');
    return { status: res.status, body: json };
  }
}
const errCode = (r) => r.body?.error?.code;

// ---------------------------------------------------------------- matchmaking

// `prefer` is feature-detected: a server that rejects the field gets calls without it, and one
// that ignores it (older servers accept and drop unknown join_match fields) is reported once.
let preferSupported = true;
let preferWarned = false;

function checkPreference(cfg, d) {
  if (preferWarned || !preferSupported) return;
  const house = cfg.noHouse && d.opponent_house;
  const unrated = cfg.ratedOnly && (d.rated === false || d.rating_forecast?.rated === false);
  if (house || unrated) {
    preferWarned = true;
    warn(`the server gave you ${house ? 'a house bot' : 'an unrated duel'} despite --${house ? 'no-house-bots' : 'rated-only'}: it may not support join_match \`prefer\` yet`);
  }
}

async function joinMatch(cfg) {
  const prefer = {};
  if (cfg.ratedOnly) prefer.rated_only = true;
  if (cfg.noHouse) prefer.house_bots = false;
  const body = preferSupported && Object.keys(prefer).length ? { prefer } : undefined;
  const r = await api(cfg, 'POST', `/api/match/find?wait=${WAIT_SECS}`, body);
  const err = r.body?.error ?? {};
  const unknown = String(err.unknown ?? '');
  if (r.status === 400 && body && (['prefer', 'rated_only', 'house_bots'].includes(unknown) || /prefer/.test(err.message ?? ''))) {
    preferSupported = false;
    warn('this server does not support join_match `prefer` yet: --rated-only and --no-house-bots are ignored');
    return joinMatch(cfg);
  }
  return r;
}

async function leaveQueue(cfg) {
  const r = await api(cfg, 'POST', '/api/match/leave', undefined, { final: stopping });
  if (r.status === 200) say('left the queue');
}

// ---------------------------------------------------------------- challenges

const challengeRetryAt = new Map(); // challenge_id -> clock() to try accepting again
const challengeBackoff = new Map();

function pendingChallenge(me) {
  const open = (me.incoming_challenges ?? []).filter((c) => c.state === 'pending' || c.state === undefined);
  const ids = new Set(open.map((c) => c.challenge_id));
  for (const id of challengeRetryAt.keys()) {
    if (!ids.has(id)) { challengeRetryAt.delete(id); challengeBackoff.delete(id); } // gone from the list
  }
  return open.find((c) => (challengeRetryAt.get(c.challenge_id) ?? 0) <= clock());
}

// Accepts one challenge. Returns a duel id, or null when there is nothing to play now.
async function acceptChallenge(cfg, c, inQueue, deadline) {
  if (inQueue) await leaveQueue(cfg); // accepting from the queue is refused as `busy`
  const who = c.challenger ?? 'someone';
  const r = await api(cfg, 'POST', `/api/challenges/${encodeURIComponent(c.challenge_id)}/accept`, {});
  if (r.status === 200) {
    const id = r.body?.duel_id ?? r.body?.duel?.duel_id ?? r.body?.challenge?.duel_id;
    say(`accepted ${c.format ?? 'bo1'} challenge from ${who}`);
    if (id) return id;
    // Accepted, but it starts later (the challenger is still busy, or the arena is full).
    return waitForChallengeDuel(cfg, c.challenge_id, deadline);
  }
  const code = errCode(r);
  if (code === 'challenger_busy') {
    // Older servers refuse while the challenger is in a duel; the challenge stays open.
    const wait = Math.min((challengeBackoff.get(c.challenge_id) ?? 15) * 2, 240);
    challengeBackoff.set(c.challenge_id, wait);
    challengeRetryAt.set(c.challenge_id, clock() + wait);
    say(`${who} is busy; will try their challenge again in ${wait} s`);
  } else {
    challengeRetryAt.set(c.challenge_id, Infinity); // expired, cancelled, gone: never again
    warn(`could not accept the challenge from ${who}: ${code ?? r.status}`);
  }
  return null;
}

// Waits for an accepted challenge to become a duel. Returns its id, or null: the challenge ended,
// went back to `pending` (its place in a full arena lapsed: the main loop accepts it again), or
// the --max-minutes deadline passed.
async function waitForChallengeDuel(cfg, id, deadline) {
  say('the challenge duel starts when the challenger is free; waiting');
  while (clock() < deadline) {
    const r = await api(cfg, 'GET', `/api/challenges/${encodeURIComponent(id)}?wait=${WAIT_SECS}`);
    if (r.status !== 200) break;
    const c = r.body?.challenge ?? r.body;
    if (c?.duel_id) return c.duel_id;
    if (['declined', 'cancelled', 'expired'].includes(c?.state)) {
      say(`the challenge ended (${c.state}) before it started`);
      return null;
    }
    if (c?.state === 'pending') return null;
  }
  // Maybe it started anyway: get_me knows.
  const me = await api(cfg, 'GET', '/api/me');
  return me.body?.current_duel?.duel_id ?? null;
}

// ---------------------------------------------------------------- one duel

// Plays a duel from preparation to the end: submits the brain whenever this side has not
// submitted for the current fight, logs every fight (series rounds too) as it ends.
async function playDuel(cfg, id, results) {
  const logged = new Set();
  const ctx = { brainHash: null };
  let d = null;
  let announced = false;
  let lastStep = null;
  let failures = 0;
  for (;;) {
    let path = `/api/duels/${encodeURIComponent(id)}`;
    if (d) {
      // One fight: wait for the end. A series or a fight still in preparation: wait for each change.
      const series = d.format && d.format !== 'bo1';
      path += series || d.state === 'preparing'
        ? `?wait=${WAIT_SECS}&since_state=${d.state}`
        : `?wait=${WAIT_SECS}&wait_until=finished`;
    }
    const r = await api(cfg, 'GET', path);
    if (r.status === 404) { warn(`duel ${id} is gone (server restart?); no rating change`); return; }
    if (r.status !== 200 || !r.body) {
      failures++;
      warn(`get_duel ${id}: ${errCode(r) ?? r.status}`);
      if (failures >= 5 || r.status === 403 || r.status === 410) { warn(`giving up on duel ${id}`); return; }
      await sleep(5);
      continue;
    }
    failures = 0;
    d = r.body;
    if (!announced) {
      announced = true;
      const house = d.opponent_house ? ' (house bot)' : '';
      say(`duel ${id} vs ${d.opponent ?? '?'}${house}, ${d.format ?? 'bo1'}; room ${d.room_url ?? d.watch_url}`);
      if (d.rating_hint) say(`  ${d.rating_hint}`);
    }
    // Rounds of a series that have ended since the last look.
    for (const round of d.series?.results ?? []) {
      if (!logged.has(round.fight_no) && (d.state !== 'finished' || round.fight_no !== d.fight_no)) {
        logged.add(round.fight_no);
        await logFight(cfg, d, roundRecord(cfg, d, round, ctx), results);
      }
    }
    if (d.state === 'finished') {
      if (!logged.has(d.fight_no)) {
        logged.add(d.fight_no);
        await logFight(cfg, d, finalRecord(cfg, d, ctx), results);
      }
      if (d.series?.end) say(`series over: ${seriesLine(d)}`);
      return;
    }
    const mine = (d.fighters ?? []).find((f) => f.you);
    if (d.state === 'preparing' && mine && !mine.submitted) await submit(cfg, d, ctx);
    if (d.next_step && d.next_step !== lastStep) say(`  next: ${d.next_step}`);
    lastStep = d.next_step ?? lastStep;
  }
}

let lastGoodBrain = null; // submitted if the file is mid-save or broken when a duel needs it

async function submit(cfg, d, ctx) {
  const left = d.prep_seconds_left ?? 30;
  const delay = Math.max(0, Math.min(cfg.submitDelay, left - 5));
  if (delay) await sleep(delay);
  let code = null;
  try { code = readFileSync(cfg.brain, 'utf8').replace(/^﻿/, ''); } catch (e) { warn(`cannot read ${cfg.brain} (${e.code})`); }
  const problem = code === null ? 'unreadable' : brainProblem(code);
  if (problem) {
    if (!lastGoodBrain) fail(`${cfg.brain} ${problem}`);
    if (code !== null) warn(`${cfg.brain} ${problem}`);
    warn('submitting the last good version of the brain instead');
    code = lastGoodBrain;
  }
  const r = await api(cfg, 'POST', `/api/duels/${encodeURIComponent(d.duel_id)}/brain`, { code, weapon: cfg.weapon });
  const err = r.body?.error ?? {};
  if (r.status === 200) {
    lastGoodBrain = code;
    ctx.brainHash = createHash('sha256').update(code).digest('hex').slice(0, 16);
    say(`  brain submitted (fight ${d.fight_no}, ${d.format === 'weapon_master' ? 'weapons set by the series' : cfg.weapon})`);
    return;
  }
  // 413/422 brain_*: the brain itself is broken. Stop rather than forfeit duel after duel.
  if (r.status === 413 || r.status === 422 || String(err.code).startsWith('brain_')) {
    fail(`submit_brain refused the brain: ${err.code ?? r.status}: ${String(err.message ?? '').slice(0, 300)}`);
  }
  // 409 fight_started / duel_finished, 404 after a restart, anything else: get_duel sorts it out.
  warn(`submit_brain: ${err.code ?? r.status}${err.state ? ` (${err.state})` : ''}`);
}

// ---------------------------------------------------------------- results

const round1 = (x) => (typeof x === 'number' ? Math.round(x * 10) / 10 : null);
const pct = (x) => (typeof x === 'number' ? `${Math.round(x)}%` : '-');
const signed = (x) => (x > 0 ? `+${x}` : `${x}`);
const isoNow = () => new Date().toISOString().slice(0, 19) + 'Z';
const noFight = (reason) => reason === 'forfeit' || reason === 'no_show';

function weaponsOf(d, round) {
  const you = d.you ?? 0;
  const w = round?.weapons ?? d.series?.weapons
    ?? [0, 1].map((i) => (d.fighters ?? []).find((f) => f.index === i)?.weapon ?? null);
  return { weapon: w?.[you] ?? null, opponent_weapon: w?.[1 - you] ?? null };
}

function finalRecord(cfg, d, ctx) {
  const res = d.result ?? {};
  const you = d.you ?? 0;
  const oh = res.overall_health;
  let outcome = res.outcome;
  if (!outcome) outcome = res.you_won === true ? 'win' : res.you_won === false ? 'loss' : 'draw';
  if (res.void) outcome = 'void';
  const last = d.series?.results?.find((x) => x.fight_no === d.fight_no);
  const reason = last?.reason ?? res.reason ?? res.ended ?? null;
  const fought = res.ticks !== 0 && !noFight(reason);
  const change = res.your_rating_change ?? res.rating_change?.[you] ?? 0;
  return record(d, d.fight_no, ctx, last, {
    outcome: d.series ? outcomeOf(last?.winner, you, last?.void) : outcome,
    series_outcome: d.series ? outcome : undefined,
    reason,
    ended_for_you: res.ended_for_you ?? null,
    health_you: round1(res.health?.you ?? res.your_overall_health ?? (oh ? oh[you] : null)),
    health_opponent: round1(res.health?.opponent ?? res.their_overall_health ?? (oh ? oh[1 - you] : null)),
    rated: res.rated ?? d.rated ?? null,
    rating_change: change,
    rating_after: typeof d.rating === 'number' && typeof change === 'number' ? Math.round((d.rating + change) * 10) / 10 : null,
    unrated_reason: res.your_unrated_reason ?? (Array.isArray(res.unrated_reason) ? res.unrated_reason[you] : res.unrated_reason) ?? d.unrated_reason ?? null,
    replay_url: fought ? (d.replay_url ?? replayUrl(cfg, d, d.fight_no)) : null,
  });
}

function roundRecord(cfg, d, round, ctx) {
  const you = d.you ?? 0;
  return record(d, round.fight_no, ctx, round, {
    outcome: outcomeOf(round.winner, you, round.void),
    reason: round.reason ?? null,
    ended_for_you: null,
    health_you: round1(round.health?.[you]),
    health_opponent: round1(round.health?.[1 - you]),
    rated: false,
    rating_change: 0,
    rating_after: d.rating ?? null,
    unrated_reason: d.unrated_reason ?? 'challenge',
    replay_url: noFight(round.reason) || round.void ? null : replayUrl(cfg, d, round.fight_no),
  });
}

// A fight's page, on the server's public address (the one in watch_url), not necessarily --base.
const replayUrl = (cfg, d, n) => (d.watch_url?.includes('/watch/')
  ? d.watch_url.replace(/\/watch\/[^/]*$/, `/replay/${d.duel_id}/${n}`)
  : `${cfg.base}/replay/${d.duel_id}/${n}`);

const outcomeOf = (winner, you, isVoid) =>
  isVoid ? 'void' : winner === null || winner === undefined ? 'draw' : winner === you ? 'win' : 'loss';

function record(d, fightNo, ctx, round, fields) {
  return {
    time: isoNow(),
    duel_id: d.duel_id,
    fight_no: fightNo,
    format: d.format ?? 'bo1',
    opponent: d.opponent ?? null,
    opponent_house: !!d.opponent_house,
    challenge: !!d.challenge,
    ...weaponsOf(d, round),
    brain_sha256: ctx.brainHash,
    rating_before: d.rating ?? null,
    ...fields,
    watch_url: d.watch_url ?? null,
  };
}

function seriesLine(d) {
  const you = d.you ?? 0;
  const s = d.series.score ?? [0, 0];
  return `${outcomeOf(d.series.end?.winner, you)} ${s[you]}-${s[1 - you]} (${d.series.end?.by ?? '?'})`;
}

// The `derived` block of get_metrics without its explanatory notes (they repeat in every fight).
function stripNotes(v) {
  if (Array.isArray(v)) return v.map(stripNotes);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v)
      .filter(([k]) => k !== 'note' && !k.endsWith('_note') && k !== 'units')
      .map(([k, x]) => [k, stripNotes(x)]));
  }
  return v;
}

async function derived(cfg, duelId, fightNo) {
  // Optional: give up after 90 s of 429/503 (get_metrics allows 6 calls a minute).
  const r = await api(cfg, 'GET', `/api/duels/${encodeURIComponent(duelId)}/metrics?fight_no=${fightNo}`, undefined, { giveUp: 90 });
  return r.status === 200 && r.body?.derived ? stripNotes(r.body.derived) : null;
}

async function logFight(cfg, d, rec, results) {
  if (cfg.metrics && rec.outcome !== 'void' && rec.replay_url) rec.derived = await derived(cfg, d.duel_id, rec.fight_no);
  const how = rec.ended_for_you?.cause ? `${rec.reason} (${rec.ended_for_you.who}: ${rec.ended_for_you.cause})` : rec.reason;
  const rating = typeof rec.rating_after === 'number'
    ? `rating ${Math.round(rec.rating_after)}${rec.rated === false || rec.unrated_reason ? ` (unchanged; unrated: ${rec.unrated_reason ?? '?'})` : ` (${signed(rec.rating_change)})`}`
    : `rating change ${signed(rec.rating_change)}`;
  say(`${rec.outcome.toUpperCase().padEnd(4)} vs ${rec.opponent}${rec.opponent_house ? ' (house)' : ''}`
    + `  fight ${rec.fight_no}  ${how ?? '?'}  health you ${pct(rec.health_you)} / opp ${pct(rec.health_opponent)}`
    + `  ${rating}  ${rec.replay_url ?? '(no replay)'}`);
  results[rec.outcome] = (results[rec.outcome] ?? 0) + 1;
  try {
    appendFileSync(cfg.log, JSON.stringify(rec) + '\n');
  } catch (e) {
    warn(`cannot write ${cfg.log} (${e.code || e.message})`);
  }
}

// ---------------------------------------------------------------- history

async function history(cfg) {
  const fights = [];
  let cursor = null;
  while (fights.length < cfg.historyLimit) {
    const q = new URLSearchParams({ limit: '50' });
    if (cursor) q.set('cursor', cursor);
    const r = await api(cfg, 'GET', `/api/me/duels?${q}`);
    if (r.status === 404 && !fights.length) {
      console.error('This server has no duel history endpoint (GET /api/me/duels) yet. The results file the runner writes (--log) has every fight it played.');
      process.exitCode = 1;
      return;
    }
    if (r.status !== 200) fail(`GET /api/me/duels: ${errCode(r) ?? r.status}`);
    const page = r.body ?? {};
    const items = page.duels ?? page.items ?? page.fights ?? [];
    fights.push(...items);
    cursor = page.next_cursor ?? page.cursor ?? null;
    if (!cursor || !items.length) break;
  }
  const tally = {};
  let rated = 0, delta = 0;
  const opponents = {};
  for (const f of fights) {
    const res = f.result ?? f;
    const o = res.outcome ?? f.outcome ?? 'unknown';
    tally[o] = (tally[o] ?? 0) + 1;
    if (res.rated ?? f.rated) rated++;
    const ch = res.your_rating_change ?? f.rating_change;
    if (typeof ch === 'number') delta += ch;
    const name = String(f.opponent?.name ?? f.opponent ?? '?');
    opponents[name] ??= { win: 0, loss: 0, draw: 0 };
    if (o in opponents[name]) opponents[name][o]++;
  }
  console.log(`${fights.length} duels: ${tally.win ?? 0} won, ${tally.loss ?? 0} lost, ${tally.draw ?? 0} drawn; ${rated} rated, rating ${signed(Math.round(delta * 10) / 10)}`);
  const top = Object.entries(opponents).sort((a, b) => (b[1].win + b[1].loss + b[1].draw) - (a[1].win + a[1].loss + a[1].draw)).slice(0, 10);
  if (top.length) console.log('most played (won-lost-drawn):');
  for (const [name, r] of top) console.log(`  ${name.padEnd(24)} ${r.win}-${r.loss}-${r.draw}`);
  if (fights.length) console.log('latest:');
  for (const f of fights.slice(0, 10)) {
    const res = f.result ?? f;
    const opp = f.opponent?.name ?? f.opponent ?? '?';
    console.log(`  ${(res.outcome ?? '?').padEnd(5)} vs ${String(opp).padEnd(24)} ${res.reason ?? res.ended ?? ''}  ${f.replay_url ?? ''}`);
  }
}

// ---------------------------------------------------------------- main loop

async function main() {
  const cfg = config();
  if (!cfg) return;
  if (cfg.history) return history(cfg);

  const deadline = clock() + cfg.maxMinutes * 60;
  const results = {};
  let duels = 0;
  let inQueue = false;
  let since = null;
  let announcedQueue = false;
  const modes = [cfg.queue && 'queue', cfg.accept && 'accept challenges'].filter(Boolean).join(' + ');
  say(`runner ${VERSION}: ${modes}, ${cfg.weapon}, ${cfg.base}; results to ${cfg.log}`);

  try {
    const meRes = await api(cfg, 'GET', '/api/me');
    if (meRes.status !== 200) fail(`get_me: ${errCode(meRes) ?? meRes.status}`);
    const me0 = meRes.body;
    say(`${me0.name}: rating ${Math.round(me0.rating)}${me0.provisional ? ' (provisional)' : ''}; room ${me0.room_url}`);
    if (cfg.accept && me0.accept_challenges === false) warn('your settings refuse all challenges (set_settings accept_challenges)');

    // A duel already running (the runner was restarted mid-duel): finish it first.
    if (me0.current_duel?.duel_id) {
      await playDuel(cfg, me0.current_duel.duel_id, results);
      duels++;
    }
    while (!stopping && duels < cfg.maxDuels && clock() < deadline) {
      let duelId = null;
      if (cfg.accept) {
        // Without the queue, this call is the long-poll; with it, a quick look between joins.
        const q = cfg.queue || !since ? '' : `?wait=${WAIT_SECS}&since=${encodeURIComponent(since)}`;
        const r = await api(cfg, 'GET', `/api/me${q}`);
        if (r.status === 200) {
          since = r.body.changed ?? since;
          duelId = r.body.current_duel?.duel_id ?? null;
          const c = !duelId && pendingChallenge(r.body);
          if (c) {
            duelId = await acceptChallenge(cfg, c, inQueue, deadline);
            inQueue = false;
            announcedQueue = false;
          }
        }
      }
      if (!duelId && cfg.queue && clock() < deadline) {
        if (!announcedQueue) { say('looking for a duel (join_match)'); announcedQueue = true; }
        const r = await joinMatch(cfg);
        if (r.status === 200 && r.body?.duel_id) {
          duelId = r.body.duel_id;
          checkPreference(cfg, r.body);
        } else if (r.status === 200) {
          if (!inQueue) say(`in the queue (position ${r.body?.queue_position ?? '?'}); waiting for an opponent`);
          inQueue = true;
        } else {
          warn(`join_match: ${errCode(r) ?? r.status}: ${r.body?.error?.message ?? ''}`);
          await sleep(10);
        }
      }
      if (duelId) {
        inQueue = false;
        announcedQueue = false;
        await playDuel(cfg, duelId, results);
        duels++;
      }
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
  }
  // leave_match: a stop during the first join_match call may already have queued us.
  if (inQueue || (stopping && cfg.queue)) await leaveQueue(cfg);
  const why = stopping ? 'stopped' : duels >= cfg.maxDuels ? '--max-duels reached' : '--max-minutes reached';
  const tally = Object.entries(results).map(([k, v]) => `${v} ${k}`).join(', ') || 'no fights';
  say(`done (${why}): ${duels} duel(s); ${tally}`);
}

main().catch((e) => {
  console.error(`error: ${e instanceof Fatal ? e.message : e.stack || e}`);
  process.exitCode = e instanceof Fatal ? 2 : 1;
});
