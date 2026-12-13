# mc-panel

Self-hosted Minecraft Java AFK bot panel: a small web UI, one agent process that owns the bots, two systemd user services.

See [PLAN.md](PLAN.md) for the architecture, the phase plan and the constraints.

## Run (once built)

```
npm ci --omit=dev
npm run set-password
systemctl --user enable --now panel-agent panel-web
ssh -N -L 3005:127.0.0.1:3005 paul@<vps>
```

Then open <http://localhost:3005>.
