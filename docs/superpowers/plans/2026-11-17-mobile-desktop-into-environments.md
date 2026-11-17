# 移动端 / 桌面端 并入「环境」 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把项目级的「设备目标」「执行节点」两张表收进「环境」，成为与 `web` 平级的环境对象类型 `mobile` / `desktop`；用户可见名改为「移动端」「桌面端」；存量干净切换（删表、删页、删 API、删 AI 工具）。

**Architecture:** `environment_objects.object_type` 扩展为 `{ db, ssh, web, mobile, desktop }`；mobile / desktop 的**引用键 = 对象的 `label`**（不引入第二个名字，与 db / ssh 一致）。用例绑环境（`test_cases.default_env_id`）+ 选该环境内的某个对象（`test_cases.mobile_service_ref` / `desktop_service_ref`，varchar(120)，存 label）。执行期由 `execute/envContext.ts` 的 `resolveEnv()` 解析出 `MobileEntry` / `DesktopEntry`，`runCase` 解析后传给引擎（引擎不再按 id 找资源）。凭据统一走 `payload.secret`（AES-256-GCM），明文字段名为 `token`。

**Tech Stack:** TypeScript / Express / drizzle-orm / PostgreSQL / React 19 / TanStack Query / i18next / vitest / supertest / testcontainers

**设计稿：** `docs/superpowers/specs/2026-11-17-mobile-desktop-into-environments-design.md`

---

## 执行须知（每个任务都要遵守）

1. **只提交本任务清单里的文件。** 每个任务末尾给出精确的 `git add` 列表；提交前必须 `git diff --cached` 通读一遍，确认没有别的会话的 WIP 被卷进来。`apps/api/src/index.ts` 与 `apps/web/src/api/client.ts` 是共享文件——若 `git diff --cached` 里出现与本任务无关的 hunk，改用 `git add -p` 逐块暂存。
2. **其它会话正在改的文件，绝对不要碰：** `apps/web/src/pages/Explorations.tsx`、`apps/web/src/pages/Explorations.test.tsx`、`apps/web/src/i18n/locales/zh-CN/explorations.json`、`apps/web/src/i18n/locales/en-US/explorations.json`、`apps/api/src/scheduler/repairQueue.ts`、`apps/api/src/scheduler/repairWorker.ts`。
3. **提交信息与代码注释一律英文**（仓库既定纪律）。中文只允许出现在：UI 双语字符串、AI 提示词、seed 技能内容、归档 / 迁移 / 历史说明。
4. **测试命令：**
   - API 单文件：`cd apps/api && pnpm vitest run test/xxx.test.ts`
   - API 全量：`cd apps/api && pnpm test`（注意：当前基线有约 118 例红，属 console capture 类噪声；判定回归 = **同文件集 before/after 对照**，不是"全绿"）
   - Web：`cd apps/web && pnpm test` / `pnpm typecheck` / `pnpm i18n:check`
5. **中间任务是"先加后删"的顺序**：Task 1–7 只**新增**能力（旧的表/页/API 还在），Task 8 才做删除。所以 Task 1–7 的验证范围是**被触及的那几个测试文件**，不是全量。

---

## 文件总览

### 新增
- `apps/api/test/environments-mobile-desktop.test.ts` —— 环境对象 mobile/desktop 的 CRUD / 校验 / 掩码 / 唯一性
- `apps/api/test/environments-probe.test.ts` —— 桌面端对象探测

### 删除
- `apps/api/src/services/deviceTargets.service.ts`
- `apps/api/src/services/executionNodes.service.ts`
- `apps/api/src/routes/deviceTargets.ts`
- `apps/api/src/routes/executionNodes.ts`
- `apps/api/test/device-targets.test.ts`
- `apps/api/test/execution-nodes.test.ts`
- `apps/api/src/pi/space/tools/devices.ts`
- `apps/web/src/pages/DeviceTargetsPage.tsx`
- `apps/web/src/pages/ExecutionNodesPage.tsx`
- `apps/web/src/i18n/locales/zh-CN/device.json`
- `apps/web/src/i18n/locales/zh-CN/node.json`
- `apps/web/src/i18n/locales/en-US/device.json`
- `apps/web/src/i18n/locales/en-US/node.json`

### 关键修改
- `apps/api/src/db/schema.ts` —— 表与列
- `apps/api/test/helpers/db.ts` —— 手写 DDL 必须与 schema 同步
- `apps/api/src/services/environments.service.ts` —— 新对象类型 + 探测
- `apps/api/src/routes/environments.ts` —— objectType 枚举 + 探测路由
- `apps/api/src/execute/envContext.ts` —— mobile / desktop 条目族与解析器
- `apps/api/src/execute/engine.ts` / `runCase.ts` / `mobileEngine.ts` / `desktopEngine.ts` —— 引擎契约改为"解析后传入"
- `apps/api/src/routes/cases.ts` / `services/cases.service.ts` —— 用例字段与平台校验
- `apps/api/src/routes/plans.ts` / `services/plans.service.ts` / `execute/runPlan.ts` —— 计划级覆盖改名
- `apps/api/src/routes/reports.ts` —— 报告字段
- `apps/api/src/services/projectAccess.ts` —— 删设备/节点可见性断言
- `apps/api/src/pi/space/tools/environments.ts` / `index.ts` / `stage.ts` / `summary.ts` —— AI 侧
- `apps/web/src/api/client.ts` / `pages/EnvironmentsPage.tsx` / `pages/CaseDetail.tsx` / `features/mobile-recorder/MobileRecorder.tsx` / `App.tsx` / `pages/ProjectsHome.tsx` —— Web 侧
- `apps/web/src/i18n/locales/{zh-CN,en-US}/*.json` —— 文案改名

---

### Task 1: Schema —— 加三列（新列先落地，旧表后删）

**Files:**
- Modify: `apps/api/src/db/schema.ts`
- Modify: `apps/api/test/helpers/db.ts`

**Context:** 本任务**只加不删**，保证中间提交不破现有测试。加的列是 Task 5 / Task 7 的落点。

- [ ] **Step 1: 加 `test_cases` 的两个引用列**

`apps/api/src/db/schema.ts`，在 `testCases` 表里，删掉旧的三行（`mobileOs`、`mobileDeviceTargetId`、`desktopNodeId`）**先不删**——本任务只加。找到：

```ts
  platform: varchar('platform', { length: 16 }).notNull().default('web'),
  mobileOs: varchar('mobile_os', { length: 16 }),
  mobileDeviceTargetId: uuid('mobile_device_target_id').references(() => deviceTargets.id, { onDelete: 'set null' }),
  appRef: jsonb('app_ref').$type<AppRef | null>(),
  /** Desktop execution node (execution_nodes.id); only meaningful when platform='desktop'.
   *  Same "nullable FK + set null" convention as mobileDeviceTargetId: deleting a node unbinds without cascading into cases. */
  desktopNodeId: uuid('desktop_node_id').references(() => executionNodes.id, { onDelete: 'set null' }),
```

在 `appRef` **之前**插入：

```ts
  /** Mobile device object bound to the case (environment_objects label of an objectType='mobile' row in the bound environment).
   *  Empty = use the environment's default mobile object (resolved at execution time by resolveEnv). */
  mobileServiceRef: varchar('mobile_service_ref', { length: 120 }),
  /** Desktop device object bound to the case (environment_objects label of an objectType='desktop' row in the bound environment).
   *  Same convention as mobileServiceRef. */
  desktopServiceRef: varchar('desktop_service_ref', { length: 120 }),
```

> 长度 120 对齐 `environment_objects.label` 的 varchar(120)——mobile / desktop 的引用键就是 label（可以是中文设备名），不是 web 那种 ≤64 的变量名。

- [ ] **Step 2: 加 `reports.desktop_name`**

在 `reports` 表里，`deviceName` 那一行附近：

```ts
  deviceName: varchar('device_name', { length: 128 }),
```

在其**后面**插入：

```ts
  /** Desktop snapshot: the label of the desktop object used at execution time (renaming the object does not retroactively affect history). */
  desktopName: varchar('desktop_name', { length: 128 }),
```

> `reports.deviceTargetId` 本任务**不删**（Task 8 删）。`reports.mobileOs` 与 `test_steps.mobileOs` 保留不动。

- [ ] **Step 3: 同步手写 DDL**

`apps/api/test/helpers/db.ts` 的 `SCHEMA_SQL` 里，`test_cases` 的建表语句中加：

```sql
  mobile_service_ref varchar(120),
  desktop_service_ref varchar(120),
```

`reports` 的建表语句中加：

```sql
  desktop_name varchar(128),
```

> `SCHEMA_SQL` 是**手写**的，不从 drizzle 生成——schema 与它不一致时，测试会以"字段不存在"的方式炸。改完必须跑一次相关测试确认。

- [ ] **Step 4: 跑测试确认 DDL 一致**

```bash
cd apps/api && pnpm vitest run test/environments.test.ts test/cases.test.ts test/reports.test.ts
```

Expected: PASS（三个文件全绿）。若报 `column "mobile_service_ref" does not exist`，说明 SCHEMA_SQL 没改到位。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/db/schema.ts apps/api/test/helpers/db.ts
git diff --cached
git commit -m "feat(schema): add environment-bound mobile and desktop refs on cases"
```

---

### Task 2: environments.service —— mobile / desktop 对象类型

**Files:**
- Modify: `apps/api/src/services/environments.service.ts`
- Modify: `apps/api/src/routes/environments.ts`
- Test: `apps/api/test/environments-mobile-desktop.test.ts`（新建）

**Context:** `environment_objects` 表结构不变（`object_type` 是 varchar(32)）。本任务让服务层认识两种新类型：payload 校验、凭据加密（明文字段 `token`）、label 唯一性。

- [ ] **Step 1: 写失败测试**

新建 `apps/api/test/environments-mobile-desktop.test.ts`。**house style**（照 `apps/api/test/device-targets.test.ts`）：真库（testcontainers PG）+ `SCHEMA_SQL` 建表 + `seedProject`，service 与 route 都测。

```ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

let pool: import('pg').Pool;
let projectId: string;

