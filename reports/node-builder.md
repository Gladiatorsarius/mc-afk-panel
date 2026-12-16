# Shared node-builder implementation

## Implemented

- Shared, validated automation library with per-bot enabled attachments and primitive saved variables.
- Idempotent migration of per-bot and global legacy join commands into named Join routines. Command order and `joinDelayMs` are preserved; the legacy execution path is disabled after migration.
- First-join, death/post-death-spawn, dimension-respawn, kick/disconnect, chat/DM/system/action-bar/title, player/entity, threshold, item, block, container, area, interval, Minecraft-time, named/hardcoded-sound, and manual Run triggers.
- Strict saved/run-local/trigger template resolution; typed conditions using constants, variables, trigger values, and live Mineflayer/Prismarine state.
- Nested if/else, bounded repeat and while nodes, and bot + automation + node keyed toggle loops. Existing runs retain graph snapshots; new runs use the latest revision.
- Core and Panel action catalog, including basic public-API wrappers for dig, place, attack, consume, and fish. Stable GUI clicks expose only left/right mode 0. Optional pathfinder/collectblock nodes are separately labelled and load separately installed plugins only when used.
- Movement cleanup restores the previous physics setting and clears controls. Physical actions are serialized per bot. Long-running public API wrappers have bounded timeouts and cancellation cleanup where Mineflayer exposes it.
- Command reply matching with bounded waits and cleanup on match, timeout, cancellation, and disconnect. Dynamic resolved commands require exact/prefix authorization; DM-driven commands independently require an approved original sender.
- Dry runs use the same interpreter with a simulated saved-variable overlay and clock. They do not send messages/webhooks, alter the world or lifecycle, register reply listeners, write saved variables, or leave active/toggle state.
- No-build vanilla JS editor for shared definitions, nested nodes, condition rows, attachments, saved variables, dry runs, and bounded run history. Coverage labels and server-rule warnings are independent.
- A 64 KiB JSON limit is enforced consistently at the web and agent layers. Existing session, Origin, Host, JSON, CSP, Unix-socket, and file-permission controls remain in place.

## Decisions applied

- Global extra commands are included in each bot's migrated Join routine after that bot's own command.
- Deleting a library automation is refused with HTTP 409 while any attachment exists; detach first.
- A second activation cancels the old toggle owner and ends the new run at that toggle node. Nodes before the toggle still execute.
- Manual Run is available offline for Panel-only graphs. A node requiring a live bot fails visibly when offline.
- Ordinary runs may overlap, capped at 32 active runs per bot and 500 execution steps per run. Physical actions are serialized per bot. Run history is capped at 50 records per bot and is memory-only.
- Conditions use one builder-wide AND/OR combinator and strict typed comparisons. Item matching is by item type/name, not NBT/components. Threshold and area triggers fire on transitions, not on every update while the condition remains true.

## Verification

Run with Node 22 (`PATH=/home/paul/.local/node22/bin:$PATH`):

```
$ npm test
versions tests passed
backoff tests passed
auth queue tests passed
bot state-machine tests passed
bulk control tests passed; same-account max concurrent connects: 1
settings tests passed; delays default=1500ms override=50ms; anti-idle looks=1; webhook deliveries=1
automation catalog, validation, and migration tests passed
automation template, condition, loop, toggle, and cancellation tests passed
automation snapshots, toggles, dry runs, command security, replies, movement, and lifecycle tests passed
automation sound, threshold, area, time, interval, chat, collection, and inventory tests passed
agent API startup migration, CRUD, runs, variables, dry-run, and permission tests passed
```

The exact timing values in the pre-existing bot/bulk/settings tests vary per run.

Additional checks:

- `node --check` passed for every agent, web, public UI, and test JavaScript file.
- `git diff --check` passed.
- A static DOM check verified that every literal element id referenced by `app.js` and `automations.js` exists in `index.html`.
- No `innerHTML`, `eval`, `new Function`, or `insertAdjacentHTML` is used by the public UI.
- The API test starts a real isolated agent over its Unix socket, migrates a legacy state file, exercises CRUD/attachments/variables/manual runs/dry runs, verifies HTTP 409 for attached deletion, and checks `0600` state and socket modes. Temporary state is created under the repository's gitignored `data/` directory and removed afterward.

## Not verified / residual limits

- No live Minecraft server, Microsoft account, anti-cheat system, or server-rule behavior was tested. Core action tests use fake Mineflayer clients and installed Mineflayer 4.39.1 API contracts; passing tests do not imply a server permits automation.
- No interactive browser session was used. UI JavaScript syntax, catalog/API contracts, and DOM ids were checked statically.
- `mineflayer-pathfinder` and `mineflayer-collectblock` are not installed here, so their optional live behavior was not exercised.
- Chat/DM classification still depends on Mineflayer's chat-pattern support for the server's message format. Generic system messages remain separate triggers.
- Minecraft-time precision depends on server time updates, especially with physics disabled. Reply/action timeouts bound panel waits but cannot forcibly cancel every internal Mineflayer operation; cleanup uses the public cancellation methods available for each action.
