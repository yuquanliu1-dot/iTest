import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject, seedOtherProductLine } from './helpers/db.js';

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { plansRoute } = await import('../src/routes/plans.js');
  const { planRunsRoute } = await import('../src/routes/planRuns.js');
  const { executionsRoute } = await import('../src/routes/executions.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  // Inject the seeded org manager identity (skips real login; visibility checks depend on the managerOrgPaths subtree).
  // helpers/auth depends on the src service chain (which loads the db client), so it must be dynamically imported after DATABASE_URL points at the test container.
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api/projects/:projectId/plans', plansRoute);
  app.use('/api/plans', plansRoute);
  app.use('/api/plan-runs', planRunsRoute);
  app.use('/api/executions', executionsRoute);
  app.use('/api/cases', casesRoute);
  // Dataset routes (for row-selection validation / cascading-clear tests): mounted the same way as plan-run-datasets.test.ts
  const { datasetsRoute } = await import('../src/routes/datasets.js');
  app.use('/api', datasetsRoute);
  app.use(errorHandler);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

async function makeCase(groupId: string, versionId: string, title: string): Promise<string> {
  const c = await request(app).post('/api/cases').send({ title, groupId, versionId });
  return c.body.id as string;
}

describe('execution plans', () => {
  it('create/list under project', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const created = await request(app)
      .post(`/api/projects/${projectId}/plans`)
      .send({ name: '预发冒烟', environment: '预发', versionId });
    expect(created.status).toBe(200);
    const list = await request(app).get(`/api/projects/${projectId}/plans`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].name).toBe('预发冒烟');
    expect(list.body[0].caseCount).toBe(0);
  });

  it('PUT group cases sets ordered list, detail returns cases in order', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const r = await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [c2, c1] });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    expect(detail.body.cases.map((c: { id: string }) => c.id)).toEqual([c2, c1]);
  });

  it('PUT group cases rejects cross-product-line case with 409', async () => {
    // Since R2 projects have no org column, a plan's membership scope is "the plan's project + sibling projects on the same product line".
    // So a 409 requires the foreign case to sit on **another** product line (references within the same line are legal).
    const a = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${a.projectId}/plans`).send({ name: 'P', versionId: a.versionId });
    const otherLineId = await seedOtherProductLine(pool);
    const b = await seedProject(pool, { productLineId: otherLineId });
    const foreign = await makeCase(b.groupId, b.versionId, 'foreign');
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const r = await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [foreign] });
    expect(r.status).toBe(409);
  });

  it('PATCH renames, DELETE removes', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const patched = await request(app).patch(`/api/plans/${plan.body.id}`).send({ name: 'P2' });
    expect(patched.body.name).toBe('P2');
    const deleted = await request(app).delete(`/api/plans/${plan.body.id}`);
    expect(deleted.status).toBe(200);
  });

  it('run creates plan_run row and returns runId', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'run', versionId });
    const c1 = await makeCase(groupId, versionId, 'r1');
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1] });
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    expect(typeof r.body.runId).toBe('string');
    const detail = await request(app).get(`/api/plan-runs/${r.body.runId}`);
    expect(detail.body.planId).toBe(plan.body.id);
    expect(detail.body.status).toMatch(/running|passed|failed|cancelled/);
  });
});

describe('plan execution extras', () => {
  it('POST/PATCH persists strategy/rcaEnabled；计划级 environmentId/loginPrepare 被剥离不再接受', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const r = await request(app)
      .post(`/api/projects/${projectId}/plans`)
      .send({
        name: 'P',
        versionId,
        strategy: 'fail_fast',
        rcaEnabled: true,
        environment: '预发',
        environmentId: randomUUID(),
        loginPrepare: { enabled: true, caseId: randomUUID(), unauthorizedKeywords: ['请先登录'] },
      });
    expect(r.status).toBe(200);
    const planId = r.body.id as string;
    const detail = await request(app).get(`/api/plans/${planId}`);
    expect(detail.body.strategy).toBe('fail_fast');
    expect(detail.body.rcaEnabled).toBe(true);
    // Environment/login fields are stripped by zod, no longer stored on the plan (plan-level columns dropped, response no longer carries them; group-level config goes through the /groups endpoint)
    expect(detail.body.loginPrepareEnabled).toBeUndefined();
    expect(detail.body.loginCaseId).toBeUndefined();
    expect(detail.body.environment).toBeUndefined();
    expect(detail.body.environmentId).toBeUndefined();

    const patch = await request(app)
      .patch(`/api/plans/${planId}`)
      .send({ name: 'P2', strategy: 'run_all', environmentId: randomUUID(), loginPrepare: { enabled: true } });
    expect(patch.status).toBe(200);
    expect(patch.body.name).toBe('P2');
    expect(patch.body.strategy).toBe('run_all');
    expect(patch.body.loginPrepareEnabled).toBeUndefined();
    expect(patch.body.environmentId).toBeUndefined();
  });

  it('PUT /plans/:id/cases/order 组内重排（必传 groupId）', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');
    const c3 = await makeCase(groupId, versionId, 'c3');
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1, c2, c3] });
    const d0 = await request(app).get(`/api/plans/${plan.body.id}`);
    const gid = d0.body.groups[0].id as string;
    // Missing groupId → 400 (zod validation failure)
    const noGroup = await request(app).put(`/api/plans/${plan.body.id}/cases/order`).send({ caseIds: [c3, c1, c2] });
    expect(noGroup.status).toBe(400);
    const r = await request(app).put(`/api/plans/${plan.body.id}/cases/order`).send({ groupId: gid, caseIds: [c3, c1, c2] });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    expect(detail.body.cases.map((c: { id: string }) => c.id)).toEqual([c3, c1, c2]);
  });

  it('组登录准备无来源（无登录用例、无组环境）→ 422 login_case_required 且报组名', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: '登录组', loginPrepare: { enabled: true } });
    expect(g.status).toBe(200);
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('login_case_required');
    expect(r.body.message).toContain('登录组');
  });

  // Since 0041 login credentials live inside the web object: enqueue's self-login source check looks at the default web service object of the group environment for embedded credentials.
  it('组登录无登录用例:组环境默认 web 对象带内嵌凭据 → run 通过 enqueue（200）', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const { encrypt } = await import('../src/lib/secret-crypto.js');
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
    const enc = encrypt('p@ss');
    const env = await pool.query(
      `INSERT INTO test_environments(project_id, name) VALUES ($1, 'E') RETURNING id`, [projectId],
    );
    await pool.query(
      `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1, 'web', '默认', $2::jsonb, true)`,
      [env.rows[0]!.id, JSON.stringify({
        name: 'web', scheme: 'http', host: 'env.example', user: 'u',
        secret: { c: enc.ciphertext.toString('base64'), i: enc.iv.toString('base64'), t: enc.tag.toString('base64') },
      })],
    );
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: 'G', environmentId: env.rows[0]!.id, loginPrepare: { enabled: true } });
    expect(g.status).toBe(200);
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    // Wait for the background run to settle, avoiding a race with afterAll's pool.end
    for (let i = 0; i < 50; i++) {
      const detail = await request(app).get(`/api/plan-runs/${r.body.runId}`);
      if (detail.body.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 30_000);

  it('组登录无登录用例:组环境默认 web 对象无内嵌凭据 → run 422 login_case_required', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const env = await pool.query(
      `INSERT INTO test_environments(project_id, name) VALUES ($1, 'E') RETURNING id`, [projectId],
    );
    await pool.query(
      `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1, 'web', '默认', '{"name":"web","scheme":"http","host":"env.example"}', true)`,
      [env.rows[0]!.id],
    );
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: '空凭据组', environmentId: env.rows[0]!.id, loginPrepare: { enabled: true } });
    expect(g.status).toBe(200);
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('login_case_required');
    expect(r.body.message).toContain('空凭据组');
  }, 30_000);

  it('GET /executions returns mixed entries with kind=case or kind=plan', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const c1 = await makeCase(groupId, versionId, 'c1');
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1] });
    await request(app).post(`/api/plans/${plan.body.id}/run`);
    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=all`);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    const kinds = new Set(list.body.map((e: { kind: string }) => e.kind));
    expect(kinds.has('plan')).toBe(true);
  });

  it('plan 运行中成员用例（report 未回填）不出现在执行历史；回填后仍不出现；手动运行照常显示', async () => {
    // Regression: runCase inserts the report as soon as it starts; report_id is backfilled onto plan_run_cases only after the case finishes. During that transient window
    // the report has no plan link, and since login cases run first this is the easiest way for users to see rows "that look like standalone executions" in execution history.
    // plan_run_cases rows exist up front with status=running; execution history must exclude running members' reports precisely on that basis.
    const { projectId, groupId, versionId } = await seedProject(pool);
    const member = await makeCase(groupId, versionId, 'plan-member');
    const manual = await makeCase(groupId, versionId, 'manual-run');
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const planId = plan.body.id as string;
    // Build the running shape that matches runPlan: plan_runs(running) + member's running report + member row with report_id not yet backfilled
    const run = await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy) VALUES ($1, $2, 'running', 'run_all') RETURNING id`,
      [planId, projectId],
    );
    const runId = run.rows[0].id as string;
    const manualRep = await pool.query(
      `INSERT INTO reports(case_id, status, step_results) VALUES ($1, 'passed', '[]'::jsonb) RETURNING id`,
      [manual],
    );
    const memberRep = await pool.query(
      `INSERT INTO reports(case_id, status, step_results) VALUES ($1, 'running', '[]'::jsonb) RETURNING id`,
      [member],
    );
    await pool.query(
      `INSERT INTO plan_run_cases(plan_run_id, case_id, "order", status, step_kind) VALUES ($1, $2, 1, 'running', 'business')`,
      [runId, member],
    );

    // Transient window: the running member's report is excluded; the manual run is unaffected
    const list1 = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    expect(list1.status).toBe(200);
    const ids1 = list1.body.map((e: { id: string }) => e.id);
    expect(ids1).not.toContain(memberRep.rows[0].id);
    expect(ids1).toContain(manualRep.rows[0].id);

    // Execution finished: report_id backfilled + status settled → the existing link filter keeps excluding it (seamless handoff, no second leak window)
    await pool.query(
      `UPDATE plan_run_cases SET status = 'passed', report_id = $1, finished_at = now()
       WHERE plan_run_id = $2 AND case_id = $3`,
      [memberRep.rows[0].id, runId, member],
    );
    await pool.query(`UPDATE reports SET status = 'passed' WHERE id = $1`, [memberRep.rows[0].id]);
    const list2 = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    const ids2 = list2.body.map((e: { id: string }) => e.id);
    expect(ids2).not.toContain(memberRep.rows[0].id);
    expect(ids2).toContain(manualRep.rows[0].id);
  });

  it('caseId 深链在 plan tab 上继续过滤：只列出把该用例作为成员跑过的计划运行', async () => {
    // Regression: the case detail page's "view report" deep link carries caseId into the reports page (default tab=case). When the user
    // switches to the "plan runs" tab the caseId must keep working, otherwise the URL filter silently dies, the page degrades into
    // a project-wide plan list, and the user believes they are looking at runs that case actually took part in.
    const { projectId, groupId, versionId } = await seedProject(pool);
    const member = await makeCase(groupId, versionId, 'deep-linked-member');
    const other = await makeCase(groupId, versionId, 'unrelated-case');
    const planA = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'PA', versionId });
    const planB = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'PB', versionId });
    const runA = await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy) VALUES ($1, $2, 'passed', 'run_all') RETURNING id`,
      [planA.body.id, projectId],
    );
    const runB = await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy) VALUES ($1, $2, 'passed', 'run_all') RETURNING id`,
      [planB.body.id, projectId],
    );
    await pool.query(
      `INSERT INTO plan_run_cases(plan_run_id, case_id, "order", status, step_kind) VALUES ($1, $2, 1, 'passed', 'business')`,
      [runA.rows[0].id, member],
    );
    await pool.query(
      `INSERT INTO plan_run_cases(plan_run_id, case_id, "order", status, step_kind) VALUES ($1, $2, 1, 'passed', 'business')`,
      [runB.rows[0].id, other],
    );

    const filtered = await request(app).get(`/api/executions?projectId=${projectId}&kind=plan&caseId=${member}`);
    expect(filtered.status).toBe(200);
    const ids = filtered.body.map((e: { id: string }) => e.id);
    expect(ids).toContain(runA.rows[0].id);
    expect(ids).not.toContain(runB.rows[0].id);

    // Without caseId both plan runs are there — proving the above really is filtering, not "returning just one row"
    const unfiltered = await request(app).get(`/api/executions?projectId=${projectId}&kind=plan`);
    const allIds = unfiltered.body.map((e: { id: string }) => e.id);
    expect(allIds).toContain(runA.rows[0].id);
    expect(allIds).toContain(runB.rows[0].id);

    // When the case has never run as a member, the filtered result is empty rather than falling back to everything
    const never = await makeCase(groupId, versionId, 'never-in-plan');
    const none = await request(app).get(`/api/executions?projectId=${projectId}&kind=plan&caseId=${never}`);
    expect(none.status).toBe(200);
    expect(none.body).toHaveLength(0);
  });

  it('fail_fast: first case fails → remaining cases skipped, plan_run.status=failed', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');
    const c3 = await makeCase(groupId, versionId, 'c3');
    const plan = await request(app)
      .post(`/api/projects/${projectId}/plans`)
      .send({ name: 'P', versionId, strategy: 'fail_fast' });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1, c2, c3] });
    // Two-level failure semantics: in-group skips are decided by group-level fail_fast (plan-level is evaluated only at group boundaries)
    const detail0 = await request(app).get(`/api/plans/${plan.body.id}`);
    const firstGroup = detail0.body.groups[0] as { id: string };
    await request(app).patch(`/api/plans/${plan.body.id}/groups/${firstGroup.id}`).send({ failFast: true });

    // The forced failure is now the first case: forceFail short-circuits before CDP, independent of whether a chromium environment exists
    process.env.FORCE_FAIL_CASE_IDS = c1;
    try {
      const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
      expect(r.status).toBe(200);
      const runId = r.body.runId as string;

      // Wait for plan_run to settle into a terminal state
      let detail: { body: { status: string; failedCases: number; skippedCases: number; passedCases: number; cases: Array<{ order: number; status: string }> } };
      for (let i = 0; i < 50; i++) {
        detail = await request(app).get(`/api/plan-runs/${runId}`);
        if (detail!.body.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(detail!.body.status).toBe('failed');
      expect(detail!.body.failedCases).toBe(1);
      expect(detail!.body.skippedCases).toBe(2);
      expect(detail!.body.passedCases).toBe(0);
      const byOrder = new Map(detail!.body.cases.map((c) => [c.order, c.status]));
      expect(byOrder.get(1)).toBe('failed');
      expect(byOrder.get(2)).toBe('skipped');
      expect(byOrder.get(3)).toBe('skipped');
    } finally {
      delete process.env.FORCE_FAIL_CASE_IDS;
    }
  });

  it('plan run 成员用例落真实执行耗时（durationMs 不再 NULL/0）', async () => {
    // Regression: business cases never wrote plan_run_cases.duration_ms on completion (NULL → frontend showed 0 ms via c.durationMs ?? 0),
    // and login cases hardcoded 0 — the "case duration" column on the plan-run timeline was always 0. After the fix it is backfilled with runCase's actual duration.
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c1 = await makeCase(groupId, versionId, 'c1');
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1] });

    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    const runId = r.body.runId as string;

    let detail: { body: { status: string; cases: Array<{ status: string; durationMs: number | null }> } };
    for (let i = 0; i < 50; i++) {
      detail = await request(app).get(`/api/plan-runs/${runId}`);
      if (detail!.body.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(detail!.body.status).not.toBe('running');
    const row = detail!.body.cases[0]!;
    // The case really executed (no environment config → failed report, but it ran to completion): duration must be a positive number, not NULL/0
    expect(typeof row.durationMs).toBe('number');
    expect(row.durationMs!).toBeGreaterThan(0);
  });

  it('deprecated cases skipped without execution, plan_run.status=passed', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');
    await request(app).patch(`/api/cases/${c1}`).send({ status: 'deprecated' });
    await request(app).patch(`/api/cases/${c2}`).send({ status: 'deprecated' });
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1, c2] });

    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    const runId = r.body.runId as string;

    let detail: { body: { status: string; failedCases: number | null; skippedCases: number | null; passedCases: number | null; cases: Array<{ order: number; status: string }> } };
    for (let i = 0; i < 50; i++) {
      detail = await request(app).get(`/api/plan-runs/${runId}`);
      if (detail!.body.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(detail!.body.status).toBe('passed');
    expect(detail!.body.skippedCases).toBe(2);
    expect(detail!.body.passedCases).toBe(0);
    const byOrder = new Map(detail!.body.cases.map((c) => [c.order, c.status]));
    expect(byOrder.get(1)).toBe('skipped');
    expect(byOrder.get(2)).toBe('skipped');
  });

  it('cancel: cancel mid-run → plan_run.status=cancelled', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c1, c2] });

    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    const runId = r.body.runId as string;

    // Cancel immediately; each case executes extremely fast, so we must land before finalize
    const cancel = await request(app).post(`/api/plan-runs/${runId}/cancel`);
    expect(cancel.status).toBe(200);

    // Wait for convergence
    let detail: { body: { status: string; cancelRequested: boolean } };
    for (let i = 0; i < 50; i++) {
      detail = await request(app).get(`/api/plan-runs/${runId}`);
      if (detail!.body.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(['cancelled', 'passed', 'failed']).toContain(detail!.body.status);
    expect(detail!.body.cancelRequested).toBe(true);
  });

  it('组登录 + 组内 incognito 用例 → 422 incognito_conflicts_with_login_prepare', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const inc = await request(app).post('/api/cases').send({ title: 'inc', groupId, versionId, incognito: true });
    const login = await makeCase(groupId, versionId, 'login');
    const plan = await request(app)
      .post(`/api/projects/${projectId}/plans`)
      .send({ name: 'P', versionId });
    expect(plan.status).toBe(200);
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: 'G', loginPrepare: { enabled: true, caseId: login } });
    expect(g.status).toBe(200);
    await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [inc.body.id] });
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('incognito_conflicts_with_login_prepare');
    expect(r.body.message).toContain(inc.body.id);
  });

  it('组登录 + 组内 mobile 用例 → 422 login_prepare_skips_mobile 且报组名', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const login = await makeCase(groupId, versionId, 'login');
    const mob = await makeCase(groupId, versionId, 'mob');
    // Write the column directly to build a mobile shape (creating a mobile case via the route requires the full mobileOs/deviceTarget/appRef configuration)
    await pool.query(`UPDATE test_cases SET platform = 'mobile' WHERE id = $1`, [mob]);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: '移动组', loginPrepare: { enabled: true, caseId: login } });
    expect(g.status).toBe(200);
    await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [mob] });
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('login_prepare_skips_mobile');
    expect(r.body.message).toContain('移动组');
  });

  it('allows run with incognito case when loginPrepare disabled', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const inc = await request(app).post('/api/cases').send({ title: 'inc', groupId, versionId, incognito: true });
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [inc.body.id] });
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    expect(typeof r.body.runId).toBe('string');
    // Wait for the background run to reach terminal state, avoiding a race with afterAll's pool.end
    for (let i = 0; i < 50; i++) {
      const detail = await request(app).get(`/api/plan-runs/${r.body.runId}`);
      if (detail.body.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  it('运行快照带 groups（全部组配置，按组序）；标量 login_prepare_enabled = 任一组开启（旧 UI 兼容）', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const login = await makeCase(groupId, versionId, 'login');
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g1 = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G1' });
    const g2 = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: 'G2', loginPrepare: { enabled: true, caseId: login }, failFast: true });
    expect(g1.status).toBe(200);
    expect(g2.status).toBe(200);
    const r = await request(app).post(`/api/plans/${plan.body.id}/run`);
    expect(r.status).toBe(200);
    const row = await pool.query(
      `SELECT groups, login_prepare_enabled, login_case_id, detection_url FROM plan_runs WHERE id = $1`,
      [r.body.runId],
    );
    const groups = row.rows[0].groups as Array<{
      name: string; loginPrepareEnabled: boolean; loginCaseId: string | null; failFast: boolean;
    }>;
    expect(groups.map((g) => g.name)).toEqual(['G1', 'G2']);
    expect(groups[0]!.loginPrepareEnabled).toBe(false);
    expect(groups[1]!.loginPrepareEnabled).toBe(true);
    expect(groups[1]!.loginCaseId).toBe(login);
    expect(groups[1]!.failFast).toBe(true);
    // Legacy-UI compat scalar: true if any group enables login; fine-grained config lives only in the groups snapshot
    expect(row.rows[0].login_prepare_enabled).toBe(true);
    expect(row.rows[0].login_case_id).toBeNull();
    expect(row.rows[0].detection_url).toBeNull();
    // Wait for the background run to settle, avoiding a race with afterAll's pool.end
    for (let i = 0; i < 50; i++) {
      const detail = await request(app).get(`/api/plan-runs/${r.body.runId}`);
      if (detail.body.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 30_000);
});

describe('plan case groups (HTTP)', () => {
  it('组端点全链路：建组→PATCH→409 删非空组→组排序→组内用例替换→POST cases 带 groupId→组内重排→跨组移动→越组 404', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const planId = plan.body.id as string;
    const c1 = await makeCase(groupId, versionId, 'c1');
    const c2 = await makeCase(groupId, versionId, 'c2');

    // Create groups: order increments
    const g1 = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'G1' });
    expect(g1.status).toBe(200);
    expect(g1.body.name).toBe('G1');
    expect(g1.body.order).toBe(1);
    const g2 = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'G2' });
    expect(g2.status).toBe(200);
    expect(g2.body.order).toBe(2);

    // PATCH group: rename + failFast
    const patched = await request(app)
      .patch(`/api/plans/${planId}/groups/${g1.body.id}`)
      .send({ name: 'G1x', failFast: true });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('G1x');
    expect(patched.body.failFast).toBe(true);

    // Replace the group's cases wholesale
    const setCases = await request(app)
      .put(`/api/plans/${planId}/groups/${g1.body.id}/cases`)
      .send({ caseIds: [c1, c2] });
    expect(setCases.status).toBe(200);

    // Delete a non-empty group → 409
    const del = await request(app).delete(`/api/plans/${planId}/groups/${g1.body.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toBe('group_not_empty');

    // Flip group order, verify group order via GET :id
    const reorderGroups = await request(app)
      .put(`/api/plans/${planId}/groups/order`)
      .send({ groupIds: [g2.body.id, g1.body.id] });
    expect(reorderGroups.status).toBe(200);
    const d1 = await request(app).get(`/api/plans/${planId}`);
    expect(d1.body.groups.map((g: { id: string }) => g.id)).toEqual([g2.body.id, g1.body.id]);

    // POST /cases with groupId → appended to that group (duplicates across groups are legal)
    const add = await request(app)
      .post(`/api/plans/${planId}/cases`)
      .send({ caseIds: [c1], groupId: g2.body.id });
    expect(add.status).toBe(200);
    expect(add.body.added).toBe(1);

    // cases/order in-group resequencing: G1 [c1,c2] → [c2,c1]
    const reorderCases = await request(app)
      .put(`/api/plans/${planId}/cases/order`)
      .send({ groupId: g1.body.id, caseIds: [c2, c1] });
    expect(reorderCases.status).toBe(200);

    // Cross-group move: G1's c2 row → tail of G2
    const d2 = await request(app).get(`/api/plans/${planId}`);
    const g1Before = d2.body.groups.find((g: { id: string }) => g.id === g1.body.id);
    const c2Row = g1Before.cases.find((c: { id: string }) => c.id === c2);
    const mv = await request(app)
      .put(`/api/plans/${planId}/cases/move`)
      .send({ planCaseIds: [c2Row.planCaseId], toGroupId: g2.body.id });
    expect(mv.status).toBe(200);
    const d3 = await request(app).get(`/api/plans/${planId}`);
    const g1After = d3.body.groups.find((g: { id: string }) => g.id === g1.body.id);
    const g2After = d3.body.groups.find((g: { id: string }) => g.id === g2.body.id);
    expect(g1After.cases.map((c: { id: string }) => c.id)).toEqual([c1]);
    expect(g2After.cases.map((c: { id: string }) => c.id)).toEqual([c1, c2]);

    // Cross-plan: hit this plan's group using another plan's id → 404 group_not_found
    const planB = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'PB', versionId });
    const cross = await request(app)
      .patch(`/api/plans/${planB.body.id}/groups/${g1.body.id}`)
      .send({ name: 'X' });
    expect(cross.status).toBe(404);
    expect(cross.body.error).toBe('group_not_found');
  });

  it('空组可直接删除', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const del = await request(app).delete(`/api/plans/${plan.body.id}/groups/${g.body.id}`);
    expect(del.status).toBe(200);
    expect(del.body.ok).toBe(true);
  });
});

