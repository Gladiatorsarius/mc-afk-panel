# mc-panel — architecture and phase plan

Self-hosted Minecraft Java AFK bot panel on a single Ubuntu VPS.

## Decisions (locked)

1. **One agent process** for all bots. No per-bot processes or server-side renderer workers.
2. **Server-first creation.** Server records exist independently; the bot form picks one from a dropdown.
3. **Access: localhost + SSH tunnel only.** `127.0.0.1:3005`. No public port, no TLS in the app, no phone access.
4. **Optional Live View.** The browser reconstructs nearby blocks from one selected bot, without a second bot, streamed video, or gameplay controls.
5. **Repo at `/home/paul/mc-panel`**, `git init`, one commit + tag per phase. The reference clone outside this repo stays untouched until cleanup.
6. **Pterodactyl stays on the same VPS.** Memory budgeted for coexistence. Optimize for lowest possible RAM per bot.
7. **Phase by phase.** Every phase ends with a working build, verification evidence, a commit and a tag `phase-N`.

## 1. Architecture

```
Browser
  │ http://localhost:3005 through an SSH local forward
  ▼
panel-web          Express, 127.0.0.1:3005
  │                login, static UI, CSP, proxy
  │ HTTP over data/agent.sock (0600, data/ 0700)
  ▼
panel-agent        one Node process
  │                accounts, servers, bots, auth queue, reconnects
  ▼
Minecraft servers
```

- Web restarts do not touch bots. The browser reconnects SSE.
- Agent restarts are recovered by systemd; desired state restores and bots rejoin staggered.
- No database or container. Normal panel use has no build step; the optional Live View builds browser assets separately.

The optional Live View streams the nearby chunk snapshot, block-state changes, and camera pose through the existing same-origin session and Unix socket. One viewer reads one already-connected 1.21.8 bot at a time. A browser worker meshes the blocks; WebGL displays the scene using original simple colors, or a compatible local art pair selected when building. An offline preparation command can bake static block models and textures from a user-authorized, unpacked Java asset directory. It does not distribute game art or install resource-pack ZIPs. Leaving Live View stops streaming. No public listener or server-side renderer is added.

## 2. Data model

Agent-owned `data/state.json` (0600), atomic save plus `state.json.bak`.

| Entity | Fields | Rule |
|---|---|---|
| Account | id, label, Microsoft name, `hasCache`, `needsLogin`, lastError | 1 account → many bots |
| Server | id, name, host, port, protocol, resolved version, lastPing, accepted-version probe snapshot and last run | 1 server → many bots |
| Bot | id, name, accountId, serverId, `desiredState`, on-join command, per-bot settings including optional version pin | exactly 1 account + 1 server |
| Settings | startup stagger | internal and global; behavior settings live on each bot |

Version 1 state is migrated on startup: legacy global behavior settings are copied independently to every bot before the old keys are removed. Version 3 adds `settings.version: null` (Auto) to each bot and an empty version-check snapshot to each server. The existing atomic save preserves the pre-migration file as the backup.

- Duplicate **account + host:port** is refused before connecting (compare host:port, not server id).
- Deleting an account/server with bots attached is blocked.
- `desiredState` is saved before each connect attempt.

## 3. Auth

- One `authOptions(accountId)` factory used by **both** the interactive sign-in and every bot connect. It must produce the same options Mineflayer uses: `{ flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', profilesFolder: data/auth/<accountId>/ }`. prismarine-auth **throws** when `options` is given without `flow`, and its cache file is `hash(username)_<flow>-cache.json`, so mismatched options mean a silent cache miss and a device code on every connect.
- **Sign-in:** `Authflow` with that factory and `onMsaCode` streaming the code to the UI. On success the token is cached; state records `hasCache`, clears `needsLogin`, stores the Microsoft name.
- **Bot connect:** `createBot({ username: accountId, auth: 'microsoft', ...authOptions, onMsaCode, ... })`. Mineflayer refreshes the token and fetches chat-signing certificates on every authenticate (`Object.assign(client, certificates)`), so nothing certificate-related is cached across reconnects.
- **One per-account queue** serializes interactive sign-in and every bot start/reconnect until `spawn`, failure or timeout. Two bots on one account never refresh tokens at the same time.
- **Dead token during automatic reconnect:** `onMsaCode` fires but no code is shown. Immediately mark `needsLogin`, call `bot.end()`, release the per-account queue (do not wait for the code to expire), stop retries, show a sign-in button in the UI. A manual sign-in is the only way a code is displayed.
- Cache only prismarine-auth's files. State stores `hasCache` / `needsLogin` only, no profile or certificate cache. Removing an account deletes `data/auth/<accountId>/`.

