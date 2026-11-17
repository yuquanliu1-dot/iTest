import { describe, it, expect, vi, beforeEach } from 'vitest';

const { resolveEnv, registerLiveView, connectOverCDP, launch, pickWindow, pickWindowImpl } = vi.hoisted(() => {
  // Faithful copy of desktopEngine.pickWindow: keeps the test graph isolated from engine.js/cdp.js
  const pickWindowImpl = (context: { pages: () => Array<{ url: () => string }> }) => {
    const pages = context.pages();
    if (pages.length === 0) return null;
    return pages.find((p) => p.url() && p.url() !== 'about:blank') ?? pages[0]!;
  };
  return {
    resolveEnv: vi.fn(),
    registerLiveView: vi.fn(),
    connectOverCDP: vi.fn(),
    launch: vi.fn(),
    pickWindow: vi.fn(pickWindowImpl),
    pickWindowImpl,
  };
});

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
  dropChannel,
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
  beforeEach(async () => {
    vi.resetAllMocks();
    // vitest 2.x mockReset strips vi.fn(impl) implementations — re-arm the faithful pickWindow copy
    pickWindow.mockImplementation(pickWindowImpl as never);
    // The channels Map is module-level state shared across tests; reset it so every test starts clean
    // (all tests use threadId 'th1' — leaked channels would cross-contaminate envOf/trailSnapshot).
    await dropChannel('th1');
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

  it('deps 改写后失败（live view 注册抛错）→ zombie 闸生效：deps.page/desktop 复位、CDP 断开、通道拆除', async () => {
    const ctx = makeCtx();
    const deps = makeDeps();
    const envCtx = makeEnvCtx(makeEntry());
    resolveEnv.mockResolvedValue(envCtx);
    const browser = makeBrowser([makePage('file:///app/index.html')]);
    connectOverCDP.mockResolvedValue(browser);
    registerLiveView.mockImplementation(() => { throw new Error('live boom'); });

    await expect(attachDesktopChannel(ctx, deps)).rejects.toThrow(/live boom/);
    expect(deps.page).toBeNull();
    expect(deps.desktop).toBe(false);
    expect(envOf('th1')).toBeNull();
    expect(browser.close).toHaveBeenCalled();
    expect(envCtx.close).toHaveBeenCalled();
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
