/**
 * pi exploration tool layer (P3) unit tests: gates, sandbox, ledgers, evidence frame persistence.
 *
 * Coverage:
 *  - click destructive gate (default deny / explicit authorization allows) + fragile selector gate;
 *  - fill credential placeholder substitution (trail records only the original value) + readback mismatch feedback + missing credentials → fatal error callback;
 *  - evaluate three-layer sandbox: L1 (static-scan rejection) and L3 (return value cap/serialization) gates;
 *  - C1 coverage ledger (path dedupe/interaction counts/feed-back digest) + terminal coverage digest (how much covered / what's missing);
 *  - D3 error signals (console/HTTP collection, incremental drain, cap);
 *  - A1 evidence frame: finding persisted with evidence_frame, duplicate entry dedupe, trail segment cleared after successful persist;
 *  - report_finding verification gate: missing block rejected / failed reproduction auto-recorded to excluded ledger / persisted with verification metadata (out-of-vocabulary degrades, never dropped);
 *  - trailStepOf action trail shape (legacy vocabulary alignment: sql/repo/press/wait…).
 *
 * Tools are driven by a fake page (only the methods tools actually call); finding persistence goes through real PG (column shapes must be real).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Pool } from 'pg';
import type { Page } from 'playwright-core';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

/** Fake page: provides only the methods tools actually call, and records actions. */
interface FakePageOpts {
  url?: string;
  /** Return value of locator().first().evaluate() (click reads element info; fill reads the dropdown-expanded check). */
  locatorEvaluateResult?: unknown;
  /** Readback value of locator().first().inputValue(). */
  inputValue?: string;
  /** Sequenced inputValue() return values (consumed in order, then falls back to inputValue ?? ''). Used to simulate a
   *  field that reads back the typed value pre-blur but empties after blur (blur-clearing widgets). */
  inputValueSeq?: string[];
  /** Return value of page.evaluate() (evaluate tool). */
  evaluateResult?: unknown;
  /** Return value of page.ariaSnapshot() (observe semantic tree). Error instance = ariaSnapshot throws. */
  ariaSnapshotResult?: string | Error;
  /** locator().first().click() rejects with this (stale-ref / timeout path). */
  clickError?: Error;
  /** Return value of locator().first().boundingBox() (off-viewport diagnosis after a click error). */
  locatorBoundingBox?: { x: number; y: number; width: number; height: number };
  /** Return value of getByRole(role, {name}).count() — the role-locator validation probe. Error instance = getByRole throws. Default 1. */
  roleLocatorCount?: number | Error;
}

function makeFakePage(opts: FakePageOpts = {}) {
  const calls: { clicks: string[]; typed: string[]; tab: number; focused: number; evaluated: number; roleQueries: Array<{ role: string; name?: string }> } = {
    clicks: [],
    typed: [],
    tab: 0,
    focused: 0,
    evaluated: 0,
    roleQueries: [],
  };
  const locator = (sel: string) => {
    const loc = {
      evaluate: async () => opts.locatorEvaluateResult ?? false,
      click: async () => {
        if (opts.clickError) throw opts.clickError;
        calls.clicks.push(sel);
      },
      fill: async () => undefined,
      focus: async () => {
        calls.focused += 1;
      },
      pressSequentially: async (v: string) => {
        calls.typed.push(v);
      },
      inputValue: async () => (opts.inputValueSeq && opts.inputValueSeq.length > 0 ? opts.inputValueSeq.shift() : opts.inputValue ?? ''),
      boundingBox: async () => opts.locatorBoundingBox ?? null,
      waitFor: async () => undefined,
      selectOption: async () => undefined,
      innerText: async () => '文本',
    };
    return { ...loc, first: () => loc };
  };
  const page = {
    url: () => opts.url ?? 'http://sut.example.com/app/assets',
    viewportSize: () => ({ width: 1280, height: 800 }),
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (fn: unknown) => {
      calls.evaluated += 1;
      // dumpElements' in-page probe answers with a dump object (items/total/scanCapped); other probes take the raw stub value.
      if (String(fn).includes('getComputedStyle')) {
        const res = opts.evaluateResult;
        if (Array.isArray(res)) return { items: res, total: res.length, scanCapped: false };
        return res;
      }
      return opts.evaluateResult;
    },
    ariaSnapshot: async () => {
      if (opts.ariaSnapshotResult instanceof Error) throw opts.ariaSnapshotResult;
      return opts.ariaSnapshotResult ?? '';
    },
    screenshot: async () => {
      throw new Error('本用例不截图');
    },
    keyboard: {
      press: async () => {
        calls.tab += 1;
      },
    },
    mouse: { wheel: async () => undefined },
    getByRole: (role: string, options?: { name?: string }) => ({
      count: async () => {
        calls.roleQueries.push({ role, name: options?.name });
        if (opts.roleLocatorCount instanceof Error) throw opts.roleLocatorCount;
        return opts.roleLocatorCount ?? 1;
      },
    }),
    locator,
    on: () => undefined,
    off: () => undefined,
  };
  return { page: page as unknown as Page, calls };
}

