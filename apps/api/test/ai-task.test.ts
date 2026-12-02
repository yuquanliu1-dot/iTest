import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright-core';
import type { LLMClient, LLMMessage, LLMResult } from '../src/agent/llm-client.js';
import { runAiTask, solveCaptchaOnce, credentialPlaceholderKind, makeCredentialValueSub, referencesCredential, parseCredentialPlaceholder, credentialPlaceholder, isValidCredentialRef, type RepoReadRequest, type RepoReadResult } from '../src/execute/aiTask.js';

/** Stub Page that records call order: screenshot/evaluate/url take default values; locator actions are all recorded.
 *  evaluate dispatches on the evaluatee source: elementFromPoint (coordinate resolution) has no target by default, canvas (fingerprint) is always stable,
 *  the rest (dumpElements) return an empty list -- coordinate-resolution specific cases use makeCoordStubPage. */
function makeStubPage(opts: { clearOnBlur?: string[] } = {}) {
  const calls: string[] = [];
  const values: Record<string, string> = {};
  const page = {
    url: () => 'https://sut.example/login',
    viewportSize: () => ({ width: 1280, height: 800 }),
    screenshot: async () => Buffer.from('jpg'),
    evaluate: async (fn: unknown) => {
      const src = String(fn);
      if (src.includes('elementFromPoint')) return null;
      if (src.includes('canvas')) return 0;
      // dumpElements' in-page probe answers with a dump object.
      if (src.includes('getComputedStyle')) return { items: [], total: 0, scanCapped: false };
      return [];
    },
    goto: async (u: string) => { calls.push(`goto:${u}`); },
    waitForLoadState: async () => {},
    keyboard: {
      press: async (key: string) => {
        calls.push(`press:${key}`);
        // Simulate a blur-clearing widget: Tab (blur) empties the listed fields.
        if (key === 'Tab' && opts.clearOnBlur) for (const s of opts.clearOnBlur) delete values[s];
      },
      type: async (v: string) => { calls.push(`type:${v}`); },
    },
    mouse: { click: async (x: number, y: number) => { calls.push(`mouse:click:${x},${y}`); } },
    waitForTimeout: async (ms: number) => { calls.push(`wait:${ms}`); },
    locator: (selector: string) => ({
      first: () => ({
        click: async () => { calls.push(`click:${selector}`); },
        focus: async () => { calls.push(`focus:${selector}`); },
        fill: async (v: string) => { calls.push(`fill:${selector}:${v}`); values[selector] = v; },
        pressSequentially: async (v: string) => { calls.push(`type:${selector}:${v}`); values[selector] = v; },
        inputValue: async () => {
          calls.push(`inputValue:${selector}`);
          return values[selector] ?? '';
        },
        waitFor: async () => undefined,
        evaluate: async () => undefined,
        screenshot: async () => Buffer.from('zoomed'),
      }),
    }),
  };
  return { page: page as unknown as Page, calls, values };
}

/** Filter pacing waits (200ms fingerprint sampling before each turn's screenshot / 150ms settle after actions); look only at the real action sequence. */
const actionCalls = (calls: string[]) => calls.filter((c) => c !== 'wait:200' && c !== 'wait:150');

/** Coordinate-protocol stub: 1000x800 viewport; elementFromPoint always hits #hit (value echoes the typed text). */
function makeCoordStubPage() {
  const calls: string[] = [];
  const state = { typed: '' };
  const page = {
    url: () => 'https://sut.example/list',
    viewportSize: () => ({ width: 1000, height: 800 }),
    screenshot: async () => Buffer.from('jpg'),
    evaluate: async (fn: unknown) => {
      const src = String(fn);
      if (src.includes('elementFromPoint')) {
        return { selector: '#hit', tag: 'input', value: state.typed, box: { x: 100, y: 40, width: 120, height: 30 } };
      }
      if (src.includes('canvas')) return 0;
      // dumpElements' in-page probe answers with a dump object.
      if (src.includes('getComputedStyle')) return { items: [], total: 0, scanCapped: false };
      return [];
    },
    goto: async () => {},
    waitForLoadState: async () => {},
    keyboard: {
      press: async (key: string) => { calls.push(`press:${key}`); },
      type: async (v: string) => { calls.push(`type:${v}`); state.typed = v; },
    },
    mouse: { click: async (x: number, y: number) => { calls.push(`mouse:click:${x},${y}`); } },
    waitForTimeout: async (ms: number) => { calls.push(`wait:${ms}`); },
    locator: (selector: string) => ({
      first: () => ({ click: async () => { calls.push(`click:${selector}`); } }),
    }),
  };
  return { page: page as unknown as Page, calls };
}

/** Hit-tree stub: resolveAtPoint's page function doesn't run in a browser -- it really runs in Node:
 *  after patching globalThis.document/CSS, the evaluate callback is invoked directly against a configurable fake DOM tree.
 *  Surfacing (click), sinking (fill), enrichment (has-text/nth-of-type), and the uniqueness gate all take the real code path;
 *  canned-return-value stubs can't test these. docHits counts document.querySelectorAll (value = list of matched texts). */
interface FakeEl {
  tag: string;
  id?: string;
  name?: string;
  placeholder?: string;
  role?: string;
  classes?: string[];
  text?: string;
  interactive?: boolean;
  parent?: FakeEl;
  inner?: FakeEl[];
  getValue?: () => string;
}

function makeTreeStubPage(
  spec: { hit: FakeEl; docHits?: Record<string, string[]> },
  state = { typed: '' },
) {
  const calls: string[] = [];
  const shots: Array<Record<string, unknown> | undefined> = [];
  const realize = (f: FakeEl): Record<string, unknown> => {
    const el: Record<string, unknown> = {
      tagName: f.tag.toUpperCase(),
      id: f.id ?? '',
      className: (f.classes ?? []).join(' '),
      textContent: f.text ?? '',
      getAttribute: (n: string) =>
        n === 'name' ? f.name ?? null : n === 'placeholder' ? f.placeholder ?? null : n === 'role' ? f.role ?? null : null,
      matches: () => !!f.interactive,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
      querySelectorAll: (sel: string) => (sel === 'input, textarea' ? (f.inner ?? []).map(realize) : []),
    };
    Object.defineProperty(el, 'value', { get: () => (f.getValue ? f.getValue() : '') });
    return el;
  };
  const withParents = (f: FakeEl): Record<string, unknown> => {
    const el = realize(f);
    if (f.parent) el.parentElement = withParents(f.parent);
    return el;
  };
  const hitEl = withParents(spec.hit);
  const fakeDoc = {
    elementFromPoint: () => hitEl,
    querySelectorAll: (sel: string) => (spec.docHits?.[sel] ?? []).map((t) => ({ textContent: t })),
  };
  const page = {
    url: () => 'https://sut.example/list',
    viewportSize: () => ({ width: 1000, height: 800 }),
    screenshot: async (opts?: Record<string, unknown>) => {
      shots.push(opts);
      return Buffer.from('jpg');
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      const src = String(fn);
      if (src.includes('elementFromPoint')) {
        const g = globalThis as unknown as { document?: unknown; CSS?: unknown };
        const prevDoc = g.document;
        const hadCss = 'CSS' in g;
        g.document = fakeDoc;
        if (!hadCss) g.CSS = { escape: (s: string) => s };
        try {
          return await (fn as (a: unknown) => unknown)(arg);
        } finally {
          g.document = prevDoc;
          if (!hadCss) delete g.CSS;
        }
      }
      if (src.includes('canvas')) return 0;
      // dumpElements' in-page probe answers with a dump object.
      if (src.includes('getComputedStyle')) return { items: [], total: 0, scanCapped: false };
      return [];
    },
    goto: async () => {},
    waitForLoadState: async () => {},
    keyboard: {
      press: async (key: string) => { calls.push(`press:${key}`); },
      type: async (v: string) => { calls.push(`type:${v}`); state.typed = v; },
    },
    mouse: { click: async (x: number, y: number) => { calls.push(`mouse:click:${x},${y}`); } },
    waitForTimeout: async (ms: number) => { calls.push(`wait:${ms}`); },
    locator: (selector: string) => ({
      first: () => ({
        click: async () => { calls.push(`click:${selector}`); },
        waitFor: async () => undefined,
        evaluate: async () => undefined,
        screenshot: async () => Buffer.from('zoomed'),
      }),
    }),
  };
  return { page: page as unknown as Page, calls, shots, state };
}

