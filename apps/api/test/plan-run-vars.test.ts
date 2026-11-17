import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

/**
 * The plan-level variable channel end to end: a case of one group captures a runtime fact, a case of the next
 * group reads it as an initial variable — across execution ends too (a desktop case captures, a web case consumes).
 */
const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../src/execute/cdp.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, executeCaseReal: execMock, executeCaseInBrowser: execMock };
});

// The desktop engine connects to a real execution node over CDP; the test replaces it with a stub that
// produces a captured value (the desktop path is the one the plan-level channel is designed for).
vi.mock('../src/execute/desktopEngine.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    DesktopEngine: class {
      readonly platform = 'desktop';
      async prepare(): Promise<void> {}
      async release(): Promise<void> {}
      async execute(_input: unknown, _targetUrl?: string, _preflight?: unknown, onStep?: (r: unknown) => void) {
        const result = { order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: '8823' } };
        onStep?.(result);
        return [result];
      }
    },
  };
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
  const { plansRoute } = await import('../src/routes/plans.js');
  const { planRunsRoute } = await import('../src/routes/planRuns.js');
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
  app.use('/api/projects/:projectId/plans', plansRoute);
  app.use('/api/plans', plansRoute);
  app.use('/api/plan-runs', planRunsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

async function seedDefaultEnv(projectId: string): Promise<void> {
  await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true)`, [projectId]);
}

interface RunDetail {
  status: string;
  passedCases: number;
  failedCases: number;
}

async function waitRun(runId: string): Promise<RunDetail> {
  let detail: { body: RunDetail } | undefined;
  for (let i = 0; i < 100; i++) {
    detail = await request(app).get(`/api/plan-runs/${runId}`);
    if (detail.body.status !== 'running') return detail.body;
    await new Promise((r) => setTimeout(r, 100));
  }
  return detail!.body;
}

describe('plan run · the cross-case variable channel', () => {
  it('a desktop case captures a fact, a web case in the next group reads it', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const planId = plan.body.id as string;
    const gA = await request(app).post(`/api/plans/${planId}/groups`).send({ name: '桌面端' });
    const gB = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'Web' });

    const producer = await request(app).post('/api/cases').send({ title: '桌面端下单', groupId, versionId });
    const producerId = producer.body.id as string;
    await pool.query(`UPDATE test_cases SET platform='desktop' WHERE id=$1`, [producerId]);
    const consumer = await request(app).post('/api/cases').send({ title: 'Web 端查订单', groupId, versionId });

    await request(app).put(`/api/plans/${planId}/groups/${gA.body.id}/cases`).send({ caseIds: [producerId] });
    await request(app).put(`/api/plans/${planId}/groups/${gB.body.id}/cases`).send({ caseIds: [consumer.body.id] });

    execMock.mockReset();
    execMock.mockResolvedValue([]);

    const r = await request(app).post(`/api/plans/${planId}/run`);
    expect(r.status).toBe(200);
    const detail = await waitRun(r.body.runId as string);
    expect(detail.status).toBe('passed');
    expect(detail.passedCases).toBe(2);

    // The web case received the value the desktop case captured.
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toEqual({ orderNo: '8823' });
  });

  it('a failing producing case exports nothing', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P2', versionId });
    const planId = plan.body.id as string;
    const gA = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'A' });
    const gB = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'B' });

    const producer = await request(app).post('/api/cases').send({ title: '失败的生产者', groupId, versionId });
    const consumer = await request(app).post('/api/cases').send({ title: '消费者', groupId, versionId });
    await request(app).put(`/api/plans/${planId}/groups/${gA.body.id}/cases`).send({ caseIds: [producer.body.id] });
    await request(app).put(`/api/plans/${planId}/groups/${gB.body.id}/cases`).send({ caseIds: [consumer.body.id] });

    execMock.mockReset();
    // The first (producing) case fails; the second one passes.
    execMock
      .mockResolvedValueOnce([{ order: 1, status: 'failed', durationMs: 1, error: 'boom' }])
      .mockResolvedValueOnce([]);

    const r = await request(app).post(`/api/plans/${planId}/run`);
    const detail = await waitRun(r.body.runId as string);
    expect(detail.failedCases).toBe(1);

    // The consumer got no plan variables.
    const ctx = execMock.mock.calls[1]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toBeUndefined();
  });
});
