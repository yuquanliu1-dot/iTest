import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit tests for the agent-device SDK boundary (apps/api/src/execute/agentDeviceAdapter.ts).
 * The SDK module itself is mocked: these tests pin the iTest→SDK mapping (snapshot node shape,
 * selector dialect, ref/point action targets, remote overrides, lease lifecycle).
 */

// The adapter caches one shared client per process; the fake below is that client.
const { fakeClient, sdkModule } = vi.hoisted(() => {
  const fakeClient = {
    capture: {
      snapshot: vi.fn(),
      screenshot: vi.fn(),
    },
    devices: {
      list: vi.fn().mockResolvedValue([]),
    },
    interactions: {
      click: vi.fn().mockResolvedValue({}),
      longPress: vi.fn().mockResolvedValue({}),
      fill: vi.fn().mockResolvedValue({}),
      swipe: vi.fn().mockResolvedValue({}),
      is: vi.fn().mockResolvedValue({ ok: true }),
      find: vi.fn().mockResolvedValue({ matches: [] }),
    },
    settings: { update: vi.fn().mockResolvedValue({}) },
    command: { home: vi.fn().mockResolvedValue({}), back: vi.fn().mockResolvedValue({}) },
    apps: { open: vi.fn().mockResolvedValue({}), install: vi.fn().mockResolvedValue({}) },
    sessions: { close: vi.fn().mockResolvedValue({}) },
    leases: {
      allocate: vi.fn().mockResolvedValue({ leaseId: 'lease-1' }),
      heartbeat: vi.fn().mockResolvedValue({}),
      release: vi.fn().mockResolvedValue({ released: true }),
    },
  };
  const sdkModule = {
    createAgentDeviceClient: vi.fn(() => fakeClient),
    isAgentDeviceError: vi.fn(() => false),
    normalizeAgentDeviceError: vi.fn(() => ({ code: 'X', message: 'normalized' })),
    createLocalArtifactAdapter: vi.fn(() => ({})),
  };
  return { fakeClient, sdkModule };
});

vi.mock('agent-device', () => sdkModule);

// ENCRYPTION_KEY is required by the secret-crypto import chain —
// not used here directly, but keep the module graph loadable.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';

import {
  AgentDeviceAdapter,
  selectorFromLocators,
  quoteSelectorValue,
  mapSnapshotNode,
  findNodeByLocators,
  toStepError,
  unsupportedCapability,
  UNSUPPORTED_CAPABILITY,
} from '../src/execute/agentDeviceAdapter.js';
import type { AgentDeviceTargetOptions } from '../src/execute/agentDeviceAdapter.js';
import type { Locator } from '@itest/shared';

const baseOpts: AgentDeviceTargetOptions = {
  session: 'itest-mobile-rep-1',
  platform: 'ios',
  device: 'iPhone 17 Pro',
};

async function makeAdapter(opts: Partial<AgentDeviceTargetOptions> = {}): Promise<AgentDeviceAdapter> {
  return AgentDeviceAdapter.create({ ...baseOpts, ...opts });
}

beforeEach(() => {
  for (const fn of [
    fakeClient.capture.snapshot,
    fakeClient.capture.screenshot,
    fakeClient.devices.list,
    fakeClient.interactions.click,
    fakeClient.interactions.longPress,
    fakeClient.interactions.fill,
    fakeClient.interactions.swipe,
    fakeClient.interactions.is,
    fakeClient.settings.update,
    fakeClient.command.home,
    fakeClient.command.back,
    fakeClient.apps.open,
    fakeClient.apps.install,
    fakeClient.sessions.close,
    fakeClient.leases.allocate,
    fakeClient.leases.heartbeat,
    fakeClient.leases.release,
  ]) {
    fn.mockClear();
  }
});