/** Element-list stub: dumpElements' evaluate returns the given list (other evaluate calls take the default).
 *  The destructive gate judges "the visible text of the element being clicked", so elements carrying text must be constructible to test it. */
interface StubElement {
  selector: string;
  tag?: string;
  box: [number, number, number, number];
  text?: string;
  placeholder?: string;
  value?: string;
}

function makeElementListStubPage(elements: StubElement[]) {
  const calls: string[] = [];
  const page = {
    url: () => 'https://sut.example/list',
    viewportSize: () => ({ width: 1000, height: 800 }),
    screenshot: async () => Buffer.from('jpg'),
    evaluate: async (fn: unknown) => {
      const src = String(fn);
      if (src.includes('getComputedStyle')) return { items: elements, total: elements.length, scanCapped: false };
      if (src.includes('elementFromPoint')) return null;
      if (src.includes('canvas')) return 0;
      return [];
    },
    goto: async () => {},
    waitForLoadState: async () => {},
    keyboard: {
      press: async (key: string) => { calls.push(`press:${key}`); },
      type: async (v: string) => { calls.push(`type:${v}`); },
    },
    mouse: { click: async (x: number, y: number) => { calls.push(`mouse:click:${x},${y}`); } },
    waitForTimeout: async (ms: number) => { calls.push(`wait:${ms}`); },
    locator: (selector: string) => ({
      first: () => ({
        click: async () => { calls.push(`click:${selector}`); },
        fill: async (v: string) => { calls.push(`fill:${selector}:${v}`); },
        pressSequentially: async (v: string) => { calls.push(`type:${selector}:${v}`); },
        inputValue: async () => '',
        waitFor: async () => undefined,
        evaluate: async () => undefined,
        screenshot: async () => Buffer.from('zoomed'),
      }),
    }),
  };
  return { page: page as unknown as Page, calls };
}

/** Mock LLM that replies per turn from a script; each turn receives the full userMessage + full messages history. */
function makeMockLlm(script: Array<Record<string, unknown> | string>) {
  const requests: string[] = [];
  const systems: string[] = [];
  const langs: Array<string | undefined> = [];
  const histories: Array<LLMMessage[] | undefined> = [];
  const llm: LLMClient = {
    provider: 'anthropic',
    async complete(req): Promise<LLMResult> {
      requests.push(req.userMessage);
      systems.push(req.systemPrompt);
      langs.push(req.lang);
      histories.push(req.messages);
      const raw = script.shift();
      if (raw === undefined) throw new Error('mock script exhausted');
      return typeof raw === 'string'
        ? { kind: 'text', value: raw, provider: 'anthropic', vision: true }
        : { kind: 'json', value: raw, provider: 'anthropic', vision: true };
    },
  };
  return { llm, requests, systems, langs, histories };
}

describe('solveCaptchaOnce / detectCaptchaFailure（多轮验证）', () => {
  function makeCaptchaStub(opts: { pageText: string }) {
    const calls: string[] = [];
    const inputEl = {
      fill: async (v: string) => { calls.push(`fill:${v}`); },
      type: async (v: string) => { calls.push(`type:${v}`); },
    };
    const imgEl = {
      evaluate: async () => undefined,
      screenshot: async () => Buffer.from('zoomed-captcha'),
    };
    const page = {
      evaluate: async () => opts.pageText,
      evaluateHandle: async () => ({
        evaluateHandle: async (getter: (p: unknown) => unknown) => {
          const g = String(getter);
          return { asElement: () => (g.includes('.input') ? inputEl : imgEl) };
        },
      }),
      screenshot: async () => Buffer.from('fullpage'),
    };
    return { page: page as unknown as Page, calls };
  }

  it('识别成功：填入输入框并返回摘要', async () => {
    const { page, calls } = makeCaptchaStub({ pageText: '' });
    const { llm } = makeMockLlm([{ text: 'Ab3d' }]);
    const summary = await solveCaptchaOnce(page, llm, 'captcha');
    expect(summary).toContain('Ab3d');
    expect(calls).toEqual(['fill:', 'type:Ab3d']);
  });

  it('识别结果非法时抛错（调用方回落通用回路）', async () => {
    const { page } = makeCaptchaStub({ pageText: '' });
    const { llm } = makeMockLlm(['看不清']);
    await expect(solveCaptchaOnce(page, llm)).rejects.toThrow('验证码识别结果非法');
  });
});