beforeAll(async () => {
  pool = await createTestDatabase();
  process.env.DATABASE_URL = pool.uri;
  await pool.query(SCHEMA_SQL);
  projectId = await seedProject(pool);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('environment objects: mobile / desktop', () => {
  it('creates a mobile object and masks its token', async () => {
    const { createEnvironment, insertEnvironmentObject, listEnvironments } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'mobile-env' });
    const obj = await insertEnvironmentObject(env.id, {
      objectType: 'mobile',
      label: 'iPhone 15',
      payload: { os: 'ios', deviceRef: 'iPhone 15', token: 'secret-token' },
    });
    expect(obj.label).toBe('iPhone 15');
    expect(obj.hasSecret).toBe(true);
    // The plaintext token must never reach the DB; the stored secret is the AES triplet.
    const stored = await pool.query(
      'select payload from environment_objects where id = $1', [obj.id]);
    const payload = stored.rows[0].payload as Record<string, unknown>;
    expect(payload.token).toBeUndefined();
    expect(payload.secret).toMatchObject({ c: expect.any(String), i: expect.any(String), t: expect.any(String) });
    // The list view masks the secret.
    const envs = await listEnvironments(projectId);
    const listed = envs.find((e) => e.id === env.id)!.objects.find((o) => o.id === obj.id)!;
    expect((listed.payload as Record<string, unknown>).secret).toBe('••••••••');
  });

  it('rejects a mobile object without os or deviceRef', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'mobile-env-bad' });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'bad', payload: { deviceRef: 'x' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'bad2', payload: { os: 'ios' },
    })).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a desktop object without host or with a non-integer port', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'desktop-env' });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'd1', payload: { port: 4311 },
    })).rejects.toMatchObject({ status: 400 });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'd2', payload: { host: '10.0.0.1', port: 43.11 },
    })).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a duplicate label within the same environment and type', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'dup-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'dev', payload: { os: 'ios', deviceRef: 'a' } });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'dev', payload: { os: 'ios', deviceRef: 'b' },
    })).rejects.toMatchObject({ status: 409 });
  });

  it('allows the same label under a different type', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'cross-type-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'same', payload: { os: 'ios', deviceRef: 'a' } });
    const d = await insertEnvironmentObject(env.id, { objectType: 'desktop', label: 'same', payload: { host: '10.0.0.1', port: 4311 } });
    expect(d.label).toBe('same');
  });

  it('keeps the stored ciphertext when the token is left empty on update', async () => {
    const { createEnvironment, insertEnvironmentObject, updateEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'keep-secret-env' });
    const obj = await insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'keep', payload: { host: '10.0.0.1', port: 4311, token: 'tok' },
    });
    const updated = await updateEnvironmentObject(obj.id, { payload: { host: '10.0.0.2', port: 4312 } });
    expect(updated.hasSecret).toBe(true);
    const stored = await pool.query('select payload from environment_objects where id = $1', [obj.id]);
    const payload = stored.rows[0].payload as Record<string, unknown>;
    expect((payload.secret as { c: string }).c).toBeTruthy();
    expect(payload.host).toBe('10.0.0.2');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/environments-mobile-desktop.test.ts
```

Expected: FAIL —— `'mobile'` 不在 `ObjectType` 联合里（TS 编译错）或运行时 400/500。

- [ ] **Step 3: 扩 `OBJECT_TYPES` 与 payload 校验**

`apps/api/src/services/environments.service.ts`：

```ts
const OBJECT_TYPES = ['db', 'ssh', 'web', 'mobile', 'desktop'] as const;
```

紧接着 `assertSshPayload` 之后新增两个校验函数：

```ts
/** mobile object payload validation: os must be ios|android; deviceRef must be a non-empty string;
 *  remoteEndpoint is optional (empty = local simulator). The token is transient plaintext
 *  (encrypted into payload.secret by normalizeObjectPayload) and is never validated here —
 *  the "remote endpoint without token" rule is an execution-time check, same as the old device target. */
function assertMobilePayload(payload: Record<string, unknown>): void {
  if (payload.os !== 'ios' && payload.os !== 'android') {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 os 只能是 ios 或 android');
  }
  if (typeof payload.deviceRef !== 'string' || payload.deviceRef.trim().length === 0) {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 deviceRef 不能为空');
  }
  if (payload.remoteEndpoint !== undefined && payload.remoteEndpoint !== null && typeof payload.remoteEndpoint !== 'string') {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 remoteEndpoint 必须是字符串');
  }
}

/** desktop object payload validation: host must be a non-empty string; port must be an integer 1..65535;
 *  enabled is an optional boolean. The token is transient plaintext (encrypted into payload.secret). */
function assertDesktopPayload(payload: Record<string, unknown>): void {
  if (typeof payload.host !== 'string' || payload.host.trim().length === 0) {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 host 不能为空');
  }
  if (!Number.isInteger(payload.port) || (payload.port as number) < 1 || (payload.port as number) > 65535) {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 port 必须是 1-65535 的整数');
  }
  if (payload.enabled !== undefined && payload.enabled !== null && typeof payload.enabled !== 'boolean') {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 enabled 必须是布尔值');
  }
}
```

- [ ] **Step 4: `normalizeObjectPayload` 支持 `token` 明文字段**

同文件，`normalizeObjectPayload` 里改三处：

```ts
  const plain = objectType === 'ssh'
    ? (out.authType === 'password' ? out.password : out.privateKey)
    : objectType === 'mobile' || objectType === 'desktop'
      ? out.token
      : out.password;
  delete out.password;
  delete out.privateKey;
  // The plaintext token of a mobile / desktop object must never be persisted.
  delete out.token;
```

同时更新该函数上方的注释块，把 "db / web use password" 改成 "db / web use password; mobile / desktop use token"。

- [ ] **Step 5: 接上三个写入口的校验与唯一性**

同文件：

**(a) `insertEnvironmentObject`** —— 在 `if (input.objectType === 'ssh') { assertSshPayload(input.payload); }` 之后加：

```ts
    if (input.objectType === 'mobile') {
      assertMobilePayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'mobile', input.label ?? '默认');
    }
    if (input.objectType === 'desktop') {
      assertDesktopPayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'desktop', input.label ?? '默认');
    }
```

**(b) `upsertEnvironmentObject`** —— 已有分支（`existing` 命中）按 label 合并，天然不会撞名；**insert 分支**（`return (await tx.insert(...))` 之前）在 `if (input.objectType === 'ssh') { assertSshPayload(input.payload); }` 之后加：

```ts
    if (input.objectType === 'mobile') {
      assertMobilePayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'mobile', label);
    }
    if (input.objectType === 'desktop') {
      assertDesktopPayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'desktop', label);
    }
```

已存在分支（`if (existing)`）里也要校验合并后的 payload（照 web 的写法：先 merge 再校验）：

```ts
      if (input.objectType === 'mobile') {
        assertMobilePayload({ ...prev, ...input.payload });
      }
      if (input.objectType === 'desktop') {
        assertDesktopPayload({ ...prev, ...input.payload });
      }
```

**(c) `updateEnvironmentObject`** —— 在 `if (payload !== undefined && existing.objectType === 'ssh') { assertSshPayload(payload); }` 之后加：

```ts
  if (payload !== undefined && existing.objectType === 'mobile') {
    assertMobilePayload(payload);
  }
  if (payload !== undefined && existing.objectType === 'desktop') {
    assertDesktopPayload(payload);
  }
```

并在更新前检查改名冲突（`patch.label` 变更时）：

```ts
  if (patch.label !== undefined && (existing.objectType === 'mobile' || existing.objectType === 'desktop')) {
    await assertObjectLabelAvailable(db, existing.environmentId, existing.objectType, patch.label, objectId);
  }
```

**(d) 新增唯一性辅助函数** —— 放在 `assertWebPayload` 之后：

```ts
/** Label uniqueness within (environment, objectType): the mobile / desktop reference key is the object label,
 *  so two objects of the same type sharing a label would make the reference ambiguous.
 *  Only enforced for mobile / desktop — db / ssh objects have never been label-checked, and existing
 *  production data may already contain duplicates. */
async function assertObjectLabelAvailable(
  tx: Pick<typeof db, 'select'>,
  environmentId: string,
  objectType: ObjectType,
  label: string,
  selfObjectId?: string,
) {
  const rows = await tx.select({ id: environmentObjects.id }).from(environmentObjects)
    .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, objectType)));
  const dup = rows.some((r) => (selfObjectId ? r.id !== selfObjectId : true));
  if (dup) {
    throw new HttpError(409, 'environment_object_label_conflict', `对象名称 "${label}" 在该环境的同类对象中已存在`);
  }
}
```

> ⚠️ 上面的实现是**保守版**：同 (env, type) 下只要存在**任意**其它对象就报冲突——过严。正确实现应按 label 精确匹配：

```ts
async function assertObjectLabelAvailable(
  tx: Pick<typeof db, 'select'>,
  environmentId: string,
  objectType: ObjectType,
  label: string,
  selfObjectId?: string,
) {
  const rows = await tx.select({ id: environmentObjects.id, label: environmentObjects.label })
    .from(environmentObjects)
    .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, objectType)));
  const dup = rows.some((r) => r.label === label && r.id !== selfObjectId);
  if (dup) {
    throw new HttpError(409, 'environment_object_label_conflict', `对象名称 "${label}" 在该环境的同类对象中已存在`);
  }
}
```

**以第二段（精确匹配版）为准。**

- [ ] **Step 6: 路由层放开枚举**

`apps/api/src/routes/environments.ts` 第 19 行：

```ts
const OBJECT_TYPES = ['db', 'ssh', 'web', 'mobile', 'desktop'] as const;
```

- [ ] **Step 7: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/environments-mobile-desktop.test.ts test/environments.test.ts test/environments.service.test.ts
```

Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add apps/api/src/services/environments.service.ts apps/api/src/routes/environments.ts apps/api/test/environments-mobile-desktop.test.ts
git diff --cached
git commit -m "feat(environments): mobile and desktop object types"
```

---

### Task 3: envContext —— mobile / desktop 条目族与解析器

**Files:**
- Modify: `apps/api/src/execute/envContext.ts`
- Test: `apps/api/src/execute/envContext.test.ts`（已存在，追加用例；**注意这个测试文件在 `src/` 下，不在 `test/` 下**）

**Context:** `resolveEnv()` 已解析出 `webServices` / `dbs` / `sshHosts` 三族条目，各带一个按引用键解析的函数。本任务按 db / ssh 的写法加 mobile / desktop 两族。**引用键 = 对象 `label`**。

- [ ] **Step 1: 写失败测试**

`apps/api/src/execute/envContext.test.ts` 追加（该文件用 `vi.mock('../db/client.js')` mock 掉 DB，按 `getTableName(table)` 路由，先读一遍现有 mock 结构再照抄）：

```ts
describe('resolveEnv: mobile / desktop objects', () => {
  it('resolves a mobile object by label and falls back to the default', async () => {
    const { resolveEnv } = await import('./envContext.js');
    const ctx = await resolveEnv({ caseEnvId: 'env-1' });
    expect(ctx.resolveMobileEntry('iPhone 15')).toMatchObject({
      label: 'iPhone 15', os: 'ios', deviceRef: 'iPhone 15',
    });
    expect(ctx.resolveMobileEntry(null)?.label).toBe('default-phone');
  });

  it('returns null for an unknown label', async () => {
    const { resolveEnv } = await import('./envContext.js');
    const ctx = await resolveEnv({ caseEnvId: 'env-1' });
    expect(ctx.resolveMobileEntry('nope')).toBeNull();
  });

  it('skips a mobile object without a deviceRef', async () => {
    const { resolveEnv } = await import('./envContext.js');
    const ctx = await resolveEnv({ caseEnvId: 'env-1' });
    expect(ctx.resolveMobileEntry('broken')).toBeNull();
  });

  it('resolves a desktop object by label with host / port / token', async () => {
    const { resolveEnv } = await import('./envContext.js');
    const ctx = await resolveEnv({ caseEnvId: 'env-1' });
    expect(ctx.resolveDesktopEntry('dev-box')).toMatchObject({
      label: 'dev-box', host: '10.0.0.5', port: 4311, enabled: true,
    });
  });
});
```

（mock 的对象行按现有 mock 的形状加：`{ id, environmentId, objectType: 'mobile', label: 'iPhone 15', payload: { os: 'ios', deviceRef: 'iPhone 15' }, isDefault: false }` 等。token 需要走 `safeDecrypt` —— 若 mock 里给的是明文而非密文三元组，解密会抛 `DecryptError`；**桌面端条目的 token 断言先只断言 host / port / enabled**，token 解密的单独用例放在 Task 3 的第二个 describe 里，用真实的 `encrypt()` 造三元组。）

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run src/execute/envContext.test.ts
```

