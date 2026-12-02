/**
 * pi exploration custom clickables (fix 2) unit tests: the element list must reach the clickable
 * elements that are not native controls.
 *
 * Why (prod228 2026-12-01, SOC 大屏「通报总数」): the number that opens the detail page is a
 * `<div class="val">0</div>` — a Vue @click target with cursor:pointer, no role, no tabindex. The element
 * list only enumerates native controls, so the element was **absent from the list altogether** and the
 * model's only option was to guess a positional selector.
 *
 * Coverage:
 *  - extractPointerRefs: the AI snapshot's pointer markers → refs (frame refs skipped, deduped);
 *  - collectPointerElements: native controls / invisible elements / unresolvable refs are dropped —
 *    the pointer list is a supplement to the element list, never a duplicate;
 *  - renderPointerElements: ref + tag + text + box reach the model as an addressable target;
 *  - observe: the supplement section is present in the observe feedback.
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright-core';

/** In-page read result (the shape collectPointerElements asks the page for). */
interface PointerInfo {
  tag: string;
  native: boolean;
  label: string;
  visible: boolean;
  box: number[];
}

/** Fake page: locator('aria-ref=eN') resolves per ref; unknown refs throw (stale snapshot). */
function makePage(infoByRef: Record<string, PointerInfo>) {
  const page = {
    url: () => 'http://sut.example.com/dash',
    viewportSize: () => ({ width: 1280, height: 800 }),
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    // dumpElements' in-page probe answers with a dump object (pointer reads go through locator.evaluate).
    evaluate: async () => ({ items: [], total: 0, scanCapped: false }),
    ariaSnapshot: async () => '',
    screenshot: async () => {
      throw new Error('本用例不截图');
    },
    on: () => undefined,
    off: () => undefined,
    locator: (sel: string) => {
      const ref = sel.startsWith('aria-ref=') ? sel.slice('aria-ref='.length) : '';
      const loc = {
        evaluate: async () => {
          const info = infoByRef[ref];
          if (!info) throw new Error(`locator resolved to 0 elements: ${sel}`);
          return info;
        },
        click: async () => undefined,
        fill: async () => undefined,
        focus: async () => undefined,
        pressSequentially: async () => undefined,
        inputValue: async () => '',
        waitFor: async () => undefined,
        selectOption: async () => undefined,
        innerText: async () => '',
      };
      return { ...loc, first: () => loc };
    },
  };
  return page as unknown as Page;
}

