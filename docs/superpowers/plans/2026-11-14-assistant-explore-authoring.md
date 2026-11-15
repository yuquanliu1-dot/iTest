# 聊天内实测建用例（assistant explore-authoring）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 删除 AI 助手 verify_case/solidify_case 建用例链路，改为在聊天内挂载共享浏览器工具实测系统，直接产出带执行证明（compiled DSL）的暂存用例。

**Architecture:** 探索会话的浏览器工具抽成共享模块（`pi/browser-tools/`），助手会话经原生 ToolDefinition 通道挂载（带图、validatedRoleLocator 执行证明）+ `http_probe`/`sql_probe` 探针 + `collect_case_steps` 轨迹零 LLM 编译；线程级懒启动浏览器（登录态缓存 + live view SSE `browser_live`）。spec 见 `docs/superpowers/specs/2026-11-14-assistant-explore-authoring-design.md`。

**Tech Stack:** pnpm9 + turbo、apps/api（Node/TS ESM、drizzle、pi AgentSession `@earendil-works/pi-coding-agent`、playwright-core）、apps/web（React+zustand）、vitest。

---

## 全局约定

- 测试命令：`cd apps/api && pnpm vitest run test/<file>.test.ts`；全量 `cd apps/api && TESTCONTAINERS_RYUK_DISABLED=true pnpm vitest run`；构建 `pnpm build`；类型 `pnpm typecheck`。
- **基线红判定纪律**（memory: api 全量基线红三类 page.on 109/fixture 7/guide 2）：判定回归 = 同文件集 before/after 对照。每个删除类任务前先跑一遍受影响文件记录基线，改后对照。
- 注释一律英文；工具 description/promptGuidelines、guide 正文、UI 文案可中文（AI 提示词/双语 UI 豁免）；commit message 英文。
- 提交前 `git status --short` 核对，只 add 本任务文件（并行会话保护）。
- 测试里的 fake page 模式参考 `apps/api/test/exploration-pi-tools.test.ts`（工具层用 fake page + 真实 PG）。

## 文件结构总览

```
apps/api/src/pi/browser-tools/          [新建] 共享浏览器工具模块
  browser.ts      [移自 exploration/tools] 8 动作工具
  observe.ts      [移] observe/screenshot/read_text + ToolDeps 定义
  result.ts       [移] toolOk/toolOkImage/toolErr
  sqlProbe.ts     [新建,自 forensics.ts 抽出] createSqlProbeTool + SqlProbeEnv
  trail.ts        [新建,自 exploration/tools/index.ts 抽出] trailStepOf
  httpProbe.ts    [新建] http_probe
apps/api/src/pi/space/
  assistantBrowser.ts  [新建] 线程级浏览器通道（懒启动/登录/live view/轨迹）
  nativeTools.ts       [新建] 原生工具装配（动作工具+探针+collect_case_steps+authorize_destructive）
  tools/login.ts       [改] 抽出 runLoginPrepareInternal
  tools/index.ts       [改] 删 verify/solidify 注册
  session.ts           [改] customTools 拼原生工具 + llmModel 进 ctx
  tools/verifyCase.ts / solidifyCase.ts / verifyTrace.ts(如孤立)  [删]
  tools/browserSessions.ts(如孤立) [删]
apps/api/src/execute/
  httpRequest.ts   [改] 导出 rawRequest
  batchSolidify.ts [删]
apps/api/src/pi/space/solidifyService.ts solidifyRoute.ts [删]
apps/api/src/scheduler/trajectoryParse.ts [改] 证据锚点 verify_case→stage_case
apps/api/src/pi/space/sessionSignals.ts failureLessons.ts tools/outcomeNote.ts [改锚点/文案]
apps/api/src/pi/space/reqDesign.ts [改] guide 正文
apps/web/src/features/space-assistant/
  spaceEventsStore.ts [改] 删 verify/solidify 切片 + 新增 browserLive
  SpaceThreadPane.tsx [改] 删两张进度卡
  LiveViewRail.tsx    [改] useActiveLiveView 候选源改 browserLive+login
apps/web/src/pages/CaseDetail.tsx [改] 去固化→AI 实测补齐
apps/web/src/pages/GroupsPage.tsx apps/web/src/lib/solidifyProgress.ts [删批量固化入口]
```

---

### Task 1: 抽取共享浏览器工具模块

把探索侧浏览器工具移到 `pi/browser-tools/`，探索行为零变化。注意：移动后目录深度从 `pi/exploration/tools/`（3 层）变为 `pi/browser-tools/`（2 层），所有 `../../../` import 变 `../../`。

**Files:**
- Move: `apps/api/src/pi/exploration/tools/{browser,observe,result}.ts` → `apps/api/src/pi/browser-tools/`
- Create: `apps/api/src/pi/browser-tools/sqlProbe.ts`（自 `forensics.ts:17-34,33-105` 抽出）
- Create: `apps/api/src/pi/browser-tools/trail.ts`（自 `exploration/tools/index.ts` 抽出 `trailStepOf`）
- Modify: `apps/api/src/pi/exploration/tools/{forensics,finding,evaluate,index}.ts`（import 路径）
- Test: `apps/api/test/exploration-pi-tools.test.ts` 等探索测试 import 路径

- [x] **Step 1: git mv 三个文件**

```bash
cd apps/api/src/pi && mkdir -p browser-tools && git mv exploration/tools/browser.ts exploration/tools/observe.ts exploration/tools/result.ts browser-tools/
```

- [x] **Step 2: 修移动文件的 import 深度与相对引用**

`browser-tools/browser.ts` 头部：
```ts
// was: import type { ToolDeps } from './index.js';  → ToolDeps 现在同目录：
import type { ToolDeps } from './observe.js';
// was: '../../../execute/dropdownFilter.js' 与 '../../../execute/gates.js' → 深度减一：
import { isOpenDropdownFilter } from '../../execute/dropdownFilter.js';
import { brittleSelectorReason, destructiveActionReason, scopeViolationReason } from '../../execute/gates.js';
```
`browser-tools/observe.ts` / `browser-tools/result.ts` 同样把 `../../../` 全部改 `../../`（用 Grep 在三个文件里搜 `\.\./\.\./\.\./` 逐一修）。

- [x] **Step 3: 抽出 sqlProbe.ts**

把 `exploration/tools/forensics.ts` 中 `SqlProbeEnv` 接口（:24-27）、`SQL_PROBE_TIMEOUT_MS`、`createSqlProbeTool`（:30-105）整体搬到新文件 `browser-tools/sqlProbe.ts`，文件头注释：

```ts
/**
 * sql_probe (pi chain, shared): read-only DB probe. Double-gated read-only
 * (assertReadOnlySql here + sqlGuard inside runSql), session quota, 10s wait cap.
 * Mounted by both the exploration runner and the space authoring toolset.
 */
```
其 import 深度用 `../../execute/...`。`forensics.ts` 删除这段代码，改为 `import { createSqlProbeTool } from '../../browser-tools/sqlProbe.js';`，并把 `./result.js` 改 `../../browser-tools/result.js`；不再使用的 import（QueryPool/runSql/assertReadOnlySql/renderSqlProbeRows/withTimeout/EXPLORATION_MAX_SQL_PROBES/SQL_PROBE_MAX_ROWS 中仅 sql_probe 用的）删掉。

- [x] **Step 4: 抽出 trail.ts**

