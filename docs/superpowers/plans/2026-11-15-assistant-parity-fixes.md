# AI 助手能力对齐修复批次（assertion 可写 + plan 环境绑定 + update_case patch 扩容）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 修复 parity 分析确认的四个数据正确性缺口：①步骤断言 write-once（所有更新路径可写 assertion，PUT 全量替换不再静默清空）；②web 端步骤编辑/录制回传保留 assertion；③stage_plan 的 environmentId 落库到默认分组；④stage_case_op update_case patch 补齐服务层已支持的字段。

**Architecture:** 断言归一化统一收敛到 `lib/step-migration.ts` 新增 `normalizeAssertionInput`（字符串→sanitize→migrateAssertion；对象→migrateAssertion 透传；null/undefined→null），路由/服务层/工具层共用。stage_case_op 沿用「工具层 zod 放行 → applyCaseOp 透传 → 服务层归一化写库」既有链路。

**Tech Stack:** Express + zod + drizzle（api）；React + client.ts 类型（web）。纯字段接线，无 schema 迁移（test_steps.assertion jsonb 已存在）。

**并行会话纪律：** 每个 task 只 `git add` 本计划清单内的文件；apps/web 的 Explorations.tsx / Explorations.test.tsx / 两个 explorations i18n 文件属于并行会话，绝不触碰。

---

### Task A: PUT /steps 接受并落库 assertion + web 端断言透传

**背景：** test_steps.assertion 只在创建路径可写；PUT 全量替换（web 步骤编辑/撤销/拖拽/粘贴/移动端录制的唯一写入口）在 zod 与 insert values 里都没有该字段 → 每次保存都把已有断言清空。web 端 StepClip/toClip/MobileRecorder 也不携带该字段。

**Files:**
- Modify: `apps/api/src/lib/step-migration.ts`（新增 normalizeAssertionInput）
- Modify: `apps/api/src/routes/steps.ts`（PUT zod + insert values）
- Modify: `apps/web/src/stores/stepClipboard.ts`（StepClip.assertion）
- Modify: `apps/web/src/pages/CaseDetail.tsx`（toClip 透传）
- Modify: `apps/web/src/features/mobile-recorder/MobileRecorder.tsx`（flushToCase 现有步骤透传）
- Modify: `apps/web/src/api/client.ts`（TestStep.assertion + replaceSteps/appendSteps 参数类型）
- Test: `apps/api/test/cases.test.ts`

- [x] **Step 1: 写失败测试（cases.test.ts 的 `steps PUT migration` describe 旁新增用例）**

```ts
it('PUT /api/cases/:id/steps 接受并落库 assertion（字符串归一化/对象透传/缺省=null）', async () => {
  const c = await createCaseViaApi(app); // 复用文件内既有建例 helper（按文件内实际用法）
  const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
    steps: [
      { action: { kind: 'navigate', url: '/x' }, source: 'manual', compiled: [{ kind: 'navigate', url: '/x' }], assertion: '页面包含登录成功' },
      { action: { kind: 'navigate', url: '/y' }, source: 'manual', compiled: [{ kind: 'navigate', url: '/y' }],
        assertion: { kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '已有断言' } },
      { action: { kind: 'navigate', url: '/z' }, source: 'manual', compiled: [{ kind: 'navigate', url: '/z' }] },
    ],
  });
  expect(r.status).toBe(200);
  expect(r.body.steps[0].assertion).toMatchObject({ kind: 'assertText', target: 'page', match: 'contains', equals: '页面包含登录成功' });
  expect(r.body.steps[1].assertion).toMatchObject({ equals: '已有断言' });
  expect(r.body.steps[2].assertion).toBeNull();
  // 再 PUT（编辑场景）：不带 assertion 的步骤 = 用户明确无断言 → null（全量替换语义）
  const r2 = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
    steps: [{ action: { kind: 'navigate', url: '/x' }, source: 'manual', compiled: [{ kind: 'navigate', url: '/x' }] }],
  });
  expect(r2.body.steps[0].assertion).toBeNull();
});
```