describe('runAiTask', () => {
  it('多轮循环：执行动作、反馈结果、直到 done', async () => {
    const { page, calls } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#auth-captcha', value: 'Ab3d' }, { type: 'click', selector: 'button[type=submit]' }] },
      { done: true, summary: '已识别并填入验证码' },
    ]);
    const summary = await runAiTask(page, '识别验证码并填入输入框', llm);
    expect(summary).toBe('已识别并填入验证码');
    expect(actionCalls(calls)).toEqual([
      'fill:#auth-captcha:',
      'type:#auth-captcha:Ab3d',
      'inputValue:#auth-captcha',
      'press:Tab',
      'wait:80',
      'inputValue:#auth-captcha',
      'click:button[type=submit]',
    ]);
    // Turn 2 should carry turn 1's action-result feedback
    expect(requests[1]).toContain('上轮动作结果');
    expect(requests[1]).toContain('fill #auth-captcha: ok');
  });

  it('失焦会清空的输入框：按失焦前回读判成功，重新聚焦重填且不误报失败', async () => {
    const { page, calls } = makeStubPage({ clearOnBlur: ['#kw'] });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#kw', value: '中文测试' }] },
      { done: true, summary: '已填入中文关键字' },
    ]);
    const summary = await runAiTask(page, '在搜索框输入中文关键字', llm);
    expect(summary).toBe('已填入中文关键字');
    // Pre-blur read is authoritative; the blur wipe triggers refocus + retype (no failure reported).
    expect(actionCalls(calls)).toEqual([
      'fill:#kw:',
      'type:#kw:中文测试',
      'inputValue:#kw',
      'press:Tab',
      'wait:80',
      'inputValue:#kw',
      'focus:#kw',
      'type:#kw:中文测试',
    ]);
    expect(requests[1]).toContain('fill #kw: ok');
    expect(requests[1]).toContain('失焦会清空');
  });

  it('done 响应中携带动作时先执行动作再结束', async () => {
    const { page, calls } = makeStubPage();
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#final' }], done: true, summary: '一步完成' },
    ]);
    const summary = await runAiTask(page, '一步点击完成', llm);
    expect(summary).toBe('一步完成');
    expect(actionCalls(calls)).toEqual(['click:#final']);
  });

  it('LLM 输出 fail 时立即抛错', async () => {
    const { page } = makeStubPage();
    const { llm } = makeMockLlm([{ fail: '验证码图片无法辨认' }]);
    await expect(runAiTask(page, '识别验证码', llm)).rejects.toThrow('aiTask 放弃：验证码图片无法辨认');
  });

  it('非法 JSON 输出计入反馈并继续下一轮', async () => {
    const { page, calls } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      '不是 JSON',
      { actions: [{ type: 'press', key: 'Enter' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '提交表单', llm);
    expect(actionCalls(calls)).toEqual(['press:Enter']);
    expect(requests[1]).toContain('不是合法 JSON');
  });

  it('超过最大轮数未完成则抛错', async () => {
    const { page } = makeStubPage();
    // Always output only wait, never done
    const { llm } = makeMockLlm(Array.from({ length: 9 }, () => ({ actions: [{ type: 'wait', ms: 10 }] })));
    await expect(runAiTask(page, '永远完不成的指令', llm)).rejects.toThrow(/超过 \d+ 轮未完成/);
  });

  it('轮数耗尽兜底：末帧判定目标已达成 → 改判通过（零动作完成标记）', async () => {
    const { page } = makeStubPage();
    const { llm, requests, systems } = makeMockLlm([
      { actions: [{ type: 'wait', ms: 1 }] },
      { achieved: true, reason: '登录表单已完整展示，含用户名/密码输入框与登录按钮' },
    ]);
    const summary = await runAiTask(page, '确认登录表单正常展示', llm, false, { maxTurns: 1 });
    expect(summary).toContain('目标已达成，零动作完成（轮数耗尽兜底判定）');
    expect(summary).toContain('登录表单已完整展示');
    // The fallback judgment uses an independent completion-judge prompt (not an agent-loop continuation); the original instruction rides along in userMessage
    expect(systems[1]).toContain('完成判定器');
    expect(requests[1]).toContain('确认登录表单正常展示');
  });

  it('轮数耗尽兜底：末帧判定未达成 → 照旧按超时抛错（严判防假阳性）', async () => {
    const { page } = makeStubPage();
    const { llm } = makeMockLlm([
      { actions: [{ type: 'wait', ms: 1 }] },
      { achieved: false, reason: '目标按钮不存在' },
    ]);
    await expect(runAiTask(page, '点不存在的按钮', llm, false, { maxTurns: 1 })).rejects.toThrow(/超过 1 轮未完成/);
  });

  it('动作执行出错时把错误反馈给下一轮而不是中断', async () => {
    const { page } = makeStubPage();
    // Stub whose click throws
    (page as unknown as { locator: (s: string) => unknown }).locator = (selector: string) => ({
      first: () => ({ click: async () => { throw new Error(`no such element: ${selector}`); } }),
    });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#missing' }] },
      { done: true, summary: '换方案完成' },
    ]);
    const summary = await runAiTask(page, '点一个不存在再换', llm);
    expect(summary).toBe('换方案完成');
    expect(requests[1]).toContain('no such element: #missing');
  });

  it('坐标 click：按视口换算像素点击，onAction 上报解析回的 selector 形态', async () => {
    const { page, calls } = makeCoordStubPage();
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', x: 500, y: 400 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点击新增按钮', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    // 1000x800 viewport: normalized (500,400) -> pixels (500,320)
    expect(calls).toContain('mouse:click:500,320');
    expect(reported).toEqual([{ a: { type: 'click', selector: '#hit' }, ok: true }]);
  });

  it('坐标 fill：点焦+全选+键入+Tab，回读一致后上报 selector 形态', async () => {
    const { page, calls } = makeCoordStubPage();
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'fill', x: 200, y: 100, value: '自动化测试-9527' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '填写分类名称', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(actionCalls(calls)).toEqual([
      'mouse:click:200,80',
      'press:ControlOrMeta+A',
      'type:自动化测试-9527',
      'press:Tab',
      'wait:80',
    ]);
    expect(reported).toEqual([{ a: { type: 'fill', selector: '#hit', value: '自动化测试-9527' }, ok: true }]);
  });

  it('同目标 3 连错：第 3 次失败后注入停止重试+页面自检指令', async () => {
    const { page } = makeStubPage();
    (page as unknown as { locator: (s: string) => unknown }).locator = (selector: string) => ({
      first: () => ({ click: async () => { throw new Error(`no such element: ${selector}`); } }),
    });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#missing' }] },
      { actions: [{ type: 'click', selector: '#missing' }] },
      { actions: [{ type: 'click', selector: '#missing' }] },
      { done: true, summary: '自检后放弃该目标' },
    ]);
    await runAiTask(page, '点一个持续不存在的目标', llm);
    // 2 consecutive errors only feed back the error itself; only 3 consecutive errors inject a [system] forced self-check (to prevent selector/coordinate spinning)
    expect(requests[2]).toContain('no such element: #missing');
    expect(requests[2]).not.toContain('已连续 3 次失败');
    expect(requests[3]).toContain('已连续 3 次失败');
    expect(requests[3]).toContain('停止对它重试');
  });

  it('每轮最多执行 2 个动作（第 3 个起丢弃）', async () => {
    const { page, calls } = makeStubPage();
    const { llm } = makeMockLlm([
      { actions: [{ type: 'wait', ms: 1 }, { type: 'wait', ms: 2 }, { type: 'wait', ms: 3 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '连发等待', llm);
    expect(calls).toContain('wait:1');
    expect(calls).toContain('wait:2');
    expect(calls).not.toContain('wait:3');
  });

  it('valueSub 替换：占位符在执行时刻还原为真实值，反馈不含真实值', async () => {
    const { page, calls } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#pwd', value: '__ITEST_PASSWORD__' }] },
      { done: true, summary: 'ok' },
    ]);
    const summary = await runAiTask(page, '填密码', llm, false, {
      valueSub: (v) => (v === '__ITEST_PASSWORD__' ? 'RealSecret!9' : v),
    });
    expect(summary).toBe('ok（凭据占位符已替换 1 处为环境凭据）');
    expect(calls).toContain('type:#pwd:RealSecret!9');
    // Readback hits the real value -> feedback ok, and no request of any turn contains the plaintext
    expect(requests[1]).toContain('fill #pwd: ok');
    expect(requests[1]).not.toContain('RealSecret!9');
  });

  it('替换后 mismatch：反馈不回显实际值/目标值，只给长度', async () => {
    const calls: string[] = [];
    // React truncation simulation: readback value differs from the typed value
    const page = {
      url: () => 'https://sut.example/login',
      viewportSize: () => ({ width: 1280, height: 800 }),
      screenshot: async () => Buffer.from('png'),
      evaluate: async (fn: unknown) => (String(fn).includes('getComputedStyle') ? { items: [], total: 0, scanCapped: false } : []),
      goto: async () => {},
      waitForLoadState: async () => {},
      keyboard: { press: async () => {} },
      waitForTimeout: async () => {},
      locator: (selector: string) => ({
        first: () => ({
          click: async () => {},
          fill: async () => {},
          pressSequentially: async (v: string) => { calls.push(`type:${v}`); },
          inputValue: async () => 'Trun',
          waitFor: async () => undefined,
          evaluate: async () => undefined,
          screenshot: async () => Buffer.from('z'),
        }),
      }),
    } as unknown as Page;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#pwd', value: '__ITEST_STEP_SECRET__' }] },
      { fail: 'stop' },
    ]);
    await expect(
      runAiTask(page, '填敏感值', llm, false, {
        valueSub: (v) => (v === '__ITEST_STEP_SECRET__' ? 'RealSecret!9' : v),
      }),
    ).rejects.toThrow('aiTask 放弃');
    expect(calls).toEqual(['type:RealSecret!9']);
    expect(requests[1]).toContain('实际值与目标不一致（实际值长度 4）');
    expect(requests[1]).not.toContain('RealSecret!9');
    expect(requests[1]).not.toContain('Trun');
  });

  it('未替换 mismatch：保持既有回显（实际值+目标值）', async () => {
    const page = {
      url: () => 'https://sut.example/login',
      viewportSize: () => ({ width: 1280, height: 800 }),
      screenshot: async () => Buffer.from('png'),
      evaluate: async (fn: unknown) => (String(fn).includes('getComputedStyle') ? { items: [], total: 0, scanCapped: false } : []),
      goto: async () => {},
      waitForLoadState: async () => {},
      keyboard: { press: async () => {} },
      waitForTimeout: async () => {},
      locator: (selector: string) => ({
        first: () => ({
          click: async () => {},
          fill: async () => {},
          pressSequentially: async () => {},
          inputValue: async () => 'actual-x',
          waitFor: async () => undefined,
          evaluate: async () => undefined,
          screenshot: async () => Buffer.from('z'),
        }),
      }),
    } as unknown as Page;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#u', value: 'expected' }] },
      { fail: 'stop' },
    ]);
    await expect(runAiTask(page, '填用户名', llm)).rejects.toThrow();
    expect(requests[1]).toContain('实际值 "actual-x" 与目标 "expected" 不一致');
  });

  it('navigate 动作：goto http(s) 绝对地址并反馈 ok；非法 scheme 被 parseAction 丢弃', async () => {
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'navigate', url: 'https://sut.example/home' }, { type: 'navigate', url: 'javascript:alert(1)' }] },
      { done: true, summary: '已导航' },
    ]);
    await runAiTask(page, '去首页', llm);
    expect(requests[1]).toContain('navigate https://sut.example/home: ok');
  });

  it('opts.scopeOrigins 范围闸：白名单内 goto 放行；越界事前拒收（不 goto）且反馈行点名允许范围', async () => {
    const { page, calls } = makeStubPage();
    const reported: Array<{ ok: boolean; url?: string }> = [];
    const { llm, requests } = makeMockLlm([
      {
        actions: [
          { type: 'navigate', url: 'https://sut.example/home' },
          { type: 'navigate', url: 'https://192.168.30.123:1688/login' },
        ],
      },
      { done: true, summary: '结束' },
    ]);
    await runAiTask(page, '探索', llm, false, {
      scopeOrigins: ['https://sut.example'],
      onAction: (a, ok) => reported.push({ ok, url: (a as { url?: string }).url }),
    });
    // Inside the whitelist: executes as usual
    expect(calls).toContain('goto:https://sut.example/home');
    // Out of bounds: not executed (no goto produced), the feedback line is actionable
    expect(calls).not.toContain('goto:https://192.168.30.123:1688/login');
    expect(requests[1]).toContain('探索范围被拒');
    expect(requests[1]).toContain('https://sut.example');
    expect(requests[1]).toContain('输出 fail 如实说明');
    // The reporting chain faithfully records fail (the rejection trace is visible in trail/reports)
    const rejected = reported.find((r) => r.url === 'https://192.168.30.123:1688/login');
    expect(rejected?.ok).toBe(false);
  });

  it('opts.scopeOrigins 空数组 = 全拒（起点 origin 不可解析时的保守口径）', async () => {
    const { page, calls } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'navigate', url: 'https://sut.example/home' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '探索', llm, false, { scopeOrigins: [] });
    expect(calls).not.toContain('goto:https://sut.example/home');
    expect(requests[1]).toContain('探索范围被拒');
  });

  it('opts.maxTurns 覆盖轮数上限并出现在报错文案', async () => {
    const { page } = makeStubPage();
    const { llm } = makeMockLlm(Array.from({ length: 3 }, () => ({ actions: [{ type: 'wait', ms: 1 }] })));
    await expect(runAiTask(page, '完不成', llm, false, { maxTurns: 2 })).rejects.toThrow(/超过 2 轮未完成/);
  });

  it('lang 缺省回落 zh-CN（无用户上下文确定性输出语言）', async () => {
    const { page } = makeStubPage();
    const { llm, langs } = makeMockLlm([{ done: true, summary: 'ok' }]);
    await runAiTask(page, '一步完成', llm);
    expect(langs[0]).toBe('zh-CN');
  });

  it('opts.lang=en-US 透传给 LLM 请求', async () => {
    const { page } = makeStubPage();
    const { llm, langs } = makeMockLlm([{ done: true, summary: 'ok' }]);
    await runAiTask(page, '一步完成', llm, false, { lang: 'en-US' });
    expect(langs[0]).toBe('en-US');
  });

  it('resourceManifest 进系统提示词且不含真实凭据', async () => {
    const { page } = makeStubPage();
    const { llm, systems } = makeMockLlm([{ done: true, summary: 'ok' }]);
    // The manifest is granted together with the credential capability: the manifest and placeholder form are only disclosed when valueSub is attached
    // (2026-10-26 fix: unconditional disclosure made the AI proactively re-fill account/password fields with placeholders).
    await runAiTask(page, '登录', llm, false, {
      valueSub: (v: string) => v,
      resourceManifest: '可用 web 服务：\n- backend（默认） http://10.0.0.1:90 已配置凭据\n- staging http://10.0.0.9 未配置凭据',
    });
    expect(systems[0]).toContain('backend（默认） http://10.0.0.1:90');
    expect(systems[0]).toContain('未配置凭据');
    expect(systems[0]).toContain('__ITEST_USERNAME@服务名__');
    // Not injected by default (callers without a manifest keep the prompt form identical to before)
    const { llm: l2, systems: s2 } = makeMockLlm([{ done: true, summary: 'ok' }]);
    await runAiTask(page, '登录', l2);
    expect(s2[0]).not.toContain('可用 web 服务');
  });

  it('未授予凭据能力时清单与占位符形态都不进提示词', async () => {
    const { page } = makeStubPage();
    const { llm, systems } = makeMockLlm([{ done: true, summary: 'ok' }]);
    await runAiTask(page, '识别验证码并填入验证码框', llm, false, {
      resourceManifest: '可用 web 服务：\n- backend（默认） http://10.0.0.1:90 已配置凭据',
    });
    expect(systems[0]).not.toContain('可用 web 服务');
    expect(systems[0]).not.toContain('ITEST_USERNAME');
  });

  it('click 开出新标签页 → 反馈注明新开页、不判「无观测变化」，下一轮上下文带上已开标签页', async () => {
    // prod228 2026-12-01: the SOC 大屏「通报总数」card opens its detail in a new tab via window.open; the current page stays
    // byte-identical, so the old code told the model「页面无观测变化…不要原样重试」— it retried a live control until the budget ran out.
    const calls: string[] = [];
    const pageHandlers: Array<(p: unknown) => void> = [];
    const openedTab = { url: () => 'https://sut.example/detail', isClosed: () => false };
    const page = {
      url: () => 'https://sut.example/dash',
      context: () => ({ on: (ev: string, h: (p: unknown) => void) => { if (ev === 'page') pageHandlers.push(h); } }),
      viewportSize: () => ({ width: 1280, height: 800 }),
      screenshot: async () => Buffer.from('jpg'),
      evaluate: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('canvas')) return 0;
        if (src.includes('getComputedStyle')) return { items: [], total: 0, scanCapped: false };
        return [];
      },
      goto: async () => {},
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {}, type: async () => {} },
      mouse: { click: async () => {} },
      locator: (selector: string) => ({
        first: () => ({
          click: async () => {
            calls.push(`click:${selector}`);
            // The context's page event lands asynchronously after the click resolves, like the real channel.
            if (selector === '#report-count') setTimeout(() => pageHandlers.forEach((h) => h(openedTab)), 5);
          },
        }),
      }),
    } as unknown as Page;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#report-count' }] },
      { done: true, summary: '已打开通报详情' },
    ]);

    const summary = await runAiTask(page, '点开通报总数查看详情', llm);

    expect(summary).toBe('已打开通报详情');
    expect(calls).toContain('click:#report-count');
    // Immediate feedback: the popup is named, and the dead-target hint must NOT fire.
    expect(requests[1]).toContain('本步新开了 1 个标签页');
    expect(requests[1]).toContain('https://sut.example/detail');
    expect(requests[1]).not.toContain('页面无观测变化');
    // Roll-up survives into later turns' context (lastResults is per-turn).
    expect(requests[1]).toContain('本次步骤期间新开的标签页');
  });

  it('click 无新标签页且四信号不变 → 仍判「无观测变化」（宽限期不改变结论）', async () => {
    const { page, calls } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#dead' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点击无响应按钮', llm);
    expect(calls).toContain('click:#dead');
    expect(requests[1]).toContain('页面无观测变化');
    expect(requests[1]).not.toContain('新开了');
  });
});