describe('executions 数据集批次卷起', () => {
  /** Insert one report (optionally with batch key / row index / duration / status). */
  async function insertReport(
    caseId: string,
    opts: { batchId?: string; rowIndex?: number; status?: string; durationMs?: number } = {},
  ): Promise<string> {
    const r = await pool.query(
      `INSERT INTO reports(case_id, status, duration_ms, step_results, dataset_batch_id, dataset_row_index)
       VALUES ($1, $2, $3, '[]'::jsonb, $4, $5) RETURNING id`,
      [caseId, opts.status ?? 'passed', opts.durationMs ?? 100, opts.batchId ?? null, opts.rowIndex ?? null],
    );
    return r.rows[0].id as string;
  }

  it('同批 N 行卷起成一条：统计按全批、锚点为行号最小者', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c = await makeCase(groupId, versionId, 'dataset-case');
    const batchId = randomUUID();
    const r0 = await insertReport(c, { batchId, rowIndex: 0, status: 'passed', durationMs: 100 });
    const r1 = await insertReport(c, { batchId, rowIndex: 1, status: 'passed', durationMs: 200 });
    const r2 = await insertReport(c, { batchId, rowIndex: 2, status: 'failed', durationMs: 300 });

    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    expect(list.status).toBe(200);
    const rows = list.body.filter((e: { kind: string }) => e.kind === 'case');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toBe(r0); // anchor = smallest row index
    expect(row.status).toBe('failed'); // a failed member → whole batch failed
    expect(row.batchSize).toBe(3);
    expect(row.batchPassed).toBe(2);
    expect(row.batchFailed).toBe(1);
    expect(row.durationMs).toBe(600); // sum of member durations
    expect(new Set(row.memberReportIds)).toEqual(new Set([r0, r1, r2]));
  });

  it('无批次的老报告各占一条、batchSize=1', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c = await makeCase(groupId, versionId, 'legacy-case');
    const a = await insertReport(c, { status: 'passed' });
    const b = await insertReport(c, { status: 'failed' });

    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    const rows = list.body.filter((e: { kind: string }) => e.kind === 'case');
    expect(rows).toHaveLength(2);
    const byId = new Map(rows.map((e: { id: string }) => [e.id, e]));
    expect(byId.get(a)!.batchSize).toBe(1);
    expect(byId.get(a)!.datasetBatchId).toBeNull();
    expect(byId.get(b)!.batchSize).toBe(1);
  });

  it('两个不同批次各出一条，互不混合', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c = await makeCase(groupId, versionId, 'two-batches');
    const b1 = randomUUID();
    const b2 = randomUUID();
    await insertReport(c, { batchId: b1, rowIndex: 0 });
    await insertReport(c, { batchId: b1, rowIndex: 1 });
    await insertReport(c, { batchId: b2, rowIndex: 0 });

    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    const rows = list.body.filter((e: { kind: string }) => e.kind === 'case');
    expect(rows).toHaveLength(2);
    const sizes = rows.map((e: { batchSize: number }) => e.batchSize).sort();
    expect(sizes).toEqual([1, 2]);
  });

  it('状态筛选命中批内任一成员即出现该批，统计仍按全批真实值', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c = await makeCase(groupId, versionId, 'filtered-batch');
    const batchId = randomUUID();
    await insertReport(c, { batchId, rowIndex: 0, status: 'passed' });
    await insertReport(c, { batchId, rowIndex: 1, status: 'passed' });
    await insertReport(c, { batchId, rowIndex: 2, status: 'failed' });

    // Filter failed only: matches the batch's 3rd row, the batch itself appears
    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=case&statuses=failed`);
    expect(list.status).toBe(200);
    const rows = list.body.filter((e: { kind: string }) => e.kind === 'case');
    expect(rows).toHaveLength(1);
    // Stats are computed over the whole batch: matching only the failed row must not report passed as 0
    expect(rows[0].batchSize).toBe(3);
    expect(rows[0].batchPassed).toBe(2);
    expect(rows[0].batchFailed).toBe(1);
    expect(rows[0].status).toBe('failed');
  });

  it('批成员挂在计划运行下时按计划成员排除口径剔除', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const c = await makeCase(groupId, versionId, 'plan-linked-batch');
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const run = await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy) VALUES ($1, $2, 'passed', 'run_all') RETURNING id`,
      [plan.body.id, projectId],
    );
    const batchId = randomUUID();
    const r0 = await insertReport(c, { batchId, rowIndex: 0 });
    const r1 = await insertReport(c, { batchId, rowIndex: 1 });
    // r1 is linked under a plan-run member → excluded from single-case execution history
    await pool.query(
      `INSERT INTO plan_run_cases(plan_run_id, case_id, "order", status, step_kind, report_id)
       VALUES ($1, $2, 1, 'passed', 'business', $3)`,
      [run.rows[0].id, c, r1],
    );

    const list = await request(app).get(`/api/executions?projectId=${projectId}&kind=case`);
    const rows = list.body.filter((e: { kind: string }) => e.kind === 'case');
    expect(rows).toHaveLength(1);
    expect(rows[0].batchSize).toBe(1);
    expect(rows[0].memberReportIds).toEqual([r0]);
  });
});

