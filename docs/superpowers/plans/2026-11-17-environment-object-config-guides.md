# 环境对象配置引导优化（桌面端 + 移动端）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `infra/desktop-node` 与 `docs/remote-device-machine.md` 两个 runbook 的接入步骤内嵌进桌面端/移动端对象弹窗（3 步指引块 + 平台侧令牌生成 → 命令即就绪可整条复制），新增 `probe-desktop` / `test-mobile` 两个表单值探测路由，失败时把原始错误映射成「下一步做什么」。

**Architecture:** 纯 UI + 两个新探测端点，不动数据模型/绑定/执行链路。api 侧从 `probeEnvironmentObject` 抽出 `probeDesktopRelay(host, port, token?)` 共用核心；两个新路由镜像 test-db/test-ssh 的 `storedSecret()` objectId 回退模式。web 侧纯函数（relayCommand/proxyCommand/probeFailureHint）放 `src/lib/envGuides.ts`，指引块是独立组件文件 `EnvironmentGuides.tsx`，`EnvironmentsPage.tsx` 做弹窗集成与 footer 类型化改造。

**Tech Stack:** Express + zod + drizzle（api）、React 19 + react-i18next + vitest/jsdom（web）、supertest + testcontainers（api 测试）。

**Spec:** `docs/superpowers/specs/2026-11-17-environment-object-config-guides-design.md`（已批准，mockup 两轮评审通过）

**并行会话禁区（绝不碰、绝不 add）：** `apps/web/src/pages/Explorations.tsx`、`Explorations.test.tsx`、`apps/web/src/i18n/locales/{zh-CN,en-US}/explorations.json`、`apps/api/src/scheduler/repairQueue.ts`、`repairWorker.ts`；两个 untracked 文件 `docs/superpowers/plans/2026-11-15-entrance-path-deep-link-discipline.md`、`iTest产品介绍PPT大纲.docx` 也不 add。每次 commit 只按文件清单 add。

---

## File Structure

| 文件 | 动作 | 职责 |
| --- | --- | --- |
| `apps/api/src/services/environments.service.ts` | 修改 | 抽 `probeDesktopRelay(host, port, token?)`；`probeEnvironmentObject` 委托之，语义不变 |
| `apps/api/src/routes/environments.ts` | 修改 | +`POST /environments/probe-desktop`、+`POST /environments/test-mobile`（zod + storedSecret 回退，同 test-db/test-ssh 模式） |
| `apps/api/test/environments-probe.test.ts` | 修改 | +2 个 describe（probe-desktop 用既有 playwright mock；test-mobile 用真实 node:http stub proxy） |
| `apps/web/src/api/client.ts` | 修改 | +`environments.probeDesktop()` / `environments.testMobile()` |
| `apps/web/src/lib/envGuides.ts` | 新建 | 纯函数 `randomHex` / `relayCommand` / `proxyCommand` / `probeFailureHint` + 常量 `DESKTOP_DEBUG_CMD` |
| `apps/web/src/lib/envGuides.test.ts` | 新建 | 纯函数表驱动单测 + 两个漂移闸（relay.mjs 字节一致、i18n 版本号 ≡ api 已装 agent-device 版本） |
| `apps/web/public/relay.mjs` | 新建 | `infra/desktop-node/relay.mjs` 的字节级拷贝（静态下载） |
| `apps/web/src/i18n/locales/{zh-CN,en-US}/environments.json` | 修改 | guide 块/字段 hint/失败映射新 key + `emptyObjects` 枚举补全 |
| `apps/web/src/pages/EnvironmentGuides.tsx` | 新建 | `DesktopGuide` / `MobileGuide` 组件（GuideShell/Step/CmdBlock/TokenRow/CopyButton） |
| `apps/web/src/pages/EnvironmentsPage.tsx` | 修改 | 弹窗集成指引块、字段 hint、footer 类型化（db/ssh=testConn，desktop=探测窗口，mobile=测试连接）、行探测 toast 提示映射 |
| `apps/web/src/pages/EnvironmentsPage.test.tsx` | 修改 | mock 加 probeDesktop/testMobile；既有用例适配（令牌输入移入指引块、端口占位 9444、toast 组合文案）；新增 5 个用例 |

**约束：** 仓库注释一律英文（含测试注释）；zh-CN/en-US 双语同步；提交信息英文。

---

### Task 1: api service — 抽出 `probeDesktopRelay`

纯重构：`probeEnvironmentObject` 的「connectOverCDP → 列窗口」核心抽成可独立调用的函数，既有行为与测试完全不变。

**Files:**
- Modify: `apps/api/src/services/environments.service.ts`（`probeEnvironmentObject` 位于 L539-588）
- Test: 既有 `apps/api/test/environments-probe.test.ts` 全绿即验证

- [ ] **Step 1: 跑既有测试确认基线绿**

Run: `cd apps/api && pnpm vitest run test/environments-probe.test.ts`
Expected: 全部 PASS（9 个用例）

- [ ] **Step 2: 在 `environments.service.ts` 中新增 `probeDesktopRelay`（放在 `probeEnvironmentObject` 上方）**

```ts
/**
 * Connect to a desktop relay and list the SUT app's windows. Shared core of the stored-object probe
 * (probeEnvironmentObject) and the form-value probe route (POST /environments/probe-desktop).
 *
 * Teardown is disconnect-only: browser.close() on a connectOverCDP browser closes the transport,
 * never the remote app. A connection failure is reported as ok:false with the raw error text
 * (the established probe convention), never thrown.
 */
export async function probeDesktopRelay(
  host: string,
  port: number,
  token?: string,
): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(
      `http://${host}:${port}`,
      {
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        timeout: 5000,
      },
    );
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

- [ ] **Step 3: `probeEnvironmentObject` 的 try/finally 块替换为委托（行查找/类型闸/enabled 闸/密文解密重抛语义全部保留）**

把 L567-587 的 `let browser ... finally {...}` 整块替换为一行：

```ts
  return probeDesktopRelay(host, port, token);
```

同时把原函数 JSDoc 里关于 teardown/ok:false 约定的两段说明删掉（已上移到 `probeDesktopRelay`），保留行查找/类型闸/enabled 闸/密文损坏重抛的说明。改完后的函数体（供核对）：

```ts
export async function probeEnvironmentObject(objectId: string): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
  if (row.objectType !== 'desktop') {
    throw new HttpError(400, 'invalid_object_type', '只有桌面端对象才能探测');
  }
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  const host = typeof payload.host === 'string' ? payload.host : '';
  const port = typeof payload.port === 'number' ? payload.port : Number.NaN;
  if (payload.enabled === false) {
    throw new HttpError(409, 'object_disabled', '桌面端已停用，先启用再探测');
  }
  // The relay token is stored as an AES triplet; a missing/incomplete triplet means "no token"
  // and the probe connects without an Authorization header. A present-but-corrupt triplet is a
  // broken stored credential — it must not degrade into an unauthenticated probe.
  let token: string | undefined;
  if (hasSecretTriplet(payload.secret)) {
    const s = payload.secret as { c: string; i: string; t: string };
    try {
      token = decrypt({
        ciphertext: Buffer.from(s.c, 'base64'),
        iv: Buffer.from(s.i, 'base64'),
        tag: Buffer.from(s.t, 'base64'),
      });
    } catch (e) {
      throw new HttpError(500, 'invalid_object_secret', '桌面端凭据解密失败，请重新保存 token');
    }
  }
  return probeDesktopRelay(host, port, token);
}
```

- [ ] **Step 4: typecheck + 既有测试回归**