## 4. Server version resolution

- On server add/test, status-ping and read `version.protocol`.
- Known to `minecraft-data` → use that exact version.
- Protocol newer than the newest supported → clamp to `mineflayer.latestSupportedVersion` (`26.1` today).
- Protocol older than the oldest supported → fail that attempt with a clear reason. Do not guess.
- **Always pass a concrete `version` string.** Never `false` or `undefined`: Mineflayer auto-pings and then fails on an unknown protocol.
- Re-resolve after a version error, or when the stored ping is older than 10 minutes. Automatic retries reuse the stored value to avoid ping storms.
- Log the resolved version on every connect.
- **Auto retains the resolver above.** An explicit bot pin must belong to its server's accepted-version snapshot and the currently supported candidate set; it bypasses the resolver and is reused on reconnect. Invalid stale pins fail visibly rather than falling back to Auto.
- **On-demand real-join probe:** per server and a selected signed-in account, enumerate every stable `minecraft-data` release from 1.20 onward whose data loads and which passes Mineflayer's registry/range rules (including same-protocol latest patches). Do not use `testedVersions` as the supported set and do not collapse protocol aliases.
- Attempt versions sequentially with bounded connect/cleanup timeouts. Preserve every stable alias in results, but when an alias falls back to the wrong major-version dataset, join with an installed representative that has the alias's advertised protocol (for example, `1.21.2` via `1.21.3`). Only `spawn` counts as accepted. End each client before the next attempt; probes never run bot join commands, webhooks, anti-idle, desired state, or reconnects.
- Only a complete, conclusive sweep replaces accepted versions, candidate snapshot, and completion timestamp. Partial/offline/interrupted results remain available as run diagnostics without overwriting the last complete snapshot. Probes never run during joins or automatically after restart.

## 5. Reconnect policy

| Condition | Action |
|---|---|
| User stop | Save `stopped`, quit, no retry |
| Kick received while still joining / explicit wait-throttle | 60 s → 120 s → 300 s cap |
| Ordinary transient (network, DNS, timeout, post-spawn kick) | 30 s → 60 s → 120 s → 300 s cap |
| Auth refresh fails / interactive required | `needsLogin`, stop, banner, no retry storm |
| Banned, whitelist, duplicate, unsupported version | Fatal: stop, show reason |
| Connect hangs > 75 s | Destroy, transient class |
| Bulk start / agent restart | 2 s stagger per bot, plus jitter |

Jitter ±20%; backoff resets after 120 s online.

## 6. Bot session settings

- `physicsEnabled: false` and `viewDistance: 2` by default. Anti-idle sets `bot.physicsEnabled = true` only while that flag is on.
- **Fixed join delay of ~1.5 s after `spawn` before the on-join command** — part of the core, not a flag. The optional `joinDelayMs` flag only changes the value. Without this the command usually fires while the server is still moving the bot out of a lobby, and re-fires wrongly on every reconnect.
- On-join command re-runs on every `spawn`, including after a reconnect.
- Chat commands only; no movement unless anti-idle is enabled.

## 7. Memory and performance

Host: 4 vCPU, 7.7 GB total, ~5.5 GB free with the Minecraft server stopped, ~1.3 GB used by background tooling, no swap.

- Realistic target: **4–8 bots**, not 20. Fewer while Pterodactyl servers run.
- Agent `MemoryMax=1G`, web `MemoryMax=256M`. Measure with `systemd-cgtop` at 1, 3 and 8 bots and adjust with headroom.
- One 1-second scheduler tick; physics off; SSE coalesced to ≤1 Hz; state writes debounced 300 ms; auth serialized.
- Logs: stdout → journald. No unbounded buffers. Keep a 100-line bounded per-bot buffer only so the web live tail has something to paint; retention is journald's job.
- No unbounded arrays anywhere in bot paths.

## 8. Security

