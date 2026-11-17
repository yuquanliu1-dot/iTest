import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DesktopEngine } from '../src/execute/desktopEngine.js';
import { EngineUnavailable, type EngineInput } from '../src/execute/engine.js';

/**
 * Engine-level tests for the desktop path: DesktopEngine is driven with a stubbed playwright
 * (connectOverCDP) and a stubbed step executor. The device object is resolved by the caller
 * (runCase) and handed in as `input.desktop` — the engine never looks it up itself. The step
 * machinery itself (cdp.ts) is covered by execute-cdp.test.ts; here we pin the engine's own
 * contract: the prepare-time validation gates (missing / disabled / tokenless device object),
 * the not-prepared guard, and the CDP connect failure.
 */

const { connectOverCDPMock, executeCaseInBrowserMock } = vi.hoisted(() => ({
  connectOverCDPMock: vi.fn(),
  executeCaseInBrowserMock: vi.fn(),
}));

vi.mock('playwright-core', () => ({
  chromium: { connectOverCDP: connectOverCDPMock },
}));

// The step executor is a pass-through of already-validated inputs; stubbing it keeps these
// tests on the engine's own failure paths instead of the browser machinery.
vi.mock('../src/execute/cdp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/execute/cdp.js')>();
  return { ...actual, executeCaseInBrowser: executeCaseInBrowserMock };
});

/** The resolved desktop device object the caller hands to the engine. */
const desktopBase = {
  label: 'Local Electron',
  host: '127.0.0.1',
  port: 9222,
  token: 'tok',
  enabled: true,
  isDefault: false,
};

function buildEngineInput(overrides: Partial<EngineInput> = {}): EngineInput {
  return {
    caseId: 'case-1',
    caseTitle: 'desktop case',
    caseUrl: null,
    expectedOutcome: null,
    steps: [],
    initialVars: {},
    sensitiveVarKeys: [],
    reportId: 'rep-1',
    projectId: 'proj-1',
    incognito: false,
    desktop: { ...desktopBase },
    ...overrides,
  };
}

/** A stub browser shaped like the CDP connection the engine opens: one context, one page. */
function makeStubBrowser() {
  const page = { url: vi.fn(() => 'http://app.local/index.html') };
  const context = { pages: vi.fn(() => [page]) };
  const browser = { contexts: vi.fn(() => [context]), close: vi.fn().mockResolvedValue(undefined) };
  return { browser, context, page };
}

beforeEach(() => {
  connectOverCDPMock.mockReset();
  executeCaseInBrowserMock.mockReset();
  executeCaseInBrowserMock.mockResolvedValue([]);
});

describe('DesktopEngine.prepare', () => {
  it('a missing desktop device object is EngineUnavailable', async () => {
    const engine = new DesktopEngine();
    await expect(engine.prepare(buildEngineInput({ desktop: undefined }))).rejects.toThrow(EngineUnavailable);
    await expect(engine.prepare(buildEngineInput({ desktop: undefined }))).rejects.toThrow(
      /missing desktop device configuration/,
    );
  });

  it('a disabled desktop device object is EngineUnavailable naming the label', async () => {
    const engine = new DesktopEngine();
    await expect(
      engine.prepare(buildEngineInput({ desktop: { ...desktopBase, enabled: false } })),
    ).rejects.toThrow(/desktop device Local Electron is disabled/);
  });

  it('a desktop device object without an auth token is EngineUnavailable naming the label', async () => {
    const engine = new DesktopEngine();
    await expect(
      engine.prepare(buildEngineInput({ desktop: { ...desktopBase, token: '' } })),
    ).rejects.toThrow(/desktop device Local Electron has no auth token/);
  });
});

describe('DesktopEngine.execute', () => {
  it('execute without prepare is EngineUnavailable', async () => {
    const engine = new DesktopEngine();
    await expect(engine.execute(buildEngineInput())).rejects.toThrow(/not prepared/);
    expect(connectOverCDPMock).not.toHaveBeenCalled();
  });

  it('a CDP connect failure is EngineUnavailable naming the device and the endpoint', async () => {
    connectOverCDPMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const engine = new DesktopEngine();
    const input = buildEngineInput();
    await engine.prepare(input);
    await expect(engine.execute(input)).rejects.toThrow(
      /cannot connect to desktop device Local Electron \(127\.0\.0\.1:9222\): ECONNREFUSED/,
    );
  });

  it('connects over CDP with the bearer token and drives the app window', async () => {
    const { browser, page } = makeStubBrowser();
    connectOverCDPMock.mockResolvedValue(browser);
    const engine = new DesktopEngine();
    const input = buildEngineInput();
    await engine.prepare(input);
    const results = await engine.execute(input);
    expect(connectOverCDPMock).toHaveBeenCalledWith(
      'http://127.0.0.1:9222',
      // noDefaults matters: Electron's CDP lacks browser-context management, so playwright's default
      // overrides (Browser.setDownloadBehavior + browserContextId) fail the whole connect.
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' }, noDefaults: true }),
    );
    // The desktop path adopts the app's already-open window instead of creating a page.
    expect(executeCaseInBrowserMock).toHaveBeenCalledTimes(1);
    expect(executeCaseInBrowserMock.mock.calls[0]![10]).toBe(page);
    expect(results).toEqual([]);
    // Disconnect-only: the remote app keeps running, the client just drops the transport.
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('an app without an open window is EngineUnavailable', async () => {
    const context = { pages: vi.fn(() => []) };
    const browser = { contexts: vi.fn(() => [context]), close: vi.fn().mockResolvedValue(undefined) };
    connectOverCDPMock.mockResolvedValue(browser);
    const engine = new DesktopEngine();
    const input = buildEngineInput();
    await engine.prepare(input);
    await expect(engine.execute(input)).rejects.toThrow(/no open window to drive/);
  });
});

describe('DesktopEngine.release', () => {
  it('release is a no-op (the relay connection lives inside execute)', async () => {
    const engine = new DesktopEngine();
    await expect(engine.release(buildEngineInput())).resolves.toBeUndefined();
  });
});
