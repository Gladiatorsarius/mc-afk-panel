# Phase 0 — skeleton, supervision, host safety

## What works

- Agent process owns the Unix socket at `data/agent.sock`, mode `0600`; `data/` is `0700`.
- Web process serves the static panel on `127.0.0.1:3005` only and proxies `/api/*` to the agent socket.
- Both systemd **user** units are installed, enabled and running:
  - `panel-agent` — `Type=notify`, `WatchdogSec=45`, `Restart=always`, `RestartSec=3`, `MemoryMax=1G`, `UMask=0077`.
  - `panel-web` — `Type=simple`, `Restart=always`, `MemoryMax=256M`, `UMask=0077`.
- The panel opens and shows “agent online”, PID and uptime (2 s polling until the SSE work in phase 3).
- State loading/saving scaffold exists: atomic write, `.bak`, 0600, debounced 300 ms.
- Error containment: `uncaughtException` / `unhandledRejection` write to stdout and exit so systemd restarts.

## Verification (real output)

```
$ systemctl --user is-active panel-agent panel-web
active
active

$ curl -s --unix-socket data/agent.sock http://localhost/health
{"ok":true,"pid":156385,"uptimeSeconds":2,"accounts":0,"servers":0,"bots":0,"botsRunning":0}

$ curl -s http://127.0.0.1:3005/api/health
{"ok":true,"pid":156385,"uptimeSeconds":2,"accounts":0,"servers":0,"bots":0,"botsRunning":0}

$ curl -sI http://127.0.0.1:3005/ | grep -i 'content-security\|x-frame\|x-content'
content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
x-content-type-options: nosniff
x-frame-options: DENY

$ ls -l data
total 8
srw------- 1 paul paul   0 Dec 13 20:17 agent.sock
-rw------- 1 paul paul 232 Dec 13 20:17 state.json
-rw------- 1 paul paul 232 Dec 13 20:17 state.json.bak
```

Web restart does not touch the agent:

```
agent before=155956 after=155956 web=active
```

`kill -9` on the agent:

```
killed=155956 restarted=156130 active=active
```

`kill -STOP` on the agent (watchdog):

```
stopping pid 156130
after watchdog: pid=156385 active=active
systemd[882]: panel-agent.service: Failed with result 'watchdog'.
systemd[882]: Scheduled restart job, restart counter is at 2.
```

Journal output shows agent lifecycle lines (`journalctl --user -u panel-agent`).

## Host facts measured

- Node 22.24.0 installed user-local at `/home/paul/.local/node22` from the official tarball. No sudo used. Units point at `/home/paul/.local/node22/bin/node`.
- `swapon --show` is empty: **no swap**. Needs root; recorded here, not blocking.
- `/var/log/journal` exists, so journald storage is persistent.
- `systemctl --user` works; linger already enabled by the host owner.
- Port 3005 was free and now binds `127.0.0.1:3005` only.

## Deviations / notes

- Node's `dgram` module cannot send to a Unix datagram socket, so READY/WATCHDOG are sent with the systemd-provided `systemd-notify` client every 15 s. The unit therefore needs `NotifyAccess=all`. This is a supervision detail, not a bot worker.
- `package.json` declares only `express`, `mineflayer`, `minecraft-data`. `prismarine-auth` and `minecraft-protocol` are required directly as transitive modules of mineflayer (there is no mineflayer-exported API for either); no extra package was declared.
- No review existed for phase 0 at the time it was built (review thread contained only the “no tagged phase” note). The reviewer trigger was sent after the tag.

## Blocked

Nothing for phase 0. No Microsoft account or Minecraft server is available yet for later phases; those checks are reported per phase when reached.