把 `exploration/tools/index.ts` 里 `trailStepOf` 函数与其依赖的类型搬至 `browser-tools/trail.ts`（注释：`/** Platform action-trail entry compiler, shared by exploration and assistant authoring. */`）。`index.ts` 改为 `import { trailStepOf } from '../../browser-tools/trail.js';`（index 内部使用点不变；不再 re-export）。

- [x] **Step 5: 修留在原地的文件 import**

`exploration/tools/index.ts`：`./browser.js` → `../../browser-tools/browser.js`，`./observe.js` → `../../browser-tools/observe.js`（`ExplorationDeps extends ToolDeps` 的 type import 也改），`./result.js` 同理。`finding.ts` / `evaluate.ts` 的 `./result.js` 同改。Grep 校验无残留：`rg -n "from '\./result\.js'|from '\./browser\.js'|from '\./observe\.js'" apps/api/src/pi/exploration/tools/` 期望 0 行。

- [x] **Step 6: 修测试 import 并跑探索全量**

```bash
rg -ln "exploration/tools/(browser|observe|result|index)\.js" apps/api/test/
```
命中的文件把路径改为 `pi/browser-tools/...` 或保留 `index.js`（trailStepOf 改从 `pi/browser-tools/trail.js` import）。然后：

```bash
cd apps/api && pnpm vitest run test/exploration-pi-tools.test.ts test/exploration-pi-runner.test.ts test/exploration-pi-trail-outcome.test.ts test/exploration-runner-trail.test.ts test/exploration-pi-judge-fault.test.ts
```
Expected: 全绿（与改前同文件集对照）。再 `cd ../.. && pnpm typecheck`。

- [x] **Step 7: Commit**

```bash
git add apps/api/src/pi/browser-tools apps/api/src/pi/exploration/tools apps/api/test
git commit -m "refactor(api): extract shared browser-tools module from exploration tools (no behavior change)"
```

---

### Task 2: 助手会话原生工具挂载通路

**Files:**
- Modify: `apps/api/src/pi/space/tools/context.ts:28-47`（SpaceToolsContext 加 llmModel）
- Create: `apps/api/src/pi/space/nativeTools.ts`（本任务先返回动作工具空壳，Task 4 补全）
- Modify: `apps/api/src/pi/space/session.ts`（model 解析提前 + customTools 拼接）

- [x] **Step 1: SpaceToolsContext 加字段**

`context.ts` 的 `SpaceToolsContext` 接口追加：
```ts
  /** Resolved pi model object (same instance handed to createAgentSession); the authoring browser
   *  bootstrap uses it for the vision probe. Omitted by test stubs → probe skipped, text-only mode. */
  llmModel?: Record<string, unknown>;
```

- [x] **Step 2: session.ts 把 model 解析挪到工具构建前**

`session.ts` 当前顺序：L696 `buildSpaceTools(...)` → L720-721 解析 base model → 之后组装最终 `model` → L844 `customTools: tools`。把「base model 解析 + 最终 model 组装」整段（从 `const base = (getBuiltinModel ...` 起到 `model` 变量定形）整体上移到 `const rawTools = buildSpaceTools(...)` 之前；rawTools 构建的 ctx 注入处（L696）加 `llmModel: model`。行为零变化——只是求值顺序提前。

- [x] **Step 3: nativeTools.ts 空壳 + 挂载**

```ts
/**
 * Native pi tool definitions mounted on space threads alongside the ToolExecutor-based tools
 * (session.ts wraps executors into defineTool at ~L700; this module returns native definitions
 * directly so tools can return image blocks — same shape the exploration runner uses).
 * The authoring browser toolset lands in Task 4; this file is the mount seam.
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { SpaceToolsContext } from './tools/context.js';

export function buildSpaceNativeTools(ctx: SpaceToolsContext): ToolDefinition[] {
  void ctx;
  return [];
}
```

`session.ts`：`import { buildSpaceNativeTools } from './nativeTools.js';`，L844 改为：
```ts
    customTools: [...tools, ...buildSpaceNativeTools(ctx)],
```

- [x] **Step 4: 验证 + Commit**

```bash
cd apps/api && pnpm vitest run test/space-session.test.ts && cd ../.. && pnpm typecheck
```
Expected: 通过。注意 `test/space-session.test.ts:173-183` 断言 guide 含 verify_case——本任务尚不触发（guide 在 Task 5 改），若此处已红先记录基线。
```bash
git add apps/api/src/pi/space && git commit -m "feat(api): native ToolDefinition mount seam for space threads (empty set)"
```

---

### Task 3: 助手浏览器通道 + login 例程抽取

**Files:**
- Modify: `apps/api/src/pi/space/tools/login.ts`（抽 `runLoginPrepareInternal`）
- Create: `apps/api/src/pi/space/assistantBrowser.ts`
- Test: `apps/api/test/assistant-browser.test.ts`（新建）

- [x] **Step 1: 写失败测试**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const channels = vi.hoisted(() => ({ drop: vi.fn() }));
vi.mock('../src/pi/space/session.js', () => ({ emitThreadEvent: vi.fn() }));

describe('assistantBrowser channel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('ensure 未配置环境的线程报错且不泄漏通道', async () => {
    const { ensureAssistantBrowser, dropChannel, channelCount } = await import('../src/pi/space/assistantBrowser.js');
    // resolveEnv 在无环境时抛错/返回 null baseUrl 的分支——用依赖注入或 stub；
    // 断言：抛错后 channelCount() === 0（失败的自举不得留下半开通道）
    await expect(ensureAssistantBrowser({ threadId: 't1', versionId: 'v1', projectId: 'p1', repo: { cwd: null, issue: null, noRepo: true }, emit: () => {}, createdByUserId: null, manager: false } as never)).rejects.toThrow(/baseUrl|环境/);
    expect(channelCount()).toBe(0);
    expect(channels.drop).not.toHaveBeenCalled();
    void dropChannel;
  });
});
```
（resolveEnv 依赖 PG；测试用 `vi.mock('../../src/execute/envContext.js', ...)` stub resolveEnv 返回缺 baseUrl 的 EnvCtx 形状。）

- [x] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/assistant-browser.test.ts
```
Expected: FAIL（模块不存在）。

- [x] **Step 3: login.ts 抽取 runLoginPrepareInternal**

`login.ts` 现状：perform_login 工具 execute 内 L92 `const cred = envCtx.resolveLogin(webRef)` → L123 SSE `login_progress` start → L131-141 `runAiTask` 登录循环（maxTurns:10）→ L145/151 SSE end → L150 `saveLoginState(loginStateKey(envCtx.envId, cred?.user), storageState)`。把 L92~L150 的「resolve 凭据→runAiTask 登录→返回 storageState」整段提为：

```ts
/** Core login routine shared by the perform_login tool and the assistant-browser bootstrap.
 *  Returns the storageState string; throws with the failure reason (tool layer renders it). */
export async function runLoginPrepareInternal(
  ctx: SpaceToolsContext,
  opts: { webRef?: string | null },
): Promise<string> {
  // ← L92-L150 的原代码体原样搬入（含 SSE login_progress 发射；runAiTask 调用与超时不变）
}
```
perform_login 的 execute 改为调它并维持原返回文案。**行为零变化**（SSE 事件、超时、错误文案逐字保留）。

- [x] **Step 4: 实现 assistantBrowser.ts**