Expected: FAIL —— `resolveMobileEntry` 不存在。

- [ ] **Step 3: 加类型与解析器**

`apps/api/src/execute/envContext.ts`：

**(a) 在 `DbEntry` / `SshEntry` 类型定义附近加：**

```ts
/** Mobile device object resolved from an environment. `label` is the reference key
 *  (test_cases.mobile_service_ref stores it). */
export interface MobileEntry {
  label: string;
  os: 'ios' | 'android';
  deviceRef: string;
  remoteEndpoint?: string;
  token?: string;
  isDefault: boolean;
}

/** Desktop device object resolved from an environment. `label` is the reference key
 *  (test_cases.desktop_service_ref stores it). */
export interface DesktopEntry {
  label: string;
  host: string;
  port: number;
  token: string;
  enabled: boolean;
  isDefault: boolean;
}
```

**(b) 在 `EnvCtx` 接口里加四个成员（照 db / ssh 的写法）：**

```ts
  mobiles: MobileEntry[];
  resolveMobileEntry(ref?: string | null): MobileEntry | null;
  desktopNodes: DesktopEntry[];
  resolveDesktopEntry(ref?: string | null): DesktopEntry | null;
```

**(c) 在 `resolveEnv()` 内，ssh 条目族之后加 mobile / desktop 两族：**

```ts
  // Mobile device objects: the reference key is the object label (same convention as db / ssh).
  // A remote device machine (remoteEndpoint) requires a token; a local simulator does not.
  const mobiles: MobileEntry[] = [];
  const defaultMobileLabel: string | null = (() => {
    const obj = pick('mobile');
    if (!obj) return null;
    const p = (obj.payload ?? {}) as MobilePayload;
    if (!p.deviceRef) return null;
    if (p.remoteEndpoint && !hasSecretTriplet(p.secret)) return null;
    return obj.label;
  })();
  for (const o of objects.filter((x) => x.objectType === 'mobile')) {
    const p = (o.payload ?? {}) as MobilePayload;
    if (!p.deviceRef) continue;
    if (p.remoteEndpoint && !hasSecretTriplet(p.secret)) continue;
    const token = hasSecretTriplet(p.secret) ? safeDecrypt(p.secret) : undefined;
    mobiles.push({
      label: o.label,
      os: p.os === 'ios' ? 'ios' : 'android',
      deviceRef: p.deviceRef,
      ...(p.remoteEndpoint ? { remoteEndpoint: p.remoteEndpoint } : {}),
      ...(token ? { token } : {}),
      isDefault: o.isDefault,
    });
  }
  const resolveMobileEntry = (ref?: string | null): MobileEntry | null => {
    if (ref) return mobiles.find((m) => m.label === ref) ?? null;
    if (defaultMobileLabel === null) return null;
    return mobiles.find((m) => m.label === defaultMobileLabel) ?? null;
  };

  // Desktop device objects: host + port + token are all required for the object to be usable.
  const desktopNodes: DesktopEntry[] = [];
  const defaultDesktopLabel: string | null = (() => {
    const obj = pick('desktop');
    if (!obj) return null;
    const p = (obj.payload ?? {}) as DesktopPayload;
    if (!p.host || !Number.isInteger(p.port) || !hasSecretTriplet(p.secret)) return null;
    return obj.label;
  })();
  for (const o of objects.filter((x) => x.objectType === 'desktop')) {
    const p = (obj_payload(o) as DesktopPayload);
    if (!p.host || !Number.isInteger(p.port) || !hasSecretTriplet(p.secret)) continue;
    desktopNodes.push({
      label: o.label,
      host: p.host,
      port: p.port as number,
      token: safeDecrypt(p.secret),
      enabled: p.enabled !== false,
      isDefault: o.isDefault,
    });
  }
  const resolveDesktopEntry = (ref?: string | null): DesktopEntry | null => {
    if (ref) return desktopNodes.find((d) => d.label === ref) ?? null;
    if (defaultDesktopLabel === null) return null;
    return desktopNodes.find((d) => d.label === defaultDesktopLabel) ?? null;
  };
```

> 上面 `obj_payload(o)` 是笔误 —— 正确写法是 `const p = (o.payload ?? {}) as DesktopPayload;`。
>
> `hasSecretTriplet` 是本文件里 db / ssh 已用的判定式（`p.secret?.c && p.secret?.i && p.secret?.t`）——本任务**提取成一个小函数**并把 db / ssh 两处替换掉：

```ts
/** Whether the payload carries a complete AES-GCM secret triplet. */
function hasSecretTriplet(secret: { c?: string | null; i?: string | null; t?: string | null } | undefined): boolean {
  return Boolean(secret?.c && secret?.i && secret?.t);
}
```

**(d) 加两个 payload 类型（照 `DbPayload` / `SshPayload` 的写法）：**

```ts
export interface MobilePayload {
  os: 'ios' | 'android';
  deviceRef: string;
  remoteEndpoint?: string;
  secret?: { c: string; i: string; t: string };
}

export interface DesktopPayload {
  host: string;
  port: number;
  enabled?: boolean;
  secret?: { c: string; i: string; t: string };
}
```

**(e) `resolveEnv` 的返回对象里挂上这四个成员**（在返回 `EnvCtx` 字面量的地方加 `mobiles, resolveMobileEntry, desktopNodes, resolveDesktopEntry`）。

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run src/execute/envContext.test.ts
```

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/execute/envContext.ts apps/api/src/execute/envContext.test.ts
git diff --cached
git commit -m "feat(execute): resolve mobile and desktop objects from the environment"
```

---

### Task 4: 引擎契约 —— 改为「解析后传入」

**Files:**
- Modify: `apps/api/src/execute/engine.ts`
- Modify: `apps/api/src/execute/runCase.ts`
- Modify: `apps/api/src/execute/mobileEngine.ts`
- Modify: `apps/api/src/execute/desktopEngine.ts`
- Test: `apps/api/test/runCase-mobile.test.ts`（已存在，需改）
- Test: `apps/api/test/mobile-engine.test.ts`（已存在，需改）

**Context:** 引擎不再拥有"按 id 找资源"的能力——资源已经是环境对象。`EngineInput` 里删掉 `deviceTargetId` / `desktopNodeId` / `mobileOs`，加上已解析好的 `mobile` / `desktop`。

- [ ] **Step 1: 改 `EngineInput` 契约**

`apps/api/src/execute/engine.ts`：

```ts
  /** Resolved mobile device object (environment_objects label 'x' in the bound environment). */
  mobile?: import('./envContext.js').MobileEntry;
  /** Resolved desktop device object (environment_objects label 'x' in the bound environment). */
  desktop?: import('./envContext.js').DesktopEntry;
```

并删掉这三行：

```ts
  deviceTargetId?: string | null;
  mobileOs?: 'ios' | 'android' | null;
  desktopNodeId?: string | null;
```

（`appRef` 保留——应用包信息仍属用例。）

- [ ] **Step 2: `runCase.ts` 解析引用并构造 `EngineInput`**

`apps/api/src/execute/runCase.ts`：

**(a) 删掉**（原 L253-257 附近）：

```ts
  // browserContext overrides incognito; deviceTargetId overrides mobileDeviceTargetId.
  const incognito = opts?.targetOverride?.browserContext
    ? opts.targetOverride.browserContext === 'incognito'
    : !!caseRow.incognito;
  const deviceTargetId = opts?.targetOverride?.deviceTargetId ?? caseRow.mobileDeviceTargetId ?? null;
```

改为：

```ts
  // browserContext overrides incognito; the plan-level mobileServiceRef overrides the case-level one.
  const incognito = opts?.targetOverride?.browserContext
    ? opts.targetOverride.browserContext === 'incognito'
    : !!caseRow.incognito;
```

**(b) 删掉**（原 L413-415 附近）：

```ts
  const mobileOs = (caseRow.mobileOs === 'ios' || caseRow.mobileOs === 'android') ? caseRow.mobileOs : null;
```

**(c) 在 `envCtx` 解析成功之后**（`resolveEnv` 的 try 块之后、构造 `EngineInput` 之前）加：

```ts
  // Mobile / desktop objects live inside the environment: resolve them from the env context.
  // The plan-level override wins over the case-level binding; an empty ref means "the environment's default object".
  const mobileRef = opts?.targetOverride?.mobileServiceRef ?? caseRow.mobileServiceRef ?? null;
  const mobileEntry = envCtx?.resolveMobileEntry(mobileRef) ?? null;
  const desktopEntry = envCtx?.resolveDesktopEntry(caseRow.desktopServiceRef ?? null) ?? null;
```

**(d) 三处 `EngineInput` 构造**：mobile 那处删 `deviceTargetId` / `mobileOs` 两行，加 `mobile: mobileEntry ?? undefined`；desktop 那处删 `desktopNodeId`，加 `desktop: desktopEntry ?? undefined`；web 那处删 `deviceTargetId` / `mobileOs` 两行。

**(e) 报告快照**：把原来那段 `deviceName` 的动态 import 换成：

```ts
  // Report snapshots: the label of the device object actually used at execution time.
  const deviceName = mobileEntry?.label ?? null;
  const desktopName = desktopEntry?.label ?? null;
  const reportMobileOs = mobileEntry?.os ?? null;
```

并把 `reports` 的 insert 里 `...(caseRow.mobileOs ? { mobileOs: caseRow.mobileOs } : {})` 改成 `...(reportMobileOs ? { mobileOs: reportMobileOs } : {})`，`...(deviceName ? { deviceName } : {})` 后面加 `...(desktopName ? { desktopName } : {})`。

