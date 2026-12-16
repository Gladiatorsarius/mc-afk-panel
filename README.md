# mc-panel

Self-hosted Minecraft Java AFK bot panel: a small web UI, one Node agent process for all bots, and two systemd user services. No database, build step, Docker, Bedrock, live view, map, or per-bot workers.

See [PLAN.md](PLAN.md) for the locked architecture and phase plan, and `reports/` for verification evidence and unverified items.

## Requirements

- Ubuntu with Node 22 (the units use `/home/paul/.local/node22/bin/node`).
- A Microsoft account with Minecraft Java for each bot account.
- A systemd user session with linger enabled for start-at-boot behavior.
- Optional host steps that need root: a swapfile and persistent journald. They are listed in [PLAN.md](PLAN.md) §11; the panel runs without them.

## Install and run

From `/home/paul/mc-panel`:

```sh
npm ci --omit=dev
npm run set-password
mkdir -p ~/.config/systemd/user
cp deploy/panel-agent.service deploy/panel-web.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now panel-agent panel-web
```

The password command prompts without echo. `PANEL_PASSWORD` is available for non-interactive setup, but the interactive prompt is recommended because environment variables can be visible to the same user.

Open the panel only through an SSH local forward:

```sh
ssh -N -L 3005:127.0.0.1:3005 paul@<vps>
```

Then visit <http://localhost:3005>. The web service has no public listener and no application TLS.

## Use

1. Add a Microsoft account, choose **Sign in**, and approve the displayed device code at microsoft.com/link.
2. Add a Java server. The panel status-pings it and stores a concrete supported protocol version.
3. Add a bot, select its account and server, and start it.
4. Use the bot controls for start/stop, one/all chat commands, bulk start/stop, and the bounded live log tail.
5. Create named graphs in **Automations**, attach them to bots, and use **Run** for automations with a Run trigger.

The Settings section is optional and everything is off by default: 1.5 s join delay, physics off, no webhooks, and lean logs. Changing settings does not require a web restart.

### Automation node builder

- Library definitions are shared. Each bot has its own enabled attachments, saved variables, active runs, toggle state, and bounded in-memory run log. Editing a definition affects new runs; active runs retain their original graph snapshot.
- Existing per-bot and global on-join commands migrate into enabled named **Join routine** automations, preserving command order and the configured join delay. The migration is idempotent and the legacy execution path is disabled afterward.
- The editor supports all catalog triggers, nested if/else, bounded repeat/while/toggle loops, typed condition operands, Core/Panel actions, and clearly labelled optional pathfinder/collectblock plugin nodes. Server-rule warnings are separate from technical coverage labels.
- Saved variables use `{name}`; run-local values use `{run.name}`; trigger metadata uses paths such as `{trigger.sender}`. Missing values fail visibly instead of sending unresolved text. Saved values and attachments survive restarts; active runs, toggle state, and run history do not.
- **Dry run** evaluates the current editor graph against sample trigger data and current live bot state without sending messages, changing the world, writing saved variables, registering reply listeners, or leaving a run active.
- Commands containing substituted values require an exact resolved-command or prefix allowlist. A command originating from a DM also requires the original sender in the action's independent approved-sender list. Trigger sender selection is not command authorization.
- Disable, detach, stop, disconnect, and explicit cancellation stop active runs and toggle loops. Physical actions are serialized per bot; movement restores the previous physics setting and clears control states.
- Basic dig/place/attack/consume/fish actions are included for servers that permit them. Optional `mineflayer-pathfinder` and `mineflayer-collectblock` integrations load only when those separately installed plugins are used. No optional plugin is installed by this project.

### Rules the panel enforces

- One account can run on several different servers. The same account on the **same host:port** is refused, because the two bots would kick each other.
- Starts for the same account are serialized: token refresh and certificate fetch happen one at a time, so a second bot on that account may wait up to a minute. This is deliberate; parallel refreshes corrupt the token cache.
- Deleting an account or server that still has bots attached is blocked. Remove the bots first.
- Migrated Join routines re-run after every reconnect, not just the first join.
- The panel remembers which bots should be running. Restarting the agent or rebooting the VPS brings them back, staggered 2 s apart.

### Retry behaviour

| Situation | What happens |
|---|---|
| Network drop, DNS failure, timeout, kick after a successful join | retry 30 s → 60 s → 120 s → 300 s (±20 %), reset after 120 s online |
| Kicked while still joining, or the server says wait/slow down/queue | retry 60 s → 120 s → 300 s, hard floor, never sooner |
| Banned, whitelist, duplicate login, unsupported version | stops that bot, shows the reason, no retry |
| Microsoft token cannot be refreshed | stops the account's bots, marks it sign-in required, no retry and no device-code loop |