```ts
/**
 * Per-thread assistant browser channel for in-chat case authoring.
 * Bootstrap mirrors the exploration runner (env resolve → login cache → context storageState →
 * vision probe → live view) but the browser lives across turns with a 10-min idle TTL instead
 * of a single-run finally close. Tool factories capture `deps` by reference: bootstrap mutates
 * the same object in place, so mounted tools start working after the first ensure().
 */
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { resolveEnv, type EnvCtx } from '../../execute/envContext.js';
import { buildCredentialSource, defaultWebRef } from '../../execute/credentialSource.js';
import { makeCredentialValueSub } from '../../execute/aiTask.js';
import { originOf } from '../../execute/gates.js';
import { registerLiveView, type LiveViewHandle } from '../../execute/liveView.js';
import { loginStateKey, getLoginState, saveLoginState } from './tools/loginStateCache.js';
import { runLoginPrepareInternal } from './tools/login.js';
import { visionProbeFailure } from '../exploration/model.js';
import type { ToolDeps } from '../browser-tools/observe.js';
import type { SpaceToolsContext } from './tools/context.js';
import { logger } from '../../logger.js';

const IDLE_TTL_MS = 10 * 60_000;

/** Trail entry: the platform action trail consumed by collect_case_steps (trailToCaseSteps input shape). */
export type AssistantTrailEntry = {
  type?: string; target?: string; ok?: boolean; detail?: string; label?: string;
  validatedRoleLocator?: string; value?: string; ms?: number; key?: string;
};

interface AssistantChannel {
  deps: ToolDeps;
  envCtx: EnvCtx | null;
  browser: Browser | null;
  live: LiveViewHandle | null;
  trail: AssistantTrailEntry[];
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const channels = new Map<string, AssistantChannel>();

export function channelCount(): number { return channels.size; }

export function noteTrail(threadId: string, entry: AssistantTrailEntry): void {
  const ch = channels.get(threadId);
  if (!ch) return;
  ch.trail.push(entry);
  bumpIdle(threadId);
}
export function trailSnapshot(threadId: string): AssistantTrailEntry[] {
  return channels.get(threadId)?.trail ?? [];
}
export function setDestructiveAllowed(threadId: string, v: boolean): void {
  const ch = channels.get(threadId);
  if (ch) ch.deps.allowDestructive = v;
}

/** ensure 会话依赖 ready；自举失败时清理半开通道（不留 null-page 僵尸）。 */
export async function ensureAssistantBrowser(ctx: SpaceToolsContext): Promise<ToolDeps> {
  let ch = channels.get(ctx.threadId);
  if (!ch) {
    ch = {
      deps: {
        page: null as unknown as Page,
        vision: true,
        scopeOrigins: [],
        valueSub: undefined,
        allowDestructive: false,
        onFatal: () => { void dropChannel(ctx.threadId); },
      },
      envCtx: null, browser: null, live: null, trail: [], idleTimer: null,
    };
    channels.set(ctx.threadId, ch);
  }
  try {
    if (!ch.deps.page) await bootstrapInto(ch, ctx);
  } catch (e) {
    await dropChannel(ctx.threadId);
    throw e;
  }
  bumpIdle(ctx.threadId);
  return ch.deps;
}

async function bootstrapInto(ch: AssistantChannel, ctx: SpaceToolsContext): Promise<void> {
  const envCtx = await resolveEnv({ versionId: ctx.versionId }, { expectedProjectId: ctx.projectId });
  const webRef = defaultWebRef({ envCtx });
  const cred = webRef ? envCtx.resolveLogin(webRef) : null;
  const startUrl = envCtx.baseUrl || cred?.loginUrl || '';
  if (!startUrl) throw new Error('环境缺少 baseUrl/loginUrl，无法实测：请先在环境管理里为当前版本配置 Web 服务');
  const startOrigin = originOf(startUrl);
  // Login cache read; cold cache → run the shared login routine once (perform_login's core).
  if (cred && !getLoginState(loginStateKey(envCtx.envId, cred.user))) {
    const storageState = await runLoginPrepareInternal(ctx, { webRef });
    saveLoginState(loginStateKey(envCtx.envId, cred.user), storageState);
  }
  const cachedState = cred ? getLoginState(loginStateKey(envCtx.envId, cred.user)) : null;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    ...(cachedState ? { storageState: cachedState } : {}),
  });
  const page = await context.newPage();
  // Vision probe BEFORE registerLiveView: the CDP screencast mirror breaks the probe screenshot (prod228-proven).
  const visionProbe = ctx.llmModel ? await visionProbeFailure(page, ctx.llmModel) : 'no model for probe';
  ch.envCtx = envCtx;
  ch.browser = browser;
  ch.deps.page = page;
  ch.deps.vision = visionProbe === null;
  ch.deps.scopeOrigins = startOrigin ? [startOrigin] : [];
  ch.deps.valueSub = cred ? makeCredentialValueSub(buildCredentialSource({ envCtx })) : undefined;
  if (visionProbe) logger.warn({ threadId: ctx.threadId, reason: visionProbe }, 'assistant browser vision probe failed; text-only mode');
  ch.live = registerLiveView();
  ch.live.setPage(page);
  // liveUrl 的路径格式从被删的 verifyCase.ts 里 grep `liveUrl` 原样照搬（MJPEG 端点未变）。
  ctx.emit({ type: 'browser_live', phase: 'start', liveUrl: liveUrlOf(ch.live.key), seq: Date.now() });
}

function liveUrlOf(key: string): string {
  // 实现时以 verifyCase.ts 被删前的 liveUrl 拼法为准（Task 8 删文件前回填此处）。
  return `/api/space/live-view/${key}`;
}

function bumpIdle(threadId: string): void {
  const ch = channels.get(threadId);
  if (!ch) return;
  if (ch.idleTimer) clearTimeout(ch.idleTimer);
  ch.idleTimer = setTimeout(() => { void dropChannel(threadId); }, IDLE_TTL_MS);
  ch.idleTimer.unref?.();
}

export async function dropChannel(threadId: string): Promise<void> {
  const ch = channels.get(threadId);
  if (!ch) return;
  channels.delete(threadId);
  if (ch.idleTimer) clearTimeout(ch.idleTimer);
  try { ch.live?.close(); } catch { /* already dead */ }
  try { await ch.browser?.close(); } catch { /* already dead */ }
  try { await ch.envCtx?.close(); } catch { /* pool already closed */ }
}
```
注意 `liveUrlOf`：**本任务实现时**先在 verifyCase.ts 里 `rg -n "liveUrl" apps/api/src/pi/space/tools/verifyCase.ts` 找到拼法（形如 registerLiveView key → 前端可播的 MJPEG URL），回填 `liveUrlOf` 后再进入 Task 8 删文件。

- [x] **Step 5: 跑测试通过 + typecheck + Commit**

```bash
cd apps/api && pnpm vitest run test/assistant-browser.test.ts test/pi-login-tools.test.ts && cd ../.. && pnpm typecheck
```
Expected: 全绿（login 测试验证抽取零行为变化）。
```bash
git add apps/api/src/pi/space apps/api/test/assistant-browser.test.ts
git commit -m "feat(api): per-thread assistant browser channel with login bootstrap and browser_live SSE"
```

---

### Task 4: 实测工具装配（动作工具 + 探针 + 编译 + 授权）

**Files:**
- Modify: `apps/api/src/execute/httpRequest.ts:124`（导出 rawRequest）
- Create: `apps/api/src/pi/browser-tools/httpProbe.ts`
- Modify: `apps/api/src/pi/space/nativeTools.ts`（装配）
- Test: `apps/api/test/http-probe.test.ts`、`apps/api/test/space-native-tools.test.ts`

- [x] **Step 1: 导出 rawRequest**

`httpRequest.ts:124` `function rawRequest(opts: {` → `export function rawRequest(opts: {`；同文件若返回值有具名类型（约 L124-130 的返回类型）一并 `export`。

