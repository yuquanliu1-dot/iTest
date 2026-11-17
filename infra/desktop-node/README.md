# Desktop execution node (Electron)

A dedicated LAN machine hosting the desktop SUT (Electron app). The iTest platform drives the app
over CDP through a token-authed TCP relay — Chromium binds its DevTools server to `127.0.0.1` and
ignores `--remote-debugging-address`, so the relay is the only cross-host transport.

```
iTest api (playwright-core connectOverCDP)
  → node machine :9444  relay.mjs (Bearer token)
    → 127.0.0.1:9333  app DevTools server
```

## 1. Launch the SUT with CDP enabled

```bash
# Linux example — port is the loopback CDP port the relay forwards to
./myapp --remote-debugging-port=9333 --remote-allow-origins=*
```

- `--remote-debugging-port`: the app's DevTools server, loopback only (by design).
- `--remote-allow-origins=*`: Chromium ≥111 validates the WS upgrade's Origin header; playwright
  sends none, so this flag avoids a whole failure class on hardening levels.
- The app must be already running when a case executes (attach semantics — iTest never launches or
  kills it; windows stay alive between runs).

## 2. Start the relay

```bash
RELAY_TOKEN=<long-random-string> RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs
```

- `RELAY_TOKEN`: required. Generate once (`openssl rand -hex 24`); this exact value goes into the
  iTest execution-node form. Stored encrypted (AES-256-GCM) on the platform side.
- The relay trims surrounding whitespace from `RELAY_TOKEN` and prints its **length** on startup
  (`token auth enabled, 48-char token`) — never the token itself. If the probe says the token is
  wrong while both sides look identical, compare that length against the form's token. In Windows
  cmd, always quote assignments (`set "RELAY_TOKEN=…" && …`): in the unquoted `set K=V && next`
  form cmd keeps the space before `&&` inside `V`, so the relay would authenticate `…c51d ` and
  deny every request with `denied connection (bad token: got 49 chars, expected 48)`.
- The relay authenticates every TCP connection by inspecting the first HTTP request head for
  `Authorization: Bearer <RELAY_TOKEN>`; anything else gets 401 and is closed before a single byte
  reaches the app.
- If the token is right but the app's loopback DevTools port refuses the connection, the relay
  answers **502** (body: `relay: cannot reach the app DevTools port <CDP_PORT> (<reason>)`). That is
  deliberately not a 401: the platform's probe turns a 502 into "start the app / check CDP_PORT",
  whereas a 401 would wrongly tell you to regenerate the token.

## 3. Register the node in iTest

Project → execution nodes → new:

- **name**: display name (unique in the project)
- **host**: the node machine's **LAN IP** (e.g. `10.0.0.5`). Use an IP literal — Chromium's DevTools
  Host check rejects DNS names. This is also what keeps the CDP handshake looping back through the
  relay: the app echoes the request's Host header into `webSocketDebuggerUrl`, and playwright
  connects to that authority for the WebSocket hop.
- **port**: `9444` (the relay's listen port, not the app's CDP port)
- **token**: `RELAY_TOKEN` from step 2

Use「探测」(probe) to verify: a successful probe lists the app's open windows (title + URL).

## 4. Bind and run

Switch a case's platform to 桌面端 (desktop), pick the node, compile steps as usual, run. Steps
replay inside the app's open window; screenshots/reports flow through the normal web pipeline.

### Locator notes (desktop cases)

- Same locator strategies as web: `role` / `text` / `css` / `xpath` / `testId`. The mobile-only
  strategies (`accessibilityId` / `label` / `predicate`) are rejected by the web machinery this path
  reuses.
- For Electron UI built on aria attributes, use CSS attribute selectors, e.g.
  `css [aria-label="Search: Type Search Term and press Enter to search"]`.
- Locators must resolve uniquely (multi-match is a failure, same as web).
- `screenshot` action names must end in `.png` (Playwright infers the image type from the
  extension; a bare name fails with `unsupported mime type "null"`).

## Limitations (MVP)

- **Electron without browser-context management**: older Electron builds (e.g. Electron 22 / Chrome
  108) reject `Browser.setDownloadBehavior` with a `browserContextId`. The platform connects with
  `noDefaults: true` so playwright skips its default-context overrides; without that, every probe
  fails with `Protocol error (Browser.setDownloadBehavior): Browser context management is not
  supported` even though the relay and token are fine. The window list still works — the app's
  existing window is adopted as-is.
- One app per node (the relay forwards to a single loopback CDP port). Bind distinct nodes per app.
- Each case execution opens a fresh CDP connection and disconnects afterwards; app instances keep
  running (no per-case restart, no login-state reset).
- No zombie-node heartbeat yet: a dead node surfaces as `EngineUnavailable` on the first failing
  report.
