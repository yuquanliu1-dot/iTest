import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import type { Page } from 'playwright-core';
import type { PreflightReport } from '@itest/shared';

// Mock playwright-core so we can verify dispatch logic without a real browser.
vi.mock('playwright-core', () => {
  const makeLocator = () => ({
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    press: vi.fn().mockResolvedValue(undefined),
    hover: vi.fn().mockResolvedValue(undefined),
    waitFor: vi.fn().mockResolvedValue(undefined),
    isVisible: vi.fn().mockResolvedValue(true),
    isChecked: vi.fn().mockResolvedValue(false),
    check: vi.fn().mockResolvedValue(undefined),
    uncheck: vi.fn().mockResolvedValue(undefined),
    selectOption: vi.fn().mockResolvedValue(undefined),
    innerText: vi.fn().mockResolvedValue('{"code":0}'),
    inputValue: vi.fn().mockResolvedValue('input-val'),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-image')),
    filter: vi.fn().mockReturnThis(),
    first: vi.fn().mockReturnThis(),
    count: vi.fn().mockResolvedValue(1),
    pressSequentially: vi.fn().mockResolvedValue(undefined),
    // waitTargetEnabled's readiness probe (default false = not disabled, so existing click cases pass with zero waiting)
    evaluate: vi.fn().mockResolvedValue(false),
  });

  const getByRole = vi.fn().mockReturnValue(makeLocator());
  const getByText = vi.fn().mockReturnValue(makeLocator());
  const locatorFn = vi.fn().mockReturnValue(makeLocator());

  // Preflight probes the page for login state before the steps run (password-input count, body text). Those probes must
  // not consume the per-step locators queued via __locator.mockReturnValueOnce — the mock queue is call-ordered, not
  // argument-aware, so one probe would shift every queued locator onto the previous resolution. Route the two probe
  // selectors to benign stubs here; every other selector still goes through the shared __locator spy.
  const probeLocator = (selector: string) => {
    if (selector === 'input[type="password"]') return { count: vi.fn().mockResolvedValue(0), first: vi.fn().mockReturnThis() };
    if (selector === 'body') return { innerText: vi.fn().mockResolvedValue(''), first: vi.fn().mockReturnThis() };
    return undefined;
  };
  const pageLocator = vi.fn((selector: string) => probeLocator(selector) ?? locatorFn(selector));

  // url() follows the most recent goto target (real-browser behavior; it also lets the init-goto landed check decide "arrived" without triggering a retry)
  let lastGotoUrl: string | undefined;
  const page = {
    goto: vi.fn((targetUrl: string) => {
      lastGotoUrl = targetUrl;
      return Promise.resolve(undefined);
    }),
    locator: pageLocator,
    getByRole,
    getByText,
    screenshot: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    // console capture (runStepsInContext) subscribes via page.on — a no-op stub keeps the mocked page runnable
    on: vi.fn(),
    url: vi.fn(() => lastGotoUrl ?? 'https://example.com/path'),
    evaluate: vi.fn().mockResolvedValue('登录成功'),
    keyboard: { press: vi.fn().mockResolvedValue(undefined) },
  };

  return {
    chromium: {
      launch: vi.fn().mockResolvedValue({
        newContext: () => ({ newPage: () => Promise.resolve(page) }),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    },
    __page: page,
    // the singleton page is reused across tests, so nav state must be reset per test (real execution starts each newPage from about:blank)
    __resetNav: () => { lastGotoUrl = undefined; },
    __getByRole: getByRole,
    __getByText: getByText,
    __locator: locatorFn,
  };
});

import { executeCaseReal } from '../src/execute/cdp.js';

const mocked = await import('playwright-core') as unknown as {
  __page: Page & {
    goto: ReturnType<typeof vi.fn>;
    screenshot: ReturnType<typeof vi.fn>;
    waitForTimeout: ReturnType<typeof vi.fn>;
    url: ReturnType<typeof vi.fn>;
    evaluate: ReturnType<typeof vi.fn>;
    keyboard: { press: ReturnType<typeof vi.fn> };
  };
  __resetNav: () => void;
  __getByRole: ReturnType<typeof vi.fn>;
  __getByText: ReturnType<typeof vi.fn>;
  __locator: ReturnType<typeof vi.fn>;
};

// the singleton mock page's nav state is reset per test (real execution starts each newPage from about:blank)
beforeEach(() => mocked.__resetNav());

/** The locator instance page.locator() returned for a given selector. page.locator also records preflight's login
 *  probes (password input / body text), so results are looked up by selector instead of by call index. */
function locatorFor(selector: string) {
  const spy = mocked.__page.locator as ReturnType<typeof vi.fn>;
  const idx = spy.mock.calls.findIndex((c) => c[0] === selector);
  return spy.mock.results[idx]!.value as Record<string, ReturnType<typeof vi.fn>>;
}

describe('executeCaseReal — dispatch via mocked chromium', () => {
  it('navigate action forwards url + waitUntil to page.goto', async () => {
    mocked.__page.goto.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://example.com' }] }],
      { reportId: 'r-1' },
    );
    expect(mocked.__page.goto).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 30000 }));
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('passed');
    // step-level start time: the report page renders "started HH:MM:SS" from it
    expect(results[0]!.startedAt).toBeTruthy();
    expect(Number.isNaN(new Date(results[0]!.startedAt!).getTime())).toBe(false);
  });

  it('click action picks first locator candidate and invokes click()', async () => {
    mocked.__locator.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000002',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#btn' }] }] }],
      { reportId: 'r-2' },
    );
    expect(mocked.__locator).toHaveBeenCalledWith('#btn');
  });

  // -- waitTargetEnabled (prod228 2b64ba27 / 5b86de6e regressions) --
  // Recorder-paced fast steps force-clicked ahead of page load: Modify got clicked during the spinner, edit mode never entered,
  // and the following fill timed out on a permanently disabled textarea. Fix = bounded waiting on the target's (or its ancestor button's)
  // disabled/loading state; a probe failure counts as ready and keeps today's behavior; if still disabled at the deadline, give up and throw target-disabled.

  function clickWaitLocator(evaluateImpl: ReturnType<typeof vi.fn>) {
    return {
      click: vi.fn().mockResolvedValue(undefined),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      evaluate: evaluateImpl,
    };
  }

  it('click 目标先禁用后恢复：等到恢复后才 click', async () => {
    const evaluate = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const loc = clickWaitLocator(evaluate);
    mocked.__locator.mockClear();
    // Once: the locator factory is a cross-case singleton; mockReturnValue would permanently pollute later cases
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000053',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#modify' }] }] }],
      { reportId: 'r-click-wait' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(evaluate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(loc.click).toHaveBeenCalledTimes(1);
    expect(loc.click).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    // the locator is a cross-case singleton: clear this case's results so later cases reading mock.results[0] aren't polluted
    mocked.__locator.mockClear();
  });

  it('click 目标恒禁用：有界等待后放弃强点，步骤失败并带 target-disabled', async () => {
    const evaluate = vi.fn().mockResolvedValue(true);
    const loc = clickWaitLocator(evaluate);
    mocked.__locator.mockClear();
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000054',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#modify' }] }] }],
      { reportId: 'r-click-stuck' },
    );
    // Semantics change after the 5b86de6e live record: force-clicking a still-disabled target is a no-op, so prefer failing
    // (the step has no instruction, the test env doesn't trigger AI fallback, it goes straight red).
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('target-disabled');
    expect(evaluate.mock.calls.length).toBeGreaterThan(5); // maxIters fallback guarantees termination even though the wall clock doesn't advance
    expect(loc.click).not.toHaveBeenCalled();
    mocked.__locator.mockClear();
  });

  it('fill 目标先禁用后恢复：等到恢复后才 fill', async () => {
    const evaluate = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const loc = {
      fill: vi.fn().mockResolvedValue(undefined),
      pressSequentially: vi.fn().mockResolvedValue(undefined),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      evaluate,
    };
    mocked.__locator.mockClear();
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000055',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '.el-textarea__inner' }], value: 'test' }] }],
      { reportId: 'r-fill-wait' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(evaluate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(loc.fill).toHaveBeenCalled();
    mocked.__locator.mockClear();
  });

  it('fill 目标恒禁用：放弃填入，步骤失败并带 target-disabled', async () => {
    const evaluate = vi.fn().mockResolvedValue(true);
    const loc = {
      fill: vi.fn().mockResolvedValue(undefined),
      pressSequentially: vi.fn().mockResolvedValue(undefined),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      evaluate,
    };
    mocked.__locator.mockClear();
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000056',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '.el-textarea__inner' }], value: 'test' }] }],
      { reportId: 'r-fill-stuck' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('target-disabled');
    expect(loc.fill).not.toHaveBeenCalled();
    mocked.__locator.mockClear();
  });

  it('fill action passes value through to fill()', async () => {
    const page = mocked.__page as unknown as { goto: ReturnType<typeof vi.fn>; screenshot: ReturnType<typeof vi.fn> };
    page.screenshot.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000003',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'testId', value: 'user' }], value: 'alice' }] }],
      { reportId: 'r-3' },
    );
    expect(page.screenshot).toHaveBeenCalled();
  });

  it('failing step records error and stops the run', async () => {
    mocked.__page.goto.mockImplementationOnce(() => Promise.reject(new Error('boom')));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000004',
      [
        { order: 1, compiled: [{ kind: 'navigate', url: 'https://x.test' }] },
        { order: 2, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#nope' }] }] },
      ],
      { reportId: 'r-4' },
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/boom/);
    // failed steps carry the start time too (the report page renders it uniformly)
    expect(results[0]!.startedAt).toBeTruthy();
  });

  it('check action performs check only when state differs', async () => {
    mocked.__page.waitForTimeout.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'check', locator: [{ strategy: 'css', value: '#cb' }], checked: true }] }],
      { reportId: 'r-check' },
    );
    const loc = locatorFor('#cb');
    expect(loc.check).toHaveBeenCalled();
    expect(loc.uncheck).not.toHaveBeenCalled();
    expect(loc.isChecked).toHaveBeenCalled();
  });

  it('select action forwards materialized value to selectOption', async () => {
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'select', locator: [{ strategy: 'css', value: 'select' }], value: 'cn' }] }],
      { reportId: 'r-select' },
    );
    const loc = locatorFor('select');
    expect(loc.selectOption).toHaveBeenCalledWith('cn', expect.objectContaining({ timeout: 5000 }));
  });

  it('hover falls back to visible-filtered first() on strict mode violation', async () => {
    mocked.__locator.mockClear();
    // Common in recorder scenarios: text/CSS matching multiple elements (repeated dates in tables, same-named links).
    const okHover = vi.fn().mockResolvedValue(undefined);
    const multi = {
      hover: vi.fn().mockRejectedValueOnce(new Error('strict mode violation: locator(\'tr\') resolved to 3 elements')),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnValue({ hover: okHover }),
      count: vi.fn().mockResolvedValue(3),
    };
    mocked.__locator.mockImplementationOnce(() => multi as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000027',
      [{ order: 1, compiled: [{ kind: 'hover', locator: [{ strategy: 'css', value: 'tr' }] }] }],
      { reportId: 'r-hover-strict' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(multi.filter).toHaveBeenCalledWith({ visible: true });
    expect(multi.first).toHaveBeenCalled();
    expect(okHover).toHaveBeenCalled();
  });

  it('click strict-mode 兜底先过滤 visible 再 first（隐藏克隆不得劫持）', async () => {
    mocked.__locator.mockClear();
    // Rule-view replay regression: [title="查看"] matched 7 elements (the display:none template clones inside
    // Element-UI's .hidden-columns come first in DOM order), so bare .first() grabbed an invisible copy and waited until timeout.
    const okClick = vi.fn().mockResolvedValue(undefined);
    const multi = {
      click: vi
        .fn()
        .mockRejectedValueOnce(new Error('strict mode violation: locator(\'[title="查看"]\') resolved to 7 elements')),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnValue({ click: okClick }),
      count: vi.fn().mockResolvedValue(7),
    };
    // Two Onces: the initial click and the fallback path's second tryFirstMatch each resolve the locator once, and both must get multi
    mocked.__locator.mockImplementationOnce(() => multi as never);
    mocked.__locator.mockImplementationOnce(() => multi as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000028',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '[title="查看"]' }] }] }],
      { reportId: 'r-click-strict' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(multi.filter).toHaveBeenCalledWith({ visible: true });
    expect(okClick).toHaveBeenCalled();
  });

  it('press action forwards key to locator.press（录制 Enter 提交回放）', async () => {
    mocked.__locator.mockClear();
    const press = vi.fn().mockResolvedValue(undefined);
    const loc = {
      press,
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      evaluate: vi.fn().mockResolvedValue(false),
    };
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000060',
      [{ order: 1, compiled: [{ kind: 'press', locator: [{ strategy: 'css', value: 'input[name=captcha]' }], key: 'Enter' }] }],
      { reportId: 'r-press' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(press).toHaveBeenCalledWith('Enter', expect.objectContaining({ timeout: 5000 }));
    mocked.__locator.mockClear();
  });

  it('press falls back to visible-filtered first() on strict mode violation', async () => {
    mocked.__locator.mockClear();
    const okPress = vi.fn().mockResolvedValue(undefined);
    const multi = {
      press: vi.fn().mockRejectedValueOnce(new Error('strict mode violation: locator(\'input\') resolved to 2 elements')),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnValue({ press: okPress }),
      count: vi.fn().mockResolvedValue(2),
    };
    mocked.__locator.mockReturnValueOnce(multi as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000061',
      [{ order: 1, compiled: [{ kind: 'press', locator: [{ strategy: 'css', value: 'input' }], key: 'Enter' }] }],
      { reportId: 'r-press-strict' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(multi.filter).toHaveBeenCalledWith({ visible: true });
    expect(okPress).toHaveBeenCalledWith('Enter', expect.objectContaining({ timeout: 5000 }));
    mocked.__locator.mockClear();
  });

  it('press 目标恒禁用：放弃按键，步骤失败并带 target-disabled', async () => {
    mocked.__locator.mockClear();
    // evaluate always true = the target is in a disabled/loading state (waitTargetEnabled probe)
    const evaluate = vi.fn().mockResolvedValue(true);
    const loc = {
      press: vi.fn().mockResolvedValue(undefined),
      filter: vi.fn().mockReturnThis(),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      evaluate,
    };
    mocked.__locator.mockReturnValueOnce(loc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000062',
      [{ order: 1, compiled: [{ kind: 'press', locator: [{ strategy: 'css', value: 'input[name=captcha]' }], key: 'Enter' }] }],
      { reportId: 'r-press-stuck' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('target-disabled');
    expect(loc.press).not.toHaveBeenCalled();
    mocked.__locator.mockClear();
  });

  it('upload without bound fileId fails attachment-missing', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }] }] }],
      { reportId: 'r-upload' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/attachment-missing/);
  });

  it('extract action stores element value into vars for later fill', async () => {
    // Must clear history: this case reads the fill step's locator from mock.results[1]; leftover calls from earlier cases would shift the index
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [
        { order: 1, compiled: [{ kind: 'extract', locator: [{ strategy: 'css', value: '#no' }], varName: 'orderNo' }] },
        { order: 2, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{orderNo}}' }] },
      ],
      { reportId: 'r-extract' },
    );
    expect(results.every((r) => r.status === 'passed')).toBe(true);
    const loc = locatorFor('#f');
    expect(loc.pressSequentially).toHaveBeenCalledWith('input-val', expect.anything());
  });

  it('unresolved {{var}} fails the step with missing var name', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{nope}}' }] }],
      { reportId: 'r-var' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/nope/);
  });

  it('assertJson deep-compares parsed element text', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'assertJson', locator: [{ strategy: 'css', value: 'pre' }], equals: { code: 0 } }] }],
      { reportId: 'r-json' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('applies delayMs via page.waitForTimeout before dispatch', async () => {
    mocked.__page.waitForTimeout.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, delayMs: 300, compiled: [{ kind: 'navigate', url: 'https://example.com' }] }],
      { reportId: 'r-delay' },
    );
    expect(mocked.__page.waitForTimeout).toHaveBeenCalledWith(300);
  });

  it('waitFor 空定位 = 固定时长等待（睡 timeoutMs，不探测元素）', async () => {
    mocked.__page.waitForTimeout.mockClear();
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000053',
      [{ order: 1, compiled: [{ kind: 'waitFor', locator: [], timeoutMs: 1200 }] }],
      { reportId: 'r-fixed-wait' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(mocked.__page.waitForTimeout).toHaveBeenCalledWith(1200);
    // an empty wait resolves no locator
    expect(mocked.__locator).not.toHaveBeenCalled();

    // default timeoutMs -> 5000
    await executeCaseReal(
      '00000000-0000-0000-0000-000000054',
      [{ order: 1, compiled: [{ kind: 'waitFor', locator: [] }] }],
      { reportId: 'r-fixed-wait-default' },
    );
    expect(mocked.__page.waitForTimeout).toHaveBeenCalledWith(5000);
  });

  it('waits for networkidle before capturing step screenshot', async () => {
    const waitForLoadState = (mocked.__page as unknown as { waitForLoadState: ReturnType<typeof vi.fn> }).waitForLoadState;
    waitForLoadState.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000001',
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://example.com' }] }],
      { reportId: 'r-settle' },
    );
    expect(waitForLoadState).toHaveBeenCalledWith('networkidle', expect.objectContaining({ timeout: 2000 }));
  });

  it('switchTab action uses tabMap to switch the page context', async () => {
    const bringToFront = vi.fn().mockResolvedValue(undefined);
    (mocked.__page as unknown as { bringToFront: ReturnType<typeof vi.fn> }).bringToFront = bringToFront;
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000010',
      [{ order: 1, compiled: [{ kind: 'switchTab', tabRef: 'session-x|tab#1' }] }],
      { reportId: 'r-switch', tabMap: new Map([['session-x|tab#1', mocked.__page]]) },
    );
    expect(bringToFront).toHaveBeenCalled();
    expect(results[0]!.status).toBe('passed');
  });

  it('steps after switchTab operate on the switched page', async () => {
    const otherPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      locator: vi.fn().mockReturnValue({
        click: vi.fn().mockResolvedValue(undefined),
        first: vi.fn().mockReturnThis(),
      }),
      screenshot: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      bringToFront: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page & { locator: ReturnType<typeof vi.fn> };
    const firstPage = mocked.__page;
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000016',
      [
        { order: 1, compiled: [{ kind: 'switchTab', tabRef: 'session-x|tab#1' }] },
        { order: 2, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#after-switch' }] }] },
      ],
      { reportId: 'r-switch-follow', tabMap: new Map([['session-x|tab#1', otherPage]]) },
    );
    expect(results.map((r) => r.status)).toEqual(['passed', 'passed']);
    expect(otherPage.locator).toHaveBeenCalledWith('#after-switch');
    expect((firstPage.locator as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith('#after-switch');
  });

  it('switchTab without matching tabMap entry fails with tab-missing', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000011',
      [{ order: 1, compiled: [{ kind: 'switchTab', tabRef: 'session-x|tab#9' }] }],
      { reportId: 'r-miss', tabMap: new Map() },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/tab-missing/);
  });

  it('init goto is skipped when step 0 is a navigate with the same url', async () => {
    mocked.__page.goto.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000050',
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://init.example.com' }] }],
      { reportId: 'r-dedupe' },
      'https://init.example.com',
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('passed');
    // the init goto is skipped (initLanded=false -> preflight doesn't jump navigation); preflight's catch-up goto + the step's own navigate
    expect(mocked.__page.goto).toHaveBeenCalledTimes(2);
    expect(mocked.__page.goto).toHaveBeenCalledWith('https://init.example.com', expect.anything());
  });

  it('init goto fires when step 0 is a navigate with a different url', async () => {
    mocked.__page.goto.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000051',
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://other.example.com' }] }],
      { reportId: 'r-dedupe-2' },
      'https://init.example.com',
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('passed');
    // init landed (mock url follows goto) -> preflight skips the second goto; only init + step navigate remain
    expect(mocked.__page.goto).toHaveBeenCalledTimes(2);
  });

  it('init goto fires when steps[0] is not a navigate', async () => {
    mocked.__page.goto.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000052',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#x' }] }] }],
      { reportId: 'r-init-only' },
      'https://init.example.com',
    );
    expect(results).toHaveLength(1);
    // init landed -> preflight skips the second goto (before the prod228 02c812ea fix this was 2 gotos)
    expect(mocked.__page.goto).toHaveBeenCalledTimes(1);
    expect(mocked.__page.goto).toHaveBeenCalledWith('https://init.example.com', expect.anything());
  });

  it('init goto 落地 → initNav(landed:true) 附着进 preflight 报告（证据入库）', async () => {
    mocked.__page.goto.mockClear();
    let captured: PreflightReport | undefined;
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000054',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#x' }] }] }],
      { reportId: 'r-init-nav-hit' },
      'https://init.example.com',
      undefined,
      (r) => { captured = r; },
    );
    expect(captured?.initNav).toEqual({ targetUrl: 'https://init.example.com', landed: true });
  });

  it('init goto 未落地（深链被弹回）→ initNav(landed:false+finalUrl) 附着；不阻断执行', async () => {
    mocked.__page.goto.mockClear();
    // 两次 landed-check 尝试都弹回：noop goto 不更新 mock 的 lastGotoUrl，url() 停留在默认 'https://example.com/path' ≠ 目标
    const noopGoto = () => Promise.resolve(undefined);
    mocked.__page.goto.mockImplementationOnce(noopGoto).mockImplementationOnce(noopGoto);
    let captured: PreflightReport | undefined;
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000053',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#x' }] }] }],
      { reportId: 'r-init-nav-miss' },
      'https://init.example.com/deep',
      undefined,
      (r) => { captured = r; },
    );
    expect(captured?.initNav).toEqual({
      targetUrl: 'https://init.example.com/deep',
      landed: false,
      finalUrl: 'https://example.com/path',
    });
    expect(results[0]!.status).toBe('passed'); // 未落地不阻断——沿用既有语义
  });

  it('upload action calls setInputFiles with stored_path', async () => {
    const setInputFiles = vi.fn().mockResolvedValue(undefined);
    mocked.__locator.mockReturnValueOnce({ setInputFiles } as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000012',
      [{ order: 1, compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: 'fake-id' }] }],
      { reportId: 'r-up', attachmentResolver: async () => ({ storedPath: '/tmp/x.bin', originalName: 'x.bin' }) },
    );
    expect(setInputFiles).toHaveBeenCalledWith('/tmp/x.bin', { timeout: 5000 });
    expect(results[0]!.status).toBe('passed');
  });

  it('upload without resolver or db row fails attachment-missing', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000013',
      [{ order: 1, compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: 'nope' }] }],
      { reportId: 'r-up-miss', attachmentResolver: async () => null },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/attachment-missing/);
  });

  it('sensitive fill resolves plaintext via secretResolver', async () => {
    const pressSequentially = vi.fn().mockResolvedValue(undefined);
    mocked.__locator.mockReturnValueOnce({ fill: vi.fn().mockResolvedValue(undefined), pressSequentially } as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000014',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: 'input[type=password]' }], value: '__sensitive__', sensitive: true }], id: 'step-1' }],
      { reportId: 'r-secret', secretResolver: async (stepId: string) => (stepId === 'step-1' ? 'hunter2' : null) },
    );
    expect(pressSequentially).toHaveBeenCalledWith('hunter2', expect.anything());
    expect(results[0]!.status).toBe('passed');
  });

  it('fill on a blur-clearing widget: pre-blur read confirms typing, refocus+retype preserves the value', async () => {
    const typed = '中文关键字';
    const pressSequentially = vi.fn().mockResolvedValue(undefined);
    const focus = vi.fn().mockResolvedValue(undefined);
    let reads = 0;
    const loc = {
      fill: vi.fn().mockResolvedValue(undefined),
      pressSequentially,
      focus,
      // Pre-blur read returns the typed text; post-blur read returns '' (blur-clearing widget).
      inputValue: vi.fn(async () => (reads++ === 0 ? typed : '')),
      evaluate: vi.fn().mockResolvedValue(false),
      first: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
      waitFor: vi.fn().mockResolvedValue(undefined),
      isVisible: vi.fn().mockResolvedValue(true),
      click: vi.fn().mockResolvedValue(undefined),
    } as never;
    mocked.__locator.mockReturnValueOnce(loc);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000016',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#kw' }], value: typed }] }],
      { reportId: 'r-blur-clear' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(pressSequentially).toHaveBeenCalledTimes(2); // original type + refocus retype
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('sensitive fill without resolver value fails secret-missing', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000015',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: 'input[type=password]' }], value: '__sensitive__', sensitive: true }], id: 'step-2' }],
      { reportId: 'r-secret-miss', secretResolver: async () => null },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/secret-missing/);
  });
});