**(f) `caseRow` 的 select**：暂时保留 `mobileOs` / `mobileDeviceTargetId` 的 select（列还在，Task 8 才删）——但 `deviceTargetId` 不再写入 reports。

**(g) 计划级覆盖的类型**：`targetOverride?: { deviceTargetId?: string; browserContext?: ... }` → `targetOverride?: { mobileServiceRef?: string; browserContext?: ... }`（`runCase.ts` 两处 + `runPlan.ts` 一处，Task 6 一并改）。

- [ ] **Step 3: `mobileEngine.ts` 改用 `input.mobile`**

`apps/api/src/execute/mobileEngine.ts` 的 `prepare()`：

```ts
  async prepare(input: EngineInput): Promise<void> {
    const mobile = input.mobile;
    if (!mobile) {
      throw new EngineUnavailable('mobile case missing mobile device configuration');
    }
    const appRef = input.appRef;
    if (!appRef?.bundleId) throw new EngineUnavailable('mobile case missing appRef.bundleId');
    if (mobile.remoteEndpoint && !mobile.token) {
      throw new EngineUnavailable(`remote device machine ${mobile.remoteEndpoint} has no auth token`);
    }
    this.mobileOs = mobile.os;
    this.cachedBundleId = appRef.bundleId;
    try {
      this.session = await acquireDevice({
        mobileOs: mobile.os,
        deviceRef: mobile.deviceRef,
        bundleId: appRef.bundleId,
        ...(appRef.appPath ? { appPath: appRef.appPath } : {}),
        launchArgs: appRef.launchArgs ?? [],
        session: `itest-mobile-${input.reportId}`,
        ...(mobile.remoteEndpoint ? { remoteEndpoint: mobile.remoteEndpoint } : {}),
        ...(mobile.token ? { authToken: mobile.token } : {}),
        runId: input.reportId,
        tenant: 'itest',
      });
      this.reportId = input.reportId;
    } catch (e) {
      throw new EngineUnavailable(`agent-device session failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
```

删掉对 `resolveDeviceTarget` 的 import 与调用。类上补一个 `private mobileOs: 'ios' | 'android' = 'android';` 字段（步骤级的 `step.mobileOs ?? this.mobileOs` 分派用它）。

- [ ] **Step 4: `desktopEngine.ts` 改用 `input.desktop`**

`apps/api/src/execute/desktopEngine.ts`：

`prepare()`：

```ts
  async prepare(input: EngineInput): Promise<void> {
    const desktop = input.desktop;
    if (!desktop) {
      throw new EngineUnavailable('desktop case missing desktop device configuration');
    }
    if (!desktop.enabled) throw new EngineUnavailable(`desktop device ${desktop.label} is disabled`);
    if (!desktop.token) throw new EngineUnavailable(`desktop device ${desktop.label} has no auth token`);
    this.desktop = desktop;
  }
```

`execute()`：把 `const node = await resolveExecutionNode(input.desktopNodeId!)` 换成 `const node = this.desktop;`，`node.host` / `node.port` / `node.authToken` → `node.host` / `node.port` / `node.token`，错误文案里的 `execution node ${node.name}` → `desktop device ${node.label}`。

> 文案改动说明：资源不再叫「执行节点」，叫「桌面端」。其余错误语义保持。

- [ ] **Step 5: 改已有测试**

`apps/api/test/mobile-engine.test.ts` 与 `apps/api/test/runCase-mobile.test.ts`：把构造 `EngineInput` 的地方从 `deviceTargetId: '<uuid>'` / `mobileOs: 'ios'` 改成 `mobile: { label: 'iPhone 15', os: 'ios', deviceRef: 'iPhone 15', isDefault: false }`。`runCase-mobile.test.ts` 里 seed 的 `test_cases` 行如果有 `mobile_device_target_id` / `mobile_os`，改为 `mobile_service_ref` + 在环境里建 mobile 对象。

- [ ] **Step 6: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/runCase-mobile.test.ts test/mobile-engine.test.ts src/execute/envContext.test.ts
```

Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add apps/api/src/execute/engine.ts apps/api/src/execute/runCase.ts apps/api/src/execute/mobileEngine.ts apps/api/src/execute/desktopEngine.ts apps/api/test/runCase-mobile.test.ts apps/api/test/mobile-engine.test.ts
git diff --cached
git commit -m "refactor(execute): engines take resolved mobile and desktop objects"
```

---

### Task 5: 用例侧 —— 引用列与平台校验

**Files:**
- Modify: `apps/api/src/routes/cases.ts`
- Modify: `apps/api/src/services/cases.service.ts`
- Test: `apps/api/test/cases.test.ts`（已存在，需改）
- Test: `apps/api/test/cases.service.test.ts`（已存在，需改）

- [ ] **Step 1: 写失败测试**

`apps/api/test/cases.test.ts` 追加：

```ts
describe('case platform binding via environment objects', () => {
  it('rejects switching to mobile without a mobile object in the bound environment', async () => {
    // env has no mobile object → 400 mobile_config_required
  });

  it('rejects switching to desktop without a desktop object in the bound environment', async () => {
    // env has no desktop object → 400 desktop_config_required
  });

  it('accepts switching to mobile when the bound environment has a mobile object', async () => {
    // env has a mobile object labeled 'iPhone 15' → 200, and mobileServiceRef round-trips
  });

  it('clears mobileServiceRef and desktopServiceRef when switching to web', async () => {
    // → both refs null afterwards
  });
});
```

（按该文件既有的 supertest 风格写：先 `seedProject` + 建环境 + 建对象 + 建用例，再 `request(app).patch(...)`。）

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/cases.test.ts
```

Expected: FAIL —— `mobile_service_ref` 还不被接受。

- [ ] **Step 3: 改 `routes/cases.ts` 的 zod**

`CaseBodyBase` 里删掉：

```ts
  mobileOs: z.string().max(16).nullable().optional(),
  mobileDeviceTargetId: z.string().uuid().nullable().optional(),
```

加上：

```ts
  mobileServiceRef: z.string().max(120).nullable().optional(),
  desktopServiceRef: z.string().max(120).nullable().optional(),
```

`PatchBody` 里同样处理（删 `mobileOs` / `mobileDeviceTargetId` / `desktopNodeId`，加 `mobileServiceRef` / `desktopServiceRef`）。

- [ ] **Step 4: 改平台切换校验**

`apps/api/src/routes/cases.ts` 把原来 L355-390 那一整块替换为：

```ts
  // Platform switch validation (2026-11-17): the mobile / desktop device now lives inside the environment.
  // Switching to mobile / desktop requires an environment that actually carries such an object;
  // switching to web clears the device references.
  if (body.platform !== undefined) {
    const existing = await getCaseDetail(req.params.id!);
    const envId = body.defaultEnvId !== undefined ? body.defaultEnvId : (existing?.defaultEnvId ?? null);
    if (body.platform === 'mobile') {
      if (!envId || !(await environmentHasObject(envId, 'mobile'))) {
        throw new HttpError(400, 'mobile_config_required', 'mobile case requires an environment with a mobile device object');
      }
      body.desktopServiceRef = null;
    } else if (body.platform === 'desktop') {
      if (!envId || !(await environmentHasObject(envId, 'desktop'))) {
        throw new HttpError(400, 'desktop_config_required', 'desktop case requires an environment with a desktop device object');
      }
      body.mobileServiceRef = null;
    } else {
      // platform=web: clear the device references so a web case carries no device config
      body.mobileServiceRef = null;
      body.desktopServiceRef = null;
    }
  }
```

并在同文件加辅助函数：

```ts
/** Whether the environment carries an object of the given type (mobile / desktop device availability check). */
async function environmentHasObject(environmentId: string, objectType: 'mobile' | 'desktop'): Promise<boolean> {
  const { getEnvironment } = await import('../services/environments.service.js');
  const env = await getEnvironment(environmentId);
  return Boolean(env?.objects.some((o) => o.objectType === objectType));
}
```

**并删掉**原来的两段可见性断言：

```ts
  if (body.mobileDeviceTargetId !== undefined && body.mobileDeviceTargetId !== null) {
    const { assertDeviceTargetVisible } = await import('../services/projectAccess.js');
    await assertDeviceTargetVisible(body.mobileDeviceTargetId, req.user!);
  }
  if (body.desktopNodeId !== undefined && body.desktopNodeId !== null) {
    const { assertExecutionNodeVisible } = await import('../services/projectAccess.js');
    await assertExecutionNodeVisible(body.desktopNodeId, req.user!);
  }
```

> `appRef` 的清空逻辑保留（切到 desktop / web 时清空 appRef，切到 mobile 时保留）。

- [ ] **Step 5: 改 `services/cases.service.ts`**

`UpdateCasePatch` 里删掉 `mobileOs?` / `mobileDeviceTargetId?` / `desktopNodeId?`，加上：

```ts
  mobileServiceRef?: string | null;
  desktopServiceRef?: string | null;
```

删掉两处跨项目断言（`device_target_project_mismatch` / `execution_node_project_mismatch`），以及 copy / insert 路径里对 `mobileDeviceTargetId` / `desktopNodeId` 的搬运，改为搬运 `mobileServiceRef` / `desktopServiceRef`（与 `webServiceRef` 同款：`webServiceRef: defaultEnvId ? src.webServiceRef : null`）。

- [ ] **Step 6: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/cases.test.ts test/cases.service.test.ts test/cases-copy.test.ts
```

Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add apps/api/src/routes/cases.ts apps/api/src/services/cases.service.ts apps/api/test/cases.test.ts apps/api/test/cases.service.test.ts apps/api/test/cases-copy.test.ts
git diff --cached
git commit -m "refactor(cases): bind mobile and desktop devices through the environment"
```

---

### Task 6: 计划级覆盖改名

**Files:**
- Modify: `apps/api/src/db/schema.ts`
- Modify: `apps/api/src/routes/plans.ts`
- Modify: `apps/api/src/services/plans.service.ts`
- Modify: `apps/api/src/execute/runPlan.ts`
- Test: `apps/api/test/plans.test.ts`（已存在，需改）
- Test: `apps/api/test/plans.service.test.ts`（已存在，需改）

**Context:** `plan_cases.target_override` / `plan_case_groups.target_config` 的形状从 `{ deviceTargetId?, browserContext? }` 改成 `{ mobileServiceRef?, browserContext? }`。**字段名变了但语义不变**——存的都是"环境内 mobile 对象的 label"。

- [ ] **Step 1: 改 schema 的 jsonb 类型**

`apps/api/src/db/schema.ts` 两处：

```ts
  targetConfig: jsonb('target_config').$type<{ mobileServiceRef?: string; browserContext?: 'incognito' | 'persistent' } | null>(),
```

```ts
  targetOverride: jsonb('target_override').$type<{ mobileServiceRef?: string; browserContext?: 'incognito' | 'persistent' } | null>(),
```

- [ ] **Step 2: 改 routes / service / runPlan**

