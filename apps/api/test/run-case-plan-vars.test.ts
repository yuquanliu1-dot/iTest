import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

/**
 * runCase reads the plan-level variable table as initial variables and hands back the values the case captured.
 * The browser machinery is mocked (no chromium): the mocked executor returns a step result carrying capturedVars.
 */
const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../src/execute/cdp.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, executeCaseReal: execMock, executeCaseInBrowser: execMock };
});

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { datasetsRoute } = await import('../src/routes/datasets.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api', datasetsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

/** The default web environment (no embedded credentials): the mechanical execution is mocked into empty steps. */
async function seedDefaultEnv(projectId: string): Promise<void> {
  await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true)`, [projectId]);
}

describe('runCase · the plan-level variable table', () => {
  it('the plan table reaches the case as initial variables, and the captured values come back', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const created = await request(app).post('/api/cases').send({ title: '查订单', groupId, versionId });
    const caseId = created.body.id as string;

    execMock.mockReset();
    execMock.mockResolvedValue([
      { order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: '8823' } },
    ]);

    const { runCase } = await import('../src/execute/runCase.js');
    const { createPlanVarScope, mergeProducedVars } = await import('../src/execute/planVars.js');
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { token: 'abc' }, '登录用例');

    const r = await runCase(caseId, { planScope: scope });

    expect(r.status).toBe('passed');
    // The mocked executor receives the ExecContext as its third argument.
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toEqual({ token: 'abc' });
    // The values the case captured come back to the caller (the plan runner merges them into the table).
    expect(r.producedVars).toEqual({ orderNo: '8823' });
  });

  it('a single-case run without a plan scope keeps the old initial variables', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const created = await request(app).post('/api/cases').send({ title: '查订单 2', groupId, versionId });
    const caseId = created.body.id as string;

    execMock.mockReset();
    execMock.mockResolvedValue([]);

    const { runCase } = await import('../src/execute/runCase.js');
    const r = await runCase(caseId);

    expect(r.status).toBe('passed');
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toBeUndefined();
    expect(r.producedVars).toEqual({});
  });

  it('a dataset case: the plan variable reaches every row, the dataset column wins, and the last row wins for the produced values', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
      name: '订单数据',
      columns: [{ name: 'userName', sensitive: false }],
      rows: [
        { disabled: false, cells: { userName: 'alice' } },
        { disabled: false, cells: { userName: 'bob' } },
      ],
    });
    expect(ds.status).toBe(200);
    const created = await request(app).post('/api/cases').send({ title: '下单', groupId, versionId });
    const caseId = created.body.id as string;
    await pool.query(`UPDATE test_cases SET dataset_id = $1 WHERE id = $2`, [ds.body.id, caseId]);

    execMock.mockReset();
    // One captured value per row: the row order decides which one survives (known limitation: no row-level pairing).
    execMock
      .mockResolvedValueOnce([{ order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: 'A' } }])
      .mockResolvedValueOnce([{ order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: 'B' } }]);

    const { runCase } = await import('../src/execute/runCase.js');
    const { createPlanVarScope, mergeProducedVars } = await import('../src/execute/planVars.js');
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { token: 'abc' }, '登录用例');

    const r = await runCase(caseId, { planScope: scope });

    expect(r.status).toBe('passed');
    // The dataset column beats the plan variable of the same name; a plan variable of another name is still delivered.
    const firstCtx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(firstCtx.initialVars).toEqual({ token: 'abc', userName: 'alice' });
    const secondCtx = execMock.mock.calls[1]![2] as { initialVars?: Record<string, string> };
    expect(secondCtx.initialVars).toEqual({ token: 'abc', userName: 'bob' });
    // The captured values of the two rows: the last row wins.
    expect(r.producedVars).toEqual({ orderNo: 'B' });
  });
});