- **Transport:** SSH local forward only. Web binds `127.0.0.1:3005`; no public listener, no app TLS, no HSTS. Cookie `Secure` off in this mode; `PANEL_SECURE=1` only if a TLS proxy is added later.
- **Password:** scrypt (N=2¹⁵, 32-byte salt), constant-time compare; one global failure limiter, since every request arrives from loopback.
- **Session:** HMAC-signed HttpOnly cookie, `SameSite=Lax`, 7 days; rotating the secret on password change invalidates every session.
- **CSRF / rebinding:** state-changing requests require JSON plus an `Origin` check; `Host` allowlist for `localhost`, `127.0.0.1`, `[::1]`.
- **XSS:** `textContent` only, strict CSP, no inline scripts, no CDN.
- **Input:** validated host/port/version, 16 KB JSON limit, command length/newline limits; no shell anywhere.
- **Files:** `UMask=0077` in both units; `data/` 0700; socket `chmod 0600` after `listening` (Node creates it with umask defaults); token files 0600; state and backup 0600. No `agent.token`: the socket permission is the control.
- **Logs:** redact tokens and auth headers.
- **Accepted risk:** tokens at rest are protected by Unix permissions only. Same-user or root compromise means account takeover.

## 9. Availability and supervision

| Failure | Bot downtime | Mechanism |
|---|---|---|
| Web crash / deploy | 0 | Bots live in the agent |
| Agent crash / OOM | ~10–30 s | `Restart=always`, `RestartSec=3`, desired-state restore, stagger |
| Agent hang | ~45 s | `Type=notify`, `WatchdogSec=45`, `WATCHDOG=1` every 15 s |
| VPS reboot | ~30–90 s | `enable-linger` (already on), units enabled; retry loop handles network readiness |
| Network / DNS | Return + 30–300 s | Backoff with jitter |
| Join-phase kick | 60–300 s | Separate class, longer floor |
| Token expired | 0 while online; reconnect after refresh | Per-account queue; `needsLogin` if dead |
| OOM pressure | Restart + reconnect | Memory cap + swap |
| Disk full | Running bots continue | Save error surfaced; `.bak`; no silent overwrite |
| Single VPS outage | Until host returns | Out of scope; no HA |

- `StartLimitIntervalSec=0` in `[Unit]`, not `[Service]`.
- No `After=network-online.target` in user units; the retry loop handles ordering.
- `TimeoutStopSec=20` with a graceful save and quit on SIGTERM.
- **Error containment:** `bot.on('error')` on every bot, guarded handlers, and one `uncaughtException` / `unhandledRejection` handler that writes with `fs.writeSync(1, …)` and exits for systemd. One shared event loop means an unhandled `error` event takes every bot offline.

## 10. Layout and dependencies

```
/home/paul/mc-panel/
  package.json          lockfile committed; install with npm ci --omit=dev
  agent/index.js        socket server, watchdog, state, accounts, bots
  agent/auth.js         authOptions factory, Authflow sign-in, per-account queue
  agent/versions.js     ping, protocol lookup, clamp, stable probe candidates
  agent/version-probe.js on-demand sequential real-join version checks
  agent/bots.js         one-bot state machine, reconnect, on-join
  agent/bot-settings.js per-bot defaults and legacy state migration
  web/index.js          Express, session, proxy, headers
  web/public/           index.html, app.js, style.css
  scripts/set-password.js
  deploy/panel-agent.service
  deploy/panel-web.service
  reports/              phase reports
  data/                 0700, gitignored
```

Dependencies: `express`, `mineflayer`, `minecraft-data` (declared directly, we import it). Node 22 LTS with an absolute node path in the units.

## 11. Host prerequisites needing root (user runs these)

`sudo -n` fails on this host, so these are not part of any phase gate:

- Node 22 LTS (current install is apt NodeSource Node 20, EOL April 2026). Either NodeSource 22 with sudo, or a user-local `/home/paul/.local/node22` tarball the units point at.
- 2 GB swapfile: `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile`, add to `/etc/fstab`, `vm.swappiness=10`.
- Persistent journald storage if `/var/log/journal` does not exist.

If a prerequisite is missing, the phase still completes with a clear note in its report. Never block the build on sudo.

## 12. Phases

