import { describe, it, expect, vi } from 'vitest';
import { preflight } from '../src/execute/preflight.js';

interface FakeOpts {
  body?: string;
  url?: string;
  passwordCount?: number;
  /** Count returned for any non-password selector (the success selector). */
  selectorCount?: number;
  /** goto result: undefined = success without a response object; 'throw' = navigation failure; a number = HTTP status. */
  goto?: 'throw' | number;
  /** Every locator probe throws (closed page / detached frame). */
  probeFailure?: boolean;
}

function fakePage(o: FakeOpts = {}) {
  const locator = vi.fn((sel: string) => {
    const chain = {
      first() {
        return chain;
      },
      count: vi.fn(async () => {
        if (o.probeFailure) throw new Error('probe failed');
        return sel.includes('password') ? (o.passwordCount ?? 0) : (o.selectorCount ?? 0);
      }),
      innerText: vi.fn(async () => o.body ?? ''),
    };
    return chain;
  });
  return {
    locator,
    goto: vi.fn(async () => {
      if (o.goto === 'throw') throw new Error('net down');
      if (typeof o.goto === 'number') return { status: () => o.goto };
      return undefined;
    }),
    url: vi.fn(() => o.url ?? 'https://example.com/app'),
    context: () => ({ pages: () => [{}, {}] }),
  } as never;
}

describe('preflight', () => {
  it('goto 成功 + 页面无登录信号 → loginState=unknown（不再伪装成已登录），兼容字段 loggedIn 仍为 true', async () => {
    const page = fakePage({ body: '欢迎回来' });
    const r = await preflight(page, { url: 'https://example.com/app', title: 'app' });
    expect(r.urlReachable).toBe(true);
    expect(r.loginState).toBe('unknown');
    expect(r.loginNote).toBe('no login signals');
    expect(r.loggedIn).toBe(true);
    expect(r.loginConfigured).toBe(false);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('reports urlReachable=false when goto throws', async () => {
    const page = fakePage({ goto: 'throw' });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' });
    expect(r.urlReachable).toBe(false);
    expect(r.urlNote).toMatch(/net down/);
  });

  it('body 含 未登录 → loginState=notLoggedIn', async () => {
    const page = fakePage({ body: '未登录，请先登录' });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' });
    expect(r.urlReachable).toBe(true);
    expect(r.loginState).toBe('notLoggedIn');
    expect(r.loggedIn).toBe(false);
    expect(r.loginNote).toMatch(/keyword hit/);
  });

  it('页面有密码输入框 → notLoggedIn', async () => {
    const page = fakePage({ body: '请登录', passwordCount: 1 });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' });
    expect(r.loginState).toBe('notLoggedIn');
    expect(r.loginNote).toBe('password input present');
  });

  it('当前 URL 是登录页 → notLoggedIn', async () => {
    const page = fakePage({ url: 'https://x.test/login?next=/app' });
    const r = await preflight(page, { url: 'https://x.test/login?next=/app', title: 'x' });
    expect(r.loginState).toBe('notLoggedIn');
    expect(r.loginNote).toBe('url login hint');
  });

  it('主响应 HTTP 404 → notLoggedIn（错误页不能当成已登录）', async () => {
    const page = fakePage({ goto: 404, body: 'Not Found' });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' });
    expect(r.loginState).toBe('notLoggedIn');
  });

  it('配置了 successSelector 且命中 → loggedIn + loginConfigured', async () => {
    const page = fakePage({ selectorCount: 1, body: 'whatever' });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' }, {
      loginDetection: { successSelector: '#user-menu' },
    });
    expect(r.loginState).toBe('loggedIn');
    expect(r.loginNote).toBe('selector hit');
    expect(r.loginConfigured).toBe(true);
  });

  it('探测异常 → unknown（不是 loggedIn，也不是 notLoggedIn）', async () => {
    const page = fakePage({ probeFailure: true });
    const r = await preflight(page, { url: 'https://x.test', title: 'x' });
    expect(r.loginState).toBe('unknown');
    expect(r.loggedIn).toBe(true);
  });

  it('skips navigate when url is empty', async () => {
    const page = fakePage({ body: 'x' });
    const r = await preflight(page, { url: '', title: 'x' });
    expect(r.urlReachable).toBe(true);
    expect(r.urlNote).toBeUndefined();
  });

  it('records tabsObserved from context.pages().length', async () => {
    const page = fakePage({ body: 'x' });
    const r = await preflight(page, { url: '', title: 'x' });
    expect(r.tabsObserved).toEqual([0, 1]);
  });

  // prod228 02c812ea regression: preflight's second goto of the same URL = a full page reload (waits only for domcontentloaded),
  // throwing a slow SPA back to its startup phase → step 1 charges into a blank page and hits LocatorAllFailed. When init-goto has
  // already happened, the caller passes skipNavigate=true and navigation must not happen again here.
  it('skipNavigate=true: 不再 goto，urlReachable 直接 true，页面探测照常执行', async () => {
    const page = fakePage({ body: 'ok' });
    const r = await preflight(page, { url: 'https://x.test/app', title: 'x' }, { skipNavigate: true });
    expect(page.goto).not.toHaveBeenCalled();
    expect(r.urlReachable).toBe(true);
    expect(r.urlNote).toBeUndefined();
    expect(r.loginState).toBe('unknown');
    expect(page.locator).toHaveBeenCalled();
  });

  it('skipNavigate 缺省时保持旧行为：仍 goto 一次', async () => {
    const page = fakePage({ body: 'ok' });
    await preflight(page, { url: 'https://x.test/app', title: 'x' });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });
});