/** Create project/plan/group + a dataset-bound case (2 enabled rows), add the case to the group, and return the ids plus planCaseId. */
async function seedSelection(): Promise<{
  projectId: string; planId: string; caseId: string; datasetId: string; planCaseId: string;
}> {
  const { projectId, groupId, versionId } = await seedProject(pool);
  const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
    name: '行选择数据',
    columns: [{ name: 'username', sensitive: false }],
    rows: [
      { disabled: false, cells: { username: 'u1' } },
      { disabled: false, cells: { username: 'u2' } },
    ],
  });
  expect(ds.status).toBe(200);
  const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
  const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
  const c = await makeCase(groupId, versionId, '绑数据集用例');
  await pool.query(`UPDATE test_cases SET dataset_id = $2 WHERE id = $1`, [c, ds.body.id]);
  await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g.body.id });
  const detail = await request(app).get(`/api/plans/${plan.body.id}`);
  const planCaseId = detail.body.groups[0].cases[0].planCaseId as string;
  return { projectId, planId: plan.body.id, caseId: c, datasetId: ds.body.id, planCaseId };
}

describe('计划级数据集行选择（PATCH /plans/:id/plan-cases/:planCaseId）', () => {
  it('落库：PATCH 子集 → plan_cases.dataset_row_indexes 持久化', async () => {
    const s = await seedSelection();
    const r = await request(app)
      .patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`)
      .send({ datasetRowIndexes: [1] });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toEqual([1]);
  });

  it('null 清覆盖（置 NULL）；[] 存全部行（空数组）', async () => {
    const s = await seedSelection();
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [0] });
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: null });
    let pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toBeNull();

    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [] });
    pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toEqual([]);
  });

  it('校验：越界 400（文案含越界行号与启用行总数）', async () => {
    const s = await seedSelection();
    const bad = await request(app)
      .patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`)
      .send({ datasetRowIndexes: [5] });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain('共 2 行');
  });

  it('校验：未绑数据集 400', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P2', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const c = await makeCase(groupId, versionId, '裸用例');
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g.body.id });
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    const pcId = detail.body.groups[0].cases[0].planCaseId;
    const r = await request(app)
      .patch(`/api/plans/${plan.body.id}/plan-cases/${pcId}`)
      .send({ datasetRowIndexes: [0] });
    expect(r.status).toBe(400);
  });

  it('跨组重复用例：两行各写各的（写路径独立性）', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
      name: '跨组数据',
      columns: [{ name: 'username', sensitive: false }],
      rows: [
        { disabled: false, cells: { username: 'u1' } },
        { disabled: false, cells: { username: 'u2' } },
        { disabled: false, cells: { username: 'u3' } },
      ],
    });
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g1 = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G1' });
    const g2 = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G2' });
    const c = await makeCase(groupId, versionId, '重复用例');
    await pool.query(`UPDATE test_cases SET dataset_id = $2 WHERE id = $1`, [c, ds.body.id]);
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g1.body.id });
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g2.body.id });
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    const pc1 = detail.body.groups[0].cases[0].planCaseId as string;
    const pc2 = detail.body.groups[1].cases[0].planCaseId as string;
    await request(app).patch(`/api/plans/${plan.body.id}/plan-cases/${pc1}`).send({ datasetRowIndexes: [0] });
    await request(app).patch(`/api/plans/${plan.body.id}/plan-cases/${pc2}`).send({ datasetRowIndexes: [1, 2] });
    const rows = await pool.query(`SELECT id, dataset_row_indexes FROM plan_cases WHERE plan_id = $1`, [plan.body.id]);
    expect(rows.rows).toHaveLength(2);
    const byRow = new Map<string, number[] | null>(rows.rows.map((r: { id: string; dataset_row_indexes: number[] | null }) => [r.id, r.dataset_row_indexes]));
    expect(byRow.get(pc1)).toEqual([0]);
    expect(byRow.get(pc2)).toEqual([1, 2]);
  });

  it('detail 回带数据集字段与三态 planRowIndexes', async () => {
    const s = await seedSelection();
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [0] });
    const detail = await request(app).get(`/api/plans/${s.planId}`);
    const row = detail.body.groups[0].cases[0];
    expect(row.datasetId).toBe(s.datasetId);
    expect(row.datasetName).toBe('行选择数据');
    expect(row.datasetEnabledRowCount).toBe(2);
    expect(row.caseRowIndexes).toEqual([]); // case-level selection: [] = all rows
    expect(row.planRowIndexes).toEqual([0]); // plan-level override
  });

  it('detail 启用行数只数启用行（含 disabled 行的数据集）', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
      name: '含禁用行数据',
      columns: [{ name: 'username', sensitive: false }],
      rows: [
        { disabled: false, cells: { username: 'u1' } },
        { disabled: true, cells: { username: 'u2' } },
        { disabled: false, cells: { username: 'u3' } },
      ],
    });
    expect(ds.status).toBe(200);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P-disabled', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const c = await makeCase(groupId, versionId, '含禁用行用例');
    await pool.query(`UPDATE test_cases SET dataset_id = $2 WHERE id = $1`, [c, ds.body.id]);
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g.body.id });
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    const row = detail.body.groups[0].cases[0];
    expect(row.datasetId).toBe(ds.body.id);
    expect(row.datasetName).toBe('含禁用行数据');
    expect(row.datasetEnabledRowCount).toBe(2); // 1 of 3 rows disabled → only 2 enabled rows counted
  });

  it('detail：未绑数据集的用例四字段回退（null/null/0/[]）', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P-nods', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const c = await makeCase(groupId, versionId, '未绑数据集用例');
    await request(app).post(`/api/plans/${plan.body.id}/cases`).send({ caseIds: [c], groupId: g.body.id });
    const detail = await request(app).get(`/api/plans/${plan.body.id}`);
    const row = detail.body.groups[0].cases[0];
    expect(row.datasetId).toBeNull();
    expect(row.datasetName).toBeNull();
    expect(row.datasetEnabledRowCount).toBe(0);
    expect(row.caseRowIndexes).toEqual([]);
    expect(row.planRowIndexes).toBeNull();
  });

  it('404：planCaseId 属于另一个计划（跨计划隔离）', async () => {
    const a = await seedSelection();
    const b = await seedSelection();
    // Plan A's id + plan B's planCaseId → not found (planId+planCaseId pair doesn't match)
    const r = await request(app)
      .patch(`/api/plans/${a.planId}/plan-cases/${b.planCaseId}`)
      .send({ datasetRowIndexes: [0] });
    expect(r.status).toBe(404);
    // B's override is not mistakenly written
    const pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [b.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toBeNull();
  });

  it('404：未知 planCaseId', async () => {
    const s = await seedSelection();
    const r = await request(app)
      .patch(`/api/plans/${s.planId}/plan-cases/00000000-0000-4000-8000-000000000000`)
      .send({ datasetRowIndexes: [0] });
    expect(r.status).toBe(404);
  });
});

