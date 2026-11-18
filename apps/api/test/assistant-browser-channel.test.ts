import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Page } from 'playwright-core';

// The channel module launches chromium directly; the DB-backed env resolver and the login routine
// are the only other bootstrap side channels. Both are mocked — the regression under test is the
// deps lifecycle (zombie page after dropChannel), not the bootstrap itself.
vi.mock('playwright-core', () => ({
  chromium: {
    launch: vi.fn(async () => ({
      on: () => {},
      close: async () => {},
      newContext: async () => ({
        close: async () => {},
        newPage: async () => ({ url: () => 'about:blank', isClosed: () => false }) as unknown as Page,
      }),
    })),
  },
}));
vi.mock('../src/execute/envContext.js', () => ({
  resolveEnv: vi.fn(async () => ({
    baseUrl: 'https://sut.example',
    webServices: [],
    resolveLogin: async () => null,
    close: async () => {},
  })),
}));

const { ensureAssistantBrowser, dropChannel, channelCount } = await import('../src/pi/space/assistantBrowser.js');

function makeCtx() {
  return { threadId: `t-${Math.random().toString(36).slice(2, 8)}`, emit: vi.fn() } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('assistant browser channel deps lifecycle', () => {
  it('idle drop resets the captured deps so the next ensure re-bootstraps (prod228 2026-11-18 zombie)', async () => {
    const ctx = makeCtx();
    // The native toolset passes ONE deps object to every ensure — mirror that contract.
    const deps = { page: null as unknown as Page, vision: true, scopeOrigins: [] as string[], allowDestructive: false };
    const { chromium } = await import('playwright-core');
    const launch = chromium.launch as ReturnType<typeof vi.fn>;

    try {
      const d1 = await ensureAssistantBrowser(ctx, deps);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(d1.page).not.toBeNull();
      // d1 aliases deps, so keep a direct handle to the bootstrapped page for the identity check.
      const firstPage = d1.page;

      // What the idle TTL / onFatal path does: drop the channel. The tools' captured deps object
      // must not keep serving the closed page.
      await dropChannel(ctx.threadId);
      expect(deps.page).toBeNull();
      expect(channelCount()).toBe(0);

      // Next turn: same captured deps object, ensure must re-bootstrap into it in place.
      const d2 = await ensureAssistantBrowser(ctx, deps);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(d2).toBe(deps);
      expect(d2.page).not.toBeNull();
      expect(d2.page).not.toBe(firstPage);
    } finally {
      await dropChannel(ctx.threadId);
    }
  });

  it('failed bootstrap cleans the channel and a later ensure retries', async () => {
    const ctx = makeCtx();
    const { chromium } = await import('playwright-core');
    const launch = chromium.launch as ReturnType<typeof vi.fn>;
    launch.mockImplementationOnce(async () => { throw new Error('launch failed'); });

    try {
      await expect(ensureAssistantBrowser(ctx)).rejects.toThrow('launch failed');
      expect(channelCount()).toBe(0);

      const d = await ensureAssistantBrowser(ctx);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(d.page).not.toBeNull();
    } finally {
      await dropChannel(ctx.threadId);
    }
  });
});
