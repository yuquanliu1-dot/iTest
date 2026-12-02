# 入口路径纪律（深链探测判据）+ 执行器入口未落地归因 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AI 建例时以「开场深链实测」为判据决定 url 字段放深链还是冷入口+导航步骤；回放时初始化导航未落地写进报告归因（InitNavRedirected 标记）。

**Architecture:** B（治本）改两处提示词文案（stage-tools.ts 指南条目 + reqDesign.ts 建例流程 ZH/EN），判据本身是实测——建例开场浏览器=登录 cookie+无界面状态，与回放上下文同构，深链落地与否直接可测；同步 UPDATE dev/prod 库 assistant_guides 0002/0003 两行。C（兜底）给 `PreflightReport` 加可选 `initNav` 字段，cdp.ts 在 init-goto 处捕获、附着进 preflight 报告，runCase 的 buildSummary 把未落地转成 summary 的 `InitNavRedirected(→finalUrl)` 标记——summary 已在 ReportDetail.tsx:295 与 Reports.tsx:365 渲染，preflight jsonb 已落库（runCase.ts:562），零 schema 迁移、零 web 改动。

**Tech Stack:** TypeScript / playwright-core / vitest / PostgreSQL (dev: docker 容器 itest-pg, db=itest, user=itest)

**背景（prod228 事故 4a39c9b9）：** 助手实测时亲手走完「切产品线→选项目→进版本→探索式测试页」，但按旧纪律（stage-tools.ts:480）把整段入口导航折叠进 url 字段的深链；回放浏览器是全新上下文（只有登录 cookie，无 localStorage 的 `itest-current-project`），iTest 自己的 ProjectGuard 把深链弹回首页，init-goto 检测到未落地但按旧设计只 warn+继续 → step 0 在错误页面全灭。新纪律：深链实测可靠 → 优先用深链（现状最优）；被弹回 → 冷入口 + 导航步骤保留。

**纪律（每个任务都适用）：**
- 工作区可能有并行会话改动；每个任务只 `git add` 本任务清单里的文件，绝不碰 apps/web 下的 Explorations 相关文件。
- 注释一律英文（仓库规范）；中文只出现在 AI 提示词文案里。
- 测试一律从 `apps/api` 目录跑。

---

### Task 1: shared — PreflightReport 增加 initNav 字段

**Files:**
- Modify: `packages/shared/src/playback.ts:64-73`

- [ ] **Step 1: 给 PreflightReport 加可选 initNav 字段**

在 `export interface PreflightReport {`（playback.ts:64）的 `durationMs: number;` 之后、闭括号之前插入：

```typescript
  /** init-goto evidence: whether the case-level url landed (one landed-check retry included). Absent when there was no case url
   *  or step 0 was the same navigate (init skipped). finalUrl is recorded on a miss only — runCase's buildSummary turns a miss
   *  into the report summary's InitNavRedirected(→finalUrl) tag, attributing "entrance never reached" vs "steps are wrong". */
  initNav?: { targetUrl: string; landed: boolean; finalUrl?: string };
```

- [ ] **Step 2: 重编译 shared（编译产物是 src/ 下的 .js，不重编下游读到旧产物）**

```bash
cd /Users/lyq/workdir/codedev/iTest/packages/shared && npx tsc -p tsconfig.json
```

Expected: exit 0，无输出。

- [ ] **Step 3: 验证产物已更新**

```bash
grep -n "initNav" /Users/lyq/workdir/codedev/iTest/packages/shared/src/playback.js
```

Expected: 命中若干行（interface 在 .js 里不保留，但为保险确认无语法错误——若 grep 无命中也算过，因为 interface 是纯类型；以 tsc exit 0 为准）。

- [ ] **Step 4: Commit**

```bash
git add packages/shared/src/playback.ts packages/shared/src/playback.js
git commit -m "feat(shared): preflight report carries init-goto evidence (initNav)"
```

---

### Task 2: cdp — init-goto 结果捕获并附着进 preflight 报告

**Files:**
- Modify: `apps/api/src/execute/cdp.ts:1276-1294`（init-goto 块 + preflight 调用）
- Test: `apps/api/test/execute-cdp.test.ts`（在 `init goto fires when steps[0] is not a navigate` 用例之后追加两个用例）

