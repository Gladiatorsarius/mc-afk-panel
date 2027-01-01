# mc-panel

Self-hosted Minecraft Java AFK bot panel: a small web UI, one Node agent process for all bots, and two systemd user services. No database, Docker, Bedrock, map, or per-bot workers. The optional Live View is rendered in your browser. Only the optional Scripts runner needs a native guard build.

See [PLAN.md](PLAN.md) for the locked architecture and phase plan, and `reports/` for verification evidence and unverified items.

## Requirements

- Ubuntu with Node 22 (the units use `/home/paul/.local/node22/bin/node`) and `flock` from util-linux (included on Ubuntu).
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

The password command prompts without echo. Passwords must be at least 12 characters and are rejected if they appear in `scripts/common-passwords.txt` (case-insensitive). That list includes the SecLists 10k-most-common passwords (MIT; see `scripts/common-passwords.LICENSE`). `PANEL_PASSWORD` is available for non-interactive setup, but the interactive prompt is recommended because environment variables can be visible to the same user.

Open the panel only through an SSH local forward:

```sh
ssh -N -L 3005:127.0.0.1:3005 paul@<vps>
```

Then visit <http://localhost:3005>. The web service has no public listener and no application TLS.

For an HTTPS reverse proxy or tunnel, opt in with `PANEL_PUBLIC_ORIGIN=https://panel.example.com` on the `panel-web` service (one exact DNS name, no path or port). The proxy must terminate HTTPS and forward that hostname in `Host` without rewriting the browser's `Origin`. The app remains on loopback and only accepts that exact HTTPS origin for write requests to the public hostname. Public-host cookies are always Secure; local login keeps its existing behavior. No forwarding header is trusted to set the host or client IP, so the app's login limiter treats requests from a local proxy as sharing its local address. Use a private access policy or an edge login rate limit where appropriate.

## Scripts

Write and publish a script in the **Scripts** library, then open **Bots → your bot → Scripts** to attach it. A **Manual** attachment has a **Run now** button. An **Interval** attachment repeats after you press **Start repeat**; set an integer interval from 100 to 86,400,000 ms (for example, 500 ms). The first tick waits a full interval; later ticks align to a shared schedule. Keep each script to one pass through its work rather than looping in the script. Every trigger starts a normal sandboxed run with the same 10-minute wall-clock cap. Busy or missed ticks are skipped unless an eligible higher-priority script can take over from a lower-priority run on that bot.

**Stop repeat** disables future ticks and cancels the current run from that attachment, if there is one. Repeats also stop on a run failure, bot stop/disconnect, or agent restart. Attachments and trigger settings are stored in the panel data directory. **Restart repeat when the bot connects** is off by default. If saved on for an interval, it arms 2 seconds after the bot spawns, including on reconnect or after an agent restart; the first run then waits its normal interval and respects startup commands. Stopping the repeat leaves the checkbox on for the next connection. The checkbox does not change how or when the bot reconnects. The bot's **Scripts** tab shows its recent runs and logs. Window snapshots and token-bound clicks support up to 90 slots (a six-row chest and the 36 player inventory slots).

Drag the six-dot handles in **Attached scripts** to save priority for that bot. The top script is #1. A higher-priority request cancels a lower-priority run and starts only after the old runner and its outstanding bot actions have stopped. Equal or lower priorities do not interrupt. The canceled run never resumes, but an armed repeat can try again on a future tick. There is no backlog of skipped runs. The bot's own **Console → Send** is fixed at #0, above all scripts. If a server inventory is open, Send tries to close it and rechecks after 55 ms, up to five close attempts. If the inventory won't close or the close action doesn't settle, it reports an error without sending the command.


Each attachment can also have up to six **automatic triggers** (24 per bot), independently of its Manual or Interval setting. Add, pause, edit, or delete them in the bot's **Scripts** tab:

- **Chat** matches any complete message added to that bot's chat log: public player chat, whispers, and server, system or plugin messages. Action-bar/HUD lines and the bot's own messages do not trigger scripts. Optionally match literal text with **Contains**, **Exact match**, **Starts with** or **Ends with**, and/or a Minecraft username from the player roster. Matches ignore case. Leave both text and player blank to match every chat message; system messages have no player.
- **At a time** runs once, daily, or weekly at the chosen local date/time and time zone. It uses the same clock and daylight-saving rules as bot schedules. It only runs when the bot is online and ready; it never connects a bot. Missed occurrences and those blocked by equal or higher priorities are skipped, not replayed or retried.

An automatic run uses the same runner and limits as **Run now**. Overlapping chat rules on one attachment share a single attempt. Matching chat is limited to 512 characters, and cooldowns and dispatch limits can drop bursts. `await bot.trigger()` returns a read-only object: `{ type: 'chat', at, sender, text }` for chat or `{ type: 'time', at }` for a clock run (`at` is Unix time in milliseconds; `sender` is `null` when the player is not in the roster or the message is system text). It returns `null` for manual and interval runs. Trigger history records generic outcomes, not message text or senders. A script can deliberately log or act on its input through the existing sandbox API; do not log private message text unless you intend to expose it in script logs.

Scripts can close an open server inventory with `const window = (await bot.snapshot()).window; if (window) await bot.closeWindow(window.token)`. This is the in-game equivalent of closing that GUI. It closes one token-bound window and waits for the bot action to settle. If the token is stale or another inventory opens, the call fails instead of closing the replacement. A script that needs to chat after closing should await the call first.

### Saved script variables

Use `await bot.getVar(key)`, `await bot.setVar(key, value)` and `await bot.deleteVar(key)` inside a script:

```js
const runs = (await bot.getVar('runs')) ?? 0
await bot.setVar('runs', runs + 1)
```

A missing key returns `undefined`; a stored `null` returns `null`. `deleteVar` returns whether it removed a value. Keys are 1-64 ASCII letters, digits, `_`, `.` or `-`. Values are stored as JSON (up to 4 KiB each and 16 KiB total per pair). Use ordinary JSON values, not functions or other JavaScript-only types. A script can make at most 256 variable calls per run. Await changes before ending the script. A committed write stays saved if the script later fails or is stopped; cancellation before the atomic commit leaves the old value in place.

Variables live in the panel data directory and survive new runs, published revisions, reconnects and agent restarts. The namespace belongs to a single script ID and bot ID, not the bot name, trigger or script revision. A different bot or script starts with its own empty namespace. Detaching a script does not erase its state. Values are not included in run history; they are local data, not a secrets vault.

## Scripts runner prerequisites

Scripts adds a build step for its Linux subprocess guard. Verify deployment changes with an isolated panel-service fixture before restarting a live service. On supported Linux x86-64/arm64, use `npm run build:script-guard`; it requires a host C compiler and static libc development files. The binary is built locally, not committed. The systemd user manager must have usable cgroup v2 memory and pids controllers. A run fails closed if the guard, user bus or effective limits are unavailable. In production the runner requires the checked-in panel systemd service's unit binding.

Each run gets its own systemd scope: **256 MiB RAM**, **no swap**, and **32 tasks** (native threads count), separate from the panel service's 1 GiB cap. The launcher checks the kernel settings before running script code, enters the existing namespace/chroot, drops Linux capabilities and installs the subprocess filter. Systemd binds the scope's lifetime to the panel unit; the host launcher also binds to the original panel PID. A stop kills every process in the run scope without relying on the script to handle SIGTERM. The panel stops a run at 10 minutes of elapsed time, with a matching systemd scope backstop. The 10-second CPU limit, memory limits and 30-second per-wait and JavaScript timer limits are unchanged.

The kernel policy denies creation of a new process, not execution of a new image inside the existing process. The trusted launcher must still be able to replace itself with Node. Native Node/libuv threads are allowed; the runner's `node --permission` invocation does not grant child-process or JavaScript Worker permissions. Node denies those JS APIs rather than the kernel filter treating their calls as a distinct type of thread. Namespaces and the restricted tmpfs root with read-only executable and library bindings are separate controls.