let pool: Pool;
let projectId: string;
let versionId: string;
let userId: string;
let findingsMod: typeof import('../src/pi/exploration/findings.js');
let sessionCounter = 0;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const seed = await seedProject(pool);
  projectId = seed.projectId;
  versionId = seed.versionId;
  userId = seed.userId;
  findingsMod = await import('../src/pi/exploration/findings.js');
}, 60000);

afterAll(async () => {
  const { pool: p } = await import('../src/db/client.js');
  await p.end().catch(() => undefined);
  await pool.end();
});

/** Insert a session row (findings reference it via foreign key). */
async function insertSession(): Promise<string> {
  sessionCounter += 1;
  const r = await pool.query(
    `INSERT INTO exploration_sessions(project_id, version_id, title, charter, persona, status, created_by_user_id)
     VALUES ($1,$2,$3,'探索用户管理页','qa','pending',$4) RETURNING id`,
    [projectId, versionId, `pi 工具单测 ${sessionCounter}`, userId],
  );
  return r.rows[0]!.id as string;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('pi 探索工具层', () => {
  it('click 破坏性闸：默认拒（不点），显式授权才放行', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({ locatorEvaluateResult: { text: '删除该资产', placeholder: '', value: '' } });

    const denied = createClickTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
    });
    const r1 = await denied.execute('c1', { target: '#del-btn' });
    expect(r1.isError).toBe(true);
    expect(JSON.stringify(r1.content)).toContain('破坏性');
    expect(fake.calls.clicks).toHaveLength(0);

    const allowed = createClickTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      allowDestructive: true,
    });
    const r2 = await allowed.execute('c2', { target: '#del-btn' });
    expect(r2.isError).toBeFalsy();
    expect(fake.calls.clicks).toEqual(['#del-btn']);
  }, 20000);

  it('脆弱 selector 闸：XPath/位置链事前拒收（不碰页面）', async () => {
    const { createClickTool, createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage();
    const click = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const fill = createFillTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r1 = await click.execute('c1', { target: '//button[1]' });
    expect(r1.isError).toBe(true);
    expect(JSON.stringify(r1.content)).toContain('脆弱 selector');
    const r2 = await fill.execute('f1', { target: 'div:nth-child(2)' });
    expect(r2.isError).toBe(true);
    expect(fake.calls.clicks).toHaveLength(0);
    expect(fake.calls.typed).toHaveLength(0);
  }, 20000);

  it('脆弱 selector 闸：Playwright 位置链（>> nth=N / :nth-match()）同样拒收', async () => {
    // prod228 2026-12-01: the model worked around a missing pointer element with `.val >> nth=2` — a selector
    // that reads like "the third number" but binds to whatever happens to be third.
    const { createClickTool, createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage();
    const click = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const fill = createFillTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r1 = await click.execute('c1', { target: '.val >> nth=2' });
    expect(r1.isError).toBe(true);
    expect(JSON.stringify(r1.content)).toContain('脆弱 selector');
    const r2 = await fill.execute('f1', { target: 'li:has-text("x") >> nth-match(2)' });
    expect(r2.isError).toBe(true);
    expect(fake.calls.clicks).toHaveLength(0);
    expect(fake.calls.typed).toHaveLength(0);
  }, 20000);

  it('click 目标在可视区外：错误行给目标框/视口坐标与替代方向，不再给「先 observe」误导', async () => {
    // prod228 2026-12-02 态势感知 big screen: a fixed layout wider than the 1280×800 viewport leaves `.text`
    // elements at x≈-1103; the raw Playwright error taught the model nothing, so it retried with `:visible`
    // (which only means "has a box") and then positional chains, burning turns.
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      clickError: new Error("locator.click: Element is outside of the viewport\nCall log:\n  - waiting for locator('.text').first()"),
      locatorBoundingBox: { x: -1103, y: 633, width: 97, height: 28 },
    });
    const click = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await click.execute('c1', { target: '.text' });
    expect(r.isError).toBe(true);
    const text = JSON.stringify(r.content);
    expect(text).toContain('可视区外');
    expect(text).toContain('x=-1103');
    expect(text).toContain('1280x800');
    expect(text).toContain(':visible 只表示「元素有尺寸」');
    expect(text).not.toContain('先 observe 核对当前页面');
  }, 20000);

  it('click 其他失败保持原指引（先 observe）', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({ clickError: new Error('Timeout 5000ms exceeded waiting for locator(".gone")') });
    const click = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await click.execute('c1', { target: '.gone' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('先 observe 核对当前页面');
  }, 20000);

  it('fill 凭据占位符：替换后写入真实值；回读不一致只报长度（不回显凭据）', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({ inputValue: 'wy' });
    const fill = createFillTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      valueSub: (v) => (v === '__ITEST_USERNAME__' ? 'wy' : v),
    });

    const ok = await fill.execute('f1', { target: '#user', value: '__ITEST_USERNAME__' });
    expect(ok.isError).toBeFalsy();
    expect(fake.calls.typed).toEqual(['wy']);
    expect(JSON.stringify(ok.content)).toContain('占位符已替换');

    // Readback differs (and a substitution happened) → feedback gives only the length, never echoes the real value.
    const mismatch = makeFakePage({ inputValue: 'other' });
    const fill2 = createFillTool({
      page: mismatch.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      valueSub: (v) => (v === '__ITEST_USERNAME__' ? 'wy' : v),
    });
    const bad = await fill2.execute('f2', { target: '#user', value: '__ITEST_USERNAME__' });
    expect(bad.isError).toBe(true);
    const text = JSON.stringify(bad.content);
    expect(text).toContain('实际值长度 5');
    expect(text).not.toContain('wy');
  }, 20000);

  it('fill 失焦会清空的控件：按失焦前回读判成功，重新聚焦重填且不报失败', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    // Pre-blur read returns the typed text; post-blur read returns '' (blur-clearing widget). The tool must treat the
    // pre-blur read as authoritative, refocus+retype to preserve the state for the next step, and report success.
    const fake = makeFakePage({ inputValueSeq: ['中文测试', ''] });
    const fill = createFillTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await fill.execute('f1', { target: '#kw', value: '中文测试' });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).toContain('失焦会清空');
    expect(fake.calls.typed).toEqual(['中文测试', '中文测试']);
    expect(fake.calls.focused).toBe(1);
  }, 20000);

  it('fill 缺凭据 → 终止性错误回调（onFatal）+ isError（工具不 throw）', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage();
    const onFatal = vi.fn();
    const fill = createFillTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      valueSub: () => {
        const e = new Error('env-missing: 环境未配置用户名/密码');
        e.name = 'EnvMissing';
        throw e;
      },
      onFatal,
    });

    const r = await fill.execute('f1', { target: '#user', value: '__ITEST_USERNAME__' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('env-missing');
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(fake.calls.typed).toHaveLength(0);
  }, 20000);

  it('evaluate 沙箱：L1 静态扫描拒收网络/存储/导航；L3 返回值封顶 32KB', async () => {
    const { createEvaluateTool } = await import('../src/pi/exploration/tools/evaluate.js');
    const fake = makeFakePage({ evaluateResult: { ok: 1 } });
    const tool = createEvaluateTool({ page: fake.page });

    for (const expr of ["fetch('/api/x')", 'document.cookie', 'localStorage.getItem("k")', 'location.href="/x"']) {
      const r = await tool.execute('e1', { expression: expr });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('禁用');
    }

    const big = makeFakePage({ evaluateResult: 'x'.repeat(40000) });
    const r2 = await createEvaluateTool({ page: big.page }).execute('e2', { expression: 'document.body.innerText' });
    expect(r2.isError).toBe(true);
    expect(JSON.stringify(r2.content)).toContain('返回值过大');
  }, 20000);

  it('C1 覆盖账本：路径去重 + 交互计数 + 回灌摘要', async () => {
    const { createCoverageTracker } = await import('../src/pi/exploration/coverage.js');
    const tracker = createCoverageTracker();
    const p1 = makeFakePage({ url: 'http://sut.example.com/app/assets?page=1' });
    const p2 = makeFakePage({ url: 'http://sut.example.com/app/assets?page=1' });
    const p3 = makeFakePage({ url: 'http://sut.example.com/' });

    tracker.recordUrl(p1.page);
    tracker.recordUrl(p2.page);
    tracker.recordUrl(p3.page); // root path is not recorded
    tracker.recordInteraction('click');
    tracker.recordInteraction('click');
    tracker.recordInteraction('fill');

    const snap = tracker.snapshot();
    expect(snap.paths).toEqual(['/app/assets?page=1']);
    expect(snap.interactions).toEqual([
      { kind: 'click', count: 2 },
      { kind: 'fill', count: 1 },
    ]);
    const rendered = tracker.render();
    expect(rendered).toContain('覆盖进度');
    expect(rendered).toContain('/app/assets?page=1');
    expect(rendered).toContain('click×2');
  }, 20000);

  it('coverageDigest：终态覆盖摘要——盖住多少 + 还差什么（未完成子目标点名）', async () => {
    const { coverageDigest } = await import('../src/pi/exploration/coverage.js');
    const snapshot = {
      paths: ['/app/assets', '/app/users'],
      interactions: [
        { kind: 'click', count: 3 },
        { kind: 'fill', count: 1 },
      ],
      goals: [
        { id: 'g1', text: '打开新增对话框', done: true },
        { id: 'g2', text: '空值提交看是否被拒', done: false },
        { id: 'g3', text: '越权访问他人资产', done: false },
      ],
      updatedAt: new Date().toISOString(),
    };

    const digest = coverageDigest(snapshot);
    expect(digest).toContain('页面 2 个');
    expect(digest).toContain('交互 4 次');
    expect(digest).toContain('子目标 1/3');
    expect(digest).toContain('g2 空值提交看是否被拒');
    // At most 3 unfinished items are named (beyond that only a count is given, no full listing — the digest is fed back with every observe round and burns tokens).
    const many = coverageDigest({ ...snapshot, goals: Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, text: `目标${i}`, done: false })) });
    expect(many).toContain('（另 3 条）');
    // With no subgoals, subgoals are not mentioned (a narrow charter should not be padded with filler).
    expect(coverageDigest({ ...snapshot, goals: [] })).not.toContain('子目标');
  }, 20000);

  it('D3 错误信号：console/HTTP 采集 + 增量 drain + 封顶 200', async () => {
    const { createErrorSignalCollector } = await import('../src/pi/exploration/observation.js');
    const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
    const page = {
      on: (ev: string, fn: (arg?: unknown) => void) => {
        (handlers[ev] ??= []).push(fn);
      },
      off: () => undefined,
    } as unknown as Page;

    const collector = createErrorSignalCollector(page);
    handlers.console?.[0]?.({ type: () => 'error', text: () => 'Uncaught TypeError' });
    handlers.console?.[0]?.({ type: () => 'warning', text: () => '不该收' });
    handlers.response?.[0]?.({ status: () => 500, url: () => 'http://sut.example.com/api/boom' });

    const drained = collector.drainRendered();
    expect(drained.text).toContain('[console] Uncaught TypeError');
    expect(drained.text).toContain('[http] HTTP 500');
    expect(drained.count).toBe(2);
    // Incremental semantics: draining again after a drain yields empty (observe feedback carries only new signals, no repeat bombardment).
    expect(collector.drainRendered()).toEqual({ text: '', count: 0 });
    expect(collector.all()).toHaveLength(2);

    // Cap: new entries are dropped once past 200.
    for (let i = 0; i < 260; i += 1) handlers.console?.[0]?.({ type: () => 'error', text: () => `e${i}` });
    expect(collector.all().length).toBeLessThanOrEqual(200);
    collector.close();
  }, 20000);

  it('A1 证据帧：finding 落库带 evidence_frame、重复条目去重、落库成功后留痕片段清空', async () => {
    const sessionId = await insertSession();
    const fake = makeFakePage();
    let trail = [
      { type: 'navigate', target: 'http://sut.example.com/app', ok: true },
      { type: 'click', target: '#del', ok: true },
    ];
    const store = findingsMod.createFindingStore({
      sessionId,
      getPage: () => fake.page,
      getTrailSince: () => trail,
      resetTrailSince: () => {
        trail = [];
      },
      sessionStepsLength: () => 7,
      onPersist: async () => undefined,
    });

    const first = await store.report({ title: '删除后列表未刷新', description: '预期：删除后列表少一行；实际：仍显示旧数据', severity: 'P1' });
    expect(first.ok).toBe(true);
    expect(first.order).toBe(1);
    expect(store.savedCount).toBe(1);
    // After a successful persist, the trail segment "since the previous finding" is cleared.
    expect(trail).toHaveLength(0);

    const row = await pool.query(
      `SELECT title, severity, status, actions_trail, evidence_frame, screenshot_path FROM exploration_findings WHERE session_id=$1`,
      [sessionId],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]!.title).toBe('删除后列表未刷新');
    expect(row.rows[0]!.severity).toBe('P1');
    // Status stays pending before judge/human review (the platform does not change it).
    expect(row.rows[0]!.status).toBe('pending');
    const frame = row.rows[0]!.evidence_frame as { trailIndex: number; url: string };
    expect(frame.trailIndex).toBe(7);
    expect(frame.url).toContain('sut.example.com');
    const actionsTrail = row.rows[0]!.actions_trail as Array<{ type: string }>;
    expect(actionsTrail.map((t) => t.type)).toEqual(['navigate', 'click']);

    // Duplicate entry (near-synonym dedupe) → not persisted, savedCount unchanged.
    const dup = await store.report({ title: '删除后列表未刷新', description: '同一缺陷换个说法' });
    expect(dup.ok).toBe(false);
    expect(store.savedCount).toBe(1);

    // Missing title/description → rejected by shape tolerance.
    const bad = await store.report({});
    expect(bad.ok).toBe(false);
  }, 30000);

  it('验证闸：缺 verification 块 → 拒收不落库（也不记排除账本）', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const noteExcluded = vi.fn(() => 1);
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded,
      onFinish: () => undefined,
    });

    const r = await tool.execute('c1', { title: '列表排序失效', description: '预期倒序实际乱序' } as never);
    expect(r.isError).toBe(true);
    // toolErr: the actionable rejection reason lives in details.summary (content carries the checklist).
    expect(JSON.stringify(r)).toContain('缺少验证记录');
    expect(report).not.toHaveBeenCalled();
    expect(noteExcluded).not.toHaveBeenCalled();
  }, 20000);

  it('验证闸：reproduced=false → 自动记排除账本 + 拒收（候选永不落库）', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const noteExcluded = vi.fn(() => 1);
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded,
      onFinish: () => undefined,
    });

    const r = await tool.execute('c2', {
      title: '导出按钮无反应',
      description: '疑似事件未绑定',
      verification: {
        reproduced: false,
        category: 'code',
        expected: '触发导出',
        actual: '复现两次均无反应',
        confidence: 'low',
      },
    } as never);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('排除账本');
    expect(noteExcluded).toHaveBeenCalledTimes(1);
    expect((noteExcluded.mock.calls[0]![0] as Array<{ claim: string }>)[0]!.claim).toContain('导出按钮无反应');
    expect(report).not.toHaveBeenCalled();
  }, 20000);

  it('验证闸：category=misoperation（reproduced=true）→ 自动记排除账本 + 拒收不落库', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const noteExcluded = vi.fn(() => 1);
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded,
      onFinish: () => undefined,
    });

    const r = await tool.execute('c3', {
      title: '搜索框无反应',
      description: '疑似事件未绑定',
      verification: {
        reproduced: true,
        category: 'misoperation',
        expected: '在搜索框输入关键字后回车',
        actual: '输在了用户名框，搜索未触发',
        evidence: ['页面行为正常，目标元素选错'],
        confidence: 'high',
      },
    } as never);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('误操作');
    // Ledger entry carries the misoperation prefix + expected/actual root cause; the candidate never lands in findings.
    expect(noteExcluded).toHaveBeenCalledTimes(1);
    const ledger = (noteExcluded.mock.calls[0]![0] as Array<{ claim: string; evidence: string }>)[0]!;
    expect(ledger.claim).toContain('误操作候选：');
    expect(ledger.claim).toContain('搜索框无反应');
    expect(ledger.evidence).toContain('根因：测试误操作');
    expect(report).not.toHaveBeenCalled();
  }, 20000);

  it('验证闸：验证通过 → 落库带 verification 元数据（环境配置类同样落库；词表外类别/置信度降级不丢条）', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const sessionId = await insertSession();
    const fake = makeFakePage();
    const store = findingsMod.createFindingStore({
      sessionId,
      getPage: () => fake.page,
      getTrailSince: () => [],
      resetTrailSince: () => undefined,
      sessionStepsLength: () => 3,
      onPersist: async () => undefined,
    });
    const noteExcluded = vi.fn(() => 1);
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: store,
      noteExcluded,
      onFinish: () => undefined,
    });

    const r1 = await tool.execute('c1', {
      title: '监控服务不可达导致列表加载失败',
      description: '预期列表正常渲染；实际接口 503',
      verification: {
        reproduced: true,
        category: 'environment',
        expected: '列表加载成功',
        actual: '监控服务 503，列表空白',
        evidence: ['GET /api/monitor → 503', '健康检查端点无响应'],
        confidence: 'high',
      },
    } as never);
    expect(r1.isError).toBeFalsy();

    const r2 = await tool.execute('c2', {
      title: '空值提交被静默接受',
      description: '预期必填校验；实际直接入库',
      verification: {
        reproduced: true,
        category: 'weird',
        expected: '提交被拒',
        actual: '空值入库',
        confidence: 'extreme',
      },
    } as never);
    expect(r2.isError).toBeFalsy();

    const row = await pool.query(
      `SELECT title, verification FROM exploration_findings WHERE session_id=$1 ORDER BY "order"`,
      [sessionId],
    );
    expect(row.rows).toHaveLength(2);
    const v1 = row.rows[0]!.verification as Record<string, unknown>;
    expect(v1.category).toBe('environment');
    expect(v1.expected).toBe('列表加载成功');
    expect(v1.actual).toBe('监控服务 503，列表空白');
    expect(v1.evidence).toEqual(['GET /api/monitor → 503', '健康检查端点无响应']);
    expect(v1.confidence).toBe('high');
    expect(typeof v1.reproducedAt).toBe('string');
    // Out-of-vocabulary degrades (other/medium), the entry itself is never dropped — the gate filters unverified, never whole categories.
    const v2 = row.rows[1]!.verification as Record<string, unknown>;
    expect(v2.category).toBe('other');
    expect(v2.confidence).toBe('medium');
    expect(noteExcluded).not.toHaveBeenCalled();
  }, 30000);

  it('trailStepOf：动作留痕形状对齐 legacy 词表（sql/repo/press/wait/fill 原值）', async () => {
    const { trailStepOf } = await import('../src/pi/browser-tools/trail.js');
    expect(trailStepOf('navigate', { url: 'http://x/a' })).toEqual({ type: 'navigate', target: 'http://x/a', ok: true });
    expect(trailStepOf('fill', { target: '#u', value: '__ITEST_USERNAME__' })).toEqual({
      type: 'fill',
      target: '#u',
      value: '__ITEST_USERNAME__',
      ok: true,
    });
    expect(trailStepOf('press', { key: 'Enter' })).toEqual({ type: 'press', target: 'Enter', key: 'Enter', ok: true });
    expect(trailStepOf('wait', { ms: 1500 })).toEqual({ type: 'wait', target: '1500', ms: 1500, ok: true });
    expect(trailStepOf('sql_probe', { query: 'SELECT  1\nFROM t' })).toEqual({
      type: 'sql',
      target: 'SELECT 1 FROM t',
      ok: true,
    });
    expect(trailStepOf('repo_read', { op: 'ls' })).toEqual({ type: 'repo', target: 'ls', ok: true });
    expect(trailStepOf('repo_read', { op: 'grep', pattern: 'useAuth' })).toEqual({
      type: 'repo',
      target: 'grep useAuth',
      ok: true,
    });
    expect(trailStepOf('click', { target: '#x' })).toEqual({ type: 'click', target: '#x', ok: true });
  }, 20000);
});

