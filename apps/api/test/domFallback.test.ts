import { describe, it, expect, vi, afterEach } from 'vitest';
import { domClick, domFill, domCheck, domSelect } from '../src/execute/domFallback.js';

function pageWith(evalImpl: (fn: (arg: unknown) => unknown, arg?: unknown) => Promise<unknown>) {
  return {
    evaluate: vi.fn().mockImplementation((fn: unknown, arg?: unknown) => evalImpl(fn as never, arg)),
  } as never;
}

/** A select stub that behaves like the real one: assigning a value that isn't among the options is ignored. */
function selectStub(options: string[], current: string) {
  const el = {
    _value: current,
    get value(): string { return this._value; },
    set value(v: string) { if (options.includes(v)) this._value = v; },
    dispatchEvent: vi.fn(),
  };
  vi.stubGlobal('document', { querySelector: () => el });
  return el;
}

describe('domFallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('domClick returns ok when evaluator returns ok=true', async () => {
    const page = pageWith(async () => ({ ok: true }));
    const r = await domClick(page, [{ strategy: 'css', value: '#btn' }]);
    expect(r.ok).toBe(true);
  });

  it('domClick returns error when evaluator returns ok=false', async () => {
    const page = pageWith(async () => ({ ok: false, error: 'not found' }));
    const r = await domClick(page, [{ strategy: 'css', value: '#btn' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not found/);
  });

  it('domFill passes value through', async () => {
    let captured: unknown;
    const page = pageWith(async (_fn, arg) => { captured = arg; return { ok: true }; });
    const r = await domFill(page, [{ strategy: 'css', value: '#x' }], 'hello');
    expect(r.ok).toBe(true);
    expect(captured).toMatchObject({ value: 'hello' });
  });

  it('domCheck toggles checked', async () => {
    let captured: unknown;
    const page = pageWith(async (_fn, arg) => { captured = arg; return { ok: true }; });
    await domCheck(page, [{ strategy: 'css', value: '#cb' }], true);
    expect(captured).toMatchObject({ checked: true });
  });

  it('domSelect passes value', async () => {
    let captured: unknown;
    const page = pageWith(async (_fn, arg) => { captured = arg; return { ok: true }; });
    await domSelect(page, [{ strategy: 'css', value: 'select' }], 'cn');
    expect(captured).toMatchObject({ value: 'cn' });
  });

  it('domSelect reports a failure when the value is not among the options', async () => {
    // The old behavior assigned the value, ignored the fact that the select kept its old value and reported
    // success — a fake pass on a step that selected nothing.
    const el = selectStub(['a', 'b'], 'a');
    const page = pageWith(async (fn, arg) => fn(arg));
    const r = await domSelect(page, [{ strategy: 'css', value: '#s' }], 'zz');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/value-not-applied/);
    // No change event: nothing changed, so the app must not be told otherwise.
    expect(el.dispatchEvent).not.toHaveBeenCalled();
  });

  it('domSelect succeeds when the value is among the options', async () => {
    const el = selectStub(['a', 'b'], 'a');
    const page = pageWith(async (fn, arg) => fn(arg));
    const r = await domSelect(page, [{ strategy: 'css', value: '#s' }], 'b');
    expect(r.ok).toBe(true);
    expect(el.value).toBe('b');
    expect(el.dispatchEvent).toHaveBeenCalled();
  });
});