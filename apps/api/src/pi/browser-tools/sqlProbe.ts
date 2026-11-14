/**
 * sql_probe (pi chain, shared): read-only DB probe. Double-gated read-only
 * (assertReadOnlySql here + sqlGuard inside runSql), session quota, 10s wait cap.
 * Mounted by both the exploration runner and the space authoring toolset.
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import type { QueryPool } from '../../execute/envContext.js';
import { runSql } from '../../execute/sqlQuery.js';
import { assertReadOnlySql } from '../../execute/sqlGuard.js';
import { renderSqlProbeRows } from '../../execute/gates.js';
import { withTimeout } from '../../execute/explorationShared.js';
import { EXPLORATION_MAX_SQL_PROBES } from '../../execute/explorationPrompt.js';
import { SQL_PROBE_MAX_ROWS } from '../../execute/aiTask.js';
import { toolErr, toolOk } from './result.js';
import { logger } from '../../logger.js';

/** Wait-side timeout for a single read-only probe (truncates the wait only, does not cancel the underlying query — read-only query cost is acceptable). */
const SQL_PROBE_TIMEOUT_MS = 10_000;

/** Minimal environment shape sql_probe depends on (structural subset of resolveEnv's product, easy to stub in tests). */
export interface SqlProbeEnv {
  resolveDb(ref?: string | null): { label: string; dialect: string } | null;
  resolveDbPool(ref?: string | null): Promise<QueryPool>;
}

/** Lazy-resolved env additionally exposes dbs so dbRefs derive at execute time (EnvCtx satisfies this structurally). */
type SqlProbeEnvResolved = SqlProbeEnv & { dbs?: ReadonlyArray<{ label: string; dialect: string }> };

export function createSqlProbeTool(deps: {
  /** Static env (exploration mount) or a lazy resolver (assistant authoring: the environment only exists
   *  after the per-thread browser bootstrap, so the factory receives a resolver run inside execute;
   *  dbRefs then derive from env.dbs at execute time and the static dbRefs field is ignored). */
  env: SqlProbeEnv | (() => SqlProbeEnvResolved | null);
  dbRefs: Array<{ label: string; dialect: string }>;
}) {
  let used = 0;
  return defineTool({
    name: 'sql_probe',
    label: 'sql_probe',
    description: `对被测系统的数据库执行一条只读查询（SELECT/WITH），返回前几行结果。本会话上限 ${EXPLORATION_MAX_SQL_PROBES} 次——先有具体假设再查，不要扫库。`,
    promptGuidelines: [
      '表名/字段名不确定时先查元数据：SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN (\'pg_catalog\',\'information_schema\')',
      '行里的手机号/身份证/密码哈希等敏感值不要写进 finding 描述',
    ],
    parameters: Type.Object({
      query: Type.String({ description: '只读 SQL（SELECT/WITH 开头）' }),
      db: Type.Optional(Type.String({ description: '库名（照抄可用数据库清单；不传查默认库）' })),
      limit: Type.Optional(Type.Number({ description: '返回行数上限，缺省 20' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      // Lazy env (assistant authoring): resolved here, after ensureAssistantBrowser has bootstrapped the
      // channel — an env resolver returning null or a db-less environment gets an actionable config error.
      const env: SqlProbeEnvResolved | null = typeof deps.env === 'function' ? deps.env() : deps.env;
      if (!env) {
        return toolErr(
          '当前环境未配置数据库对象',
          'sql_probe: error 当前环境未配置数据库对象。请先在环境管理里为当前版本配置数据库，再实测查库取证。',
        );
      }
      const dbRefs =
        typeof deps.env === 'function'
          ? (env.dbs ?? []).map((d) => ({ label: d.label, dialect: d.dialect }))
          : deps.dbRefs;
      if (dbRefs.length === 0) {
        return toolErr(
          '当前环境未配置数据库对象',
          'sql_probe: error 当前环境未配置数据库对象。请先在环境管理里为当前版本配置数据库，再实测查库取证。',
        );
      }
      const query = params.query.trim();
      if (!query) {
        return toolErr('查询为空', 'sql_probe: error query 为空。');
      }
      // First gate of the double gate: read-only guard (write statements rejected outright; a second gate lives inside runSql).
      try {
        assertReadOnlySql(query);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `只读守卫拒绝（${msg.slice(0, 100)}）`,
          `sql_probe: error 只读守卫拒绝（${msg.slice(0, 160)}）。只允许 SELECT/WITH 查询。`,
        );
      }
      if (used >= EXPLORATION_MAX_SQL_PROBES) {
        return toolErr(
          `查库次数已用尽（上限 ${EXPLORATION_MAX_SQL_PROBES} 次）`,
          `sql_probe: error 本会话查库次数已用尽（上限 ${EXPLORATION_MAX_SQL_PROBES} 次）。回到页面观察取证，把剩余轮次用在探索上。`,
        );
      }
      used += 1;
      const entry = env.resolveDb(params.db?.trim() || null);
      if (!entry) {
        const names = dbRefs.map((d) => d.label).join('、') || '（无）';
        return toolErr(
          `数据库未命中${params.db ? `「${params.db}」` : '（默认库）'}，可用：${names}`,
          `sql_probe: error 数据库未命中${params.db ? `「${params.db}」` : '（默认库）'}，可用：${names}。`,
        );
      }
      try {
        const pool = await env.resolveDbPool(entry.label);
        const limit = Math.min(Math.max(1, Math.round(params.limit ?? SQL_PROBE_MAX_ROWS)), SQL_PROBE_MAX_ROWS);
        const r = await withTimeout(
          runSql({ pool, action: { kind: 'sql', sql: query, params: [], limit }, dbRef: entry.label }),
          SQL_PROBE_TIMEOUT_MS,
          `查询超时（${SQL_PROBE_TIMEOUT_MS / 1000}s 未返回）`,
        );
        const rows = r.rows as Array<Record<string, unknown>>;
        const text = `sql_probe（${entry.label}）：${r.rowCount} 行${r.truncated ? '（已按 limit 截断）' : ''}\n${renderSqlProbeRows(rows, r.rowCount, !!r.truncated)}`;
        // Trail summary = "what was found" (row count + first row); detail stores the raw forensics text (used by a promoted case's expected).
        const first = rows[0] ? Object.entries(rows[0]).slice(0, 3).map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join(' ') : '';
        return toolOk(
          `${entry.label} 返回 ${r.rowCount} 行${r.truncated ? '（已按 limit 截断）' : ''}${first ? `｜首行 ${first}` : ''}`,
          text,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.info({ err: msg.slice(0, 160) }, 'exploration sql probe failed');
        return toolErr(
          `查询失败：${msg.slice(0, 120)}`,
          `sql_probe: error ${msg.slice(0, 200)}。查表名/字段名不确定时先查元数据（见工具说明）。`,
        );
      }
    },
  });
}