describe('pi 探索自定义可点元素', () => {
  it('extractPointerRefs：从 AI 语义树里取 cursor=pointer 元素的 ref（跳过 frame ref、去重）', async () => {
    const { extractPointerRefs } = await import('../src/pi/browser-tools/pointerElements.js');
    const snapshot = [
      '- banner',
      '  - button "保存" [ref=e7]',
      '- main',
      '  - generic [ref=e4] [cursor=pointer]: "0"',
      '  - generic [ref=e4] [cursor=pointer]: "0"',
      '  - generic [ref=f1e32] [cursor=pointer]: "弹窗里的按钮"',
      '  - generic [ref=e6]: plain text',
    ].join('\n');
    expect(extractPointerRefs(snapshot)).toEqual(['e4']);
  }, 20000);

  it('collectPointerElements：只留非原生、可见、能解析的 ref（原生控件归元素清单管）', async () => {
    const { collectPointerElements } = await import('../src/pi/browser-tools/pointerElements.js');
    const page = makePage({
      e4: { tag: 'div', native: false, label: '0', visible: true, box: [100, 200, 300, 400] },
      e5: { tag: 'button', native: true, label: '保存', visible: true, box: [1, 2, 3, 4] },
      e6: { tag: 'div', native: false, label: '隐藏', visible: false, box: [1, 2, 3, 4] },
    });
    const snapshot = [
      '- generic [ref=e4] [cursor=pointer]: "0"',
      '- button "保存" [ref=e5] [cursor=pointer]',
      '- generic [ref=e6] [cursor=pointer]: "隐藏"',
      '- generic [ref=e9] [cursor=pointer]: "已失效"',
    ].join('\n');

    const collection = await collectPointerElements(page, snapshot);
    expect(collection.items).toHaveLength(1);
    expect(collection.items[0]).toMatchObject({ ref: 'e4', tag: 'div', text: '0' });
    expect(collection.items[0]!.box).toEqual([100, 200, 300, 400]);
    // 3 refs resolved but only 1 survived (native/invisible dropped) — the collection reports what was really there.
    expect(collection.total).toBe(1);
    expect(collection.capped).toBe(false);
  }, 20000);

  it('排序先于截断：开头的匿名装饰节点不占满名额，带名元素优先进入清单', async () => {
    // prod228 2026-12-02 态势感知大屏: the first 8 pointer refs in snapshot order were anonymous full-height
    // layout strips; the clickable event cards came later and never reached the model.
    const { collectPointerElements } = await import('../src/pi/browser-tools/pointerElements.js');
    const infoByRef: Record<string, PointerInfo> = {};
    const lines: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      infoByRef[`e${i}`] = { tag: 'div', native: false, label: '', visible: true, box: [0, 0, 10, 10] };
      lines.push(`- generic [ref=e${i}] [cursor=pointer]:`);
    }
    infoByRef.e11 = { tag: 'div', native: false, label: '远程控制->恶意域名', visible: true, box: [10, 20, 30, 40] };
    infoByRef.e12 = { tag: 'div', native: false, label: '通报总数', visible: true, box: [50, 60, 70, 80] };
    lines.push('- generic [ref=e11] [cursor=pointer]:', '- generic [ref=e12] [cursor=pointer]:');

    const collection = await collectPointerElements(makePage(infoByRef), lines.join('\n'));
    expect(collection.items).toHaveLength(8);
    expect(collection.items.slice(0, 2).map((e) => e.ref)).toEqual(['e11', 'e12']);
    expect(collection.items[0]!.text).toBe('远程控制->恶意域名');
    // The remaining slots still go to the anonymous candidates (usable via box against the screenshot).
    expect(collection.items.slice(2).every((e) => e.text === undefined)).toBe(true);
    // 12 candidates existed; the list shows 8 — the count must not read as "that's all".
    expect(collection.total).toBe(12);
    expect(collection.capped).toBe(true);
  }, 20000);

  it('renderPointerElements：ref + 标签 + 文本 + 坐标框（空清单 → 空串）', async () => {
    const { renderPointerElements } = await import('../src/pi/browser-tools/pointerElements.js');
    expect(renderPointerElements({ items: [], total: 0, capped: false, scanCapped: false })).toBe('');
    const text = renderPointerElements({
      items: [{ ref: 'e4', tag: 'div', text: '0', box: [10, 20, 30, 40] }],
      total: 1,
      capped: false,
      scanCapped: false,
    });
    expect(text).toContain('可点击但非原生控件');
    expect(text).toContain('e4');
    expect(text).toContain('0');
    expect(text).toContain('box=[10,20,30,40]');
  }, 20000);

  it('截断时如实报总数：清单列前 M 个，共 N 个', async () => {
    const { renderPointerElements } = await import('../src/pi/browser-tools/pointerElements.js');
    const text = renderPointerElements({
      items: [{ ref: 'e1', tag: 'div', box: [0, 0, 1, 1] }],
      total: 12,
      capped: true,
      scanCapped: false,
    });
    expect(text).toContain('共 12 个');
    expect(text).toContain('清单只列前 1 个');
  }, 20000);

  it('observe 反馈：自定义可点元素单列一段（模型拿 ref 直接作 target）', async () => {
    const { createObserveTool } = await import('../src/pi/browser-tools/observe.js');
    const page = makePage({
      e4: { tag: 'div', native: false, label: '0', visible: true, box: [100, 200, 300, 400] },
    });
    // The snapshot carries the pointer marker; the fake page returns it for the observe call.
    (page as unknown as { ariaSnapshot: () => Promise<string> }).ariaSnapshot = async () =>
      '- generic [ref=e4] [cursor=pointer]: "0"';
    const observe = createObserveTool({
      page,
      vision: false,
      scopeOrigins: ['http://sut.example.com'],
    });

    const r = await observe.execute('o1', {});
    expect(r.isError).toBeFalsy();
    const text = JSON.stringify(r.content);
    expect(text).toContain('可点击但非原生控件');
    expect(text).toContain('e4');
  }, 20000);
});
