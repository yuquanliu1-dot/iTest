import { describe, it, expect, vi } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { executeCaseInBrowser, type ExecContext } from '../src/execute/cdp.js';

/**
 * Multi-tab replay: recorded steps carry the session tabRef (`<sessionId>|tab#N`). The executor must route each step
 * to the page of its tab — popups opened by the case appear on the context in creation order — instead of running
 * every step against the main page (which made popup-tab steps fail as element-not-found).
 */

function makeLocator(page: FakePage, selector: string) {
  return {
    click: vi.fn(async () => { page.clicks.push(selector); page.onClick?.(selector); }),
    fill: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    hover: vi.fn(async () => {}),
    waitFor: vi.fn(async () => {}),
    isVisible: vi.fn(async () => true),
    isChecked: vi.fn(async () => false),
    check: vi.fn(async () => {}),
    uncheck: vi.fn(async () => {}),
    selectOption: vi.fn(async () => {}),
    innerText: vi.fn(async () => ''),
    inputValue: vi.fn(async () => ''),
    screenshot: vi.fn(async () => Buffer.alloc(0)),
    filter: vi.fn(function (this: unknown) { return this; }),
    first: vi.fn(function (this: unknown) { return this; }),
    // Selectors listed in page.missing resolve to nothing (count=0) — the shape of "the element isn't on this page".
    count: vi.fn(async () => (page.missing.has(selector) ? 0 : 1)),
    pressSequentially: vi.fn(async () => {}),
    evaluate: vi.fn(async () => false),
  };
}

class FakePage {
  clicks: string[] = [];
  closed = false;
  broughtToFront = 0;
  /** Selectors that resolve to nothing on this page. */
  missing = new Set<string>();
  onClick?: (selector: string) => void;
  constructor(private readonly ctx: FakeContext, private readonly name: string) {}
  url(): string { return `https://sut.example/${this.name}`; }
  async goto(): Promise<void> {}
  async waitForLoadState(): Promise<void> {}
  async waitForTimeout(): Promise<void> {}
  async evaluate(): Promise<string> { return ''; }
  async screenshot(): Promise<Buffer> { return Buffer.alloc(0); }
  async content(): Promise<string> { return '<html></html>'; }
  isClosed(): boolean { return this.closed; }
  async close(): Promise<void> {
    this.closed = true;
    this.ctx.pages_ = this.ctx.pages_.filter((p) => p !== this);
  }
  async bringToFront(): Promise<void> { this.broughtToFront += 1; }
  on(): void {}
  off(): void {}
  context(): FakeContext { return this.ctx; }
  locator(selector: string) { return makeLocator(this, selector); }
  getByRole(_role: string, opts?: { name?: string }) { return makeLocator(this, `role:${opts?.name ?? ''}`); }
  getByText(text: string) { return makeLocator(this, `text:${text}`); }
  keyboard = { press: vi.fn(async () => {}) };
}

class FakeContext {
  pages_: FakePage[] = [];
  private listeners = new Map<string, Array<(p: FakePage) => void>>();
  on(event: string, fn: (p: FakePage) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
  }
  off(event: string, fn: (p: FakePage) => void): void {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((f) => f !== fn));
  }
  emit(event: string, p: FakePage): void {
    for (const fn of this.listeners.get(event) ?? []) fn(p);
  }
  pages(): FakePage[] { return [...this.pages_]; }
  /** The executor's entry page is the one the case drives; the test seeds it at index 0. */
  async newPage(): Promise<FakePage> { return this.pages_[0]!; }
  /** Simulates the SUT opening a new tab: the page event fires on the context. */
  openPopup(name: string): FakePage {
    const p = new FakePage(this, name);
    this.pages_.push(p);
    this.emit('page', p);
    return p;
  }
}

const CLICK = (value: string) => [{ kind: 'click', locator: [{ strategy: 'css', value }] }];