Run: `cd apps/api && pnpm typecheck && pnpm vitest run test/environments-probe.test.ts`
Expected: typecheck 0 错误；测试全部 PASS

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/environments.service.ts
git commit -m "refactor(api): extract probeDesktopRelay shared core from probeEnvironmentObject"
```

---

### Task 2: api 路由 `POST /environments/probe-desktop`

表单值直测桌面中继（未保存可测）。镜像 test-db/test-ssh 模式：HTTP 200 + `{ok:false, error}` 即失败约定；不检查 enabled（连通性测试语义）；objectId 给出时校验 objectType 必须是 desktop。

**Files:**
- Modify: `apps/api/src/routes/environments.ts`（文件末尾、test-ssh handler 之后追加）
- Test: `apps/api/test/environments-probe.test.ts`（追加 describe，复用既有 setup/makeObject/connectOverCDPMock）

- [ ] **Step 1: 写失败测试（追加到 `environments-probe.test.ts` 末尾）**

```ts
describe('POST /environments/probe-desktop', () => {
  it('form values probe directly: the token goes into the Authorization header', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '10.1.1.5', port: 4311, token: 'form-tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.windows).toEqual([]);
    const [url, options] = connectOverCDPMock.mock.calls[0]!;
    expect(url).toBe('http://10.1.1.5:4311');
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer form-tok' }, timeout: 5000 });
  });

  it('empty form token + objectId → falls back to the stored ciphertext', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'stored-form-relay', { host: '127.0.0.1', port: 4311, token: 'stored-tok' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: 'Bearer stored-tok' } });
  });

  it('no token anywhere → connects with no headers key at all', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '127.0.0.1', port: 4311 });
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock.mock.calls[0]![1].headers).toBeUndefined();
  });

  it('unreachable relay → 200 ok:false with ECONNREFUSED (real client)', async () => {
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '127.0.0.1', port: 1, token: 'tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/ECONNREFUSED/i);
  });

  it('objectId pointing at a mobile object → 400 invalid_object_type', async () => {
    const { objectId } = await makeObject('mobile', 'm-not-desktop', { os: 'android', deviceRef: 'Pixel_7' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311, token: 't' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('a disabled stored object is still probeable (connectivity semantics, no enabled gate)', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'disabled-form-probe', { host: '127.0.0.1', port: 4311, enabled: false, token: 'tok' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it('corrupt stored secret with empty form token → 200 ok:false carrying the decrypt reason', async () => {
    const { objectId } = await makeObject('desktop', 'corrupt-form-probe', { host: '127.0.0.1', port: 4311, token: 'plain-relay-token' });
    await pool.query(
      `UPDATE environment_objects SET payload = jsonb_set(payload, '{secret}', '{"c":"AAAA","i":"AAAA","t":"AAAA"}') WHERE id = $1`,
      [objectId],
    );
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('凭据解密失败');
  });

  it('missing host or out-of-range port → 400 validation_failed', async () => {
    const r1 = await request(app).post('/api/environments/probe-desktop').send({ port: 4311 });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toBe('validation_failed');
    const r2 = await request(app).post('/api/environments/probe-desktop').send({ host: 'h', port: 70000 });
    expect(r2.status).toBe(400);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/api && pnpm vitest run test/environments-probe.test.ts`
Expected: 新 describe 全部 FAIL（路由不存在 → 404）

- [ ] **Step 3: 实现路由（`apps/api/src/routes/environments.ts` 末尾追加）**

```ts
const ProbeDesktopBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when the token is left empty, fall back to the object's stored ciphertext
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().optional(),
});

// Probe a desktop relay with the form's current values (unsaved is fine), same 200 + ok:false
// convention as test-db/test-ssh. Connectivity semantics: the enabled flag is NOT checked here
// (the stored-object probe keeps its enabled gate). When objectId is given, its objectType must
// be desktop so a mobile object's token can never be sent to a desktop host.
environmentsRoute.post('/environments/probe-desktop', async (req, res) => {
  const body = ProbeDesktopBody.parse(req.body);
  if (body.objectId) {
    const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, body.objectId)).limit(1))[0];
    if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
    if (row.objectType !== 'desktop') throw new HttpError(400, 'invalid_object_type', '只有桌面端对象才能探测');
    await assertEnvironmentVisible(row.environmentId, req.user!);
  }
  let token = body.token ?? '';
  if (!token && body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (stored.error) {
      res.json({ ok: false, windows: [], error: stored.error });
      return;
    }
    token = stored.secret;
  }
  res.json(await probeDesktopRelay(body.host, body.port, token || undefined));
});
```

并把 import 里的 `probeEnvironmentObject` 改为同时引入新函数：

```ts
  maskObjectPayload, probeEnvironmentObject, probeDesktopRelay,
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/api && pnpm vitest run test/environments-probe.test.ts`
Expected: 全部 PASS（既有 9 个 + 新 8 个）

- [ ] **Step 5: typecheck + Commit**

Run: `cd apps/api && pnpm typecheck`

```bash
git add apps/api/src/routes/environments.ts apps/api/test/environments-probe.test.ts
git commit -m "feat(api): form-value desktop probe route POST /environments/probe-desktop"
```

---

### Task 3: api 路由 `POST /environments/test-mobile`

移动端今天完全没有连接测试。探测 = `GET <endpoint>/health`，带 `Authorization: Bearer` 与 `x-agent-device-token` 两个头（runbook：api 两头都发），超时 5s。本地模式（endpoint 空）无可测对端；非回环端点且令牌解析为空 → 失败前移（镜像运行时闸）。

**Files:**
- Modify: `apps/api/src/routes/environments.ts`
- Test: `apps/api/test/environments-probe.test.ts`（追加 describe + 真实 node:http stub proxy）

- [ ] **Step 1: 写失败测试（追加到 `environments-probe.test.ts` 末尾；顶部补 import）**

在文件顶部 import 区加：

```ts
import http from 'node:http';
import type { AddressInfo } from 'node:net';
```

末尾追加：

```ts
describe('POST /environments/test-mobile', () => {
  // A REAL local http server stands in for the agent-device proxy: /health returns 200 only when
  // both auth headers carry the expected token, else 401 (runbook: the api sends both headers).
  let stub: http.Server;
  let stubPort: number;
  let healthRequests: Array<{ authorization?: string; agentToken?: string }>;

  beforeAll(async () => {
    healthRequests = [];
    stub = http.createServer((req, res) => {
      if (req.url !== '/health') {
        res.writeHead(404).end();
        return;
      }
      healthRequests.push({ authorization: req.headers.authorization, agentToken: req.headers['x-agent-device-token'] });
      const authed = req.headers.authorization === 'Bearer good-tok' && req.headers['x-agent-device-token'] === 'good-tok';
      if (!authed) {
        res.writeHead(401);
        res.end('Invalid proxy token');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubPort = (stub.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it('health 200 → ok:true with latencyMs; BOTH auth headers sent', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(typeof r.body.latencyMs).toBe('number');
    expect(healthRequests[0]).toEqual({ authorization: 'Bearer good-tok', agentToken: 'good-tok' });
  });

  it('proxy answers 401 → ok:false carrying 401', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'wrong' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('401');
  });

  it('refused endpoint → ok:false with fetch failed (real fetch, loopback so the token gate passes)', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'http://127.0.0.1:1', token: 't' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/fetch failed|ECONNREFUSED/i);
  });

  it('non-loopback endpoint without any token → ok:false BEFORE any request is sent', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'http://10.0.0.5:4310' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('令牌');
    expect(healthRequests).toHaveLength(0);
  });

  it('empty endpoint → ok:false with the local-mode hint', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({});
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('本地模式');
  });

  it('objectId pointing at a desktop object → 400 invalid_object_type', async () => {
    const { objectId } = await makeObject('desktop', 'dt-not-mobile', { host: '127.0.0.1', port: 4311 });
    const r = await request(app).post('/api/environments/test-mobile').send({ objectId, endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('empty form token + objectId → stored mobile secret used for both headers', async () => {
    const { objectId } = await makeObject('mobile', 'm-stored-tok', { os: 'android', deviceRef: 'Pixel_7', token: 'good-tok' });
    const r = await request(app).post('/api/environments/test-mobile').send({ objectId, endpoint: `http://127.0.0.1:${stubPort}` });
    expect(r.body.ok).toBe(true);
    expect(healthRequests.at(-1)).toEqual({ authorization: 'Bearer good-tok', agentToken: 'good-tok' });
  });

  it('invalid endpoint URL → ok:false with the URL hint', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'not-a-url', token: 't' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('URL');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/api && pnpm vitest run test/environments-probe.test.ts`
Expected: 新 describe 全部 FAIL（路由不存在）

- [ ] **Step 3: 实现路由（`routes/environments.ts` 末尾、probe-desktop 之后追加）**

```ts
const TestMobileBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when the token is left empty, fall back to the object's stored ciphertext
  endpoint: z.string().optional(),
  token: z.string().optional(),
});

// Test a mobile remote proxy with the form's current values (unsaved is fine): GET <endpoint>/health
// carrying BOTH auth headers (the runbook's api sends Authorization and x-agent-device-token), 5s
// timeout. 200 + ok:false means the test failed. Empty endpoint = local mode (no peer to test); a
// non-loopback endpoint with no resolvable token fails fast, mirroring the runtime gate.
environmentsRoute.post('/environments/test-mobile', async (req, res) => {
  const body = TestMobileBody.parse(req.body);
  if (body.objectId) {
    const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, body.objectId)).limit(1))[0];
    if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
    if (row.objectType !== 'mobile') throw new HttpError(400, 'invalid_object_type', '只有移动端对象才能测试连接');
    await assertEnvironmentVisible(row.environmentId, req.user!);
  }
  const endpoint = (body.endpoint ?? '').trim();
  if (!endpoint) {
    res.json({ ok: false, error: '本地模式没有可测的对端' });
    return;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    res.json({ ok: false, error: '远程端点须为合法的 http/https URL' });
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    res.json({ ok: false, error: '远程端点须为合法的 http/https URL' });
    return;
  }
  let token = body.token ?? '';
  if (!token && body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (stored.error) {
      res.json({ ok: false, error: stored.error });
      return;
    }
    token = stored.secret;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]';
  if (!loopback && !token) {
    res.json({ ok: false, error: '非 127.0.0.1 端点必须配令牌' });
    return;
  }
  const startedAt = Date.now();
  try {
    // Global fetch: Authorization is NOT on undici's protected-header strip list, so both headers reach the proxy.
    const r = await fetch(new URL('/health', url), {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}`, 'x-agent-device-token': token } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) {
      res.json({ ok: false, error: `代理响应 ${r.status}` });
      return;
    }
    res.json({ ok: true, latencyMs: Date.now() - startedAt });
  } catch (e) {
    res.json({ ok: false, error: probeErrorText(e) });
  }
});
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/api && pnpm vitest run test/environments-probe.test.ts`
Expected: 全部 PASS（9 既有 + 8 probe-desktop + 8 test-mobile）

- [ ] **Step 5: 回归 environments 系全部测试 + typecheck + Commit**

Run: `cd apps/api && pnpm typecheck && pnpm vitest run test/environments.test.ts test/environments-project.test.ts test/environments-probe.test.ts test/space-tools-environments.test.ts`
Expected: 全部 PASS

```bash
git add apps/api/src/routes/environments.ts apps/api/test/environments-probe.test.ts
git commit -m "feat(api): form-value mobile proxy test route POST /environments/test-mobile"
```

---

### Task 4: web api client — `probeDesktop` / `testMobile`

**Files:**
- Modify: `apps/web/src/api/client.ts`（`environments` slice 末尾，`testSsh` 之后）

- [ ] **Step 1: 在 `testSsh` 定义之后追加两个方法（保持既有注释风格）**

```ts
    /** Form-value desktop probe: mirrors testDb/testSsh — 200 + ok:false IS the failure (no enabled gate). */
    probeDesktop: (body: { objectId?: string; host: string; port: number; token?: string }) =>
      request<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }>('/environments/probe-desktop', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    /** Form-value mobile proxy test: GET <endpoint>/health with both auth headers; local mode (empty endpoint) fails on the server too. */
    testMobile: (body: { objectId?: string; endpoint?: string; token?: string }) =>
      request<{ ok: boolean; latencyMs?: number; error?: string }>('/environments/test-mobile', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
```

- [ ] **Step 2: typecheck**

Run: `cd apps/web && pnpm typecheck`
Expected: 0 错误

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/api/client.ts
git commit -m "feat(web): api client probeDesktop/testMobile"
```

---

### Task 5: web 纯函数 `envGuides.ts` + 单测

**Files:**
- Create: `apps/web/src/lib/envGuides.ts`
- Test: `apps/web/src/lib/envGuides.test.ts`

- [ ] **Step 1: 写失败测试 `apps/web/src/lib/envGuides.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { randomHex, relayCommand, proxyCommand, probeFailureHint, DESKTOP_DEBUG_CMD } from './envGuides';

describe('randomHex', () => {
  it('produces 2n lowercase hex chars of crypto randomness', () => {
    expect(randomHex(24)).toMatch(/^[0-9a-f]{48}$/);
    expect(randomHex(32)).toMatch(/^[0-9a-f]{64}$/);
    expect(randomHex(24)).not.toBe(randomHex(24));
  });
});

describe('relayCommand', () => {
  it('embeds the token and RELAY_PORT', () => {
    expect(relayCommand('5555', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=5555 CDP_PORT=9333 node relay.mjs');
  });
  it('empty port falls back to the relay default 9444', () => {
    expect(relayCommand('', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
    expect(relayCommand('   ', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
  });
  it('empty token keeps the localized placeholder', () => {
    expect(relayCommand('9444', '', '<先生成令牌>')).toBe('RELAY_TOKEN=<先生成令牌> RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
  });
});

describe('proxyCommand', () => {
  it('embeds the fixed daemon token', () => {
    expect(proxyCommand('tok', '<先生成令牌>')).toBe('agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token tok');
  });
  it('empty token keeps the localized placeholder', () => {
    expect(proxyCommand('', '<先生成令牌>')).toBe('agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token <先生成令牌>');
  });
});

describe('DESKTOP_DEBUG_CMD', () => {
  it('matches the runbook command', () => {
    expect(DESKTOP_DEBUG_CMD).toBe('./myapp --remote-debugging-port=9333 --remote-allow-origins=*');
  });
});

describe('probeFailureHint', () => {
  it.each([
    ['connect ECONNREFUSED 1.2.3.4:9444', 'hintRelayDown'],
    ['fetch failed', 'hintRelayDown'],
    ['The operation was aborted due to timeout', 'hintRelayDown'],
    ['connect ETIMEDOUT 1.2.3.4:9444', 'hintRelayDown'],
    ['401 Unauthorized', 'hintTokenMismatch'],
    ['Invalid proxy token', 'hintTokenMismatch'],
    ['代理响应 401', 'hintTokenMismatch'],
    ['桌面端凭据解密失败', null],
    ['随机错误', null],
  ])('maps %s → %s', (error, expected) => {
    expect(probeFailureHint(error)).toBe(expected);
  });
  it('checks unreachable BEFORE auth (ECONNREFUSED wins over a coincidental 401)', () => {
    expect(probeFailureHint('connect ECONNREFUSED 127.0.0.1:401')).toBe('hintRelayDown');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/web && pnpm vitest run src/lib/envGuides.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `apps/web/src/lib/envGuides.ts`**

```ts
/**
 * Pure helpers for the desktop/mobile object config guides: token generation, copy-ready
 * relay/proxy commands, and the raw-error → "what to do next" mapping. i18n-agnostic —
 * placeholders are passed in by the caller (see pages/EnvironmentGuides.tsx).
 */

/** Step-1 desktop command from infra/desktop-node (language-neutral, so a constant, not i18n). */
export const DESKTOP_DEBUG_CMD = './myapp --remote-debugging-port=9333 --remote-allow-origins=*';

/** crypto.getRandomValues → hex; bytes=24 aligns with `openssl rand -hex 24` (48 chars). */
export function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Relay start command; empty port falls back to the relay default 9444, empty token keeps the localized placeholder. */
export function relayCommand(relayPort: string, token: string, tokenPlaceholder: string): string {
  return `RELAY_TOKEN=${token || tokenPlaceholder} RELAY_PORT=${relayPort.trim() || '9444'} CDP_PORT=9333 node relay.mjs`;
}

/** agent-device proxy start command (fixed --daemon-auth-token mode from docs/remote-device-machine.md). */
export function proxyCommand(token: string, tokenPlaceholder: string): string {
  return `agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token ${token || tokenPlaceholder}`;
}

export type ProbeHintKey = 'hintRelayDown' | 'hintTokenMismatch';

/** Raw probe error → i18n key of the "what to do next" hint; null means show the raw error only. */
export function probeFailureHint(error: string): ProbeHintKey | null {
  if (/ECONNREFUSED|fetch failed|ETIMEDOUT|timeout/i.test(error)) return 'hintRelayDown';
  if (/401|Unauthorized|Invalid proxy token/i.test(error)) return 'hintTokenMismatch';
  return null;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/web && pnpm vitest run src/lib/envGuides.test.ts`
Expected: 全部 PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/lib/envGuides.ts apps/web/src/lib/envGuides.test.ts
git commit -m "feat(web): envGuides pure helpers (token gen, relay/proxy commands, failure hint)"
```

---

### Task 6: `public/relay.mjs` 静态下载 + 漂移闸

**Files:**
- Create: `apps/web/public/relay.mjs`（`infra/desktop-node/relay.mjs` 的字节级拷贝）
- Test: `apps/web/src/lib/envGuides.test.ts`（追加 drift describe）

- [ ] **Step 1: 拷贝文件并校验字节一致**

Run: `cp infra/desktop-node/relay.mjs apps/web/public/relay.mjs && shasum -a 256 infra/desktop-node/relay.mjs apps/web/public/relay.mjs`
Expected: 两行哈希完全相同

- [ ] **Step 2: 写漂移测试（追加到 `envGuides.test.ts`）**

```ts
describe('静态资源漂移闸', () => {
  it('public/relay.mjs 与 infra/desktop-node/relay.mjs 字节一致（防只改一份）', () => {
    const served = readFileSync(path.resolve(process.cwd(), 'public/relay.mjs'));
    const source = readFileSync(path.resolve(process.cwd(), '../../infra/desktop-node/relay.mjs'));
    expect(served.equals(source)).toBe(true);
  });
});
```

顶部 import 补：

```ts
import { readFileSync } from 'node:fs';
import path from 'node:path';
```

- [ ] **Step 3: 跑测试确认通过**

Run: `cd apps/web && pnpm vitest run src/lib/envGuides.test.ts`
Expected: 全部 PASS（若红，回到 Step 1 重新拷贝）

- [ ] **Step 4: Commit**

```bash
git add apps/web/public/relay.mjs apps/web/src/lib/envGuides.test.ts
git commit -m "feat(web): serve relay.mjs from public/ with a byte-equality drift guard"
```

---

### Task 7: i18n 双语新 key + `emptyObjects` 修订

**Files:**
- Modify: `apps/web/src/i18n/locales/zh-CN/environments.json`
- Modify: `apps/web/src/i18n/locales/en-US/environments.json`

spec §7 的 key 清单是草图，最终 key 结构以本任务为准（`guide.*` 命名空间 + `form.*` 字段 hint + 顶层 `hint*`）。

- [ ] **Step 1: zh-CN — `emptyObjects` 修订 + 顶层新 key**

把 `"emptyObjects"` 改为：

```json
  "emptyObjects": "暂无对象，可添加数据库、SSH 主机、Web 服务、移动端或桌面端配置",
```

在顶层（`"objDeleteConfirm"` 之后、`"form"` 之前）追加：

```json
  "hintRelayDown": "中继/代理没启动，或地址端口填错——在目标机执行第 ② 步命令后再试（RELAY_PORT / 代理端口要与表单一致）",
  "hintTokenMismatch": "令牌不一致——重新点「生成」，复制新命令到目标机重启后再试",
```

- [ ] **Step 2: zh-CN — `form` 对象内追加字段 hint（`desktopHelp` 之后）**

```json
    "hostIpHint": "必须填桌面机的局域网 IP，不能填域名（应用调试端口只认 IP）",
    "relayPortHint": "中继的监听端口（默认 9444）——不是被测应用的调试端口 9333",
    "deviceRefHint": "平台按它选设备：填模拟器名称 / udid（Android 为模拟器名或序列号）",
    "endpointHint": "留空 = 本地模式（用 api 所在机器上的模拟器）；填 = 远程设备机，须含 http:// 和端口，且必须配令牌",
    "testConnLocalMode": "留空远程端点 = 本地模式，没有可测的对端"
```

- [ ] **Step 3: zh-CN — 顶层追加 `guide` 对象（与 `form` 平级）**

```json
  "guide": {
    "desktopTitle": "接入指引 · 3 步",
    "desktopSubtitle": "第 1、2 步在要被测的桌面机上执行",
    "desktopStep1Title": "启动被测应用，开启调试端口",
    "desktopStep1Why": "（平台要连它才能操作界面）",
    "desktopStep1Note": "myapp 换成实际的可执行文件；9333 是调试端口，下两处保持一致即可",
    "desktopStep2Title": "生成访问令牌，并启动中继",
    "desktopStep2Why": "（中继负责把平台的指令转发给应用）",
    "desktopStep3Title": "回本表单填「桌面主机」和「中继端口」→ 保存 → 点左下角「探测窗口」验证",
    "mobileTitle": "远程设备机接入指引 · 3 步",
    "mobileSubtitle": "都在设备机（跑模拟器的那台机器）上操作",
    "mobileStep1Title": "安装 agent-device，版本必须与平台一致",
    "mobileStep1Why": "（版本不齐会报 rpcProtocolVersion）",
    "mobileStep1Command": "npm i -g agent-device@0.21.23",
    "mobileStep1ReqIos": "iOS：macOS + Xcode，再执行 agent-device prepare ios-runner",
    "mobileStep1ReqAndroid": "Android：装 Android SDK，并先启动一个模拟器（adb 在 PATH 上）",
    "mobileStep2Title": "生成访问令牌，在设备机启动代理",
    "mobileStep2Why": "（平台经由它连到模拟器）",
    "mobileStep3Title": "回本表单填「远程端点」（http://设备机IP:4310）→ 保存 → 点左下角「测试连接」",
    "mobileStep3Note": "被测 app 要预先安装到设备机上（远程模式平台不会自动装包）",
    "tokenLabel": "访问令牌",
    "tokenPlaceholder": "点「生成」，生成后立即复制下方命令",
    "tokenPlaceholderKeep": "留空保留原令牌；生成后保存会替换原令牌",
    "editTokenKeepHint": "留空保留原令牌；如需完整命令请重新生成，保存后会替换原令牌",
    "tokenCommandPlaceholder": "<先生成令牌>",
    "generate": "生成",
    "copy": "复制",
    "copied": "已复制",
    "downloadRelay": "下载 relay.mjs",
    "downloadRelayNote": "中继脚本由平台提供，放到桌面机任意目录即可"
  },
```

- [ ] **Step 4: en-US — 同结构三处增补（`emptyObjects` 修订 + 顶层 `hint*`/`guide` + `form` 内 hint）**

```json
  "emptyObjects": "No objects yet — add a database, SSH host, web service, mobile, or desktop configuration",
  "hintRelayDown": "The relay/proxy is not running, or the address/port is wrong — run the step-2 command on the target machine and retry (RELAY_PORT / proxy port must match this form)",
  "hintTokenMismatch": "Token mismatch — click “Generate” again, copy the new command to the target machine, restart it, and retry",
```

`form` 内：

```json
    "hostIpHint": "Must be the desktop machine's LAN IP — domains are not accepted (the app debug port only accepts an IP)",
    "relayPortHint": "The relay's listening port (default 9444) — not the SUT app's debug port 9333",
    "deviceRefHint": "The platform selects the device by this: simulator name / udid (Android: AVD name or serial)",
    "endpointHint": "Empty = local mode (simulators on the api machine); filled = remote device machine, must include http:// and a port, and requires a token",
    "testConnLocalMode": "Empty remote endpoint = local mode; there is no peer to test",
```

`guide` 对象：

```json
  "guide": {
    "desktopTitle": "Setup guide · 3 steps",
    "desktopSubtitle": "Steps 1–2 run on the desktop machine under test",
    "desktopStep1Title": "Start the SUT app with the debug port enabled",
    "desktopStep1Why": "(the platform connects to it to drive the UI)",
    "desktopStep1Note": "Replace myapp with the actual executable; 9333 is the debug port — keep it consistent in the two places below",
    "desktopStep2Title": "Generate an access token and start the relay",
    "desktopStep2Why": "(the relay forwards platform commands to the app)",
    "desktopStep3Title": "Fill in “Desktop host” and “Relay port” in this form → Save → click “Probe windows” at the bottom left to verify",
    "mobileTitle": "Remote device machine setup guide · 3 steps",
    "mobileSubtitle": "All steps run on the device machine (the one running the simulator)",
    "mobileStep1Title": "Install agent-device; the version must match the platform",
    "mobileStep1Why": "(version mismatch reports rpcProtocolVersion)",
    "mobileStep1Command": "npm i -g agent-device@0.21.23",
    "mobileStep1ReqIos": "iOS: macOS + Xcode, then run agent-device prepare ios-runner",
    "mobileStep1ReqAndroid": "Android: install the Android SDK and start an emulator first (adb on PATH)",
    "mobileStep2Title": "Generate an access token and start the proxy on the device machine",
    "mobileStep2Why": "(the platform reaches the simulator through it)",
    "mobileStep3Title": "Fill in “Remote endpoint” (http://deviceIP:4310) in this form → Save → click “Test connection” at the bottom left",
    "mobileStep3Note": "The SUT app must be pre-installed on the device machine (remote mode does not install packages automatically)",
    "tokenLabel": "Access token",
    "tokenPlaceholder": "Click “Generate”, then copy the command below",
    "tokenPlaceholderKeep": "Leave blank to keep the stored token; generating and saving replaces it",
    "editTokenKeepHint": "Leave blank to keep the stored token; regenerate for a complete command — saving will replace the stored token",
    "tokenCommandPlaceholder": "<generate a token first>",
    "generate": "Generate",
    "copy": "Copy",
    "copied": "Copied",
    "downloadRelay": "Download relay.mjs",
    "downloadRelayNote": "The relay script ships with the platform; put it in any directory on the desktop machine"
  },
```

- [ ] **Step 5: i18n key 双语校验**

Run: `cd apps/web && pnpm i18n:check`
Expected: 0 missing（zh/en key 集合一致）

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/i18n/locales/zh-CN/environments.json apps/web/src/i18n/locales/en-US/environments.json
git commit -m "feat(web): environments i18n keys for config guides (zh/en) + emptyObjects enumeration"
```

---

### Task 8: `EnvironmentGuides.tsx` 指引块组件

**Files:**
- Create: `apps/web/src/pages/EnvironmentGuides.tsx`

- [ ] **Step 1: 创建组件文件（完整内容）**

```tsx
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { randomHex, relayCommand, proxyCommand, DESKTOP_DEBUG_CMD } from '../lib/envGuides';

/** Shared mini-button style (guide-internal actions: generate / copy / download). */
function miniBtnStyle(color?: string): React.CSSProperties {
  return { borderColor: 'var(--border)', background: 'var(--card)', color: color ?? 'var(--foreground)' };
}

/** Mini copy button with transient "copied" feedback (clipboard API + execCommand fallback for non-secure contexts). */
function CopyButton({ text, disabled }: { text: string; disabled?: boolean }) {
  const { t } = useTranslation('environments');
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={copy}
      className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px] disabled:opacity-50"
      style={miniBtnStyle(copied ? 'var(--success)' : undefined)}
    >
      {copied ? t('guide.copied') : t('guide.copy')}
    </button>
  );
}

/** Collapsible guide shell (collapse state is per-open, never persisted — design §2). */
function GuideShell({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  const { t } = useTranslation('environments');
  const [open, setOpen] = useState(true);
  return (
    <div
      className="flex flex-col gap-2.5 rounded-[var(--radius-lg)] px-3.5 py-3"
      style={{ border: '1px solid color-mix(in oklch, var(--primary) 18%, transparent)', background: 'var(--primary-soft)' }}
    >
      <div className="flex items-baseline gap-2">
        <span className="text-[12px] font-semibold" style={{ color: 'var(--primary)' }}>{title}</span>
        <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{subtitle}</span>
        <button
          type="button"
          className="ml-auto shrink-0 text-[11px]"
          style={{ color: 'var(--muted-foreground)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('guide.collapse') : t('guide.expand')}
        </button>
      </div>
      {open && children}
    </div>
  );
}

function Step({ no, title, why, children }: { no: number; title: string; why?: string; children?: ReactNode }) {
  return (
    <div className="flex gap-2">
      <span
        className="mt-[2px] inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
        style={{ background: 'var(--primary)', color: 'var(--primary-foreground)' }}
      >
        {no}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="text-[12.5px] font-medium">
          {title}
          {why && <span className="font-normal" style={{ color: 'var(--muted-foreground)' }}> {why}</span>}
        </div>
        {children}
      </div>
    </div>
  );
}

/** One-line command display + whole-line copy; disabled until the token exists (copying the placeholder is useless). */
function CmdBlock({ cmd, copyDisabled }: { cmd: string; copyDisabled?: boolean }) {
  return (
    <div className="flex items-start gap-2 rounded-[var(--radius-md)] px-2 py-1.5" style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
      <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] leading-relaxed">{cmd}</code>
      <CopyButton text={cmd} disabled={copyDisabled} />
    </div>
  );
}

/** Token input + generate button; the generated token flows straight into the command block below. */
function TokenRow({ value, onChange, placeholder, bytes }: { value: string; onChange: (v: string) => void; placeholder: string; bytes: number }) {
  const { t } = useTranslation('environments');
  return (
    <div className="flex items-center gap-1.5">
      <label className="shrink-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.tokenLabel')}</label>
      <input
        className="input-base min-w-0 flex-1 font-mono text-[11.5px]"
        style={{ padding: '5px 8px' }}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px]"
        style={miniBtnStyle()}
        onClick={() => onChange(randomHex(bytes))}
      >
        {t('guide.generate')}
      </button>
    </div>
  );
}

/** Desktop object guide: 3 steps from infra/desktop-node; RELAY_PORT live-follows the form's relay-port field. */
export function DesktopGuide({ token, onTokenChange, relayPort, isEdit }: {
  token: string;
  onTokenChange: (token: string) => void;
  relayPort: string;
  isEdit: boolean;
}) {
  const { t } = useTranslation('environments');
  const cmd = relayCommand(relayPort, token, t('guide.tokenCommandPlaceholder'));
  return (
    <GuideShell title={t('guide.desktopTitle')} subtitle={t('guide.desktopSubtitle')}>
      <Step no={1} title={t('guide.desktopStep1Title')} why={t('guide.desktopStep1Why')}>
        <CmdBlock cmd={DESKTOP_DEBUG_CMD} />
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.desktopStep1Note')}</p>
      </Step>
      <Step no={2} title={t('guide.desktopStep2Title')} why={t('guide.desktopStep2Why')}>
        <TokenRow
          value={token}
          onChange={onTokenChange}
          placeholder={isEdit ? t('guide.tokenPlaceholderKeep') : t('guide.tokenPlaceholder')}
          bytes={24}
        />
        <CmdBlock cmd={cmd} copyDisabled={!token} />
        {isEdit && <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.editTokenKeepHint')}</p>}
        <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
          <a
            href="/relay.mjs"
            download
            className="inline-flex items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px]"
            style={miniBtnStyle()}
          >
            {t('guide.downloadRelay')}
          </a>
          <span>{t('guide.downloadRelayNote')}</span>
        </div>
      </Step>
      <Step no={3} title={t('guide.desktopStep3Title')} />
    </GuideShell>
  );
}

/** Mobile object guide: remote-device-machine steps; the requirement line follows the form's OS segment. */
export function MobileGuide({ token, onTokenChange, mobileOs, isEdit }: {
  token: string;
  onTokenChange: (token: string) => void;
  mobileOs: 'ios' | 'android';
  isEdit: boolean;
}) {
  const { t } = useTranslation('environments');
  const cmd = proxyCommand(token, t('guide.tokenCommandPlaceholder'));
  return (
    <GuideShell title={t('guide.mobileTitle')} subtitle={t('guide.mobileSubtitle')}>
      <Step no={1} title={t('guide.mobileStep1Title')} why={t('guide.mobileStep1Why')}>
        <CmdBlock cmd={t('guide.mobileStep1Command')} />
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
          {mobileOs === 'ios' ? t('guide.mobileStep1ReqIos') : t('guide.mobileStep1ReqAndroid')}
        </p>
      </Step>
      <Step no={2} title={t('guide.mobileStep2Title')} why={t('guide.mobileStep2Why')}>
        <TokenRow
          value={token}
          onChange={onTokenChange}
          placeholder={isEdit ? t('guide.tokenPlaceholderKeep') : t('guide.tokenPlaceholder')}
          bytes={32}
        />
        <CmdBlock cmd={cmd} copyDisabled={!token} />
        {isEdit && <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.editTokenKeepHint')}</p>}
      </Step>
      <Step no={3} title={t('guide.mobileStep3Title')}>
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.mobileStep3Note')}</p>
      </Step>
    </GuideShell>
  );
}
```

- [ ] **Step 2: typecheck**

Run: `cd apps/web && pnpm typecheck`
Expected: 0 错误

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/pages/EnvironmentGuides.tsx
git commit -m "feat(web): desktop/mobile object guide components"
```

---

### Task 9: EnvironmentsPage 桌面端集成（指引块 + 字段 hint + footer 探测 + 行探测 toast 映射）

**Files:**
- Modify: `apps/web/src/pages/EnvironmentsPage.tsx`
- Test: `apps/web/src/pages/EnvironmentsPage.test.tsx`

- [ ] **Step 1: 更新测试 mock 与既有断言（先红后绿的准备）**

`EnvironmentsPage.test.tsx`：

1a. hoisted fns 与 mock spread 加 `probeDesktop` / `testMobile`（`testMobile` 本任务先加占位，Task 10 用）：

```ts
const { envList, createObject, patchObject, probeObject, probeDesktop, testMobile, showToast } = vi.hoisted(() => ({
  envList: vi.fn(),
  createObject: vi.fn(),
  patchObject: vi.fn(),
  probeObject: vi.fn(),
  probeDesktop: vi.fn(),
  testMobile: vi.fn(),
  showToast: vi.fn(),
}));
```

```ts
      environments: { ...actual.api.environments, list: envList, createObject, patchObject, probeObject, probeDesktop, testMobile },
```

`beforeEach` 加 `probeDesktop.mockReset(); testMobile.mockReset();`

1b. 既有断言适配（本任务使这些断言必然变化）：
- desktop create 用例（第 2 个 it）：`getByPlaceholderText('4311')` → `getByPlaceholderText('9444')`（端口占位改为中继默认 9444）；`getByPlaceholderText('留空表示不设置')` → `getByPlaceholderText('点「生成」，生成后立即复制下方命令')`（令牌输入移入指引块，placeholder 为 guide.tokenPlaceholder）
- desktop edit 用例（第 5 个 it）：`getByPlaceholderText('4311')` → `getByPlaceholderText('9444')`；`getByPlaceholderText('留空表示不修改')` → `getByPlaceholderText('留空保留原令牌；生成后保存会替换原令牌')`（guide.tokenPlaceholderKeep）
- 探测失败 toast 用例（第 4 个 it）：错误 `'中继连接失败'` 无映射（hint null）→ toast 文案变为带前缀的组合：

```ts
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('探测失败 · 中继连接失败', 'error'));
```

- [ ] **Step 2: 跑测试确认变化生效（此时新功能未实现，桌面弹窗相关新断言先不加，仅存量）**

Run: `cd apps/web && pnpm vitest run src/pages/EnvironmentsPage.test.tsx`
Expected: 存量 5 个用例 PASS（占位/文案已改）

- [ ] **Step 3: 页面集成 — imports + 纯函数与组件**

`EnvironmentsPage.tsx` 顶部加：

```ts
import { probeFailureHint } from '../lib/envGuides';
import { DesktopGuide, MobileGuide } from './EnvironmentGuides';
```

（`MobileGuide` Task 10 用，本任务先引入会有未使用告警——本任务只加 `probeFailureHint` 与 `DesktopGuide`，Task 10 再加 `MobileGuide`。）

- [ ] **Step 4: 行探测 toast 映射（`probeObj` mutation，L263-270）**

替换为：

```tsx
  // Desktop probe: asks the relay for its window list; 200 + ok:false IS the failure convention (the error text is already user-facing)
  const probeObj = useMutation({
    mutationFn: (id: string) => api.environments.probeObject(id),
    onSuccess: (r) => {
      if (r.ok) {
        toast(t('environments:probeOk', { count: r.windows.length }), 'success');
        return;
      }
      // Single toast slot: compose the raw error and the "what to do next" hint into one string (design §5 ②).
      const errText = r.error || t('environments:probeFailed');
      const hintKey = probeFailureHint(errText);
      toast(hintKey ? `${t('environments:probeFailed')} · ${errText} —— ${t(`environments:${hintKey}`)}` : errText, 'error');
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });
```

- [ ] **Step 5: 弹窗级探测 mutation（`testConn` mutation 之后、`openObjForm` 之前插入）**

```tsx
  // Desktop form-value probe: uses the form's current host/port/token (works unsaved); connectivity
  // semantics, so no enabled gate here. Port left empty falls back to the relay default 9444.
  const probeDesktopForm = useMutation({
    mutationFn: () =>
      api.environments.probeDesktop({
        objectId: objForm.object?.id,
        host: objForm.desktopHost.trim(),
        port: Number(objForm.desktopPort.trim() || 9444),
        ...(objForm.token ? { token: objForm.token } : {}),
      }),
  });
```

并在 `openObjForm` 的 `testConn.reset();` 之后加一行：

```tsx
    probeDesktopForm.reset();
```

- [ ] **Step 6: 桌面端表单分支（`objForm.objectType === 'desktop'` 整个分支替换）**

```tsx
            ) : objForm.objectType === 'desktop' ? (
              <>
                <DesktopGuide
                  token={objForm.token}
                  onTokenChange={(token) => setObjForm((f) => ({ ...f, token }))}
                  relayPort={objForm.desktopPort}
                  isEdit={!!objForm.object}
                />
                <Input
                  label={t('environments:form.objNameLabel')}
                  value={objForm.label}
                  onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder={t('environments:form.objNamePlaceholder')}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.desktopHost')}
                    value={objForm.desktopHost}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopHost: e.target.value }))}
                    placeholder="192.168.30.50"
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--warning)' }}>⚠ {t('environments:form.hostIpHint')}</p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.desktopPort')}
                    value={objForm.desktopPort}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopPort: e.target.value }))}
                    placeholder="9444"
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.relayPortHint')}</p>
                </div>
                <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={objForm.desktopEnabled}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopEnabled: e.target.checked }))}
                  />
                  {t('environments:form.enabledLabel')}
                </label>
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.desktopHelp')}
                </p>
              </>
            ) : objForm.objectType === 'mobile' ? (
```

注意分支顺序变化：原顺序是 mobile 在 desktop 前；替换后保持原顺序不变（上面块以 `) : objForm.objectType === 'mobile' ? (` 结尾衔接原 mobile 分支）。原来的 desktop 分支里的 token `<Input>` 被删除（移入指引块）。

- [ ] **Step 7: footer 类型化（desktop 部分）— footer 开头条件 `objForm.objectType !== 'web'` 改为 db/ssh 专属，并追加 desktop 探测块**

原：

```tsx
            {objForm.objectType !== 'web' && (
              <>
                ...testConn 按钮与行内结果...
              </>
            )}
```

改为：

```tsx
            {(objForm.objectType === 'db' || objForm.objectType === 'ssh') && (
              <>
                （原 testConn 按钮与行内结果 span 原样保留）
              </>
            )}
            {objForm.objectType === 'desktop' && (
              <>
                <Button variant="ghost" className="shrink-0" disabled={probeDesktopForm.isPending || !objForm.desktopHost.trim()} onClick={() => probeDesktopForm.mutate()}>
                  {probeDesktopForm.isPending ? t('environments:testing') : t('environments:probeObj')}
                </Button>
                {probeDesktopForm.isPending && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:connecting')}</span>
                )}
                {probeDesktopForm.isSuccess && probeDesktopForm.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--success)' }}>
                    {t('environments:probeOk', { count: probeDesktopForm.data.windows.length })}
                  </span>
                )}
                {probeDesktopForm.isSuccess && !probeDesktopForm.data.ok && (
                  <span className="flex min-w-0 flex-col text-[12px]" style={{ color: 'var(--destructive)' }}>
                    <span className="break-words">{probeDesktopForm.data.error}</span>
                    {(() => {
                      const hintKey = probeFailureHint(probeDesktopForm.data.error ?? '');
                      return hintKey ? <span className="break-words">{t(`environments:${hintKey}`)}</span> : null;
                    })()}
                  </span>
                )}
              </>
            )}
```

- [ ] **Step 8: 新增 web 测试用例（追加到 describe 内）**

```tsx
  it('desktop 弹窗：指引块渲染，生成 48 位令牌回显命令，RELAY_PORT 跟随端口字段', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());

    expect(screen.getByText('接入指引 · 3 步')).toBeTruthy();
    expect(screen.getByText(/<先生成令牌>/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{48}$/);
    expect(screen.getByText(new RegExp(tokenInput.value))).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('9444'), { target: { value: '5555' } });
    expect(screen.getByText(/RELAY_PORT=5555/)).toBeTruthy();
  });

  it('desktop 弹窗探测：失败行内显示原始错误 + 下一步提示', async () => {
    probeDesktop.mockResolvedValue({ ok: false, windows: [], error: 'connect ECONNREFUSED 10.0.0.9:9444' });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));

    await waitFor(() => expect(probeDesktop).toHaveBeenCalledWith({ objectId: undefined, host: '10.0.0.9', port: 9444 }));
    await waitFor(() => expect(screen.getByText(/ECONNREFUSED/)).toBeTruthy());
    expect(screen.getByText(/中继\/代理没启动/)).toBeTruthy();
  });

  it('desktop 弹窗探测：成功显示窗口数', async () => {
    probeDesktop.mockResolvedValue({ ok: true, windows: [{ title: 'w1', url: 'about:blank' }] });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));
    await waitFor(() => expect(screen.getByText('连接成功 · 1 个窗口')).toBeTruthy());
  });
