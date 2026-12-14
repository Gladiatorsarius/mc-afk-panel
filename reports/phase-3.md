# Phase 3 — one bot online and reconnecting

## What works

- Bot CRUD with account/server dropdowns, on-join command, start/stop, runtime status, errors and a bounded 100-line live log view.
- One `BotManager` in the agent process owns all Mineflayer clients. There are no per-bot processes or workers.
- Every connect uses `auth: 'microsoft'`, the shared `authOptions(accountId)` factory, a concrete resolved `version`, `physicsEnabled: false` and `viewDistance: 2`.
- The per-account queue covers sign-in and every bot connect until spawn/failure/timeout. A device code during an automatic connect marks the account and bot `needsLogin`, ends the client and releases the queue without displaying or polling the code in the UI.
- On-join commands run 1.5 s after every spawn, including reconnects. The core delay is not a feature flag.
- Reconnect classification, ±20% jitter, 75 s connect timeout, 120 s online backoff reset, fatal/auth handling, stop-without-retry and desired-state restore are implemented.
- Every client has an `error` handler. Process-level `uncaughtException` and `unhandledRejection` handlers log synchronously and exit for systemd.
- Earlier review blockers are fixed: all proxied writes now require JSON + allowed Origin (#6), and changing a server address clears its old resolved version before pinging (#9). `PANEL_DATA_DIR` now also controls the auth cache location (#7).

## Verification (real output)

Syntax checks passed for the agent, bot manager, auth, web backend and browser JavaScript. `git diff --check` was empty.

```
$ PATH=/home/paul/.local/node22/bin:$PATH npm test
versions tests passed
backoff tests passed
auth queue tests passed
default on-join delay: 1500ms
join-kick retry: 60187ms (60s ±20% jitter)
bot state-machine tests passed
```

The state-machine test uses a fake Mineflayer client, not a real server. It asserts the Microsoft/shared auth options, explicit `1.20.4` version in options and logs, physics off, view distance 2, the measured join delay, on-join repetition after a new connection, post-spawn transient retry, join-kick backoff, stop without another client, dead-token queue release, no automatic auth-code event, and running/stopped restore.

Reviewer-blocker regression checks through the real web service:

```
POST /api/accounts without Origin       -> 403 {"error":"origin not allowed"}
POST /api/accounts Origin: evil.example -> 403 {"error":"origin not allowed"}
PUT exact-test server from :25598 to 127.0.0.1:1 ->
{"host":"127.0.0.1","port":1,"version":null,"protocol":null,"lastPing":null,
 "lastError":"connect ECONNREFUSED 127.0.0.1:1"}
```

Real API create/start/restart/stop/delete flow (the only available account has no approved Microsoft sign-in):

```
POST /api/bots -> 201
{"bot":{"id":"465a20d94be86000","name":"Phase 3 test","desiredState":"stopped",
 "joinCommand":"/home","status":"offline",...}}

same account + host:port again -> 409
{"error":"duplicate account on 127.0.0.1:1"}

POST /api/bots/465a20d94be86000/start -> {"ok":true}
GET /api/state -> {"desiredState":"running","status":"needsLogin",
 "retryAt":null,"lastError":"Microsoft sign-in required",...}
GET /api/bots/465a20d94be86000/logs ->
{"lines":["2026-12-14T11:19:03.217Z start requested",
 "2026-12-14T11:19:04.106Z stopped: Microsoft sign-in required"]}

systemctl --user restart panel-agent; GET /api/state ->
{"desiredState":"running","status":"needsLogin",...}
POST .../stop; restart panel-agent; GET /api/state ->
{"desiredState":"stopped","status":"offline",...}
DELETE /api/bots/465a20d94be86000 -> {"ok":true}
systemctl --user is-active panel-agent panel-web -> active active
```

A deliberate asynchronous exception was injected with `NODE_OPTIONS=--require` into a separate temporary systemd user unit, using separate temporary data/socket paths:

```
node[294974]: uncaughtException: Error: deliberate phase 3 crash
systemd[882]: panel-agent-crash-test.service: Main process exited, code=exited, status=1/FAILURE
systemd[882]: panel-agent-crash-test.service: Scheduled restart job, restart counter is at 2.
systemd[882]: Started /home/paul/.local/node22/bin/node /home/paul/mc-panel/agent/index.js
```

The temporary unit and files were removed; production `panel-agent` and `panel-web` remained active.

## Measured numbers

- Default on-join delay in the fake-client state-machine test: **1500 ms**.
- Join-phase retry sampled in that test: **60187 ms** (60 s base, random ±20%; allowed range is 48–72 s).
- Agent RSS after loading the phase-3 code, with **zero configured bots**: **76,788 KiB** (`ps -o rss=`). This is only an idle baseline, not an online-bot measurement.

## Deviations / blocked verification

- **No real Microsoft account or reachable Minecraft server is available.** A real spawn, real on-join execution, real kick/reconnect, real one-online-bot RSS and token refresh could not be verified. The tests above use the real API/systemd plus a separately identified fake Mineflayer client; no live join is claimed.
- The plan says join-kick retry “no sooner than 60 s” and also specifies ±20% jitter. The implementation follows the jitter rule, so the actual join-kick range is 48–72 s; deterministic tests verify the 60/120/300 s bases and cap.
- A stopped test server was left at `127.0.0.1:1` with no resolved version after the stale-version regression check. It is ignored test data under `data/`, not committed.