describe('executeCaseInBrowser 多标签页回放', () => {
  it('按 tabRef 路由到对应页面：主页面点击打开的新页面上的步骤落在新页面上执行', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    let popup: FakePage | undefined;
    // The recorded click that opened the tab stays on the main page; the popup shows up on the context like a real one.
    main.onClick = (sel) => { if (sel === '#open') popup = ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-x',
      [
        { order: 1, tabRef: 'sid-1|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-1|tab#1', compiled: CLICK('#in-popup') },
        { order: 3, tabRef: 'sid-1|tab#0', compiled: CLICK('#back-on-main') },
      ],
      { reportId: 'ut-multitab' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'passed']);
    expect(main.clicks).toEqual(['#open', '#back-on-main']);
    expect(popup!.clicks).toEqual(['#in-popup']);
  });

  it('tabRef 指向的页面不存在时退回当前页执行（不阻塞、不误报）', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);

    const results = await executeCaseInBrowser(
      'case-y',
      [
        { order: 1, tabRef: 'sid-2|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-2|tab#1', compiled: CLICK('#nowhere') },
      ],
      { reportId: 'ut-multitab-fallback' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.status)).toEqual(['passed', 'passed']);
    // Fallback keeps the old single-page behavior: the step runs on the current page instead of hanging.
    expect(main.clicks).toEqual(['#open', '#nowhere']);
    // …but the fallback is no longer silent: the report says the recorded tab never opened.
    expect(results[1]!.warning).toContain('tab#1');
  });

  it('closeTab 关掉被路由到的页面，后续步骤回到存活页面执行', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    let popup: FakePage | undefined;
    main.onClick = (sel) => { if (sel === '#open') popup = ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-close',
      [
        { order: 1, tabRef: 'sid-3|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-3|tab#1', compiled: CLICK('#in-popup') },
        { order: 3, tabRef: 'sid-3|tab#1', compiled: [{ kind: 'closeTab', tabRef: 'sid-3|tab#1' }] },
        { order: 4, tabRef: 'sid-3|tab#0', compiled: CLICK('#back-on-main') },
        // No routing information (e.g. a step recorded before tabs existed): must land on a live page, not the closed one.
        { order: 5, compiled: CLICK('#untracked') },
      ],
      { reportId: 'ut-close-tab' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    expect(popup!.closed).toBe(true);
    expect(popup!.clicks).toEqual(['#in-popup']);
    expect(main.clicks).toEqual(['#open', '#back-on-main', '#untracked']);
  });

  it('录制时的标签页未打开 → 失败归因为 TabMissing，而不是伪装成定位失败', async () => {
    // prod228 report 85b0af8d: step 4 targeted tab#2, but that tab never opened (the previous step clicked the wrong element).
    // The step then ran on the current page and failed with "count=0 (css)" — reading like a selector problem.
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    main.missing.add('#left-nav');

    const results = await executeCaseInBrowser(
      'case-tab-missing',
      [{ order: 1, tabRef: 'sid-9|tab#2', compiled: CLICK('#left-nav') }],
      { reportId: 'ut-tab-missing' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('TabMissing');
    expect(results[0]!.warning).toContain('tab#2');
  });

  it('录制出的 switchTab 步骤切到目标页面，后续步骤留在该页执行', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    let popup: FakePage | undefined;
    main.onClick = (sel) => { if (sel === '#open') popup = ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-switchtab',
      [
        { order: 1, tabRef: 'sid-5|tab#0', compiled: CLICK('#open') },
        // The recorder emits the explicit switch between two steps of different tabs
        { order: 2, tabRef: 'sid-5|tab#1', compiled: [{ kind: 'switchTab', tabRef: 'sid-5|tab#1' }] },
        { order: 3, tabRef: 'sid-5|tab#1', compiled: CLICK('#in-popup') },
      ],
      { reportId: 'ut-switchtab' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'passed']);
    expect(popup!.broughtToFront).toBeGreaterThan(0);
    expect(popup!.clicks).toEqual(['#in-popup']);
    expect(main.clicks).toEqual(['#open']);
    // A switch that landed is not a warning
    expect(results[1]!.warning).toBeUndefined();
  });

  it('switchTab 的目标标签页从未打开 → 失败归因为 TabMissing（不再模糊匹配到别的页）', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    main.onClick = (sel) => { if (sel === '#open') ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-switchtab-missing',
      [
        { order: 1, tabRef: 'sid-6|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-6|tab#2', compiled: [{ kind: 'switchTab', tabRef: 'sid-6|tab#2' }] },
      ],
      { reportId: 'ut-switchtab-missing' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results[0]!.status).toBe('passed');
    expect(results[1]!.status).toBe('failed');
    expect(results[1]!.failureReason).toBe('TabMissing');
    expect(results[1]!.warning).toContain('tab#2');
  });

  it('closeTab 的目标标签页从未打开 → 失败归因为 TabMissing,主页面不被误关', async () => {
    // The old fallback closed the *current* page when the recorded tab was unknown: the main tab died and the
    // replay kept running against a dead page. A tab that never opened must fail loudly instead.
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);

    const results = await executeCaseInBrowser(
      'case-close-missing',
      [
        { order: 1, tabRef: 'sid-8|tab#0', compiled: [{ kind: 'closeTab', tabRef: 'sid-8|tab#1' }] },
        { order: 2, tabRef: 'sid-8|tab#0', compiled: CLICK('#after') },
      ],
      { reportId: 'ut-close-tab-missing' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('TabMissing');
    // The main page must survive: closing it would be the destructive mis-route this guards against.
    expect(main.closed).toBe(false);
  });

  it('closeTab 的目标标签页已被关闭 → 视为已达成,不重复关闭也不误报失败', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    let popup: FakePage | undefined;
    main.onClick = (sel) => { if (sel === '#open') popup = ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-close-twice',
      [
        { order: 1, tabRef: 'sid-10|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-10|tab#1', compiled: [{ kind: 'closeTab', tabRef: 'sid-10|tab#1' }] },
        { order: 3, tabRef: 'sid-10|tab#1', compiled: [{ kind: 'closeTab', tabRef: 'sid-10|tab#1' }] },
      ],
      { reportId: 'ut-close-tab-twice' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'passed']);
    expect(popup!.closed).toBe(true);
    expect(main.closed).toBe(false);
    // The second close is a no-op: the recorded intent ("that tab is gone") already holds.
    expect(results[2]!.warning).toContain('已关闭');
  });

  it('switchTab 的目标没有路由信息 → 沿用旧行为但不把猜测写进 tabMap', async () => {
    // A legacy ref (no session tab index) has no routing information. The old code took the last page and wrote it
    // into tabMap, laundering an unverified guess into confirmed routing — every later step then "resolved" to a
    // page nobody ever checked.
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    const execCtx: ExecContext = { reportId: 'ut-switchtab-unrouted' };

    const results = await executeCaseInBrowser(
      'case-switchtab-unrouted',
      [{ order: 1, compiled: [{ kind: 'switchTab', tabRef: 'legacy-ref' }] }],
      execCtx,
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results[0]!.status).toBe('passed');
    // The fallback stays, but it is no longer silent.
    expect(results[0]!.warning).toContain('tab-unverified');
    // …and the guess is not laundered into the routing table.
    expect(execCtx.tabMap?.get('legacy-ref')).toBeUndefined();
  });

  it('报告按步骤自己的 tabRef 记 tabIndex（不再一律记 0）', async () => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, 'main');
    ctx.pages_.push(main);
    main.onClick = (sel) => { if (sel === '#open') ctx.openPopup('popup'); };

    const results = await executeCaseInBrowser(
      'case-tabindex',
      [
        { order: 1, tabRef: 'sid-4|tab#0', compiled: CLICK('#open') },
        { order: 2, tabRef: 'sid-4|tab#1', compiled: CLICK('#in-popup') },
        { order: 3, tabRef: 'sid-4|tab#0', compiled: CLICK('#back') },
      ],
      { reportId: 'ut-tabindex' },
      {} as Browser,
      ctx as unknown as BrowserContext,
    );

    expect(results.map((r) => r.tabIndex)).toEqual([0, 1, 0]);
  });
});