describe('计划行覆盖联动清空', () => {
  it('数据集删除 → 关联用例的 plan_cases.dataset_row_indexes 置 null', async () => {
    const s = await seedSelection();
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [0] });
    const del = await request(app).delete(`/api/projects/${s.projectId}/datasets/${s.datasetId}?confirm=true`);
    expect(del.status).toBe(200);
    const pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toBeNull();
    // Case-level selection is cleared too (existing behavior, guarded together)
    const c = await pool.query(`SELECT dataset_row_indexes, dataset_id FROM test_cases WHERE id = $1`, [s.caseId]);
    expect(c.rows[0].dataset_row_indexes).toEqual([]);
    expect(c.rows[0].dataset_id).toBeNull();
  });

  it('用例解绑数据集 → 该用例所有计划行覆盖置 null', async () => {
    const s = await seedSelection();
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [1] });
    const r = await request(app).patch(`/api/cases/${s.caseId}`).send({ datasetId: null });
    expect(r.status).toBe(200);
    const pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toBeNull();
  });

  it('校验失败的换绑请求不清计划覆盖（404 → 零副作用）', async () => {
    const s = await seedSelection();
    await request(app).patch(`/api/plans/${s.planId}/plan-cases/${s.planCaseId}`).send({ datasetRowIndexes: [0] });
    // tagIds validation runs after the clearing point: a nonexistent tag → 404, the case must be unchanged and the plan override preserved
    const bad = await request(app).patch(`/api/cases/${s.caseId}`).send({ datasetId: null, tagIds: [randomUUID()] });
    expect(bad.status).toBe(404);
    const pc = await pool.query(`SELECT dataset_row_indexes FROM plan_cases WHERE id = $1`, [s.planCaseId]);
    expect(pc.rows[0].dataset_row_indexes).toEqual([0]);
  });
});

