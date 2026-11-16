import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MobileEngine } from '../src/execute/mobileEngine.js';
import { EngineUnavailable, type EngineInput } from '../src/execute/engine.js';
import type { AgentDeviceClientSurface } from '../src/execute/agentDeviceClient.js';
import type { Locator } from '@itest/shared';

/**
 * Engine-level tests for the mobile path: MobileEngine is driven with a stub session surface
 * (AgentDeviceClientSurface) and a stubbed device-target resolution. The adapter itself is
 * covered by agent-device-adapter.test.ts; here we pin what the engine hands down — locator
 * arrays (not selector strings), materialized values, no swipe duration, per-run session names,
 * per-step screenshot paths, and the release() close lifecycle.
 */

const { acquireDeviceMock, resolveTargetMock } = vi.hoisted(() => ({
  acquireDeviceMock: vi.fn(),
  resolveTargetMock: vi.fn(),
}));

vi.mock('../src/execute/agentDeviceClient.js', () => ({ acquireDevice: acquireDeviceMock }));
vi.mock('../src/services/deviceTargets.service.js', () => ({ resolveDeviceTarget: resolveTargetMock }));

// visionAssert is a no-op for mobile (page=undefined short-circuits internally); mock it so the
// engine call doesn't pull in real LLM machinery.
vi.mock('../src/execute/visionAssert.js', () => ({
  runCaseVisionAssert: vi.fn().mockResolvedValue(null),
}));

function makeStubClient(): AgentDeviceClientSurface {
  return {
    snapshot: vi.fn().mockResolvedValue({ nodes: [] }),
    tap: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    swipe: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    assertVisible: vi.fn().mockResolvedValue(undefined),
    assertText: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(undefined),
    setAppearance: vi.fn().mockResolvedValue(undefined),
    setNetwork: vi.fn().mockResolvedValue(undefined),
    setLocation: vi.fn().mockResolvedValue(undefined),
    home: vi.fn().mockResolvedValue(undefined),
    appBack: vi.fn().mockResolvedValue(undefined),
    openApp: vi.fn().mockResolvedValue(undefined),
    restartApp: vi.fn().mockResolvedValue(undefined),
    installApp: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

const targetBase = {
  id: 'target-1',
  name: 'Local iPhone',
  mobileOs: 'ios' as const,
  deviceRef: 'iPhone 17 Pro',
  remoteEndpoint: null,
  authToken: null,
  appBundleId: null,
  appPath: null,
  launchArgs: [] as string[],
};

let client: AgentDeviceClientSurface;

function buildEngineInput(overrides: Partial<EngineInput> = {}): EngineInput {
  return {
    caseId: 'case-1',
    caseTitle: 'mobile case',
    caseUrl: null,
    expectedOutcome: null,
    steps: [],
    initialVars: {},
    sensitiveVarKeys: [],
    reportId: 'rep-1',
    projectId: 'proj-1',
    incognito: false,
    appRef: { bundleId: 'com.example.app' },
    deviceTargetId: 'target-1',
    mobileOs: 'ios',
    ...overrides,
  };
}

function step(order: number, action: unknown): EngineInput['steps'][number] {
  return {
    order,
    id: `s${order}`,
    assertion: null,
    delayMs: null,
    tabRef: null,
    componentKind: null,
    sensitive: false,
    instruction: null,
    // compiled is the array of sub-actions; null = compile-missing.
    compiled: action === null ? null : [action],
  };
}

async function makeEngine(input: EngineInput): Promise<MobileEngine> {
  const engine = new MobileEngine();
  await engine.prepare(input);
  return engine;
}

const ID = (value: string): Locator => ({ strategy: 'accessibilityId', value });

beforeEach(() => {
  acquireDeviceMock.mockReset();
  resolveTargetMock.mockReset();
  resolveTargetMock.mockResolvedValue({ ...targetBase });
  client = makeStubClient();
  acquireDeviceMock.mockResolvedValue({ deviceId: 'fake-device', client });
});

describe('MobileEngine.prepare', () => {
  it('missing deviceTargetId or mobileOs is EngineUnavailable', async () => {
    await expect(makeEngine(buildEngineInput({ deviceTargetId: undefined as unknown as string }))).rejects.toThrow(EngineUnavailable);
    await expect(makeEngine(buildEngineInput({ mobileOs: undefined as unknown as 'ios' }))).rejects.toThrow(EngineUnavailable);
  });

  it('missing appRef.bundleId is EngineUnavailable and no session is opened', async () => {
    await expect(makeEngine(buildEngineInput({ appRef: {} }))).rejects.toThrow(/appRef\.bundleId/);
    expect(acquireDeviceMock).not.toHaveBeenCalled();
  });

  it('unknown device target is EngineUnavailable', async () => {
    resolveTargetMock.mockResolvedValue(null);
    await expect(makeEngine(buildEngineInput())).rejects.toThrow(/device target not found/);
    expect(acquireDeviceMock).not.toHaveBeenCalled();
  });

  it('a remote endpoint without an auth token is EngineUnavailable before any session', async () => {
    resolveTargetMock.mockResolvedValue({ ...targetBase, remoteEndpoint: 'http://device-host:4310', authToken: null });
    await expect(makeEngine(buildEngineInput())).rejects.toThrow(/device-host:4310 has no auth token/);
    expect(acquireDeviceMock).not.toHaveBeenCalled();
  });

  it('acquireDevice failure is EngineUnavailable with the cause', async () => {
    acquireDeviceMock.mockRejectedValue(new Error('device is busy'));
    await expect(makeEngine(buildEngineInput())).rejects.toThrow(/agent-device session failed: device is busy/);
  });

  it('opens a per-run session carrying target + remote overrides + cached bundleId', async () => {
    resolveTargetMock.mockResolvedValue({
      ...targetBase,
      remoteEndpoint: 'http://device-host:4310',
      authToken: 'tok',
    });
    await makeEngine(buildEngineInput({
      appRef: { bundleId: 'com.example.app', appPath: '/tmp/app.app', launchArgs: ['-flag'] },
    }));
    expect(acquireDeviceMock).toHaveBeenCalledTimes(1);
    expect(acquireDeviceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mobileOs: 'ios',
        deviceRef: 'iPhone 17 Pro',
        bundleId: 'com.example.app',
        appPath: '/tmp/app.app',
        launchArgs: ['-flag'],
        session: 'itest-mobile-rep-1',
        remoteEndpoint: 'http://device-host:4310',
        authToken: 'tok',
        runId: 'rep-1',
        tenant: 'itest',
      }),
    );
  });
});

