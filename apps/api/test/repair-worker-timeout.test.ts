/**
 * Repair timeout guard: when REPAIR_TIMEOUT_MS elapses, runWithTimeout first steers a wrap-up message; when the
 * REPAIR_GRACE_MS grace period elapses it calls cancelThread (abort); in processRepairJob's finally,
 * fillTimeoutRepairRows writes status=timeout on rows that never reached a terminal state. A hung prompt simulates
 * a long-running repair — neither the first prompt nor the steer returns, everything is driven by the two
 * Promise.race timers — which also verifies the timers have a cleanup path (vitest must exit cleanly).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  delete process.env.REDIS_URL;
  // Must happen before the dynamic import of repairWorker: the module reads env at top level to fix the timeout
  process.env.REPAIR_TIMEOUT_MS = '200';
  process.env.REPAIR_GRACE_MS = '200';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

afterEach(async () => {
  const { resetSpaceSessions } = await import('../src/pi/space/session.js');
  resetSpaceSessions();
  await pool.query(`DELETE FROM ai_threads WHERE purpose='repair'`);
  await pool.query(`DELETE FROM case_repairs`);
});

describe('repair 超时兜底', () => {
  it('prompt 挂死 → 超时 steer 收尾 → 宽限 abort,未落库行写 status=timeout', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await pool.query(
      `INSERT INTO test_cases(group_id, title, version_id) VALUES ($1, '超时自愈用例', $2) RETURNING id`,
      [groupId, versionId],
    );
    const caseId = c.rows[0]!.id as string;
    const batchId = randomUUID();
    await pool.query(
      `INSERT INTO case_repairs(case_id, version_id, batch_id, status, "trigger") VALUES ($1, $2, $3, 'queued', 'manual')`,
      [caseId, versionId, batchId],
    );

    const { setSpaceSessionFactory } = await import('../src/pi/space/session.js');
    const prompts: string[] = [];
    let aborted = false;
    setSpaceSessionFactory(async () => ({
      subscribe: () => () => {},
      prompt: async (text: string) => {
        prompts.push(text);
        await new Promise<void>(() => { /* hang forever to simulate a long-running repair */ });
      },
      abort: () => { aborted = true; },
      dispose: () => {},
      clearQueue: () => ({ steering: [], followUp: [] }),
      isStreaming: true,
      messages: [],
    }));
    const { processRepairJob } = await import('../src/scheduler/repairWorker.js');
    await processRepairJob({ kind: 'repair', batchId });

    // The steer wrap-up message really went out (second prompt), then cancelThread → abort
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!).toContain('超时');
    expect(aborted).toBe(true);
    // The row went running (thread attached), then was fallback-marked timeout by fillTimeoutRepairRows
    const rows = await pool.query('SELECT status, thread_id, finished_at FROM case_repairs WHERE batch_id=$1', [batchId]);
    expect(rows.rows[0]!.status).toBe('timeout');
    expect(rows.rows[0]!.thread_id).toBeTruthy();
    expect(rows.rows[0]!.finished_at).toBeTruthy();
    // The repair thread exists with the right purpose/title
    const t = await pool.query(`SELECT title FROM ai_threads WHERE id=$1`, [rows.rows[0]!.thread_id]);
    expect(t.rows[0]!.title).toContain('用例自愈');
  }, 30_000);
});
