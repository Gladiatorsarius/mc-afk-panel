# Phase 1 — login and accounts

## What works

- `npm run set-password` writes `data/password.json` (scrypt, N=2¹⁵, 32-byte salt, 0600) and rotates `data/session-secret`, invalidating every session.
- Web login: HMAC-signed `HttpOnly`, `SameSite=Lax`, 7-day cookie. `PANEL_SECURE=1` only adds `Secure`.
- Global failure limiter (all traffic is loopback): 5 failures within 60 s → HTTP 429 for 60 s.
- State-changing requests need JSON **and** an allowed `Origin`; every request needs an allowed `Host`.
- Accounts CRUD on the agent; delete is refused while bots are attached and deletes `data/auth/<id>/`.
- Microsoft device-code sign-in uses the single `authOptions(accountId)` factory in `agent/auth.js`. The code is streamed over SSE to the panel; on success the state stores the Microsoft name and clears `needsLogin`.
- One per-account auth queue exists in `agent/auth.js` (`runExclusive`) and is used by the interactive sign-in; phase 3 reuses it for every bot connect.
- SSE endpoint works through the web proxy; frames are flushed at most once per second. Web restart preserves sessions because the secret is on disk.

## Verification (real output)

```
$ curl -s http://127.0.0.1:3005/api/session
{"authenticated":false}

$ curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"password":"x"}' http://127.0.0.1:3005/api/login
403                                   # missing Origin: CSRF guard

wrong password x5 -> 401 401 401 401 401
sixth attempt      -> {"error":"too many attempts","retryAfter":60} (429)

$ curl -s -c cookies -H 'Origin: http://127.0.0.1:3005' -H 'Content-Type: application/json' \
    -d '{"password":"test-password-123"}' http://127.0.0.1:3005/api/login
{"ok":true}
$ curl -s -b cookies http://127.0.0.1:3005/api/session
{"authenticated":true}

$ curl -s -b cookies -H 'Origin: http://127.0.0.1:3005' -H 'Content-Type: application/json' \
    -d '{"label":"Main account"}' http://127.0.0.1:3005/api/accounts
{"account":{"id":"1a342cdeb2c639ca","label":"Main account","name":null,"hasCache":false,"needsLogin":true,...}}
```

Device code streamed to the browser while the account is pending:

```
$ curl -sN -b cookies http://127.0.0.1:3005/api/events   # while login is running
event: hello
data: {"ok":true}

event: state
data: {"at":1797193331966}

event: auth-code
data: {"accountId":"1a342cdeb2c639ca","code":"MUNF3WKD","uri":"https://www.microsoft.com/link","expiresIn":900}
```

Cache layout and state files:

```
$ stat -c '%a %n' data data/auth data/auth/1a342cdeb2c639ca data/state.json data/state.json.bak
700 data
700 data/auth
700 data/auth/1a342cdeb2c639ca
600 data/state.json
600 data/state.json.bak

$ ls data/auth
1a342cdeb2c639ca              # after deleting the second account, only the kept one remains
```

Account deletion removed the deleted account's cache directory; state survived an agent restart and a web restart kept the cookie valid.

## Deviations / notes

- **Microsoft approval could not be tested**: there is no Microsoft account available to this host. The device code is generated and streamed (evidence above), but “approve → ready with Microsoft name”, “restart → still ready, no new code”, and token reuse are **unverified**. The sign-in code path uses prismarine-auth's `getMinecraftJavaToken({ fetchProfile: true, fetchCertificates: false })`; cache reuse is prismarine-auth's own file cache keyed by `hash(accountId)_live-cache.json`, which is why the same `authOptions` must be passed to Mineflayer in phase 3.
- `hasCache` is computed from the presence of files in `data/auth/<id>/`. prismarine-auth writes its live/msal caches as soon as device polling starts, so the flag can be true while the account is still pending. The UI treats an account as ready only when the Microsoft name is stored; `hasCache` is only cache-presence.
- A test account (`Main account`) and a test panel password (`test-password-123`) are present in the ignored `data/` directory for later phases. They are not committed.

## Blocked

- Live Microsoft sign-in approval: no account available. Recorded, not faked.

## Reviewer

- `t3_thread_send` is not exposed as a native tool in this session; the trigger was delivered through the T3 ACP bridge (`T3_ACP_MCP_NODE ... acp-mcp-call t3_thread_send`), which returned `status: starting`.