`apps/api/src/routes/plans.ts` 的 zod 里 `targetConfig` / `targetOverride` 的 `deviceTargetId` 改成 `mobileServiceRef`（`z.string().max(120).optional()`）。

`apps/api/src/services/plans.service.ts` 里三处 `deviceTargetId` 改成 `mobileServiceRef`。

`apps/api/src/execute/runPlan.ts` 里 `targetConfig.deviceTargetId` 改成 `targetConfig.mobileServiceRef`。

- [ ] **Step 3: 改测试**

`apps/api/test/plans.test.ts` / `plans.service.test.ts` 里 `deviceTargetId` 改成 `mobileServiceRef`。

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/plans.test.ts test/plans.service.test.ts test/plan-run-groups.test.ts
```

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/db/schema.ts apps/api/src/routes/plans.ts apps/api/src/services/plans.service.ts apps/api/src/execute/runPlan.ts apps/api/test/plans.test.ts apps/api/test/plans.service.test.ts
git diff --cached
git commit -m "refactor(plans): rename plan device override to mobileServiceRef"
```

---

### Task 7: 桌面端探测迁到环境对象 + 报告字段

**Files:**
- Modify: `apps/api/src/services/environments.service.ts`
- Modify: `apps/api/src/routes/environments.ts`
- Modify: `apps/api/src/routes/reports.ts`
- Test: `apps/api/test/environments-probe.test.ts`（新建）

- [ ] **Step 1: 写失败测试**

新建 `apps/api/test/environments-probe.test.ts`：

```ts
describe('environment object probe (desktop)', () => {
  it('rejects probing a non-desktop object', async () => {
    // create a db object → probe → 400 / 409
  });

  it('rejects probing a disabled desktop object', async () => {
    // desktop object with enabled=false → 409 node_disabled
  });

  it('reports ok=false with an error message when the relay is unreachable', async () => {
    // desktop object pointing at a dead host → { ok: false, windows: [], error: <msg> }
  });
});
```

（探测走真实 CDP 连接会超时 5 秒——用 `127.0.0.1:1` 这种必然拒绝的地址，连接失败要快。）

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/environments-probe.test.ts
```

Expected: FAIL —— 路由不存在。

- [ ] **Step 3: 在 service 里实现探测**

`apps/api/src/services/environments.service.ts`，加 import：

```ts
import { chromium, type Browser } from 'playwright-core';
```

新增函数（照 `executionNodes.service.ts` 里 `probeExecutionNode` 的实现搬过来）：

```ts
/** Probe a desktop device object: connect through the relay and list the Electron app's windows.
 *  Disconnect-only teardown (browser.close() on a connectOverCDP browser closes the transport, never the remote app). */