- [x] **Step 2: 写 http_probe 失败测试**

```ts
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';

describe('http_probe tool', () => {
  it('越界 origin 直接拒绝且不发请求', async () => {
    const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
    const tool = createHttpProbeTool({ scopeOrigins: ['http://127.0.0.1:1'], cookiesFor: async () => null });
    const r = await tool.execute('x', { url: 'http://10.0.0.5/admin', method: 'GET' } as never, undefined as never, undefined as never, undefined as never);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/不在允许范围|越界/);
  });

  it('命中 origin 时返回状态与 compiledStep', async () => {
    const server = createServer((_q, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
      const tool = createHttpProbeTool({ scopeOrigins: [`http://127.0.0.1:${port}`], cookiesFor: async () => null });
      const r = await tool.execute('x', { url: `http://127.0.0.1:${port}/ping` } as never, undefined as never, undefined as never, undefined as never);
      expect(r.isError).toBeFalsy();
      const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
      expect(text).toMatch(/200/);
      expect(text).toMatch(/"kind":"httpRequest"/);
    } finally { server.close(); }
  });
});
```

- [x] **Step 3: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/http-probe.test.ts
```
Expected: FAIL（模块不存在）。

- [x] **Step 4: 实现 httpProbe.ts**

```ts
/**
 * http_probe (pi chain, shared): trial-fire an HTTP request scoped to the environment origin,
 * returning the real response plus a ready-made compiled HttpRequestAction for stage_case.
 * Assertions must come from the observed response — never invented.
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { scopeViolationReason } from '../../execute/gates.js';
import { rawRequest } from '../../execute/httpRequest.js';

export interface HttpProbeDeps {
  scopeOrigins: string[];
  /** Login-state Cookie for the URL from the live assistant browser (null when none). */
  cookiesFor: (url: string) => Promise<string | null>;
}

const BODY_SNIPPET_MAX = 16_000;

export function createHttpProbeTool(deps: HttpProbeDeps) {
  return defineTool({
    name: 'http_probe',
    label: 'http_probe',
    description: '试发一次 HTTP 请求（仅限当前环境 origin），返回状态码/响应头/响应体截断与可直接放进 stage_case 步骤 compiled 的 compiledStep。用于 API 验证类步骤取证。',
    promptGuidelines: 'http_probe 只允许发给当前环境绑定的 origin（越界拒绝）。断言值（状态码/包含/不包含）必须取自试发的真实响应，禁止臆造；预期"传输层拒绝"的用例在 compiledStep.assertion 里加 allowTransportFailure:true。',
    parameters: Type.Object({
      url: Type.String({ description: '完整 URL（与当前环境同 origin）' }),
      method: Type.Optional(Type.String({ description: '默认 GET' })),
      headers: Type.Optional(Type.Array(Type.Object({ key: Type.String(), value: Type.String() }), { description: '显式请求头' })),
      body: Type.Optional(Type.String({ description: '请求体原文' })),
      useSessionCookies: Type.Optional(Type.Boolean({ description: '默认 true：无显式 Cookie 头时转发浏览器登录态 Cookie' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const url = String(params.url ?? '').trim();
      const violation = scopeViolationReason(url, deps.scopeOrigins);
      if (violation) return { content: [{ type: 'text', text: `http_probe 拒绝：${violation}` }], isError: true } as never;
      const method = String(params.method ?? 'GET').toUpperCase();
      const headers = ((params.headers ?? []) as Array<{ key: string; value: string }>).map((h) => ({ key: h.key, value: h.value }));
      const hasCookieHeader = headers.some((h) => h.key.toLowerCase() === 'cookie');
      const carryLogin = (params.useSessionCookies ?? true) && !hasCookieHeader;
      if (carryLogin) {
        const cookie = await deps.cookiesFor(url);
        if (cookie) headers.push({ key: 'Cookie', value: cookie });
      }
      try {
        const raw = await rawRequest({ url, method, headers, body: params.body as string | undefined, timeoutMs: 10_000 });
        // rawRequest 返回字段以 httpRequest.ts L124-130 的实际类型为准（statusCode/headers/body 或同名等价字段）。
        const compiledStep: Record<string, unknown> = {
          kind: 'httpRequest', method, url,
          headers: headers.filter((h) => h.key.toLowerCase() !== 'cookie'),
          ...(params.body ? { body: params.body } : {}),
          timeoutMs: 10_000,
          carryLoginState: carryLogin,
        };
        const snippet = String(raw.body).slice(0, BODY_SNIPPET_MAX);
        const headerLine = Object.entries(raw.headers ?? {}).slice(0, 12).map(([k, v]) => `${k}: ${String(v)}`).join('；');
        const text = [
          `http_probe ${method} ${url} → ${raw.statusCode} (${/* duration 若 raw 提供 */''}ms)`,
          `响应头（节选）：${headerLine}`,
          `响应体（前 ${snippet.length} 字符）：\n${snippet}`,
          `compiledStep（stage_case 时原样放入该步 compiled 数组）：\n${JSON.stringify(compiledStep)}`,
        ].join('\n');
        return { content: [{ type: 'text', text }] } as never;
      } catch (e) {
        return {
          content: [{ type: 'text', text: `http_probe 传输失败：${(e as Error).message}\n若用例预期即"传输层被拒"，stage_case 时给 compiledStep.assertion 加 allowTransportFailure:true。` }],
          isError: true,
        } as never;
      }
    },
  });
}
```
实现时以 `rawRequest` 实际返回类型修正字段名与耗时展示（可在 rawRequest 处补 duration 或去掉 ms 字样）。

- [x] **Step 5: 跑测试通过**

```bash
cd apps/api && pnpm vitest run test/http-probe.test.ts
```
Expected: PASS。

- [x] **Step 6: nativeTools.ts 装配全部实测工具**