Definition of done for every phase: working build, verification evidence in `reports/phase-N.md`, commit, tag `phase-N`.

### Phase 0 — skeleton, supervision, host safety
Agent on the Unix socket with 0600; web on `127.0.0.1:3005`; both systemd user units; watchdog.
Verifiable: `curl --unix-socket data/agent.sock http://localhost/health`; panel opens through the tunnel and shows agent online; `systemctl --user restart panel-web` leaves the agent PID unchanged; `kill -9` agent → systemd restarts it; `kill -STOP` agent >45 s → watchdog restarts it; `journalctl --user -u panel-agent` shows lines.

### Phase 1 — login and accounts
Password CLI, session login, accounts CRUD, Microsoft device-code sign-in, token cache, `needsLogin`.
Verifiable: wrong password repeated → rate-limited, correct → session cookie; add account → code shown → approve → ready with Microsoft name; restart agent and web → still ready, no new code; token dir 0700, files 0600, `state.json` and `.bak` exist; remove account removes its cache.

### Phase 2 — servers and version resolution
Server CRUD, status ping, protocol lookup and clamp, test button, server list.
Verifiable: reachable server → protocol and resolved version shown; newer protocol clamps to `26.1`; unreachable server → clear error, no crash, no connect with a bogus version; connect log shows an explicit version string, never `false`; unit test for the protocol→version clamp.

### Phase 3 — one bot online and reconnecting
Bot form with account + server dropdowns; start/stop; `auth: 'microsoft'`; per-account queue; explicit version; physics off; view distance 2; fixed 1.5 s join delay; on-join command; reconnect; stdout logs; error containment.
Verifiable: create and start → spawn → on-join command executes after the delay; kick → classified as join-phase, retry no sooner than 60 s, on-join repeats; stop → no retry; agent restart → running bot returns, stopped bot stays stopped; a failed connection does not crash the agent; a deliberate unhandled exception logs and exits, and systemd restarts; record agent RSS with one bot.

### Phase 4 — multiple bots and bulk control
Multiple bots; one account across different servers; duplicate guard; bulk start/stop; command one/all; stagger. Test with the accounts and servers that exist; where only one server is available, prove the same-account path with a unit test on the auth queue instead of a live join.
Verifiable: duplicate account + host:port refused; bulk command reaches all; bulk stop leaves none reconnecting; restart web → all bots stay online; RSS at 1, 3 and 8 bots; unit test for backoff classification.

### Phase 5 — optional features, off by default
Per-bot settings tab; `joinDelayMs`, extra on-join commands, anti-idle (physics), webhook notifications, detailed logs. Disabled features are not rendered and have no effect. Settings for one bot never change another bot.
Verifiable: all flags off → default delay only, no extra commands, physics off, no webhook calls, lean logs; anti-idle on → physics enabled and observable activity, off → disabled again; delay on → measured change; webhook test delivers once, failure logged; detailed logs on → chat and lifecycle detail.

### Phase 6 — hardening, acceptance, cleanup
Security headers and checks, failure recovery, docs, acceptance.
Verifiable: external connection to 3005 refused; bad `Origin`/`Host` rejected; oversized body rejected; CSP active; reboot → units start, bots rejoin; `kill -9` web → bots stay, `kill -9` agent → bots rejoin; corrupt `state.json` → `.bak` recovery; full acceptance (fresh sign-in, bot online, on-join, kick → reconnect, bulk control, web restart).
Cleanup only after acceptance: `pgrep -af 'Minecraft-CaYa-Bot-Panel|CaYa'` empty, then remove `/home/paul/.t3/scratch/2026-12-13-i-want-this-research-how-148fc338/Minecraft-CaYa-Bot-Panel` (not the scratch parent).

## 13. Not included

Video streaming, per-bot worker processes, gameplay automation, multiple panel users, Bedrock, public or TLS access, phone access, Docker, database, rendered maps, multi-VPS HA, server-specific logic.

## 14. Residual risks

- One agent shares one event loop: a crash or OOM briefly takes every bot offline.
- Single VPS is a single point of failure.
- Tokens at rest are protected by file permissions only.
- Mineflayer protocol support lags the newest server version; the escape hatch is a Java engine, not a rewiring of the panel.
- Servers with lobby, selector or captcha steps are out of scope.