The full Scripts test starts an isolated copy of the checked-in panel unit with fake bots. It checks native subprocess denial, a ready runner timing out, two independent scopes with effective limits, a trusted native file/network boundary fixture, cancellation and stop/restart/forced-exit cleanup. A separate disposable GitHub-hosted CI step runs small trusted cgroup counter checks for RAM and task enforcement before the user namespace preflight; it is not run on a VPS. No real Minecraft account or live bot is used. Hosted CI explicitly reports a skip for the real-sandbox tests when its user namespace mapping is unavailable. In that case it still verifies the browser flows with a fake bot and the real script VM/RPC, without claiming OS isolation. Ordinary unit tests, the native guard check and the resource-pressure step are independent. A skip is not an acceptance pass. Local checks do not replace target-host verification.

## Use

1. Add a Microsoft account, choose **Sign in**, and approve the displayed device code at microsoft.com/link.
2. Add a Java server. The panel status-pings it and stores a concrete supported protocol version.
3. Add a bot, select its account and server, optionally set an on-join chat command, and start it.
4. Use the bot controls for start/stop, one/all chat commands, and bulk start/stop. Open a bot’s **Console** for its **Chat** and **Debug** views.
5. Select a bot and open **Bot settings** to configure only that bot. The Minecraft version dropdown lists **Auto** and every version the panel supports, from 1.20 to the newest Mineflayer release. Pick the version that server takes; saving a different version reconnects a running bot with it. Its console and overview are in the same workspace.
6. In a bot's **Console**, enter a command (for example `/home`) and press **Add favorite**. Favorites are shared by bots on that server profile. Choosing a favorite fills the editable command for the bot shown, without sending it. Press **Send** when ready, or **Remove favorite** to remove the exact command from that profile. Up to 20 can be saved; they are never run on join or reconnect.
7. Build the item icons once with `npm run build:icons` (real Minecraft textures baked from the `minecraft-assets` development dependency into the generated `web/item-assets/` directory, which stays out of Git; without it slots show the item's initials). Open **Inventory** for a connected Minecraft 1.21.8 bot to see its armor, offhand, backpack, hotbar and personal crafting slots. The tab updates while visible and highlights the selected hotbar slot. It never shows chest contents or changes items or the bot's selection. Other versions are not enabled for this tab.

7. Build the item icons once with `npm run build:icons` (it bakes the real Minecraft item and block textures
   from the `minecraft-assets` development dependency into the generated `web/item-assets/` directory, which
   stays out of Git; without it the slots show the item's initials). Then open a bot's **Server menu** tab to see
   the menu that its server has already opened. On Java 1.21.8, chest-style windows (including lobby selectors), 3×3 dispensers, hoppers, and shulker boxes let you tap a slot to send a normal left-click. Slots are drawn like a Minecraft chest with the real item icons, and hovering or tapping one shows its name, count and enchantments. The panel shows the carried stack and keeps player slots in a separate section. The tab does not open menus or run scripts, and "Click sent" is not an acceptance message from the Minecraft server. Use it only on servers that permit bots.

### Optional browser Live View

Select a bot, open **Live View**, then choose **Start viewing**. The preview targets Minecraft Java **1.21.8** using Prismarine Viewer's block mesher. It shows nearby loaded blocks from the bot's point of view, not the actual game screen, entities, or custom resource packs. Newer blocks missing from the chosen art use a placeholder cube: when the packaged tables have no model for a block but the atlas carries a texture for it, that texture is drawn on the cube, so pale oak and other recent families look like themselves instead of the magenta missing-texture tile. A shape block takes the material of the family it belongs to (pale oak stairs use the pale oak planks texture), and a block with no texture at all keeps the placeholder. The authenticated stream contains the whole nearby block snapshot needed to reconstruct the scene, including blocks outside the camera's view; it omits block entities and light arrays. Other versions, including 26.1.2, are not enabled.

The optional build uses the real Minecraft block textures and block shapes: it bakes them from the
`minecraft-assets` development dependency at build time, so the art lands in the generated
`web/viewer-assets/` directory and never in Git. Build it with Node 22 before starting or restarting the
web service:

```sh
npm ci
npm run build:viewer
npm prune --omit=dev
```

Normal panel use can still install with `npm ci --omit=dev`. To use your own permitted art, run `npm run build:viewer -- /path/to/local-viewer-art` before pruning. That directory must contain an already baked Prismarine Viewer `models.json` and matching `atlas.png`; a normal Java resource-pack ZIP is not accepted. Keep these files outside Git. A default rebuild replaces any old custom pack with the packaged textures. On a storage-limited VPS, build in a separate checkout or machine and copy only the generated `web/viewer-assets/` directory. See the [browser dependency notices](web/viewer/THIRD-PARTY-NOTICES.txt). The tab uses the existing authenticated SSH-forwarded panel, has no game controls, and does not open another port. One viewer can stream at a time across the panel, within one chunk of the bot on each horizontal axis. Leaving the panel tab, hiding the browser tab, or signing out stops the stream; select **Start viewing** again when you return. If the bot reconnects or changes dimensions with the viewer open, the scene loads a fresh snapshot.

#### Prepare a local textured view

If you already have an unpacked Minecraft Java **1.21.8** `assets/minecraft` directory that you have permission to use, convert its block art locally and build with the output:

```sh
npm run prepare:viewer-art -- /path/to/unpacked/assets/minecraft /path/to/new-local-viewer-art
npm run build:viewer -- /path/to/new-local-viewer-art
```

Use a new output directory outside Git. The preparation step does not download or extract game files, install ZIPs, or upload anything. It reads the normal `blockstates`, `models/block`, and `textures/block` directories, bakes the static block models and textures, and uses the first frame of vertical texture strips. Unsupported blocks such as custom namespaced models may use a placeholder. It does not add animated textures, shaders, entity art, or controls. Use ordinary original colors if you do not have compatible art you can use.

Every bot has its own optional settings: 1.5 s join delay, no extra commands, physics off, and no webhooks by default. Changing settings does not require a web restart; anti-idle applies immediately, a different Minecraft version reconnects that bot at once, and the other join settings apply on the next join or reconnect.

**Chat** is on by default and labels incoming messages as **Player**, **Server**, or **Unknown**. Server echoes and blank lines are retained. Action-bar and HUD updates are not chat and are excluded. **Debug** has its own history for connection activity, including join attempts, kick/rejection reasons and retries, plus outgoing manual and on-join command outcomes without command text or arguments. Sent means the command was submitted to the local client, not that the server accepted it. Each view keeps the most recent 100 entries in memory; nothing is saved as a chat archive. In Chat, consecutive identical messages from the same known source use one entry and show a count such as `message x100`. Another Chat entry breaks the group; elapsed time and Debug activity do not.

Console history is available only in the signed-in panel. Long entries are capped, and history is lost when the agent restarts. Chat and outgoing command outcomes are not written to the service log or saved as a log file. Debug omits the text of outgoing commands. Incoming server replies and echoes are shown as received and may repeat sensitive input. Automatic Console history, state refreshes and stream reconnections do not extend the idle session. Other panel views retain their existing refresh behavior.

### Rules the panel enforces

- One account can run on several different servers. The same account on the **same host:port** is refused, because the two bots would kick each other.
- Starts for the same account are serialized: token refresh and certificate fetch happen one at a time, so a second bot on that account may wait up to a minute. This is deliberate; parallel refreshes corrupt the token cache.
- Deleting an account or server that still has bots attached is blocked. Remove the bots first.
- On-join commands re-run after every reconnect, not just the first join.
- **Auto** uses the status-ping resolver. An explicit choice pins that version and is reused on every reconnect. Changing the version of a running bot reconnects it with the new version immediately.
- Nothing checks a server before a version is offered: every supported version is selectable. If the chosen one does not join, the bot stops with the reason shown, and you pick another version or **Auto**. It never falls back silently.
- Stable patch aliases stay separate in the list. If an alias resolves to the wrong installed dataset, the pinned join uses a representative with the alias's advertised protocol instead (for example, `1.21.2` via `1.21.3`).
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

- When signed in, use panel **Settings → Change password**. Enter the current password and the new password twice. The new password follows the same rules as `set-password`. The CLI is the recovery path if you forget the current password.
- A password change replaces the hash and cookie signing key together. All browser sessions must sign in again; bots keep running. Wrong current-password attempts have their own per-IP lockout (5 in a minute, then 60 seconds).
- Sessions are server-side records in `data/sessions.json`: they expire after 24 hours idle or 7 days absolute, **Sign out** deletes the current session, and **Sign out everywhere** deletes all of them.
- **Backup:** stop the agent, copy `data/` (it holds `state.json`, `state.json.bak`, `auth/<id>/` token caches, `password.json`, `session-secret` on older installs, `sessions.json`, `login-attempts.json`, `password-change-attempts.json`, `security.log`), start the agent. `data/` is equivalent to your accounts — treat a backup of it like a password.
- **Reset:** stop both units, move `data/` aside (or delete it), run `npm run set-password`, start both units. The panel comes back empty; old bots are not restored.
- **Uninstall:** `systemctl --user disable --now panel-agent panel-web`, delete the two unit files, `systemctl --user daemon-reload`, remove the directory.

After the first password change in the updated panel, its signing key lives in `password.json`. If you roll back to an older release, stop the old web service and run **that release's** `set-password` before restarting it so it does not reuse the legacy signing key.

### What is stored where

| Path | Contents |
|---|---|
| `data/state.json` + `.bak` | accounts, servers, bots, settings, schedules, desired state |
| `data/auth/<hash>/` | Microsoft token cache per account; deleting it forces a new sign-in |
| `data/password.json` | panel password hash (scrypt) and cookie signing key, 0600 |
| `data/session-secret` | legacy signing key, read only until the first password change on the updated panel |
| `data/password.lock` | lock file shared by panel and CLI writers; contains no secret |
| `data/sessions.json` | server-side sessions with creation and last-seen times, 0600 |
| `data/login-attempts.json` | per-IP failed-login counters and lock expiries, 0600 |
| `data/password-change-attempts.json` | per-IP failed current-password counters and lock expiries, 0600 |
| `data/security.log` | login and password-change failures, lockouts, and successes (JSON lines), 0600 |
| `data/agent.sock` | agent unix socket, 0600 |

### Schedules

Open **Schedules**, select a bot, and set a local date, time and time zone. A job can start the bot, stop it, submit a command list, or set an uptime window. Run it once, daily, or weekly. For an evening window that ends the next morning, set the end time earlier than the start time. Each bot can have one active uptime window and up to 12 schedules overall.

- The agent runs schedules without an open dashboard. The list shows the next action and its last result. Use bots only on servers that permit them.
- Jobs follow the zone's local clock. If a clock time falls in a daylight saving gap, it runs at the first valid instant after the gap. Repeated clock times use the first occurrence. An uptime window with no duration after adjustment is skipped.
- A window sends a start and a stop; it does not lock controls between those times. After downtime, the agent applies only the latest missed window edge. Changing a window's timing replaces its pending actions. Pausing or deleting it cancels them. None of these changes stops a running bot. Start still needs a valid Microsoft sign-in and an available server.
- Other jobs over one minute late are marked missed. Commands run in list order only while the bot is online, without auto-starting the bot or retrying interrupted sends. If jobs share a clock time, start requests come first and stops last. Submission is not an acknowledgement from Minecraft. Commands are stored in panel state, so don't include secrets.
- The agent must be up and able to save state to send actions. Automatic backup recovery pauses command jobs to avoid replaying a command whose run record was lost. Review schedules and desired bot state after recovering or manually restoring an older backup.

### Environment overrides

`PANEL_DATA_DIR` (data directory), `PANEL_PORT` (default 3005), `PANEL_SOCKET` (default `data/agent.sock`), `PANEL_SECURE=1` (mark the cookie `Secure` when a TLS proxy is in front), `PANEL_PASSWORD` (non-interactive password setup only).

### Isolated QA checkout

`npm run agent` and `npm run web` keep the normal defaults unless that checkout has a local `.panel-qa.json`. Set `dataDir` to an existing private QA data directory, `port` to a dedicated loopback port (for example `3014`), `productionDataDir` to the actual production data directory, and `productionSocket` to the socket of the production panel that normally owns the test accounts. Use absolute paths and verify that both production paths are correct; they can be in different directories. The file is ignored by Git. Do not put passwords or tokens in it.

QA mode requires existing isolated state and panel credentials. Both commands use the configured QA directory; they do not modify the production checkout or start a bot there. QA starts with any number of saved bots. Before a QA bot joins Minecraft, the agent checks the production panel for that account. The join is blocked unless the account has a saved production counterpart and all its production bots are offline, stopped and have no pending retry. A saved QA bot set to running may still reconnect after startup if this check passes. Do not start a production bot on that account until its QA connections have closed. For one terminal, run `npm run dev`: it waits for the isolated agent to be ready, starts web, and stops both on Ctrl+C or if either process exits. It requires `.panel-qa.json` and does not fall back to default data. You can also still run `npm run agent` and `npm run web` separately.

## Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Login says wrong password, then 429 | per-IP limiter: 5 failures in a minute lock that IP for 60 s; `data/security.log` records it | wait 60 s; if you forgot it, rotate with `npm run set-password` |
| `EADDRINUSE` on start | `ss -ltnp \| grep 3005` | stop the other process or set `PANEL_PORT` |
| Agent unit restarting in a loop | `systemctl --user status panel-agent`, `journalctl --user -u panel-agent -n 50` | usually the Node path in the unit; a bad `state.json` is reported and recovered from `.bak` |
| Panel says the agent is offline | `systemctl --user status panel-agent` | the web retries on its own once the agent is back; separate from the bots |
| Device code rejected or expired | codes live ~15 minutes | press **Sign in** again |
| Account shows "sign in required" after being fine | refresh token died | press **Sign in**. This state is intentional: no codes are shown during automatic retries |
| Bot stops with "unsupported/outdated/incompatible" or says its selected version is not supported | press the server's **Test** button to see the version the server reports; choose **Auto** or another version in that bot's **Bot settings** | the server protocol is outside Mineflayer's range, the pinned version does not match the server, or the server needs ViaVersion for older clients |
| Bot joins then is kicked at once | log shows a wait/throttle message | leave it: the 60 s floor is working |
| Bot stopped with banned / whitelist / duplicate | the card shows the kick reason | whitelist: add the account name on the server. Duplicate: another bot already runs that account on that host:port |
| `/afk` had no effect | the log shows the command was sent | the server may have no AFK plugin, or a lobby is intercepting; set a different on-join command or raise the join delay in that bot's **Bot settings** |
| Second bot on the same account starts late | one-at-a-time auth per account | expected |
| Bots lag or the panel is slow at 6+ bots | `systemd-cgtop`, `journalctl` for restarts | the agent is capped at 1 GiB; PLAN.md targets 4–8 bots per 2 GB |
| Port 3005 reachable from another machine | `ss -ltnp \| grep 3005` must show `127.0.0.1` only | stop it; never expose the panel publicly |
| `npm test` fails to find a module | Node version | run it with `/home/paul/.local/node22/bin` first on `PATH` |

## Security notes

- Use a unique panel password (12+ characters, not in the common-password blocklist) and SSH; do not expose port 3005 through a proxy or firewall rule.
- State-changing requests require an allowed Origin and JSON. Sessions are signed, server-side revocable, HttpOnly, SameSite=Lax cookies with 24h idle and 7-day absolute timeouts.
- Failed logins are limited per socket IP (5 per minute, then a 60 s lock), persisted across restarts, and logged to `data/security.log` without passwords. Clients behind the SSH tunnel all appear as `127.0.0.1`, so they share one bucket.
- Microsoft tokens at rest are protected by Unix file permissions only. Same-user or root compromise can expose them.
- No swap is a host-level risk; the agent/web memory limits are 1 GiB/256 MiB. Real online-bot memory measurements still require the target accounts and servers.
