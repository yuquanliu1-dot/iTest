/**
 * Space native toolset assembly tests (assistant case authoring, T4):
 * - the 16-tool name set: 11 browser action/observation tools + http_probe + sql_probe +
 *   collect_case_steps + authorize_destructive + attach_desktop;
 * - every wrapped tool lazy-bootstraps the per-thread browser (ensureAssistantBrowser with the
 *   SAME deps object) and records a trail entry with the fields trailToCaseSteps consumes
 *   (ok / label / validatedRoleLocator);
 * - collect_case_steps mechanically compiles the preset trail (instruction + compiled JSON)
 *   and rejects an empty trail;
 * - authorize_destructive gates on confirm:true.
 *
 * assistantBrowser is mocked (no real env/browser); sqlProbe is mocked in the assembly suite
 * (no DB touched) — the real tool's lazy-env rejection paths are unit-tested below via importActual.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Page } from 'playwright-core';
import type { SpaceToolsContext } from '../src/pi/space/tools/context.js';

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

vi.mock('../src/pi/browser-tools/sqlProbe.js', () => ({
  createSqlProbeTool: vi.fn(() => ({
    name: 'sql_probe',
    label: 'sql_probe',
    description: 'stub',
    parameters: {},
    execute: async () => ({ content: [{ type: 'text', text: 'stub' }] }),
  })),
}));

import {
  ensureAssistantBrowser,
  noteTrail,
  trailSnapshot,
  setDestructiveAllowed,
  attachDesktopChannel,
} from '../src/pi/space/assistantBrowser.js';
import { buildSpaceNativeTools } from '../src/pi/space/nativeTools.js';

const EXPECTED_NAMES = [
  'navigate', 'click', 'fill', 'press', 'select', 'scroll', 'back', 'wait',
  'observe', 'screenshot', 'read_text',
  'http_probe', 'sql_probe', 'collect_case_steps', 'authorize_destructive',
  'attach_desktop',
];

/** Fake page with only what the wrapped tools under test actually call (navigate path). */
function makeFakePage(url: string): Page {
  const page = {
    url: () => url,
    goto: async () => undefined,
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    context: () => ({ cookies: async () => [] as Array<{ name: string; value: string }> }),
  };
  return page as unknown as Page;
}

function makeCtx(): SpaceToolsContext {
  return {
    threadId: 't-1',
    versionId: 'v-1',
    projectId: 'p-1',
    repo: { cwd: null, issue: null, noRepo: true },
    emit: () => undefined,
    createdByUserId: null,
    manager: true,
  };
}

/** Real-contract ensure: bootstrap fills the captured deps object in place (page + scope whitelist). */
function mockEnsure(page: Page): void {
  vi.mocked(ensureAssistantBrowser).mockImplementation(async (_ctx, deps) => {
    if (deps) {
      deps.page = page;
      deps.scopeOrigins = ['http://sut.example.com'];
    }
    return deps as never;
  });
}

const PRESET_TRAIL = [
  { type: 'navigate', target: 'http://sut.example.com/app', ok: true },
  { type: 'fill', target: 'input[name="username"]', value: 'wy', ok: true, label: '输入框「用户名」' },
  { type: 'click', target: 'aria-ref=e12', ok: true, label: '按钮「保存」', validatedRoleLocator: 'button[name="保存"]' },
  { type: 'observe', target: '-', ok: true },
];