describe('runAiTask 坐标解析：上浮/下沉/富化/唯一性门（命中树真实路径）', () => {
  it('click 命中 button 内层 span → 上浮交互祖先 + has-text 富化，上报富化 selector 形态', async () => {
    // prod228 measured weakness regression: elementFromPoint hits the inner span of <button><span>查询</span></button>
    const { page, calls } = makeTreeStubPage({
      hit: {
        tag: 'span',
        text: '查询',
        parent: { tag: 'button', classes: ['el-button', 'el-button--primary'], text: '查询', interactive: true },
      },
      docHits: {
        // 2 identical buttons (查询/重置) -> the base-class selector multi-matches -> short-text enrichment narrows it
        'button.el-button.el-button--primary': ['查询', '重置'],
      },
    });
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', x: 500, y: 400 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点击查询按钮', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(calls).toContain('mouse:click:500,320');
    // No longer a bare span: surfaced to button, and with multiple matches it carries has-text narrowing (unique on page)
    expect(reported).toEqual([
      { a: { type: 'click', selector: 'button.el-button.el-button--primary:has-text("查询")' }, ok: true },
    ]);
    expect(requests[1]).toContain('has-text("查询")');
  });

  it('click 命中裸 span 多命中且无富化信号 → 坐标形态上报（unique=false，固化管线自动拒绝）', async () => {
    const { page } = makeTreeStubPage({
      hit: { tag: 'span', parent: { tag: 'div' } },
      docHits: {
        span: ['a', 'b', 'c'],
        'span:nth-of-type(1)': ['a', 'b'],
      },
    });
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', x: 500, y: 400 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点目标', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(reported).toEqual([{ a: { type: 'click', x: 500, y: 400 }, ok: true }]);
  });

  it('fill 命中包装容器 → 下沉内部 input，placeholder selector 上报（真实下沉路径）', async () => {
    const state = { typed: '' };
    const { page } = makeTreeStubPage(
      {
        hit: {
          tag: 'label',
          text: '事件名称',
          inner: [{ tag: 'input', placeholder: '请输入事件名称', getValue: () => state.typed }],
        },
        docHits: { 'input[placeholder="请输入事件名称"]': [''] },
      },
      state,
    );
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'fill', x: 200, y: 100, value: '自动化测试-9527' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '填写事件名称', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(reported).toEqual([
      { a: { type: 'fill', selector: 'input[placeholder="请输入事件名称"]', value: '自动化测试-9527' }, ok: true },
    ]);
  });

  it('screenshot 坐标形态：下轮带 clip 裁剪图 + 坐标系不变的附图说明（deepLocate 适配）', async () => {
    const { page, shots } = makeTreeStubPage({ hit: { tag: 'span' } });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'screenshot', x: 500, y: 400 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '看清局部区域', llm);
    // 1000x800 viewport: (500,400)->pixels(500,320), side length 480 -> clip origin (260,80)
    const crop = shots.find((s) => s && 'clip' in s);
    expect(crop?.clip).toEqual({ x: 260, y: 80, width: 480, height: 480 });
    expect(crop?.type).toBe('jpeg');
    expect(crop?.quality).toBe(85);
    expect(requests[1]).toContain('全页坐标系不变');
  });

  it('screenshot selector 形态不回归：仍走元素 4x 白底截图通道', async () => {
    const { page } = makeTreeStubPage({ hit: { tag: 'span' } });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'screenshot', selector: '#captcha-img' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '识别验证码', llm);
    expect(requests[1]).toContain('#captcha-img');
    expect(requests[1]).toContain('4 倍放大白底截图');
  });
});