describe('phase3 — three-tier locator', () => {
  it('tries intent semanticRole before CSS fallback', async () => {
    mocked.__locator.mockClear();
    mocked.__getByText.mockClear();
    await executeCaseReal(
      '00000000-0000-0000-0000-000000000020',
      [
        {
          order: 1,
          compiled: [{
            kind: 'click',
            locator: [{ strategy: 'css', value: '.btn' }],
            intentLocator: { semanticRole: 'loginBtn' },
          }],
        },
      ],
      { reportId: 'r-3loc-1' },
    );
    const firstCall = mocked.__locator.mock.calls[0]?.[0];
    expect(firstCall).toBe('[data-testid="loginBtn"]');
  });

  it('falls back from primary CSS to stable #id when primary throws', async () => {
    mocked.__locator.mockClear();
    // the first locator call throws, simulating the primary CSS not found
    mocked.__locator.mockImplementationOnce(() => ({
      click: vi.fn().mockImplementation(() => Promise.reject(new Error('not found'))),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(0),
    }) as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000021',
      [
        {
          order: 1,
          compiled: [{
            kind: 'click',
            locator: [
              { strategy: 'css', value: '.primary-btn' },
              { strategy: 'css', value: '#submit' },
            ],
          }],
        },
      ],
      { reportId: 'r-3loc-2' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(mocked.__locator.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('phase3 — assertText target×match', () => {
  it('specifiedElement + equals (default)', async () => {
    mocked.__locator.mockClear();
    const fillMock = (mocked.__locator as unknown as { mockImplementationOnce: (fn: () => unknown) => unknown }).mockImplementationOnce(() => ({
      innerText: vi.fn().mockResolvedValue('ok'),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(1),
    } as never));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000022',
      [
        {
          order: 1,
          compiled: [{
            kind: 'assertText',
            locator: [{ strategy: 'css', value: '.msg' }],
            equals: 'ok',
          }],
        },
      ],
      { reportId: 'r-assert-eq' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('page + contains matches body innerText', async () => {
    mocked.__locator.mockClear();
    mocked.__getByText.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000023',
      [
        {
          order: 1,
          compiled: [{
            kind: 'assertText',
            locator: [],
            target: 'page',
            match: 'contains',
            equals: '登录成功',
          }],
        },
      ],
      { reportId: 'r-assert-page' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('url + regex matches location.href', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000024',
      [
        {
          order: 1,
          compiled: [{
            kind: 'assertText',
            locator: [],
            target: 'url',
            match: 'regex',
            equals: '^https://example\\.com/',
          }],
        },
      ],
      { reportId: 'r-assert-url' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('errorMessage target without .ant-message throws', async () => {
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000025',
      [
        {
          order: 1,
          compiled: [{
            kind: 'assertText',
            locator: [],
            target: 'errorMessage',
            match: 'contains',
            equals: '权限不足',
          }],
        },
      ],
      { reportId: 'r-assert-err' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/errorMessage/);
  });
});

describe('phase3 — step-level assertion (test_steps.assertion)', () => {
  it('passes step when assertion matches body innerText (canonical shape)', async () => {
    // The mock's page.evaluate returns '登录成功', so the body contains assertion should pass.
    mocked.__locator.mockClear();
    // Pin every evaluate in this test block to the expected value with mockImplementation;
    // otherwise the mockClear/mockResolvedValueOnce combination lets leftover state from earlier tests interfere.
    mocked.__page.evaluate.mockReset();
    mocked.__page.evaluate.mockImplementation(() => Promise.resolve('登录成功'));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000030',
      [
        {
          order: 1,
          compiled: [{ kind: 'navigate', url: 'https://example.com' }],
          assertion: {
            kind: 'assertText',
            locator: [],
            target: 'page',
            match: 'contains',
            equals: '登录成功',
          },
        },
      ],
      { reportId: 'r-step-assert-pass' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('element-level assertion runs and leaves no skipped-assertion warning', async () => {
    // Element-level assertions (specifiedElement + non-empty locator) genuinely participate in per-step judgment -> no skipped-assertion warning (P1-3 control group).
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000034',
      [
        {
          order: 1,
          compiled: [{ kind: 'navigate', url: 'https://example.com' }],
          assertion: {
            kind: 'assertText',
            locator: [{ strategy: 'css', value: '#status' }],
            target: 'specifiedElement',
            match: 'contains',
            equals: 'code',
          },
        },
      ],
      { reportId: 'r-step-assert-element' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.warning).toBeUndefined();
  });

  it('skips whole-page fuzzy text assertion (Track 1: expectedOutcome + vision is the final judgement)', async () => {
    // target:'page' + locator:[] + match:'contains' is the descriptive-phrase assertion shape AI writes
    // ("登录表单正常展示" and the like); cdp.ts:normalizeStepAssertion actively filters it so replay no longer
    // falsely fails when page innerText doesn't match. Case-level expectedOutcome + vision is the final judgment.
    mocked.__locator.mockClear();
    mocked.__page.evaluate.mockReset();
    mocked.__page.evaluate.mockImplementation(() => Promise.resolve('不匹配的页面'));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000031',
      [
        {
          order: 1,
          compiled: [{ kind: 'navigate', url: 'https://example.com' }],
          assertion: {
            kind: 'assertText',
            locator: [],
            target: 'page',
            match: 'contains',
            equals: '登录成功',
          },
        },
      ],
      { reportId: 'r-step-assert-fail' },
    );
    expect(results[0]!.status).toBe('passed');
    // Skipped assertions leave an explicit trail (P1-3): the report/warning shows "this step never asserted" instead of staying silent.
    expect(String(results[0]!.warning)).toContain('步骤级断言未执行');
  });

  it('legacy assertion shape {kind,text} is normalised to canonical and runs', async () => {
    // Legacy {kind:'assertText', text:'...'} left by the old AI save path; runs fine even without going through save.
    mocked.__locator.mockClear();
    mocked.__page.evaluate.mockReset();
    mocked.__page.evaluate.mockImplementation(() => Promise.resolve('页面标题显示为"元素管理 - 低代码测试平台"'));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000032',
      [
        {
          order: 1,
          compiled: [{ kind: 'navigate', url: 'https://example.com' }],
          assertion: { kind: 'assertText', text: '页面标题显示为"元素管理 - 低代码测试平台"' },
        },
      ],
      { reportId: 'r-step-assert-legacy' },
    );
    expect(results[0]!.status).toBe('passed');
  });

  it('action failure short-circuits before assertion runs', async () => {
    // When the action fails (navigate rejects) -> straight failed; the assertion can't "rescue" it into a pass.
    mocked.__page.evaluate.mockReset();
    mocked.__page.goto.mockImplementationOnce(() => Promise.reject(new Error('net down')));
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000033',
      [
        {
          order: 1,
          compiled: [{ kind: 'navigate', url: 'https://example.com' }],
          assertion: {
            kind: 'assertText',
            locator: [],
            target: 'page',
            match: 'contains',
            equals: 'anything',
          },
        },
      ],
      { reportId: 'r-step-assert-action-fails' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/net down/);
  });
});

describe('locator probe window — SPA 深链挂载滞后的有界轮询', () => {
  it('count=0 for early rounds then mounted → passes within window', async () => {
    // Replay 8a178d83 root-cause regression: after networkidle the page still wasn't fully mounted and the element appeared ~2s after the probe gave up.
    // First 2 rounds count=0, round 3 turns 1 -> should hit within the polling window instead of failing.
    let calls = 0;
    const late = {
      click: vi.fn().mockResolvedValue(undefined),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockImplementation(async () => (calls++ < 2 ? 0 : 1)),
    };
    mocked.__locator.mockImplementationOnce(() => late as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000040',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#late' }] }] }],
      { reportId: 'r-late-mount' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(late.count).toHaveBeenCalledTimes(3); // first 2 rounds miss, round 3 hits
    expect(late.click).toHaveBeenCalled();
  });

  it('all candidates miss across full window → fails with count=0', async () => {
    const never = {
      click: vi.fn().mockResolvedValue(undefined),
      first: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue(0),
    };
    mocked.__locator.mockImplementationOnce(() => never as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000041',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#gone' }] }] }],
      { reportId: 'r-never-mount' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/count=0/);
    // Bounded polling rather than a single retry: the single candidate is probed through the full 12 rounds of the window
    expect(never.count).toHaveBeenCalledTimes(12);
  });
});

describe('Fix C — visibility-aware probe (tryFirstMatch)', () => {
  it('raw 单匹配不可见 → 窗口内轮询等到可见实例，点击落在可见子集上（克隆/导入导出 签名①自愈）', async () => {
    mocked.__locator.mockClear();
    // prod228 clone-resolution rule step-0 reproduction: the chained selector resolves to a unique match that is invisible
    // (Element-UI fixed columns / template clones); a visible instance only appears after the row re-renders.
    const okClick = vi.fn().mockResolvedValue(undefined);
    let visProbes = 0;
    const visibleLoc = {
      click: okClick,
      count: vi.fn().mockImplementation(async () => (visProbes++ < 2 ? 0 : 1)),
    };
    const raw = {
      click: vi.fn().mockResolvedValue(undefined),
      count: vi.fn().mockResolvedValue(1),
      filter: vi.fn().mockReturnValue(visibleLoc),
    };
    mocked.__locator.mockImplementationOnce(() => raw as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000060',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#clone-icon' }] }] }],
      { reportId: 'r-fixc-late-visible' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(raw.click).not.toHaveBeenCalled(); // never click raw (it may hit an invisible copy)
    expect(raw.filter).toHaveBeenCalledWith({ visible: true });
    expect(okClick).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });

  it('全窗口无可见实例 → 失败并报 none visible，不点击不可见元素（签名①不可自愈时诚实失败）', async () => {
    mocked.__locator.mockClear();
    const raw = {
      click: vi.fn().mockResolvedValue(undefined),
      count: vi.fn().mockResolvedValue(1),
      filter: vi.fn().mockReturnValue({ count: vi.fn().mockResolvedValue(0) }),
    };
    mocked.__locator.mockImplementationOnce(() => raw as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000061',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#gone-hidden' }] }] }],
      { reportId: 'r-fixc-never-visible' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/none visible/);
    expect(raw.click).not.toHaveBeenCalled();
  });

  it('候选1 仅解析到不可见实例 → 落到候选2 的可见实例（导入导出 checkbox 形态）', async () => {
    mocked.__locator.mockClear();
    const badClick = vi.fn().mockResolvedValue(undefined);
    const okClick = vi.fn().mockResolvedValue(undefined);
    const cand1 = {
      click: badClick,
      count: vi.fn().mockResolvedValue(1),
      filter: vi.fn().mockReturnValue({ count: vi.fn().mockResolvedValue(0) }),
    };
    const cand2Visible = { click: okClick, count: vi.fn().mockResolvedValue(1) };
    const cand2 = {
      count: vi.fn().mockResolvedValue(1),
      filter: vi.fn().mockReturnValue(cand2Visible),
    };
    mocked.__locator.mockImplementationOnce(() => cand1 as never);
    mocked.__locator.mockImplementationOnce(() => cand2 as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000062',
      [{
        order: 1,
        compiled: [{
          kind: 'click',
          locator: [
            { strategy: 'css', value: '#a' },
            { strategy: 'css', value: '#b' },
          ],
        }],
      }],
      { reportId: 'r-fixc-candidate-fallthrough' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(badClick).not.toHaveBeenCalled();
    expect(okClick).toHaveBeenCalled();
  });

  it('raw 与可见子集同时命中 → 点击派发到可见子集而非 raw（查看/编辑 签名② force 空转）', async () => {
    mocked.__locator.mockClear();
    // View/Edit reproduction: raw resolves and the force click "passes", but it lands on an invisible copy with no real effect.
    // After Fix C the visible subset is returned, so actions naturally land on real elements.
    const rawClick = vi.fn().mockResolvedValue(undefined);
    const okClick = vi.fn().mockResolvedValue(undefined);
    const visibleLoc = { click: okClick, count: vi.fn().mockResolvedValue(1) };
    const raw = { click: rawClick, count: vi.fn().mockResolvedValue(1), filter: vi.fn().mockReturnValue(visibleLoc) };
    mocked.__locator.mockImplementationOnce(() => raw as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000063',
      [{ order: 1, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#view-icon' }] }] }],
      { reportId: 'r-fixc-visible-subset' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(okClick).toHaveBeenCalled();
    expect(rawClick).not.toHaveBeenCalled();
  });
});

describe('候选唯一性优先 (ambiguity)', () => {
  it('多匹配的 text 候选降为兜底，后续唯一候选命中（text "0" vs 记录的结构链）', async () => {
    // prod228 report 85b0af8d: the 大屏 metric "0" was recorded as [text "0", css ".report-incident-box > ... > .val"].
    // getByText matches by substring, so text "0" resolved to every number on the dashboard and the click landed on an
    // arbitrary metric (the drill-down tab never opened). A multi-match candidate must no longer win over a unique one.
    mocked.__getByText.mockClear();
    mocked.__locator.mockClear();
    const textClick = vi.fn().mockResolvedValue(undefined);
    const textLoc = { click: textClick, count: vi.fn().mockResolvedValue(5), filter: vi.fn().mockReturnThis() };
    const cssClick = vi.fn().mockResolvedValue(undefined);
    const cssLoc = { click: cssClick, count: vi.fn().mockResolvedValue(1), filter: vi.fn().mockReturnThis() };
    mocked.__getByText.mockImplementationOnce(() => textLoc as never);
    mocked.__locator.mockImplementationOnce(() => cssLoc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000064',
      [{
        order: 1,
        compiled: [{
          kind: 'click',
          locator: [
            { strategy: 'text', value: '0' },
            { strategy: 'css', value: '.report-incident-box > div:nth-of-type(1) > .val' },
          ],
        }],
      }],
      { reportId: 'r-ambiguity-unique-wins' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(cssClick).toHaveBeenCalled();
    expect(textClick).not.toHaveBeenCalled();
    expect(results[0]!.hitLocator).toEqual({ kind: 'css', value: '.report-incident-box > div:nth-of-type(1) > .val' });
  });

  it('全部候选都多匹配 → 仍取最早的可见命中（保持历史行为）', async () => {
    mocked.__getByText.mockClear();
    mocked.__locator.mockClear();
    const textClick = vi.fn().mockResolvedValue(undefined);
    const textLoc = { click: textClick, count: vi.fn().mockResolvedValue(5), filter: vi.fn().mockReturnThis() };
    const cssClick = vi.fn().mockResolvedValue(undefined);
    const cssLoc = { click: cssClick, count: vi.fn().mockResolvedValue(3), filter: vi.fn().mockReturnThis() };
    mocked.__getByText.mockImplementationOnce(() => textLoc as never);
    mocked.__locator.mockImplementationOnce(() => cssLoc as never);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000065',
      [{
        order: 1,
        compiled: [{
          kind: 'click',
          locator: [
            { strategy: 'text', value: 'Login' },
            { strategy: 'css', value: '.login-btn' },
          ],
        }],
      }],
      { reportId: 'r-ambiguity-all-multi' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(textClick).toHaveBeenCalled();
    expect(cssClick).not.toHaveBeenCalled();
    expect(results[0]!.hitLocator).toEqual({ kind: 'text', value: 'Login' });
  });
});

describe('phase3 — composite value at execute', () => {
  it('composite fill uses materialized fragment value', async () => {
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000026',
      [
        {
          order: 1,
          compiled: [{
            kind: 'fill',
            locator: [{ strategy: 'css', value: '#name' }],
            value: {
              mode: 'composite',
              fragments: [
                { mode: 'fixed', value: 'CS' },
                { mode: 'randomNumber', length: 3 },
              ],
            },
          }],
        },
      ],
      { reportId: 'r-composite' },
    );
    expect(results[0]!.status).toBe('passed');
    // Find this composite's last pressSequentially call (fill() now only clears; typing goes through pressSequentially)
    const fillCalls = (mocked.__locator.mock.results[mocked.__locator.mock.results.length - 1]!.value as { pressSequentially: ReturnType<typeof vi.fn> }).pressSequentially.mock.calls;
    const lastFillArg = fillCalls[fillCalls.length - 1]?.[0];
    expect(lastFillArg).toMatch(/^CS\d{3}$/);
  });
});
describe('机械 fill 的环境凭据占位符（compiled 不再需要明文密码）', () => {
  // New EnvCtx shape: credentials are looked up per named web service (resolveLogin); the old flat login field is no longer the resolution source.
  const loginEnv = {
    envId: 'e-1',
    envName: '默认环境',
    baseUrl: null,
    webServices: [{ name: 'frontend', label: '默认', origin: 'http://env.example', isDefault: true }],
    logins: new Map([['frontend', { user: 'admin', password: 'S3cret!', loginUrl: null }]]),
    resolveLogin: (ref?: string | null) =>
      (ref ? loginEnv.logins.get(ref) : loginEnv.logins.get('frontend')) ?? null,
    hasCredentials: (ref: string) => loginEnv.logins.has(ref),
    close: async () => undefined,
  };

  /** The most recent locator mock's pressSequentially argument (the type-after-fill path). */
  function lastTypedValue(): unknown {
    const loc = mocked.__locator.mock.results[mocked.__locator.mock.results.length - 1]!.value as {
      pressSequentially: ReturnType<typeof vi.fn>;
    };
    const calls = loc.pressSequentially.mock.calls;
    return calls[calls.length - 1]?.[0];
  }

  beforeEach(() => { mocked.__locator.mockClear(); });

  it('__ITEST_USERNAME__ → 环境 login.user（不把字面量敲进表单）', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000030',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#u' }], value: '__ITEST_USERNAME__' }] }],
      { reportId: 'r-ph-user', envCtx: loginEnv as never },
    );
    expect(results[0]!.status).toBe('passed');
    expect(lastTypedValue()).toBe('admin');
  });

  it('__ITEST_PASSWORD__ → 环境 login.password（2026-10-13 prod228 回归）', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000031',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#p' }], value: '__ITEST_PASSWORD__' }] }],
      { reportId: 'r-ph-pass', envCtx: loginEnv as never },
    );
    expect(results[0]!.status).toBe('passed');
    expect(lastTypedValue()).toBe('S3cret!');
  });

  it('环境未配 login → EnvMissing 失败，绝不静默填字面量', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000032',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#p' }], value: '__ITEST_PASSWORD__' }] }],
      { reportId: 'r-ph-none' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/env-missing/);
  });

  it('__ITEST_STEP_SECRET__ 在机械路径无密文可解 → SecretMissing 失败', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000033',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#s' }], value: '__ITEST_STEP_SECRET__' }] }],
      { reportId: 'r-ph-secret', envCtx: loginEnv as never },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/secret-missing/);
  });

  it('非占位符值不受影响（普通 fill 照常）', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000034',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#n' }], value: 'alice' }] }],
      { reportId: 'r-ph-plain', envCtx: loginEnv as never },
    );
    expect(results[0]!.status).toBe('passed');
    expect(lastTypedValue()).toBe('alice');
  });

  it('__ITEST_PASSWORD__ 嵌在 {{变量}} 里：先物化再替换占位符', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000035',
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#p' }], value: '{{pw}}' }] }],
      { reportId: 'r-ph-var', envCtx: loginEnv as never, initialVars: { pw: '__ITEST_PASSWORD__' } },
    );
    expect(results[0]!.status).toBe('passed');
    expect(lastTypedValue()).toBe('S3cret!');
  });
});

