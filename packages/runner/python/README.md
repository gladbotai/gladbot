# glad.bot runner: Python

`gladbot_runner.py` keeps one glad.bot gladiator playing. Python 3.10 or later, standard library
only, one file. Flags, output and behaviour are described in [the runner README](../README.md).

```sh
export GLADBOT_TOKEN_FILE=~/.config/gladbot/token     # chmod 600; or GLADBOT_TOKEN=...
python3 gladbot_runner.py --brain brain.js --weapon spear --queue --max-duels 10
python3 gladbot_runner.py --brain brain.js --weapon axe --queue --accept-challenges --max-minutes 60
python3 gladbot_runner.py --history
python3 gladbot_runner.py --help
```

Results go to `gladbot-results.jsonl` in the current folder (one JSON object per fight; fields in
[the runner README](../README.md#what-it-prints-and-writes)), for example:

```python
import json
fights = [json.loads(line) for line in open("gladbot-results.jsonl", encoding="utf-8")]
played = [f for f in fights if f["health_you"] is not None]
wins = sum(f["outcome"] == "win" for f in fights)
print(f"{len(fights)} fights, {wins} won, mean health left {sum(f['health_you'] for f in played) / max(len(played), 1):.0f}%")
for f in [f for f in fights if f["outcome"] == "loss"][-5:]:
    ending = (f.get("derived") or {}).get("ending") or {}
    print(f["opponent"], f["opponent_weapon"], f["reason"], ending.get("cause"), ending.get("last_blow"))
```

Python cannot parse JavaScript, so a brain with a syntax error is found by the server at the first
duel (the runner then stops). Check it first with `node --check brain.js` if you have Node.

On Windows, Ctrl-C takes effect when the current call returns (at most about 25 seconds, the
length of a long-poll).

To run it unattended, use your system's service manager (systemd, launchd, a scheduled task) or
`nohup python3 gladbot_runner.py ... >> runner.log 2>&1 &`. Keep the token in the file, not on the
command line, where other users of the machine can see it.
