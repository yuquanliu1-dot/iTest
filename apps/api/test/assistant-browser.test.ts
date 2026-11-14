import { describe, it, expect, vi, beforeEach } from 'vitest';
import { chromium } from 'playwright-core';

// assistant-browser channel tests: env resolution / model probe / SSE / browser launch all stubbed —
// the contract under test is the bootstrap failure path, no real browser and no SSE plumbing needed.
vi.mock('../src/pi/space/session.js', () => ({ emitThreadEvent: vi.fn() }));
vi.mock('../src/execute/envContext.js', () => ({ resolveEnv: vi.fn() }));
vi.mock('../src/pi/exploration/model.js', () => ({ visionProbeFailure: vi.fn(async () => null) }));
// chromium.launch is configured per test: test 1 treats any launch as a bootstrap-ordering canary,
// test 2 exercises the launch-failure cleanup path itself.
vi.mock('playwright-core', () => ({
  chromium: { launch: vi.fn() },
}));

describe('assistantBrowser channel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ensure 未配置环境的线程报错且不泄漏通道', async () => {
    const { resolveEnv } = await import('../src/execute/envContext.js');
    vi.mocked(resolveEnv).mockResolvedValueOnce({
      envId: 'env1',
      envName: '空环境',
      webServices: [],
      baseUrl: null,
      logins: new Map(),
      resolveLogin: () => null,
      close: async () => {},
    } as never);
    vi.mocked(chromium.launch).mockRejectedValueOnce(
      new Error('bootstrap ordering bug: chromium launched before the env check'),
    );
    const { ensureAssistantBrowser, channelCount } = await import('../src/pi/space/assistantBrowser.js');
    await expect(
      ensureAssistantBrowser({
        threadId: 't1',
        versionId: 'v1',
        projectId: 'p1',
        repo: { cwd: null, issue: null, noRepo: true },
        emit: () => {},
        createdByUserId: null,
        manager: false,
      } as never),
    ).rejects.toThrow(/baseUrl|环境/);
    expect(channelCount()).toBe(0);
  });

  it('ensure keeps no channel when browser launch fails', async () => {
    // Valid env: baseUrl/resolveLogin/close are the fields the bootstrap touches before launch
    // (defaultWebRef reads webServices → [] yields null ref; originOf parses baseUrl's origin).
    const { resolveEnv } = await import('../src/execute/envContext.js');
    vi.mocked(resolveEnv).mockResolvedValueOnce({
      envId: 'e1',
      envName: 'x-env',
      webServices: [],
      baseUrl: 'http://x.test',
      dbs: [],
      logins: new Map(),
      resolveLogin: () => null,
      close: async () => {},
    } as never);
    vi.mocked(chromium.launch).mockRejectedValueOnce(new Error('headless launch failed'));
    const { ensureAssistantBrowser, channelCount } = await import('../src/pi/space/assistantBrowser.js');
    await expect(
      ensureAssistantBrowser({
        threadId: 't2',
        versionId: 'v1',
        projectId: 'p1',
        repo: { cwd: null, issue: null, noRepo: true },
        emit: () => {},
        createdByUserId: null,
        manager: false,
      } as never),
    ).rejects.toThrow(/launch/);
    expect(channelCount()).toBe(0);
  });
});