describe('runAiTask 步内子目标清单（plan 协议，对标 midscene sub-goals）', () => {
  it('首轮输出 plan → 次轮回显进度；完成时 summary 附子目标结算', async () => {
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      {
        actions: [{ type: 'click', selector: '#open-dialog' }], done: false,
        plan: [{ text: '打开新增对话框' }, { text: '填写名称' }, { text: '保存并确认' }],
      },
      {
        actions: [{ type: 'fill', selector: '#name', value: 'x' }], done: false,
        plan: [{ text: '打开新增对话框', done: true }, { text: '填写名称' }, { text: '保存并确认' }],
      },
      {
        done: true, summary: '创建完成',
        plan: [
          { text: '打开新增对话框', done: true },
          { text: '填写名称', done: true },
          { text: '保存并确认', done: true },
        ],
      },
    ]);
    const summary = await runAiTask(page, '创建一个分类', llm);
    // Turn 1 has no list yet, no echo
    expect(requests[0]).not.toContain('子目标进度');
    // Turn 2 echoes turn 1's list (all in progress) -- gives the model direction, prevents drift
    expect(requests[1]).toContain('子目标进度');
    expect(requests[1]).toContain('1. [进行中] 打开新增对话框');
    // Turn 3 echoes the state updated in turn 2 (1 done)
    expect(requests[2]).toContain('1. [完成] 打开新增对话框');
    expect(requests[2]).toContain('2. [进行中] 填写名称');
    // The final list in the done response is persisted first, then settled
    expect(summary).toBe('创建完成（子目标 3/3 完成）');
  });

  it('部分未完成时如实结算（2/3）', async () => {
    const { page } = makeStubPage();
    const { llm } = makeMockLlm([
      {
        done: true, summary: '先到这里',
        plan: [{ text: 'a', done: true }, { text: 'b', done: true }, { text: 'c' }],
      },
    ]);
    const summary = await runAiTask(page, '多目标', llm);
    expect(summary).toBe('先到这里（子目标 2/3 完成）');
  });

  it('无 plan 的简单指令：不回显进度块、summary 不附结算（既有行为不变）', async () => {
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#a' }], done: false },
      { done: true, summary: 'ok' },
    ]);
    const summary = await runAiTask(page, '点一下', llm);
    expect(requests[1]).not.toContain('子目标进度');
    expect(summary).toBe('ok');
  });

  it('非法 plan 宽容忽略（全无效条目/非数组），不纠错不烧轮次', async () => {
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#a' }], plan: [{ text: '' }, { nope: 1 }, ''] },
      { done: true, summary: 'ok', plan: 'not-an-array' },
    ]);
    const summary = await runAiTask(page, '宽容', llm);
    expect(requests[1]).not.toContain('子目标进度');
    expect(summary).toBe('ok');
  });
});