```

- [ ] **Step 9: 跑测试 + typecheck 确认通过**

Run: `cd apps/web && pnpm vitest run src/pages/EnvironmentsPage.test.tsx && pnpm typecheck`
Expected: 全部 PASS；typecheck 0 错误

- [ ] **Step 10: Commit**

```bash
git add apps/web/src/pages/EnvironmentsPage.tsx apps/web/src/pages/EnvironmentsPage.test.tsx
git commit -m "feat(web): desktop dialog config guide + form-level probe + row-probe toast hint mapping"
```

---

### Task 10: EnvironmentsPage 移动端集成（指引块 + 字段 hint + footer 测试连接）

**Files:**
- Modify: `apps/web/src/pages/EnvironmentsPage.tsx`
- Test: `apps/web/src/pages/EnvironmentsPage.test.tsx`

- [ ] **Step 1: 移动端表单分支替换（`objForm.objectType === 'mobile'` 整个分支）**

原分支（含 mobileOs Segmented、deviceRef、remoteEndpoint、token Input、mobileHelp）替换为：

```tsx
            ) : objForm.objectType === 'mobile' ? (
              <>
                <MobileGuide
                  token={objForm.token}
                  onTokenChange={(token) => setObjForm((f) => ({ ...f, token }))}
                  mobileOs={objForm.mobileOs}
                  isEdit={!!objForm.object}
                />
                <Input
                  label={t('environments:form.objNameLabel')}
                  value={objForm.label}
                  onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder={t('environments:form.objNamePlaceholder')}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.mobileOsLabel')}</label>
                  <Segmented
                    value={objForm.mobileOs}
                    onChange={(v) => setObjForm((f) => ({ ...f, mobileOs: v }))}
                    options={[
                      { value: 'ios', label: 'iOS' },
                      { value: 'android', label: 'Android' },
                    ]}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.deviceRef')}
                    value={objForm.deviceRef}
                    onChange={(e) => setObjForm((f) => ({ ...f, deviceRef: e.target.value }))}
                    placeholder={t('environments:form.deviceRefPlaceholder')}
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.deviceRefHint')}</p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.remoteEndpoint')}
                    value={objForm.remoteEndpoint}
                    onChange={(e) => setObjForm((f) => ({ ...f, remoteEndpoint: e.target.value }))}
                    placeholder={t('environments:form.remoteEndpointPlaceholder')}
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.endpointHint')}</p>
                </div>
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.mobileHelp')}
                </p>
              </>
            ) : objForm.objectType === 'desktop' ? (
```

mobile 分支移到 desktop 之前（衔接上文 db → web → mobile → desktop → ssh(else) 的原顺序），token `<Input>` 从表单删除（移入指引块）。

- [ ] **Step 2: Task 9 的 import 补 `MobileGuide`**

```ts
import { DesktopGuide, MobileGuide } from './EnvironmentGuides';
```

- [ ] **Step 3: 弹窗级测试连接 mutation（`probeDesktopForm` 之后插入）**

```tsx
  // Mobile form-value test: tests the remote proxy endpoint; the UI disables the button when the
  // endpoint is empty (local mode) and the server also refuses empty endpoints (double safeguard).
  const testMobileForm = useMutation({
    mutationFn: () =>
      api.environments.testMobile({
        objectId: objForm.object?.id,
        ...(objForm.remoteEndpoint.trim() ? { endpoint: objForm.remoteEndpoint.trim() } : {}),
        ...(objForm.token ? { token: objForm.token } : {}),
      }),
  });
```

并在 `openObjForm` 的 `probeDesktopForm.reset();` 之后加一行：

```tsx
    testMobileForm.reset();
```

- [ ] **Step 4: footer 追加 mobile 测试连接块（Task 9 的 desktop 块之后）**

```tsx
            {objForm.objectType === 'mobile' && (
              <>
                <Button variant="ghost" className="shrink-0" disabled={testMobileForm.isPending || !objForm.remoteEndpoint.trim()} onClick={() => testMobileForm.mutate()}>
                  {testMobileForm.isPending ? t('environments:testing') : t('common:testConnection')}
                </Button>
                {testMobileForm.isPending && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:connecting')}</span>
                )}
                {!objForm.remoteEndpoint.trim() && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:form.testConnLocalMode')}</span>
                )}
                {testMobileForm.isSuccess && testMobileForm.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--success)' }}>
                    {t('common:connected')} · {testMobileForm.data.latencyMs}ms
                  </span>
                )}
                {testMobileForm.isSuccess && !testMobileForm.data.ok && (
                  <span className="flex min-w-0 flex-col text-[12px]" style={{ color: 'var(--destructive)' }}>
                    <span className="break-words">{testMobileForm.data.error}</span>
                    {(() => {
                      const hintKey = probeFailureHint(testMobileForm.data.error ?? '');
                      return hintKey ? <span className="break-words">{t(`environments:${hintKey}`)}</span> : null;
                    })()}
                  </span>
                )}
              </>
            )}