describe('MobileEngine.execute dispatch', () => {
  it('tap forwards the locator array and longPress/doubleTap options', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'tap', locator: [ID('loginBtn')], longPressMs: 800 })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(client.tap).toHaveBeenCalledWith([ID('loginBtn')], { longPressMs: 800 });
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('passed');
  });

  it('swipe forwards both locator arrays and never a durationMs', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'swipe', from: [ID('a')], to: [ID('b')], durationMs: 300 })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(client.swipe).toHaveBeenCalledTimes(1);
    expect(client.swipe).toHaveBeenCalledWith([ID('a')], [ID('b')]);
    const arg = client.swipe.mock.calls[0] as unknown[];
    expect(arg).toHaveLength(2);
    expect(results[0]!.status).toBe('passed');
  });

  it('fill passes the locator array and the materialized value', async () => {
    const input = buildEngineInput({
      initialVars: { user: 'alice' },
      steps: [step(1, { kind: 'fill', locator: [ID('phone')], value: '{{user}}' })],
    });
    const engine = await makeEngine(input);
    await engine.execute(input);
    expect(client.fill).toHaveBeenCalledWith([ID('phone')], 'alice');
  });

  it('fill with sensitive=true fails as an unsupported capability', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'fill', locator: [ID('pwd')], value: 'x', sensitive: true })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('MobileUnsupportedCapability');
    expect(client.fill).not.toHaveBeenCalled();
  });

  it('click forwards the locator array', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'click', locator: [ID('ok')] })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(client.click).toHaveBeenCalledWith([ID('ok')]);
    expect(results[0]!.status).toBe('passed');
  });

  it('assertVisible forwards the locator array', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'assertVisible', locator: [ID('ok')] })],
    });
    const engine = await makeEngine(input);
    await engine.execute(input);
    expect(client.assertVisible).toHaveBeenCalledWith([ID('ok')]);
  });

  it('assertText materializes equals and passes the match mode', async () => {
    const input = buildEngineInput({
      initialVars: { role: 'admin' },
      steps: [step(1, { kind: 'assertText', locator: [ID('who')], equals: 'role:{{role}}', match: 'contains' })],
    });
    const engine = await makeEngine(input);
    await engine.execute(input);
    expect(client.assertText).toHaveBeenCalledWith([ID('who')], 'role:admin', 'contains');
  });

  it('screenshot step writes an absolute path under the report dir', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'screenshot', name: 'after-login' })],
    });
    const engine = await makeEngine(input);
    await engine.execute(input);
    expect(client.screenshot).toHaveBeenCalledWith(expect.stringMatching(/screenshots[/\\]rep-1[/\\]after-login\.png$/));
    expect((client.screenshot.mock.calls[0] as unknown[])[0]).toMatch(/^[/\\]|^[A-Za-z]:[/\\]/);
  });

  it('settings/actions map 1:1 onto the client surface', async () => {
    const input = buildEngineInput({
      steps: [
        step(1, { kind: 'setNetwork', state: 'airplane' }),
        step(2, { kind: 'setAppearance', mode: 'dark' }),
        step(3, { kind: 'setLocation', latitude: 1.5, longitude: 2.5 }),
        step(4, { kind: 'home' }),
        step(5, { kind: 'appBack' }),
      ],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results.every((r) => r.status === 'passed')).toBe(true);
    expect(client.setNetwork).toHaveBeenCalledWith('airplane');
    expect(client.setAppearance).toHaveBeenCalledWith('dark');
    expect(client.setLocation).toHaveBeenCalledWith(1.5, 2.5);
    expect(client.home).toHaveBeenCalledTimes(1);
    expect(client.appBack).toHaveBeenCalledTimes(1);
  });

  it('appOpen uses the explicit bundleId; appRestart falls back to the cached one', async () => {
    const input = buildEngineInput({
      appRef: { bundleId: 'com.cached.app' },
      steps: [step(1, { kind: 'appOpen', bundleId: 'com.explicit.app' }), step(2, { kind: 'appRestart' })],
    });
    const engine = await makeEngine(input);
    expect(engine.cachedBundleId).toBe('com.cached.app');
    await engine.execute(input);
    expect(client.openApp).toHaveBeenCalledWith('com.explicit.app');
    expect(client.restartApp).toHaveBeenCalledWith('com.cached.app');
  });

  it('an unsupported kind fails the step with MobileUnsupportedCapability and stops the run', async () => {
    const input = buildEngineInput({
      steps: [step(1, { kind: 'select', locator: [ID('s')], values: ['a'] }), step(2, { kind: 'home' })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('MobileUnsupportedCapability');
    expect(results[0]!.error).toContain('select');
    expect(client.home).not.toHaveBeenCalled();
  });

  it('a compile-missing step fails without dispatching and stops the run', async () => {
    const input = buildEngineInput({
      steps: [step(1, null), step(2, { kind: 'home' })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('MobileUnsupportedCapability');
    expect(results[0]!.error).toContain('compile-missing');
    expect(client.home).not.toHaveBeenCalled();
  });

  it('a failed step stops the run and still captures a step screenshot', async () => {
    (client.tap as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('DEVICE_IN_USE'));
    const input = buildEngineInput({
      steps: [step(1, { kind: 'tap', locator: [ID('a')] }), step(2, { kind: 'home' })],
    });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('MobileStepFailed');
    expect(results[0]!.error).toContain('DEVICE_IN_USE');
    expect(client.home).not.toHaveBeenCalled();
    expect(client.screenshot).toHaveBeenCalledWith(expect.stringMatching(/step-1\.png$/));
  });

  it('a passed step carries the served screenshot URL (/screenshots/<reportId>/step-N.png)', async () => {
    const input = buildEngineInput({ steps: [step(3, { kind: 'home' })] });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results[0]!.screenshot).toBe('/screenshots/rep-1/step-3.png');
    // And the artifact path handed to the client was absolute (remote downloads land there).
    const arg = (client.screenshot.mock.calls[0] as unknown[])[0] as string;
    expect(arg.endsWith('step-3.png')).toBe(true);
  });

  it('a screenshot failure does not fail the step', async () => {
    (client.screenshot as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('no space left'));
    const input = buildEngineInput({ steps: [step(1, { kind: 'home' })] });
    const engine = await makeEngine(input);
    const results = await engine.execute(input);
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.screenshot).toBeUndefined();
  });
});

describe('MobileEngine.release', () => {
  it('closes the client session; a close failure is swallowed', async () => {
    const input = buildEngineInput();
    const engine = await makeEngine(input);
    await engine.release(input);
    expect(client.close).toHaveBeenCalledTimes(1);

    (client.close as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('already closed'));
    const engine2 = new MobileEngine();
    await engine2.prepare(buildEngineInput());
    await expect(engine2.release(buildEngineInput())).resolves.toBeUndefined();
  });

  it('release without prepare is a no-op', async () => {
    const engine = new MobileEngine();
    await expect(engine.release(buildEngineInput())).resolves.toBeUndefined();
    expect(client.close).not.toHaveBeenCalled();
  });

  it('execute without prepare is EngineUnavailable', async () => {
    const engine = new MobileEngine();
    await expect(engine.execute(buildEngineInput())).rejects.toThrow(/not prepared/);
  });
});
