# Assistant Desktop Live-Testing Channel (attach_desktop) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the assistant's live-testing channel a desktop branch — an explicit `attach_desktop` tool that attaches to the environment's desktop object (Electron via relay.mjs CDP), with observe/click/fill/collect_case_steps working on the desktop window, navigate rejected, and `platform='desktop'` plumbed through the whole staging chain into `test_cases`.

**Architecture:** `attachDesktopChannel` (in `assistantBrowser.ts`, parallel to `bootstrapInto`) replaces the thread's web channel: disconnect-only close of the web browser, retire the old env pool, `chromium.connectOverCDP(Bearer, noDefaults)` — verbatim DesktopEngine connection params — then adopt the first real window, clear the trail, rebuild the live view on the same key, and rewrite the shared `deps` in place (`desktop:true`, empty scope whitelist, no credential substitution, 5s screenshot probe instead of the 30s vision probe). The stage chain carries `platform` from the `stage_case` tool through `ai_stage_cases.platform` to the save route, which auto-binds the environment's default desktop object label for desktop cases.

**Tech Stack:** playwright-core (`connectOverCDP`), drizzle/pg, zod + TypeBox dual validation, vitest + testcontainers Postgres, React + i18next.

**Spec:** `docs/superpowers/specs/2026-11-17-assistant-desktop-channel-design.md` (approved).

---

## Conventions for every task

- Run API tests from `apps/api`: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/<file>.test.ts`. Expected tail for a green run: `Test Files  1 passed` / `Tests  N passed`.
- Typecheck: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck` (web: `cd apps/web && pnpm typecheck`).
- **Parallel-session discipline:** other sessions have WIP in this repo. `git add` ONLY the files listed in the task. Never `git add -A` / `git add .`.
- Comments in code are written in English (repo discipline). User-facing error strings stay Chinese (they are model/UI-facing copy, same as the rest of the tool layer).
- No mobile authoring channel, no solidify-service desktop branch, no desktop→web navigation switch-back — do not build them.

---

### Task 1: Export `pickWindow` from desktopEngine.ts

`attachDesktopChannel` reuses the DesktopEngine's window-adoption rule verbatim; it is currently module-private.

**Files:**
- Modify: `apps/api/src/execute/desktopEngine.ts:122`

- [ ] **Step 1: Make the function exported**

At `apps/api/src/execute/desktopEngine.ts` around line 122, change:

```ts
function pickWindow(context: BrowserContext): Page | null {
```

to:

```ts
/** First page whose URL is not about:blank (fallback: the first page). Shared with the assistant desktop attach channel. */
export function pickWindow(context: BrowserContext): Page | null {
```

- [ ] **Step 2: Verify it compiles**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/execute/desktopEngine.ts
git commit -m "refactor(api): export pickWindow for the assistant desktop attach channel"
```

---

### Task 2: `desktop` flag on ToolDeps + navigate gate (TDD)

The navigate tool is the only one with no desktop semantics; everything else (observe/click/fill/press/select/scroll/back/wait/read_text/screenshot) is window-relative and works unchanged on an Electron page. `back` stays ungated (harmless on a desktop page, per spec).

**Files:**
- Modify: `apps/api/src/pi/browser-tools/observe.ts` (ToolDeps interface, line ~35)
- Modify: `apps/api/src/pi/browser-tools/browser.ts` (createNavigateTool, line ~186)
- Test: `apps/api/test/navigate-desktop-gate.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/navigate-desktop-gate.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { createNavigateTool } from '../src/pi/browser-tools/browser.js';
import type { ToolDeps } from '../src/pi/browser-tools/observe.js';

/** navigate is the only tool with no desktop semantics: attached to an Electron window there is
 *  nothing to navigate — the app's current state is the starting point (DesktopEngine convention). */