```

- [ ] **Step 5: 新增 web 测试用例（追加到 describe 内）**

```tsx
  it('mobile 弹窗：指引块渲染，系统切换更新需求行，生成 64 位令牌回显代理命令', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '移动端' })));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());

    expect(screen.getByText('远程设备机接入指引 · 3 步')).toBeTruthy();
    expect(screen.getByText('npm i -g agent-device@0.21.23')).toBeTruthy();
    expect(screen.getByText(/macOS \+ Xcode/)).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'Android' }));
    expect(screen.getByText(/Android SDK/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{64}$/);
    expect(screen.getByText(new RegExp(tokenInput.value))).toBeTruthy();
    expect(screen.getByText(/--daemon-auth-token/)).toBeTruthy();
  });

  it('mobile 测试连接：端点为空置灰；填写后可点，成功显示延迟', async () => {
    testMobile.mockResolvedValue({ ok: true, latencyMs: 34 });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '移动端' })));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());

    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('如：http://10.0.0.5:4310，留空则用本机模拟器'), { target: { value: 'http://10.0.0.5:4310' } });
    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(testMobile).toHaveBeenCalledWith({ endpoint: 'http://10.0.0.5:4310' }));
    await waitFor(() => expect(screen.getByText('连接成功 · 34ms')).toBeTruthy());
  });