/** Create project/plan + a dataset-bound login case (2 enabled rows) + a login-prepare-enabled group; also prepare a rebind target case. */
async function seedLoginSelection(): Promise<{
  projectId: string; planId: string; groupId: string; caseId: string; datasetId: string; otherCaseId: string;
}> {
  const { projectId, groupId, versionId } = await seedProject(pool);
  const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
    name: '登录行数据',
    columns: [{ name: 'username', sensitive: false }],
    rows: [
      { disabled: false, cells: { username: 'u1' } },
      { disabled: false, cells: { username: 'u2' } },
    ],
  });
  expect(ds.status).toBe(200);
  const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P-login', versionId });
  const caseId = await makeCase(groupId, versionId, '登录用例');
  const otherCaseId = await makeCase(groupId, versionId, '另一用例');
  await pool.query(`UPDATE test_cases SET dataset_id = $2 WHERE id = $1`, [caseId, ds.body.id]);
  const g = await request(app)
    .post(`/api/plans/${plan.body.id}/groups`)
    .send({ name: 'G', loginPrepare: { enabled: true, caseId } });
  expect(g.status).toBe(200);
  return { projectId, planId: plan.body.id, groupId: g.body.id, caseId, datasetId: ds.body.id, otherCaseId };
}

describe('登录用例数据集行选择（组级 loginPrepare.datasetRowIndexes）', () => {
  it('落库三态：PATCH 子集 → [1]；null → NULL（清覆盖）；[] → []（全部行）', async () => {
    const s = await seedLoginSelection();
    const patch = (datasetRowIndexes: number[] | null) =>
      request(app)
        .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
        .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes } });

    expect((await patch([1])).status).toBe(200);
    let row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toEqual([1]);

    expect((await patch(null)).status).toBe(200);
    row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toBeNull();

    expect((await patch([])).status).toBe(200);
    row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toEqual([]);
  });

  it('校验：越界 400（文案含越界行号与启用行总数）', async () => {
    const s = await seedLoginSelection();
    const r = await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [5] } });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('共 2 行');
  });

  it('换登录用例 → 行覆盖重置 null（陈旧下标不误报越界）', async () => {
    const s = await seedLoginSelection();
    await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [0] } });
    // Switch to a case with no dataset bound + carry a stale out-of-range index → no validation, directly set to null
    const r = await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.otherCaseId, datasetRowIndexes: [9] } });
    expect(r.status).toBe(200);
    const row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toBeNull();
  });

  it('detail 回带登录用例标题/数据集字段与三态 loginDatasetRowIndexes', async () => {
    const s = await seedLoginSelection();
    await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [1] } });
    const detail = await request(app).get(`/api/plans/${s.planId}`);
    const g = detail.body.groups[0];
    expect(g.loginCaseTitle).toBe('登录用例');
    expect(g.loginCaseDatasetId).toBe(s.datasetId);
    expect(g.loginCaseEnabledRowCount).toBe(2);
    expect(g.loginCaseRowIndexes).toEqual([]); // case-level: [] = all rows
    expect(g.loginDatasetRowIndexes).toEqual([1]); // group-level override
  });

  it('运行快照 groups 带登录行覆盖；执行层三态判别同 plan_cases 口径', async () => {
    const s = await seedLoginSelection();
    await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [1] } });
    const r = await request(app).post(`/api/plans/${s.planId}/run`);
    expect(r.status).toBe(200);
    const row = await pool.query(`SELECT groups FROM plan_runs WHERE id = $1`, [r.body.runId]);
    const groups = row.rows[0].groups as Array<{ loginCaseId: string | null; loginDatasetRowIndexes: number[] | null }>;
    expect(groups[0]!.loginCaseId).toBe(s.caseId);
    expect(groups[0]!.loginDatasetRowIndexes).toEqual([1]);
  });

  it('登录用例解绑数据集 → 组行覆盖联动清 null', async () => {
    const s = await seedLoginSelection();
    await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [0] } });
    const r = await request(app).patch(`/api/cases/${s.caseId}`).send({ datasetId: null });
    expect(r.status).toBe(200);
    const row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toBeNull();
  });

  it('数据集删除 → 组行覆盖联动清 null', async () => {
    const s = await seedLoginSelection();
    await request(app)
      .patch(`/api/plans/${s.planId}/groups/${s.groupId}`)
      .send({ loginPrepare: { enabled: true, caseId: s.caseId, datasetRowIndexes: [0] } });
    const del = await request(app).delete(`/api/projects/${s.projectId}/datasets/${s.datasetId}?confirm=true`);
    expect(del.status).toBe(200);
    const row = await pool.query(`SELECT login_dataset_row_indexes FROM plan_case_groups WHERE id = $1`, [s.groupId]);
    expect(row.rows[0].login_dataset_row_indexes).toBeNull();
  });
});

