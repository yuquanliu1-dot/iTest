/**
 * Plan-level variable table — the cross-case variable channel.
 *
 * One table per plan run: the runtime facts a case captures (extract / httpRequest.saveAs / runCommand.saveAs)
 * are merged into the table after the case passes, and later cases of the same run read them as initial
 * variables. The table lives in memory for the duration of the run — no table, no column, no persistence.
 *
 * Precedence (mergeInitialVars): system variables web_<name> > dataset row columns > plan variables.
 * The reserved web_ prefix keeps the precedence it has today (runCase.ts builds the web vars on top of
 * the dataset row vars); plan variables sit at the bottom because they are the most generic facts.
 */

export interface PlanVarScope {
  /** Variable name → value. Consumers read their initial variables from here. */
  values: Record<string, string>;
  /** Variable name → the title of the case that produced it. Only used to name the source in the server log when a same-name overwrite happens; it never reaches the report. */
  sources: Record<string, string>;
}

/** System-reserved variable prefix: web_<name> holds a web service origin from the environment. */
export const RESERVED_VAR_PREFIX = 'web_';

export function isReservedVarName(name: string): boolean {
  return name.startsWith(RESERVED_VAR_PREFIX);
}

export function createPlanVarScope(): PlanVarScope {
  return { values: {}, sources: {} };
}

/**
 * Merges the three variable sources into one initial-variable map.
 * Returns undefined when all three are empty (keeps today's "no initialVars" shape — the context stays without the field).
 */
export function mergeInitialVars(sources: {
  planVars?: Record<string, string>;
  rowVars?: Record<string, string>;
  webVars?: Record<string, string>;
}): Record<string, string> | undefined {
  const merged = { ...(sources.planVars ?? {}), ...(sources.rowVars ?? {}), ...(sources.webVars ?? {}) };
  return Object.keys(merged).length ? merged : undefined;
}

/** Collects the values captured by the steps of one case into one map (a later step overwrites an earlier one with the same name). */
export function collectProducedVars(steps: Array<{ capturedVars?: Record<string, string> }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of steps) {
    if (!s.capturedVars) continue;
    for (const [k, v] of Object.entries(s.capturedVars)) out[k] = v;
  }
  return out;
}

export type PlanVarLog = (level: 'info' | 'warn', meta: Record<string, unknown>, msg: string) => void;

/**
 * Merges the values a case captured into the plan table and returns the names actually written.
 * Reserved-prefix names (web_*) never enter the table (they would shadow the environment's web service origin) — a log line records the skip.
 * A same-name overwrite keeps the later value (last write wins) — a log line records the old and the new source.
 */
export function mergeProducedVars(
  scope: PlanVarScope,
  produced: Record<string, string>,
  sourceTitle: string,
  log?: PlanVarLog,
): string[] {
  const written: string[] = [];
  for (const [name, value] of Object.entries(produced)) {
    if (isReservedVarName(name)) {
      log?.('warn', { name, source: sourceTitle }, `计划变量 ${name} 未进表：web_ 是系统保留前缀`);
      continue;
    }
    const previousSource = scope.sources[name];
    if (previousSource !== undefined) {
      log?.('info', { name, from: previousSource, to: sourceTitle }, `计划变量 ${name} 被覆盖（后写覆盖）`);
    }
    scope.values[name] = value;
    scope.sources[name] = sourceTitle;
    written.push(name);
  }
  return written;
}

/** Maximum number of variable names listed in the missing-variable hint; beyond that only the count is given. */
const MAX_HINT_NAMES = 10;

const VAR_MISSING_RE = /^var-missing:\s*\{\{([^}]+)\}\}/;

/**
 * Adds a "the plan variable was never produced" note to a var-missing message.
 * Only valid inside a plan run (the scope exists); a single-case execution keeps its original wording.
 */
export function missingVarHint(scope: PlanVarScope, rawMsg: string): string {
  const m = VAR_MISSING_RE.exec(rawMsg);
  if (!m) return rawMsg;
  const name = m[1]!;
  const names = Object.keys(scope.values);
  const produced = names.length
    ? `${names.slice(0, MAX_HINT_NAMES).join(', ')}${names.length > MAX_HINT_NAMES ? `，等 ${names.length - MAX_HINT_NAMES} 个` : ''}`
    : '（无）';
  return (
    `${rawMsg}\n  └ 计划变量未产出：本次计划已产出的变量：${produced}；` +
    `请确认前序用例用 extract/saveAs 捕获了 {{${name}}} 且该用例通过`
  );
}