describe('runAiTask 数据库取证通道（sql 动作，探索会话专用）', () => {
  it('未挂 runSqlProbe → 机械拒收（不静默忽略），反馈可行动', async () => {
    const { page } = makeStubPage();
    const reported: Array<{ ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT id FROM assets' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, {
      onAction: (a, ok) => reported.push({ ok }),
    });
    expect(requests[1]).toContain('未开通数据库取证通道');
    expect(reported).toEqual([{ ok: false }]);
  });

  it('只读守卫拒绝写语句 → probe 根本不被调用（不触库）+ 反馈点名原因', async () => {
    const { page } = makeStubPage();
    let probeCalls = 0;
    const reported: Array<{ ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'DELETE FROM assets' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '删库里的记录', llm, false, {
      runSqlProbe: async () => {
        probeCalls += 1;
        return { ok: true, rowCount: 0, truncated: false, rows: [] };
      },
      onAction: (a, ok) => reported.push({ ok }),
    });
    expect(probeCalls).toBe(0);
    expect(requests[1]).toContain('只读守卫拒绝');
    expect(requests[1]).toContain('SELECT / WITH');
    expect(reported).toEqual([{ ok: false }]);
  });

  it('取证成功 → 回灌行内容 + onAction ok=true + 不产生任何页面动作（查库不改页面）', async () => {
    const { page, calls } = makeStubPage();
    const reported: Array<{ ok: boolean; type: string }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT id,name FROM assets', limit: 5 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库取证', llm, false, {
      runSqlProbe: async (query, opts) => {
        expect(query).toBe('SELECT id,name FROM assets');
        expect(opts.limit).toBe(5);
        return { ok: true, rowCount: 2, truncated: false, rows: [{ id: 1, name: '资产A' }, { id: 2, name: '资产B' }] };
      },
      onAction: (a, ok) => reported.push({ ok, type: a.type }),
    });
    expect(requests[1]).toContain('sql ok（2 行）');
    expect(requests[1]).toContain('id=1 | name=资产A');
    expect(reported).toEqual([{ ok: true, type: 'sql' }]);
    // sql doesn't enter the browser executor: no goto / no settle waits
    expect(actionCalls(calls)).toEqual([]);
  });

  it('取证失败 → 反馈错误行 + onAction ok=false（不中断会话）', async () => {
    const { page } = makeStubPage();
    const reported: Array<{ ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT * FROM nope' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, {
      runSqlProbe: async () => ({ ok: false, error: 'relation "nope" does not exist' }),
      onAction: (a, ok) => reported.push({ ok }),
    });
    expect(requests[1]).toContain('sql: error');
    expect(requests[1]).toContain('does not exist');
    expect(reported).toEqual([{ ok: false }]);
  });

  it('同一查询连续 3 次失败 → 注入「不要再用同一条查询重试」自检行；成功后 streak 清零', async () => {
    const { page } = makeStubPage();
    const fail = async () => ({ ok: false as const, error: 'syntax error' });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT bad FROM t' }] },
      { actions: [{ type: 'sql', query: 'SELECT bad FROM t' }] },
      { actions: [{ type: 'sql', query: 'SELECT bad FROM t' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, { runSqlProbe: fail });
    expect(requests[2]).not.toContain('已连续 3 次失败');
    expect(requests[3]).toContain('已连续 3 次失败');
    expect(requests[3]).toContain('不要再用同一条查询重试');
    // The self-check wording is the DB-query form (not the page self-check form -- that would steer the model toward "verify the page from screenshots")
    expect(requests[3]).not.toContain('先用截图核对当前页面');
  });

  it('成功一次后 streak 清零（不累计到 3 连错）', async () => {
    const { page } = makeStubPage();
    let n = 0;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT x FROM t' }] },
      { actions: [{ type: 'sql', query: 'SELECT x FROM t' }] },
      { actions: [{ type: 'sql', query: 'SELECT x FROM t' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, {
      runSqlProbe: async () => {
        n += 1;
        return n === 2
          ? { ok: true, rowCount: 1, truncated: false, rows: [{ x: 1 }] }
          : { ok: false, error: 'syntax error' };
      },
    });
    // The 2nd success resets the streak -> the 3rd failure is only a 1-streak, no self-check triggered
    expect(requests[3]).not.toContain('已连续 3 次失败');
  });

  it('畸形 sql 动作（空 query）被丢弃：不调 probe、反馈「没有可执行的动作」', async () => {
    const { page } = makeStubPage();
    let probeCalls = 0;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'sql', query: '' }, { type: 'sql' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, {
      runSqlProbe: async () => {
        probeCalls += 1;
        return { ok: true, rowCount: 0, truncated: false, rows: [] };
      },
    });
    expect(probeCalls).toBe(0);
    expect(requests[1]).toContain('没有可执行的动作');
  });

  it('db 归属透传：模型点名库名 → probe 收到该 db', async () => {
    const { page } = makeStubPage();
    let gotDb: string | undefined;
    const { llm } = makeMockLlm([
      { actions: [{ type: 'sql', query: 'SELECT 1', db: 'SIEM数据库' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '查库', llm, false, {
      runSqlProbe: async (_q, opts) => {
        gotDb = opts.db;
        return { ok: true, rowCount: 1, truncated: false, rows: [{ '1': 1 }] };
      },
    });
    expect(gotDb).toBe('SIEM数据库');
  });
});

describe('runAiTask 仓库读码通道（repo 动作，有代码提交范围的探索会话专用）', () => {
  it('未挂 runRepoRead → 机械拒收（不静默忽略），反馈可行动', async () => {
    const { page } = makeStubPage();
    const reported: Array<{ ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'read', path: 'src/routes.ts' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '读码', llm, false, {
      onAction: (a, ok) => reported.push({ ok }),
    });
    expect(requests[1]).toContain('未开通仓库读码通道');
    expect(reported).toEqual([{ ok: false }]);
  });

  it('read op：默认 offset=0 / maxLines=200 透传，内容回灌 + onAction ok=true + 不进浏览器执行器', async () => {
    const { page, calls } = makeStubPage();
    let got: RepoReadRequest | undefined;
    const reported: Array<{ ok: boolean; type: string }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'read', path: 'src/routes.ts' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '读码', llm, false, {
      runRepoRead: async (req) => {
        got = req;
        return { ok: true, content: "1 path:'/asset/list'" };
      },
      onAction: (a, ok) => reported.push({ ok, type: a.type }),
    });
    expect(got).toEqual({ op: 'read', path: 'src/routes.ts', offset: 0, maxLines: 200 });
    expect(requests[1]).toContain('repo read src/routes.ts ok');
    expect(requests[1]).toContain("path:'/asset/list'");
    expect(reported).toEqual([{ ok: true, type: 'repo' }]);
    expect(actionCalls(calls)).toEqual([]);
  });

  it('maxLines 超限钳到 200；offset 透传', async () => {
    const { page } = makeStubPage();
    const got: RepoReadRequest[] = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'read', path: 'a.ts', offset: 50, maxLines: 9999 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '读码', llm, false, {
      runRepoRead: async (req) => {
        got.push(req);
        return { ok: true, content: 'x' };
      },
    });
    expect(got[0]).toMatchObject({ op: 'read', offset: 50, maxLines: 200 });
  });

  it('path 超长截断到 200（通道拿到的是截断后的 path）', async () => {
    const { page } = makeStubPage();
    let got: RepoReadRequest | undefined;
    const { llm } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'ls', path: 'x'.repeat(500) }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '列目录', llm, false, {
      runRepoRead: async (req) => {
        got = req;
        return { ok: true, content: 'src/' };
      },
    });
    expect(got?.op).toBe('ls');
    expect(got && 'path' in got ? (got.path ?? '').length : -1).toBe(200);
  });

  it('通道失败 → 错误反馈 + onAction ok=false（不中断会话）', async () => {
    const { page } = makeStubPage();
    const reported: Array<{ ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'grep', pattern: 'login' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '搜码', llm, false, {
      runRepoRead: async () => ({ ok: false, error: 'path escapes cwd: /etc/passwd' }),
      onAction: (a, ok) => reported.push({ ok }),
    });
    expect(requests[1]).toContain('repo grep');
    expect(requests[1]).toContain('path escapes cwd');
    expect(reported).toEqual([{ ok: false }]);
  });

  it('同一目标连续 3 次失败 → 注入 repo 口径自检行（先 ls/grep 定位，不原样重试）', async () => {
    const { page } = makeStubPage();
    const fail = async (): Promise<RepoReadResult> => ({ ok: false, error: 'no such file' });
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'read', path: 'nope.ts' }] },
      { actions: [{ type: 'repo', op: 'read', path: 'nope.ts' }] },
      { actions: [{ type: 'repo', op: 'read', path: 'nope.ts' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '读码', llm, false, { runRepoRead: fail });
    expect(requests[2]).not.toContain('已连续 3 次失败');
    expect(requests[3]).toContain('已连续 3 次失败');
    expect(requests[3]).toContain('先 ls 上级目录');
  });

  it('畸形 repo 动作（op 非法/缺 pattern）被丢弃：不调通道，反馈「没有可执行的动作」', async () => {
    const { page } = makeStubPage();
    let channelCalls = 0;
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'repo', op: 'wget', path: 'x' }, { type: 'repo', op: 'grep' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '读码', llm, false, {
      runRepoRead: async () => {
        channelCalls += 1;
        return { ok: true, content: 'x' };
      },
    });
    expect(channelCalls).toBe(0);
    expect(requests[1]).toContain('没有可执行的动作');
  });
});