export async function probeEnvironmentObject(objectId: string): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
  if (row.objectType !== 'desktop') {
    throw new HttpError(400, 'invalid_object_type', 'only desktop device objects can be probed');
  }
  const p = (row.payload ?? {}) as Record<string, unknown>;
  const host = String(p.host ?? '');
  const port = Number(p.port ?? 0);
  const secret = p.secret as { c?: string; i?: string; t?: string } | undefined;
  const token = secret?.c && secret?.i && secret?.t ? safeDecrypt(secret) : '';
  if (p.enabled === false) {
    throw new HttpError(409, 'node_disabled', '桌面端已停用，先启用再探测');
  }
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(`http://${host}:${port}`, {
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      timeout: 5000,
    });
    const ctx = browser.contexts()[0];
    const pages = ctx?.pages() ?? [];
    const windows: Array<{ title: string; url: string }> = [];
    for (const p of pages) {
      windows.push({ title: await p.title().catch(() => ''), url: p.url() });
    }
    return { ok: true, windows };
  } catch (e) {
    return { ok: false, windows: [], error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}
```

> `safeDecrypt` 从 `../lib/secret-crypto.js` 或 `../execute/envContext.js` 导入——`envContext.ts` 已导出 `safeDecrypt`，但 environments.service 不该依赖 execute 层；改从 `../lib/secret-crypto.js` 直接调 `decrypt`（照 `deviceTargets.service.ts` 里 `decryptToken` 的写法）。

- [ ] **Step 4: 加路由**

`apps/api/src/routes/environments.ts`，在对象路由块之后加：

```ts
environmentsRoute.post('/environment-objects/:id/probe', async (req, res) => {
  const { assertEnvironmentVisible } = await import('../services/projectAccess.js');
  const { findObjectEnvironment, probeEnvironmentObject } = await import('../services/environments.service.js');
  const envId = await findObjectEnvironment(req.params.id!);
  if (!envId) {
    res.status(404).json({ error: 'not_found', message: 'environment object not found' });
    return;
  }
  await assertEnvironmentVisible(envId, req.user!);
  res.json(await probeEnvironmentObject(req.params.id!));
});
```

并在 service 里加 `findObjectEnvironment`：

```ts
/** The environment id owning an object (used for the visibility check on the probe route). */
export async function findObjectEnvironment(objectId: string): Promise<string | null> {
  const row = (await db.select({ environmentId: environmentObjects.environmentId })
    .from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  return row?.environmentId ?? null;
}
```

- [ ] **Step 5: 改 `routes/reports.ts`**

删掉 select 里的 `deviceTargetId`，加上 `desktopName`（在 `deviceName` 旁边）。

- [ ] **Step 6: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/environments-probe.test.ts test/reports.test.ts
```

Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add apps/api/src/services/environments.service.ts apps/api/src/routes/environments.ts apps/api/src/routes/reports.ts apps/api/test/environments-probe.test.ts
git diff --cached
git commit -m "feat(environments): probe desktop device objects"
```

---

### Task 8: 删除旧世界（两张表、两个服务、两个路由、可见性断言）

**Files:**
- Modify: `apps/api/src/db/schema.ts`
- Modify: `apps/api/test/helpers/db.ts`
- Modify: `apps/api/src/index.ts`
- Modify: `apps/api/src/services/projectAccess.ts`
- Modify: `apps/api/src/pi/space/tools/stage.ts`
- Modify: `apps/api/src/i18n.ts`
- Modify: `docs/remote-device-machine.md`
- Modify: `README.md`
- Delete: `apps/api/src/services/deviceTargets.service.ts`
- Delete: `apps/api/src/services/executionNodes.service.ts`
- Delete: `apps/api/src/routes/deviceTargets.ts`
- Delete: `apps/api/src/routes/executionNodes.ts`
- Delete: `apps/api/test/device-targets.test.ts`
- Delete: `apps/api/test/execution-nodes.test.ts`

**Context:** 本任务做**删除**。删完后 `test_cases.mobile_device_target_id` / `desktop_node_id` / `mobile_os` 与 `reports.device_target_id` 一起消失，`device_targets` / `execution_nodes` 两张表消失。

> ⚠️ `apps/api/src/index.ts` 是**共享文件**（别的会话可能也在改）。提交前务必 `git diff --cached` 通读；若出现与本任务无关的 hunk，用 `git add -p` 只暂存删 `deviceTargetsRoute` / `executionNodesRoute` 的那两处。

- [ ] **Step 1: 删 schema 里的两张表与四个列**

`apps/api/src/db/schema.ts`：

删掉整个 `deviceTargets` pgTable 定义（注释 + 表体）与整个 `executionNodes` pgTable 定义。

`testCases` 里删掉：

```ts
  mobileOs: varchar('mobile_os', { length: 16 }),
  mobileDeviceTargetId: uuid('mobile_device_target_id').references(() => deviceTargets.id, { onDelete: 'set null' }),
```

```ts
  /** Desktop execution node (execution_nodes.id); only meaningful when platform='desktop'.
   *  Same "nullable FK + set null" convention as mobileDeviceTargetId: deleting a node unbinds without cascading into cases. */
  desktopNodeId: uuid('desktop_node_id').references(() => executionNodes.id, { onDelete: 'set null' }),
```

`reports` 里删掉：

```ts
  deviceTargetId: uuid('device_target_id').references(() => deviceTargets.id, { onDelete: 'set null' }),
```

> `testSteps.mobileOs` 与 `reports.mobileOs` **保留**（步骤级覆盖与报告快照是独立语义）。

同时删掉 `platform` 字段上方那段提到 `device_targets` 的注释（"Reuses the test_cases dataset_id / default_env_id 'nullable FK + set null' convention: deleting device_targets must not cascade into cases."），改成描述环境绑定。

- [ ] **Step 2: 同步 `test/helpers/db.ts` 的 DDL**

删掉 `SCHEMA_SQL` 里的 `device_targets` 与 `execution_nodes` 两段建表，以及 `test_cases` 的 `mobile_os` / `mobile_device_target_id` / `desktop_node_id` 三列与 `reports` 的 `device_target_id` 列。

- [ ] **Step 3: 删服务与路由文件**

```bash
git rm apps/api/src/services/deviceTargets.service.ts apps/api/src/services/executionNodes.service.ts apps/api/src/routes/deviceTargets.ts apps/api/src/routes/executionNodes.ts apps/api/test/device-targets.test.ts apps/api/test/execution-nodes.test.ts
```

- [ ] **Step 4: 注销路由**

`apps/api/src/index.ts`：删掉两行 import：

```ts
import { deviceTargetsRoute } from './routes/deviceTargets.js';
import { executionNodesRoute } from './routes/executionNodes.js';
```

与两行注册：

```ts
  app.use('/api', deviceTargetsRoute);
  app.use('/api', executionNodesRoute);
```

- [ ] **Step 5: 删可见性断言**

`apps/api/src/services/projectAccess.ts`：删掉 `resolveDeviceTargetProjectId` / `assertDeviceTargetVisible` / `resolveExecutionNodeProjectId` / `assertExecutionNodeVisible` 四个函数，以及 import 里对 `deviceTargets` / `executionNodes` 的引用。

- [ ] **Step 6: 删 StageKind 的 'device' 与 API 侧 i18n 键**

`apps/api/src/pi/space/tools/stage.ts`：

```ts
export type StageKind = 'case' | 'case_op' | 'scenario' | 'environment' | 'plan' | 'dataset' | 'group';
```

`apps/api/src/i18n.ts`：删掉 `'device.updated'` 与 `'device.deleted'` 两个键（中英各一）。

- [ ] **Step 7: 改文档（runbook 与 README）**

`docs/remote-device-machine.md` 的 §3「Configure the device target (project → Device Targets)」整段改成新模型：设备机地址与 token 现在配在**环境里的 mobile 对象**上（项目 → 环境 → 添加对象 → 移动端），字段名沿用「远程设备机地址 / 访问令牌」。

同时**删掉「Single-machine shortcut」那一段**（`AGENT_DEVICE_DAEMON_AUTH_TOKEN` 环境变量兜底）。理由：

- 旧兜底挂在 `deviceTargets.service.ts` 的 `resolveDeviceTarget()` 上（该文件本任务被删），新模型里**没有任何地方读这个环境变量**；
- prod228 的 `infra/docker/docker-compose.yml` 里 api 服务**没有配这个变量**（已核实），且 prod 的 `device_targets` 存量 0 行 —— 没有存量配置依赖它；
- 新模型坚持**单一 token 来源**（token 存在对象 payload.secret 里），不引入第二来源。

故障排查表里那一行 `Remote daemon base URL for non-loopback hosts requires daemon authentication` 的 Fix 列，把「(or `AGENT_DEVICE_DAEMON_AUTH_TOKEN`)」删掉。

全文把 "device target" 措辞换成 "mobile object"（英文表述保持英文runbook的调性）。

`README.md` L126：

```
- A device target can point at a **remote device machine** (an agent-device proxy on another host) — see [docs/remote-device-machine.md](docs/remote-device-machine.md).
```

改成：

```
- A mobile device object can point at a **remote device machine** (an agent-device proxy on another host) — see [docs/remote-device-machine.md](docs/remote-device-machine.md).
```

> `docs/superpowers/plans/` 与 `docs/superpowers/specs/` 下的历史归档文档**不动**（历史说明允许保留旧术语）。

- [ ] **Step 8: 清理残留引用**

```bash
cd apps/api && grep -rn "deviceTarget\|executionNode\|device_targets\|execution_nodes\|mobileDeviceTargetId\|desktopNodeId" src/ test/ | grep -v "mobileOs\|mobile_os"
```

Expected: 无输出（`mobileOs` / `mobile_os` 的步骤级与报告级用法保留，是正常的）。

若还有残留，逐个处理后重跑本步。

- [ ] **Step 9: 跑 API 全量测试**

```bash
cd apps/api && pnpm test 2>&1 | tail -60
```

Expected: 无**新增**失败。判定口径 = 与改动前的同文件集对照（基线红的 console capture 类噪声忽略）。

- [ ] **Step 10: 提交**

```bash
git add apps/api/src/db/schema.ts apps/api/test/helpers/db.ts apps/api/src/index.ts apps/api/src/services/projectAccess.ts apps/api/src/pi/space/tools/stage.ts apps/api/src/i18n.ts docs/remote-device-machine.md README.md
git add -u apps/api/src/services apps/api/src/routes apps/api/test
git diff --cached
git commit -m "refactor(api): drop device target and execution node resources"
```

---

### Task 9: AI 工具 —— manage_environments 扩展 + manage_devices 删除

**Files:**
- Modify: `apps/api/src/pi/space/tools/environments.ts`
- Modify: `apps/api/src/pi/space/tools/index.ts`
- Modify: `apps/api/src/pi/space/summary.ts`
- Delete: `apps/api/src/pi/space/tools/devices.ts`
- Test: `apps/api/test/space-tools-environments.test.ts`（已存在，需改）
- Test: `apps/api/test/space-summary.test.ts`（已存在，需改）

- [ ] **Step 1: 写失败测试**

`apps/api/test/space-tools-environments.test.ts` 追加：

```ts
it('upserts a mobile object with a token', async () => {
  // manage_environments upsert with objectType 'mobile' → the env gains a mobile object whose token is encrypted
});

it('probes a desktop object', async () => {
  // manage_environments action 'probe' → returns { ok, windows }
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/api && pnpm vitest run test/space-tools-environments.test.ts
```

Expected: FAIL —— `objectType: 'mobile'` 不被 zod 接受。

- [ ] **Step 3: 扩 `manage_environments` 的枚举**

`apps/api/src/pi/space/tools/environments.ts` —— **四处**枚举全部加上两个类型：

```ts
objectType: z.enum(['db', 'ssh', 'web', 'mobile', 'desktop']),
```

```ts
objectType: z.enum(['db', 'ssh', 'web', 'mobile', 'desktop']).optional(),
```

```ts
objectType: Type.Union([Type.Literal('db'), Type.Literal('ssh'), Type.Literal('web'), Type.Literal('mobile'), Type.Literal('desktop')]),
```

```ts
objectType: Type.Optional(Type.Union([Type.Literal('db'), Type.Literal('ssh'), Type.Literal('web'), Type.Literal('mobile'), Type.Literal('desktop')])),
```

- [ ] **Step 4: 工具描述与 payload 说明**

在 `manage_environments` 的 description 里补一段（英文）：

```
Objects of type 'mobile' describe a mobile device (payload: os 'ios'|'android', deviceRef, optional remoteEndpoint for a remote device machine, optional token).
Objects of type 'desktop' describe a desktop machine reached through a token-authed CDP relay (payload: host, port, optional enabled, optional token).
The object label is the reference key: cases bind a device by storing the label in mobile_service_ref / desktop_service_ref.
```

`promptGuidelines` 里同步加一行：mobile / desktop 的 `token` 是明文入参，服务端加密存 `payload.secret`。

- [ ] **Step 5: `set_secret` 支持 token**

`set_secret` 分支本来只替换 `payload.secret`（对所有类型通用）——**无需改动逻辑**，但描述要改：tool description 里说明 "sets the access credential (db/ssh/web password or private key; mobile/desktop token)"。

- [ ] **Step 6: 新增 `probe` action**

zod 的 `Actions` 枚举加 `'probe'`，TypeBox 镜像同步。实现：

```ts
if (v.action === 'probe') {
  const objectId = v.objectId;  // 新增字段：objectId（uuid）
  ...
  const envId = await svc.findObjectEnvironment(objectId);
  if (!envId) throw new Error('environment object not found');
  // 环境可见性由 stage 上下文保证；此处直接探测
  const result = await svc.probeEnvironmentObject(objectId);
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}
```

> `probe` 是**只读**动作，不进 staging 队列，直接返回结果。

- [ ] **Step 7: 删 `manage_devices`**

```bash
git rm apps/api/src/pi/space/tools/devices.ts
```

`apps/api/src/pi/space/tools/index.ts`：删掉 `import { buildDevicesTools } from './devices.js';` 与 `tools.push(...buildDevicesTools(ctx));`。

- [ ] **Step 8: 改 summary**

`apps/api/src/pi/space/summary.ts`：把查 `deviceTargets` 的那段换成查环境对象：

```ts
  const deviceObjects = await db
    .select({ label: environmentObjects.label, objectType: environmentObjects.objectType, envName: testEnvironments.name })
    .from(environmentObjects)
    .innerJoin(testEnvironments, eq(environmentObjects.environmentId, testEnvironments.id))
    .where(and(eq(testEnvironments.projectId, v.projectId), inArray(environmentObjects.objectType, ['mobile', 'desktop'])))
    .limit(MAX_DEVICES + 1);
  if (deviceObjects.length > 0) {
    lines.push(`移动端/桌面端对象:${deviceObjects.slice(0, MAX_DEVICES).map((d) => `${d.label}(${d.objectType === 'mobile' ? '移动端' : '桌面端'}@${d.envName})`).join('、')}${deviceObjects.length > MAX_DEVICES ? ' …' : ''}`);
  }
```

- [ ] **Step 9: 跑测试确认通过**

```bash
cd apps/api && pnpm vitest run test/space-tools-environments.test.ts test/space-summary.test.ts test/space-tools-basic.test.ts
```

Expected: PASS。

- [ ] **Step 10: 提交**

```bash
git add apps/api/src/pi/space/tools/environments.ts apps/api/src/pi/space/tools/index.ts apps/api/src/pi/space/summary.ts apps/api/test/space-tools-environments.test.ts apps/api/test/space-summary.test.ts
git add -u apps/api/src/pi/space/tools
git diff --cached
git commit -m "feat(ai): manage mobile and desktop devices as environment objects"
```

---

### Task 10: Web —— api client + EnvironmentsPage

**Files:**
- Modify: `apps/web/src/api/client.ts`
- Modify: `apps/web/src/pages/EnvironmentsPage.tsx`
- Modify: `apps/web/src/i18n/locales/zh-CN/environments.json`
- Modify: `apps/web/src/i18n/locales/en-US/environments.json`
- Test: `apps/web/src/pages/EnvironmentsPage.test.tsx`（新建；若该目录下已有同类测试则照其风格）

> ⚠️ `apps/web/src/api/client.ts` 是共享文件——提交前 `git diff --cached` 通读，有外来 hunk 就 `git add -p`。

- [ ] **Step 1: 改 api client 的类型**

`apps/web/src/api/client.ts`：

`EnvironmentObject.objectType` 联合扩成：

```ts
  objectType: 'db' | 'ssh' | 'web' | 'mobile' | 'desktop';
```

`createEnvironment` / `createObject` 的 body 里的 `objectType: 'db' | 'ssh' | 'web'` 同步扩展。

`EnvironmentObject.payload` 的注释补上两种新类型的形状：

```ts
   *  mobile: { os, deviceRef, remoteEndpoint?, token? }; desktop: { host, port, enabled?, token? }
   *  (requests pass plaintext password/privateKey/token; leaving them empty does not overwrite the stored ciphertext).
```

- [ ] **Step 2: 删旧 client、加探测**

删掉：

```ts
  deviceTargets: { ... },
  executionNodes: { ... },
```

以及相关的 `DeviceTarget` / `DeviceTargetSaveBody` / `ExecutionNode` / `ExecutionNodeSaveBody` / `ExecutionNodeProbeResult` 类型。

在 `environments` client 里加：

```ts
    probeObject: (id: string) =>
      request<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }>(
        `/environment-objects/${id}/probe`, { method: 'POST' }),
```

- [ ] **Step 3: 改 case 与 plan 的类型**

`apps/web/src/api/client.ts`：

- case 类型里 `mobileDeviceTargetId?: string | null;` → `mobileServiceRef?: string | null;`
- `desktopNodeId?: string | null;` → `desktopServiceRef?: string | null;`
- `mobileOs?: 'ios' | 'android' | null;` 保留在 **case 类型**？——不。`test_cases.mobile_os` 已删，但**报告**仍有 `mobileOs`。case 类型里的 `mobileOs` 删掉。
- plan 的 `targetConfig` / `targetOverride` 里 `deviceTargetId?: string` → `mobileServiceRef?: string`。

- [ ] **Step 4: 改 EnvironmentsPage 的对象表单**

`apps/web/src/pages/EnvironmentsPage.tsx`：

**(a) `ObjType` 联合扩成 `'db' | 'ssh' | 'web' | 'mobile' | 'desktop'`。**

**(b) `ObjFormState` 加 mobile / desktop 字段：**

```ts
  /** mobile / desktop: the object label is the reference key used by cases. */
  label: string;
  mobileOs: 'ios' | 'android';
  deviceRef: string;
  remoteEndpoint: string;
  desktopHost: string;
  desktopPort: string;
  desktopEnabled: boolean;
  /** plaintext token for mobile / desktop; empty on edit keeps the stored ciphertext. */
  token: string;
```

`EMPTY_OBJ_FORM` 相应补默认值（`label: ''`、`mobileOs: 'ios'`、`deviceRef: ''`、`remoteEndpoint: ''`、`desktopHost: ''`、`desktopPort: ''`、`desktopEnabled: true`、`token: ''`）。

**(c) `buildObjectPayload` 加两个分支：**

```ts
  if (f.objectType === 'mobile') {
    return {
      os: f.mobileOs,
      deviceRef: f.deviceRef.trim(),
      ...(f.remoteEndpoint.trim() ? { remoteEndpoint: f.remoteEndpoint.trim() } : {}),
      ...(f.token ? { token: f.token } : {}),
    };
  }
  if (f.objectType === 'desktop') {
    return {
      host: f.desktopHost.trim(),
      port: Number(f.desktopPort),
      enabled: f.desktopEnabled,
      ...(f.token ? { token: f.token } : {}),
    };
  }
```

**(d) `objectSummary` 加两个分支：**

```ts
  if (o.objectType === 'mobile') {
    return [p.deviceRef, p.remoteEndpoint].filter(Boolean).join(' · ');
  }
  if (o.objectType === 'desktop') {
    return [p.host, p.port].filter(Boolean).join(':');
  }
```

**(e) 对象列表行的图标与类型名：** 现在是三元链（db → web → ssh），改成查表：

```ts
const OBJ_TYPE_ICON: Record<ObjType, string> = { db: 'database', ssh: 'terminal', web: 'globe', mobile: 'tablet', desktop: 'monitor' };
```

（`Icon` 组件的 `name` 是否支持 `monitor` —— 先读 `apps/web/src/components/Icon.tsx` 的图标名清单；若没有 `monitor`，用已存在的 `laptop` / `tv` / `desktop` 之类。）

**(f) 表单区加两个分支**（在现有的 db / web / ssh 三元链里追加）：

mobile：

```tsx
<Input label={t('environments:form.objNameLabel')} value={objForm.label} onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))} placeholder={t('environments:form.objNamePlaceholder')} />
<Segmented value={objForm.mobileOs} onChange={(v) => setObjForm((f) => ({ ...f, mobileOs: v as 'ios' | 'android' }))} options={[{ value: 'ios', label: 'iOS' }, { value: 'android', label: 'Android' }]} />
<Input label={t('environments:form.deviceRef')} value={objForm.deviceRef} onChange={(e) => setObjForm((f) => ({ ...f, deviceRef: e.target.value }))} placeholder={t('environments:form.deviceRefPlaceholder')} />
<Input label={t('environments:form.remoteEndpoint')} value={objForm.remoteEndpoint} onChange={(e) => setObjForm((f) => ({ ...f, remoteEndpoint: e.target.value }))} placeholder={t('environments:form.remoteEndpointPlaceholder')} />
<Input label={t('environments:form.token')} type="password" value={objForm.token} onChange={(e) => setObjForm((f) => ({ ...f, token: e.target.value }))} placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.leaveBlankUnset')} />
<p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>{t('environments:form.mobileHelp')}</p>
```

desktop：

```tsx
<Input label={t('environments:form.objNameLabel')} value={objForm.label} onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))} placeholder={t('environments:form.objNamePlaceholder')} />
<Input label={t('environments:form.host')} value={objForm.desktopHost} onChange={(e) => setObjForm((f) => ({ ...f, desktopHost: e.target.value }))} placeholder="192.168.30.50" />
<Input label={t('environments:form.port')} value={objForm.desktopPort} onChange={(e) => setObjForm((f) => ({ ...f, desktopPort: e.target.value }))} placeholder="4311" />
<Input label={t('environments:form.token')} type="password" value={objForm.token} onChange={(e) => setObjForm((f) => ({ ...f, token: e.target.value }))} placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.leaveBlankUnset')} />
<p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>{t('environments:form.desktopHelp')}</p>
```

**(g) 保存时把 label 一起传给后端**（label 是引用键，必须落库）：

`saveObj` 里 `api.environments.createObject(...)` 的 body 加 `label: objForm.label.trim() || undefined`；`api.environments.patchObject(...)` 的 body 加 `label: objForm.label.trim()`。

**(h) `openObjForm` 读回字段：**

```ts
      label: object?.label ?? '',
      mobileOs: p.os === 'android' ? 'android' : 'ios',
      deviceRef: String(p.deviceRef ?? ''),
      remoteEndpoint: String(p.remoteEndpoint ?? ''),
      desktopHost: String(p.host ?? ''),
      desktopPort: p.port != null ? String(p.port) : '',
      desktopEnabled: p.enabled !== false,