describe('selector dialect', () => {
  it('joins locator alternatives with || and maps strategies to SDK keys', () => {
    const locators: Locator[] = [
      { strategy: 'accessibilityId', value: 'login_btn' },
      { strategy: 'label', value: '登录' },
      { strategy: 'role', value: 'Button' },
      { strategy: 'text', value: '登录' },
      { strategy: 'testId', value: 'login-btn' },
    ];
    expect(selectorFromLocators(locators)).toBe(
      'id="login_btn"||label="登录"||role="Button"||text="登录"||id="login-btn"',
    );
  });

  it('quotes values with spaces and escapes quotes/backslashes', () => {
    expect(quoteSelectorValue('Sign in now')).toBe('"Sign in now"');
    expect(quoteSelectorValue('say "hi"')).toBe('"say \\"hi\\""');
  });

  it('strategies without a mobile counterpart produce no term; nothing remaining throws', () => {
    expect(() => selectorFromLocators([{ strategy: 'css', value: '#x' }])).toThrowError();
    try {
      selectorFromLocators([{ strategy: 'css', value: '#x' }, { strategy: 'xpath', value: '//a' }]);
      expect.unreachable('css/xpath-only locators must throw');
    } catch (e) {
      expect((e as Error).name).toBe(UNSUPPORTED_CAPABILITY);
    }
  });
});

describe('snapshot node mapping', () => {
  it('maps identifier/label/role/rect/ref and prefers value for text-like nodes', () => {
    expect(
      mapSnapshotNode({
        type: 'TextField',
        identifier: 'phone',
        label: '手机号',
        value: '13800',
        role: 'TextField',
        rect: { x: 10, y: 20, width: 100, height: 30 },
        ref: 'e3',
      }),
    ).toEqual({
      accessibilityId: 'phone',
      label: '手机号',
      role: 'TextField',
      bounds: { x: 10, y: 20, width: 100, height: 30 },
      text: '13800',
      ref: 'e3',
    });
  });

  it('non-text nodes are labelled by label; contentDescription backs the label', () => {
    const n = mapSnapshotNode({ type: 'Button', contentDescription: '提交订单', rect: {} });
    expect(n.label).toBe('提交订单');
    expect(n.text).toBeUndefined();
    expect(n.bounds).toBeUndefined();
  });

  it('findNodeByLocators walks locators in order (OR semantics)', () => {
    const a = mapSnapshotNode({ identifier: 'a', label: 'A', rect: { x: 0, y: 0, width: 1, height: 1 } });
    const b = mapSnapshotNode({ identifier: 'b', label: 'B', rect: { x: 0, y: 5, width: 1, height: 1 } });
    const nodes = [a, b];
    expect(findNodeByLocators(nodes, [
      { strategy: 'accessibilityId', value: 'b' },
      { strategy: 'accessibilityId', value: 'a' },
    ])).toBe(b);
    expect(findNodeByLocators(nodes, [{ strategy: 'text', value: 'A' }])).toBe(a);
    expect(findNodeByLocators(nodes, [{ strategy: 'accessibilityId', value: 'zzz' }])).toBeNull();
  });
});