describe('buildSpaceNativeTools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(trailSnapshot).mockReturnValue([]);
  });

  it('工具名集合 = 11 个浏览器动作/观察 + http_probe + sql_probe + collect_case_steps + authorize_destructive + attach_desktop', () => {
    const tools = buildSpaceNativeTools(makeCtx());
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_NAMES].sort());
    expect(tools).toHaveLength(16);
  });

  it('包裹的工具先 ensure（同一 deps 对象）再执行，并把 ok/label/validatedRoleLocator 记进留痕', async () => {
    const ctx = makeCtx();
    const page = makeFakePage('http://sut.example.com/app');
    mockEnsure(page);
    const tools = buildSpaceNativeTools(ctx);
    const navigate = tools.find((t) => t.name === 'navigate')!;
    const r = await navigate.execute('c1', { url: 'http://sut.example.com/app' });
    expect(r.isError).toBeFalsy();
    expect(ensureAssistantBrowser).toHaveBeenCalledTimes(1);
    // The captured deps object (2nd arg) is the one bootstrap filled — verified by the mock filling it.
    const capturedDeps = vi.mocked(ensureAssistantBrowser).mock.calls[0]![1] as { page: Page };
    expect(capturedDeps.page).toBe(page);
    expect(noteTrail).toHaveBeenCalledTimes(1);
    const entry = vi.mocked(noteTrail).mock.calls[0]![1] as Record<string, unknown>;
    expect(entry).toMatchObject({ type: 'navigate', target: 'http://sut.example.com/app', ok: true });
  });

  it('collect_case_steps 把真实动作留痕机械编译为 instruction + compiled', async () => {
    vi.mocked(trailSnapshot).mockReturnValue(PRESET_TRAIL);
    const tools = buildSpaceNativeTools(makeCtx());
    const collect = tools.find((t) => t.name === 'collect_case_steps')!;
    const r = await collect.execute('c1', {});
    expect(r.isError).toBeFalsy();
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toContain('点击 按钮「保存」');
    expect(text).toContain('"kind":"click"');
    expect(text).toContain('"strategy":"role"');
    expect(text).toContain('"kind":"navigate"');
    expect(trailSnapshot).toHaveBeenCalledWith('t-1');
    // observe is evidence bookkeeping — it must not become a case step (3 actions compiled out of 4 entries).
    expect(text).toContain('3 个用例步骤');
    expect(text).not.toContain('observe');
  });

  it('collect_case_steps 空留痕报错（先真实走通动作再编译）', async () => {
    const tools = buildSpaceNativeTools(makeCtx());
    const collect = tools.find((t) => t.name === 'collect_case_steps')!;
    const r = await collect.execute('c1', {});
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toMatch(/真实|navigate|click/);
  });

  it('authorize_destructive 必须显式 confirm:true 才授权，且落写共享 deps.allowDestructive', async () => {
    const ctx = makeCtx();
    mockEnsure(makeFakePage('http://sut.example.com/app'));
    const tools = buildSpaceNativeTools(ctx);
    // Bootstrap once through any wrapped tool to capture the shared deps object — authorize writes
    // deps.allowDestructive directly (load-bearing when the channel does not exist yet, because
    // setDestructiveAllowed would silently no-op).
    await tools.find((t) => t.name === 'navigate')!.execute('c0', { url: 'http://sut.example.com/app' });
    const deps = vi.mocked(ensureAssistantBrowser).mock.calls[0]![1] as { allowDestructive: boolean };
    expect(deps.allowDestructive).toBe(false);
    const auth = tools.find((t) => t.name === 'authorize_destructive')!;
    const denied = await auth.execute('c1', { confirm: false });
    expect(denied.isError).toBe(true);
    expect(setDestructiveAllowed).not.toHaveBeenCalled();
    expect(deps.allowDestructive).toBe(false);
    const allowed = await auth.execute('c2', { confirm: true });
    expect(allowed.isError).toBeFalsy();
    expect(setDestructiveAllowed).toHaveBeenCalledWith('t-1', true);
    expect(deps.allowDestructive).toBe(true);
  });

  it('http_probe 经 wrap 后也走 ensure（scope 白名单由引导填充后生效）', async () => {
    const ctx = makeCtx();
    mockEnsure(makeFakePage('http://sut.example.com/app'));
    const tools = buildSpaceNativeTools(ctx);
    const probe = tools.find((t) => t.name === 'http_probe')!;
    // Out-of-scope URL → rejected by the gate AFTER ensure filled the whitelist.
    const r = await probe.execute('c1', { url: 'http://10.0.0.9/admin', method: 'GET' });
    expect(r.isError).toBe(true);
    expect(ensureAssistantBrowser).toHaveBeenCalled();
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toMatch(/越界|不在允许范围/);
  });

  it('attach_desktop 未被 wrap：直接调 attachDesktopChannel（不发 web ensure），成功 toolOk', async () => {
    const ctx = makeCtx();
    vi.mocked(attachDesktopChannel).mockResolvedValue('已附着桌面端「Tester」窗口「Main」。');
    const tools = buildSpaceNativeTools(ctx);
    const attach = tools.find((t) => t.name === 'attach_desktop')!;
    const r = await attach.execute('c1', {});
    expect(r.isError).toBeFalsy();
    expect(ensureAssistantBrowser).not.toHaveBeenCalled();
    const [calledCtx, calledDeps, calledLabel] = vi.mocked(attachDesktopChannel).mock.calls[0]! as unknown as [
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
});

describe('wrap 级停止抢占（raceAbort：用户点停止必须立即掐断进行中的工具）', () => {
  it('navigate 执行中 signal abort → 立即以停止文案拒绝，不等浏览器动作自然结束，且不记留痕', async () => {
    const ctx = makeCtx();
    // Browser action that hangs (simulating a slow SPA navigation well past the user's patience).
    const hangingPage = {
      url: () => 'http://sut.example.com/app',
      goto: () => new Promise<void>(() => {}),
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
    } as unknown as Page;
    mockEnsure(hangingPage);
    const tools = buildSpaceNativeTools(ctx);
    const navigate = tools.find((t) => t.name === 'navigate')!;
    const ac = new AbortController();
    const raced = navigate.execute('c1', { url: 'http://sut.example.com/app' }, ac.signal);
    setTimeout(() => ac.abort(), 5);
    await expect(raced).rejects.toThrow('已停止：用户中断了本次操作');
    // The zombie navigation never completed in-turn → nothing may be recorded into the case trail.
    expect(noteTrail).not.toHaveBeenCalled();
  }, 2000);

  it('attach_desktop 附着挂死时 signal abort → 立即拒绝（不等中继 CDP）', async () => {
    vi.mocked(attachDesktopChannel).mockReturnValue(new Promise(() => {}));
    const tools = buildSpaceNativeTools(makeCtx());
    const attach = tools.find((t) => t.name === 'attach_desktop')!;
    const ac = new AbortController();
    const raced = attach.execute('c1', {}, ac.signal);
    setTimeout(() => ac.abort(), 5);
    await expect(raced).rejects.toThrow('已停止：用户中断了本次操作');
  }, 2000);
});

describe('sql_probe lazy env (real tool via importActual — the module mock above covers assembly only)', () => {
  const loadRealCreateSqlProbe = async () =>
    (await vi.importActual<typeof import('../src/pi/browser-tools/sqlProbe.js')>(
      '../src/pi/browser-tools/sqlProbe.js',
    )).createSqlProbeTool;

  /** Minimal SqlProbeEnv stub: nothing is called before the dbs.length check, so the resolvers never run. */
  const minimalEnv = () => ({
    dbs: [] as ReadonlyArray<{ label: string; dialect: string }>,
    resolveDb: () => null,
    resolveDbPool: async () => {
      throw new Error('unreachable');
    },
  });

  it('lazy env 解析为 null → 工具错误提示数据库未配置', async () => {
    const create = await loadRealCreateSqlProbe();
    const tool = create({ env: () => null, dbRefs: [] });
    const r = await tool.execute('c1', { query: 'SELECT 1' });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toContain('数据库');
  });

  it('lazy env.dbs 为空 → 同样拒绝（数据库未配置）', async () => {
    const create = await loadRealCreateSqlProbe();
    const tool = create({ env: minimalEnv, dbRefs: [] });
    const r = await tool.execute('c1', { query: 'SELECT 1' });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toContain('数据库');
  });
});