```

- [ ] **Step 6: 跑测试 + typecheck + i18n 校验**

Run: `cd apps/web && pnpm vitest run src/pages/EnvironmentsPage.test.tsx && pnpm typecheck && pnpm i18n:check`
Expected: 全部 PASS

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/pages/EnvironmentsPage.tsx apps/web/src/pages/EnvironmentsPage.test.tsx
git commit -m "feat(web): mobile dialog config guide + form-level proxy test connection"
```

---

### Task 11: 全量回归

**Files:** 无新改动（发现问题则修后重跑）

- [ ] **Step 1: web 全量 EnvironmentsPage + envGuides + 漂移闸**

Run: `cd apps/web && pnpm vitest run src/pages/EnvironmentsPage.test.tsx src/lib/envGuides.test.ts && pnpm typecheck && pnpm i18n:check`
Expected: 全绿

- [ ] **Step 2: api environments 系回归**

Run: `cd apps/api && pnpm vitest run test/environments.test.ts test/environments-project.test.ts test/environments-probe.test.ts test/space-tools-environments.test.ts && pnpm typecheck`
Expected: 全绿

- [ ] **Step 3: web 全量单测（确认无其他页面回归）**

Run: `cd apps/web && pnpm test`
Expected: 全绿（既有基线绿；若红，先判断是否本计划波及）

