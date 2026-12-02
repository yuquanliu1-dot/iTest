import { describe, it, expect } from 'vitest';
import { switchAction, kindNeedsLocator } from './switchAction';
import type { StepClip } from '../../stores/stepClipboard';

const clipOf = (action: unknown): StepClip => ({ action, source: 'manual', instruction: 'i', delayMs: 100 });
const loc = [{ strategy: 'role', value: 'button' }];

describe('switchAction', () => {
  it('click → fill 保留 locator/intentLocator/instruction/delayMs，但不伪造填写值', () => {
    const out = switchAction(clipOf({ kind: 'click', locator: loc, intentLocator: { semanticRole: 'button', contextText: '登录' } }), 'fill');
    const a = out.action as Record<string, unknown>;
    expect(a.kind).toBe('fill');
    expect(a.locator).toEqual(loc);
    expect(a.intentLocator).toEqual({ semanticRole: 'button', contextText: '登录' });
    expect(out.instruction).toBe('i');
    expect(out.delayMs).toBe(100);
    // The source click has no value: leave it unset so the save gate asks the user, instead of persisting fill('').
    expect('value' in a).toBe(false);
  });

  it('fill → select 保留字符串值', () => {
    const out = switchAction(clipOf({ kind: 'fill', locator: loc, value: 'SH' }), 'select');
    expect((out.action as Record<string, unknown>).value).toBe('SH');
  });

  it('敏感 fill → select 不外带占位值/敏感标记', () => {
    const out = switchAction(clipOf({ kind: 'fill', locator: loc, value: '__sensitive__', sensitive: true }), 'select');
    const a = out.action as Record<string, unknown>;
    expect('value' in a).toBe(false);
    expect(a.sensitive).toBeUndefined();
  });

  it('navigate → click 补默认 locator 候选', () => {
    const out = switchAction(clipOf({ kind: 'navigate', url: 'https://a.com' }), 'click');
    expect((out.action as Record<string, unknown>).locator).toEqual([{ strategy: 'css', value: '' }]);
  });

  it('click → navigate 丢弃 locator，url 为空串', () => {
    const out = switchAction(clipOf({ kind: 'click', locator: loc }), 'navigate');
    expect(out.action).toEqual({ kind: 'navigate', url: '' });
  });

  it('click → assertText 带默认 target/match，期望值不伪造', () => {
    const out = switchAction(clipOf({ kind: 'click', locator: loc }), 'assertText');
    // No `equals:''`: an empty expected text would be a trivially-true assertion (match=contains) or a guaranteed
    // failure that looks like a real assertion. The save gate refuses the step until the user writes the expectation.
    expect(out.action).toEqual({ kind: 'assertText', locator: loc, target: 'specifiedElement', match: 'equals' });
  });

  it('click → assertJson 不伪造期望 JSON', () => {
    const out = switchAction(clipOf({ kind: 'click', locator: loc }), 'assertJson');
    expect(out.action).toEqual({ kind: 'assertJson', locator: loc });
  });

  it('click → extract 保留 locator', () => {
    const out = switchAction(clipOf({ kind: 'click', locator: loc }), 'extract');
    expect((out.action as Record<string, unknown>).locator).toEqual(loc);
  });

  it('click → aiTask / switchTab / closeTab / screenshot 无 locator', () => {
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'aiTask').action).toEqual({ kind: 'aiTask', instruction: '' });
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'switchTab').action).toEqual({ kind: 'switchTab', tabRef: '' });
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'closeTab').action).toEqual({ kind: 'closeTab', tabRef: '' });
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'screenshot').action).toEqual({ kind: 'screenshot', name: '' });
  });

  it('click → httpRequest 默认 GET + 空 headers', () => {
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'httpRequest').action)
      .toEqual({ kind: 'httpRequest', method: 'GET', url: '', headers: [], timeoutMs: 10000 });
  });

  it('click → runCommand 默认空命令 + 15s 超时，不带 locator', () => {
    expect(switchAction(clipOf({ kind: 'click', locator: loc }), 'runCommand').action)
      .toEqual({ kind: 'runCommand', sshRef: '', command: '', timeoutMs: 15000 });
  });

  it('kindNeedsLocator 覆盖 13 种', () => {
    for (const k of ['click', 'hover', 'fill', 'select', 'check', 'waitFor', 'assertVisible', 'assertText', 'assertJson', 'upload', 'extract']) {
      expect(kindNeedsLocator(k)).toBe(true);
    }
    for (const k of ['navigate', 'switchTab', 'screenshot', 'aiTask']) {
      expect(kindNeedsLocator(k)).toBe(false);
    }
  });
});
