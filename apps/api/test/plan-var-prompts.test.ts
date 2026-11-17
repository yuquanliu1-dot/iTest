import { describe, it, expect } from 'vitest';
import { STEP_DSL_SPEC } from '../src/agent/prompts/step-dsl-spec.js';
import { STAGE_PROMPT_GUIDELINES } from '../src/pi/space/tools/stage-tools.js';
import { STAGE_CASE_OP_GUIDELINES } from '../src/pi/space/tools/case-ops-tools.js';

/**
 * The authoring AI must know that a variable may also come from an earlier case of the same execution plan —
 * otherwise it never writes {{orderNo}} for a value produced by another case, and never captures such a value.
 */
describe('authoring prompts · the plan-level variable source', () => {
  it('the DSL spec names the plan-level variable source', () => {
    expect(STEP_DSL_SPEC).toContain('同一执行计划');
    expect(STEP_DSL_SPEC).toContain('extract');
  });

  it('the staging guidelines do not require every {{variable}} to match a dataset column', () => {
    const text = STAGE_PROMPT_GUIDELINES.join('\n');
    expect(text).toContain('前序用例');
    expect(text).not.toContain('必须与数据集列名逐字一致');
  });

  it('the case-op guidelines name the plan-level variable source', () => {
    const text = STAGE_CASE_OP_GUIDELINES.join('\n');
    expect(text).toContain('前序用例');
  });
});
