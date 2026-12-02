import { describe, it, expect } from 'vitest';
import { LOCATOR_ACTION_KINDS } from '@itest/shared';
import { migrateAction, sanitizeAssertion } from '../src/lib/step-migration.js';

describe('migrateAction — assertText', () => {
  it('adds target=specifiedElement + match=equals to legacy assertText', () => {
    const legacy = { kind: 'assertText', locator: [{ strategy: 'css', value: '.msg' }], equals: 'ok' };
    const out = migrateAction(legacy);
    expect(out).toEqual({
      kind: 'assertText',
      locator: [{ strategy: 'css', value: '.msg' }],
      intentLocator: undefined,
      target: 'specifiedElement',
      match: 'equals',
      equals: 'ok',
    });
  });

  it('does not overwrite explicit target/match', () => {
    const current = {
      kind: 'assertText',
      locator: [{ strategy: 'css', value: '.msg' }],
      target: 'page',
      match: 'regex',
      equals: '^ok',
    };
    const out = migrateAction(current);
    expect(out.target).toBe('page');
    expect(out.match).toBe('regex');
  });
});

describe('migrateAction — locator-bearing kinds', () => {
  it('adds an own intentLocator key to legacy click', () => {
    const legacy = { kind: 'click', locator: [{ strategy: 'css', value: '#btn' }] };
    const out = migrateAction(legacy) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(out, 'intentLocator')).toBe(true);
    expect(out.intentLocator).toBeUndefined();
  });

  it('covers every kind the shared union carries a locator on (parity with the DSL)', () => {
    // The set is derived from the union itself; a kind gaining a locator now enters this loop without a test edit.
    // These were the five the old hand-maintained list missed.
    for (const k of ['scroll', 'assertVisible', 'upload', 'assertJson', 'tap']) {
      expect(LOCATOR_ACTION_KINDS.has(k)).toBe(true);
    }
    for (const kind of LOCATOR_ACTION_KINDS) {
      const out = migrateAction({ kind, locator: [{ strategy: 'css', value: '#x' }] }) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(out, 'intentLocator'), kind).toBe(true);
    }
  });

  it('leaves kinds without a locator untouched', () => {
    for (const action of [
      { kind: 'navigate', url: 'https://a.com' },
      { kind: 'switchTab', tabRef: 't1' },
      { kind: 'screenshot', name: 's' },
      { kind: 'aiTask', instruction: 'do it' },
      { kind: 'sql', sql: 'select 1' },
    ]) {
      expect(LOCATOR_ACTION_KINDS.has(action.kind)).toBe(false);
      expect(migrateAction({ ...action })).toEqual(action);
      expect(Object.prototype.hasOwnProperty.call(migrateAction({ ...action }), 'intentLocator')).toBe(false);
    }
  });
});

describe('migrateAction — idempotency', () => {
  it('is a no-op on already migrated actions', () => {
    const migrated = {
      kind: 'assertText',
      locator: [{ strategy: 'css', value: '.msg' }],
      intentLocator: { semanticRole: 'msg' },
      target: 'specifiedElement' as const,
      match: 'contains' as const,
      equals: 'ok',
    };
    expect(migrateAction(migrated)).toEqual(migrated);
  });
});

describe('migrateAction — defensive', () => {
  it('returns unknown kinds unchanged', () => {
    const alien = { kind: 'bogus', locator: [{ strategy: 'css', value: '#x' }] };
    expect(migrateAction(alien)).toEqual(alien);
  });
});

describe('migrateAction — extract mode lazy migration', () => {
  it('adds mode=completeValue to legacy extract', () => {
    const legacy = { kind: 'extract', locator: [{ strategy: 'css', value: '#x' }], varName: 'orderNo' };
    const out = migrateAction(legacy) as { mode?: string; intentLocator?: unknown; varName?: string };
    expect(out.mode).toBe('completeValue');
    expect(out.intentLocator).toBeUndefined();
    expect(out.varName).toBe('orderNo');
  });

  it('preserves explicit mode on extract', () => {
    const cur = {
      kind: 'extract',
      locator: [{ strategy: 'css', value: '#x' }],
      varName: 'orderNo',
      mode: 'regex' as const,
      pattern: '\\d+',
    };
    const out = migrateAction(cur) as { mode?: string; pattern?: string };
    expect(out.mode).toBe('regex');
    expect(out.pattern).toBe('\\d+');
  });
});

describe('sanitizeAssertion — 只做形状规范化', () => {
  it('空字符串 → null', () => {
    expect(sanitizeAssertion('')).toBeNull();
  });

  it('非字符串 → null', () => {
    expect(sanitizeAssertion(undefined)).toBeNull();
    expect(sanitizeAssertion(null)).toBeNull();
    expect(sanitizeAssertion(123)).toBeNull();
    expect(sanitizeAssertion({})).toBeNull();
  });

  it('纯空白 → null', () => {
    expect(sanitizeAssertion('   ')).toBeNull();
  });

  it('真实 UI 文案原样保留', () => {
    expect(sanitizeAssertion('登录')).toBe('登录');
    expect(sanitizeAssertion('登录成功')).toBe('登录成功');
    expect(sanitizeAssertion('锁定中,请30秒后再试')).toBe('锁定中,请30秒后再试');
  });

  it('描述性短语不再按词表丢弃 —— 由 LLM 在真实页面上判定', () => {
    // A hardcoded word list can never keep up with new phrasings, and it wrongly killed real copy containing 「提示」/「需」.
    // Here we only guarantee the content enters the DB verbatim; judging is left to assertionJudge.
    expect(sanitizeAssertion('登录表单正常展示')).toBe('登录表单正常展示');
    expect(sanitizeAssertion('账号已触发锁定且未到期')).toBe('账号已触发锁定且未到期');
    expect(sanitizeAssertion('应该显示错误提示')).toBe('应该显示错误提示');
    expect(sanitizeAssertion('填写成功')).toBe('填写成功');
  });

  it('首尾空白被 trim 但保留', () => {
    expect(sanitizeAssertion('  工作台  ')).toBe('工作台');
  });
});