describe('action targets', () => {
  it('tap uses the snapshot ref when the node has one', async () => {
    fakeClient.capture.snapshot.mockResolvedValueOnce({
      nodes: [{ identifier: 'loginBtn', label: '登录', rect: { x: 0, y: 0, width: 100, height: 40 }, ref: 'e1' }],
    });
    const adapter = await makeAdapter();
    await adapter.tap([{ strategy: 'accessibilityId', value: 'loginBtn' }]);
    expect(fakeClient.interactions.click).toHaveBeenCalledWith(
      expect.objectContaining({ session: 'itest-mobile-rep-1', platform: 'ios', device: 'iPhone 17 Pro', ref: '@e1' }),
    );
    expect(fakeClient.interactions.longPress).not.toHaveBeenCalled();
  });

  it('an already prefixed ref is passed through unchanged', async () => {
    fakeClient.capture.snapshot.mockResolvedValueOnce({
      nodes: [{ identifier: 'loginBtn', rect: { x: 0, y: 0, width: 100, height: 40 }, ref: '@e1~s7' }],
    });
    const adapter = await makeAdapter();
    await adapter.tap([{ strategy: 'accessibilityId', value: 'loginBtn' }]);
    expect(fakeClient.interactions.click).toHaveBeenCalledWith(
      expect.objectContaining({ ref: '@e1~s7' }),
    );
  });

  it('tap falls back to the rect center when there is no ref; longPress maps to longPress()', async () => {
    fakeClient.capture.snapshot.mockResolvedValue({
      nodes: [{ identifier: 'loginBtn', label: '登录', rect: { x: 0, y: 0, width: 100, height: 40 } }],
    });
    const adapter = await makeAdapter();
    await adapter.tap([{ strategy: 'accessibilityId', value: 'loginBtn' }], { longPressMs: 800 });
    expect(fakeClient.interactions.longPress).toHaveBeenCalledWith(
      expect.objectContaining({ x: 50, y: 20, durationMs: 800 }),
    );
    await adapter.tap([{ strategy: 'accessibilityId', value: 'loginBtn' }], { doubleTap: true });
    expect(fakeClient.interactions.click).toHaveBeenLastCalledWith(expect.objectContaining({ x: 50, y: 20, doubleTap: true }));
  });

  it('fill passes the resolved target plus the text', async () => {
    fakeClient.capture.snapshot.mockResolvedValue({
      nodes: [{ identifier: 'phone', rect: { x: 1, y: 2, width: 10, height: 10 }, ref: 'e7' }],
    });
    const adapter = await makeAdapter();
    await adapter.fill([{ strategy: 'accessibilityId', value: 'phone' }], '13800');
    expect(fakeClient.interactions.fill).toHaveBeenCalledWith(expect.objectContaining({ ref: '@e7', text: '13800' }));
  });

  it('swipe resolves both endpoints to points and does not send a duration', async () => {
    fakeClient.capture.snapshot
      .mockResolvedValueOnce({ nodes: [{ identifier: 'a', rect: { x: 0, y: 0, width: 100, height: 40 } }] })
      .mockResolvedValueOnce({ nodes: [{ identifier: 'b', rect: { x: 0, y: 200, width: 100, height: 40 } }] });
    const adapter = await makeAdapter();
    await adapter.swipe(
      [{ strategy: 'accessibilityId', value: 'a' }],
      [{ strategy: 'accessibilityId', value: 'b' }],
    );
    expect(fakeClient.interactions.swipe).toHaveBeenCalledWith(
      expect.objectContaining({ from: { x: 50, y: 20 }, to: { x: 50, y: 220 } }),
    );
    const arg = fakeClient.interactions.swipe.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('durationMs' in arg).toBe(false);
  });

  it('element not found surfaces as a step failure with the locator description', async () => {
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    const adapter = await makeAdapter();
    await expect(adapter.click([{ strategy: 'accessibilityId', value: 'ghost' }])).rejects.toThrow(/element not found/);
  });
});

describe('assertions', () => {
  it('assertVisible issues the visible predicate with the selector expression', async () => {
    const adapter = await makeAdapter();
    await adapter.assertVisible([{ strategy: 'accessibilityId', value: 'ok' }]);
    expect(fakeClient.interactions.is).toHaveBeenCalledWith(
      expect.objectContaining({ predicate: 'visible', selector: 'id="ok"' }),
    );
  });

  it('assertText equals goes through the text predicate', async () => {
    const adapter = await makeAdapter();
    await adapter.assertText([{ strategy: 'label', value: '角色' }], 'admin', 'equals');
    expect(fakeClient.interactions.is).toHaveBeenCalledWith(
      expect.objectContaining({ predicate: 'text', selector: 'label="角色"', value: 'admin' }),
    );
  });

  it('assertText contains/notContains/regex compare the node text locally', async () => {
    fakeClient.capture.snapshot.mockResolvedValue({
      nodes: [{ label: 'role: admin', rect: { x: 0, y: 0, width: 1, height: 1 } }],
    });
    const adapter = await makeAdapter();
    const locators = [{ strategy: 'label' as const, value: 'role: admin' }];
    await adapter.assertText(locators, 'admin', 'contains');
    await adapter.assertText(locators, 'user', 'notContains');
    await adapter.assertText(locators, '^role:', 'regex');
    await expect(adapter.assertText(locators, 'user', 'contains')).rejects.toThrow(/assertText failed/);
  });

  it('snapshot() maps raw nodes onto the iTest shape', async () => {
    fakeClient.capture.snapshot.mockResolvedValue({
      nodes: [{ type: 'Button', identifier: 'b', label: 'B', role: 'Button', rect: { x: 1, y: 1, width: 2, height: 2 }, ref: 'e2' }],
    });
    const adapter = await makeAdapter();
    const snap = await adapter.snapshot();
    expect(snap.nodes).toHaveLength(1);
    expect(snap.nodes[0]).toMatchObject({ accessibilityId: 'b', label: 'B', ref: 'e2' });
  });
});

