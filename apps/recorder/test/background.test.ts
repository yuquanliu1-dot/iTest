import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Unit tests for the session/transport layer of background.js.
 *
 * Covers the three "silent step loss" paths from the b0dbb886 family:
 *  ① WS gate dropping steps → queue + re-send on connect;
 *  ② MV3 SW being reclaimed → session state persisted to storage.session, resumed with the same sessionId on wake;
 *  ③ popup ack false success → step messages changed to end-to-end receipts.
 *
 * background.js is a plain JS ESM that touches chrome.* at the top level, so stubs are installed here before a dynamic import.
 */

/** chrome API stubs: only the surface background.js actually uses. */
type MsgListener = (msg: any, sender: any, sendResponse: (r?: any) => void) => boolean | void;
type AnyFn = (...args: any[]) => any;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0; // CONNECTING
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
    // The server closes the connection when it receives finish (the msg.type === 'finish' branch in apps/api/src/recorder/ws.ts)
    if (data.includes('"type":"finish"')) this.close();
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  /** Simulates the server accepting the connection */
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Simulates the connection being dropped */
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  payloads(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

interface FakeState {
  listeners: MsgListener[];
  sentToTabs: Array<{ tabId: number; msg: any }>;
  createdTabs: any[];
  /** chrome.tabs event listeners, captured so a case can drive real navigation / new-tab / close events. */
  tabListeners: { updated: AnyFn[]; created: AnyFn[]; removed: AnyFn[] };
  /** executeScript calls (panel injection), plus per-tab statuses the fake chrome.tabs.get reports. */
  executed: Array<{ tabId: number; files: string[] }>;
  tabStatus: Record<number, string>;
}

function createFakeChrome(sessionStore: Record<string, any>) {
  const state: FakeState = {
    listeners: [],
    sentToTabs: [],
    createdTabs: [],
    tabListeners: { updated: [], created: [], removed: [] },
    executed: [],
    tabStatus: {},
  };
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn: MsgListener) => { state.listeners.push(fn); } },
      onInstalled: { addListener: () => {} },
      lastError: undefined as any,
      getURL: (p: string) => `chrome-extension://fake/${p}`,
    },
    storage: {
      session: {
        async get(key: string) {
          return key in sessionStore ? { [key]: sessionStore[key] } : {};
        },
        async set(obj: Record<string, any>) {
          Object.assign(sessionStore, obj);
        },
        async remove(key: string) {
          delete sessionStore[key];
        },
      },
      sync: {
        async get() { return {}; },
        async set() {},
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      onUpdated: { addListener: (fn: AnyFn) => { state.tabListeners.updated.push(fn); } },
      onCreated: { addListener: (fn: AnyFn) => { state.tabListeners.created.push(fn); } },
      onRemoved: { addListener: (fn: AnyFn) => { state.tabListeners.removed.push(fn); } },
      async sendMessage(tabId: number, msg: any, cb?: (r?: any) => void) {
        state.sentToTabs.push({ tabId, msg });
        cb?.(undefined);
      },
      create(opts: any, cb?: (tab: any) => void) {
        const tab = { id: 4242, ...opts };
        state.createdTabs.push(tab);
        cb?.(tab);
      },
      async get(tabId: number) {
        if (tabId in state.tabStatus) return { id: tabId, windowId: 1, status: state.tabStatus[tabId] };
        if (tabId === 4242) return { id: 4242, windowId: 1 };
        throw new Error('no such tab');
      },
      async update() {},
    },
    scripting: {
      async getRegisteredContentScripts() { return []; },
      async registerContentScripts() {},
      async unregisterContentScripts() {},
      async executeScript(opts: any) {
        state.executed.push({ tabId: opts?.target?.tabId, files: opts?.files ?? [] });
        return [];
      },
    },
    windows: { create() {}, async update() {} },
    i18n: { getMessage: (k: string) => k },
  };
  return { chrome, state };
}