- [x] **Step 2: 跑测试确认失败** — `cd apps/api && npx vitest run test/cases.test.ts -t 'assertion'`，期望 404/断言失败（字段被剥掉）。

- [x] **Step 3: 实现 normalizeAssertionInput（step-migration.ts 末尾追加）**

```ts
/**
 * Normalizes an assertion *write input* (PUT /steps full replace, updateCaseStep, case-op update_step/insert_step)
 * into the stored jsonb shape. Three input families:
 *  - string  → trim/sanitize → migrateAssertion({kind:'assertText', text}) (canonical page-contains shape)
 *  - object  → migrateAssertion passthrough (legacy {kind:'assertText',text} migrates; canonical shapes return as-is)
 *  - null/undefined/anything else → null (no assertion; never throws — the caller persists null)
 */
export function normalizeAssertionInput(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const clean = sanitizeAssertion(raw);
    return clean === null ? null : (migrateAssertion({ kind: 'assertText', text: clean }) as Record<string, unknown>);
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return migrateAssertion(raw) as Record<string, unknown>;
  }
  return null;
}
```

- [x] **Step 4: steps.ts PUT 接线** — zod step 对象加 `assertion: z.unknown().optional(),`；import 处加 `normalizeAssertionInput`；insert return 对象加 `assertion: normalizeAssertionInput(s.assertion),`（放在 `delayMs` 旁）。

- [x] **Step 5: 跑测试确认通过**（同 Step 2 命令）。

- [x] **Step 6: web 端透传**
  - `stepClipboard.ts` StepClip 加 `/** Step-level assertion (canonical jsonb shape from GET); carried through edits so replaceSteps round-trips don't wipe it. */ assertion?: Record<string, unknown> | null;`
  - `CaseDetail.tsx` toClip：参数类型加 `assertion?: Record<string, unknown> | null`，返回体加 `assertion: s.assertion ?? undefined,`
  - `MobileRecorder.tsx` flushToCase 的 `current.steps.map(...)` 回调加 `assertion: s.assertion ?? undefined,`（新录步骤无断言，不用加）
  - `client.ts`：TestStep 加 `assertion?: Record<string, unknown> | null;`；replaceSteps/appendSteps 参数类型各加 `assertion?: unknown`

- [x] **Step 7: 回归** — `cd apps/api && npx vitest run test/cases.test.ts` 全绿；web 侧 `cd apps/web && npx tsc --noEmit`。

- [x] **Step 8: Commit** — `git add apps/api/src/lib/step-migration.ts apps/api/src/routes/steps.ts apps/api/test/cases.test.ts apps/web/src/stores/stepClipboard.ts apps/web/src/pages/CaseDetail.tsx apps/web/src/features/mobile-recorder/MobileRecorder.tsx apps/web/src/api/client.ts`，message: `feat(cases): PUT /steps accepts and persists step assertion; web edit/recorder paths carry it through`

### Task B: 服务层/工具层 assertion 可写（updateCaseStep / insertCaseStep / stage_case_op update_step+insert_step）

**Files:**
- Modify: `apps/api/src/services/cases.service.ts`（updateCaseStep patch + insertCaseStep body）
- Modify: `apps/api/src/pi/space/tools/case-ops-tools.ts`（zod、Type.Object、applyCaseOp、summaryFor、guidelines）
- Test: `apps/api/test/space-case-ops.test.ts`

- [x] **Step 1: 写失败测试**（space-case-ops.test.ts 内既有 applyCaseOp/update_step 用例风格）：update_step 带 `assertion:'列表出现新行'` → updateCaseStep 收到并落库 canonical 对象；`assertion:null` → 清空；不带 → 不动原值。insert_step 带 assertion → 落库。

