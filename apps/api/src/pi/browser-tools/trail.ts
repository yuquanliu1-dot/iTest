/**
 * Platform action-trail entry compiler, shared by exploration and assistant authoring.
 */
import type { ExplorationStep } from '../../execute/explorationPrompt.js';

/**
 * Tool name + args → action trail draft (registered at tool_execution_start; ok/detail filled in
 * at tool_execution_end). type aligns with the legacy ExplorationStep vocabulary
 * (click/fill/navigate/press/wait/sql/repo/screenshot), so the mechanical mapping for promoted
 * cases (trailToCaseSteps) works unchanged; pi-specific actions (observe/read_text/
 * evaluate/report_finding/note_excluded/finish/select/scroll/back) use their own tool name as
 * type — the detail page renders by "tool name + target", and trailToSteps takes the default branch.
 * http_probe returns null (no trail entry at all): its result carries the forensics output itself, and a
 * default-branch entry would leak into collect_case_steps as a junk compiled:null step.
 * Note: fill's value keeps the model's raw input (placeholder literal) — substitution happens
 * inside the tool, so the trail never contains real credentials.
 * Malformed args always get target='-' — the trail is an audit aid and must not throw on arg drift.
 */
export function trailStepOf(toolName: string, args: unknown): ExplorationStep | null {
  const o = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const str = (k: string): string => (typeof o[k] === 'string' && o[k] ? (o[k] as string).slice(0, 300) : '-');
  const num = (k: string, d: number): number => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : d);
  switch (toolName) {
    case 'navigate':
      return { type: 'navigate', target: str('url'), ok: true };
    case 'observe':
      return { type: 'observe', target: '-', ok: true };
    case 'screenshot':
      return { type: 'screenshot', target: str('selector'), ok: true };
    case 'read_text':
      return { type: 'read_text', target: str('selector'), ok: true };
    case 'click':
      return { type: 'click', target: str('target'), ok: true };
    case 'fill':
      return { type: 'fill', target: str('target'), value: str('value'), ok: true };
    case 'press': {
      const key = str('key');
      return { type: 'press', target: key, key, ok: true };
    }
    case 'select':
      return { type: 'select', target: str('target'), value: str('value'), ok: true };
    case 'scroll':
      return { type: 'scroll', target: `${str('direction') === '-' ? 'down' : str('direction')} ${num('amount', 120)}`, ok: true };
    case 'back':
      return { type: 'back', target: '-', ok: true };
    case 'switch_tab': {
      const idx = typeof o.index === 'number' && Number.isFinite(o.index) ? Math.round(o.index) : null;
      return { type: 'switch_tab', target: idx !== null ? `#${idx}` : '-', ok: true };
    }
    case 'wait': {
      const ms = typeof o.ms === 'number' && Number.isFinite(o.ms) ? Math.round(o.ms) : null;
      return { type: 'wait', target: ms !== null ? String(ms) : str('selector'), ...(ms !== null ? { ms } : {}), ok: true };
    }
    case 'evaluate':
      return { type: 'evaluate', target: '-', ok: true };
    case 'http_probe':
      // Probe results are consumed directly (compiledStep lives in the tool result); never a trail/case step.
      return null;
    case 'sql_probe': {
      // Same semantics as legacy: normalize whitespace + cap length 1000 (audit must see "what was actually queried", without bloating on overlength).
      const q = typeof o.query === 'string' ? o.query : '';
      return { type: 'sql', target: q.replace(/\s+/g, ' ').slice(0, 1000), ok: true };
    }
    case 'repo_read': {
      // Same semantics as legacy: `${op} ${path ?? pattern ?? ''}`.trim() (ls/diff without path → bare op).
      const op = str('op') === '-' ? 'read' : str('op');
      const arg = str('path') !== '-' ? str('path') : str('pattern') === '-' ? '' : str('pattern');
      return { type: 'repo', target: `${op} ${arg}`.trim(), ok: true };
    }
    case 'report_finding':
      return { type: 'report_finding', target: str('title'), ok: true };
    case 'note_excluded':
      return { type: 'note_excluded', target: '-', ok: true };
    case 'inject_fault':
      return { type: 'inject_fault', target: str('mode'), ok: true };
    case 'finish':
      return { type: 'finish', target: '-', ok: true };
    default:
      return { type: toolName, target: '-', ok: true };
  }
}