```ts
/**
 * Native pi tool definitions mounted on space threads (session.ts concats these with the wrapped
 * ToolExecutor tools). Authoring toolset = shared browser action tools (lazy per-thread browser) +
 * http_probe/sql_probe + collect_case_steps (zero-LLM trail compilation) + authorize_destructive.
 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import {
  createNavigateTool, createClickTool, createFillTool, createPressTool,
  createSelectTool, createScrollTool, createBackTool, createWaitTool,
} from '../browser-tools/browser.js';
import { createObserveTool, createScreenshotTool, createReadTextTool, type ToolDeps } from '../browser-tools/observe.js';
import { createSqlProbeTool } from '../browser-tools/sqlProbe.js';
import { createHttpProbeTool } from '../browser-tools/httpProbe.js';
import { trailStepOf } from '../browser-tools/trail.js';
import { trailToCaseSteps } from '../../execute/explorationPrompt.js';
import { toolOk, toolErr } from '../browser-tools/result.js';
import { ensureAssistantBrowser, noteTrail, trailSnapshot, setDestructiveAllowed } from './assistantBrowser.js';
import type { SpaceToolsContext } from './tools/context.js';
import type { ToolDeps as ToolDefCtor } from '@earendil-works/pi-coding-agent';

export function buildSpaceNativeTools(ctx: SpaceToolsContext): ToolDefinition[] {
  // Mutable ToolDeps: factories capture this object by reference; ensureAssistantBrowser fills it on first use.
  const deps: ToolDeps = {
    page: null as never, vision: true, scopeOrigins: [], valueSub: undefined,
    allowDestructive: false,
    onFatal: () => { void import('./assistantBrowser.js').then((m) => m.dropChannel(ctx.threadId)); },
  };
  const wrap = (t: ToolDefinition): ToolDefinition => ({
    ...t,
    executionMode: 'sequential',
    execute: async (callId, params, signal, onUpdate, tctx) => {
      await ensureAssistantBrowser(ctx);
      const r = await t.execute(callId, params, signal, onUpdate, tctx);
      noteTrail(ctx.threadId, trailStepOf(t.name, params as Record<string, unknown>, r));
      return r;
    },
  });
  const ensure = async () => ensureAssistantBrowser(ctx);
  const cookiesFor = async (url: string): Promise<string | null> => {
    const d = await ensure();
    try { return await d.page.context().cookies(url).then((cs) => cs.map((c) => `${c.name}=${c.value}`).join('; ')) || null; }
    catch { return null; }
  };
  const envCtxOf = async () => (await ensureAssistantBrowser(ctx), (await import('./assistantBrowser.js')).envOf(ctx.threadId));
  const tools: ToolDefinition[] = [
    wrap(createNavigateTool(deps)), wrap(createClickTool(deps)), wrap(createFillTool(deps)),
    wrap(createPressTool(deps)), wrap(createSelectTool(deps)), wrap(createScrollTool(deps)),
    wrap(createBackTool(deps)), wrap(createWaitTool(deps)),
    wrap(createObserveTool(deps)), wrap(createScreenshotTool(deps)), wrap(createReadTextTool(deps)),
    defineTool({
      name: 'http_probe', label: 'http_probe',
      description: '', parameters: Type.Object({}), execute: (async () => ({ content: [] })) as never,
    }), // 占位防误读——真正的 http_probe 在下方用 deps 就绪后的 scopeOrigins 构造
  ];
  void ensure; void cookiesFor; void envCtxOf; void toolOk; void toolErr; void setDestructiveAllowed; void trailToCaseSteps; void createSqlProbeTool; void createHttpProbeTool; void ToolDefCtor;
  return tools;
}
```
**上面是骨架示意，实现时落成完整版**（删占位与 void 行），完整装配 = ：
1. 动作 11 工具按上表 `wrap(...)`（工厂名以 `browser.ts`/`observe.ts` 实际导出为准，Grep `^export function create` 确认）。
2. `http_probe`：不能在工厂期拿 scopeOrigins（懒启动）→ 用 `createHttpProbeTool({ scopeOrigins: [], cookiesFor })` 并把 `HttpProbeDeps.scopeOrigins` 改为 `() => Promise<string[]>`? 不——最简：`httpProbe` 的 `execute` 开头 `const { scopeOrigins } = await ensureAndDeps(ctx)`（从 assistantBrowser 导出 `await currentDeps(ctx.threadId)`），即 deps 接口改成 `scopeOrigins: () => string[] | Promise<string[]>` 同步取 `trailSnapshot` 同款访问器。**选定实现**：给 assistantBrowser 增加 `export function currentDeps(threadId): ToolDeps | null`，httpProbe deps 传 `{ scopeOriginsAsync: async () => (await ensureAssistantBrowser(ctx)).scopeOrigins, cookiesFor }`（httpProbe 内部第一行 await）。
3. `sql_probe`：`envCtxOf()` 若 `envCtx.dbs.length === 0` 则不挂载；否则 `createSqlProbeTool({ env: envCtx, dbRefs: envCtx.dbs.map((d) => ({ label: d.label, dialect: d.dialect })) })`，外套 `wrap`。
4. `collect_case_steps`：
```ts
defineTool({
  name: 'collect_case_steps', label: 'collect_case_steps',
  description: '把本线程浏览器实测轨迹零 LLM 机械编译为 {instruction, compiled} 步骤列表，供 stage_case 按场景挑选。',
  promptGuidelines: '只统计执行成功的 click/fill/navigate/press/select；aria-ref 目标仅在系统验证过 role 定位器（validatedRoleLocator）时才编译。instruction 可改写，compiled 数组必须原样携带，禁止手改。',
  parameters: Type.Object({}),
  executionMode: 'sequential',
  execute: async () => {
    const steps = trailToCaseSteps(trailSnapshot(ctx.threadId) as never);
    if (steps.length === 0) return toolErr('轨迹中没有可编译的已执行动作：先用 navigate/click/fill 等实测，再调用本工具。');
    const text = steps.map((s, i) => `${i + 1}. ${s.instruction}\n   compiled=${JSON.stringify(s.compiled)}`).join('\n');
    return toolOk(`本轮实测已证明的步骤（stage_case 时按场景挑选，instruction 可改写，compiled 原样携带）：\n${text}`);
  },
}),
```
5. `authorize_destructive`：
```ts
defineTool({
  name: 'authorize_destructive', label: 'authorize_destructive',
  description: '在用户于对话中明确同意后，授权本线程执行破坏性实测动作（删除/覆盖存量数据）。未经用户同意调用即违规。',
  parameters: Type.Object({ confirm: Type.Boolean({ description: '必须显式 true' }) }),
  executionMode: 'sequential',
  execute: async (_id, p) => {
    if (p.confirm !== true) return toolErr('必须显式 confirm:true（先在对话里征得用户同意）。');
    setDestructiveAllowed(ctx.threadId, true);
    const d = await ensureAssistantBrowser(ctx);
    d.allowDestructive = true;
    return toolOk('已授权：本线程后续破坏性动作放行（仍优先自建专属数据再改删）。');
  },
}),
```

- [x] **Step 7: 装配单测（fake 依赖不打浏览器）**

`apps/api/test/space-native-tools.test.ts`：stub `assistantBrowser.js`（vi.mock ensureAssistantBrowser 返回内存 ToolDeps、trailSnapshot 返回预置轨迹），断言：工具名集合包含 11 动作工具 + http_probe + collect_case_steps + authorize_destructive（无 dbs 时无 sql_probe）；`collect_case_steps` 对预置轨迹返回编译步骤文本；`authorize_destructive` 未 confirm 拒绝。
```bash
cd apps/api && pnpm vitest run test/space-native-tools.test.ts test/http-probe.test.ts && cd ../.. && pnpm typecheck && pnpm build
```
Expected: 全绿。
- [x] **Step 8: Commit**

```bash
git add apps/api/src/execute/httpRequest.ts apps/api/src/pi/browser-tools apps/api/src/pi/space/nativeTools.ts apps/api/test
git commit -m "feat(api): mount authoring toolset on space threads — browser actions, http/sql probes, trail compilation, destructive consent"
```

---

### Task 5: guide 重写 + prod UPDATE SQL

**Files:**
- Modify: `apps/api/src/pi/space/reqDesign.ts:63,76-119`（CAPABILITY_BOUNDARY / CASE_AUTHORING_FLOW_ZH / _EN）
- Modify: `apps/api/test/space-session.test.ts:173-183`、`apps/api/test/prompt-override.test.ts:11-13`
- Create: `docs/superpowers/plans/2026-11-14-assistant-explore-authoring/prod-guide-update.sql`

- [x] **Step 1: 重写 CASE_AUTHORING_FLOW_ZH（reqDesign.ts:76-96 整段替换）**