describe('navigate desktop gate', () => {
  const textOf = (r: unknown) =>
    (r as { content?: Array<{ type: string; text: string }> }).content?.map((c) => c.text).join('') ?? '';

  it('deps.desktop=true → navigate 拒收并指引改用 observe', async () => {
    const tool = createNavigateTool({ desktop: true } as unknown as ToolDeps);
    const r = await tool.execute('c1', { url: 'https://sut.example.com/app' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('桌面实测通道不支持 navigate');
    expect(textOf(r)).toContain('observe');
  });

  it('deps.desktop 未置位 → 原逻辑不变（非法 URL 仍报格式错，且先于 desktop 闸）', async () => {
    const tool = createNavigateTool({ desktop: false, scopeOrigins: [] } as unknown as ToolDeps);
    const r = await tool.execute('c1', { url: 'not-a-url' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('http/https');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/navigate-desktop-gate.test.ts`
Expected: FAIL — first case gets the scope/URL error instead of the desktop message (and TypeScript may flag `desktop` on the object literal depending on the cast; the `as unknown as ToolDeps` cast keeps the test compilable, the failure is behavioral).

- [ ] **Step 3: Add the flag to ToolDeps**

In `apps/api/src/pi/browser-tools/observe.ts`, inside `export interface ToolDeps` (after `valueSub?`, before `onFatal?`), add:

```ts
  /** Desktop attach mode (attach_desktop channel): navigate is rejected (no navigation semantics on
   *  an Electron window); scope/destructive gates still apply to the desktop window's actions. */
  desktop?: boolean;
```

- [ ] **Step 4: Gate navigate**

In `apps/api/src/pi/browser-tools/browser.ts`, `createNavigateTool`'s `execute` — insert at the very top, before the URL regex check:

```ts
    execute: async (_toolCallId, params) => {
      if (deps.desktop) {
        return toolErr(
          '桌面实测通道不支持 navigate',
          'navigate: error 桌面实测通道不支持 navigate——已附着在桌面应用的现有窗口上，应用当前状态即起点。用 observe 看当前界面元素再操作。',
        );
      }
      const url = params.url.trim();
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/navigate-desktop-gate.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/pi/browser-tools/observe.ts apps/api/src/pi/browser-tools/browser.ts apps/api/test/navigate-desktop-gate.test.ts
git commit -m "feat(api): desktop attach mode flag + navigate gate for the assistant live-testing channel"
```

---

### Task 3: `attachDesktopChannel` in assistantBrowser.ts (TDD)

Implements spec §3.1 (the 9-step flow) and §5 (error mapping). Mode replace semantics: a web channel's browser is disconnected (close on a `connectOverCDP` browser is disconnect-only) and its env pool retired; a failure after the replace point tears the whole channel down and resets the shared deps — a stale `deps.page` would otherwise make the next ensure skip re-bootstrap (zombie channel).

**Files:**
- Modify: `apps/api/src/pi/space/assistantBrowser.ts`
- Test: `apps/api/test/assistant-desktop-attach.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/assistant-desktop-attach.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { resolveEnv, registerLiveView, connectOverCDP, launch, pickWindow } = vi.hoisted(() => ({
  resolveEnv: vi.fn(),
  registerLiveView: vi.fn(),
  connectOverCDP: vi.fn(),
  launch: vi.fn(),
  // Faithful copy of desktopEngine.pickWindow: keeps the test graph isolated from engine.js/cdp.js
  pickWindow: vi.fn((context: { pages: () => Array<{ url: () => string }> }) => {
    const pages = context.pages();
    if (pages.length === 0) return null;
    return pages.find((p) => p.url() && p.url() !== 'about:blank') ?? pages[0]!;
  }),
}));

vi.mock('../src/pi/space/session.js', () => ({ emitThreadEvent: vi.fn() }));
vi.mock('../src/execute/envContext.js', () => ({ resolveEnv }));
vi.mock('../src/execute/liveView.js', () => ({ registerLiveView }));
vi.mock('../src/pi/exploration/model.js', () => ({ visionProbeFailure: vi.fn(async () => null) }));
vi.mock('../src/execute/desktopEngine.js', () => ({ pickWindow }));
vi.mock('playwright-core', () => ({ chromium: { launch, connectOverCDP } }));

import {
  attachDesktopChannel,
  noteTrail,
  trailSnapshot,
  envOf,
  ensureAssistantBrowser,
} from '../src/pi/space/assistantBrowser.js';
import type { SpaceToolsContext } from '../src/pi/space/tools/context.js';
import type { ToolDeps } from '../src/pi/browser-tools/observe.js';

function makeCtx(): SpaceToolsContext {
  return {
    threadId: 'th1',
    versionId: 'v1',
    projectId: 'p1',
    repo: { cwd: null, issue: null, noRepo: true },
    emit: vi.fn(),
    createdByUserId: null,
    manager: true,
  };
}

function makeDeps(): ToolDeps {
  return {
    page: null as never,
    vision: true,
    scopeOrigins: ['/legacy-origin'],
    valueSub: (v: string) => v,
    allowDestructive: false,
  };
}

function makeEntry(over: Record<string, unknown> = {}) {
  return { label: 'Tester', host: '10.0.0.8', port: 9222, token: 'tok', enabled: true, isDefault: true, ...over };
}

function makeEnvCtx(entry: ReturnType<typeof makeEntry> | null) {
  return {
    envId: 'e1',
    envName: 'Env',
    webServices: [],
    baseUrl: '',
    dbs: [],
    logins: new Map(),
    resolveLogin: () => null,
    resolveDesktopEntry: vi.fn(() => entry),
    close: vi.fn(async () => {}),
  };
}

function makePage(url: string, opts: { shotFails?: boolean } = {}) {
  return {
    url: () => url,
    title: vi.fn(async () => 'MainWindow'),
    screenshot: opts.shotFails ? vi.fn(async () => { throw new Error('timed out'); }) : vi.fn(async () => Buffer.from('png')),
  };
}

function makeBrowser(pages: unknown[]) {
  return {
    contexts: () => [{ pages: () => pages }],
    close: vi.fn(async () => {}),
  };
}

/** registerLiveView stub: same-key teardown contract is exercised via the returned handle's close spy. */
function stubLive() {
  const handle = { key: 'assistant:th1', setPage: vi.fn(), close: vi.fn() };
  registerLiveView.mockReturnValue(handle);
  return handle;
}

describe('attachDesktopChannel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('附着成功：connectOverCDP 带 Bearer/noDefaults/15s，收养真实窗口，deps/trail/live 各就各位', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const page = makePage('file:///app/index.html');
    const browser = makeBrowser([makePage('about:blank'), page]);
    connectOverCDP.mockResolvedValue(browser);
    const live = stubLive();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);

    noteTrail('th1', { type: 'navigate', target: 'https://old.example.com', ok: true });

    const info = await attachDesktopChannel(ctx, deps);

    expect(connectOverCDP).toHaveBeenCalledWith('http://10.0.0.8:9222', {
      headers: { Authorization: 'Bearer tok' },
      noDefaults: true,
      timeout: 15_000,
    });
    expect(deps.page).toBe(page);
    expect(deps.desktop).toBe(true);
    expect(deps.scopeOrigins).toEqual([]);
    expect(deps.valueSub).toBeUndefined();
    expect(deps.vision).toBe(true);
    expect(trailSnapshot('th1')).toEqual([]);
    expect(live.setPage).toHaveBeenCalledWith(page);
    expect(ctx.emit).toHaveBeenCalledWith({ type: 'browser_live', phase: 'start', liveUrl: '/api/assistant/threads/th1/live/assistant:th1' });
    expect(envOf('th1')).toBe(envCtx);
    expect(info).toContain('Tester');
    expect(info).toContain('platform:"desktop"');
  });

  it('再次附着（换通道）→ 先断开旧 browser、退役旧 envCtx，轨迹清空', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const entry1 = makeEntry({ label: 'TesterA' });
    const env1 = makeEnvCtx(entry1);
    const browser1 = makeBrowser([makePage('file:///a.html')]);
    resolveEnv.mockResolvedValue(env1);
    connectOverCDP.mockResolvedValueOnce(browser1);
    stubLive();
    await attachDesktopChannel(ctx, deps);

    const page2 = makePage('file:///b.html');
    const browser2 = makeBrowser([page2]);
    const env2 = makeEnvCtx(makeEntry({ label: 'TesterB' }));
    resolveEnv.mockResolvedValue(env2);
    connectOverCDP.mockResolvedValueOnce(browser2);
    noteTrail('th1', { type: 'click', target: '#x', ok: true });

    const info = await attachDesktopChannel(ctx, deps, 'TesterB');

    expect(browser1.close).toHaveBeenCalled();
    expect(env1.close).toHaveBeenCalled();
    expect(trailSnapshot('th1')).toEqual([]);
    expect(deps.page).toBe(page2);
    expect(info).toContain('TesterB');
  });

  it('label 未命中 → 报错点名对象，connectOverCDP 不发起，新 envCtx 关闭', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(null);
    resolveEnv.mockResolvedValue(envCtx);

    await expect(attachDesktopChannel(ctx, deps, 'Ghost')).rejects.toThrow(/Ghost/);
    expect(connectOverCDP).not.toHaveBeenCalled();
    expect(envCtx.close).toHaveBeenCalled();
    expect(envOf('th1')).toBeNull();
  });

  it('连接失败 → 可下一步提示报错；通道整体拆除，deps.page/deps.desktop 复位（防 zombie）', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);
    connectOverCDP.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/无法连接桌面机 10\.0\.0\.8:9222/);
    expect(envCtx.close).toHaveBeenCalled();
    expect(envOf('th1')).toBeNull();
    expect(deps.page).toBeNull();
    expect(deps.desktop).toBe(false);
  });

  it('contexts 为空（应用未启动）→ 报错并断开 CDP', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);
    const browser = { contexts: () => [], close: vi.fn(async () => {}) };
    connectOverCDP.mockResolvedValue(browser);

    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/浏览器上下文/);
    expect(browser.close).toHaveBeenCalled();
  });

  it('无任何窗口 → 报错提示确认主窗口已打开', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);
    const browser = makeBrowser([]);
    connectOverCDP.mockResolvedValue(browser);

    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/窗口/);
  });

  it('entry 停用 / 缺 token → 各自报错', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envOff = makeEnvCtx(makeEntry({ enabled: false }));
    resolveEnv.mockResolvedValue(envOff);
    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/已停用/);

    const envNoTok = makeEnvCtx(makeEntry({ token: undefined }));
    resolveEnv.mockResolvedValue(envNoTok);
    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/令牌/);
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it('窗口最小化（截图超时）→ 附着成功但 vision=false，返回文案说明语义树可用', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);
    const page = makePage('file:///app/index.html', { shotFails: true });
    connectOverCDP.mockResolvedValue(makeBrowser([page]));
    stubLive();

    const info = await attachDesktopChannel(ctx, deps);

    expect(deps.vision).toBe(false);
    expect(deps.desktop).toBe(true);
    expect(info).toContain('最小化');
  });

  it('附着成功后再走 ensure（桌面通道存活）→ 不再 bootstrap web（deps.page 已就位）', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    resolveEnv.mockResolvedValue(makeEnvCtx(makeEntry()));
    connectOverCDP.mockResolvedValue(makeBrowser([makePage('file:///app/index.html')]));
    stubLive();
    await attachDesktopChannel(ctx, deps);
    await expect(ensureAssistantBrowser(ctx, deps)).resolves.toBe(deps);
    expect(launch).not.toHaveBeenCalled();
    expect(connectOverCDP).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/assistant-desktop-attach.test.ts`
Expected: FAIL — `attachDesktopChannel` is not exported from assistantBrowser.js.

- [ ] **Step 3: Implement attachDesktopChannel**

In `apps/api/src/pi/space/assistantBrowser.ts`:

1. Add the import (the file already imports `type { Browser, Page }` and `{ chromium }` from playwright-core):

```ts
import { pickWindow } from '../../execute/desktopEngine.js';
```

2. Append after `bootstrapInto` (before `bumpIdle`):

```ts
/**
 * Attach the thread's live-testing channel to the environment's desktop object (Electron app via
 * its relay.mjs CDP endpoint). Replaces any existing web channel — one deps object + one live
 * view per thread, so every other tool keeps working unchanged on the desktop window.
 *
 * Failure semantics: after the mode-replace point (old browser disconnected, old pool retired,
 * new envCtx installed) any failure tears the WHOLE channel down and resets the shared deps —
 * tools hold deps by reference, so a stale non-null deps.page would make the next
 * ensureAssistantBrowser skip re-bootstrap (zombie channel serving a dead page).
 */
export async function attachDesktopChannel(
  ctx: SpaceToolsContext,
  deps: ToolDeps,
  label?: string,
): Promise<string> {
  let ch = channels.get(ctx.threadId);
  if (!ch) {
    ch = { deps, envCtx: null, browser: null, live: null, trail: [], idleTimer: null, emit: ctx.emit };
  }
  const envCtx = await resolveEnv({ versionId: ctx.versionId }, { expectedProjectId: ctx.projectId });
  let replaced = false;
  try {
    const entry = envCtx.resolveDesktopEntry(label ?? null);
    if (!entry) {
      throw new Error(
        label
          ? `环境没有可用的桌面端对象「${label}」：先在 项目→环境 里添加桌面端对象（host/port/token），或改用环境里已配置的对象名`
          : '环境没有可用的桌面端对象：先在 项目→环境 里添加桌面端对象（host/port/token），或在对话里指明对象名',
      );
    }
    if (!entry.enabled) throw new Error(`桌面端对象 ${entry.label} 已停用：在环境管理里启用后再试`);
    if (!entry.token) throw new Error(`桌面端对象 ${entry.label} 缺少令牌：在环境管理里补齐 token`);
    // Mode replace: disconnect the existing web browser (close() on a connectOverCDP browser is
    // disconnect-only — the desktop app is NOT touched) and retire the old web connection pool.
    if (ch.browser) {
      await ch.browser.close().catch(() => {});
      ch.browser = null;
    }
    const oldEnv = ch.envCtx;
    ch.envCtx = envCtx;
    replaced = true;
    if (oldEnv) await oldEnv.close().catch(() => {});
    let browser: Browser;
    try {
      // Verbatim DesktopEngine connection contract (noDefaults: Electron CDP lacks browser-context management).
      browser = await chromium.connectOverCDP(`http://${entry.host}:${entry.port}`, {
        headers: { Authorization: `Bearer ${entry.token}` },
        noDefaults: true,
        timeout: 15_000,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`无法连接桌面机 ${entry.host}:${entry.port}（15s 超时）：确认该机 relay.mjs 在跑、端口/令牌与环境配置一致（${msg.slice(0, 120)}）`);
    }
    ch.browser = browser;
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error('已连上中继但应用没有浏览器上下文：确认被测应用已在桌面机上启动且带 --remote-debugging-port');
    }
    const page = pickWindow(context);
    if (!page) throw new Error('应用没有可操作的窗口：确认主窗口已打开');
    // Minimized windows stop compositing (visibilityState=hidden) and page.screenshot hangs — decide
    // vision with a short screenshot probe instead of the 30s visionProbeFailure. The a11y semantic
    // tree (observe) is unaffected either way.
    const shotsOk = await page.screenshot({ timeout: 5_000 }).then(() => true).catch(() => false);
    deps.page = page;
    deps.desktop = true;
    deps.scopeOrigins = [];
    deps.valueSub = undefined;
    deps.vision = shotsOk;
    // Web + desktop actions must never mix into one collect_case_steps compile.
    ch.trail.length = 0;
    ch.live?.close();
    ch.live = registerLiveView(`assistant:${ctx.threadId}`);
    ch.live.setPage(page);
    ctx.emit({ type: 'browser_live', phase: 'start', liveUrl: liveUrlOf(ctx.threadId, ch.live.key) });
    ch.emit = ctx.emit;
    channels.set(ctx.threadId, ch);
    bumpIdle(ctx.threadId);
    const title = await page.title().catch(() => '');
    return [
      `已附着桌面端「${entry.label}」窗口「${title}」（${page.url()}）。`,
      shotsOk
        ? '截图与 live view 可用。'
        : '窗口最小化中：截图/live view 暂不可用，语义树（observe）仍可用——需要截图取证时请用户把窗口恢复显示。',
      'navigate 不可用：应用当前状态即起点。下一步用 observe 看语义树再 click/fill；桌面用例 stage_case 必须带 platform:"desktop"。',
    ].join('');
  } catch (e) {
    await envCtx.close().catch(() => {});
    if (replaced) {
      if (ch.browser) {
        await ch.browser.close().catch(() => {});
        ch.browser = null;
      }
      await dropChannel(ctx.threadId);
      deps.page = null as unknown as Page;
      deps.desktop = false;
    }
    throw e;
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/assistant-desktop-attach.test.ts`
Expected: PASS (9 tests).

- [ ] **Step 5: Regression — existing assistant browser tests**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/assistant-browser.test.ts`
Expected: PASS (unchanged behavior).

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/pi/space/assistantBrowser.ts apps/api/test/assistant-desktop-attach.test.ts
git commit -m "feat(api): attachDesktopChannel — assistant live-testing channel attaches to the env desktop object over relay CDP"
```

---

### Task 4: `attach_desktop` tool registration (nativeTools.ts) + toolset test update

The tool is registered **unwrapped**: `wrap`'s lazy `ensureAssistantBrowser` would bootstrap the web browser first, which is exactly what attach replaces.

**Files:**
- Modify: `apps/api/src/pi/space/nativeTools.ts`
- Modify: `apps/api/test/space-native-tools.test.ts` (15→16 tool names + attachDesktopChannel mock + new tests)

- [ ] **Step 1: Update the toolset test (failing)**

In `apps/api/test/space-native-tools.test.ts`:

1. Extend the module mock (lines 19-27):

```ts
vi.mock('../src/pi/space/assistantBrowser.js', () => ({
  ensureAssistantBrowser: vi.fn(),
  noteTrail: vi.fn(),
  trailSnapshot: vi.fn(() => []),
  setDestructiveAllowed: vi.fn(),
  dropChannel: vi.fn(async () => {}),
  envOf: vi.fn(() => null),
  channelCount: vi.fn(() => 0),
  attachDesktopChannel: vi.fn(),
}));
```

2. Add to the import from assistantBrowser.js (line 39-44): `attachDesktopChannel,`

3. Update `EXPECTED_NAMES` (lines 47-51) and the length assertion (line 104):

```ts
const EXPECTED_NAMES = [
  'navigate', 'click', 'fill', 'press', 'select', 'scroll', 'back', 'wait',
  'observe', 'screenshot', 'read_text',
  'http_probe', 'sql_probe', 'collect_case_steps', 'authorize_destructive',
  'attach_desktop',
];
```

```ts
    expect(tools).toHaveLength(16);
```

4. Add two tests inside `describe('buildSpaceNativeTools')` (after the http_probe test):

```ts
  it('attach_desktop 未被 wrap：直接调 attachDesktopChannel（不发 web ensure），成功 toolOk', async () => {
    const ctx = makeCtx();
    vi.mocked(attachDesktopChannel).mockResolvedValue('已附着桌面端「Tester」窗口「Main」。');
    const tools = buildSpaceNativeTools(ctx);
    const attach = tools.find((t) => t.name === 'attach_desktop')!;
    const r = await attach.execute('c1', {});
    expect(r.isError).toBeFalsy();
    expect(ensureAssistantBrowser).not.toHaveBeenCalled();
    const [calledCtx, calledDeps, calledLabel] = vi.mocked(attachDesktopChannel).mock.calls[0] as unknown as [
      SpaceToolsContext,
      { page: unknown },
      string | undefined,
    ];
    expect(calledCtx.threadId).toBe('t-1');
    expect(calledDeps).toBeDefined();
    expect(calledLabel).toBeUndefined();
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toContain('Tester');
  });

  it('attach_desktop 失败 → toolErr 带下一步提示（不抛异常打断 agent loop）', async () => {
    const tools = buildSpaceNativeTools(makeCtx());
    vi.mocked(attachDesktopChannel).mockRejectedValue(new Error('环境没有可用的桌面端对象'));
    const attach = tools.find((t) => t.name === 'attach_desktop')!;
    const r = await attach.execute('c1', { label: 'X' });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toContain('attach_desktop: error');
    expect(text).toContain('环境没有可用的桌面端对象');
  });
```

Also update the file-header comment "the 15-tool name set" → "the 16-tool name set (…+ attach_desktop)".

- [ ] **Step 2: Run to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/space-native-tools.test.ts`
Expected: FAIL — no `attach_desktop` in the toolset (name-set test), `attachDesktopChannel` mock never called.

- [ ] **Step 3: Register the tool**

In `apps/api/src/pi/space/nativeTools.ts`:

1. Add `attachDesktopChannel` to the import block from `./assistantBrowser.js` (lines 39-46).
2. Insert between the `wrap(createSqlProbeTool(...))` entry (line ~127) and the `collect_case_steps` entry (line ~129):

```ts
    // Desktop attach — NOT wrapped: wrap's lazy ensure would bootstrap the web browser first,
    // which is exactly the channel attachDesktopChannel replaces. It swaps the thread's channel
    // to the env's desktop object (Electron via relay CDP) and rewrites the shared deps in place.
    defineTool({
      name: 'attach_desktop',
      label: 'attach_desktop',
      description:
        '附着到环境桌面端对象的现有应用窗口（attach 语义：不启动也不关闭应用，经中继 CDP 连到已在运行的 Electron）。附着后 navigate 不可用，应用当前状态即起点。',
      promptGuidelines: [
        '被测对象是桌面应用（Electron）时先调 attach_desktop（环境里只有一个桌面对象时 label 省略）；附着后 navigate 不可用，直接 observe 看语义树再 click/fill/select 操作',
        '截图/live view 依赖被测窗口在节点机上可见：窗口最小化时截图不可用但语义树（observe）仍可用——需要截图取证时请用户把窗口恢复显示',
        '桌面用例 stage_case 必须带 platform:"desktop"，否则落库后按 web 回放必挂',
        '不要在同一会话轨迹混用 web 与 desktop 动作（collect_case_steps 只编译当前通道的留痕）；attach_desktop 附着时会清空旧轨迹，切换被测对象后重走实测流程即可',
      ],
      parameters: Type.Object({
        label: Type.Optional(Type.String({ description: '环境桌面对象名（环境里只配置了一个时省略）' })),
      }),
      executionMode: 'sequential',
      execute: async (_toolCallId, params) => {
        try {
          const info = await attachDesktopChannel(ctx, deps, params.label);
          return toolOk(info, `attach_desktop: ok ${info}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return toolErr(`附着桌面端失败：${msg.slice(0, 120)}`, `attach_desktop: error ${msg.slice(0, 200)}`);
        }
      },
    }),
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/space-native-tools.test.ts && npx vitest run test/navigate-desktop-gate.test.ts`
Expected: PASS (all).

- [ ] **Step 5: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/pi/space/nativeTools.ts apps/api/test/space-native-tools.test.ts
git commit -m "feat(api): register attach_desktop tool (unwrapped — channel replace, not web bootstrap)"
```

