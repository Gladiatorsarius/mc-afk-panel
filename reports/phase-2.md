# Phase 2 — servers and version resolution

## What works

- Server CRUD on the agent: add (name, host, port), list, edit host/port/name, delete. Delete is refused while bots are attached.
- Adding or testing a server does a real status ping, reads `version.protocol`, and resolves a **concrete** version string:
  - protocol with a known release → that release (newest release sharing the protocol);
  - newer than Mineflayer's newest support → clamped to `26.1` (`mineflayer.latestSupportedVersion`);
  - older than the oldest support → clear failure, no version stored;
  - unknown protocol in range → clear failure, no guessing.
- The stored server keeps the reported protocol, the resolved version, `clamped`, `lastPing` and `lastError`.
- `ensureServerVersion()` exists for phase 3: re-resolves when the stored ping is older than 10 minutes or on a forced retry, otherwise reuses the stored value.
- Unit test for the protocol → version clamp plus an end-to-end ping against a tiny fake status server. The fake server speaks the real Java handshake/status protocol; no real Minecraft server is required.

## Verification (real output)

```
$ npm test   (versions part)
versions tests passed
```

The test asserts: exact protocol 765 → `1.20.4`, protocol 775 (latest) → a `26.1.x` release, `latest+1` → `26.1` with `clamped:true`, `oldest-1` → throws, protocol 0 / `"nope"` → throws, and a real TCP ping resolves.

Against the agent, with a fake server reporting protocol 782 (newer than supported):

```
POST /api/servers {"name":"Clamped test","host":"127.0.0.1","port":25599}
{"server":{"id":"fc725c194f24f4f8","name":"Clamped test",...,"version":"26.1","protocol":782,"clamped":true,"lastPing":1797193514664,"lastError":null,...}}

journal: server fc725c194f24f4f8 resolved 127.0.0.1:25599 -> 26.1 (protocol 782)
```

Exact known version and the test button:

```
POST /api/servers {"name":"Exact test","host":"127.0.0.1","port":25598}
{"server":{...,"version":"1.20.4","protocol":765,"clamped":false,...}}

POST /api/servers/5377576f64947312/test
{"server":{...,"version":"1.20.4","protocol":765},"result":{"protocol":765,"name":"1.20.4","players":0,"maxPlayers":20,"motd":"fake","version":"1.20.4","clamped":false}}

journal: server 5377576f64947312 verified 127.0.0.1:25598 -> 1.20.4 (protocol 765)
```

Unreachable server:

```
POST /api/servers {"name":"Unreachable test","host":"127.0.0.1","port":1}
{"server":{...,"version":null,"protocol":null,"lastError":"connect ECONNREFUSED 127.0.0.1:1",...}}

POST /api/servers/81bced3f11452e11/test   -> HTTP 502
{"error":"connect ECONNREFUSED 127.0.0.1:1"}
journal: server 81bced3f11452e11 test failed: connect ECONNREFUSED 127.0.0.1:1
```

The agent stayed running and serving throughout; nothing attempted a bot connection with an unknown version.

## Deviations / notes

- `minecraft-protocol`'s `ping()` is used directly. It is a transitive dependency of Mineflayer and is the same ping Mineflayer itself performs; no package was added to `package.json`.
- `resolveProtocol` keeps the reported protocol and stores the clamped version separately. Bots (phase 3) pass only the resolved concrete `version` string to `createBot`, never `false`/`undefined`.
- The latest protocol (775) is shared by `26.1`, `26.1.1` and `26.1.2`; the resolver picks the newest release for that protocol (`26.1.2`). A protocol **newer** than 775 clamps to exactly `26.1`.
- The “test” servers were local fake status servers, not real Minecraft servers; they were stopped after verification. No live join is claimed in this phase.

## Blocked

Nothing for phase 2. A real server join remains for phase 3; only the fake status protocol could be verified here.