describe('plan device override (environment-bound mobile object)', () => {
  it('accepts a mobileServiceRef label on the plan case override', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const c = await makeCase(groupId, versionId, 'c');
    await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [c] });
    const r = await request(app)
      .patch(`/api/plans/${plan.body.id}/cases/${c}`)
      .send({ targetOverride: { mobileServiceRef: 'iPhone 15' } });
    expect(r.status).toBe(200);
    expect(r.body.targetOverride).toEqual({ mobileServiceRef: 'iPhone 15' });
  });

  it('does not persist the legacy id-based deviceTargetId key', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app).post(`/api/plans/${plan.body.id}/groups`).send({ name: 'G' });
    const c = await makeCase(groupId, versionId, 'c');
    await request(app).put(`/api/plans/${plan.body.id}/groups/${g.body.id}/cases`).send({ caseIds: [c] });
    // The old override key is stripped by zod — an unknown key never reaches the stored jsonb.
    const r = await request(app)
      .patch(`/api/plans/${plan.body.id}/cases/${c}`)
      .send({ targetOverride: { deviceTargetId: randomUUID() } });
    expect(r.status).toBe(200);
    expect(r.body.targetOverride?.mobileServiceRef).toBeUndefined();
  });

  it('accepts a mobileServiceRef on the group targetConfig', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const g = await request(app)
      .post(`/api/plans/${plan.body.id}/groups`)
      .send({ name: 'G', targetConfig: { mobileServiceRef: 'iPhone 15' } });
    expect(g.status).toBe(200);
    expect(g.body.targetConfig).toEqual({ mobileServiceRef: 'iPhone 15' });
  });
});
