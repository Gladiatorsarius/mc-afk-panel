# Phase 4 — multiple bots and bulk control

## What works

- Multiple bot records; one Microsoft account can be used on different host:port addresses.
- Duplicate account + host:port is refused at creation (case-insensitive host comparison) and again before connect.
- Bulk start uses the configured 2 s per-bot stagger plus ±20% jitter. Bulk stop clears retries and ends every selected client.
- Chat command endpoint/UI targets one selected bot or all online bots. Offline bots are skipped; invalid, empty, overlong and newline-containing commands are rejected.
- Web restart remains independent of the agent and all bot runtime state.
- The phase-3 auth-queue and backoff unit tests run in the default `npm test`; a bulk test proves same-account connects are serialized until spawn.

## Verification (real output)

```
$ PATH=/home/paul/.local/node22/bin:$PATH npm test
versions tests passed
backoff tests passed
auth queue tests passed
default on-join delay: 1501ms
join-kick retry: 58745ms (60s ±20% jitter)
bot state-machine tests passed
bulk stagger: -1, 1636, 3642ms
bulk control tests passed; same-account max concurrent connects: 1
```

The bulk test starts three fake clients using one account across two different servers. It verifies the stagger, one-at-a-time account authentication, per-bot command, all-bot command, and no reconnect after bulk stop. It is explicitly a state-machine test, not a live-server join.

Real web/API flow with three bot records on three distinct host:port records (the account is not Microsoft-approved):

```
created: 338551132d7f043e Bulk A stopped
created: 9443d0071113c4f9 Bulk B stopped
created: 2df47cc50c661c94 Bulk C stopped

POST /api/bots/start {} -> {"ok":true,"count":3}
after 2 s:
Bulk A: desired=running status=needsLogin retryAt=null
Bulk B: desired=running status=scheduled retryAt=1797249062810
Bulk C: desired=running status=scheduled retryAt=1797249065249

POST /api/bots/command {"command":"/afk"} -> {"ok":true,"sent":[]}
POST newline-containing command -> 400 {"error":"invalid command"}

systemctl --user restart panel-web
agent PID before=301805 after=301805; panel-web=active

POST /api/bots/stop {} -> {"ok":true,"count":3}
all bots: desired=stopped status=offline retryAt=null
remaining bots after cleanup: 0
```

`node --check` passed for the changed agent and browser JavaScript. No `data/` files were staged.

## Measured numbers

- Fake-client bulk start delays: **immediate (-1 ms), 1636 ms, 3642 ms**. The bases are 0/2000/4000 ms with independent ±20% jitter.
- Maximum simultaneous same-account authentication/connect attempts in the bulk test: **1**.

## Deviations / blocked verification

- Only one unapproved Microsoft account and no real Minecraft server are available. Therefore live multiple-online-bot behavior, a bulk command reaching real online bots, and meaningful **RSS at 1, 3 and 8 online bots** could not be measured. These remain acceptance blockers, not claimed passes.
- Same-account/different-server behavior and bulk command fan-out were verified with the fake-client unit test and the real HTTP API respectively; no live join is claimed.