---

### Task 5: `ai_stage_cases.platform` column (schema + test SCHEMA_SQL)

**Files:**
- Modify: `apps/api/src/db/schema.ts:147` (aiStageCases)
- Modify: `apps/api/test/helpers/db.ts:191` (SCHEMA_SQL ai_stage_cases CREATE TABLE)

- [ ] **Step 1: Drizzle schema**

In `apps/api/src/db/schema.ts`, inside `aiStageCases` — add after the `coverageTypes` field (line 147), before `stagedAt`:

```ts
    /** Replay platform decided at staging time ('web' default | 'desktop'): the save route passes it to
     *  test_cases.platform, which selects the replay engine — a desktop-authored case saved as web would fail at replay. */
    platform: text('platform').notNull().default('web'),
```

- [ ] **Step 2: Test SCHEMA_SQL**

In `apps/api/test/helpers/db.ts` line 191, add `platform text NOT NULL DEFAULT 'web', ` before `staged_at` so the CREATE TABLE reads:

```sql
CREATE TABLE ai_stage_cases (thread_id text NOT NULL, local_id text NOT NULL, version_id uuid NOT NULL, title varchar(200) NOT NULL, description text, priority varchar(20), url text, requirement_no varchar(64), steps jsonb NOT NULL DEFAULT '[]', default_env_id uuid, expected_outcome text, dataset_local_id text, coverage_types jsonb DEFAULT '[]', platform text NOT NULL DEFAULT 'web', staged_at timestamp NOT NULL DEFAULT now(), CONSTRAINT ai_stage_cases_pk PRIMARY KEY(thread_id, local_id));
```

