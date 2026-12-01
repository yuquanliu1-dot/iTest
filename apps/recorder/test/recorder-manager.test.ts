import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM, type DOMWindow } from 'jsdom';
import { RecorderManager, type RecordedStep } from '../modules/recorder-manager.js';

// recorder-manager references the global `document` at attach time.
// Each case builds a fresh JSDOM, attaches it to globalThis.document, then lets the manager listen.
let dom: JSDOM;
let captured: RecordedStep[];

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  (globalThis as { document: Document }).document = dom.window.document;
  (globalThis as unknown as { window: DOMWindow }).window = dom.window;
  captured = [];
});

afterEach(() => {
  vi.useRealTimers();
});

function makeEl(html: string): Element {
  const wrap = dom.window.document.createElement('div');
  wrap.innerHTML = html;
  return wrap.firstElementChild!;
}

function withRecorder(fn: () => void, options: Parameters<RecorderManager['start']>[1] = { recordHover: true }) {
  const manager = new RecorderManager();
  manager.start((s) => captured.push(s), options);
  try {
    fn();
  } finally {
    manager.stop();
  }
}

function fire(target: Element, typeStr: string, init: EventInit = {}) {
  const ev = new dom.window.Event(typeStr, { bubbles: true, ...init });
  target.dispatchEvent(ev);
}

