/**
 * /api/case-repairs route tests: create batch (201 / mixed-version 400 / in-flight 409), list shape
 * (caseTitle + hasSnapshot boolean, snapshot never leaves the server), rollback guards (only fixed /
 * has snapshot / not already rolled back / not superseded by a newer applied repair) and the restore
 * itself (url/expectedOutcome reset + steps deleted-and-reinserted from the raw snapshot).
 * The repair worker is mocked: enqueue must not kick off real sessions in a route test (rows stay queued).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

vi.mock('../src/scheduler/repairWorker.js', () => ({
  processRepairJob: vi.fn(async () => {}),
}));

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  delete process.env.REDIS_URL;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { caseRepairsRoute } = await import('../src/routes/caseRepairs.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api/case-repairs', caseRepairsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

async function insertCase(groupId: string, versionId: string, title: string): Promise<string> {
  return (await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title, url, expected_outcome) VALUES ($1, $2, $3, '/old-page', '旧预期') RETURNING id`,
    [groupId, versionId, title],
  )).rows[0]!.id as string;
}

async function insertStep(caseId: string, order: number, instruction: string, compiled: unknown): Promise<void> {
  await pool.query(
    `INSERT INTO test_steps(case_id, "order", source, instruction, compiled) VALUES ($1, $2, 'manual', $3, $4::jsonb)`,
    [caseId, order, instruction, JSON.stringify(compiled)],
  );
}

async function insertRepairRow(opts: {
  caseId: string;
  versionId: string;
  status: string;
  appliedAt?: Date | null;
  beforeSnapshot?: unknown;
}): Promise<string> {
  return (await pool.query(
    `INSERT INTO case_repairs(case_id, version_id, batch_id, status, applied_at, before_snapshot, "trigger")
     VALUES ($1, $2, $3, $4, $5, $6, 'manual') RETURNING id`,
    [opts.caseId, opts.versionId, randomUUID(), opts.status, opts.appliedAt ?? null, opts.beforeSnapshot ?? null],
  )).rows[0]!.id as string;
}

describe('case-repairs API', () => {
  it('POST creates a queued batch and GET returns rows with caseTitle/hasSnapshot', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const caseId = await insertCase(groupId, versionId, '待自愈用例');
    const r = await request(app).post('/api/case-repairs').send({ caseIds: [caseId], versionId });
    expect(r.status).toBe(201);
    expect(r.body.batchId).toBeTruthy();
    expect(r.body.repairs).toHaveLength(1);
    expect(r.body.repairs[0].status).toBe('queued');
    expect(r.body.repairs[0].trigger).toBe('manual');

    const list = await request(app).get(`/api/case-repairs?batchId=${r.body.batchId}`);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].caseTitle).toBe('待自愈用例');
    expect(list.body[0].hasSnapshot).toBe(false);
    expect(list.body[0].beforeSnapshot).toBeUndefined();

    const byCase = await request(app).get(`/api/case-repairs?caseIds=${caseId}`);
    expect(byCase.status).toBe(200);
    expect(byCase.body).toHaveLength(1);

    // The case list must see the repairing bucket (active queued row → lastRun masked to repairing)
    const cases = await request(app).get(`/api/cases?projectId=${projectId}&lastRun=repairing`);
    const row = (cases.body as Array<{ title: string; lastRun: { status: string } | null }>).find((c) => c.title === '待自愈用例');
    expect(row?.lastRun?.status).toBe('repairing');
  }, 30_000);

  it('POST rejects mixed versions with 400', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const v1 = (await pool.query(`INSERT INTO project_versions(project_id, name) VALUES ($1, 'v1') RETURNING id`, [projectId])).rows[0]!.id as string;
    const caseId = await insertCase(groupId, versionId, 'v0 用例');
    const r = await request(app).post('/api/case-repairs').send({ caseIds: [caseId], versionId: v1 });
    expect(r.status).toBe(400);
  }, 30_000);

  it('POST returns 409 with the conflicting case ids when a repair is already in flight', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const caseId = await insertCase(groupId, versionId, '进行中用例');
    await insertRepairRow({ caseId, versionId, status: 'running' });
    const r = await request(app).post('/api/case-repairs').send({ caseIds: [caseId], versionId });
    expect(r.status).toBe(409);
    expect(r.body.message ?? JSON.stringify(r.body)).toContain(caseId);
  }, 30_000);

  it('rollback restores url/expectedOutcome and steps from the raw snapshot', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const caseId = await insertCase(groupId, versionId, '回滚用例');
    await insertStep(caseId, 1, '旧步骤一', [{ kind: 'navigate', url: '/old-page' }]);
    const snapshot = {
      case: { url: '/old-page', expectedOutcome: '旧预期' },
      steps: [{ order: 1, source: 'manual', instruction: '旧步骤一', compiled: [{ kind: 'navigate', url: '/old-page' }] }],
    };
    const repairId = await insertRepairRow({ caseId, versionId, status: 'fixed', appliedAt: new Date(), beforeSnapshot: snapshot });

    // Simulate the repair having applied: url/expectedOutcome changed + steps rewritten
    await pool.query(`UPDATE test_cases SET url='/new-page', expected_outcome='新预期' WHERE id=$1`, [caseId]);
    await pool.query(`DELETE FROM test_steps WHERE case_id=$1`, [caseId]);
    await insertStep(caseId, 1, '新步骤一', [{ kind: 'navigate', url: '/new-page' }]);
    await insertStep(caseId, 2, '新步骤二', [{ kind: 'click' }]);

    const r = await request(app).post(`/api/case-repairs/${repairId}/rollback`);
    expect(r.status).toBe(200);
    const c = (await pool.query(`SELECT url, expected_outcome FROM test_cases WHERE id=$1`, [caseId])).rows[0]!;
    expect(c.url).toBe('/old-page');
    expect(c.expected_outcome).toBe('旧预期');
    const steps = await pool.query(`SELECT "order", instruction, compiled FROM test_steps WHERE case_id=$1 ORDER BY "order"`, [caseId]);
    expect(steps.rows).toHaveLength(1);
    expect(steps.rows[0]!.instruction).toBe('旧步骤一');
    expect(steps.rows[0]!.compiled).toEqual([{ kind: 'navigate', url: '/old-page' }]);

    // Double rollback is refused
    const again = await request(app).post(`/api/case-repairs/${repairId}/rollback`);
    expect(again.status).toBe(409);
  }, 30_000);

  it('rollback guards: no_fix / no snapshot / superseded by a newer applied repair → 409', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const caseId = await insertCase(groupId, versionId, '守卫用例');
    const noFix = await insertRepairRow({ caseId, versionId, status: 'no_fix' });
    expect((await request(app).post(`/api/case-repairs/${noFix}/rollback`)).status).toBe(409);

    const fixedNoSnap = await insertRepairRow({ caseId, versionId, status: 'fixed', appliedAt: new Date(Date.now() - 60_000) });
    expect((await request(app).post(`/api/case-repairs/${fixedNoSnap}/rollback`)).status).toBe(409);

    const oldApplied = new Date(Date.now() - 120_000);
    const superseded = await insertRepairRow({ caseId, versionId, status: 'fixed', appliedAt: oldApplied, beforeSnapshot: { case: {}, steps: [] } });
    await insertRepairRow({ caseId, versionId, status: 'fixed', appliedAt: new Date(), beforeSnapshot: { case: {}, steps: [] } });
    expect((await request(app).post(`/api/case-repairs/${superseded}/rollback`)).status).toBe(409);
  }, 30_000);
});