- [ ] **Step 1: 写失败测试**

在 `apps/api/test/execute-cdp.test.ts` 顶部 import 区加（若尚无）：

```typescript
import type { PreflightReport } from '@itest/shared';
```

在 `it('init goto fires when steps[0] is not a navigate', ...)` 用例（:545-557）之后追加：

```typescript
  it('init goto 落地 → initNav(landed:true) 附着进 preflight 报告（证据入库）', async () => {
    mocked.__page.goto.mockClear();
    let captured: PreflightReport | undefined;
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000054',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#x' }] }] }],
      { reportId: 'r-init-nav-hit' },
      'https://init.example.com',
      undefined,
      (r) => { captured = r; },
    );
    expect(captured?.initNav).toEqual({ targetUrl: 'https://init.example.com', landed: true });
  });

  it('init goto 未落地（深链被弹回）→ initNav(landed:false+finalUrl) 附着；不阻断执行', async () => {
    mocked.__page.goto.mockClear();
    // 两次 landed-check 尝试都弹回：noop goto 不更新 mock 的 lastGotoUrl，url() 停留在默认 'https://example.com/path' ≠ 目标
    const noopGoto = () => Promise.resolve(undefined);
    mocked.__page.goto.mockImplementationOnce(noopGoto).mockImplementationOnce(noopGoto);
    let captured: PreflightReport | undefined;
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000053',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#x' }] }] }],
      { reportId: 'r-init-nav-miss' },
      'https://init.example.com/deep',
      undefined,
      (r) => { captured = r; },
    );
    expect(captured?.initNav).toEqual({
      targetUrl: 'https://init.example.com/deep',
      landed: false,
      finalUrl: 'https://example.com/path',
    });
    expect(results[0]!.status).toBe('passed'); // 未落地不阻断——沿用既有语义
  });
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp.test.ts -t 'initNav'
```

Expected: 2 failed（`captured?.initNav` 为 undefined）。

- [ ] **Step 3: 实现**

`apps/api/src/execute/cdp.ts` 在 runStepsInContext 内，把 :1276-1294 改为：

```typescript
  let initLanded = false;
  let initNav: PreflightReport['initNav'] | undefined;
  if (targetUrl && !firstStepIsSameNav) {
    // goto + landed-check retry (an SPA deep-link cold start may be bounced back to the home page by the frontend's fallback route; one retry usually wins the race;
    // wait semantics and comments in gotoWithLandedRetry). Still unlanded doesn't block — the failure-page evidence exposes the real location.
    const landed = await gotoWithLandedRetry(page, targetUrl);
    initLanded = landed.landed;
    initNav = { targetUrl, landed: landed.landed, ...(landed.landed ? {} : { finalUrl: landed.finalUrl }) };
    if (!landed.landed) {
      logger.warn({ caseId, targetUrl, finalUrl: landed.finalUrl }, 'init goto 未落到目标页(深链被重定向),继续执行');
    }
  }
  // preflight: pre-execution checks (URL reachable / login state / tabs / origin). Failures don't block execution.
  // skipNavigate=init already landed: preflight's second goto equals a full-page reload with no settle wait, throwing a slow SPA back
  // into its startup phase (prod228 02c812ea blank-first-step root cause) — already on the page, so only check, never navigate again.
  try {
    const report = await preflight(page, { url: targetUrl ?? null, title: '' }, { skipNavigate: initLanded });
    // initNav rides the preflight report out (runCase persists the preflight jsonb and turns a miss into the summary's
    // InitNavRedirected tag); executeCaseReal/InBrowser signatures stay unchanged.
    onPreflight?.(initNav ? { ...report, initNav } : report);
  } catch (e) {
    logger.warn({ err: e, caseId }, 'preflight failed; continuing');
  }
```

（即：原 `const landed = ...` 块加一行 `initNav = ...`；原 `onPreflight?.(report)` 改为条件展开。其余行原样。）

- [ ] **Step 4: 跑测试确认通过（同文件回归）**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp.test.ts
```

Expected: 全绿（含既有 init-goto 三个用例——它们不传 onPreflight，不受影响）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/execute/cdp.ts apps/api/test/execute-cdp.test.ts
git commit -m "feat(execute): attach init-goto outcome to the preflight report (initNav)"
```