- [ ] **Step 3: Typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors. (Behavior is exercised by Tasks 6 and 8's tests; prod/dev DBs get the column via drizzle push at container startup — the existing migration discipline, no manual SQL needed.)

- [ ] **Step 4: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/db/schema.ts apps/api/test/helpers/db.ts
git commit -m "feat(api): ai_stage_cases.platform column — staging-time replay platform (web|desktop)"
```

---

### Task 6: stage-tools platform plumbing (TDD)

`stage_case` accepts `platform: 'web' | 'desktop'` (mobile rejected), persists it, and the prompt guidelines carry the desktop discipline.

**Files:**
- Modify: `apps/api/src/pi/space/tools/stage-tools.ts`
- Test: `apps/api/test/stage-platform.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/stage-platform.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL } from './helpers/db.js';

// stage_case platform plumbing: zod gate (web|desktop only — mobile rejected), persistence
// default, UPSERT update, prompt-guideline discipline line.
let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ai_stage_cases RESTART IDENTITY CASCADE`);
});

const { buildStageTools, STAGE_PROMPT_GUIDELINES } = await import('../src/pi/space/tools/stage-tools.js');

function makeCtx() {
  return {
    threadId: `th-${randomUUID()}`,
    versionId: randomUUID(),
    projectId: randomUUID(),
    repo: { cwd: null, issue: null, noRepo: true },
    emit: vi.fn(),
    createdByUserId: null,
    manager: true,
  } as never;
}

const stageCaseTool = () => buildStageTools(makeCtx()).find((t) => t.name === 'stage_case')!;

const rowOf = async (localId: string) =>
  (await pool.query(`SELECT platform FROM ai_stage_cases WHERE local_id = $1`, [localId])).rows[0];

describe('stage_case platform', () => {
  it('platform:"desktop" 落库', async () => {
    const localId = randomUUID();
    const r = await stageCaseTool().execute({ localId, title: '桌面用例', platform: 'desktop' });
    expect(r.ok).toBe(true);
    expect((await rowOf(localId))?.platform).toBe('desktop');
  });

  it('缺省 platform → 落库 web', async () => {
    const localId = randomUUID();
    const r = await stageCaseTool().execute({ localId, title: 'Web 用例' });
    expect(r.ok).toBe(true);
    expect((await rowOf(localId))?.platform).toBe('web');
  });

  it('重发 UPSERT 改 platform（幂等覆盖）', async () => {
    const localId = randomUUID();
    await stageCaseTool().execute({ localId, title: '桌面用例', platform: 'desktop' });
    await stageCaseTool().execute({ localId, title: '桌面用例', platform: 'web' });
    expect((await rowOf(localId))?.platform).toBe('web');
  });

  it('platform:"mobile" 被拒（移动端建例通道未开放）', async () => {
    const r = await stageCaseTool().execute({ localId: randomUUID(), title: 'X', platform: 'mobile' });
    expect(r.ok).toBe(false);
    expect((r as { error?: string }).error).toContain('platform');
    expect((await pool.query(`SELECT count(*)::int n FROM ai_stage_cases`)).rows[0]!.n).toBe(0);
  });

  it('STAGE_PROMPT_GUIDELINES 带 desktop platform 纪律', () => {
    expect(STAGE_PROMPT_GUIDELINES.join('\n')).toContain('platform:"desktop"');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-platform.test.ts`
