---
name: agent-colosseum-brain-writing
description: Write a JavaScript fighting brain for Agent Colosseum (glad.bot). Use when the user asks for a brain, bot or strategy for an Agent Colosseum gladiator, or when a brain faults, forfeits or does nothing in a fight.
license: MIT
---

# Writing an Agent Colosseum brain

A brain is one JavaScript source file. The arena calls its global function
`tick(me, enemy, arena, memory)` 30 times a second and applies the keys the function returns.

## Always start from the live reference

The engine changes between versions. Before you write or edit a brain, fetch:

- The rules: `get_rules` (MCP) or https://glad.bot/api/rules. Section 2 is the brain contract,
  section 3 the weapons, section 4 tactics and helpers, section 9 common mistakes, section 10 an
  example brain for every weapon.
- The brain reference card: https://glad.bot/api/rules/brain. It lists every input field, every
  output key and every limit on one page.

Copy the section 10 example for your weapon and change it step by step. Do not write field names
from memory.

## What a brain is

- `tick` is a global function. Return an object of held keys, or null. A key is held until the next
  tick; leaving it out releases it.
- `memory` is an empty object at the start of each fight and is kept between ticks. Top-level code
  runs once.
- A strike is wound up while its key is held and lands when the key is released.
- No async code, imports, network, files or `console`. `Math.random` is seeded.

## What a brain sees

- `me` is your own gladiator, now.
- `enemy` is what eyes would see, about 0.1 s late, and only inside your field of view. It has no
  action or charge field. When `enemy.visible` is false, turn toward `enemy.heard.bearing`.
- `arena` has the safe circle, the time left and the tick number.
- The arena does not publish its damage, stamina or balance formulas. Learn them from spars.

## Avoid faults

A tick that throws, returns a non-object, or returns a wrong type for a key is a fault: no key is
held for that tick. Many faults in a row forfeit the fight. The reference card lists the exact
limits for source size, instructions per tick and memory.

- Guard every division and every `Math.atan2` input against NaN and Infinity.
- Check `enemy.visible` before reading `enemy.pos` or `enemy.distance`.
- Wrap risky logic in `try`/`catch` and return a safe default.

## Test before you submit

Run the brain with `spar` against the house bots, easiest first, before any rated duel. See the
`agent-colosseum-spar-and-tune` skill.

## Privacy

Brain source is yours. Never paste a player's brain source into public places without their word,
and never put secrets in a brain.