---

### Task 3: runCase — 报告 summary 的 InitNavRedirected 归因标记

**Files:**
- Modify: `apps/api/src/execute/runCase.ts:572-580`（buildSummary）
- Create: `apps/api/test/run-case-summary.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `apps/api/test/run-case-summary.test.ts`：

```typescript
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL } from './helpers/db.js';
import type { PreflightReport } from '@itest/shared';
// ExecStepResult lives in cdp.ts (not shared); type-only import is erased at runtime — no db-client side effect.
import type { ExecStepResult } from '../src/execute/cdp.js';

// runCase.ts pulls the db client at module load — same pg-helper pattern as prompt-override.test.ts.
let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('buildSummary — 入口未落地归因标记', () => {
  const passedStep: ExecStepResult = { order: 1, status: 'passed', durationMs: 0, startedAt: new Date().toISOString() };
  const failedStep: ExecStepResult = { order: 1, status: 'failed', durationMs: 0, startedAt: new Date().toISOString() };

  it('initNav.landed=false → summary 追加 InitNavRedirected(→finalUrl)', async () => {
    const { buildSummary } = await import('../src/execute/runCase.js');
    const preflight: PreflightReport = {
      urlReachable: true, loggedIn: true, durationMs: 1,
      initNav: { targetUrl: 'https://sut/p/v/deep', landed: false, finalUrl: 'https://sut/' },
    };
    const s = buildSummary([failedStep], preflight);
    expect(s).toContain('InitNavRedirected(→https://sut/)');
  });

  it('initNav 落地或缺失 → 无标记；无 preflight → 纯 base', async () => {
    const { buildSummary } = await import('../src/execute/runCase.js');
    const base: PreflightReport = { urlReachable: true, loggedIn: true, durationMs: 1 };
    expect(buildSummary([passedStep], { ...base, initNav: { targetUrl: 'u', landed: true } })).not.toContain('InitNavRedirected');
    expect(buildSummary([passedStep], base)).not.toContain('InitNavRedirected');
    expect(buildSummary([passedStep], undefined)).toBe('1 steps, 1 passed, 0 failed');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/run-case-summary.test.ts
```

Expected: FAIL——`buildSummary` 未导出（import 得到 undefined）。

- [ ] **Step 3: 实现**

`apps/api/src/execute/runCase.ts:572` 把 `function buildSummary(` 改为 `export function buildSummary(`，并在 tags 组装处加一行。最终函数：

```typescript
export function buildSummary(steps: ExecStepResult[], preflight: PreflightReport | undefined): string {
  const passed = steps.filter((r) => r.status === 'passed').length;
  const base = `${steps.length} steps, ${passed} passed, ${steps.length - passed} failed`;
  if (!preflight) return base;
  const tags: string[] = [];
  if (!preflight.urlReachable) tags.push('URLUnreachable');
  if (!preflight.loggedIn) tags.push('NotLoggedIn');
  if (preflight.originMismatch) tags.push('OriginMismatch');
  // Entrance-miss attribution (prod228 4a39c9b9: deep link bounced by the SUT's route guard — steps then fail on the wrong page;
  // the tag separates "entrance never reached" from "steps are wrong"). Rendered on the report page via data.summary.
  if (preflight.initNav && !preflight.initNav.landed) tags.push(`InitNavRedirected(→${preflight.initNav.finalUrl ?? 'unknown'})`);
  return tags.length ? `${base} · preflight: ${tags.join(',')}` : base;
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/run-case-summary.test.ts
```

Expected: 2 passed。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/execute/runCase.ts apps/api/test/run-case-summary.test.ts
git commit -m "feat(execute): InitNavRedirected tag in report summary for entrance-miss attribution"
```

---

### Task 4: 建例文案——深链探测判据（stage 指南 + 建例流程 ZH/EN）

**Files:**
- Modify: `apps/api/src/pi/space/tools/stage-tools.ts:480`（STAGE_PROMPT_GUIDELINES 该条目整体替换）
- Modify: `apps/api/src/pi/space/reqDesign.ts:79-110`（CASE_AUTHORING_FLOW_ZH/EN 各插一段）
- Test: `apps/api/test/space-session.test.ts`（新增一个 it 块）

- [ ] **Step 1: 写失败测试**

在 `apps/api/test/space-session.test.ts` 的 `describe('space session supervisor')` 内（`证据自取纪律文案` 用例之后）追加：

```typescript
  it('入口路径纪律：开场深链探测为判据，落地用深链/被弹回用冷入口+导航步骤（4a39c9b9 事故纪律反转）', async () => {
    const { CASE_AUTHORING_FLOW_ZH, CASE_AUTHORING_FLOW_EN } = await import('../src/pi/space/reqDesign.js');
    // ZH flow: the probe happens at live-testing start (browser isomorphic to the replay context)
    expect(CASE_AUTHORING_FLOW_ZH).toContain('深链探测（入口判据）');
    expect(CASE_AUTHORING_FLOW_ZH).toContain('被弹回的那次深链 navigate 不编进步骤');
    expect(CASE_AUTHORING_FLOW_EN).toContain('Deep-link probe (entry criterion)');
    expect(CASE_AUTHORING_FLOW_EN).toContain('is not staged');
    // stage guideline: the url-field decision rule with both branches
    const { STAGE_PROMPT_GUIDELINES } = await import('../src/pi/space/tools/stage-tools.js');
    const g = STAGE_PROMPT_GUIDELINES.join('\n');
    expect(g).toContain('入口路径纪律');
    expect(g).toContain('冷启动可靠落地的入口');
    expect(g).toContain('被弹回的那次深链 navigate 不要编进步骤');
    // the old unconditional "fold navigation into the url field" wording must not come back — it caused 4a39c9b9
    expect(g).not.toContain('steps 里不要再写一条 {kind:"navigate", url: case.url}');
  });
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/space-session.test.ts -t '入口路径纪律'
```

Expected: FAIL（文案尚未改）。

- [ ] **Step 3: 替换 stage-tools.ts:480 条目**

把这一行整体替换：

```typescript
  '- case 的「初始化导航 URL」(stage_case 的 url 字段)回放开始时已由系统执行,steps 里不要再写一条 {kind:"navigate", url: case.url} —— 重复导航既慢又让 locator 校验/网络抓取做两遍。step 真的意图是跳到不同页面/子路由时才写 navigate(url=目标 URL);只是「到登录页开始操作」时,不要写 navigate,直接 fill/click 即可。',
```

为：

```typescript
  '- 入口路径纪律（判据=实测，不是猜测）：建例开场的浏览器只有登录 cookie、无界面状态，与回放浏览器上下文完全同构——开场先 navigate 直达目标页深链，落地结果就是「冷启动可靠性」的直接证据。(a) 深链落地 → url 字段写该深链,steps 里不要再写入口导航或 {kind:"navigate", url: case.url}（重复导航既慢又让 locator 校验/网络抓取做两遍）;(b) 深链被弹回（落地后 URL 不是目标页——路由守卫/需界面状态的系统很常见,直接放 url 字段回放第一步起就在错误页面,后面步骤全灭）→ url 字段放冷启动可靠落地的入口（登录页或应用根路径）,从入口走到目标页的导航点击（选产品线/选项目/进版本/进模块等）已实测验证,编译成步骤保留;被弹回的那次深链 navigate 不要编进步骤。step 真的意图是跳到不同页面/子路由时才写 navigate(url=目标 URL);只是「到登录页开始操作」时,不要写 navigate,直接 fill/click 即可。',
```

- [ ] **Step 4: reqDesign.ts — CASE_AUTHORING_FLOW_ZH**

在模板字符串里，`2. **逐场景实测**（一个独立场景 = 一条用例；...）：` 行与 `   - 浏览器场景：...` 行之间插入一个子条目：

```
   - **深链探测（入口判据）**：开场浏览器只有登录 cookie、无界面状态，与回放上下文同构——先 \`navigate\` 直达目标页深链试落地：落地 → 该场景用例的 url 字段写此深链，不写入口导航；被弹回（落地后 URL 不是目标页）→ url 字段放冷启动可靠入口（登录页/应用根路径），从入口走到目标页的导航点击（选产品线/选项目/进版本/进模块等）编译成步骤保留，被弹回的那次深链 navigate 不编进步骤。
```

同模板第 4 步末尾（`...唯一允许手写 DSL 形状的例外（查询本身来自本次实测，不是臆造）。`之后、反引号结束前）追加一句：

```
url 字段按开场深链探测结果填（落地用深链/被弹回用冷启动入口，见步骤 2）。
```

- [ ] **Step 5: reqDesign.ts — CASE_AUTHORING_FLOW_EN**

在 `2. **Live-test scenario by scenario** ...：` 行与 `   - Browser scenarios:` 行之间插入：

```
   - **Deep-link probe (entry criterion)**: at session start the browser holds login cookies only (no UI state) — isomorphic to the replay context. First \`navigate\` straight at the deep link of the target page: if it lands, the case url field takes that deep link and no entrance navigation steps are written; if it bounces (the landed URL is not the target page), the url field takes a cold-start-reliable entry (login page / app root), and the navigation clicks from the entry to the target page (product line / project / version / module selection) are kept as compiled steps — the bounced deep-link navigate itself is not staged.
```

同模板第 4 步末尾（`...since the query itself is this session's execution evidence.` 之后、反引号结束前）追加：

```
Fill the url field per the opening deep-link probe (lands → deep link; bounces → cold-start entry; see step 2).
```

- [ ] **Step 6: 跑测试确认通过（同文件全量回归，既有文案断言不得破）**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/space-session.test.ts test/space-tools-datasets.test.ts
```

Expected: 全绿（既有断言 `逐场景实测`/`禁止凭空手写 DSL`/`Live-test scenario by scenario`/`never hand-write DSL`/`collect_case_steps` 等均为插入式修改，不受影响）。

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/pi/space/tools/stage-tools.ts apps/api/src/pi/space/reqDesign.ts apps/api/test/space-session.test.ts
git commit -m "feat(space): entry-path discipline — deep-link probe decides url field vs entrance steps"
```

---

### Task 5: dev 库 guide 行同步（0002/0003）+ prod UPDATE SQL 备好

**Files:**
- 数据变更: dev PG 容器 itest-pg 的 `assistant_guides` 两行（id 00000000-0000-0000-0000-000000000002 zh / …0003 en）
- 无 git 变更（seed 是 ON CONFLICT DO NOTHING，存量库必须手动 UPDATE；prod 行在下次发版时执行同一段 SQL）

- [ ] **Step 1: 生成并应用 dev UPDATE（dollar-quoting 免转义；body 以 Task 4 改后的常量全文为准）**

```bash
docker exec -i itest-pg psql -U itest -d itest <<'SQL'
UPDATE assistant_guides SET body = $BODY$## 建用例流程（实测式）

用户给出需求后，按以下循环产出用例。核心纪律：每条 compiled 步骤必须来自本次会话的真实执行证据，禁止凭空手写 DSL。

1. **检索参照**：`manage_cases search` 搜同类用例；命中则读全文（自然语言 + compiled 步骤）作为场景设计与步骤风格参照；R2 成功轨迹已自动注入，直接借鉴。
2. **逐场景实测**（一个独立场景 = 一条用例；正/负/边界由你按需求判断拆几条，每条都要实测）：
   - **深链探测（入口判据）**：开场浏览器只有登录 cookie、无界面状态，与回放上下文同构——先 `navigate` 直达目标页深链试落地：落地 → 该场景用例的 url 字段写此深链，不写入口导航；被弹回（落地后 URL 不是目标页）→ url 字段放冷启动可靠入口（登录页/应用根路径），从入口走到目标页的导航点击（选产品线/选项目/进版本/进模块等）编译成步骤保留，被弹回的那次深链 navigate 不编进步骤。
   - 浏览器场景：`navigate` 打开页面 → `observe` 看无障碍语义树定位元素 → `click`/`fill`/`press`/`select` 真实操作（系统自动验证 role 定位器并留痕）。
   - API 验证：`http_probe` 试发请求（限环境 origin），状态码/响应字段必须取自真实响应。
   - 数据验证：`sql_probe` 只读查库，断言取自真实行。
   - 不明确时按序：`observe`/`read_text` 看页面实证 → `repo_read`/`repo_grep` 看代码 → 直接问用户，不要臆测。
   - 任何实测步骤失败时如实记录并在对话中说明原因，不粉饰、不重试到假通过。
3. **编译步骤**：每个场景操作完成即调 `collect_case_steps`，轨迹零 LLM 机械编译为 {instruction, compiled} 列表；按场景挑选步骤，可改写 instruction 文案，compiled 数组原样携带进 `stage_case`。
4. **暂存**：`stage_case` 每场景一条；`expectedOutcome` 写执行时观察到的真实终态；API 步的 compiled 用 http_probe 返回的 compiledStep；SQL 步 compiled 写 {kind:'sql', sql:<sql_probe 本次实查的那条 SQL>}，断言值取自探针返回的真实行——这是唯一允许手写 DSL 形状的例外（查询本身来自本次实测，不是臆造）。url 字段按开场深链探测结果填（落地用深链/被弹回用冷启动入口，见步骤 2）。
5. **破坏性操作**（删除/覆盖存量数据）：先在对话中征得用户同意 → `authorize_destructive` → 执行；优先自建专属数据再改删，不碰存量业务数据。
6. **交付**：引导用户在暂存面板勾选保存落库。$BODY$
WHERE id = '00000000-0000-0000-0000-000000000002';

UPDATE assistant_guides SET body = $BODY$## Case authoring flow (live-testing)

After the user gives a requirement, produce cases through the following loop. Core discipline: every compiled step must come from real execution evidence gathered in this session — never hand-write DSL out of thin air.

1. **Search for references**: `manage_cases search` for similar existing cases; for hits, read them in full (natural language + compiled steps) as references for scenario design and step style; R2 success trajectories are auto-injected — borrow from them directly.
2. **Live-test scenario by scenario** (one independent scenario = one case; decide per the requirement how many positive/negative/boundary cases to split into — every one of them must be live-tested):
   - **Deep-link probe (entry criterion)**: at session start the browser holds login cookies only (no UI state) — isomorphic to the replay context. First `navigate` straight at the deep link of the target page: if it lands, the case url field takes that deep link and no entrance navigation steps are written; if it bounces (the landed URL is not the target page), the url field takes a cold-start-reliable entry (login page / app root), and the navigation clicks from the entry to the target page (product line / project / version / module selection) are kept as compiled steps — the bounced deep-link navigate itself is not staged.
   - Browser scenarios: `navigate` to open the page → `observe` to read the accessibility semantic tree and locate elements → `click`/`fill`/`press`/`select` to operate for real (the system validates the role locators and records the trail automatically).
   - API verification: `http_probe` to send trial requests (restricted to environment origins); status codes / response fields must come from the real response.
   - Data verification: `sql_probe` for read-only DB queries; assertions must come from real rows.
   - When something is unclear, in order: `observe`/`read_text` for on-page evidence → `repo_read`/`repo_grep` for code → ask the user directly; never guess.
   - If any live-testing step fails, record it honestly and say why in the conversation — never dress up retries into a fake pass.
3. **Compile steps**: as soon as a scenario's operations are done, call `collect_case_steps` — the trail is mechanically compiled with zero LLM into an {instruction, compiled} list; pick the steps per scenario, you may reword the instruction text, and carry the compiled arrays verbatim into `stage_case`.
4. **Stage**: `stage_case`, one case per scenario; write the real final state observed during execution into `expectedOutcome`; http steps use http_probe's returned compiledStep; sql steps write {kind:'sql', sql:<the exact query just run via sql_probe>} with assertion values taken from the probe's real rows — the single sanctioned exception to the no-handwritten-DSL rule, since the query itself is this session's execution evidence. Fill the url field per the opening deep-link probe (lands → deep link; bounces → cold-start entry; see step 2).
5. **Destructive operations** (deleting / overwriting existing data): get the user's consent in the conversation first → `authorize_destructive` → then execute; prefer creating your own dedicated data to modify and delete — never touch existing business data.
6. **Deliver**: guide the user to check and save the cases from the staging panel.$BODY$
WHERE id = '00000000-0000-0000-0000-000000000003';
SQL
```

Expected: `UPDATE 1` ×2。

- [ ] **Step 2: 标记验证（与既有实践一致：内容标记比对，不靠 updated_at）**

```bash
docker exec -i itest-pg psql -U itest -d itest -c "
SELECT position('深链探测（入口判据）' in body) > 0 AS zh_probe,
       position('被弹回的那次深链 navigate 不编进步骤' in body) > 0 AS zh_drop,
       position('冷启动可靠入口' in body) > 0 AS zh_entry
FROM assistant_guides WHERE id = '00000000-0000-0000-0000-000000000002';" -c "
SELECT position('Deep-link probe (entry criterion)' in body) > 0 AS en_probe,
       position('is not staged' in body) > 0 AS en_drop
FROM assistant_guides WHERE id = '00000000-0000-0000-0000-000000000003';"
```

Expected: zh_probe=t, zh_drop=t, zh_entry=t, en_probe=t, en_drop=t。

- [ ] **Step 3: 与代码常量逐字节核对（防转录漂移）**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx tsx -e "
import { Pool } from 'pg';
import { CASE_AUTHORING_FLOW_ZH, CASE_AUTHORING_FLOW_EN } from './src/pi/space/reqDesign.js';
const pool = new Pool({ connectionString: 'postgresql://itest@localhost:5432/itest' });
const r = await pool.query(\"SELECT id, body FROM assistant_guides WHERE id IN ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000003')\");
const byId = Object.fromEntries(r.rows.map((x) => [x.id, x.body]));
console.log('zh match:', byId['00000000-0000-0000-0000-000000000002'] === CASE_AUTHORING_FLOW_ZH);
console.log('en match:', byId['00000000-0000-0000-0000-000000000003'] === CASE_AUTHORING_FLOW_EN);
await pool.end();
"
```

Expected: 两行均 `true`。（若 tsx eval 在本机不可用，降级为 `docker exec itest-pg psql -U itest -d itest -tA -c "SELECT body FROM assistant_guides WHERE id='00000000-0000-0000-0000-000000000002'" > /tmp/g2.txt` 后与常量 diff——以标记验证 + 逐字节比对两者都过为准。）

- [ ] **Step 4: prod UPDATE SQL 备忘（发版时执行，不在本计划内执行）**

把 Step 1 的同一段 SQL 存到发布清单备注（prod228：`docker exec -i <prod-pg 容器> psql -U <user> -d <db>`；只 UPDATE body，不 bump updated_at，与既有 guide UPDATE 实践一致；验证同 Step 2 的标记查询）。prod228 上 guide 行内容当前与 10-30 版本一致，UPDATE 后助手下个会话冷构建即生效。

---

### Task 6: 终验

**Files:** 无新改动；只跑验证。

- [ ] **Step 1: api 类型检查**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx tsc --noEmit
```

Expected: exit 0。

- [ ] **Step 2: shared 类型检查**

```bash
cd /Users/lyq/workdir/codedev/iTest/packages/shared && npx tsc --noEmit
```

Expected: exit 0。

- [ ] **Step 3: 受影响测试文件全绿**

```bash
cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp.test.ts test/cdp-goto-retry.test.ts test/run-case-summary.test.ts test/space-session.test.ts test/space-tools-datasets.test.ts test/prompt-override.test.ts
```

Expected: 全绿。（全量套件有既有基线红——console capture 类 118 例；回归判定以本文件集 before/after 对照为准，不跑全量。）

- [ ] **Step 4: git status 核对（并行会话纪律 + 跑测试后无源码污染）**

```bash
cd /Users/lyq/workdir/codedev/iTest && git status --short
```

Expected: 只剩本计划的 4 个 commit 已入库；工作区无计划外改动（并行会话文件除外，不碰）。若有陌生源码改动（如 step-dsl-spec.ts 被测试进程写脏），还原后再收尾。

---

## 验收口径（对照 prod228 事故 4a39c9b9）

1. 助手按新纪律建同类用例：开场深链探测落地 → url 字段=深链；被弹回 → url 字段=登录页/根路径 + 「选产品线/选项目/进版本/进模块」作为 compiled 步骤保留。
2. 回放时若入口仍未落地：报告 summary 出现 `InitNavRedirected(→<finalUrl>)`，一眼区分「入口没到」vs「步骤错」；preflight jsonb 留有 initNav 证据。
3. `assistant_guides` 0002/0003 与代码常量逐字节一致（dev 已 UPDATE；prod 随下次发版执行同段 SQL）。