## Operations

```sh
systemctl --user status panel-agent panel-web
journalctl --user -u panel-agent -n 100 --no-pager
systemctl --user restart panel-web     # does not restart the agent
systemctl --user restart panel-agent   # restores desired bot state with stagger
npm test                               # use the Node 22 binary on PATH
```

Agent state is in `data/state.json` with an atomic backup. `data/`, token caches, the Unix socket, credentials, and sessions are gitignored and permission-restricted. The web binds `127.0.0.1:3005`; the agent listens only on `data/agent.sock` (0600).

The agent sends systemd READY/WATCHDOG messages using the short-lived `systemd-notify` client because Node cannot write Unix datagram sockets directly. This is supervision only, never a per-bot process.

### Password, backup and reset

```sh
PATH=/home/paul/.local/node22/bin:$PATH npm run set-password   # rotate; ends every session
```

- Rotating the password writes a new `session-secret`, so all existing browser sessions drop immediately. Existing bots keep running.
- **Backup:** stop the agent, copy `data/` (it holds `state.json`, `state.json.bak`, `auth/<id>/` token caches, `password.json`, `session-secret`), start the agent. `data/` is equivalent to your accounts — treat a backup of it like a password.
- **Reset:** stop both units, move `data/` aside (or delete it), run `npm run set-password`, start both units. The panel comes back empty; old bots are not restored.
- **Uninstall:** `systemctl --user disable --now panel-agent panel-web`, delete the two unit files, `systemctl --user daemon-reload`, remove the directory.

### What is stored where

| Path | Contents |
|---|---|
| `data/state.json` + `.bak` | accounts, servers, bots, settings, desired state, shared automations, attachments, saved variables |
| `data/auth/<hash>/` | Microsoft token cache per account; deleting it forces a new sign-in |
| `data/password.json` | panel password hash (scrypt) |
| `data/session-secret` | cookie signing key |
| `data/agent.sock` | agent unix socket, 0600 |

### Environment overrides

`PANEL_DATA_DIR` (data directory), `PANEL_PORT` (default 3005), `PANEL_SOCKET` (default `data/agent.sock`), `PANEL_SECURE=1` (mark the cookie `Secure` when a TLS proxy is in front), `PANEL_PASSWORD` (non-interactive password setup only).

## Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Login says wrong password, then 429 | one global limiter, all attempts count | wait 60 s; if you forgot it, rotate with `npm run set-password` |
| `EADDRINUSE` on start | `ss -ltnp \| grep 3005` | stop the other process or set `PANEL_PORT` |
| Agent unit restarting in a loop | `systemctl --user status panel-agent`, `journalctl --user -u panel-agent -n 50` | usually the Node path in the unit; a bad `state.json` is reported and recovered from `.bak` |
| Panel says the agent is offline | `systemctl --user status panel-agent` | the web retries on its own once the agent is back; separate from the bots |
| Device code rejected or expired | codes live ~15 minutes | press **Sign in** again |
| Account shows "sign in required" after being fine | refresh token died | press **Sign in**. This state is intentional: no codes are shown during automatic retries |
| Bot stops with "unsupported/outdated/incompatible" | press the server's **Test** button | the server protocol is outside Mineflayer's range; the server needs ViaVersion for older clients |
| Bot joins then is kicked at once | log shows a wait/throttle message | leave it: the 60 s floor is working |
| Bot stopped with banned / whitelist / duplicate | the card shows the kick reason | whitelist: add the account name on the server. Duplicate: another bot already runs that account on that host:port |
| `/afk` had no effect | the log shows the command was sent | the server may have no AFK plugin, or a lobby is intercepting; set a different on-join command or raise the join delay in Settings |
| Second bot on the same account starts late | one-at-a-time auth per account | expected |
| Bots lag or the panel is slow at 6+ bots | `systemd-cgtop`, `journalctl` for restarts | the agent is capped at 1 GiB; PLAN.md targets 4–8 bots per 2 GB |
| Port 3005 reachable from another machine | `ss -ltnp \| grep 3005` must show `127.0.0.1` only | stop it; never expose the panel publicly |
| `npm test` fails to find a module | Node version | run it with `/home/paul/.local/node22/bin` first on `PATH` |

## Security notes

- Use a unique panel password and SSH; do not expose port 3005 through a proxy or firewall rule.
- State-changing requests require an allowed Origin and JSON. Sessions are HMAC-signed, HttpOnly, SameSite=Lax cookies.
- Microsoft tokens at rest are protected by Unix file permissions only. Same-user or root compromise can expose them.
- No swap is a host-level risk; the agent/web memory limits are 1 GiB/256 MiB. Real online-bot memory measurements still require the target accounts and servers.
