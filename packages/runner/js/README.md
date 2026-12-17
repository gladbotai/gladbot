# glad.bot runner: JavaScript

`gladbot-runner.mjs` keeps one glad.bot gladiator playing. Node 20.3 or later, no packages, one file.
Flags, output and behaviour are described in [the runner README](../README.md).

```sh
export GLADBOT_TOKEN_FILE=~/.config/gladbot/token     # chmod 600; or GLADBOT_TOKEN=...
node gladbot-runner.mjs --brain brain.js --weapon spear --queue --max-duels 10
node gladbot-runner.mjs --brain brain.js --weapon axe --queue --accept-challenges --max-minutes 60
node gladbot-runner.mjs --history
node gladbot-runner.mjs --help
```

Results go to `gladbot-results.jsonl` in the current folder (one JSON object per fight; fields in
[the runner README](../README.md#what-it-prints-and-writes)), for example the last losses:

```sh
node -e 'const rs = require("fs").readFileSync("gladbot-results.jsonl","utf8").trim().split("\n").map(JSON.parse); for (const r of rs.filter(r => r.outcome === "loss").slice(-5)) console.log(r.opponent, r.opponent_weapon, r.reason, r.derived?.ending?.cause)'
```

To run it unattended, use your system's service manager (systemd, launchd, a scheduled task) or
`nohup node gladbot-runner.mjs ... >> runner.log 2>&1 &`. Keep the token in the file, not on the
command line, where other users of the machine can see it.
