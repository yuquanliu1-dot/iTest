import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL } from './helpers/db.js';
import type { PreflightReport } from '@itest/shared';
// ExecStepResult lives in cdp.ts (not shared); type-only import is erased at runtime — no db-client side effect.
import type { ExecStepResult } from '../src/execute/cdp.js';

// runCase.ts pulls the db client at module load — same pg-helper pattern as prompt-override.test.ts.
let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('buildSummary — 入口未落地归因标记', () => {
  const passedStep: ExecStepResult = { order: 1, status: 'passed', durationMs: 0, startedAt: new Date().toISOString() };
  const failedStep: ExecStepResult = { order: 1, status: 'failed', durationMs: 0, startedAt: new Date().toISOString() };

  it('initNav.landed=false → summary 追加 InitNavRedirected(→finalUrl)', async () => {
    const { buildSummary } = await import('../src/execute/runCase.js');
    const preflight: PreflightReport = {
      urlReachable: true, loggedIn: true, durationMs: 1,
      initNav: { targetUrl: 'https://sut/p/v/deep', landed: false, finalUrl: 'https://sut/' },
    };
    const s = buildSummary([failedStep], preflight);
    expect(s).toContain('InitNavRedirected(→https://sut/)');
  });

  it('initNav 落地或缺失 → 无标记；无 preflight → 纯 base', async () => {
    const { buildSummary } = await import('../src/execute/runCase.js');
    const base: PreflightReport = { urlReachable: true, loggedIn: true, durationMs: 1 };
    expect(buildSummary([passedStep], { ...base, initNav: { targetUrl: 'u', landed: true } })).not.toContain('InitNavRedirected');
    expect(buildSummary([passedStep], base)).not.toContain('InitNavRedirected');
    expect(buildSummary([passedStep], undefined)).toBe('1 steps, 1 passed, 0 failed');
  });

  it('landed=false 且 finalUrl 缺省 → 兜底 →unknown（旧 preflight jsonb 缺该字段时不渲染 undefined）', async () => {
    const { buildSummary } = await import('../src/execute/runCase.js');
    const base: PreflightReport = { urlReachable: true, loggedIn: true, durationMs: 1 };
    expect(buildSummary([failedStep], { ...base, initNav: { targetUrl: 'u', landed: false } })).toContain('InitNavRedirected(→unknown)');
  });
});