/** Waits several microtask rounds: the await chains inside handlers must finish. */
async function tick(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** Sends a message to background and waits for its receipt. */
function send(state: FakeState, msg: any, sender: any = { tab: { id: 77 } }): Promise<any> {
  const listener = state.listeners[state.listeners.length - 1]!;
  return new Promise((resolve) => {
    listener(msg, sender, resolve);
  });
}

const SESSION = {
  wsUrl: 'ws://sut/recorder',
  sessionId: 'sid-1',
  token: 'tok-1',
  mode: 'fresh',
  targetUrl: 'http://sut/login',
};

const CLICK = { kind: 'click', locator: [{ strategy: 'css', value: '#login' }] };

describe('background — 录制会话与步骤投递', () => {
  let sessionStore: Record<string, any>;

  beforeEach(() => {
    vi.resetModules();
    FakeWebSocket.instances = [];
    sessionStore = {};
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
    delete (globalThis as any).WebSocket;
  });

  async function load(session: Record<string, any> = {}) {
    const { chrome, state } = createFakeChrome(sessionStore);
    (globalThis as any).chrome = chrome;
    (globalThis as any).WebSocket = FakeWebSocket;
    // background.js is a plain JS module (no .d.ts in the repo); the test only cares about its side effects
    // @ts-expect-error no type declaration found for '../background.js'
    await import('../background.js');
    await tick();
    return { chrome, state };
  }

  it('连接未就绪时步骤入队而不是丢弃，连上后按序补发', async () => {
    const { state } = await load();
    // start: connection not accepted yet
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    expect(sock.url).toContain('sessionId=sid-1');

    // A step arrives while the connection is not ready: background accepts it (not dropped), but has not sent it yet
    const resp = await send(state, { type: 'step', dsl: CLICK });
    expect(resp.ok).toBe(true);
    expect(sock.sent).toHaveLength(0);

    // Connection established → re-send queued steps
    sock.accept();
    await tick();
    expect(sock.payloads().map((p) => p.step.action.kind)).toEqual(['click']);
    await startPromise;
  });

  it('断线期间的多步在重连后按原序补发', async () => {
    vi.useFakeTimers();
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    // Connection dropped
    sock.drop();
    await tick();

    // Two steps arrive while disconnected → queued
    const r1 = await send(state, { type: 'step', dsl: CLICK });
    const r2 = await send(state, { type: 'step', dsl: { kind: 'fill', locator: [], value: 'a' } });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(sock.sent).toHaveLength(0);

    // Auto-reconnect after 1s backoff
    await vi.advanceTimersByTimeAsync(1000);
    const sock2 = FakeWebSocket.instances[1]!;
    expect(sock2.url).toContain('sessionId=sid-1');
    sock2.accept();
    await tick();

    expect(sock2.payloads().map((p) => p.step.action.kind)).toEqual(['click', 'fill']);
  });

  it('SW 被回收后按 storage.session 恢复会话并继续投递步骤', async () => {
    // Simulates the session snapshot written by the previous SW round
    sessionStore.recordingSession = {
      wsUrl: 'ws://sut/recorder',
      sessionId: 'sid-9',
      token: 'tok-9',
      mode: 'fresh',
      incognito: false,
      webTabId: 77,
      recordingTabId: 4242,
      recordingTabs: [],
      nextTabIndex: 1,
      paused: false,
      stepCount: 3,
      pending: [],
    };
    const { state } = await load();
    // Reconnects with the same sessionId on restore (the server resumes writing based on it)
    const sock = FakeWebSocket.instances[0]!;
    expect(sock.url).toContain('sessionId=sid-9');
    sock.accept();
    await tick();

    // Steps arriving after restore are delivered as usual (no longer swallowed by the empty gate)
    const resp = await send(state, { type: 'step', dsl: CLICK });
    expect(resp.ok).toBe(true);
    expect(sock.payloads().map((p) => p.step.action.kind)).toEqual(['click']);
  });

  it('录制选项由后台持有：改设置后新帧/新面板沿用同一份', async () => {
    // A navigation destroys the panel and the recorder together, so the options live in the background: the new
    // document's frame gets them in the announce reply, the re-injected panel gets them back through get-state.
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    const setResp = await send(state, { type: 'set-options', options: { recordHover: true, fillFlushMs: 500 } });
    expect(setResp.ok).toBe(true);

    // The re-injected panel reads them back
    const st = await send(state, { type: 'get-state' });
    expect(st.options).toEqual({ recordHover: true, fillFlushMs: 500 });

    // The new document's frame starts with them
    const ann = await send(state, { type: 'frame-announce', token: 'tok-a', parentToken: null }, { tab: { id: 4242 } });
    expect(ann.recording).toBe(true);
    expect(ann.options).toEqual({ recordHover: true, fillFlushMs: 500 });

    // Stopping the session clears them — the next session starts from the defaults
    await send(state, { type: 'stop', from: 'panel' });
    await tick(10);
    const after = await send(state, { type: 'get-state' });
    expect(after.options).toEqual({});
  });

  it('SW 被回收后录制选项一并恢复', async () => {
    sessionStore.recordingSession = {
      wsUrl: 'ws://sut/recorder',
      sessionId: 'sid-9',
      token: 'tok-9',
      mode: 'fresh',
      incognito: false,
      webTabId: 77,
      recordingTabId: 4242,
      recordingTabs: [],
      nextTabIndex: 1,
      paused: false,
      stepCount: 3,
      options: { recordHover: true, fillFlushMs: 500 },
      pending: [],
    };
    const { state } = await load();
    // The restored session reconnects; the socket has to be accepted before the session state is served.
    FakeWebSocket.instances[0]!.accept();
    await tick();
    const st = await send(state, { type: 'get-state' });
    expect(st.options).toEqual({ recordHover: true, fillFlushMs: 500 });
  });

  it('没有活动会话时明确回失败（不再假成功）', async () => {
    const { state } = await load();
    const resp = await send(state, { type: 'step', dsl: CLICK });
    expect(resp.ok).toBe(false);
    expect(typeof resp.error).toBe('string');
    expect(resp.error.length).toBeGreaterThan(0);
  });

  it('stop 会发 finish 并清掉持久化的会话', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    expect(sessionStore.recordingSession).toBeTruthy();

    const stopPromise = send(state, { type: 'stop', from: 'panel' });
    await tick(10);
    await stopPromise;

    expect(sock.payloads().some((p) => p.type === 'finish')).toBe(true);
    expect(sessionStore.recordingSession).toBeUndefined();
  });

  it('会话内的广播（暂停/步数/停止）覆盖全部标签页，派生标签页不被漏掉', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    // The main tab opens a derived tab (target=_blank): it joins the session as tab#1
    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    // Pause: both tabs' recorders and panels must be switched
    state.sentToTabs.length = 0;
    await send(state, { type: 'pause' }, { tab: { id: 4242 } });
    await tick(4);
    expect(state.sentToTabs.filter((m) => m.msg.type === 'pause').map((m) => m.tabId).sort()).toEqual([4242, 5555]);

    // Step count: both panels' counters advance
    state.sentToTabs.length = 0;
    await send(state, { type: 'step', dsl: CLICK }, { tab: { id: 4242 } });
    await tick(4);
    expect(state.sentToTabs.filter((m) => m.msg.type === 'step-count').map((m) => m.tabId).sort()).toEqual([4242, 5555]);

    // Stop: the derived tab's panel must disappear too (otherwise it keeps capturing and every step is rejected as "not recording")
    state.sentToTabs.length = 0;
    await send(state, { type: 'stop', from: 'panel' }, { tab: { id: 4242 } });
    await tick(20);
    expect(state.sentToTabs.filter((m) => m.msg.type === 'stop').map((m) => m.tabId).sort()).toEqual([4242, 5555]);
  });

  it('面板内联生成的步骤按发起它的标签页记 tabRef（派生标签页不落到主标签）', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    // An assertion generated inline in the derived tab's panel
    await send(state, { type: 'emit-step', dsl: { kind: 'assertVisible', locator: [] }, url: 'http://sut/detail' }, { tab: { id: 5555 } });
    await tick(4);
    const payloads = FakeWebSocket.instances[0]!.payloads();
    expect(payloads.at(-1)!.step.tabRef).toBe('sid-1|tab#1');

    // An assertion generated inline in the main tab's panel stays on tab#0
    await send(state, { type: 'emit-step', dsl: { kind: 'assertVisible', locator: [] }, url: 'http://sut/login' }, { tab: { id: 4242 } });
    await tick(4);
    expect(FakeWebSocket.instances[0]!.payloads().at(-1)!.step.tabRef).toBe('sid-1|tab#0');
  });

  it('派生标签页里再打开的标签页同样加入会话（opener 可以是会话内任意标签）', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();
    // Opened from the derived tab (tab#1), not from the main tab
    for (const fn of state.tabListeners.created) fn({ id: 6666, openerTabId: 5555 });
    await tick();

    const st = await send(state, { type: 'get-state' });
    expect(st.tabs).toEqual([
      { tabId: 5555, tabRef: 'sid-1|tab#1' },
      { tabId: 6666, tabRef: 'sid-1|tab#2' },
    ]);
    const opened = FakeWebSocket.instances[0]!.payloads().filter((p) => p.type === 'tab-event');
    expect(opened.map((p) => p.event.tabRef)).toEqual(['sid-1|tab#1', 'sid-1|tab#2']);
  });

  it('关掉会话内的派生标签页录成 closeTab 步骤（回放才能真正关掉它）', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    // The user closes the derived tab: recorded as a step so replay can close the same tab
    state.sentToTabs.length = 0;
    for (const fn of state.tabListeners.removed) fn(5555);
    await tick(4);

    const step = sock.payloads().find((p) => p.type === 'step' && p.step.action.kind === 'closeTab');
    expect(step?.step.tabRef).toBe('sid-1|tab#1');
    expect(step?.step.action.tabRef).toBe('sid-1|tab#1');
    expect(step?.step.url).toBe(null);

    // The step counter advances on every session panel
    expect(state.sentToTabs.some((m) => m.msg.type === 'step-count')).toBe(true);
  });

  it('暂停时关标签页不产 closeTab 步骤；关掉主标签页只结束会话不产步骤', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    await send(state, { type: 'pause' }, { tab: { id: 4242 } });
    await tick(4);
    for (const fn of state.tabListeners.removed) fn(5555);
    await tick(4);
    expect(sock.payloads().some((p) => p.type === 'step' && p.step.action.kind === 'closeTab')).toBe(false);

    await send(state, { type: 'resume' }, { tab: { id: 4242 } });
    await tick(4);
    // Closing the main recording tab is not a step: it just ends recording
    for (const fn of state.tabListeners.removed) fn(4242);
    await tick(4);
    expect(sock.payloads().some((p) => p.type === 'step' && p.step.action.kind === 'closeTab')).toBe(false);
  });

  it('跨标签页的连续步骤之间自动记 switchTab（同标签不重复记，切回原标签也记）', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    // tab#0 click → tab#1 click, click (same tab: no extra switch) → tab#0 click
    await send(state, { type: 'step', dsl: CLICK, tabRef: 'sid-1|tab#0' }, { tab: { id: 4242 } });
    await send(state, { type: 'step', dsl: CLICK, tabRef: 'sid-1|tab#1' }, { tab: { id: 5555 } });
    await send(state, { type: 'step', dsl: CLICK, tabRef: 'sid-1|tab#1' }, { tab: { id: 5555 } });
    await send(state, { type: 'step', dsl: CLICK, tabRef: 'sid-1|tab#0' }, { tab: { id: 4242 } });
    await tick(8);

    const steps = sock.payloads().filter((p) => p.type === 'step').map((p) => p.step);
    expect(steps.map((s) => s.action.kind)).toEqual(['click', 'switchTab', 'click', 'click', 'switchTab', 'click']);
    // The switch step names its target tab on both the row and the action; url stays null (it is not a navigation)
    expect(steps[1].tabRef).toBe('sid-1|tab#1');
    expect(steps[1].action.tabRef).toBe('sid-1|tab#1');
    expect(steps[1].url).toBe(null);
    expect(steps[4].action.tabRef).toBe('sid-1|tab#0');
    // The step counter advances for the switch step as well
    const st = await send(state, { type: 'get-state' });
    expect(st.stepCount).toBe(6);
  });

  it('面板内联步骤同样按发起标签页补记 switchTab（派生标签页的断言不落到主标签）', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    const sock = FakeWebSocket.instances[0]!;
    sock.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 5555, openerTabId: 4242 });
    await tick();

    await send(state, { type: 'step', dsl: CLICK, tabRef: 'sid-1|tab#0' }, { tab: { id: 4242 } });
    await send(state, { type: 'emit-step', dsl: { kind: 'assertVisible', locator: [] }, url: null }, { tab: { id: 5555 } });
    await tick(8);

    const steps = sock.payloads().filter((p) => p.type === 'step').map((p) => p.step);
    expect(steps.map((s) => s.action.kind)).toEqual(['click', 'switchTab', 'assertVisible']);
    expect(steps[1].action.tabRef).toBe('sid-1|tab#1');
  });

  it('会话外标签页打开的页面不加入会话', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    for (const fn of state.tabListeners.created) fn({ id: 7777, openerTabId: 9999 });
    await tick();

    const st = await send(state, { type: 'get-state' });
    expect(st.tabs).toEqual([]);
  });

  it('SW 回收唤醒时新建的标签页仍被收养（onCreated 早于会话恢复完成）', async () => {
    sessionStore.recordingSession = {
      wsUrl: 'ws://sut/recorder',
      sessionId: 'sid-9',
      token: 'tok-9',
      mode: 'fresh',
      incognito: false,
      webTabId: 77,
      recordingTabId: 4242,
      recordingTabs: [],
      nextTabIndex: 1,
      paused: false,
      stepCount: 2,
      pending: [],
    };
    const { state } = await load();
    // The restore's socket is still connecting: `ready` has not completed, so a synchronous decision would see recordingTabId=null
    expect(FakeWebSocket.instances).toHaveLength(1);
    for (const fn of state.tabListeners.created) fn({ id: 6666, openerTabId: 4242 });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick(8);

    const st = await send(state, { type: 'get-state' });
    expect(st.recording).toBe(true);
    expect(st.tabs).toEqual([{ tabId: 6666, tabRef: 'sid-9|tab#1' }]);
  });

  it('页面已加载完才被收养的标签页补注入面板', async () => {
    const { state } = await load();
    const startPromise = send(state, { type: 'start', session: SESSION });
    await tick();
    FakeWebSocket.instances[0]!.accept();
    await tick();
    await startPromise;

    state.tabStatus[6666] = 'complete'; // finished loading before adoption (restore window): its onUpdated was already missed
    for (const fn of state.tabListeners.created) fn({ id: 6666, openerTabId: 4242 });
    await tick(10);

    expect(state.executed.filter((e) => e.tabId === 6666 && e.files.includes('content/panel.js'))).toHaveLength(1);
    expect(state.sentToTabs.some((m) => m.tabId === 6666 && m.msg.type === 'start')).toBe(true);
  });

  it('录制标签页已关时恢复即判定录制结束并清会话', async () => {
    sessionStore.recordingSession = {
      wsUrl: 'ws://sut/recorder',
      sessionId: 'sid-9',
      token: 'tok-9',
      mode: 'fresh',
      incognito: false,
      webTabId: 77,
      recordingTabId: 9999, // already closed by the user
      recordingTabs: [],
      nextTabIndex: 1,
      paused: false,
      stepCount: 3,
      pending: [],
    };
    const { state } = await load();
    await tick();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(sessionStore.recordingSession).toBeUndefined();
    const resp = await send(state, { type: 'step', dsl: CLICK });
    expect(resp.ok).toBe(false);
  });
});