describe('凭据占位符协议（credentialPlaceholderKind / makeCredentialValueSub）', () => {
  it('识别哨兵与花括号变体，裸名与普通文本不认', () => {
    // Exact sentinel form
    expect(credentialPlaceholderKind('__ITEST_USERNAME__')).toBe('user');
    expect(credentialPlaceholderKind('__ITEST_PASSWORD__')).toBe('password');
    expect(credentialPlaceholderKind('__ITEST_STEP_SECRET__')).toBe('secret');
    // Curly-brace variants (the model output form measured in prod228 on 2026-10-21)
    expect(credentialPlaceholderKind('{{ITEST_USERNAME}}')).toBe('user');
    expect(credentialPlaceholderKind('{{__ITEST_USERNAME__}}')).toBe('user');
    expect(credentialPlaceholderKind('{{ITEST_PASSWORD}}')).toBe('password');
    expect(credentialPlaceholderKind('{{ITEST_STEP_SECRET}}')).toBe('secret');
    // Bare names (no sentinel/curly-brace wrapping) are not recognized -- avoids misjudging plain text as a credential
    expect(credentialPlaceholderKind('ITEST_USERNAME')).toBeNull();
    expect(credentialPlaceholderKind('普通文本')).toBeNull();
    expect(credentialPlaceholderKind('{{OTHER_VAR}}')).toBeNull();
    expect(credentialPlaceholderKind('')).toBeNull();
  });

  it('referencesCredential：任意形态（哨兵/花括号/裸名）都算引用，普通文本不算', () => {
    expect(referencesCredential('__ITEST_USERNAME__')).toBe(true);
    expect(referencesCredential('{{ITEST_USERNAME}}')).toBe(true);
    expect(referencesCredential('{{__ITEST_PASSWORD__}}')).toBe(true);
    expect(referencesCredential('ITEST_STEP_SECRET')).toBe(true);
    expect(referencesCredential('在登录页填写 {{ITEST_USERNAME}} 登录')).toBe(true);
    expect(referencesCredential('点击保存按钮')).toBe(false);
    expect(referencesCredential('{{OTHER_VAR}}')).toBe(false);
  });

  it('makeCredentialValueSub：占位符换真实值，缺凭据抛命名错误，非占位符原样', () => {
    const sub = makeCredentialValueSub({ user: 'admin', password: 'pw9', secret: null });
    expect(sub('__ITEST_USERNAME__')).toBe('admin');
    expect(sub('{{ITEST_USERNAME}}')).toBe('admin');
    expect(sub('{{__ITEST_PASSWORD__}}')).toBe('pw9');
    expect(sub('plain')).toBe('plain');
    // Environment has no login configured -> EnvMissing (never silently fill an empty string/literal)
    const noLogin = makeCredentialValueSub({ user: null, password: null, secret: null });
    expect(() => noLogin('__ITEST_USERNAME__')).toThrow(/env-missing/);
    // Step has no secret -> SecretMissing
    expect(() => noLogin('{{ITEST_STEP_SECRET}}')).toThrow(/secret-missing/);
  });

  it('runAiTask：valueSub 抛 EnvMissing 时动作循环直接终止（不反馈给 LLM 空转）', async () => {
    // One of the root causes measured in prod228: missing credentials were fed back to the LLM as an ordinary action error,
    // burning a whole turn of calls on selector retries.
    // Now the first turn's fill throws EnvMissing and the loop terminates -- requests has only 1 entry (turn 2 never happened).
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'fill', selector: '#user', value: '__ITEST_USERNAME__' }], done: true, summary: '填完' },
      { done: true, summary: '不应到达' },
    ]);
    await expect(
      runAiTask(page, '登录', llm, false, { valueSub: makeCredentialValueSub({ user: null, password: null, secret: null }) }),
    ).rejects.toThrow(/env-missing/);
    expect(requests).toHaveLength(1);
  });
});

describe('凭据占位符 @ref 归属协议', () => {
  it('parseCredentialPlaceholder：@ref 形态解析出归属服务', () => {
    expect(parseCredentialPlaceholder('__ITEST_USERNAME@backend__')).toEqual({ kind: 'user', ref: 'backend' });
    expect(parseCredentialPlaceholder('__ITEST_PASSWORD@front_end1__')).toEqual({ kind: 'password', ref: 'front_end1' });
    expect(parseCredentialPlaceholder('{{ITEST_USERNAME@backend}}')).toEqual({ kind: 'user', ref: 'backend' });
    expect(parseCredentialPlaceholder('{{__ITEST_USERNAME@backend__}}')).toEqual({ kind: 'user', ref: 'backend' });
    // The no-ref form still parses, with ref null
    expect(parseCredentialPlaceholder('__ITEST_USERNAME__')).toEqual({ kind: 'user', ref: null });
    expect(parseCredentialPlaceholder('{{ITEST_PASSWORD}}')).toEqual({ kind: 'password', ref: null });
    // Invalid ref (starts with a digit / contains @ / contains spaces) -> the whole placeholder is unrecognized, never degraded to no-ref
    expect(parseCredentialPlaceholder('__ITEST_USERNAME@1bad__')).toBeNull();
    expect(parseCredentialPlaceholder('__ITEST_USERNAME@a@b__')).toBeNull();
    expect(parseCredentialPlaceholder('__ITEST_USERNAME@ bad __')).toBeNull();
    // secret doesn't parse a ref (sensitive secrets are step-level, unrelated to web): the @ segment is ignored
    expect(parseCredentialPlaceholder('__ITEST_STEP_SECRET@x__')).toEqual({ kind: 'secret', ref: null });
    // Bare names / plain text still unrecognized
    expect(parseCredentialPlaceholder('ITEST_USERNAME')).toBeNull();
    expect(parseCredentialPlaceholder('普通文本')).toBeNull();
    expect(parseCredentialPlaceholder('')).toBeNull();
  });

  it('credentialPlaceholder / isValidCredentialRef 往返一致', () => {
    expect(credentialPlaceholder('user', 'backend')).toBe('__ITEST_USERNAME@backend__');
    expect(credentialPlaceholder('password', null)).toBe('__ITEST_PASSWORD__');
    expect(credentialPlaceholder('secret')).toBe('__ITEST_STEP_SECRET__');
    for (const ref of ['backend', 'front_end1', '_x']) expect(isValidCredentialRef(ref)).toBe(true);
    for (const ref of ['', '1bad', 'a-b', 'a b', 'a'.repeat(65)]) expect(isValidCredentialRef(ref)).toBe(false);
    // A rendered placeholder must always parse back to the same ref
    for (const kind of ['user', 'password'] as const) {
      for (const ref of ['backend', 'admin_web']) {
        expect(parseCredentialPlaceholder(credentialPlaceholder(kind, ref))).toEqual({ kind, ref });
      }
    }
  });

  it('referencesCredential：@ref 形态也算引用', () => {
    expect(referencesCredential('__ITEST_USERNAME@backend__')).toBe(true);
    expect(referencesCredential('在 backend 登录页填写 __ITEST_USERNAME@backend__')).toBe(true);
    expect(referencesCredential('{{ITEST_PASSWORD@front}}')).toBe(true);
    expect(referencesCredential('点击保存')).toBe(false);
  });
});