- [x] **Step 2: 跑测试确认失败**（`npx vitest run test/space-case-ops.test.ts -t 'assertion'`）。

- [x] **Step 3: 实现**
  - `cases.service.ts` updateCaseStep：patch 类型加 `assertion?: unknown`；set 加 `if (patch.assertion !== undefined) set.assertion = normalizeAssertionInput(patch.assertion);`（undefined=不改动，null=清除）；注释更新为允许 instruction/compiled/assertion。
  - `insertCaseStep`：body 加 `assertion?: unknown`；values 加 `assertion: normalizeAssertionInput(body.assertion ?? null),`。
  - 两处 import `normalizeAssertionInput`（cases.service.ts 已 import sanitizeAssertion/migrateAssertion，追加即可）。
  - `case-ops-tools.ts` StageCaseOpInput 的 update_step 与 insert_step 各加 `assertion: z.union([z.string().max(2000), z.null()]).optional(),`（与 stage_case StepInput 同语义：字符串=自然语言断言，null=清除，缺省=不动）。
  - applyCaseOp update_step 透传 `assertion: v.assertion`；insert_step 同。
  - summaryFor update_step：willChange 加 `if (input.assertion !== undefined) willChange.push('assertion');`；afterStep/diff 补 assertion 维度。
  - 工具 parameters Type.Object：`assertion: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),`
  - STAGE_CASE_OP_GUIDELINES 字段映射行（update_step/insert_step）补 assertion；新增一行断言语义：步骤级 assertion 是机械回放的逐步判定依据（自然语言字符串即可，回放时 assertionJudge 按真实页面判），null=清除，缺省=不动；update_step 改断言不再受「只读 instruction/compiled」限制。

- [x] **Step 4: 跑测试通过 + 回归** `npx vitest run test/space-case-ops.test.ts test/cases.service.test.ts`。

- [x] **Step 5: Commit** — `git add apps/api/src/services/cases.service.ts apps/api/src/pi/space/tools/case-ops-tools.ts apps/api/test/space-case-ops.test.ts`，message: `feat(case-ops): stage_case_op update_step/insert_step accept assertion (string/null), wired through svc.updateCaseStep/insertCaseStep`

### Task C: stage_plan environmentId 落到默认分组

**背景：** stage_plan 工具已暂存 environmentId，但 stageRoute 保存时静默丢弃（注释自认 follow-up）。plans.service 的 createPlanGroup 已接受 environmentId（含项目校验）。

**Files:**
- Modify: `apps/api/src/pi/space/stageRoute.ts`
- Test: `apps/api/test/stage-save-gate.test.ts`

- [x] **Step 1: 写失败测试**：暂存 plan（environmentId=同批暂存 env 的 localId）+ 同批 env → save 后默认分组行 environmentId 落值；environmentId 指向不存在的 id → 保存成功但 saveWarnings 含「环境未解析」，分组 environmentId 为 null。

- [x] **Step 2: 跑测试确认失败**（`npx vitest run test/stage-save-gate.test.ts -t 'environmentId'`）。

- [x] **Step 3: 实现（stageRoute.ts）**
  - 1d env 循环加 `const createdEnvIds = new Map<string, string>();`，insertedEnv 后 `createdEnvIds.set(sel.localId, insertedEnv.id);`
  - 1e plan 循环，createPlanGroup 前解析：

```ts
// Staged plan environmentId → the default group's environmentId (the plan-level field is retired; the group row is the live config).
// Sources: batch-staged env localId (1d) or a real environment id in this project. Unresolvable → warning, no binding (save must not fail over a binding).
const stagedEnvId = row.environmentId ?? null;
let groupEnvId: string | undefined;
if (stagedEnvId) {
  const resolved = createdEnvIds.get(stagedEnvId)
    ?? (await db.select({ id: testEnvironments.id }).from(testEnvironments)
        .where(and(eq(testEnvironments.id, stagedEnvId), eq(testEnvironments.projectId, pid))))[0]?.id;
  if (resolved) groupEnvId = resolved;
  else saveWarnings.push(`计划「${row.name}」引用的环境未解析成功，分组未绑定环境`);
}
```
  - 建组处：`createPlanGroup(plan.id, { name: '默认分组', ...(groupEnvId ? { environmentId: groupEnvId } : {}) })`；无用例未建组且 stagedEnvId 存在时也 push 同款 warning。
  - import 加 `testEnvironments`。

