# iTest

**Hand regression testing to an agent you can control.**

AI-first test management platform: manage cases, environments, and plans in one sentence. The space assistant, built on the [pi](https://github.com/badlogic/pi-mono) agent framework, turns "requirement → cases → live verification → solidification → plan execution → attribution" into a conversational workflow — while traditional pages (cases / plans / reports) remain for hands-on refinement.

> 中文文档见 [README.zh-CN.md](README.zh-CN.md) · [Chinese documentation](README.zh-CN.md)

## Read the story first

Recorded scripts break on every change, intent-driven testing is slow and drifts, and with AI coding raising commit frequency, regression ends up being run blind. The article below walks through the design: dual engines for intent-driven and mechanical instructions, cases that self-heal across versions, and automatic case selection based on the blast radius of a change.

**[开源自动化回归测试，交给一个可靠的 Agent](https://mp.weixin.qq.com/s/kgM6LAq_zphtbBPu956v_w)** (WeChat, 中文) — 2026-10-20

## Screenshots

**AI assistant** — describe what you need; the assistant inspects the environment, stages objects for you to confirm, and explains what it can do.

![AI assistant](docs/screenshots/assistant.png)

**Case editing** — every step carries its kind (`AGENT` / mechanical), and unsolidified steps are flagged in place, so you always know what still needs a real browser run.

![Case editing](docs/screenshots/case-edit.png)

**Plan run, live** — the browser runs in real time with a live view, and the timeline records each case with its verdict and attribution.

![Plan run, live](docs/screenshots/plan-run-live.png)

## Why iTest

Regression automation usually gets stuck at three barriers. iTest has an engineering answer for each:

| Industry pain point | iTest's answer |
|---|---|
| Recorded scripts break on every change — scripts bind to page structure and locators, so one version bump invalidates a whole batch of cases | AI live-tests your requirement in a real browser; every step is saved with execution proof (zero acceptance re-runs) |
| Intent-driven testing is slow and unpredictable — every step requires model inference, so speed and token cost both suffer, and behavior changes with context | Dual-mode replay: AI handles exploration and verification, while mechanical steps are solidified and executed by playwright-core at high speed and precision; only when a mechanical step fails does a classifier downgrade to on-the-fly AI execution |
| AI coding accelerates delivery but coverage lags behind — commit frequency grows, yet test assets still rely on manual upkeep | The requirement → case design methodology is built into the assistant's system prompt (`reqDesign.ts`: every case states its stance on normal flow, boundaries, illegal input, state transitions, permissions, etc.), and repo sandbox tools (`repo_read` / `repo_grep` / `static_locator`) anchor cases to real source code, so change impact is no longer assessed by hand |

## Features

- **Dual-mode replay**: two engines — AI-driven (`aiTask`) and mechanical scripts (compiled DSL) — balancing coverage with runtime efficiency
- **AI-native workbench**: the AI assistant spans the whole flow of case generation, debugging, execution, and attribution; natural language leads straight to execution
- **Data-driven testing**: datasets (`/p/:projectId/datasets`) bind to case parameters, one row of data per scenario
- **Self-healing cases**: Test-as-acceptance: steps carry real execution proof at generation time; when page structure shifts, `step_locator_cache` self-heals and recompiles
- **Coverage design built in**: incoming requirements go through a coverage design first (functionality / exception / boundary / security / UIUX — every dimension takes a stance, per `reqDesign.ts` + `packages/shared/coverage.ts`), so expected values are never invented
- **Every target lives in the environment**: one environment holds any number of web / database / SSH / mobile / desktop objects, each type optionally flagging one as default; a case binds its target by name (web) or label (mobile / desktop / db / ssh) and resolves it against the case's environment at execution time — N frontends, N backends, N desktops and N devices coexist without extra projects
- **Exploratory testing sessions**: hand the agent a charter and a persona; it explores in a real browser — one persona, or a parallel persona matrix (QA generalist / novice / power user / accessibility / security) — records findings with evidence screenshots into a ledger, and confirmed findings promote into draft cases
- **Cross-service and cross-case data**: steps capture runtime values (`saveAs` / `{{var}}`) that later cases in the same plan run read back; every named web service auto-injects a `{{web_<name>}}` origin variable, so one case can drive several services without hardcoded hosts
- **Web / desktop / mobile coverage**: Web runs on playwright-core, Electron desktop apps over a token-authed CDP relay, iOS/Android on the agent-device SDK — all managed from one platform

## Architecture

Turborepo monorepo:

- `apps/api`: Node 22 + Express 5 + Drizzle + PostgreSQL + Redis (execution queue worker + plan scheduler)
- `apps/web`: React 19 + Vite + Tailwind v4 + assistant-ui (port 5173)
- `apps/recorder`: Chrome Manifest V3 extension (recording Web cases)
- `apps/api/src/pi`: space assistant backend — pi AgentSession, space tool set (staging / verification / solidification / skills / MCP), SSE event stream; exploration runner and persona matrix (`apps/api/src/pi/exploration`)
- `apps/api/src/execute`: execution engines — playwright-core (Web) / desktop relay over CDP (Electron) / agent-device SDK (mobile) / SSH `runCommand`, AI fallback downgrade, failure attribution
- `packages/shared`: step DSL + Zod schema + replay utilities
- `packages/ui`: design tokens (`tokens.css`) + utility classes

## Ports

| Service | Port |
|---|---|
| Web | 127.0.0.1:5173 |
| API | 127.0.0.1:54321 |
| PostgreSQL | 127.0.0.1:5432 (container `itest-pg`) |
| Redis | 127.0.0.1:6379 (container `itest-redis`) |

## Getting started

```bash
cp .env.example .env   # at least change AUTH_JWT_SECRET / RECORDER_TOKEN_SECRET
pnpm install
pnpm dev   # docker compose brings up PG/Redis → drizzle migrate → turbo starts web + api in parallel
```

Visit http://localhost:5173. Seed account `admin/admin123` (password change forced on first login).

Prerequisites: Docker (for PG/Redis) plus Node 22 and pnpm 9 installed locally.

## Core flow

Four steps to run a regression: **ingest requirement → generate cases → execute and verify → review report**. Requirements come in, reports go out, everything in between is handled by iTest.

1. `/settings` — configure the LLM provider (mock / openai / anthropic / google; leave model blank to use the provider default)
2. `/` — project → version space (`/p/:projectId/v/:versionId/…`): AI assistant / cases / execution plans / execution history / workbench
3. **AI assistant**: Describe a case in one line → AI retrieves similar cases + live-tests the system (`observe` semantic tree / probes) → `collect_case_steps` compiles → save from the staging panel; the live test is watchable in real time (`browser_live`)
4. Traditional path: case detail → "Record supplement" (Chrome extension), "AI supplement steps", "Execute"; steps can be edited, copy-pasted, undone, and recompiled on failure
5. `/p/.../plans` — plan orchestration (link cases + environment + scheduled runs) → execution history includes per-step screenshots and failure attribution

## Environments and targets

An environment (project → Environments) is the single place every channel target is configured; multiple objects of one type coexist in it, each with a label and at most one flagged default:

| Channel | Object payload | Case binding (the reference key) |
|---|---|---|
| Web | scheme / host / port + optional `name`, user/password/loginUrl | `webServiceRef` = object `name`; empty = the environment default |
| Database | connection settings | `sql` steps `dbRef`; empty = the default db object |
| SSH | host / port / user + password or private key | `runCommand` steps `sshRef` |
| Desktop (Electron) | host / port + token | `desktopServiceRef` = object label |
| Mobile (iOS / Android) | os / deviceRef + optional remote endpoint and token | `mobileServiceRef` = object label (plus `appRef.bundleId`) |

- Example: 2 frontends + 2 backends = 4 web objects; 5 desktops and 3 phones are just more rows in the same environment. Devices are only reachable through a case's environment — the label is the reference key, the concrete machine/udid lives in the object payload.
- The environment used at execution resolves through: plan group environment → case default environment → version environment → project default environment.
- An unset device ref uses the environment's flagged default; if that default is incomplete the run fails explicitly rather than silently picking another machine.
- `httpRequest` steps carry no per-step web ref: write an absolute URL, or use the auto-injected `{{web_<name>}}` origin variable of any named web service.

## Exploratory testing

`/p/.../explorations` starts a session from a **charter** plus one or more **personas** (`packages/shared/exploration.ts`: QA generalist, novice, power user, accessibility, security). Picking ≥2 personas launches a parallel persona matrix over the same charter, grouped under one matrix id.

- The agent browses, probes and judges on its own; findings land in a ledger with evidence screenshots and a dev-vs-defect attribution, and confirmed findings promote into draft cases.
- Turn budget and wall clock are configurable (soft budget: exceeding it winds down gracefully and keeps everything discovered); the session trail is persisted as it happens and watchable live.
- The optional code scope points the runner at a repository checkout for read-only grounding.

## Space assistant (pi)

- **Scope**: threads are isolated per version space (`workspacePath ≡ versionId`); the left rail ThreadList supports switch / rename / delete / collapse.
- **Tool set** (`apps/api/src/pi/space/tools/`): inspect_page / announce_plan / manage_cases / manage_scenarios / manage_environments / manage_plans / http_probe / sql_probe / collect_case_steps / manage_skill / manage_mcp / query_history, etc.; plus the desktop live-testing channel `attach_desktop` and repo sandbox tools `repo_ls` / `repo_read` / `repo_grep` / `static_locator` / `repo_run` (`apps/api/src/repo.ts`).
- **Skills**: content lives in an on-disk directory tree (container `skills/` volume; the DB keeps metadata only), with import / edit / script execution; `export-skills-to-disk.mjs` exports before publishing.
- **Suggested follow-ups**: after each answer settles, 3 follow-up suggestions are generated by transcribing the thread.
- **Image attachments**: composer screenshots go straight into the conversation (the model's `input` must declare `image`; a gateway alias model that omits the declaration silently strips images).
- **Session persistence**: AgentSession is in-process memory state (`SessionManager.inMemory()`) — an empty thread list after restarting the api is expected; the DB only stores thread metadata and staged objects.

## Case execution (real browser)

Execution drives local chromium through playwright-core (headless), with per-step screenshots written to `apps/api/screenshots/<reportId>/`.
The chromium binary is **not** downloaded by `pnpm install` — it must already exist locally:

- `npx playwright install chromium` (cached in `~/Library/Caches/ms-playwright` / `~/.cache/ms-playwright`); or
- set `CHROMIUM_PATH` to point at a system chromium.

When a mechanical step fails, a classifier decides whether to downgrade to on-the-fly AI execution (`aiTask`), and the downgrade result is written back into the report; with no browser available it falls back to the mock path and the report says so.

## Loading the Chrome extension

First compile `modules/` with `pnpm --filter @itest/recorder build`, then load the extension:

1. Open `chrome://extensions/`
2. Turn on "Developer mode"
3. "Load unpacked" → select the `apps/recorder/` directory

Across machines, point `RECORDER_PUBLIC_WS_URL` at the API port (`ws://<host>:54321/recorder`); plaintext ws + a token in the query string — never expose it to the public internet.

## Mobile testing

Supports **iOS Simulator** and **Android Emulator**, based on the [agent-device](https://github.com/callstack/agent-device) SDK (`apps/api/src/execute/mobileEngine.ts`).

- Mobile/desktop device objects live inside a test environment (project → Environments); a case binds one by label (`mobileServiceRef` / `desktopServiceRef`), resolved against the bound environment at execution time.
- A case with `platform='mobile'` automatically routes to the MobileEngine on execution; the report header shows a device pill.
- A mobile device object can point at a **remote device machine** (an agent-device proxy on another host) — see [docs/remote-device-machine.md](docs/remote-device-machine.md); or stay in local mode and drive an emulator on the api host — see [docs/local-mobile-emulator.md](docs/local-mobile-emulator.md).
- Manual check: `node apps/api/probe-mobile.mjs` (`DRY_RUN=1` only prints the request sequence).
- Boundaries: no real devices / cloud devices / screen recording.

## Desktop testing (Electron)

Drives an already-running Electron app on another machine through a small relay:

- On the desktop machine, run the relay next to the app (`infra/desktop-node/relay.mjs`; the same copy is served by the web app at `/relay.mjs`, byte-parity pinned by tests) with the app's CDP port, a relay port and a bearer token.
- In the environment, add a **desktop object** (`host` / `port` / token). A case with `platform='desktop'` binds one by label and replays in the app's existing window over CDP (`apps/api/src/execute/desktopEngine.ts`); login preparation, storage state and window strategy are web-only semantics.
- The assistant can attach its live-testing channel to a desktop object mid-conversation (`attach_desktop`), then keep using the normal inspect / observe tools on the app window.
- Boundaries: Electron CDP has no browser-context management (connected with `noDefaults`); a minimized or hidden window stops compositing, so screenshots require the window to be visible; one app window is picked and driven.

## Testing and quality

```bash
pnpm verify  # lint + typecheck + test (web + api)
```

Backend tests require Docker (vitest globalSetup shares one PG container; each test file gets its own database inside it); `apps/api` has `TESTCONTAINERS_RYUK_DISABLED=true` pinned.

## Deployment

`infra/docker/`: `api.Dockerfile` / `web.Dockerfile` (nginx reverse proxy + direct WS passthrough) / `release.sh` + `deploy.sh` (build image → load on remote → roll containers → smoke). In production, migrations are applied automatically by `drizzle-kit push` as the api container starts — there is no separate migrate step. The skills volume is tar-backed up before every deploy.

## Known boundaries

- Assistant thread sessions are in-memory: after an api restart, old threads keep only their metadata (the list is filtered by `messageCount>0` and comes up empty)
- Background threads do not stream: the rail's running indicator is only real for the currently open thread
- Uploads: a single file ≤ 50MB, reused across cases by sha256; multiple files and drag-and-drop are not supported
- Password encryption: AES-256-GCM, key from `ENCRYPTION_KEY` (base64, 32 bytes) — losing it means losing the data for good
- Component recognition covers AntD / Element / iView only; multi-tab recording only takes over derived tabs
- Production must change `AUTH_JWT_SECRET` / `RECORDER_TOKEN_SECRET`, and `ENCRYPTION_KEY` must be configured

## Contributing

Contributions via PR are welcome. The `main` branch is protected: merging requires **at least 1 approving review**, and all conversations must be resolved. Please open an issue to discuss larger changes first, so nobody wastes effort.

- Run `pnpm verify` before committing (lint + typecheck + test) — backend tests require Docker (one shared PG container via vitest globalSetup)
- Do not commit any secrets or credentials: local configuration goes in `.env` (see `.env.example`); `infra/docker/deploy.d/` and `infra/docker/.env.production` are gitignored

## License

This project is licensed under the [Apache License 2.0](LICENSE).

`apps/api/scripts/skill-creator-content/` is a verbatim copy of Anthropic's official `skill-creator` skill, covered by its own Apache-2.0 `LICENSE.txt` (that file is retained unmodified). See [NOTICE](NOTICE) for details.
