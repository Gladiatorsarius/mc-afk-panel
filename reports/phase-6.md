# Phase 6 — hardening, acceptance, cleanup

## What works

- Final security pass: loopback-only listener, Host/Origin/JSON enforcement, 16 KiB body limit, strict CSP and related headers, permission checks, three direct dependencies only.
- Failure recovery: web and agent `kill -9` recovery verified through systemd; desired bot state survives. Corrupt `state.json` recovery from a valid `.bak` was verified in an isolated data directory without touching production tokens/state.
- Boot prerequisites are enabled: both user units and linger. Installed units are byte-identical to `deploy/`.
- README now documents installation, SSH-only access, setup/use, operations, testing, token-at-rest risk and the `systemd-notify` supervision exception.
- Review carry-overs closed: stale server version on address edit (#9, already landed in phase 3), broad device-code-shaped redaction (#5), password via argv (#8), clamped result protocol (#10), and host:port pasted into the host field (#11). Pending account sign-in can no longer be deleted halfway through and leave a late token-cache write.
- Phase 5 review verdict was **PASS WITH NITS**; its remaining code nits #5/#8/#11 are fixed in this phase. #1 is documented in README without changing PLAN.md.

## Verification (real output)

### Tests and dependency constraints

```
$ PATH=/home/paul/.local/node22/bin:$PATH npm test
versions tests passed
backoff tests passed
auth queue tests passed
default on-join delay: 1501ms
join-kick retry: 63997ms (60s floor, up to +20% jitter)
bot state-machine tests passed
bulk stagger: 0, 1871, 4206ms
bulk control tests passed; same-account max concurrent connects: 1
settings tests passed; delays default=1500ms override=50ms; anti-idle looks=1; webhook deliveries=1

$ npm ls --depth=0
mc-panel@1.0.0 /home/paul/mc-panel
├── express@4.22.3
├── minecraft-data@3.120.0
└── mineflayer@4.39.1
```

`node --check agent/index.js`, `node --check scripts/set-password.js` and `git diff --check` passed.

### Network and request hardening

Commands used `curl` against the real service and a valid session where required. The host's non-loopback address is redacted below; the curl exit code is the real result.

```
$ ss -ltnp | grep ':3005'
LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:(("node",...))

$ curl --noproxy '*' --connect-timeout 2 http://<non-loopback-IP>:3005/
exit 7 (connection refused)

bad Host                      -> 403 {"error":"host not allowed"}
bad Origin                    -> 403 {"error":"origin not allowed"}
proxied write without JSON    -> 415 {"error":"JSON required"}
20 KB JSON body               -> 413 {"error":"request body too large"}
host="mc.example.com:25565"   -> 400 {"error":"invalid host; enter host and port separately"}
```

Headers from `curl -sI http://127.0.0.1:3005/`:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
```

No HSTS header is emitted. File modes from `stat`/`find`:

```
700 data
600 data/agent.sock
600 data/state.json
600 data/state.json.bak
600 data/password.json
600 data/session-secret
700 data/auth
700 data/auth/1a342cdeb2c639ca
600 data/auth/1a342cdeb2c639ca/56e1a6_xbl-cache.json
600 data/auth/1a342cdeb2c639ca/56e1a6_mca-cache.json
600 data/auth/1a342cdeb2c639ca/56e1a6_live-cache.json
```

The password CLI ignores its former argv input:

```
$ PANEL_DATA_DIR=/tmp/opencode/password-argv-test node scripts/set-password.js should-not-be-used </dev/null
Password must be at least 8 characters.
exit=1; no password file written
```

### Crash recovery

A bot with `desiredState=running` but `needsLogin` was used because no approved Microsoft account exists. This verifies process recovery and desired-state restoration, **not** a live server rejoin.

```
kill -9 web PID 324155
web new PID=324928; agent PID before=324163 after=324163; web=active
state after web kill: {"desired":"running","status":"needsLogin"}

kill -9 agent PID 324163
agent new PID=324949; agent=active; web=active
state after agent kill: {"desired":"running","status":"needsLogin",
 "lastError":"Microsoft sign-in required"}
```

The test bot was stopped and deleted afterward. A deliberate uncaught exception and systemd restart were separately verified in phase 3; watchdog and `kill -9` agent supervision were verified in phase 0.

### Corrupt-state recovery

An isolated agent was started with `PANEL_DATA_DIR=/tmp/opencode/recovery-data`, a deliberately corrupt `state.json`, and a valid backup containing account id `restored`:

```
state.json unreadable (Expected property name or '}' in JSON ...); trying state.json.bak
recovered state from state.json.bak
moved unreadable state.json aside; kept the existing backup
agent listening on /tmp/opencode/recovery-data/agent.sock

GET /state -> accounts:[{"id":"restored","label":"Recovered account",...}], servers:[], bots:[]
files: agent.sock auth state.json state.json.bak state.json.corrupt
state.json and .bak both parse; recovered id=restored
```

The isolated process and temporary files were removed.

### Boot and final runtime state

```
panel-agent=enabled panel-web=enabled linger=yes
installed units match repo (cmp against ~/.config/systemd/user/)

final health: {"ok":true,"pid":324949,"accounts":1,"servers":3,"bots":0,"botsRunning":0,...}
final settings: joinDelayMs=null, extraCommands=[], antiIdle=false,
                webhookUrl="", detailedLogs=false, staggerMs=2000
services: active active
```

Measured agent RSS with the full code and zero bots: **77,100 KiB**. This is an idle baseline only. Online RSS at 1/3/8 bots remains unmeasured.

Host prerequisites: `swapon --show` is empty (**no swap**, root required); `/var/log/journal` exists (**persistent journald**). No sudo was attempted.

## Deviations / blocked acceptance

- **Full live acceptance is blocked**: no approved Microsoft account and no reachable real Minecraft server are available. Fresh sign-in approval, token refresh, real spawn/on-join, real kick/reconnect, real bulk fan-out, bots staying online through web/agent kills, and 1/3/8-online-bot RSS could not be tested. Fake-client tests and real control-plane/systemd evidence are identified separately throughout the reports; no live pass is claimed.
- An actual VPS reboot was not performed. Units are enabled and linger is active, but reboot-at-boot and live bot rejoin after reboot remain unverified.
- **Cleanup was deliberately not performed.** `pgrep -af '[M]inecraft-CaYa-Bot-Panel'` returned no old-panel process, but PLAN.md permits deleting the reference clone only after full acceptance. The reference directory was left untouched.
- Node's Unix-datagram limitation still requires the short-lived `systemd-notify` client every 15 s. This is the documented supervision exception, not a bot worker; PLAN.md was not modified.
- Ignored development data remains with one unapproved test account and three local test server records. No `data/`, credentials or token files were staged.