- [x] **Step 4: 跑测试通过 + 回归** `npx vitest run test/stage-save-gate.test.ts test/stage-trajectory-hook.test.ts`。

- [x] **Step 5: Commit** — `git add apps/api/src/pi/space/stageRoute.ts apps/api/test/stage-save-gate.test.ts`，message: `feat(stage): staged plan environmentId binds to the default plan group at save; unresolved refs degrade to a save warning`

### Task D: update_case patch 扩容（requirementNo / tagIds / webServiceRef / scenarioId）

**背景：** 服务层 UpdateCasePatch 已支持 20 字段（含校验），工具层只放行 9 个；guidelines L104 已承诺 patch.webServiceRef 但形状里没有（文档/实现失配）。

**Files:**
- Modify: `apps/api/src/pi/space/tools/case-ops-tools.ts`
- Test: `apps/api/test/space-case-ops.test.ts`

- [x] **Step 1: 写失败测试**：update_case patch 带 `requirementNo:'REQ-2024-001'` / `tagIds:[<真实 tag id>]` / `webServiceRef:'web'` / `scenarioId:<同需求场景 id>` → 落库；service 校验路径（scenarioId 跨需求）报错不被 zod 吞掉。

- [x] **Step 2: 跑测试确认失败**。

- [x] **Step 3: 实现**
  - `UpdateCasePatchShape` 追加：

```ts
  /** Free-text external requirement number (e.g. REQ-2024-001); verbatim from the user, null clears. */
  requirementNo: z.string().max(64).nullable().optional(),
  /** Tag ids; full-set replace (service validates membership). */
  tagIds: z.array(z.string().uuid()).max(50).optional(),
  /** Web service identifier inside the bound environment (case.url joins against it). */
  webServiceRef: z.string().max(64).nullable().optional(),
  /** Scenario membership; must belong to the case's requirement (validated in the service). */
  scenarioId: z.string().uuid().nullable().optional(),
```
  - 工具 parameters 的 patch Type.Object 同步四字段（requirementNo/tagIds/webServiceRef/scenarioId，Union 带 Null 同既有风格）。
  - applyCaseOp update_case 已是 `svc.updateCase(caseId, v.patch as ...)` 透传，零改动。
  - STAGE_CASE_OP_GUIDELINES：字段映射行的 update_case patch 说明改为列出全部 13 字段；补一句 tagIds 全量替换（现有 ids 从 manage_cases get 拿）、requirementNo 原样转写、scenarioId 须属于用例所在需求。

- [x] **Step 4: 跑测试通过 + 回归** `npx vitest run test/space-case-ops.test.ts test/space-tools-cases.test.ts`。

- [x] **Step 5: Commit** — `git add apps/api/src/pi/space/tools/case-ops-tools.ts apps/api/test/space-case-ops.test.ts`，message: `feat(case-ops): update_case patch gains requirementNo/tagIds/webServiceRef/scenarioId (route parity)`

### 收尾

- [x] 全量 typecheck：`cd apps/api && npx tsc --noEmit`；`cd apps/web && npx tsc --noEmit`。
- [x] 受影响测试全绿：`npx vitest run test/cases.test.ts test/space-case-ops.test.ts test/stage-save-gate.test.ts test/cases.service.test.ts`。
- [x] `git status` 核对：无并行会话文件混入、无测试污染源码（step-dsl-spec 等反引号事故前科）。