```
## 建用例流程（实测式）

用户给出需求后，按以下循环产出用例。核心纪律：每条 compiled 步骤必须来自本次会话的真实执行证据，禁止凭空手写 DSL。

1. **检索参照**：`manage_cases search` 搜同类用例；命中则读全文（自然语言 + compiled 步骤）作为场景设计与步骤风格参照；R2 成功轨迹已自动注入，直接借鉴。
2. **逐场景实测**（一个独立场景 = 一条用例；正/负/边界由你按需求判断拆几条，每条都要实测）：
   - 浏览器场景：`navigate` 打开页面 → `observe` 看无障碍语义树定位元素 → `click`/`fill`/`press`/`select` 真实操作（系统自动验证 role 定位器并留痕）。
   - API 验证：`http_probe` 试发请求（限环境 origin），状态码/响应字段必须取自真实响应。
   - 数据验证：`sql_probe` 只读查库，断言取自真实行。
   - 不明确时按序：`observe`/`read_text` 看页面实证 → `repo_read`/`repo_grep` 看代码 → 直接问用户，不要臆测。
3. **编译步骤**：每个场景操作完成即调 `collect_case_steps`，轨迹零 LLM 机械编译为 {instruction, compiled} 列表；按场景挑选步骤，可改写 instruction 文案，compiled 数组原样携带进 `stage_case`。
4. **暂存**：`stage_case` 每场景一条；`expectedOutcome` 写执行时观察到的真实终态；API/SQL 步的 compiled 用 `http_probe`/`sql_probe` 返回的 compiledStep。
5. **破坏性操作**（删除/覆盖存量数据）：先在对话中征得用户同意 → `authorize_destructive` → 执行；优先自建专属数据再改删，不碰存量业务数据。
6. **交付**：引导用户在暂存面板勾选保存落库。
```

- [x] **Step 2: CASE_AUTHORING_FLOW_EN（:99-119）逐段对译上面的 6 步**（英文正文，工具名/纪律一致）。

- [x] **Step 3: CAPABILITY_BOUNDARY（:63）清理**

Grep 文内 `verify_case|solidify_case` 的句子整句删除，替换为一句：
`用例由助手在真实浏览器实测生成（步骤自带执行证明）；存量自然语言用例可在对话中让助手实测后经暂存补齐 compiled 步骤。`

- [x] **Step 4: 更新两处测试断言**

`space-session.test.ts:173-183`：改为断言 CASE_AUTHORING_FLOW 含 `collect_case_steps` 且不含 `verify_case`。`prompt-override.test.ts:11-13`：快照/字面量同步。

- [x] **Step 5: prod UPDATE SQL**

`seed.ts:11-14` 读出 0002/0003/0004 的固定 UUID，写入 SQL 文件（release 时手动执行，ON CONFLICT DO NOTHING 不会刷新已存在行）：
```sql
-- Run on prod228 after release: guide bodies live in code but seed uses ON CONFLICT DO NOTHING.
UPDATE assistant_guides SET body = '<CASE_AUTHORING_FLOW_ZH 新正文>' WHERE id = '<0002 的 UUID>';
UPDATE assistant_guides SET body = '<CASE_AUTHORING_FLOW_EN 新正文>' WHERE id = '<0003 的 UUID>';
UPDATE assistant_guides SET body = '<CAPABILITY_BOUNDARY 新正文>' WHERE id = '<0004 的 UUID>';
```

- [x] **Step 6: 验证 + Commit**

```bash
cd apps/api && pnpm vitest run test/space-session.test.ts test/prompt-override.test.ts && cd ../.. && pnpm typecheck
```
```bash
git add apps/api/src/pi/space/reqDesign.ts apps/api/test docs/superpowers/plans/2026-11-14-assistant-explore-authoring
git commit -m "feat(api): rewrite authoring guides for the in-chat exploration flow + prod guide UPDATE SQL"
```

---

### Task 6: R2 轨迹证据锚点切换

**Files:**
- Modify: `apps/api/src/scheduler/trajectoryParse.ts:68-102`（findVerifiedLocalIds）
- Modify: `apps/api/src/pi/space/stageRoute.ts:282-283`（注释）
- Test: `apps/api/test/trajectory-parse.test.ts`、`apps/api/test/trajectory-worker.test.ts`

- [x] **Step 1: 改测试夹具为失败态先行**

`trajectory-parse.test.ts` 现有 8 处 verify_case 夹具：改为 stage_case 语义并新增两条断言——① stage_case 无 compiled 步骤 → 不算证据；② stage_case 带 compiled + toolResult 非错误 → 算证据；③ 同 localId 重新 stage（无 compiled）→ 重置。保留原"确认落库才入队"的外层语义测试。

- [x] **Step 2: 实现**

`findVerifiedLocalIds` 内判定替换（保持函数签名与调用方 trajectoryWorker.ts 不变）：
```ts
// Old anchor: verify_case success (result==='passed' && basedOn==='staged').
// New anchor: stage_case whose steps carry >=1 non-empty compiled array + non-error tool result.
// Re-staging the same localId resets the previous evidence until a qualifying result arrives.
const STAGE_WITH_PROOF = (args: Record<string, unknown>): boolean => {
  const steps = Array.isArray(args.steps) ? args.steps : [];
  return steps.some((s) => Array.isArray((s as { compiled?: unknown }).compiled) && (s as { compiled: unknown[] }).compiled.length > 0);
};
```
扫描循环里：`c.name === 'stage_case'` 时记 `pending.set(localId, STAGE_WITH_PROOF(c.arguments))`；对应 toolResult（`toolCallId` 匹配、`toolName==='stage_case'`）到达时 `isError===false && pending 标记为 true` → 加入结果集；`isError===true` 或标记 false → 移除。删掉 verify_case 分支与 `verifyPassed()`（:95-102）。
`stageRoute.ts:282-283` 注释 `the verify verdict is checked by the worker` → `the execution-proof verdict is checked by the worker`。

- [x] **Step 3: 更新 trajectory-worker.test.ts 夹具（:63/72/74 verify_case JSONL → stage_case JSONL）并跑**

```bash
cd apps/api && pnpm vitest run test/trajectory-parse.test.ts test/trajectory-worker.test.ts
```
Expected: 全绿。
- [x] **Step 4: Commit**

```bash
git add apps/api/src/scheduler/trajectoryParse.ts apps/api/src/pi/space/stageRoute.ts apps/api/test/trajectory-parse.test.ts apps/api/test/trajectory-worker.test.ts
git commit -m "feat(api): trajectory evidence anchor switches to execution-proven stage_case calls"
```

---

### Task 7: 会话信号/失败教训/outcome-note 锚点

**Files:**
- Modify: `apps/api/src/pi/space/sessionSignals.ts:81,97-98,196,198`
- Modify: `apps/api/src/pi/space/failureLessons.ts:171-183`（提示词话术）
- Modify: `apps/api/src/pi/space/tools/outcomeNote.ts:81-82`
- Test: `session-signals.test.ts`、`session-signals-collector.test.ts`、`failure-lessons.test.ts`、`outcome-note.test.ts`

- [x] **Step 1: sessionSignals 换锚点**

L81 `verifyCalls: toolCallsByName['verify_case'] ?? 0` 替换为失败动作计数（同一遍历源上统计）：
```ts
const ACTION_TOOLS = new Set(['navigate', 'click', 'fill', 'press', 'select', 'scroll', 'back', 'wait', 'observe', 'screenshot', 'read_text', 'http_probe', 'sql_probe']);
// at L81 (same iteration that builds toolCallsByName):
const actionFailures = /* count toolResults with isError===true && ACTION_TOOLS.has(toolName) */;
```
L97-98 嫌疑分：`m.actionFailures >= 12 → +4`、`>= 5 → +2`（动作调用比 verify 轮次便宜，阈值放大）。L196/198 文案 `verify N 次` → `实测动作失败 N 次`。