describe('makeCredentialValueSub byRef（@ref 归属解析）', () => {
  it('@ref 命中 byRef，未命中回落默认，再不命中抛点名错误', () => {
    const sub = makeCredentialValueSub({
      user: 'def_u', password: 'def_p', secret: null,
      byRef: (ref) => (ref === 'backend' ? { user: 'be_u', password: 'be_p' } : null),
    });
    expect(sub('__ITEST_USERNAME@backend__')).toBe('be_u');
    expect(sub('__ITEST_PASSWORD@backend__')).toBe('be_p');
    // @ref miss -> falls back to default (different placeholder forms of the same web don't fight each other)
    expect(sub('__ITEST_USERNAME@nope__')).toBe('def_u');
    expect(sub('__ITEST_USERNAME__')).toBe('def_u');
    // Both null -> named error, and the message names the missing ref and the available ref
    const none = makeCredentialValueSub({ user: null, password: null, secret: null, byRef: () => null });
    expect(() => none('__ITEST_USERNAME@backend__')).toThrow(/env-missing/);
    expect(() => none('__ITEST_USERNAME@backend__')).toThrow(/backend/);
  });

  it('secret 恒走步骤密文，不看 byRef', () => {
    const sub = makeCredentialValueSub({
      user: 'u', password: 'p', secret: 'step-secret',
      byRef: () => ({ user: 'x', password: 'y' }),
    });
    expect(sub('__ITEST_STEP_SECRET@anything__')).toBe('step-secret');
  });
});

/**
 * Mechanical gate for destructive actions (default deny). Source of truth: the 11-10 prod live record -- the charter required verifying whether a deletion really landed in the DB ->
 * the model clicked delete -> the asset was really deleted. Charter wording doesn't count as authorization; the gate only accepts an explicit session-level switch.
 */
describe('破坏性动作闸（destructivePolicy）', () => {
  /** Put a button with text=「删除」 in the element list; the model clicks it by coordinate. */
  const delButton = [{ selector: 'button.del', tag: 'button', box: [100, 200, 300, 260] as [number, number, number, number], text: '删除' }];

  it('默认拒：命中破坏性词 → click 未执行 + 反馈含「破坏性」+ onAction ok=false', async () => {
    const { page, calls } = makeElementListStubPage(delButton);
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'click', x: 200, y: 230 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '核查删除是否真落库', llm, false, {
      destructivePolicy: { allow: false },
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    // The gate sits before execution: not a single click happened on the page
    expect(calls.filter((c) => c.startsWith('mouse:click') || c.startsWith('click:'))).toEqual([]);
    expect(reported).toEqual([{ a: { type: 'click', x: 200, y: 230 }, ok: false }]);
    // The feedback tells the model "this is a mechanical rejection; don't reword your way around it"
    expect(requests[1]).toContain('破坏性');
    expect(requests[1]).toContain('已机械拒收');
  });

  it('授权放行：destructivePolicy.allow=true → click 真执行', async () => {
    const { page, calls } = makeElementListStubPage(delButton);
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', x: 200, y: 230 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '核查删除是否真落库', llm, false, {
      destructivePolicy: { allow: true },
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(calls.some((c) => c.startsWith('mouse:click'))).toBe(true);
    expect(reported).toHaveLength(1);
    expect(reported[0]!.ok).toBe(true);
  });

  it('未挂 destructivePolicy → 行为不变（verify / 登录 / 固化路径零回归）', async () => {
    const { page, calls } = makeElementListStubPage(delButton);
    const reported: Array<{ a: unknown; ok: boolean }> = [];
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', x: 200, y: 230 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点删除', llm, false, {
      onAction: (a, ok) => { reported.push({ a, ok }); },
    });
    expect(calls.some((c) => c.startsWith('mouse:click'))).toBe(true);
    expect(reported[0]!.ok).toBe(true);
  });

  it('非破坏性目标不受影响（保存按钮照常点）', async () => {
    const { page, calls } = makeElementListStubPage([
      { selector: 'button.save', tag: 'button', box: [100, 200, 300, 260], text: '保存' },
    ]);
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', x: 200, y: 230 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '保存', llm, false, { destructivePolicy: { allow: false } });
    expect(calls.some((c) => c.startsWith('mouse:click'))).toBe(true);
  });

  it('清单里找不到目标 → 放行（宁可漏判不误杀正常探索）', async () => {
    const { page, calls } = makeElementListStubPage([]);
    const { llm } = makeMockLlm([
      { actions: [{ type: 'click', selector: '#unknown' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '点一个清单外的目标', llm, false, { destructivePolicy: { allow: false } });
    expect(calls.some((c) => c.startsWith('click:#unknown'))).toBe(true);
  });
});

/** Negative-outcome exclusion ledger (minimal slice of externalized memory): the model declares -> the platform accumulates across turns -> fed back into the next turn. */
describe('负面结果账本（excluded）', () => {
  it('模型申报的排除项在下一轮 userMessage 回灌，且历史轮次字节不变', async () => {
    const { page } = makeStubPage();
    const collected: Array<{ claim: string; evidence: string }> = [];
    const { llm, requests, histories } = makeMockLlm([
      { actions: [{ type: 'wait', ms: 1 }], excluded: [{ claim: '列表页无越权', evidence: '切用户后仍见自己数据' }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '探索列表页', llm, false, {
      onExcluded: (items) => { collected.push(...items); },
    });
    // Platform side received the declaration
    expect(collected).toEqual([{ claim: '列表页无越权', evidence: '切用户后仍见自己数据' }]);
    // Turn 2's userMessage contains the feedback block
    expect(requests[1]).toContain('已排除');
    expect(requests[1]).toContain('列表页无越权');
    expect(requests[1]).toContain('切用户后仍见自己数据');
    // Cache-prefix safety: user texts of historical turns are byte-for-byte unchanged (the feedback only enters the current turn)
    const hist = histories[1]!;
    const firstUserText = hist[0]!.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    expect(firstUserText).toBe(requests[0]);
    expect(firstUserText).not.toContain('已排除');
  });

  it('未申报 excluded → userMessage 不含回灌块', async () => {
    const { page } = makeStubPage();
    const { llm, requests } = makeMockLlm([
      { actions: [{ type: 'wait', ms: 1 }] },
      { done: true, summary: 'ok' },
    ]);
    await runAiTask(page, '探索列表页', llm, false);
    expect(requests[1]).not.toContain('已排除');
  });
});
