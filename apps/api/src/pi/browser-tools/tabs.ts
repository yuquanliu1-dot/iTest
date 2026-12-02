/**
 * Tab channel (exploration chain): the browser context's tab list becomes a first-class channel.
 *
 * Why this exists (prod228 2026-12-01, SOC 大屏「通报总数」卡片): the SUT's click handler calls
 * window.open — a new tab opens and the current page stays byte-identical (same element count, no
 * dialog, no navigation). The exploration chain only ever looked at one page, so the click looked like
 * 「点了没反应」 and the session reported a false-positive defect. The replay chain already had this
 * channel (execute/cdp.ts subscribes context.on('page')); the exploration chain had none.
 *
 * Universality: the channel listens to the **context**, not to any specific SUT behavior — window.open,
 * target=_blank, ctrl+click and every framework's own tab helper all end up here. Tabs the SUT closes
 * drop out of the list on their own. The active page is the single source of truth for every tool:
 * switching a tab redirects the whole tool set, so the model always acts on the page it is looking at.
 */
import type { BrowserContext, Page } from 'playwright-core';

export interface TabInfo {
  /** Session-stable index (0 = the initial page). */
  index: number;
  url: string;
  title: string;
  /** The page the tools currently act on. */
  current: boolean;
  /** Opened during the session (the initial page is not "opened"). */
  opened: boolean;
}

/** Cap on the reported tab list (a session that opens dozens of tabs would otherwise flood the model). */
const TAB_LIST_MAX = 20;

/** Hooks the channel reports through (the runner redirects its tools / live view / collectors). */
export interface TabChannelHooks {
  /** The active page changed (a switch, or the active tab was closed). */
  onSwitch?: (page: Page) => void;
  /** A new page appeared in the context (before the model switches to it) — e.g. the error-signal collector joins it here. */
  onOpen?: (page: Page) => void;
}

export class TabChannel {
  private readonly pages: Page[] = [];
  /** Every page opened during the session (the initial page excluded). */
  private readonly openedPages = new Set<Page>();
  /** When each opened page appeared (ms epoch) — the action-effect attribution window. */
  private readonly addedAt = new Map<Page, number>();
  private active = 0;

  constructor(
    private readonly ctx: BrowserContext,
    initial: Page,
    private readonly hooks: TabChannelHooks = {},
  ) {
    this.pages.push(initial);
    this.ctx.on('page', (p) => this.addPage(p));
  }

  /** A new page appeared in the context (popup / target=_blank / ctrl+click). */
  private addPage(p: Page): void {
    if (this.pages.includes(p)) return;
    this.pages.push(p);
    this.openedPages.add(p);
    this.addedAt.set(p, Date.now());
    p.on('close', () => this.removePage(p));
    this.hooks.onOpen?.(p);
  }

  /** A page was closed (by the SUT or by the model): drop it and keep the active index pointing at a live page. */
  private removePage(p: Page): void {
    const idx = this.pages.indexOf(p);
    if (idx < 0) return;
    const wasActive = idx === this.active;
    this.pages.splice(idx, 1);
    this.openedPages.delete(p);
    this.addedAt.delete(p);
    if (this.active > idx) this.active -= 1;
    if (wasActive) {
      this.active = Math.min(this.active, Math.max(0, this.pages.length - 1));
      if (this.pages[this.active]) this.hooks.onSwitch?.(this.pages[this.active]!);
    }
  }

  /** The page every tool acts on. */
  current(): Page {
    return this.pages[this.active] ?? this.pages[0]!;
  }

  currentIndex(): number {
    return this.active;
  }

  /** Tab list (capped); the current tab is flagged. */
  list(): TabInfo[] {
    return this.pages.slice(0, TAB_LIST_MAX).map((p, i) => ({
      index: i,
      url: p.url(),
      title: '',
      current: i === this.active,
      opened: this.openedPages.has(p),
    }));
  }

  /** The channel's index of a page (-1 when it is not tracked anymore). */
  indexOf(p: Page): number {
    return this.pages.indexOf(p);
  }

  /** Switch the active tab. Returns the message for the model (the caller reports it). */
  switchTo(index: number): { ok: boolean; message: string } {
    if (!Number.isInteger(index) || index < 0 || index >= this.pages.length) {
      return { ok: false, message: `标签页编号 ${index} 不存在（当前共 ${this.pages.length} 个标签页，编号 0 起）` };
    }
    this.active = index;
    const page = this.pages[index]!;
    this.hooks.onSwitch?.(page);
    return { ok: true, message: `已切换到标签页 #${index}（${page.url()}）` };
  }

  /** Number of tabs opened during the session (the initial page excluded). */
  openedCount(): number {
    return this.openedPages.size;
  }

  /**
   * Wait (bounded) for a page event to land: window.open's `context.on('page')` fires asynchronously after
   * the triggering click resolves, so reading the tab list immediately would miss the very tab we want
   * to report. Returns as soon as a new page shows up.
   */
  async waitForOpened(timeoutMs = 250, baselineCount = this.openedPages.size): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.openedPages.size <= baselineCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * The pages opened during one action's window [t0, t1] — the attribution the "effect" record rests on:
   * a click that opened a tab is recorded as such instead of leaving the model to infer it from an
   * unchanged page.
   */
  takeOpenedBetween(t0: number, t1: number): Page[] {
    return [...this.openedPages].filter((p) => {
      const at = this.addedAt.get(p);
      return at !== undefined && at >= t0 && at <= t1;
    });
  }
}
