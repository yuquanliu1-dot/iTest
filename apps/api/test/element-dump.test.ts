/**
 * Element list truncation bookkeeping: the delivered list used to be the only output, so "60 elements" was
 * reported as the page's real count and a 200-element page looked identical to a 60-element one.
 * Now the dump carries total / capped / scanCapped, and this suite pins that contract.
 *
 * The in-page probe is executed against a stubbed DOM (no browser needed): the fake page calls the evaluate
 * callback in-process, with document / window / CSS stubbed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { dumpElements, ELEMENT_MAX, ELEMENT_SCAN_MAX } from '../src/execute/elementDump.js';

/** One fake interactive element: a button with a unique id, fully inside the viewport. */
function makeElement(index: number, opts: { width?: number; height?: number } = {}) {
  const width = opts.width ?? 50;
  const height = opts.height ?? 20;
  return {
    tagName: 'BUTTON',
    id: `btn-${index}`,
    className: 'btn',
    textContent: `按钮${index}`,
    value: '',
    disabled: false,
    previousElementSibling: null,
    getAttribute: (name: string) => (name === 'id' ? `btn-${index}` : null),
    getBoundingClientRect: () => ({ width, height, top: 10, bottom: 10 + height, left: 10, right: 10 + width }),
    closest: () => null,
  };
}

/** Stub the DOM the in-page probe touches; `elements` is what document.querySelectorAll returns. */
function stubDom(elements: unknown[]): void {
  const byId = new Map<string, unknown>();
  for (const el of elements) byId.set((el as { id: string }).id, el);
  vi.stubGlobal('document', {
    // Only id selectors are answered precisely; the synth fallback probes never resolve, which keeps the
    // per-element synthesis on its fast path (unique id).
    querySelectorAll: (selector: string) => {
      // The enumeration query (the long "button, input, …" list) returns the page's elements;
      // id selectors resolve to the single element; everything else (the synth fallback probes) resolves to nothing.
      if (selector.includes('button')) return elements;
      if (selector.startsWith('#')) {
        const el = byId.get(selector.slice(1));
        return el ? [el] : [];
      }
      return [];
    },
  });
  vi.stubGlobal('window', {
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
}

/** Fake page: the evaluate callback runs in-process against the stubbed DOM. */
function makePage(): Page {
  return {
    evaluate: (fn: unknown, arg: unknown) => (fn as (a: unknown) => unknown)(arg),
  } as unknown as Page;
}

describe('elementDump 截断如实记账', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('元素不超过上限：total = 清单长度，capped=false', async () => {
    stubDom(Array.from({ length: 10 }, (_, i) => makeElement(i)));
    const dump = await dumpElements(makePage());
    expect(dump.items).toHaveLength(10);
    expect(dump.total).toBe(10);
    expect(dump.capped).toBe(false);
    expect(dump.scanCapped).toBe(false);
    expect(dump.items[0]).toMatchObject({ selector: '#btn-0', tag: 'button' });
  });

  it('元素超过上限：清单截到 60，total 如实报总数，capped=true', async () => {
    stubDom(Array.from({ length: 200 }, (_, i) => makeElement(i)));
    const dump = await dumpElements(makePage());
    expect(dump.items).toHaveLength(ELEMENT_MAX);
    expect(dump.total).toBe(200);
    expect(dump.capped).toBe(true);
    expect(dump.scanCapped).toBe(false);
  });

  it('超过扫描上限 200：total 只是下界，scanCapped=true', async () => {
    stubDom(Array.from({ length: 250 }, (_, i) => makeElement(i)));
    const dump = await dumpElements(makePage());
    expect(dump.items).toHaveLength(ELEMENT_MAX);
    expect(dump.total).toBe(ELEMENT_SCAN_MAX);
    expect(dump.capped).toBe(true);
    expect(dump.scanCapped).toBe(true);
  });

  it('视口外/零尺寸的元素不计入 total（总数是页面上真实可交互的数量）', async () => {
    const els = [
      makeElement(0),
      makeElement(1, { width: 0 }),
      makeElement(2, { height: 0 }),
    ];
    stubDom(els);
    const dump = await dumpElements(makePage());
    expect(dump.total).toBe(1);
    expect(dump.items).toHaveLength(1);
    expect(dump.capped).toBe(false);
  });
});