```

**(i) 新增两个「添加对象」按钮**（mobile / desktop），与现有的 db / ssh / web 三个按钮并列。

**(j) 桌面端对象加「探测」按钮** —— 调 `api.environments.probeObject(o.id)`，结果显示在 toast 里。**可选**：若时间紧，本任务只做表单，探测按钮放到 Task 11。

- [ ] **Step 5: 加 i18n 文案**

`apps/web/src/i18n/locales/zh-CN/environments.json`：

```json
  "objTypes": {
    "db": "数据库",
    "ssh": "SSH 主机",
    "web": "Web 服务",
    "mobile": "移动端",
    "desktop": "桌面端"
  },
```

`form` 里加：

```json
    "objNameLabel": "名称",
    "objNamePlaceholder": "如：iPhone 15、测试机 A",
    "deviceRef": "设备标识",
    "deviceRefPlaceholder": "如：iPhone 15、Pixel_7",
    "remoteEndpoint": "远程设备机地址（可选）",
    "remoteEndpointPlaceholder": "如：http://10.0.0.5:4310，留空则用本机模拟器",
    "token": "访问令牌",
    "mobileHelp": "移动端对象供「移动端」用例绑定；名称即用例里引用的键。",
    "desktopHelp": "桌面端对象供「桌面端」用例绑定；令牌是访问中继的 Bearer 凭据。"
```

`en-US/environments.json` 同步（`objTypes.mobile` = "Mobile"，`objTypes.desktop` = "Desktop"，其余键用英文）。

> ⚠️ zh-CN 与 en-US 的 key 集合必须完全一致 —— `pnpm i18n:check` 会验。

- [ ] **Step 6: 跑测试与类型检查**

```bash
cd apps/web && pnpm typecheck && pnpm i18n:check && pnpm test
```

Expected: 全部通过。

- [ ] **Step 7: 提交**

```bash
git add apps/web/src/api/client.ts apps/web/src/pages/EnvironmentsPage.tsx apps/web/src/i18n/locales/zh-CN/environments.json apps/web/src/i18n/locales/en-US/environments.json apps/web/src/pages/EnvironmentsPage.test.tsx
git diff --cached
git commit -m "feat(web): manage mobile and desktop devices as environment objects"
```

---

### Task 11: Web —— 用例绑定 + 删旧页面 + 文案改名

**Files:**
- Modify: `apps/web/src/pages/CaseDetail.tsx`
- Modify: `apps/web/src/features/mobile-recorder/MobileRecorder.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/pages/ProjectsHome.tsx`
- Delete: `apps/web/src/pages/DeviceTargetsPage.tsx`
- Delete: `apps/web/src/pages/ExecutionNodesPage.tsx`
- Delete: `apps/web/src/i18n/locales/zh-CN/device.json`
- Delete: `apps/web/src/i18n/locales/zh-CN/node.json`
- Delete: `apps/web/src/i18n/locales/en-US/device.json`
- Delete: `apps/web/src/i18n/locales/en-US/node.json`
- Modify: `apps/web/src/i18n/locales/zh-CN/cases.json`
- Modify: `apps/web/src/i18n/locales/en-US/cases.json`
- Modify: `apps/web/src/i18n/locales/zh-CN/projects.json`
- Modify: `apps/web/src/i18n/locales/en-US/projects.json`
- Modify: `apps/web/src/i18n/locales/zh-CN/mobile.json`
- Modify: `apps/web/src/i18n/locales/en-US/mobile.json`
- Modify: `apps/web/src/i18n/locales/zh-CN/errors.json`
- Modify: `apps/web/src/i18n/locales/en-US/errors.json`

- [ ] **Step 1: CaseDetail 的设备下拉改为环境对象**

`apps/web/src/pages/CaseDetail.tsx`：

**(a) 删掉 `execNodes` 查询**（L555-559 附近）：

```ts
  const { data: execNodes } = useQuery({
    queryKey: ['executionNodes', projectId],
    queryFn: () => api.executionNodes.list(projectId!),
    enabled: !!projectId,
  });
```

**(b) 在已有的 `caseEnvId` / `webOptions` 之后，加两个候选列表**（复用同一个 `caseEnvId`）：

```tsx
  // Mobile / desktop device candidates = objects of the selected environment (the case's env → project default env).
  // The reference key is the object label.
  const mobileOptions = useMemo(() => {
    const env = environments?.find((e) => e.id === caseEnvId);
    if (!env) return [];
    return env.objects.filter((o) => o.objectType === 'mobile').map((o) => o.label);
  }, [environments, caseEnvId]);
  const desktopOptions = useMemo(() => {
    const env = environments?.find((e) => e.id === caseEnvId);
    if (!env) return [];
    return env.objects.filter((o) => o.objectType === 'desktop').map((o) => o.label);
  }, [environments, caseEnvId]);