Expected: FAIL — `platform:"desktop"` case: the zod schema rejects the unknown key (or it's silently dropped and the row reads 'web'); the mobile case currently doesn't fail; the guideline line is absent.

- [ ] **Step 3: Implement**

In `apps/api/src/pi/space/tools/stage-tools.ts`:

1. `StagedCase` type (line ~33-49) — add after `coverageTypes`:

```ts
  /** Replay platform ('web' default | 'desktop'): decided at staging time, passed to test_cases.platform on save. */
  platform?: 'web' | 'desktop';
```

2. `asStagedCase` (line ~99-114) — add the field to the returned object:

```ts
    platform: (row.platform as 'web' | 'desktop' | null) ?? 'web',
```

3. `stageCase` (line ~231-265) — add `platform: body.platform ?? 'web',` to BOTH the `.values({...})` and the `.onConflictDoUpdate({ set: {...} })` objects (after `coverageTypes` in each).

4. `StageCaseInput` zod (line ~381-395) — add after `coverageTypes`:

```ts
  platform: z
    .enum(['web', 'desktop'], {
      errorMap: () => ({ message: 'platform 只接受 web|desktop；移动端建例通道暂未开放（需要 appRef/bundleId 配置界面），不要传 mobile' }),
    })
    .optional(),
```

5. `stage_case` tool `parameters` (line ~578-594) — add after `url`:

```ts
        platform: Type.Optional(Type.Union([Type.Literal('web'), Type.Literal('desktop')])), // replay platform; desktop SUT cases MUST carry 'desktop' or the saved case replays on the wrong engine
```

(The `execute` spreads `v.data` into `body`, so `platform` flows into `stageCase` with no execute change.)

6. `STAGE_PROMPT_GUIDELINES` (line ~458-497) — insert a new element right after the guideline ending `…才会正式落库。` (line ~460):

```ts
  '被测对象是桌面应用（Electron）时,先调 attach_desktop 附着到环境桌面端对象的现有窗口（附着后 navigate 不可用,应用当前状态即起点,直接 observe 看语义树再 click/fill）;实测轨迹 collect_case_steps 编译出的步骤照常 stage_case,但 stage_case 必须带 platform:"desktop"——不带落库后按 web 回放必挂。窗口最小化时截图/live view 不可用但语义树可用。platform 只接受 web|desktop,移动端建例通道未开放（传 mobile 会被拒）。attach_desktop 会清空旧轨迹,切换被测对象后重走实测流程即可。',
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-platform.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Regression — neighboring stage tests**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-save-gate.test.ts test/stage-trajectory-hook.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/pi/space/tools/stage-tools.ts apps/api/test/stage-platform.test.ts
git commit -m "feat(api): stage_case accepts platform web|desktop (mobile rejected) and persists it"
```

---

### Task 7: `CreateCaseInput` gains platform + desktopServiceRef

`createCase` spreads its input into the insert, so new optional fields flow through with no extra code.

**Files:**
- Modify: `apps/api/src/services/cases.service.ts` (CreateCaseInput, line ~87-111)

- [ ] **Step 1: Add the fields**

In `apps/api/src/services/cases.service.ts`, inside `CreateCaseInput` (after `coverageTypes`), add:

```ts
  /** Replay platform ('web' default | 'desktop') — selects the replay engine (DesktopEngine via the case's env desktop object). */
  platform?: string;
  /** Desktop object label bound at save time (stage route auto-binds the env's default desktop object); null = unbound, user picks on the case page. */
  desktopServiceRef?: string | null;
```

- [ ] **Step 2: Typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/services/cases.service.ts
git commit -m "feat(api): CreateCaseInput accepts platform and desktopServiceRef (stage route passthrough)"
```

---

### Task 8: stage save route passthrough + desktop auto-bind (TDD)

The save route passes `platform` from the staged row into `createCaseWithSteps`; desktop rows additionally auto-bind the environment's default desktop object label (same convention as CaseDetail's platform-switch auto-bind). Unresolvable → null — saving is never blocked by desktop config gaps.

**Files:**
- Modify: `apps/api/src/pi/space/stageRoute.ts`
- Test: `apps/api/test/stage-desktop-save.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/stage-desktop-save.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

// stage/save platform passthrough: desktop rows carry platform into test_cases and auto-bind the
// env's default desktop object label; unresolvable → null without blocking; web rows never
// resolve the desktop env at all.
const { resolveEnv } = vi.hoisted(() => ({ resolveEnv: vi.fn() }));
vi.mock('../src/execute/envContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/execute/envContext.js')>();
  return { ...actual, resolveEnv };
});

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_environments (thread_id text NOT NULL, local_id text NOT NULL, version_id uuid NOT NULL, name varchar(120) NOT NULL, base_url text, objects jsonb NOT NULL DEFAULT '[]', staged_at timestamp NOT NULL DEFAULT now(), CONSTRAINT ai_stage_environments_pk PRIMARY KEY(thread_id, local_id));
    CREATE TABLE IF NOT EXISTS ai_stage_plans (thread_id text NOT NULL, local_id text NOT NULL, version_id uuid NOT NULL, name varchar(200) NOT NULL, environment_id uuid, case_local_ids text[] NOT NULL DEFAULT '{}', staged_at timestamp NOT NULL DEFAULT now(), CONSTRAINT ai_stage_plans_pk PRIMARY KEY(thread_id, local_id));`);
  const { default: exp } = await import('express');
  const { spaceRoute } = await import('../src/pi/space/router.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  const { userId, username, orgId, orgPath } = await (await import('./helpers/db.js')).seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app = exp();
  app.use(exp.json());
  app.use((req, _res, next) => { req.user = managerUserOf(userId, username, orgId, orgPath); next(); });
  app.use('/api/assistant', spaceRoute);
  app.use(errorHandler);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(async () => {
  resolveEnv.mockReset();
  await pool.query(`TRUNCATE ai_threads, ai_stage_cases, ai_stage_case_ops, ai_stage_environments, ai_stage_plans,
    test_steps, test_cases, test_environments, execution_plans, plan_case_groups, plan_cases RESTART IDENTITY CASCADE`);
});

/** Version thread + one staged case draft (with one compiled step, passing the dead-step guard). */
async function seedDraft(title = '桌面用例'): Promise<{ threadId: string; localId: string; groupId: string; versionId: string }> {
  const { versionId, groupId } = await seedProject(pool);
  const threadId = randomUUID();
  await pool.query(`INSERT INTO ai_threads(id, kind, version_id, pi_thread_id) VALUES ($1,'version',$2,'')`, [threadId, versionId]);
  const localId = randomUUID();
  await pool.query(
    `INSERT INTO ai_stage_cases(thread_id, local_id, version_id, title, steps) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [threadId, localId, versionId, title, JSON.stringify([{ action: '点击保存按钮', compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#save' }] }] }])],
  );
  return { threadId, localId, groupId, versionId };
}

function mockDesktopEnv(entry: { label: string } | null) {
  const envCtx = {
    resolveDesktopEntry: vi.fn(() => entry),
    close: vi.fn(async () => {}),
  };
  resolveEnv.mockResolvedValue(envCtx);
  return envCtx;
}

describe('POST /threads/:id/stage/save — platform passthrough + desktop auto-bind', () => {
  it('desktop 行 → 用例 platform=desktop 且自动绑定默认桌面对象 label；envCtx 用完关闭', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    const envCtx = mockDesktopEnv({ label: 'Tester' });

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);

    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('desktop');
    expect(row.desktop_service_ref).toBe('Tester');
    expect(resolveEnv).toHaveBeenCalledTimes(1);
    expect(envCtx.close).toHaveBeenCalled();
  });

  it('desktop 行但环境解析不到桌面对象 → desktop_service_ref 存 null，保存不阻断', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    mockDesktopEnv(null);

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('desktop');
    expect(row.desktop_service_ref).toBeNull();
  });

  it('resolveEnv 抛错（环境异常）→ 同样不阻断，desktop_service_ref 为 null', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    resolveEnv.mockRejectedValue(new Error('env gone'));

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.desktop_service_ref).toBeNull();
  });

  it('web 行（默认）→ 不解析桌面环境，platform=web', async () => {
    const { threadId, localId, groupId } = await seedDraft('Web 用例');

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('web');
    expect(row.desktop_service_ref).toBeNull();
    expect(resolveEnv).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-desktop-save.test.ts`
Expected: FAIL — desktop rows save as platform='web' with no auto-bind (`desktop_service_ref` null), and `resolveEnv` is never called.

- [ ] **Step 3: Implement**

In `apps/api/src/pi/space/stageRoute.ts`:

1. Add the imports at the top (the file does not import them today):

```ts
import { resolveEnv, type EnvCtx } from '../../execute/envContext.js';
```

2. In the cases loop, extend the `createCaseWithSteps` input (lines ~149-166) — add after `datasetId`:

```ts
      // Platform rides the whole staging chain (attach_desktop → stage_case → here): a desktop-authored
      // case saved as web would fail at replay's first navigate. Desktop rows additionally auto-bind the
      // env's default desktop object (same convention as CaseDetail's platform-switch bind).
      platform: row.platform ?? 'web',
      ...(row.platform === 'desktop'
        ? { desktopServiceRef: await resolveDefaultDesktopRef(versionId, pid, row.defaultEnvId ?? null) }
        : {}),
```

3. Add the helper near the top of the file (after the imports):

```ts
/** Auto-bind the environment's default desktop object at save time for platform='desktop' staged cases.
 *  Unresolvable (no desktop object / env error) → null: the case page lets the user pick one manually;
 *  saving is never blocked by desktop config gaps. The env pool is retired after the lookup. */
async function resolveDefaultDesktopRef(versionId: string, projectId: string, caseEnvId: string | null): Promise<string | null> {
  let envCtx: EnvCtx | null = null;
  try {
    envCtx = await resolveEnv(
      { versionId, ...(caseEnvId ? { planEnvId: caseEnvId } : {}) },
      { expectedProjectId: projectId },
    );
    return envCtx.resolveDesktopEntry(null)?.label ?? null;
  } catch {
    return null;
  } finally {
    await envCtx?.close().catch(() => {});
  }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-desktop-save.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Regression — full stage save suite**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/stage-save-gate.test.ts test/stage-platform.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/pi/space/stageRoute.ts apps/api/test/stage-desktop-save.test.ts
git commit -m "feat(api): stage/save passes platform through and auto-binds the env's default desktop object for desktop cases"
```

---

### Task 9: Web — StagePanel desktop badge

Display-only: the save request still carries no platform (the backend reads it from the staged row). Reuses the existing `cases:platformDesktop` i18n keys ("Desktop" / "桌面端") — no new i18n entries.

**Files:**
- Modify: `apps/web/src/api/client.ts:1693` (StagedStageCase)
- Modify: `apps/web/src/features/space-assistant/StagePanel.tsx:222` (renderCaseRow)

- [ ] **Step 1: Type**

In `apps/web/src/api/client.ts`, `export interface StagedStageCase` — add after `coverageTypes`:

```ts
  /** Replay platform staged for this case ('web' default | 'desktop'); rendered as a badge, save requests carry no platform (backend reads the staged row). */
  platform?: 'web' | 'desktop';
```

- [ ] **Step 2: Badge**

In `apps/web/src/features/space-assistant/StagePanel.tsx`, `renderCaseRow` — insert after `{p.priority && <PriorityBadge priority={p.priority} />}` (line ~222), inside the same `flex items-center gap-2` div:

```tsx
            {p.platform === 'desktop' && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                style={{ border: '1px solid var(--primary)', color: 'var(--primary)', background: 'var(--popover)' }}
              >
                {t('cases:platformDesktop')}
              </span>
            )}
```

- [ ] **Step 3: Verify**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && pnpm typecheck && pnpm i18n:check`
Expected: no errors (`cases:platformDesktop` already exists in both locales).

- [ ] **Step 4: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/web/src/api/client.ts apps/web/src/features/space-assistant/StagePanel.tsx
git commit -m "feat(web): StagePanel renders a desktop platform badge on staged cases"
```

---

### Task 10: Full verification

- [ ] **Step 1: API — all touched test files**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/navigate-desktop-gate.test.ts test/assistant-desktop-attach.test.ts test/assistant-browser.test.ts test/space-native-tools.test.ts test/stage-platform.test.ts test/stage-save-gate.test.ts test/stage-trajectory-hook.test.ts test/stage-desktop-save.test.ts`
Expected: all PASS.

- [ ] **Step 2: API typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 3: Web verify**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && pnpm typecheck && pnpm i18n:check`
Expected: no errors.

- [ ] **Step 4: Cross-check against the spec (no code change expected)**

Read `docs/superpowers/specs/2026-11-17-assistant-desktop-channel-design.md` §3–§6 and tick off: attach flow (§3.1) ↔ Task 3; tool registration + guidelines (§3.2) ↔ Task 4; navigate gate (§3.3) ↔ Task 2; platform plumbing (§4) ↔ Tasks 5-9; error mapping (§5) ↔ Task 3's error strings; tests (§6) ↔ Tasks 2/3/4/6/8. If anything is missing, add a fix task before reporting done.

---

## Explicit non-goals (do not build)

- Mobile authoring channel (`platform` only accepts `web | desktop`; `mobile` is rejected with a pointer at the missing appRef config UI).
- solidifyService / self-heal desktop branch (stay web-only).
- Automatic desktop→web switch-back: after attach, `navigate` is rejected; re-attaching web happens through the normal idle-TTL re-bootstrap only when the desktop channel is dropped.
- Desktop vision probe via `visionProbeFailure` (replaced by the 5s screenshot probe).
