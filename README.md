# mc-panel

Self-hosted Minecraft Java AFK bot panel: a small web UI, one Node agent process for all bots, and two systemd user services. No database, build step, Docker, Bedrock, live view, map, or per-bot workers.

See [PLAN.md](PLAN.md) for the locked architecture and phase plan, and `reports/` for verification evidence and unverified items.

## Requirements

- Ubuntu with Node 22 (the units use `/home/paul/.local/node22/bin/node`).
- A Microsoft account with Minecraft Java for each bot account.
- A systemd user session with linger enabled for start-at-boot behavior.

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
3. Add a bot, select its account and server, optionally set an on-join chat command, and start it.
4. Use the bot controls for start/stop, one/all chat commands, bulk start/stop, and the bounded live log tail.

The Settings section is optional and everything is off by default: 1.5 s join delay, no extra commands, physics off, no webhooks, and lean logs. Changing settings does not require a web restart.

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

## Security notes

- Use a unique panel password and SSH; do not expose port 3005 through a proxy or firewall rule.
- State-changing requests require an allowed Origin and JSON. Sessions are HMAC-signed, HttpOnly, SameSite=Lax cookies.
- Microsoft tokens at rest are protected by Unix file permissions only. Same-user or root compromise can expose them.
- No swap is a host-level risk; the agent/web memory limits are 1 GiB/256 MiB. Real online-bot memory measurements still require the target accounts and servers.