```

**(c) 改 `switchPlatform` mutation 与 `onSwitchPlatform`：**

```tsx
  const switchPlatform = useMutation({
    mutationFn: (v: { platform: 'web' | 'mobile' | 'desktop'; mobileServiceRef?: string | null; desktopServiceRef?: string | null }) =>
      api.cases.patch(id!, { platform: v.platform, mobileServiceRef: v.mobileServiceRef, desktopServiceRef: v.desktopServiceRef }),
    onSuccess: () => {
      toast(t('cases:saved'), 'success');
      qc.invalidateQueries({ queryKey: ['case', id] });
      qc.invalidateQueries({ queryKey: ['cases', projectId] });
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const onSwitchPlatform = (v: 'web' | 'mobile' | 'desktop') => {
    if (v === 'desktop') {
      const ref = caseDetail?.desktopServiceRef ?? desktopOptions[0] ?? null;
      if (!ref) {
        toast(t('cases:desktopNoNodesHint'), 'info');
        return;
      }
      switchPlatform.mutate({ platform: 'desktop', desktopServiceRef: ref });
      return;
    }
    switchPlatform.mutate({ platform: v });
  };
```

**(d) 改平台区的下拉 UI**（L1443-1465 附近）：桌面端下拉的 value 从 `caseDetail.desktopNodeId` 改成 `caseDetail.desktopServiceRef`，选项从 `desktopOptions`（label 字符串）渲染；空选项文案改成「未绑定桌面端」；「没有可用桌面端」时跳转到环境页 `/p/:projectId/environments`。

**移动端**同理：platform === 'mobile' 时显示一个「移动端」下拉（`caseDetail.mobileServiceRef` + `mobileOptions`）。因为移动端下拉项来自当前环境，切换环境时下拉要重置——在环境下拉的 onChange 里把 `mobileServiceRef` / `desktopServiceRef` 一并清空。

**(e) `MobileRecorder` 的 `defaultTargetId` → `defaultTargetRef`（label）**：

```tsx
                defaultTargetRef={caseDetail.mobileServiceRef ?? undefined}
```

- [ ] **Step 2: MobileRecorder 改为列环境对象**

`apps/web/src/features/mobile-recorder/MobileRecorder.tsx`：

- props：`defaultTargetId?: string` → `defaultTargetRef?: string`；`projectId: string` 保留（用于取环境列表）。
- 查询改为：

```tsx
  const { data: environments } = useQuery({
    queryKey: ['environments', projectId],
    queryFn: () => api.environments.list(projectId),
    enabled: !!projectId,
  });
  const mobileTargets = useMemo(() => {
    const env = environments?.find((e) => e.id === environmentId);
    if (!env) return [];
    return env.objects.filter((o) => o.objectType === 'mobile').map((o) => o.label);
  }, [environments, environmentId]);
```

- props 加 `environmentId?: string`（优先用例绑定环境，其次项目默认环境）。
- 下拉的 value 是 **label**（不是 id）；`start()` 的 POST body 改成 `{ caseId, mobileServiceRef: targetRef }`。
- 选项文案：`{label} ({os})`。

> 后端 `/api/recorder/mobile-sessions` 目前**尚未实现**（前端是占位实现），所以 POST body 的字段名按新约定命名为 `mobileServiceRef` 即可，不改后端。

- [ ] **Step 3: 删旧页面与路由**

```bash
git rm apps/web/src/pages/DeviceTargetsPage.tsx apps/web/src/pages/ExecutionNodesPage.tsx
```

`apps/web/src/App.tsx`：删掉两个 import 与两条 `<Route>`。

`apps/web/src/pages/ProjectsHome.tsx`：删掉 L955-956 两个 `IconButton`（`tablet` / `terminal`），以及 `onOpenDeviceTargets` / `onOpenExecutionNodes` 两个回调与其在父组件的传参。

- [ ] **Step 4: 文案改名（移动端 / 桌面端）**

**删除**：`apps/web/src/i18n/locales/{zh-CN,en-US}/device.json` 与 `node.json`（含它们的注册处——先在 `apps/web/src/i18n/` 里 grep 这四个文件名的注册位置，一并删）。

`apps/web/src/i18n/locales/zh-CN/cases.json`：

- `desktopNodeLabel`: "执行节点" → "桌面端"
- `desktopNodeUnbound`: "未绑定节点" → "未绑定桌面端"
- `desktopNodeHint`: 改成说明"桌面端对象在环境里配置"
- `desktopNoNodesHint` / `desktopNoNodesAction`: 改成指向环境页的文案

`en-US/cases.json` 同步（"Execution node" → "Desktop" 等）。

`apps/web/src/i18n/locales/zh-CN/projects.json`：删掉 `"deviceTargets"` 与 `"executionNodes"` 两个键；`en-US/projects.json` 同步。

`apps/web/src/i18n/locales/zh-CN/mobile.json`：`selectTarget` = "选择移动端"，`pleaseSelectTarget` = "请先选择移动端"；`en-US/mobile.json` 同步。

`apps/web/src/i18n/locales/{zh-CN,en-US}/errors.json`：删掉 `device_target_project_mismatch` 与 `execution_node_project_mismatch` 两个键（绑定方式已变，这两条错误码不再产生）。

> ⚠️ 改完必须 `pnpm i18n:check` —— zh-CN 与 en-US 的 key 集合要一致，且不能有孤儿键。

- [ ] **Step 5: 跑测试与类型检查**

```bash
cd apps/web && pnpm typecheck && pnpm i18n:check && pnpm test
```

Expected: 全部通过。

- [ ] **Step 6: 提交**

```bash
git add apps/web/src/pages/CaseDetail.tsx apps/web/src/features/mobile-recorder/MobileRecorder.tsx apps/web/src/App.tsx apps/web/src/pages/ProjectsHome.tsx apps/web/src/i18n/locales
git add -u apps/web/src/pages apps/web/src/i18n/locales
git diff --cached
git commit -m "refactor(web): bind cases to environment devices and rename modules"
```

---

### Task 12: 回归、迁移演练与 prod228 发版

**Files:** 无新代码（本任务是验证与发布）。若验证中发现问题，就地修复并**单独提交**。

- [ ] **Step 1: 记录改动前的基线**

在**改动前**跑一次并把输出存到 `/tmp/itest-api-baseline.txt`：

```bash
cd apps/api && pnpm test 2>&1 | tee /tmp/itest-api-baseline.txt | tail -30
```

> 如果基线已经跑不动（依赖 testcontainers 的 Docker 不在），改用**单文件集对照**：把本计划涉及的文件列表固定下来，逐个 `pnpm vitest run <file>` 记录红绿，存到 `/tmp/itest-api-baseline.txt`。

- [ ] **Step 2: 跑改动后的全量并对照**

```bash
cd apps/api && pnpm test 2>&1 | tee /tmp/itest-api-after.txt | tail -30
diff <(grep -E "✓|×|✗|FAIL" /tmp/itest-api-baseline.txt | sort) <(grep -E "✓|×|✗|FAIL" /tmp/itest-api-after.txt | sort)
```

Expected: 没有**新增**失败行。

- [ ] **Step 3: Web 全量验证**

```bash
cd apps/web && pnpm verify
```

（= typecheck + i18n:check + test）

- [ ] **Step 4: 残留引用扫描**

```bash
cd /Users/lyq/workdir/codedev/iTest && grep -rn "deviceTarget\|executionNode\|device_targets\|execution_nodes" apps/api/src apps/web/src packages/shared/src 2>/dev/null
```

Expected: 无输出（`docs/` 与 `apps/api/drizzle/` 下的历史文件不算）。

- [ ] **Step 5: 迁移演练（dev 库）**

schema 变更走 **drizzle-kit push**（prod 的迁移机制就是它；容器启动时自动执行）。本地 dev：

```bash
cd apps/api && pnpm drizzle-kit push --force
```

然后闭环核对：

```sql
-- 新列在
SELECT column_name FROM information_schema.columns
 WHERE table_name = 'test_cases' AND column_name IN ('mobile_service_ref','desktop_service_ref');
-- 旧列不在
SELECT column_name FROM information_schema.columns
 WHERE table_name = 'test_cases' AND column_name IN ('mobile_os','mobile_device_target_id','desktop_node_id');
-- 旧表不在
SELECT table_name FROM information_schema.tables
 WHERE table_name IN ('device_targets','execution_nodes');
```

Expected: 第一条 2 行；第二条 0 行；第三条 0 行。

- [ ] **Step 6: prod228 发版**

按仓库既有的发版流程（**从干净的 detached worktree 打包**，避免并行会话的 WIP 被打上去）：

```bash
git worktree add .worktrees/release-20261117 5d5339ef~0  # 或当前 HEAD
cp infra/docker/deploy.d/prod228.env .worktrees/release-20261117/infra/docker/deploy.d/
cd .worktrees/release-20261117 && bash infra/docker/deploy.sh
```

> `infra/docker/deploy.d/prod228.env` 是 gitignored 的，只在主树里——**必须手动 cp** 进 worktree。

发版后验证：

```bash
# api 健康（端口是 54321 不是 8080；容器内没有 curl，用 node fetch）
ssh wangb@192.168.30.228 "docker exec itest-api-1 node -e \"fetch('http://127.0.0.1:54321/api/health').then(r=>r.text()).then(t=>console.log(t))\""

# 新表已消失 / 新列已落
ssh wangb@192.168.30.228 "docker exec itest-pg psql -U itest -d itest -c \"\\d test_cases\""
```

Expected: `{"ok":true}`；`test_cases` 有 `mobile_service_ref` / `desktop_service_ref`，无 `mobile_os` / `mobile_device_target_id` / `desktop_node_id`。

- [ ] **Step 7: 清理 worktree**

```bash
git worktree remove .worktrees/release-20261117
```

> ⚠️ 站在被删除的 worktree 里执行 `git worktree remove` 会让后续每条 Bash 命令报 `Path does not exist` —— 先 `cd` 回主树再删。

- [ ] **Step 8: 收尾检查**

```bash
git status --short
git log --oneline -14
```

Expected: 工作区干净（只可能有别的会话的未跟踪文件）；本批 12 个任务各一个提交。

**注意**：`origin/main` 仍未 push（历史遗留，见记忆 `project_prod228_release_20261116_parity_batch`）。**是否 push 由用户决定**——本计划不自动 push。

---

## 附录 A：字段对照表（实施时的速查）

| 旧 | 新 | 说明 |
|---|---|---|
| `device_targets.name` | `environment_objects.label` (objectType='mobile') | 引用键 |
| `device_targets.mobile_os` | mobile 对象 `payload.os` | 设备自己说自己是 ios 还是 android |
| `device_targets.device_ref` | mobile 对象 `payload.deviceRef` | |
| `device_targets.remote_endpoint` | mobile 对象 `payload.remoteEndpoint` | |
| `device_targets.remote_auth_token` | mobile 对象 `payload.secret`（明文字段 `token`） | |
| `execution_nodes.name` | `environment_objects.label` (objectType='desktop') | 引用键 |
| `execution_nodes.host` / `port` | desktop 对象 `payload.host` / `payload.port` | |
| `execution_nodes.auth_token` | desktop 对象 `payload.secret`（明文字段 `token`） | |
| `execution_nodes.enabled` | desktop 对象 `payload.enabled` | |
| `test_cases.mobile_device_target_id` | `test_cases.mobile_service_ref` | varchar(64) → varchar(120) |
| `test_cases.desktop_node_id` | `test_cases.desktop_service_ref` | varchar(64) → varchar(120) |
| `test_cases.mobile_os` | （删除） | 来自 mobile 对象 `payload.os` |
| `reports.device_target_id` | （删除） | |
| `reports.device_name` | 保留 | 现在写 mobile 对象的 label |
| — | `reports.desktop_name` | 新增 |
| `plan_cases.target_override.deviceTargetId` | `plan_cases.target_override.mobileServiceRef` | |
| `plan_case_groups.target_config.deviceTargetId` | `plan_case_groups.target_config.mobileServiceRef` | |

## 附录 B：命名对照（用户可见）

| 旧 | 新（zh-CN） | 新（en-US） |
|---|---|---|
| 设备目标 | 移动端 | Mobile |
| 执行节点 | 桌面端 | Desktop |
| 设备目标（移动用例） | 移动端（移动用例） | Mobile (mobile cases) |
