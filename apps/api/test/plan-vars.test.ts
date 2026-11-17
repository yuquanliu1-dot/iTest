import { describe, it, expect } from 'vitest';
import {
  createPlanVarScope,
  isReservedVarName,
  mergeInitialVars,
  collectProducedVars,
  mergeProducedVars,
  missingVarHint,
} from '../src/execute/planVars.js';

/** Plan-level variable table: one table per plan run; the values captured by earlier cases are read by later cases. */

describe('planVars · initial-variable precedence', () => {
  it('system variables web_* > dataset row columns > plan variables', () => {
    const merged = mergeInitialVars({
      planVars: { orderNo: 'plan', userName: 'plan-user', web_api: 'plan-origin' },
      rowVars: { orderNo: 'row', userName: 'row-user' },
      webVars: { web_api: 'https://api.example.com' },
    });
    expect(merged).toEqual({
      orderNo: 'row',
      userName: 'row-user',
      web_api: 'https://api.example.com',
    });
  });

  it('returns undefined when all three sources are empty (keeps the "no initialVars" shape)', () => {
    expect(mergeInitialVars({})).toBeUndefined();
    expect(mergeInitialVars({ planVars: {}, rowVars: {}, webVars: {} })).toBeUndefined();
  });

  it('plan variables alone are enough to form initial variables', () => {
    expect(mergeInitialVars({ planVars: { orderNo: '8823' } })).toEqual({ orderNo: '8823' });
  });
});

describe('planVars · capture aggregation', () => {
  it('merges the values captured by multiple steps (same name: the later step wins)', () => {
    expect(
      collectProducedVars([
        { capturedVars: { orderNo: '8823' } },
        { capturedVars: { token: 'abc' } },
        { capturedVars: { orderNo: '8824' } },
        {},
      ]),
    ).toEqual({ orderNo: '8824', token: 'abc' });
  });

  it('a step without capturedVars contributes nothing', () => {
    expect(collectProducedVars([{}, {}])).toEqual({});
  });
});

describe('planVars · writing into the table', () => {
  it('writes the captured values into the table and records the source case', () => {
    const scope = createPlanVarScope();
    expect(mergeProducedVars(scope, { orderNo: '8823' }, 'create order')).toEqual(['orderNo']);
    expect(scope.values).toEqual({ orderNo: '8823' });
    expect(scope.sources).toEqual({ orderNo: 'create order' });
  });

  it('the web_ reserved prefix does not enter the table, and a log line is recorded', () => {
    const scope = createPlanVarScope();
    const logs: Array<{ level: string; msg: string }> = [];
    const written = mergeProducedVars(scope, { web_api: 'https://evil.example.com' }, 'bad case', (level, _meta, msg) => {
      logs.push({ level, msg });
    });
    expect(written).toEqual([]);
    expect(scope.values).toEqual({});
    expect(logs[0]!.level).toBe('warn');
    expect(logs[0]!.msg).toContain('web_api');
  });

  it('a same-name overwrite: the later value wins, and the log records both sources', () => {
    const scope = createPlanVarScope();
    const logs: Array<{ level: string; meta: Record<string, unknown> }> = [];
    mergeProducedVars(scope, { orderNo: '8823' }, 'create order');
    mergeProducedVars(scope, { orderNo: '9900' }, 'recreate order', (level, meta) => logs.push({ level, meta }));
    expect(scope.values.orderNo).toBe('9900');
    expect(scope.sources.orderNo).toBe('recreate order');
    expect(logs[0]!.level).toBe('info');
    expect(logs[0]!.meta.from).toBe('create order');
    expect(logs[0]!.meta.to).toBe('recreate order');
  });
});

describe('planVars · missing-variable hint', () => {
  it('appends the "not produced" note plus the list of variables this plan did produce', () => {
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { userName: 'u', token: 't' }, 'login');
    const hinted = missingVarHint(scope, 'var-missing: {{orderNo}} (template="fill 订单号")');
    expect(hinted.startsWith('var-missing: {{orderNo}}')).toBe(true);
    expect(hinted).toContain('计划变量未产出');
    expect(hinted).toContain('userName, token');
    expect(hinted).toContain('{{orderNo}}');
  });

  it('lists at most 10 names; the rest is only a count', () => {
    const scope = createPlanVarScope();
    for (let i = 0; i < 12; i++) mergeProducedVars(scope, { [`v${i}`]: String(i) }, 'producer');
    const hinted = missingVarHint(scope, 'var-missing: {{v99}} (template="x")');
    expect(hinted).toContain('v9');
    expect(hinted).not.toContain('v10');
    expect(hinted).toContain('等 2 个');
  });

  it('messages that are not var-missing are returned unchanged', () => {
    const scope = createPlanVarScope();
    expect(missingVarHint(scope, 'assertText mismatch')).toBe('assertText mismatch');
  });

  it('when nothing was produced yet, the note says (无)', () => {
    const scope = createPlanVarScope();
    const hinted = missingVarHint(scope, 'var-missing: {{orderNo}} (template="x")');
    expect(hinted).toContain('（无）');
  });
});

describe('planVars · reserved prefix', () => {
  it('web_ is the reserved system prefix', () => {
    expect(isReservedVarName('web_api')).toBe(true);
    expect(isReservedVarName('orderNo')).toBe(false);
  });
});