// ===== T6: runCase relative-url integration (testcontainers + real DB; the browser still goes through the playwright mock above) =====
// runCase -> WebEngine -> executeCaseReal: driven by the same mock chromium, asserting the goto target + the WebServiceMissing failure report.
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

describe('runCase — 相对 url 与环境 web 服务', () => {
  let pool: Pool;
  let projectId: string;
  let groupId: string;

  const insertEnv = async (name: string, webObjs: Array<{ label: string; payload: object; isDefault: boolean }>): Promise<string> => {
    const e = await pool.query(`INSERT INTO test_environments(project_id, name) VALUES ($1, $2) RETURNING id`, [projectId, name]);
    const envId = e.rows[0]!.id as string;
    for (const o of webObjs) {
      await pool.query(
        `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1, 'web', $2, $3::jsonb, $4)`,
        [envId, o.label, JSON.stringify(o.payload), o.isDefault],
      );
    }
    return envId;
  };

  const insertCase = async (url: string, defaultEnvId: string): Promise<string> => {
    const r = await pool.query(
      `INSERT INTO test_cases(group_id, title, url, default_env_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [groupId, `T6-${url}`, url, defaultEnvId],
    );
    return r.rows[0]!.id as string;
  };

  const latestReport = async (caseId: string): Promise<{ status: string; healed: boolean; degraded: boolean; step_results: Array<{ failureReason?: string }> } | undefined> => {
    const r = await pool.query(`SELECT status, healed, degraded, step_results FROM reports WHERE case_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, [caseId]);
    return r.rows[0] as { status: string; healed: boolean; degraded: boolean; step_results: Array<{ failureReason?: string }> } | undefined;
  };

  const waitReportDone = async (caseId: string, timeoutMs = 10000): Promise<{ status: string; healed: boolean; degraded: boolean; step_results: Array<{ status?: string; failureReason?: string; error?: string }> }> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = await latestReport(caseId);
      if (row && row.status !== 'running') return row;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`report for case ${caseId} still running`);
  };

  beforeAll(async () => {
    const pgDb = await createTestDatabase();
    process.env.DATABASE_URL = pgDb.uri;
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
    pool = new Pool({ connectionString: pgDb.uri });
    await pool.query(SCHEMA_SQL);
    const seed = await seedOrg(pool);
    const s = await seedProject(pool);
    projectId = s.projectId;
    groupId = s.groupId;
    // The static import of cdp.js -> db/client.js at the top of this file built the pool with the fallback localhost (the unit tests
    // above never issued a real connection). Point the shared pool's connectionString at the test DB -- runCase uses the same pool, so new connections land there.
    const { pool: sharedPool } = await import('../src/db/client.js');
    (sharedPool as unknown as { options: { connectionString: string } }).options.connectionString = pgDb.uri;
  }, 60000);

  afterAll(async () => {
    const { pool: sharedPool } = await import('../src/db/client.js');
    await sharedPool.end().catch(() => undefined);
    await pool.end();
  });

  it('相对 url + 环境 web 对象 → goto 拼接地址，报告 passed', async () => {
    const envId = await insertEnv('web-env', [
      { label: '前端', payload: { name: 'frontend', scheme: 'http', host: '10.0.0.1', port: 8080 }, isDefault: true },
    ]);
    const caseId = await insertCase('/login', envId);

    mocked.__page.goto.mockClear();
    const { runCase } = await import('../src/execute/runCase.js');
    const res = await runCase(caseId);
    const done = await waitReportDone(caseId);

    expect(res.status).toBe('passed');
    expect(mocked.__page.goto.mock.calls.some((c) => c[0] === 'http://10.0.0.1:8080/login')).toBe(true);
    // Final-state write carries the dual markers: a clean pass has both healed/degraded false
    expect(done.healed).toBe(false);
    expect(done.degraded).toBe(false);
  });

  it('web_<name> 系统变量注入 → navigate 步骤 {{web_frontend}} 替换为服务 origin,报告 passed', async () => {
    const envId = await insertEnv('web-env-inject', [
      { label: '前端', payload: { name: 'frontend', scheme: 'http', host: '10.0.0.1', port: 8080 }, isDefault: true },
    ]);
    // An absolute case.url goes straight through (no initial-navigation origin splicing); the navigate step's {{web_frontend}} relies on the
    // web_<name> system variable injected by T6 being replaced with the origin (=10.0.0.1:8080), not hardcoded.
    const caseId = await insertCase('http://init.example.com', envId);
    await pool.query(
      `INSERT INTO test_steps(case_id, "order", source, compiled) VALUES ($1, 1, 'manual', $2::jsonb)`,
      [caseId, JSON.stringify([{ kind: 'navigate', url: '{{web_frontend}}/login' }])],
    );

    mocked.__page.goto.mockClear();
    const { runCase } = await import('../src/execute/runCase.js');
    const res = await runCase(caseId);
    await waitReportDone(caseId);

    expect(res.status).toBe('passed');
    // substituteVars turns {{web_frontend}} into http://10.0.0.1:8080, then splices /login into the full navigation address.
    expect(mocked.__page.goto.mock.calls.some((c) => c[0] === 'http://10.0.0.1:8080/login')).toBe(true);
  });

  it('navigate 步骤相对 url → 拼用例绑定 web 服务 origin,报告 passed', async () => {
    const envId = await insertEnv('web-env-nav-rel', [
      { label: '前端', payload: { name: 'frontend', scheme: 'http', host: '10.0.0.1', port: 8080 }, isDefault: true },
    ]);
    const caseId = await insertCase('http://init.example.com', envId);
    await pool.query(
      `INSERT INTO test_steps(case_id, "order", source, compiled) VALUES ($1, 1, 'manual', $2::jsonb)`,
      [caseId, JSON.stringify([{ kind: 'navigate', url: '/second/page' }])],
    );

    mocked.__page.goto.mockClear();
    const { runCase } = await import('../src/execute/runCase.js');
    const res = await runCase(caseId);
    await waitReportDone(caseId);

    expect(res.status).toBe('passed');
    // T7: a navigate step's relative url (leading /) is spliced onto the case-bound web service origin, not the init page's origin.
    expect(mocked.__page.goto.mock.calls.some((c) => c[0] === 'http://10.0.0.1:8080/second/page')).toBe(true);
  });

  it('navigate 相对 url 但环境无 web 服务 → invalid-navigate-url 步骤失败', async () => {
    const envId = await insertEnv('no-web-nav-rel', []);
    const caseId = await insertCase('https://init.example.com', envId);
    await pool.query(
      `INSERT INTO test_steps(case_id, "order", source, compiled) VALUES ($1, 1, 'manual', $2::jsonb)`,
      [caseId, JSON.stringify([{ kind: 'navigate', url: '/x' }])],
    );

    mocked.__page.goto.mockClear();
    const { runCase } = await import('../src/execute/runCase.js');
    const res = await runCase(caseId);
    const row = await waitReportDone(caseId);

    expect(res.status).toBe('failed');
    expect(row.step_results[0]!.error).toMatch(/invalid-navigate-url/);
    expect(mocked.__page.goto.mock.calls.some((c) => c[0] === '/x')).toBe(false);
  });

  it('环境无 web 对象 + 相对 url → WebServiceMissing 失败报告', async () => {
    const envId = await insertEnv('no-web-env', []);
    const caseId = await insertCase('/login', envId);

    const { runCase } = await import('../src/execute/runCase.js');
    const res = await runCase(caseId);
    const row = await waitReportDone(caseId);

    expect(res.status).toBe('failed');
    expect(row.status).toBe('failed');
    expect(row.step_results[0]!.failureReason).toBe('WebServiceMissing');
  });

  it('黄金路径:同用例换环境(计划级 envOverride)执行 → 初始导航 origin 随环境 web 服务切换', async () => {
    // Acceptance point: the same relative url + frontend binding, executed via the plan environment's envOverride (the same wiring runPlan uses),
    // should resolve the goto target to a different origin per environment -- rather than being frozen onto the case.
    const envA = await insertEnv('golden-env-a', [
      { label: '前端', payload: { name: 'frontend', scheme: 'http', host: '10.0.0.1', port: 8080 }, isDefault: true },
    ]);
    const envB = await insertEnv('golden-env-b', [
      { label: '前端', payload: { name: 'frontend', scheme: 'http', host: '192.168.1.10', port: 8080 }, isDefault: true },
    ]);
    // The case sets no default_env_id: proving the origin is decided entirely by the plan environment (envOverride).
    const c = await pool.query(
      `INSERT INTO test_cases(group_id, title, url, web_service_ref) VALUES ($1, 'golden', '/login', 'frontend') RETURNING id`,
      [groupId],
    );
    const caseId = c.rows[0]!.id as string;

    const { runCase } = await import('../src/execute/runCase.js');
    mocked.__page.goto.mockClear();
    const resA = await runCase(caseId, { envOverride: { envId: envA } });
    await waitReportDone(caseId);
    expect(resA.status).toBe('passed');
    expect(mocked.__page.goto.mock.calls.some((x) => x[0] === 'http://10.0.0.1:8080/login')).toBe(true);

    mocked.__page.goto.mockClear();
    const resB = await runCase(caseId, { envOverride: { envId: envB } });
    await waitReportDone(caseId);
    expect(resB.status).toBe('passed');
    expect(mocked.__page.goto.mock.calls.some((x) => x[0] === 'http://192.168.1.10:8080/login')).toBe(true);
  });
});

