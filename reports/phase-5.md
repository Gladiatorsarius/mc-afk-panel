# Phase 5 — optional features, off by default

## What works

- Settings UI and persistent `PUT /api/settings` for `joinDelayMs`, up to 20 extra on-join commands, anti-idle, webhook URL and detailed logs. Optional input fields are hidden and disabled while their feature is off.
- Defaults remain: 1500 ms join delay, no extra commands, physics off, no webhook URL and lean logs.
- Anti-idle toggles `physicsEnabled` on existing online clients and performs a periodic look change only while enabled. Turning it off disables physics and further look activity.
- The join-delay override and extra commands apply on every spawn/reconnect.
- Webhook notifications cover online, unexpected offline, fatal and needs-login events. Delivery uses Node's built-in HTTP(S), a 5 s timeout, no redirects and handled rejections. A test endpoint sends exactly one request; failures are logged and returned as HTTP 502.
- Detailed logging adds other players' chat plus sent join/manual command detail; basic lifecycle logging remains lean when off.
- Review follow-ups: join-phase retries now have a hard 60/120/300 s floor (#12); clamped test responses retain the server's reported protocol (#10).

## Verification (real output)

```
$ PATH=/home/paul/.local/node22/bin:$PATH npm test
versions tests passed
backoff tests passed
auth queue tests passed
default on-join delay: 1501ms
join-kick retry: 59991ms (60s floor, up to +20% jitter)
bot state-machine tests passed
bulk stagger: 0, 2106, 4067ms
bulk control tests passed; same-account max concurrent connects: 1
settings tests passed; delays default=1501ms override=50ms; anti-idle looks=1; webhook deliveries=1
```

The settings test explicitly checks all-off behavior (default delay only, no extra commands, physics off, no webhook call, no detailed chat), anti-idle on/off and one observable look, the shorter delay, both extra commands, one online notification, detailed chat, a logged webhook failure, one real loopback HTTP delivery, connection-failure rejection and non-HTTP URL rejection. Bot clients are fakes; the webhook receiver is a real HTTP server.

Real settings/webhook API and restart persistence:

```
PUT /api/settings ->
{"settings":{"joinDelayMs":50,"extraCommands":["/one","/two"],"antiIdle":true,
 "webhookUrl":"http://127.0.0.1:25690/hook","detailedLogs":true,"staggerMs":2000}}

systemctl --user restart panel-agent; GET /api/state ->
{"joinDelayMs":50,"extraCommands":["/one","/two"],"antiIdle":true,
 "webhookUrl":"http://127.0.0.1:25690/hook","detailedLogs":true,"staggerMs":2000}

POST /api/settings/test-webhook -> {"ok":true}
receiver deliveries=1 body={"event":"test","at":1797253065319}

webhook URL changed to 127.0.0.1:1; POST test -> 502
{"error":"connect ECONNREFUSED 127.0.0.1:1"}
journal: webhook test failed: connect ECONNREFUSED 127.0.0.1:1

PUT joinDelayMs=-1 -> 400
{"error":"joinDelayMs must be null or an integer from 0 to 60000"}

final reset -> joinDelayMs=null, extraCommands=[], antiIdle=false,
               detailedLogs=false, webhookUrl=""
services: active active
```

`node --check` passed for the changed agent, bot manager, webhook module and browser JavaScript.

## Measured numbers

- Fake-client default join delay: **1501 ms**; configured override: **50 ms**.
- Anti-idle look calls while enabled: **1**; after disabling: still **1** (no new activity).
- Real test-webhook HTTP requests received: **1**.
- Join-kick retry sample: **59991 ms remaining immediately after scheduling**; the timer itself has a 60000 ms minimum from scheduling. Unit tests assert exact 60/120/300 s minima and the 300 s cap.

## Deviations / blocked verification

- PLAN §5's symmetric ±20% jitter and phase 3's “no sooner than 60 s” acceptance conflict. Join retries now retain up-to-+20% jitter but clamp to the 60/120/300 s base floor; transient retries keep symmetric ±20% jitter. PLAN.md was not changed.
- No approved Microsoft account or real Minecraft server is available, so physics/anti-idle, chat detail, notifications and delay changes were not observed on a real online bot. Those behaviors are covered by the explicitly identified fake-client test; no live verification is claimed.