- [x] **Step 2: failureLessons 提示词（:171-183）**：`verify 死循环/verify 次数` 话术改为「实测动作连续失败/反复重试同一步骤」话术；outcome-note（:81-82）`verify_case 的终态判定必然落空…再 verify_case` 改为「实测缺失时终态判定落空…用 collect_case_steps 补执行证明」语义。

- [x] **Step 3: 测试更新并跑**

```bash
cd apps/api && pnpm vitest run test/session-signals.test.ts test/session-signals-collector.test.ts test/failure-lessons.test.ts test/outcome-note.test.ts
```
Expected: 全绿（夹具里的 verify_case JSONL 换成动作失败 JSONL）。
- [x] **Step 4: Commit**

```bash
git add apps/api/src/pi/space apps/api/test
git commit -m "feat(api): session quality signals re-anchor to authoring action failures"
```

---

### Task 8: 删除 verify_case/solidify_case 与孤立模块

**Files:**
- Delete: `apps/api/src/pi/space/tools/verifyCase.ts`、`solidifyCase.ts`、`src/pi/space/tools/verifyCase.gate.test.ts`、`apps/api/test/pi-verify-case.test.ts`、`apps/api/test/pi-solidify-case.test.ts`
- Delete（孤立确认后）: `verifyTrace.ts` + `test/pi-verify-trace.test.ts`、`tools/browserSessions.ts` + `test/browser-sessions.test.ts`、`failureDiagnosis`（若无其他消费方）
- Modify: `tools/index.ts:21,23,88,89`、`test/space-identity.test.ts:33,46,88`、`test/pi-login-tools.test.ts:228`（注释）、`pi/space/router.ts`（verify_progress 引用/注释）

- [x] **Step 1: 孤立性核查（删除前必做）**

```bash
rg -ln 'verifyTrace' apps/api/src | grep -v 'tools/verifyCase.ts\|tools/solidifyCase.ts'
rg -ln 'browserSessions' apps/api/src | grep -v 'tools/verifyCase.ts'
rg -ln 'failureDiagnosis|diagnoseFailure' apps/api/src
rg -ln 'recordNlAiFailSignal' apps/api/src
rg -ln 'computeCaseOverlay' apps/api/src
rg -ln "from './solidifyCase.js'|from '\.\./solidifyCase" apps/api/src
rg -ln 'mapAiActionsToCompiled|isVisualStep' apps/api/src
```
判定规则：剔除 verifyCase.ts/solidifyCase.ts 自身后仍有消费方的模块**保留**（如 `aiActionMap.ts`、`staticLocator.ts`——repo.ts 在用）；零消费方的（预期：verifyTrace、browserSessions、failureDiagnosis、recordNlAiFailSignal 所在文件若仅此一处）**删除**。`mapAiActionsToCompiled` 的真实家在 `execute/aiActionMap.ts`（有独立测试 `test/ai-action-map.test.ts`），solidifyCase.ts 只是 re-export——删 re-export 即可。

- [x] **Step 2: 删注册与文件**

`tools/index.ts` 删 L21/L23 import 与 L88/L89 注册行。然后：
```bash
git rm apps/api/src/pi/space/tools/verifyCase.ts apps/api/src/pi/space/tools/solidifyCase.ts apps/api/src/pi/space/tools/verifyCase.gate.test.ts apps/api/test/pi-verify-case.test.ts apps/api/test/pi-solidify-case.test.ts
# + Step 1 判定为孤立的模块与其测试
```

- [x] **Step 3: 清理引用残渣**

`pi/space/router.ts`：verify_progress/solidify_progress 相关注释与事件说明（:427 附近）更新为通用表述；`stageRoute.ts` 若 import 了被删符号会由 typecheck 暴露；`space-identity.test.ts:33/46/88` 的 stub 工具表删两行；`pi-login-tools.test.ts:228` 测试名 `暖 verify_case` → `登录态缓存写入`。

- [x] **Step 4: 全量对照验证**

```bash
cd apps/api && TESTCONTAINERS_RYUK_DISABLED=true pnpm vitest run 2>&1 | tail -30
cd ../.. && pnpm typecheck && pnpm build
```
Expected: 失败文件集 = Task 7 完成时记录的基线红集合（三类既有 page.on/fixture/guide 基线），无新增红文件。

- [x] **Step 5: Commit**

```bash
git add -A apps/api && git status --short && git add apps/api
git commit -m "refactor(api): delete verify_case/solidify_case authoring tools and their orphaned support modules"
```

---

### Task 9: 下线批量固化功能

batchSolidify 内部直接调用被删工具（`execute/batchSolidify.ts:16-17,163,190`），整体下线。旧 compile-missing 用例由运行时 aiTask 兜底 + 对话内单条实测补齐（CaseDetail 按钮，Task 10）覆盖。

**Files:**
- Delete: `apps/api/src/execute/batchSolidify.ts`、`apps/api/src/pi/space/solidifyService.ts`、`apps/api/src/pi/space/solidifyRoute.ts`、`apps/api/test/solidify-service.test.ts`、`apps/api/test/batch-solidify.test.ts`、`apps/web/src/lib/solidifyProgress.ts`
- Modify: `apps/api/src/pi/space/router.ts:36,480`、`apps/api/src/routes/cases.ts:4,221-236,238+`（solidify-batches 端点与 schema import）、`apps/web/src/pages/GroupsPage.tsx:36,69,153,336-362`、web api client 的 `solidifyBatches`/批量触发方法、相关 i18n key

- [x] **Step 1: 先核对面**

```bash
rg -ln 'solidifyBatch|startSolidifyScan|runSolidifyScan|solidifyRoute|solidifyService' apps/api/src apps/web/src | sort
```
按命中清单逐文件处理；DB 表 `solidify_batches`/`solidify_batch_cases` **保留不删**（无破坏性迁移，代码停用即可）。

- [x] **Step 2: 删 api 侧**（文件 + router 注册 + cases.ts 端点 + 未用 schema import）。

- [x] **Step 3: 删 web 侧**（GroupsPage 的 `solidifyBatchId` URL 参数、批量触发函数、顶部 banner 与轮询 query、`lib/solidifyProgress.ts`、api client 方法、i18n 中批量固化文案 key——Grep `solidify` 于 `apps/web/src/i18n/locales/` 逐个处理）。

- [x] **Step 4: 验证 + Commit**

```bash
pnpm typecheck && pnpm build && cd apps/api && TESTCONTAINERS_RYUK_DISABLED=true pnpm vitest run 2>&1 | tail -20 && cd ../.. && cd apps/web && pnpm vitest run 2>&1 | tail -10
```
Expected: 无新增红。
```bash
git add apps/api apps/web && git commit -m "refactor: retire the batch-solidify feature (superseded by per-case in-chat authoring)"
```

---

### Task 10: web 清理 + live view 改线 + CaseDetail 改造

**Files:**
- Modify: `apps/web/src/features/space-assistant/spaceEventsStore.ts`（删 :29 区/:63 区/:130-132/:178-179/:238-372/:433-440/:520 verify/solidify 全部；新增 browserLive）
- Modify: `SpaceThreadPane.tsx`（删 :384-507 VerifyProgressCard、:508+ SolidifyProgressCard 及 :54-55 挂载）
- Modify: `LiveViewRail.tsx:24-35`、`pages/CaseDetail.tsx:154-166`、`i18n/locales/{zh-CN,en-US}/cases.json:141-144/149-153`、`i18n/locales/{zh-CN,en-US}/assistant.json:48,63`（verify/solidify 进度卡文案块删；`tool.verifyCase`/`tool.solidifyCase` :44-45 **保留**——历史线程渲染）
- Test: `spaceEventsStore.test.ts:52-63`、`LiveViewRail.test.tsx:28-35`