describe('sql 步骤分支（查被测系统自己的库）', () => {
  /** Fake EnvCtx: one db object named olap; the pool records calls. */
  function makeSqlEnv(rows: Record<string, unknown>[]) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      dialect: 'postgres' as const,
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows };
      },
      async end() {},
    };
    const env = {
      envId: 'e-sql',
      envName: '默认环境',
      baseUrl: null,
      webServices: [],
      dbs: [{ label: 'olap', isDefault: true }],
      resolveDb: (ref?: string | null) =>
        (ref ? env.dbs.find((d) => d.label === ref) ?? null : env.dbs[0] ?? null),
      resolveDbPool: async (ref?: string | null) => {
        if (!env.resolveDb(ref)) {
          const e = new Error('env-db-missing');
          e.name = 'EnvDbMissing';
          throw e;
        }
        return pool;
      },
      close: async () => undefined,
    };
    return { env, calls };
  }

  it('按 dbRef 取池执行，结果落 step.sql', async () => {
    const { env, calls } = makeSqlEnv([{ id: 1, status: 'ok' }]);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000040',
      [{ order: 1, compiled: [{ kind: 'sql', dbRef: 'olap', sql: 'SELECT * FROM t' }] }],
      { reportId: 'r-sql-1', envCtx: env as never },
    );
    expect(results[0]!.status).toBe('passed');
    expect(calls[0]!.sql).toBe('SELECT * FROM t');
    expect(results[0]!.sql?.dbRef).toBe('olap');
    expect(results[0]!.sql?.rows).toEqual([{ id: 1, status: 'ok' }]);
  });

  it('结果带上实际执行的 SQL 与绑定参数', async () => {
    const { env } = makeSqlEnv([{ id: 1 }]);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000043',
      [{ order: 1, compiled: [{ kind: 'sql', dbRef: 'olap', sql: 'SELECT * FROM t WHERE u = {{who}}' }] }],
      { reportId: 'r-sql-4', envCtx: env as never, initialVars: { who: 'alice' } },
    );
    expect(results[0]!.sql?.sql).toBe('SELECT * FROM t WHERE u = $1');
    expect(results[0]!.sql?.params).toEqual(['alice']);
  });

  it('绑定参数含数据集敏感列值 → 落报告前打码', async () => {
    const { env } = makeSqlEnv([{ id: 1 }]);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000044',
      [{ order: 1, compiled: [{ kind: 'sql', dbRef: 'olap', sql: 'SELECT * FROM t WHERE p = {{pwd}}' }] }],
      {
        reportId: 'r-sql-5',
        envCtx: env as never,
        initialVars: { pwd: 'sup3rs3cret' },
        sensitiveVarKeys: ['pwd'],
      },
    );
    expect(results[0]!.sql?.params).toEqual(['******']);
    expect(JSON.stringify(results[0]!.sql)).not.toContain('sup3rs3cret');
  });

  it('断言不命中 → SqlAssertionFailed，rows 仍留在结果里', async () => {
    const { env } = makeSqlEnv([{ status: 'fail' }]);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000041',
      [{
        order: 1,
        compiled: [{
          kind: 'sql', dbRef: 'olap', sql: 'SELECT * FROM t',
          assertion: { match: 'contains', expected: 'ok' },
        }],
      }],
      { reportId: 'r-sql-2', envCtx: env as never },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('SqlAssertionFailed');
    expect(results[0]!.sql?.rows).toEqual([{ status: 'fail' }]);
  });

  it('dbRef 不存在 → EnvDbMissing', async () => {
    const { env } = makeSqlEnv([]);
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000042',
      [{ order: 1, compiled: [{ kind: 'sql', dbRef: 'nope', sql: 'SELECT 1' }] }],
      { reportId: 'r-sql-3', envCtx: env as never },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.failureReason).toBe('EnvDbMissing');
  });
});