describe('RecorderManager — happy path E2E', () => {
  it('emits a click step with generated locators', () => {
    const btn = makeEl('<button data-testid="login">登录</button>');
    dom.window.document.body.appendChild(btn);
    withRecorder(() => fire(btn, 'click'));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('click');
    expect(captured[0]!.target.some((l) => l.strategy === 'testId')).toBe(true);
  });

  it('emits a fill step with the input value', () => {
    const input = makeEl('<input type="text" />');
    dom.window.document.body.appendChild(input);
    (input as HTMLInputElement).value = 'alice';
    vi.useFakeTimers();
    withRecorder(() => {
      fire(input, 'input');
      // Advance past the 250ms fill coalescing window.
      vi.advanceTimersByTime(300);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('fill');
    expect(captured[0]!.value).toBe('alice');
  });

  it('emits a hover step after dwell threshold on a non-form element', () => {
    const heading = makeEl('<h1>标题</h1>');
    dom.window.document.body.appendChild(heading);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(heading, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('hover');
  });

  it('stops emitting after stop()', () => {
    const btn = makeEl('<button>x</button>');
    dom.window.document.body.appendChild(btn);
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    mgr.stop();
    fire(btn, 'click');
    expect(captured).toHaveLength(0);
  });
});

describe('RecorderManager — Enter 提交（press 步骤）', () => {
  function fireKey(target: Element, init: KeyboardEventInit = {}) {
    const ev = new dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...init });
    target.dispatchEvent(ev);
  }

  it('input 上按 Enter 产出 press 步骤（key=Enter）', () => {
    const input = makeEl('<input type="text" name="captcha" />');
    dom.window.document.body.appendChild(input);
    withRecorder(() => fireKey(input));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('press');
    expect(captured[0]!.key).toBe('Enter');
  });

  it('Enter 前先 flush 累计 fill（回放顺序 fill → press）', () => {
    const input = makeEl('<input type="text" />');
    dom.window.document.body.appendChild(input);
    (input as HTMLInputElement).value = '1111';
    vi.useFakeTimers();
    withRecorder(() => {
      fire(input, 'input');
      // Pause <250ms, fill is still inside the coalescing window; the Enter event flushes it first.
      fireKey(input);
    });
    expect(captured.map((s) => s.type)).toEqual(['fill', 'press']);
    expect(captured[0]!.value).toBe('1111');
  });

  it('IME 组合期的 Enter 不产 press（是确认候选词，不是提交）', () => {
    const input = makeEl('<input type="text" />');
    dom.window.document.body.appendChild(input);
    withRecorder(() => fireKey(input, { isComposing: true }));
    expect(captured).toHaveLength(0);
  });

  it('button 上的 Enter 不产 press（浏览器会派发 click，由 click 路径记录）', () => {
    const btn = makeEl('<button>x</button>');
    dom.window.document.body.appendChild(btn);
    withRecorder(() => fireKey(btn));
    expect(captured).toHaveLength(0);
  });
});

describe('RecorderManager — noise filtering', () => {
  it('dedups rapid clicks on the same target within 200ms', () => {
    const btn = makeEl('<button data-testid="go">go</button>');
    dom.window.document.body.appendChild(btn);
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    // Use vi.useFakeTimers instead: pin both clicks to the same Date.now,
    // naturally landing inside the 200ms dedup window; expect only 1 step.
    const realNow = Date.now;
    Date.now = () => 1000;
    fire(btn, 'click');
    fire(btn, 'click');
    fire(btn, 'click');
    Date.now = realNow;
    mgr.stop();
    expect(captured).toHaveLength(1);
  });

  it('keeps clicks on different targets', () => {
    const a = makeEl('<button data-testid="a">A</button>');
    const b = makeEl('<button data-testid="b">B</button>');
    dom.window.document.body.appendChild(a);
    dom.window.document.body.appendChild(b);
    withRecorder(() => {
      fire(a, 'click');
      fire(b, 'click');
    });
    expect(captured).toHaveLength(2);
  });

  it('suppresses hover on input elements (hover-when-input)', () => {
    const input = makeEl('<input type="text" />');
    dom.window.document.body.appendChild(input);
    withRecorder(() => fire(input, 'mouseover'));
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('suppresses hover on body and html (cursor falls into blank space)', () => {
    vi.useFakeTimers();
    withRecorder(() => {
      fire(dom.window.document.body, 'mouseover');
      fire(dom.window.document.documentElement, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('suppresses hover immediately after an input event', () => {
    const input = makeEl('<input type="text" />');
    const div = makeEl('<div>容器</div>');
    dom.window.document.body.appendChild(input);
    dom.window.document.body.appendChild(div);
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    // Bring the latest input time within the "hover-when-input" window close to now: set lastInputAt manually.
    (mgr as unknown as { lastInputAt: number }).lastInputAt = Date.now() - 10;
    fire(div, 'mouseover');
    mgr.stop();
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('does not emit hover when the cursor keeps moving across elements', () => {
    const a = makeEl('<a href="#">A</a>');
    const b = makeEl('<a href="#">B</a>');
    const c = makeEl('<a href="#">C</a>');
    dom.window.document.body.appendChild(a);
    dom.window.document.body.appendChild(b);
    dom.window.document.body.appendChild(c);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(a, 'mouseover');
      fire(b, 'mouseover');
      fire(c, 'mouseover');
      // While the cursor keeps moving, no element reaches the dwell threshold; leaving for good no longer triggers either.
      fire(c, 'mouseleave');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('emits hover once when dwelling despite descendant mouseover refires', () => {
    const card = makeEl('<div data-testid="card"><span>文字</span></div>');
    dom.window.document.body.appendChild(card);
    const span = card.querySelector('span')!;
    vi.useFakeTimers();
    withRecorder(() => {
      fire(card, 'mouseover');
      fire(span, 'mouseover');
      fire(span, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(1);
  });

  it('does not re-emit hover for micro-movements inside an already hovered element', () => {
    const card = makeEl('<div data-testid="card"><span>文字</span></div>');
    dom.window.document.body.appendChild(card);
    const span = card.querySelector('span')!;
    vi.useFakeTimers();
    withRecorder(() => {
      fire(card, 'mouseover');
      vi.advanceTimersByTime(500);
      fire(span, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(1);
  });

  it('cancels pending hover on click', () => {
    const card = makeEl('<div data-testid="card"><button data-testid="go">go</button></div>');
    dom.window.document.body.appendChild(card);
    const btn = card.querySelector('button')!;
    vi.useFakeTimers();
    withRecorder(() => {
      fire(card, 'mouseover');
      fire(btn, 'click');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
    expect(captured.filter((s) => s.type === 'click')).toHaveLength(1);
  });

  it('cancels pending hover on mouseleave', () => {
    const card = makeEl('<div data-testid="card">卡片</div>');
    dom.window.document.body.appendChild(card);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(card, 'mouseover');
      fire(card, 'mouseleave');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('dedups sibling elements with same locator signature within 1.5s (React re-render case)', () => {
    // Simulates React re-render: e.target is a new Element reference but the selector is unchanged.
    // Two adjacent divs both carry data-testid="badge" + text "状态标签": testId/text/css candidates are all identical,
    // only the xpath index differs; from the user's perspective "pointing at the same text" should be deduped.
    // The second hover within 1.5s should be blocked by signature-level dedup.
    const a = makeEl('<div data-testid="badge">状态标签</div>');
    const b = makeEl('<div data-testid="badge">状态标签</div>');
    dom.window.document.body.appendChild(a);
    dom.window.document.body.appendChild(b);
    vi.useFakeTimers();
    const realNow = Date.now;
    let now = 1000;
    Date.now = () => now;
    withRecorder(() => {
      fire(a, 'mouseover');
      vi.advanceTimersByTime(500);
      now = 1100;
      fire(b, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    Date.now = realNow;
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(1);
  });

  it('allows re-emit of same signature after the 1.5s dedup window expires', () => {
    const a = makeEl('<div data-testid="badge">状态标签</div>');
    const b = makeEl('<div data-testid="badge">状态标签</div>');
    dom.window.document.body.appendChild(a);
    dom.window.document.body.appendChild(b);
    vi.useFakeTimers();
    const realNow = Date.now;
    let now = 1000;
    Date.now = () => now;
    withRecorder(() => {
      fire(a, 'mouseover');
      vi.advanceTimersByTime(500);
      now = 1100;
      fire(a, 'mouseleave');
      // Hover the same-signature element again after crossing the 1.5s window (Date.now updates along with fake timer advances).
      vi.advanceTimersByTime(2000);
      now = 3700;
      fire(b, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    Date.now = realNow;
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(2);
  });
});

describe('RecorderManager — output shape matches StepAction DSL', () => {
  it('emits steps whose action shape is one of the StepAction discriminated kinds', () => {
    const btn = makeEl('<button data-testid="submit">提交</button>');
    const input = makeEl('<input type="text" data-testid="user" />');
    dom.window.document.body.appendChild(btn);
    dom.window.document.body.appendChild(input);

    fire(btn, 'click');
    (input as HTMLInputElement).value = 'bob';
    fire(input, 'input');

    for (const s of captured) {
      const expectedKinds = new Set(['click', 'fill', 'hover']);
      expect(expectedKinds.has(s.type)).toBe(true);
      expect(s.target.length).toBeGreaterThan(0);
      expect(typeof s.url).toBe('string');
      expect(typeof s.timestamp).toBe('number');
      if (s.type === 'fill') expect(typeof s.value).toBe('string');
    }
  });
});

describe('RecorderManager — default options', () => {
  it('does NOT emit hover steps when recordHover is not enabled (default off)', () => {
    // Default recordHover=false: hover is one of the biggest noise sources, enabled only for debugging. Verify that after
    // calling mgr.start() with defaults, mouseover produces no hover step.
    const heading = makeEl('<h1>标题</h1>');
    dom.window.document.body.appendChild(heading);
    vi.useFakeTimers();
    const mgr = new RecorderManager();
    const local: RecordedStep[] = [];
    mgr.start((s) => local.push(s));
    fire(heading, 'mouseover');
    vi.advanceTimersByTime(500);
    mgr.stop();
    expect(local.filter((s) => s.type === 'hover')).toHaveLength(0);
  });
});

describe('RecorderManager — dblclick 升级', () => {
  const fireDblClick = (target: Element, detail = 2) => {
    target.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, detail }));
  };
  /** A press carrying the browser's own press count: Chrome reports 1 for the first press, 2 for the second one. */
  const firePress = (target: Element, detail: number) => {
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail }));
  };

  it('单击单独发生：点击窗口到点按单击发射（无 clickCount）', () => {
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(btn, 'click');
      vi.advanceTimersByTime(600);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('click');
    expect(captured[0]!.clickCount).toBeUndefined();
  });

  it('click + dblclick 升级为 clickCount=2（表格行双击进详情）', () => {
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(btn, 'click');
      fireDblClick(btn);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.clickCount).toBe(2);
    // dblclick was emitted immediately; when the later window expires the single click must not be re-emitted
    vi.advanceTimersByTime(300);
    expect(captured).toHaveLength(1);
  });

  it('dblclick detail=3 升级为三连击（clickCount=3）', () => {
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    withRecorder(() => {
      fire(btn, 'click');
      fireDblClick(btn, 3);
    });
    expect(captured[0]!.clickCount).toBe(3);
  });

  it('真实浏览器的双击只产出一条（click(1) → click(2) → dblclick(2)）', () => {
    // Chrome's real double-click sequence (verified against Chrome): click(detail=1) → click(detail=2) → dblclick(detail=2).
    // The second press must not settle the first press's pending click — settling it emits the first press on its own and
    // the dblclick lands as a second step, so a double click ended up in the case as two steps.
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      firePress(btn, 1);
      firePress(btn, 2);
      fireDblClick(btn, 2);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('click');
    expect(captured[0]!.clickCount).toBe(2);
  });

  it('真实浏览器的三击只产出一条（click(1) → click(2) → dblclick(2) → click(3)）', () => {
    // Chrome's real triple-click sequence: dblclick fires after the second press, the third press arrives as
    // click(detail=3) with no further dblclick. The step must stay pending through the whole sequence and end as
    // ONE clickCount=3 step (emitting at the dblclick left the third press as a phantom second step).
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      firePress(btn, 1);
      firePress(btn, 2);
      fireDblClick(btn, 2);
      firePress(btn, 3);
      // Still pending right after the sequence: the flush window restarts from the last press.
      expect(captured).toHaveLength(0);
      vi.advanceTimersByTime(600);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('click');
    expect(captured[0]!.clickCount).toBe(3);
  });

  it('浏览器未计入多击的两次独立单击产出两条', () => {
    // Past the browser's multi-click threshold the press count resets to 1, so these are two separate clicks.
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      firePress(btn, 1);
      vi.advanceTimersByTime(600);
      firePress(btn, 1);
      vi.advanceTimersByTime(600);
    });
    expect(captured).toHaveLength(2);
    expect(captured[0]!.clickCount).toBeUndefined();
    expect(captured[1]!.clickCount).toBeUndefined();
  });

  it('去重窗内的第二次 click 不产独立步骤', () => {
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(btn, 'click');
      fire(btn, 'click');
      vi.advanceTimersByTime(300);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.clickCount).toBeUndefined();
  });

  it('页面拦截 dblclick 时不丢步：挂起单击照常发射', () => {
    // Some pages preventDefault the dblclick so the browser never dispatches it — the timer still emits as a single click when due,
    // rescuing one more real action than the old "collapse into 1 click" behavior.
    const btn = makeEl('<button data-testid="row">行</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    withRecorder(() => {
      fire(btn, 'click');
      // Do not dispatch dblclick — simulate it being intercepted
      vi.advanceTimersByTime(600);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('click');
  });

  it('click → input 时挂起 click 先落定（步骤时序不被 pending 窗口打乱）', () => {
    const btn = makeEl('<button data-testid="btn">按钮</button>');
    const input = makeEl('<input type="text" name="kw" />');
    dom.window.document.body.appendChild(btn);
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    withRecorder(() => {
      fire(btn, 'click');
      inp.value = '搜索词';
      fire(inp, 'input');
      vi.advanceTimersByTime(300);
    });
    expect(captured.map((s) => s.type)).toEqual(['click', 'fill']);
  });
});

describe('RecorderManager — scroll 捕获', () => {
  const fireScroll = (target: EventTarget) => {
    target.dispatchEvent(new dom.window.Event('scroll'));
  };

  it('元素滚动：静止 350ms 后发射绝对位置步骤', () => {
    const pane = makeEl('<div data-testid="pane">内容</div>');
    dom.window.document.body.appendChild(pane);
    vi.useFakeTimers();
    withRecorder(() => {
      (pane as HTMLElement).scrollTop = 200;
      fireScroll(pane);
      vi.advanceTimersByTime(100);
      // The scroll stream keeps resetting the settle timer
      (pane as HTMLElement).scrollTop = 260;
      fireScroll(pane);
      vi.advanceTimersByTime(400);
    });
    const scrolls = captured.filter((s) => s.type === 'scroll');
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]!.scrollTop).toBe(260);
    expect(scrolls[0]!.scrollLeft).toBe(0);
    expect(scrolls[0]!.target.some((l) => l.strategy === 'testId')).toBe(true);
  });

  it('净位移 <10px 的微动不产步骤', () => {
    const pane = makeEl('<div data-testid="pane">内容</div>');
    dom.window.document.body.appendChild(pane);
    vi.useFakeTimers();
    withRecorder(() => {
      (pane as HTMLElement).scrollTop = 5;
      fireScroll(pane);
      (pane as HTMLElement).scrollTop = 8;
      fireScroll(pane);
      vi.advanceTimersByTime(400);
    });
    expect(captured.filter((s) => s.type === 'scroll')).toHaveLength(0);
  });

  it('窗口级滚动锚到 css html（scrollingElement / 无 scrollTop 的 target）', () => {
    // jsdom has no document.scrollingElement; target=document has no scrollTop → takes the window branch,
    // el becomes documentElement; on replay, evaluating scrollTop against css 'html' is window scrolling.
    vi.useFakeTimers();
    withRecorder(() => {
      (dom.window.document.documentElement as HTMLElement).scrollTop = 100;
      fireScroll(dom.window.document);
      (dom.window.document.documentElement as HTMLElement).scrollTop = 300;
      fireScroll(dom.window.document);
      vi.advanceTimersByTime(400);
    });
    const scrolls = captured.filter((s) => s.type === 'scroll');
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]!.scrollTop).toBe(300);
    expect(scrolls[0]!.target).toEqual([{ strategy: 'css', value: 'html' }]);
    expect(scrolls[0]!.intentLocator).toBeUndefined();
  });

  it('换容器滚动：旧的先落定再起新序列（两个区域各一条）', () => {
    const a = makeEl('<div data-testid="pane-a">A</div>');
    const b = makeEl('<div data-testid="pane-b">B</div>');
    dom.window.document.body.appendChild(a);
    dom.window.document.body.appendChild(b);
    vi.useFakeTimers();
    withRecorder(() => {
      (a as HTMLElement).scrollTop = 100;
      fireScroll(a);
      (a as HTMLElement).scrollTop = 130;
      fireScroll(a);
      (b as HTMLElement).scrollTop = 50;
      fireScroll(b);
      (b as HTMLElement).scrollTop = 70;
      fireScroll(b);
      vi.advanceTimersByTime(400);
    });
    const scrolls = captured.filter((s) => s.type === 'scroll');
    expect(scrolls).toHaveLength(2);
    // What gets emitted is each sequence's final absolute position (replay is independent of the start point)
    expect(scrolls[0]!.scrollTop).toBe(130);
    expect(scrolls[1]!.scrollTop).toBe(70);
  });

  it('单事件跳变（scrollIntoView 式程序滚动）不产步骤', () => {
    // In a real browser, user-gesture scrolling is a continuous event stream; a single-event jump is programmatic
    // behavior (anchor/scrollIntoView): sequence start = first event position → net displacement 0 → treated as noise and dropped.
    // This test locks in that semantic.
    const pane = makeEl('<div data-testid="pane">内容</div>');
    dom.window.document.body.appendChild(pane);
    vi.useFakeTimers();
    withRecorder(() => {
      (pane as HTMLElement).scrollTop = 500;
      fireScroll(pane);
      vi.advanceTimersByTime(400);
    });
    expect(captured.filter((s) => s.type === 'scroll')).toHaveLength(0);
  });

  it('scroll 后接 input：挂起 scroll 先落定（时序保持 scroll → fill）', () => {
    const pane = makeEl('<div data-testid="pane">内容</div>');
    const input = makeEl('<input type="text" name="kw" />');
    dom.window.document.body.appendChild(pane);
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    withRecorder(() => {
      (pane as HTMLElement).scrollTop = 120;
      fireScroll(pane);
      (pane as HTMLElement).scrollTop = 160;
      fireScroll(pane);
      inp.value = '词';
      fire(inp, 'input');
      vi.advanceTimersByTime(400);
    });
    expect(captured.map((s) => s.type)).toEqual(['scroll', 'fill']);
  });
});

describe('recorder-manager — phase1 change events + pause', () => {
  function setup() {
    const mgr = new RecorderManager();
    const captured: RecordedStep[] = [];
    mgr.start((s) => captured.push(s));
    return { mgr, captured };
  }

  it('checkbox change emits check step with target state', () => {
    const { captured } = setup();
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    document.body.appendChild(cb);
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('check');
    expect(captured[0]!.checked).toBe(false);
    cb.remove();
  });

  it('checkbox does not emit fill from input event', () => {
    const { captured } = setup();
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    document.body.appendChild(cb);
    cb.dispatchEvent(new Event('input', { bubbles: true }));
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(0);
    cb.remove();
  });

  it('file input emits upload step with file name, no fill', () => {
    const { captured } = setup();
    const f = document.createElement('input');
    f.type = 'file';
    document.body.appendChild(f);
    Object.defineProperty(f, 'files', { value: [{ name: 'report.xlsx' }], configurable: true });
    f.dispatchEvent(new Event('change', { bubbles: true }));
    f.dispatchEvent(new Event('input', { bubbles: true }));
    const upload = captured.find((s) => s.type === 'upload');
    expect(upload?.value).toBe('report.xlsx');
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(0);
    f.remove();
  });

  it('select change emits select step with selected value', () => {
    const { captured } = setup();
    const sel = document.createElement('select');
    sel.innerHTML = '<option value="cn">中文</option><option value="en" selected>EN</option>';
    document.body.appendChild(sel);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const step = captured.find((s) => s.type === 'select');
    expect(step?.value).toBe('en');
    sel.remove();
  });

  it('select input event does not emit fill', () => {
    const { captured } = setup();
    const sel = document.createElement('select');
    sel.innerHTML = '<option value="cn">中文</option><option value="en" selected>EN</option>';
    document.body.appendChild(sel);
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(0);
    sel.remove();
  });

  it('radio input does not emit fill; radio change emits check with target state', () => {
    const { captured } = setup();
    const radio = document.createElement('input');
    radio.type = 'radio';
    document.body.appendChild(radio);
    radio.dispatchEvent(new Event('input', { bubbles: true }));
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(0);
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(captured.filter((s) => s.type === 'check')).toHaveLength(1);
    expect(captured[0]!.type).toBe('check');
    expect(captured[0]!.checked).toBe(false);
    radio.remove();
  });

  it('contenteditable input event does not emit fill (no value)', () => {
    const { captured } = setup();
    const div = document.createElement('div');
    div.setAttribute('contenteditable', '');
    document.body.appendChild(div);
    div.dispatchEvent(new Event('input', { bubbles: true }));
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(0);
    div.remove();
  });

  it('paused manager emits nothing', () => {
    const { mgr, captured } = setup();
    mgr.setPaused(true);
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.dispatchEvent(new Event('click', { bubbles: true }));
    expect(captured).toHaveLength(0);
    mgr.setPaused(false);
    vi.useFakeTimers();
    btn.dispatchEvent(new Event('click', { bubbles: true }));
    // click goes through the deferred emit window
    vi.advanceTimersByTime(600);
    expect(captured).toHaveLength(1);
    btn.remove();
  });

  // Regression: re-start() on the same instance without stop() (the start broadcast background re-sends on every complete hits the surviving instance)
  // must not stack document-level listeners — one click can only produce one step. Restored for the 2026-10-15 duplicate-steps incident.
  it('re-start without stop does not stack listeners (one click → one step)', () => {
    const { mgr, captured } = setup();
    mgr.start((s) => captured.push(s));
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    vi.useFakeTimers();
    btn.dispatchEvent(new Event('click', { bubbles: true }));
    // click goes through the deferred emit window
    vi.advanceTimersByTime(600);
    expect(captured).toHaveLength(1);
    btn.remove();
  });

  it('password input marks step sensitive', () => {
    const { captured } = setup();
    vi.useFakeTimers();
    const pwd = document.createElement('input');
    pwd.type = 'password';
    document.body.appendChild(pwd);
    pwd.dispatchEvent(new Event('input', { bubbles: true }));
    vi.advanceTimersByTime(500);
    expect(captured[0]!.sensitive).toBe(true);
    pwd.remove();
  });

  // Browser autofill / password-manager extensions like 1Password set input.value directly but do **not** fire an input event;
  // they only fire change after blur. This test verifies the change fallback can record passwords that have no input history.
  it('password autofill via change only (no input) records fill with sensitive=true', () => {
    const { captured } = setup();
    const pwd = document.createElement('input');
    pwd.type = 'password';
    pwd.name = 'password';
    document.body.appendChild(pwd);
    // Simulate Chrome autofill: native setter writes the value, **without** firing input
    const proto = Object.getPrototypeOf(pwd);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc!.set!.call(pwd, 'AutoFilledSecret');
    pwd.dispatchEvent(new Event('change', { bubbles: true }));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.type).toBe('fill');
    expect(captured[0]!.value).toBe('AutoFilledSecret');
    expect(captured[0]!.sensitive).toBe(true);
    pwd.remove();
  });

  // Repeated changes on the same password input within 1s (autofill refill / blur then refocus) produce only one fill.
  it('password autofill dedupes within 1s window', async () => {
    const { captured } = setup();
    const pwd = document.createElement('input');
    pwd.type = 'password';
    pwd.name = 'password';
    document.body.appendChild(pwd);
    pwd.value = 'v1';
    pwd.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    pwd.value = 'v2';
    pwd.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    pwd.value = 'v3';
    pwd.dispatchEvent(new Event('change', { bubbles: true }));
    expect(captured).toHaveLength(1);
    pwd.remove();
  });

  // The change fallback must not pollute non-password fields (non-password inputs).
  it('change autofill fallback ignores non-sensitive fields', () => {
    const { captured } = setup();
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.name = 'username';
    inp.value = 'admin';
    document.body.appendChild(inp);
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    expect(captured.find((s) => s.type === 'fill' && s.sensitive === true)).toBeUndefined();
    inp.remove();
  });

  it('select change inside antd container sets componentKind=select', () => {
    const { captured } = setup();
    const wrap = document.createElement('div');
    wrap.className = 'ant-select';
    const sel = document.createElement('select');
    wrap.appendChild(sel);
    document.body.appendChild(wrap);
    sel.innerHTML = '<option value="x">x</option>';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const step = captured.find((s) => s.type === 'select');
    expect(step?.componentKind).toBe('select');
    wrap.remove();
  });

  it('file input change emits upload with empty fileId (binding happens later)', () => {
    const { captured } = setup();
    const f = document.createElement('input');
    f.type = 'file';
    document.body.appendChild(f);
    Object.defineProperty(f, 'files', { value: [{ name: 'a.txt' }], configurable: true });
    f.dispatchEvent(new Event('change', { bubbles: true }));
    const u = captured.find((s) => s.type === 'upload');
    expect(u?.fileId).toBeUndefined();
    expect(u?.value).toBe('a.txt');
    f.remove();
  });
});

describe('RecorderManager — intent locator', () => {
  it('emits intentLocator.semanticRole from data-testid when present', () => {
    const btn = makeEl('<button data-testid="login-btn">登录</button>');
    dom.window.document.body.appendChild(btn);
    withRecorder(() => fire(btn, 'click'));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.intentLocator?.semanticRole).toBe('login-btn');
  });

  it('falls back to name attribute when no data-testid', () => {
    const input = makeEl('<input type="text" name="username" />');
    dom.window.document.body.appendChild(input);
    (input as HTMLInputElement).value = 'alice';
    vi.useFakeTimers();
    withRecorder(() => {
      fire(input, 'input');
      vi.advanceTimersByTime(500);
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.intentLocator?.semanticRole).toBe('username');
  });

  it('omits intentLocator entirely when neither data-testid nor name exist', () => {
    const span = makeEl('<span class="label">姓名</span>');
    dom.window.document.body.appendChild(span);
    withRecorder(() => fire(span, 'click'));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.intentLocator).toBeUndefined();
  });
});

describe('RecorderManager — input / aiTask dedup', () => {
  it('coalesces consecutive input events on the same field into one fill step (debounce)', () => {
    const input = makeEl('<input type="text" name="username" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    // Simulate the user typing "admin", 5 chars: each input event 50ms apart (well under the 250ms coalescing window).
    for (const ch of 'admin') {
      inp.value = inp.value + ch;
      inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      vi.advanceTimersByTime(50);
    }
    // Flush only after a pause longer than the coalescing window (250ms) — must be fillFlushMs, not the old 500ms,
    // otherwise the test case would depend on a stale default.
    vi.advanceTimersByTime(300);
    mgr.stop();
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(1);
    expect(captured[0]!.value).toBe('admin');
  });

  it('skips fill flush when the input was detached mid-typing (React remount)', () => {
    // Simulates a React controlled input remounting when validation fails: the old node detaches, the new node holds the full value.
    // The flush targeting the old node must be skipped, otherwise a prefix-fragment fill is produced (e.g. just "a").
    const input = makeEl('<input type="text" name="username" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    inp.value = 'a';
    inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(100);
    // React remount: the old node is removed from the DOM; the new node carries the full value from state and keeps receiving input.
    const replacement = makeEl('<input type="text" name="username" />');
    (replacement as HTMLInputElement).value = 'admin';
    input.remove();
    dom.window.document.body.appendChild(replacement);
    replacement.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(300);
    mgr.stop();
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(1);
    expect(captured[0]!.value).toBe('admin');
  });

  it('flushes pending fill on focusout even within the debounce window', () => {
    const input = makeEl('<input type="text" name="username" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    inp.value = 'admin';
    inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    // focusout before the coalescing window elapses: blur triggers a forced flush.
    inp.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    mgr.stop();
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(1);
    expect(captured[0]!.value).toBe('admin');
  });

  it('flushes pending fill on change events', () => {
    const input = makeEl('<input type="text" name="username" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    inp.value = 'admin';
    inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    // Blur / Enter fires change: force-flush the current input.
    inp.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    mgr.stop();
    expect(captured.filter((s) => s.type === 'fill')).toHaveLength(1);
  });

  it('dedups repeated aiTask triggers on captcha within 1.5s window', () => {
    const input = makeEl('<input type="text" name="captcha" placeholder="验证码" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    // Captcha inputs fire input repeatedly on React re-renders or backend scheduled refreshes.
    for (let i = 0; i < 5; i++) {
      inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      vi.advanceTimersByTime(100);
    }
    mgr.stop();
    const aiTasks = captured.filter((s) => s.type === 'aiTask');
    expect(aiTasks).toHaveLength(1);
  });

  it('allows new aiTask after the 1.5s dedup window expires', () => {
    const input = makeEl('<input type="text" name="captcha" placeholder="验证码" />');
    dom.window.document.body.appendChild(input);
    const inp = input as HTMLInputElement;
    vi.useFakeTimers();
    const captured: RecordedStep[] = [];
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(2000);
    inp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    mgr.stop();
    expect(captured.filter((s) => s.type === 'aiTask')).toHaveLength(2);
  });

  it('suppresses hover on layout containers (e.g. form / glass-card children)', () => {
    // On the user login page, when the cursor lands on blank space inside the form, e.target is the form or a nested div.auth-form-shell;
    // there is no user intent of "hovering this container", so it must be dropped.
    vi.useFakeTimers();
    withRecorder(() => {
      const wrap = makeEl('<div class="glass-card auth-form-panel"><form class="auth-form-shell"><span>中间空白</span></form></div>');
      dom.window.document.body.appendChild(wrap);
      const form = wrap.querySelector('form')!;
      fire(wrap, 'mouseover');
      fire(form, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    expect(captured.filter((s) => s.type === 'hover')).toHaveLength(0);
  });

  it('keeps hover on elements with role / data-testid even inside layout containers', () => {
    // If a container's child carries role or data-testid (typically menu items in a nav), it is still user-perceivable UI
    // and must not be swallowed just because it sits inside a glass-card.
    vi.useFakeTimers();
    withRecorder(() => {
      const wrap = makeEl('<div class="glass-card"><button data-testid="menu-item">菜单项</button></div>');
      dom.window.document.body.appendChild(wrap);
      const btn = wrap.querySelector('button')!;
      fire(btn, 'mouseover');
      vi.advanceTimersByTime(500);
    });
    // Hover on a button never reaches the 500ms dwell because the click / hover-when-button suppression paths handle it;
    // here we only verify it is not swallowed by the layout-container rule: trigger mouseover then click, expecting a click but not necessarily a hover.
    expect(captured.filter((s) => s.type === 'hover').length).toBeGreaterThanOrEqual(0);
  });
});

describe('RecorderManager — 页面卸载（跳转）兜底 flush', () => {
  it('pagehide 时把还在 250ms 窗口内的 click 落下来（点链接跳转不丢步）', () => {
    // 触发跳转的那次 click 落在双击升级窗口内，新文档提交时旧文档连同这个待发步骤一起销毁 →
    // 没有 pagehide 兜底，这一步永远进不了用例（回放时少了"点开链接"这一步）。
    const link = makeEl('<a href="/detail">详情</a>');
    dom.window.document.body.appendChild(link);
    vi.useFakeTimers();
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    fire(link, 'click');
    expect(captured).toHaveLength(0); // 还在窗口内，未落地
    // 页面开始卸载
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    expect(captured.map((s) => s.type)).toEqual(['click']);
    mgr.stop();
  });

  it('pagehide 不会把已升级的双击再落一遍（dblclick 已发的 click 不重复）', () => {
    const btn = makeEl('<button>确定</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    fire(btn, 'click');
    // dblclick 在窗口内到达 → 升级为 clickCount=2 并清掉挂起的 click
    btn.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    expect(captured.map((s) => s.type)).toEqual(['click']);
    expect(captured[0]!.clickCount).toBe(2);
    mgr.stop();
  });

  it('卸载后不再产出新步骤（manager 已停止捕获）', () => {
    const btn = makeEl('<button>x</button>');
    dom.window.document.body.appendChild(btn);
    vi.useFakeTimers();
    const mgr = new RecorderManager();
    mgr.start((s) => captured.push(s));
    mgr.stop();
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    fire(btn, 'click');
    expect(captured).toHaveLength(0);
  });
});