- [x] **Step 1: spaceEventsStore 换血**

删 verify/solidify 的类型/状态/handler/清理逻辑（上表行号），新增：
```ts
/** browser_live events: the assistant-thread authoring browser (start carries liveUrl; end freezes the frame for replay). */
export interface BrowserLiveState { liveUrl: string | null; result: string | null; seq: number }
// state: browserLive: BrowserLiveState | null（初始 null、thread 重置清空、60min 清理块并入）
// handler:
case 'browser_live': {
  const seq = typeof e.seq === 'number' ? e.seq : 0;
  if (e.phase === 'start') set({ browserLive: { liveUrl: (e.liveUrl as string) ?? null, result: null, seq } });
  else set({ browserLive: { liveUrl: get().browserLive?.liveUrl ?? null, result: 'ended', seq } });
  break;
}
```

- [x] **Step 2: LiveViewRail 候选源改线**

```ts
export function useActiveLiveView() {
  const browserLive = useSpaceEventsStore((s) => s.browserLive);
  const login = useSpaceEventsStore((s) => s.loginProgress);
  const candidates = [browserLive, login].filter((p) => p?.liveUrl) as Array<{ liveUrl: string | null; result: string | null; seq?: number }>;
  if (candidates.length === 0) return null;
  const running = candidates.filter((p) => p.result === null);
  const pool = running.length > 0 ? running : candidates;
  return pool.reduce((a, b) => ((b.seq ?? 0) > (a.seq ?? 0) ? b : a));
}
```
组件注释同步（不再是 login/verify/solidify 三源）。

- [x] **Step 3: SpaceThreadPane 删两卡**（组件 + 挂载行 + 相关 import）；`spaceEventsStore.test.ts` 改测 browserLive handler（start/end/seq 排序）；`LiveViewRail.test.tsx` 的 store stub 同步。

- [x] **Step 4: CaseDetail 改造**

`askAssistantToSolidify`（:154-166）改名 `askAssistantToRepair`，预填 prompt 换为：
```
请实测修复用例「{title}」的未固化步骤（{steps}）：先用 manage_cases get 读取该用例，然后在真实浏览器按各步 instruction 逐动作实测（navigate/observe/click/fill），调 collect_case_steps 取编译结果，经暂存（stage_case_op 的 update_step）补齐 compiled；无法稳定定位的步骤保持自然语言并说明原因。完成后引导我在暂存区勾选保存。
```
按钮文案 key 沿用 `unsolidifiedBadge`；`unsolidifiedTooltip`（zh :142 / en :150-153）文案改为「该步骤尚未固化为机械 DSL——点击跳转 AI 助手，助手将实测该用例并经暂存补齐 compiled 步骤」。`assistant.json` 删 `verify`/`solidify` 进度卡文案块（:48/:63），保留 `tool.verifyCase`/`tool.solidifyCase`。

- [x] **Step 5: 验证 + Commit**

```bash
cd apps/web && pnpm vitest run 2>&1 | tail -10 && cd ../.. && pnpm typecheck && pnpm build
```
```bash
git add apps/web && git commit -m "feat(web): browser_live live-view rail + AI-repair entry; drop verify/solidify progress cards"
```

---

### Task 11: 文档与注释收尾

**Files:** `README.md:35,44,87,94`、`README.zh-CN.md:35,44,87,94`、`infra/docker/web.nginx.conf:57`

- [x] **Step 1: README 四处改写**（中英对应）：
  - L35 对比表：`用例先由 AI 在真实浏览器实测跑通，再 solidify_case 固化…` → `AI 在真实浏览器里实测你的需求，每条步骤都带着执行证明落库（零验收重跑）`
  - L44 自愈卖点：`verify_case 真实浏览器逐步实测 + solidify_case 重编固化` → `实测即验收：步骤在生成时即被真实执行证明；页面结构变化时 step_locator_cache 自愈重编`（自愈能力本体是 step_locator_cache，保留卖点但换机制名）
  - L87 AI 助手流程：改为 `一句话建用例 → AI 检索同类用例 + 实测系统（observe 语义树/探针）→ collect_case_steps 编译 → 暂存面板保存；实测画面实时可看（browser_live）`
  - L94 工具集清单：删 `verify_case / solidify_case`，加 `http_probe / sql_probe / collect_case_steps`
- [x] **Step 2: nginx.conf:57 注释** `verify_case step's AI phase` → `authoring tool phase`。
- [x] **Step 3: Commit**

```bash
git add README.md README.zh-CN.md infra/docker/web.nginx.conf
git commit -m "docs: README reflects the in-chat exploration authoring flow"
```

---

### Task 12: 全量验证 + dev 端到端走查

- [x] **Step 1: 全量测试 + 构建**

```bash
pnpm typecheck && pnpm build && cd apps/api && TESTCONTAINERS_RYUK_DISABLED=true pnpm vitest run 2>&1 | tail -30 && cd ../web && pnpm vitest run 2>&1 | tail -10
```
Expected: 失败文件集 = 已知基线红（无新增）。

- [x] **Step 2: dev 环境端到端走查**（启动 dev api：记得 `env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_BASE_URL -u ANTHROPIC_MODEL` 四件套 + `ENCRYPTION_KEY` + `CHROMIUM_PATH`；dev PG 容器 itest-pg）。三条线：
  1. **纯 UI 用例**：聊天发一句需求 → 观察 navigate/observe/click/fill 工具调用链 → collect_case_steps → stage_case（compiled 非空）→ 暂存面板保存 → 用例详情看 compiled。
  2. **混合用例**：同一线程补一条含 http_probe（或 sql_probe）步骤的用例，确认 compiledStep 进 stage 并落库。
  3. **追问交互**：构造一个信息不足的需求，确认 agent 在对话里提问后继续；live view 右栏出画面（browser_live）。
- [x] **Step 3: 回归对照**：探索会话建一个会话跑通（共享模块零行为变化的最终证明）；存量用例详情页「补齐」按钮跳转助手实测流程可用。
- [x] **Step 4: 若有修复，收尾 Commit**

```bash
git add -A && git status --short
git commit -m "fix(api,web): walkthrough fixes for the authoring flow cutover"
```

---

## 自审记录（Self-Review）

1. **Spec 覆盖**：§3 新流程（T3/T4/T5）、§4.1 共享模块（T1）、§4.2 探针（T4）、§4.3 stage_case（已有形状，guide 层落地 T5）、§4.4 生命周期+live view（T3/T10）、§5 删除/改造清单（T6-T11）、§6 质量闸门（T4 collect_case_steps 只编译 ok+validated 步骤 + guide 纪律）、§7 边界（T3 登录、T4 authorize_destructive/origin 白名单）、§8 测试（各任务 + T12）。✅
2. **占位符**：`liveUrlOf` 与 rawRequest 返回字段两处标注「以被删代码/实际类型为准」——均为实现时对照单一已知锚点（verifyCase.ts liveUrl 拼法、httpRequest.ts:124 类型），非开放性 TBD。✅
3. **类型一致性**：`ToolDeps`（browser-tools/observe.ts）在 T3/T4 引用一致；`AssistantTrailEntry` 与 `trailStepOf`/`trailToCaseSteps` 入参对齐；`BrowserLiveState` 在 T3（api emit）与 T10（web handler）字段一致（type/phase/liveUrl/seq）。✅
