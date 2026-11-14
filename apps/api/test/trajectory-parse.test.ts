import { describe, it, expect } from 'vitest';

/** Helper that builds one JSONL line (shape per the plan's "verified key code facts"). */
function msgLine(role: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'message', id: Math.random().toString(36).slice(2), parentId: null, timestamp: new Date().toISOString(), message: { role, content, ...extra } });
}
const toolCallBlock = (id: string, name: string, args: Record<string, unknown>) => ({ type: 'toolCall', id, name, arguments: args });

describe('trajectoryParse：JSONL → 会话轮次', () => {
  it('parseSessionJsonl：user/assistant/toolResult 三类各就位；非 message 行跳过；坏行跳过', async () => {
    const { parseSessionJsonl } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      JSON.stringify({ type: 'session', version: 3, id: 't1', timestamp: 'x', cwd: '/x' }),
      msgLine('system', ''),
      msgLine('user', [{ type: 'text', text: '帮我建登录失败用例' }]),
      msgLine('assistant', [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '我先暂存草稿' }, toolCallBlock('c1', 'stage_case', { caseId: 'loc-1' })]),
      msgLine('toolResult', [{ type: 'text', text: '已暂存' }], { toolCallId: 'c1', toolName: 'stage_case', isError: false }),
      '{broken json',
      msgLine('assistant', [{ type: 'text', text: '跑一下验证' }, toolCallBlock('c2', 'verify_case', { caseId: 'loc-1' })]),
      msgLine('toolResult', [{ type: 'text', text: '通过：终态达成' }], { toolCallId: 'c2', toolName: 'verify_case', isError: false }),
    ].join('\n');
    const turns = parseSessionJsonl(jsonl);
    expect(turns.filter((t) => t.role === 'user')).toHaveLength(1);
    const a1 = turns.find((t) => t.role === 'assistant' && t.toolCalls.some((c) => c.name === 'stage_case'))!;
    expect(a1.text).toContain('我先暂存草稿');
    expect(turns.filter((t) => t.role === 'toolResult')).toHaveLength(2);
  });

  it('parseSessionJsonl：行级 timestamp 透传为 epoch ms；缺/坏 → undefined（三分支覆盖）', async () => {
    const { parseSessionJsonl } = await import('../src/scheduler/trajectoryParse.js');
    const mk = (role: string, ts: string | undefined, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'message', ...(ts !== undefined ? { timestamp: ts } : {}), message: { role, content: [{ type: 'text', text: 'x' }], ...extra } });
    const jsonl = [
      mk('user', '2026-11-01T08:00:00.000Z'),
      mk('assistant', '2026-11-01T08:01:00.500Z'),
      mk('toolResult', '2026-11-01T08:02:00.000Z', { toolCallId: 'c1', toolName: 't', isError: false }),
      mk('user', 'not-a-date'),
      mk('assistant', undefined),
    ].join('\n');
    const turns = parseSessionJsonl(jsonl);
    const users = turns.filter((t) => t.role === 'user');
    expect(users[0]!.timestamp).toBe(Date.parse('2026-11-01T08:00:00.000Z'));
    expect(users[1]!.timestamp).toBeUndefined(); // bad timestamp
    const assts = turns.filter((t) => t.role === 'assistant');
    expect(assts[0]!.timestamp).toBe(Date.parse('2026-11-01T08:01:00.500Z'));
    expect(assts[1]!.timestamp).toBeUndefined(); // missing timestamp
    const tr = turns.find((t) => t.role === 'toolResult')!;
    expect(tr.timestamp).toBe(Date.parse('2026-11-01T08:02:00.000Z'));
  });

  /** stage_case fixtures: the evidence anchor is >=1 step carrying a non-empty compiled array + a non-error tool result (the result body text is no longer judged). */
  const compiledStep = { action: '点击登录', compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#loginBtn' }] }] };
  const nlStep = { action: '输入错误密码' }; // pure natural-language draft: no compiled → no execution proof
  const stageLine = (callId: string, localId: string, steps: unknown[], isError = false) => ([
    msgLine('assistant', [toolCallBlock(callId, 'stage_case', { localId, title: '草稿用例', steps })]),
    msgLine('toolResult', [{ type: 'text', text: '已暂存用例「草稿用例」' }], { toolCallId: callId, toolName: 'stage_case', isError }),
  ]);

  it('findVerifiedLocalIds：≥1 步带非空 compiled + 非 error 结果 → 收录；isError=true（infra）不收；只有别的 localId 的证据不收', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      ...stageLine('a', 'ok-1', [compiledStep]),
      ...stageLine('b', 'infra-1', [compiledStep], true),
      ...stageLine('c', 'other', [compiledStep]),
    ].join('\n');
    const verified = findVerifiedLocalIds(parseSessionJsonl(jsonl), ['ok-1', 'infra-1']);
    expect(Array.from(verified)).toEqual(['ok-1']);
  });

  it('负面：steps 全无 compiled（纯 NL 草稿）+ 非 error 结果 → 不算证据', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [...stageLine('a', 'loc-9', [nlStep])].join('\n');
    expect(findVerifiedLocalIds(parseSessionJsonl(jsonl), ['loc-9']).size).toBe(0);
  });

  it('负面：compiled 为空数组（[] 等价无证据）→ 不算', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [...stageLine('a', 'loc-9', [{ action: '点击登录', compiled: [] }])].join('\n');
    expect(findVerifiedLocalIds(parseSessionJsonl(jsonl), ['loc-9']).size).toBe(0);
  });

  it('I1 reset：先带 compiled 暂存（证据成立）→ 同 localId 重暂存不带 compiled → 证据重置；重暂存的是别的 localId → 不影响', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      ...stageLine('a1', 'loc-a', [compiledStep]),
      ...stageLine('a2', 'loc-a', [nlStep]),
      ...stageLine('b1', 'loc-b', [compiledStep]),
      ...stageLine('b2', 'loc-other', [nlStep]),
    ].join('\n');
    const verified = findVerifiedLocalIds(parseSessionJsonl(jsonl), ['loc-a', 'loc-b']);
    expect(Array.from(verified)).toEqual(['loc-b']);
  });

  it('I1 末次胜：先无 compiled 暂存 → 补 compiled 重暂存 → 算', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      ...stageLine('d1', 'loc-1', [nlStep]),
      ...stageLine('d2', 'loc-1', [compiledStep]),
    ].join('\n');
    expect(findVerifiedLocalIds(parseSessionJsonl(jsonl), ['loc-1']).size).toBe(1);
  });

  it('结果正文不再是判据：带 compiled + isError:false，正文非 JSON（纯文本「已暂存」）→ 照算', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      msgLine('assistant', [toolCallBlock('a', 'stage_case', { localId: 'plain-1', title: '草稿', steps: [compiledStep] })]),
      msgLine('toolResult', [{ type: 'text', text: '已暂存用例（非 JSON 文本）' }], { toolCallId: 'a', toolName: 'stage_case', isError: false }),
    ].join('\n');
    expect(findVerifiedLocalIds(parseSessionJsonl(jsonl), ['plain-1']).size).toBe(1);
  });

  it('stage_case 缺 localId 字段 → 不影响既有判定（不误杀）', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      ...stageLine('a', 'loc-1', [compiledStep]),
      msgLine('assistant', [toolCallBlock('s', 'stage_case', { title: '缺 localId 的调用', steps: [compiledStep] })]),
      msgLine('toolResult', [{ type: 'text', text: '已暂存' }], { toolCallId: 's', toolName: 'stage_case', isError: false }),
    ].join('\n');
    expect(findVerifiedLocalIds(parseSessionJsonl(jsonl), ['loc-1']).size).toBe(1);
  });

  it('findVerifiedLocalIds：toolResult 缺 isError 字段——不算成功（fail-closed）', async () => {
    const { parseSessionJsonl, findVerifiedLocalIds } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      msgLine('assistant', [toolCallBlock('x', 'stage_case', { localId: 'no-flag-1', title: '草稿', steps: [compiledStep] })]),
      msgLine('toolResult', [{ type: 'text', text: '结果未带错误标志' }], { toolCallId: 'x', toolName: 'stage_case' }), // no isError
    ].join('\n');
    const verified = findVerifiedLocalIds(parseSessionJsonl(jsonl), ['no-flag-1']);
    expect(verified.size).toBe(0);
  });

  it('compressConversation：user 全文 / assistant 文本（无 thinking）/ toolCall 行 / toolResult 截断；总量限预算', async () => {
    const { parseSessionJsonl, compressConversation } = await import('../src/scheduler/trajectoryParse.js');
    const jsonl = [
      msgLine('user', [{ type: 'text', text: '建登录用例' }]),
      msgLine('assistant', [{ type: 'thinking', thinking: '内部思考不该出现' }, { type: 'text', text: '好的' }, toolCallBlock('c1', 'stage_case', { caseId: 'x', title: '登录' })]),
      msgLine('toolResult', [{ type: 'text', text: '长'.repeat(2000) }], { toolCallId: 'c1', toolName: 'stage_case', isError: false }),
    ].join('\n');
    const out = compressConversation(parseSessionJsonl(jsonl), 3_000);
    expect(out).toContain('[用户] 建登录用例');
    expect(out).toContain('[助手] 好的');
    expect(out).toContain('stage_case');
    expect(out).not.toContain('内部思考不该出现');
    expect(out.length).toBeLessThanOrEqual(3_200); // truncation tolerance
  });

  it('compressConversation：尾部截断保首条用户消息在头部（22min 长会话检索锚不丢）；总量仍 ≤ 预算', async () => {
    const { parseSessionJsonl, compressConversation } = await import('../src/scheduler/trajectoryParse.js');
    const lines = [msgLine('user', [{ type: 'text', text: '首条需求：为 SOC 事件管理建导出用例' }])];
    for (let i = 0; i < 12; i++) {
      lines.push(...[
        msgLine('assistant', [toolCallBlock(`c${i}`, 'verify_case', { caseId: `loc-${i}` })]),
        msgLine('toolResult', [{ type: 'text', text: `R${i}-` + 'x'.repeat(400) }], { toolCallId: `c${i}`, toolName: 'verify_case', isError: false }),
      ]);
    }
    const out = compressConversation(parseSessionJsonl(lines.join('\n')), 2_000);
    expect(out.startsWith('[用户] 首条需求')).toBe(true);
    expect(out).toContain('R11-'); // the latest context is still there (tail-truncation semantics preserved)
    expect(out.length).toBeLessThanOrEqual(2_000);
  });

  it('compressConversation：首条用户消息本身超长 → 截到 2000 仍在头部', async () => {
    const { parseSessionJsonl, compressConversation } = await import('../src/scheduler/trajectoryParse.js');
    const lines = [
      msgLine('user', [{ type: 'text', text: '需'.repeat(5_000) }]),
      msgLine('assistant', [{ type: 'text', text: '收到' }]),
    ];
    const out = compressConversation(parseSessionJsonl(lines.join('\n')), 24_000);
    const firstLine = out.split('\n')[0]!;
    expect(firstLine.length).toBe(2_000); // the whole line (including the 「[用户] 」 marker) truncated to 2000
    expect(firstLine.startsWith(`[用户] ${'需'.repeat(1_000)}`)).toBe(true);
    expect(out).toContain('[助手] 收到');
  });
});