describe('aria-ref 友好标签（targetLabel → 留痕 label）', () => {
  it('click aria-ref → details.targetLabel 带中文角色+可见名；CSS target 不产生 label', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      locatorEvaluateResult: { tag: 'button', text: '保存', placeholder: '', value: '', ariaLabel: '' },
    });
    const tool = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('c1', { target: 'aria-ref=e7' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('按钮「保存」');

    const css = await tool.execute('c2', { target: '#save-btn' });
    expect(css.isError).toBeFalsy();
    expect((css.details as { targetLabel?: string }).targetLabel).toBeUndefined();
  }, 20000);

  it('aria-label 优先于可见文本；点击失败（stale ref 超时）也带上 label', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const stale = makeFakePage({
      locatorEvaluateResult: { tag: 'button', text: '旧文案', placeholder: '', value: '', ariaLabel: '导出报表' },
      clickError: new Error('Timeout 5000ms exceeded waiting for locator("aria-ref=e99")'),
    });
    const tool = createClickTool({ page: stale.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r = await tool.execute('c1', { target: 'aria-ref=e99' });
    expect(r.isError).toBe(true);
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('按钮「导出报表」');
  }, 20000);

  it('fill aria-ref → placeholder 命中输入框角色标签；非 aria target 不查元素', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      inputValue: 'wy',
      locatorEvaluateResult: { tag: 'input', text: '', placeholder: '用户名', ariaLabel: '' },
    });
    const fill = createFillTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r = await fill.execute('f1', { target: 'aria-ref=e5', value: 'wy' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('输入框「用户名」');

    const css = makeFakePage({ inputValue: 'wy' });
    const fill2 = createFillTool({ page: css.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r2 = await fill2.execute('f2', { target: '#user', value: 'wy' });
    expect(r2.isError).toBeFalsy();
    expect((r2.details as { targetLabel?: string }).targetLabel).toBeUndefined();
  }, 20000);

  it('input type 决定角色词：checkbox → 复选框；关联 <label> 文本优先于 placeholder（升格 role 定位器拿真名）', async () => {
    const { createClickTool, createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const cb = makeFakePage({
      locatorEvaluateResult: {
        tag: 'input',
        inputType: 'checkbox',
        gateText: '',
        text: '',
        ariaLabel: '',
        labelText: '同意条款',
        placeholder: '',
        value: 'on',
      },
    });
    const click = createClickTool({ page: cb.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r = await click.execute('c1', { target: 'aria-ref=e3' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('复选框「同意条款」');

    const lab = makeFakePage({
      inputValue: 'wy',
      locatorEvaluateResult: {
        tag: 'input',
        inputType: 'text',
        gateText: '',
        text: '',
        ariaLabel: '',
        labelText: '资产名称',
        placeholder: '请输入名称',
        value: '',
      },
    });
    const fill = createFillTool({ page: lab.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r2 = await fill.execute('f1', { target: 'aria-ref=e4', value: 'wy' });
    expect(r2.isError).toBeFalsy();
    expect((r2.details as { targetLabel?: string }).targetLabel).toBe('输入框「资产名称」');
  }, 20000);

  it('select 无 aria-label/关联 label → 裸 下拉框（不拿 option 文本拼接当名字，升格才编译不出垃圾 name）', async () => {
    const { createSelectTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      locatorEvaluateResult: { tag: 'select', text: '待审核 已驳回 已通过', ariaLabel: '' },
    });
    const tool = createSelectTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r = await tool.execute('s1', { target: 'aria-ref=e9', value: '待审核' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('下拉框');
  }, 20000);

  it('role locator 执行验证：唯一命中（count=1）→ details.validatedRoleLocator；歧义（count=2）只留 label', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const info = { tag: 'button', text: '保存', placeholder: '', value: '', ariaLabel: '', labelText: '' };

    const unique = makeFakePage({ locatorEvaluateResult: info, roleLocatorCount: 1 });
    const t1 = createClickTool({ page: unique.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r1 = await t1.execute('c1', { target: 'aria-ref=e1' });
    expect(r1.isError).toBeFalsy();
    expect((r1.details as { validatedRoleLocator?: string }).validatedRoleLocator).toBe('button[name="保存"]');
    // The probe must be the exact call shape the replay resolver uses (getByRole with the derived name).
    expect(unique.calls.roleQueries).toEqual([{ role: 'button', name: '保存' }]);

    const ambiguous = makeFakePage({ locatorEvaluateResult: info, roleLocatorCount: 2 });
    const t2 = createClickTool({ page: ambiguous.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r2 = await t2.execute('c2', { target: 'aria-ref=e2' });
    expect(r2.isError).toBeFalsy();
    expect((r2.details as { validatedRoleLocator?: string }).validatedRoleLocator).toBeUndefined();
    expect((r2.details as { targetLabel?: string }).targetLabel).toBe('按钮「保存」');
  }, 20000);

  it('frame 前缀 ref（f1e32）跳过验证：getByRole 只看主 frame，主 frame 唯一证明不了 frame 内元素', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      locatorEvaluateResult: { tag: 'button', text: '保存', placeholder: '', value: '', ariaLabel: '', labelText: '' },
      roleLocatorCount: 1,
    });
    const tool = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r = await tool.execute('c1', { target: 'aria-ref=f1e32' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { targetLabel?: string }).targetLabel).toBe('按钮「保存」');
    expect((r.details as { validatedRoleLocator?: string }).validatedRoleLocator).toBeUndefined();
    expect(fake.calls.roleQueries).toHaveLength(0);
  }, 20000);

  it('fill aria-ref → 验证走通（textbox 角色）；getByRole 抛错 → 静默无验证（label 不丢）', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const info = { tag: 'input', inputType: 'text', gateText: '', text: '', ariaLabel: '', labelText: '用户名', placeholder: '', value: '' };

    const ok = makeFakePage({ locatorEvaluateResult: info, inputValue: 'wy', roleLocatorCount: 1 });
    const fill1 = createFillTool({ page: ok.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r1 = await fill1.execute('f1', { target: 'aria-ref=e5', value: 'wy' });
    expect(r1.isError).toBeFalsy();
    expect((r1.details as { validatedRoleLocator?: string }).validatedRoleLocator).toBe('textbox[name="用户名"]');

    const boom = makeFakePage({ locatorEvaluateResult: info, inputValue: 'wy', roleLocatorCount: new Error('probe boom') });
    const fill2 = createFillTool({ page: boom.page, vision: true, scopeOrigins: ['http://sut.example.com'] });
    const r2 = await fill2.execute('f2', { target: 'aria-ref=e5', value: 'wy' });
    expect(r2.isError).toBeFalsy();
    expect((r2.details as { targetLabel?: string }).targetLabel).toBe('输入框「用户名」');
    expect((r2.details as { validatedRoleLocator?: string }).validatedRoleLocator).toBeUndefined();
  }, 20000);
});

describe('observe 语义树 + aria-ref 直点', () => {
  it('observe 返回语义树段：含 [ref=eN] 与 aria-ref 用法提示', async () => {
    const { createObserveTool } = await import('../src/pi/browser-tools/observe.js');
    const fake = makeFakePage({
      evaluateResult: [],
      ariaSnapshotResult: '- banner\n  - button "保存" [ref=e7]\n- main\n  - textbox "用户名" [ref=e5]',
    });
    const tool = createObserveTool({ page: fake.page, vision: false, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('o1', {});
    expect(r.isError).toBeFalsy();
    const text = JSON.stringify(r.content);
    expect(text).toContain('页面语义树');
    expect(text).toContain('[ref=e7]');
    expect(text).toContain('aria-ref=eN');
    expect(text).toContain('仅最近一次 observe 的 ref 有效');
  }, 20000);

  it('语义树超长 → 6000 字符截断 + 截断标记', async () => {
    const { createObserveTool } = await import('../src/pi/browser-tools/observe.js');
    const fake = makeFakePage({ evaluateResult: [], ariaSnapshotResult: 'x'.repeat(7000) });
    const tool = createObserveTool({ page: fake.page, vision: false, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('o1', {});
    expect(r.isError).toBeFalsy();
    const text = JSON.stringify(r.content);
    expect(text).toContain('语义树超长已截断');
    expect(text.length).toBeLessThan(7000 + 2000);
  }, 20000);

  it('ariaSnapshot 抛错 → 工具仍成功，无语义树段（镜像 dumpElements 降级）', async () => {
    const { createObserveTool } = await import('../src/pi/browser-tools/observe.js');
    const fake = makeFakePage({ evaluateResult: [], ariaSnapshotResult: new Error('snapshot boom') });
    const tool = createObserveTool({ page: fake.page, vision: false, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('o1', {});
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).not.toContain('页面语义树');
  }, 20000);

  it('click target=aria-ref=e12 → 脆弱闸放行，selector 直通 page.locator', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage();
    const tool = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('c1', { target: 'aria-ref=e12' });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).not.toContain('脆弱');
    expect(fake.calls.clicks).toEqual(['aria-ref=e12']);
  }, 20000);

  it('fill target=aria-ref=e5 → 全流程走通（占位符替换/回读不受影响）', async () => {
    const { createFillTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({ inputValue: 'wy' });
    const tool = createFillTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      valueSub: (v) => (v === '__ITEST_USERNAME__' ? 'wy' : v),
    });

    const r = await tool.execute('f1', { target: 'aria-ref=e5', value: '__ITEST_USERNAME__' });
    expect(r.isError).toBeFalsy();
    expect(fake.calls.typed).toEqual(['wy']);
    expect(JSON.stringify(r.content)).toContain('占位符已替换');
  }, 20000);

  it('stale ref（点击超时）→ isError + 文案引导重新 observe', async () => {
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const fake = makeFakePage({
      clickError: new Error('Timeout 5000ms exceeded waiting for locator("aria-ref=e99")'),
    });
    const tool = createClickTool({ page: fake.page, vision: true, scopeOrigins: ['http://sut.example.com'] });

    const r = await tool.execute('c1', { target: 'aria-ref=e99' });
    expect(r.isError).toBe(true);
    const text = JSON.stringify(r.content);
    expect(text).toContain('aria-ref=e99');
    expect(text).toContain('先 observe');
  }, 20000);
});

describe('report_finding 证据闸（fix 4）', () => {
  /** The session action ledger the model cites (ordinal → what the action actually did). */
  const ledger = [
    { index: 0, type: 'click', target: '.val', effect: 'opened_tab' as const, ok: true },
    { index: 1, type: 'click', target: '#save', effect: 'none' as const, ok: true },
  ];

  it('「无响应」结论不给出证据动作编号 → 拒收（无法机械核对）', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded: vi.fn(() => 1),
      onFinish: () => undefined,
      actions: () => ledger,
    });

    const r = await tool.execute('c1', {
      title: '通报总数卡片点击无响应',
      description: '点击后页面没有任何变化',
      verification: {
        reproduced: true,
        category: 'code',
        expected: '打开通报明细页',
        actual: '点击后页面无变化',
        confidence: 'high',
        noResponse: true,
      },
    } as never);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('evidenceActionIndex');
    expect(report).not.toHaveBeenCalled();
  }, 20000);

  it('「无响应」结论引用的动作实际开出了标签页 → 拒收（与平台记录矛盾）', async () => {
    // prod228 2026-12-01: the SUT opened a new tab on click while the current page stayed byte-identical;
    // the model read the unchanged page as "the click did nothing" and filed a false-positive defect.
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded: vi.fn(() => 1),
      onFinish: () => undefined,
      actions: () => ledger,
    });

    const r = await tool.execute('c2', {
      title: '通报总数卡片点击无响应',
      description: '点击后页面没有任何变化',
      verification: {
        reproduced: true,
        category: 'code',
        expected: '打开通报明细页',
        actual: '点击后页面无变化',
        evidence: ['当前页面元素数量不变'],
        confidence: 'high',
        noResponse: true,
        evidenceActionIndex: 0,
      },
    } as never);
    expect(r.isError).toBe(true);
    const text = JSON.stringify(r);
    expect(text).toContain('与平台的动作记录矛盾');
    expect(text).toContain('switch_tab');
    expect(report).not.toHaveBeenCalled();
  }, 20000);

  it('引用的动作编号不存在 → 拒收（编号必须来自 observe 的最近动作清单）', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded: vi.fn(() => 1),
      onFinish: () => undefined,
      actions: () => ledger,
    });

    const r = await tool.execute('c3', {
      title: '保存按钮无响应',
      description: '点击保存后无反应',
      verification: {
        reproduced: true,
        category: 'code',
        expected: '保存成功',
        actual: '点击后无任何变化',
        confidence: 'medium',
        noResponse: true,
        evidenceActionIndex: 99,
      },
    } as never);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('99');
    expect(report).not.toHaveBeenCalled();
  }, 20000);

  it('「无响应」结论与记录一致（效果=none）→ 落库，并留证被引用的动作', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const sessionId = await insertSession();
    const fake = makeFakePage();
    const store = findingsMod.createFindingStore({
      sessionId,
      getPage: () => fake.page,
      getTrailSince: () => [],
      resetTrailSince: () => undefined,
      sessionStepsLength: () => 2,
      onPersist: async () => undefined,
    });
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: store,
      noteExcluded: vi.fn(() => 1),
      onFinish: () => undefined,
      actions: () => ledger,
    });

    const r = await tool.execute('c4', {
      title: '保存按钮无响应',
      description: '点击保存后页面无任何变化，也没有新标签页',
      verification: {
        reproduced: true,
        category: 'code',
        expected: '保存成功并有提示',
        actual: '点击后无任何变化',
        evidence: ['重新点击两次均无变化'],
        confidence: 'medium',
        noResponse: true,
        evidenceActionIndex: 1,
      },
    } as never);
    expect(r.isError).toBeFalsy();

    const row = await pool.query(`SELECT verification FROM exploration_findings WHERE session_id=$1`, [sessionId]);
    expect(row.rows).toHaveLength(1);
    const v = row.rows[0]!.verification as Record<string, unknown>;
    expect(v.noResponse).toBe(true);
    expect(v.evidenceAction).toMatchObject({ index: 1, type: 'click', target: '#save', effect: 'none' });
  }, 30000);

  it('非「无响应」结论（noResponse=false）→ 落库，不需要动作编号', async () => {
    const { createReportFindingTool } = await import('../src/pi/exploration/tools/finding.js');
    const fake = makeFakePage();
    const report = vi.fn(async () => ({ ok: true, order: 1, message: 'ok' }));
    const tool = createReportFindingTool({
      page: fake.page,
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      findings: { report, savedCount: 0, modelReported: 0 },
      noteExcluded: vi.fn(() => 1),
      onFinish: () => undefined,
      actions: () => ledger,
    });

    const r = await tool.execute('c5', {
      title: '列表接口返回 500',
      description: '预期列表正常渲染；实际接口 500，列表空白',
      verification: {
        reproduced: true,
        category: 'environment',
        expected: '列表加载成功',
        actual: '接口 500，列表空白',
        confidence: 'high',
        noResponse: false,
      },
    } as never);
    expect(r.isError).toBeFalsy();
    expect(report).toHaveBeenCalledTimes(1);
  }, 20000);
});
