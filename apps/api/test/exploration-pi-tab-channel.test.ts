/**
 * pi exploration tab channel (fix 1) unit tests: the SUT-opened tab is a first-class channel.
 *
 * Why (prod228 2026-12-01, SOC 大屏「通报总数」): the SUT's click handler calls window.open — a new tab opens
 * while the current page stays byte-identical. The exploration chain only ever looked at one page, so the click
 * read as「点了没反应」 and the session reported a false-positive defect.
 *
 * Coverage:
 *  - TabChannel: a context page event adds a tab; the SUT-opened tab does NOT steal focus;
 *    switchTo moves the active page (and notifies the runner); a closed tab drops out of the list;
 *  - action-effect attribution: the tab opened during one action's window is attributed to that action
 *    (and only that action);
 *  - click tool: a click that opens a tab is recorded as effect 'opened_tab' and the model is told to switch tabs;
 *  - switch_tab tool: switches / rejects an out-of-range index;
 *  - observe: the tab list and the ordinal-addressed action ledger reach the model.
 */
import { describe, it, expect } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { TabChannel } from '../src/pi/browser-tools/tabs.js';

/** Sleep (ms) — lets the ms-resolution clock advance so window boundaries are unambiguous. */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Fake page: the methods the tab channel + tools actually call (Playwright's url() is a method). */
interface FakePage {
  url(): string;
  closed: boolean;
  closeHandlers: Array<() => void>;
  on(ev: string, h: () => void): void;
  close(): void;
}

function makePage(url: string, onClick?: () => void): FakePage {
  const closeHandlers: Array<() => void> = [];
  const p: FakePage = {
    url: () => url,
    closed: false,
    closeHandlers,
    on(ev, h) {
      if (ev === 'close') closeHandlers.push(h);
    },
    close() {
      p.closed = true;
      for (const h of closeHandlers) h();
    },
  };
  // Tool-facing surface (the tab channel itself only needs url()/on('close')).
  const page = p as unknown as Record<string, unknown>;
  page.locator = () => {
    const loc = {
      evaluate: async () => ({
        tag: 'div',
        inputType: '',
        gateText: '',
        text: '',
        ariaLabel: '',
        labelText: '',
        placeholder: '',
        value: '',
      }),
      click: async () => {
        onClick?.();
      },
      fill: async () => undefined,
      focus: async () => undefined,
      pressSequentially: async () => undefined,
      inputValue: async () => '',
      waitFor: async () => undefined,
      selectOption: async () => undefined,
      innerText: async () => '',
    };
    return { ...loc, first: () => loc };
  };
  page.viewportSize = () => ({ width: 1280, height: 800 });
  page.waitForLoadState = async () => undefined;
  page.waitForTimeout = async () => undefined;
  page.evaluate = async () => [];
  page.screenshot = async () => {
    throw new Error('本用例不截图');
  };
  page.keyboard = { press: async () => undefined };
  page.mouse = { wheel: async () => undefined };
  page.getByRole = () => ({ count: async () => 1 });
  return p;
}

/** Fake browser context: only the 'page' event matters. */
function makeContext() {
  const handlers: Array<(p: FakePage) => void> = [];
  return {
    on(ev: string, h: (p: FakePage) => void) {
      if (ev === 'page') handlers.push(h);
    },
    emit(p: FakePage) {
      for (const h of handlers) h(p);
    },
  };
}

describe('pi 探索标签页通道', () => {
  it('SUT 新开标签页 → 进通道，但不抢焦点（模型须显式 switch_tab）', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const switched: Page[] = [];
    const openedHook: Page[] = [];
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page, {
      onSwitch: (p) => {
        switched.push(p);
      },
      onOpen: (p) => {
        openedHook.push(p);
      },
    });

    expect(tabs.list()).toHaveLength(1);
    expect(tabs.current()).toBe(initial as unknown as Page);

    const opened = makePage('http://sut.example.com/detail');
    ctx.emit(opened);

    const list = tabs.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ index: 0, url: 'http://sut.example.com/dash', current: true, opened: false });
    expect(list[1]).toMatchObject({ index: 1, url: 'http://sut.example.com/detail', current: false, opened: true });
    // The SUT-opened tab does not steal the active page — the model must follow it explicitly.
    expect(tabs.current()).toBe(initial as unknown as Page);
    expect(switched).toHaveLength(0);
    // The open hook fires immediately (the error-signal collector joins the tab before the model switches to it).
    expect(openedHook).toEqual([opened as unknown as Page]);
  }, 20000);

  it('switchTo：切换活动页并通知通道（编号越界 → 拒收）', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const opened = makePage('http://sut.example.com/detail');
    const switched: Page[] = [];
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page, {
      onSwitch: (p) => {
        switched.push(p);
      },
    });
    ctx.emit(opened);

    const r = tabs.switchTo(1);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('#1');
    expect(tabs.current()).toBe(opened as unknown as Page);
    expect(switched).toHaveLength(1);

    const bad = tabs.switchTo(9);
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain('9');
    expect(tabs.current()).toBe(opened as unknown as Page);
  }, 20000);

  it('标签页被关闭 → 退出清单，活动页索引不悬空', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page);
    const opened = makePage('http://sut.example.com/detail');
    ctx.emit(opened);
    tabs.switchTo(1);

    opened.close();

    expect(tabs.list()).toHaveLength(1);
    expect(tabs.currentIndex()).toBe(0);
    expect(tabs.current()).toBe(initial as unknown as Page);
  }, 20000);

  it('动作窗口归属：窗口内新开的标签页归该动作，窗口之前开的不归', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const ctx = makeContext();
    const tabs = new Channel(ctx as unknown as BrowserContext, makePage('http://sut.example.com/dash') as unknown as Page);

    const older = makePage('http://sut.example.com/older');
    ctx.emit(older);
    await sleep(5);

    const t0 = Date.now();
    const during = makePage('http://sut.example.com/during');
    ctx.emit(during);
    const t1 = Date.now();

    expect(tabs.takeOpenedBetween(t0, t1).map((p) => p.url())).toEqual(['http://sut.example.com/during']);
    // The tab opened before the window does not belong to this action.
    expect(tabs.takeOpenedBetween(t0 - 1000, t0 - 100).map((p) => p.url())).toEqual([]);
  }, 20000);

  it('click 新开标签页 → 效果记为 opened_tab，提示模型切标签页而不是判「没反应」', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash', () => {
      ctx.emit(makePage('http://sut.example.com/detail'));
    });
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page);
    const click = createClickTool({
      get page() {
        return tabs.current();
      },
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      tabs,
    } as never);

    const r = await click.execute('c1', { target: '.val' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { effect?: string }).effect).toBe('opened_tab');
    const text = JSON.stringify(r.content);
    expect(text).toContain('switch_tab');
    expect(text).toContain('不要据此判定');
  }, 20000);

  it('click 未开标签页且 URL 未变 → 效果 none（不代表被测系统没反应）', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const { createClickTool } = await import('../src/pi/browser-tools/browser.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page);
    const click = createClickTool({
      get page() {
        return tabs.current();
      },
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      tabs,
    } as never);

    const r = await click.execute('c1', { target: '.val' });
    expect(r.isError).toBeFalsy();
    expect((r.details as { effect?: string }).effect).toBe('none');
  }, 20000);

  it('switch_tab 工具：切到新标签页；编号越界 → isError（不静默）', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const { createSwitchTabTool } = await import('../src/pi/browser-tools/switchTab.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page);
    const opened = makePage('http://sut.example.com/detail');
    ctx.emit(opened);
    const tool = createSwitchTabTool({
      get page() {
        return tabs.current();
      },
      vision: true,
      scopeOrigins: ['http://sut.example.com'],
      tabs,
    } as never);

    const ok = await tool.execute('s1', { index: 1 });
    expect(ok.isError).toBeFalsy();
    expect(tabs.current()).toBe(opened as unknown as Page);

    const bad = await tool.execute('s2', { index: 7 });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad)).toContain('7');
  }, 20000);

  it('observe 反馈：标签页清单 + 最近动作的效果列都到模型手里', async () => {
    const { TabChannel: Channel } = await import('../src/pi/browser-tools/tabs.js');
    const { createObserveTool } = await import('../src/pi/browser-tools/observe.js');
    const ctx = makeContext();
    const initial = makePage('http://sut.example.com/dash');
    const tabs = new Channel(ctx as unknown as BrowserContext, initial as unknown as Page);
    ctx.emit(makePage('http://sut.example.com/detail'));
    const observe = createObserveTool({
      get page() {
        return tabs.current();
      },
      vision: false,
      scopeOrigins: ['http://sut.example.com'],
      tabs,
      actions: () => [{ index: 0, type: 'click', target: '.val', effect: 'opened_tab', ok: true }],
    } as never);

    const r = await observe.execute('o1', {});
    expect(r.isError).toBeFalsy();
    const text = JSON.stringify(r.content);
    expect(text).toContain('标签页');
    expect(text).toContain('http://sut.example.com/detail');
    expect(text).toContain('最近动作');
    expect(text).toContain('新开了标签页');
  }, 20000);
});