describe('capability mapping', () => {
  it('setNetwork airplane → airplane/on; online/offline → wifi on/off', async () => {
    const adapter = await makeAdapter();
    await adapter.setNetwork('airplane');
    expect(fakeClient.settings.update).toHaveBeenLastCalledWith(expect.objectContaining({ setting: 'airplane', state: 'on' }));
    await adapter.setNetwork('online');
    expect(fakeClient.settings.update).toHaveBeenLastCalledWith(expect.objectContaining({ setting: 'wifi', state: 'on' }));
    await adapter.setNetwork('offline');
    expect(fakeClient.settings.update).toHaveBeenLastCalledWith(expect.objectContaining({ setting: 'wifi', state: 'off' }));
  });

  it('setAppearance on android is refused as an unsupported capability', async () => {
    const adapter = await makeAdapter({ platform: 'android' });
    await expect(adapter.setAppearance('dark')).rejects.toThrow(/appearance is an iOS simulator capability/);
    await expect(adapter.setAppearance('dark')).rejects.toMatchObject({ name: UNSUPPORTED_CAPABILITY });
    expect(fakeClient.settings.update).not.toHaveBeenCalled();
  });

  it('setLocation passes latitude/longitude with state=set', async () => {
    const adapter = await makeAdapter();
    await adapter.setLocation(31.2, 121.4);
    expect(fakeClient.settings.update).toHaveBeenCalledWith(
      expect.objectContaining({ setting: 'location', state: 'set', latitude: 31.2, longitude: 121.4 }),
    );
  });

  it('app lifecycle: home/back/openApp/restartApp/installApp', async () => {
    const adapter = await makeAdapter();
    await adapter.home();
    expect(fakeClient.command.home).toHaveBeenCalledWith(expect.objectContaining({ session: 'itest-mobile-rep-1' }));
    await adapter.appBack();
    expect(fakeClient.command.back).toHaveBeenCalled();
    await adapter.openApp('com.x.y', ['-flag']);
    expect(fakeClient.apps.open).toHaveBeenCalledWith(expect.objectContaining({ app: 'com.x.y', launchArgs: ['-flag'], waitMs: 30000 }));
    await adapter.restartApp('com.x.y');
    expect(fakeClient.apps.open).toHaveBeenLastCalledWith(expect.objectContaining({ app: 'com.x.y', relaunch: true }));
    await adapter.installApp('/tmp/app.app');
    expect(fakeClient.apps.install).toHaveBeenCalledWith(expect.objectContaining({ appPath: '/tmp/app.app' }));
  });

  it('screenshot forwards the absolute path', async () => {
    const adapter = await makeAdapter();
    await adapter.screenshot('/abs/screenshots/rep-1/step-1.png');
    expect(fakeClient.capture.screenshot).toHaveBeenCalledWith(expect.objectContaining({ path: '/abs/screenshots/rep-1/step-1.png' }));
  });
});

describe('device selection', () => {
  it('a ref that names a device is addressed by name', async () => {
    fakeClient.devices.list.mockResolvedValueOnce([
      { id: 'emulator-5554', name: 'itest android', platform: 'android', target: 'mobile', kind: 'emulator', identifiers: { serial: 'emulator-5554' } },
    ]);
    const adapter = await makeAdapter({ platform: 'android', device: 'itest_android' });
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    const arg = fakeClient.capture.snapshot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.device).toBe('itest_android');
    expect('serial' in arg).toBe(false);
    expect('udid' in arg).toBe(false);
  });

  it('an android serial is addressed by serial, not by name', async () => {
    fakeClient.devices.list.mockResolvedValueOnce([
      { id: 'emulator-5554', name: 'itest android', platform: 'android', target: 'mobile', kind: 'emulator', identifiers: { serial: 'emulator-5554' } },
    ]);
    const adapter = await makeAdapter({ platform: 'android', device: 'emulator-5554' });
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    const arg = fakeClient.capture.snapshot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.serial).toBe('emulator-5554');
    expect('device' in arg).toBe(false);
  });

  it('an apple udid is addressed by udid, not by name', async () => {
    const udid = '0A1B2C3D-4E5F-6789-ABCD-EF0123456789';
    fakeClient.devices.list.mockResolvedValueOnce([
      { id: udid, name: 'iPhone 17 Pro', platform: 'ios', target: 'mobile', kind: 'simulator', identifiers: { udid } },
    ]);
    const adapter = await makeAdapter({ device: udid });
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    const arg = fakeClient.capture.snapshot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.udid).toBe(udid);
    expect('device' in arg).toBe(false);
  });

  it('a failed device listing falls back to the name selector', async () => {
    fakeClient.devices.list.mockRejectedValueOnce(new Error('daemon down'));
    const adapter = await makeAdapter();
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    const arg = fakeClient.capture.snapshot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.device).toBe('iPhone 17 Pro');
    expect('serial' in arg).toBe(false);
  });
});