describe('locator 变量替换 — waitFor/assert* 的定位值带数据集变量', () => {
  it('waitFor text={{expectedError}} 替换成实际文案后再找（prod228 假通过根因）', async () => {
    mocked.__getByText.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000050',
      [{
        order: 1,
        compiled: [{
          kind: 'waitFor',
          locator: [{ strategy: 'text', value: '{{expectedError}}' }],
          timeoutMs: 1000,
        }],
      }],
      { reportId: 'r-waitfor-var', initialVars: { expectedError: '验证码不正确' } },
    );
    expect(results[0]!.status).toBe('passed');
    // Key point: not the literal template string {{expectedError}}, but the replaced actual text
    expect(mocked.__getByText).toHaveBeenCalledWith('验证码不正确');
    expect(mocked.__getByText).not.toHaveBeenCalledWith('{{expectedError}}');
  });

  it('assertVisible 的定位值同样被替换', async () => {
    mocked.__locator.mockClear();
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000051',
      [{
        order: 1,
        compiled: [{
          kind: 'assertVisible',
          locator: [{ strategy: 'css', value: '{{errorSelector}}' }],
        }],
      }],
      { reportId: 'r-assertvar-var', initialVars: { errorSelector: '.error-msg' } },
    );
    expect(results[0]!.status).toBe('passed');
    expect(mocked.__locator).toHaveBeenCalledWith('.error-msg');
  });

  it('变量缺失 → var-missing（不再拿字面模板串去等，必然超时的静默失效）', async () => {
    const results = await executeCaseReal(
      '00000000-0000-0000-0000-000000000052',
      [{
        order: 1,
        compiled: [{
          kind: 'waitFor',
          locator: [{ strategy: 'text', value: '{{expectedError}}' }],
          timeoutMs: 1000,
        }],
      }],
      { reportId: 'r-waitfor-var-missing', initialVars: {} },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toMatch(/var-missing/);
  });
});
