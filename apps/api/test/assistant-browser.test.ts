import { describe, it, expect, vi, beforeEach } from 'vitest';

// assistant-browser channel tests: env resolution / model probe / SSE / browser launch all stubbed —
// the contract under test is the bootstrap failure path, no real browser and no SSE plumbing needed.
vi.mock('../src/pi/space/session.js', () => ({ emitThreadEvent: vi.fn() }));
vi.mock('../src/execute/envContext.js', () => ({ resolveEnv: vi.fn() }));
vi.mock('../src/pi/exploration/model.js', () => ({ visionProbeFailure: vi.fn(async () => null) }));
// Launch must never be reached in the env-missing contract test; a wrong bootstrap order surfaces as this error.
vi.mock('playwright-core', () => ({
  chromium: {
    launch: vi.fn(async () => {
      throw new Error('bootstrap ordering bug: chromium launched before the env check');
    }),
  },
}));

describe('assistantBrowser channel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ensure 未配置环境的线程报错且不泄漏通道', async () => {
    const { resolveEnv } = await import('../src/execute/envContext.js');
    vi.mocked(resolveEnv).mockResolvedValue({
      envId: 'env1',
      envName: '空环境',
      webServices: [],
      baseUrl: null,
      logins: new Map(),
      resolveLogin: () => null,
      close: async () => {},
    } as never);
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
});