describe('remote overrides and lease lifecycle', () => {
  it('a remote target carries daemonBaseUrl/daemonAuthToken and reserves a lease', async () => {
    fakeClient.leases.allocate.mockResolvedValueOnce({ leaseId: 'lease-42' });
    const adapter = await makeAdapter({
      daemonBaseUrl: 'http://device-host:4310',
      daemonAuthToken: 'tok-123',
      leaseBackend: 'ios-simulator',
      deviceKey: 'iPhone 17 Pro',
      runId: 'rep-9',
      tenant: 'itest',
    });
    expect(fakeClient.leases.allocate).toHaveBeenCalledTimes(1);
    expect(fakeClient.leases.allocate).toHaveBeenCalledWith(
      expect.objectContaining({ leaseBackend: 'ios-simulator', deviceKey: 'iPhone 17 Pro', runId: 'rep-9', tenant: 'itest' }),
    );
    // Subsequent commands ride with the lease and the remote endpoint.
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    expect(fakeClient.capture.snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ daemonBaseUrl: 'http://device-host:4310', daemonAuthToken: 'tok-123', leaseId: 'lease-42' }),
    );
    await adapter.close();
    expect(fakeClient.sessions.close).toHaveBeenCalled();
    expect(fakeClient.leases.release).toHaveBeenCalledWith(expect.objectContaining({ leaseId: 'lease-42' }));
  });

  it('a local target sends neither daemonBaseUrl nor a token and allocates no lease', async () => {
    const adapter = await makeAdapter();
    fakeClient.capture.snapshot.mockResolvedValue({ nodes: [] });
    await adapter.snapshot();
    const arg = fakeClient.capture.snapshot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('daemonBaseUrl' in arg).toBe(false);
    expect('daemonAuthToken' in arg).toBe(false);
    expect(fakeClient.leases.allocate).not.toHaveBeenCalled();
  });

  it('a refused lease reservation fails session creation (device unavailable, not a step failure)', async () => {
    fakeClient.leases.allocate.mockRejectedValueOnce(new Error('device is busy'));
    await expect(
      makeAdapter({ daemonBaseUrl: 'http://device-host:4310', daemonAuthToken: 't', leaseBackend: 'android-instance' }),
    ).rejects.toThrow(/device is busy/);
  });

  it('installApp on a remote device machine is skipped (the bundle must be preinstalled)', async () => {
    const adapter = await makeAdapter({ daemonBaseUrl: 'http://device-host:4310', daemonAuthToken: 't', leaseBackend: 'ios-simulator' });
    await adapter.installApp('/tmp/app.app');
    expect(fakeClient.apps.install).not.toHaveBeenCalled();
  });
});

describe('error normalization', () => {
  it('toStepError keeps the error name and appends the SDK code and hint', () => {
    const e = unsupportedCapability('no mobile selector for locators [css=#a]');
    expect(e.name).toBe(UNSUPPORTED_CAPABILITY);
    const out = toStepError(e);
    expect(out.name).toBe(UNSUPPORTED_CAPABILITY);
  });

  it('toStepError extracts the code/hint from an SDK-shaped error without the sdk module', () => {
    const e = new Error('boom') as Error & { code?: string; details?: { hint?: string } };
    e.code = 'DEVICE_IN_USE';
    e.details = { hint: 'close the other session' };
    const out = toStepError(e);
    expect(out.message).toContain('boom');
    expect(out.message).toContain('DEVICE_IN_USE');
    expect(out.message).toContain('close the other session');
  });
});