- [ ] **Step 4: 收尾核对**

- `git status` 确认没有卷入并行会话禁区文件
- `git log --oneline` 确认 10 个提交按序落盘

---

## Self-Review 结果（已核对）

1. **Spec 覆盖**：§3 桌面端指引块/编辑态特例/字段 hint/relay.mjs 下载/弹窗级探测 → Task 6/7/8/9；§4 移动端指引/字段 hint/测试连接 → Task 3/7/8/10；§5 失败映射 → Task 5/9/10；§6 不做清单未违反；§7 i18n → Task 7（key 结构按实现命名空间化，spec 已注明以实现为准）；§8 测试计划 → Task 2/3/5/6/9/10/11；§9 文件清单全覆盖。
2. **无占位符**：所有步骤含完整代码/命令/期望输出；Task 9 Step 7 的 testConn 块标注「原样保留」是移动既有代码而非新写，原代码在现文件 L774-796。
3. **类型一致性**：`probeDesktopRelay(host: string, port: number, token?: string)` 在 Task 1/2 一致；`probeFailureHint → 'hintRelayDown' | 'hintTokenMismatch' | null` 与 i18n key `hintRelayDown`/`hintTokenMismatch` 一致；`relayCommand(relayPort, token, tokenPlaceholder)` / `proxyCommand(token, tokenPlaceholder)` 与 Task 8 调用一致；web client `probeDesktop`/`testMobile` 形状与 api zod body 一致。

---

## 实施后修正（2026-11-17，落地评审后）

计划正文按「探测 = `GET <endpoint>/health`」编写。落地后按真实 agent-device SDK 源码复核，发现该探测**无法校验令牌**，已修正（设计稿 §4.3 同步更新）。

### 事实依据（读 `apps/api/node_modules/agent-device/dist/src/proxy.js` 实测）

代理的请求处理器在 `/health` 分支**直接 return，走不到令牌校验**：

```js
async function M(e,t,n){let r=U(e.url);
  if(e.method===`GET`&&r===`/health`)return await N(e,t,n);   // 无鉴权
  if(!W(r,e.method))return new Response(...`Not found`,{status:404});
  return r===`/rpc`&&(...), oe(e,t.clientToken,i)?...:pe(r,Z(i))  // 令牌校验只在这里
}
```

令牌校验只发生在 `/rpc`（不符 → 401 `Invalid proxy token`）。所以只探 `/health` 时，错令牌/旧令牌同样返回「连接成功」。

### 修正内容

| 项 | 修正前 | 修正后 |
| --- | --- | --- |
| api 路由 | 单段 `GET /health` | 两段：`GET /health`（证可达）+ `POST /rpc`（证令牌，body 为只读 JSON-RPC `server/discover`） |
| api 测试 stub | `/health` 带令牌才 200（虚构的更严代理） | 按真实 SDK 建模：`/health` 无鉴权即 200；`/rpc` 令牌不符 → 401 |
| 回归钉子 | 无 | 错令牌 → ok:false + 401；`/health` 非 200 → ok:false 且不发 `/rpc` |

判定：段一 2xx 且段二 2xx → ok:true；段二 401 → ok:false「代理响应 401：令牌无效」（映射前端「令牌不一致」提示）；段二 404 → ok:false；其余非 2xx → ok:false。

### 同期修正（评审另外两项）

- `buildObjectPayload` 桌面端 `port: Number(f.desktopPort)` → `Number(f.desktopPort.trim() || 9444)`：端口留空时探测按 9444 成功、保存却发 0 被后端拒（`port < 1`）。
- 删除双语 locale 中已无引用的 `form.token`（令牌输入框已移入指引块）。

### 提交

- `45f8fabd` fix(api): validate the mobile proxy token via the token-protected rpc route
- `64cf2d9e` fix(web): default the desktop relay port on save and drop the orphaned form.token key
