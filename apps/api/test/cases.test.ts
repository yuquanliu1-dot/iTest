import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { stepsRoute } = await import('../src/routes/steps.js');
  const { attachmentsRoute } = await import('../src/routes/attachments.js');
  const { secretsRoute } = await import('../src/routes/secrets.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  app.use(express.raw({ type: 'application/octet-stream', limit: '60mb' }));
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  // Inject the seeded org manager identity (skipping real login; visibility judgment depends on the managerOrgPaths subtree).
  // helpers/auth depends on the src service chain (which loads the db client along the way), so it must be dynamically imported only after DATABASE_URL points at the test container.
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api/cases', casesRoute);
  app.use('/api/cases', stepsRoute);
  app.use('/api/cases', attachmentsRoute);
  app.use('/api/cases', secretsRoute);
  app.use(errorHandler);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('cases + steps', () => {
  it('POST /api/cases creates', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const r = await request(app).post('/api/cases').send({ title: '登录成功', priority: 'P1', groupId, versionId });
    expect(r.status).toBe(200);
    expect(r.body.title).toBe('登录成功');
  });

  it('GET /api/cases?projectId returns versionName per case', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await request(app).post('/api/cases').send({ title: '带版本', groupId, versionId });
    const r = await request(app).get(`/api/cases?projectId=${projectId}`);
    expect(r.status).toBe(200);
    const row = (r.body as Array<{ title: string; versionName: string | null }>).find((c) => c.title === '带版本');
    expect(row?.versionName).toBe('v0');
  });

  it('GET /api/cases filters by versionIds (single, multi, absent)', async () => {
    const { projectId, groupId, versionId: v0 } = await seedProject(pool);
    const v1 = (await pool.query(
      `INSERT INTO project_versions(project_id, name) VALUES ($1, 'v1') RETURNING id`,
      [projectId],
    )).rows[0]!.id as string;
    await request(app).post('/api/cases').send({ title: 'A-v0', groupId, versionId: v0 });
    await request(app).post('/api/cases').send({ title: 'B-v1', groupId, versionId: v1 });
    const titles = (body: Array<{ title: string }>) => body.map((c) => c.title).sort();

    const all = await request(app).get(`/api/cases?projectId=${projectId}`);
    expect(titles(all.body)).toEqual(['A-v0', 'B-v1']);

    const onlyV0 = await request(app).get(`/api/cases?projectId=${projectId}&versionIds=${v0}`);
    expect(titles(onlyV0.body)).toEqual(['A-v0']);

    const both = await request(app).get(`/api/cases?projectId=${projectId}&versionIds=${v0},${v1}`);
    expect(titles(both.body)).toEqual(['A-v0', 'B-v1']);
  });

  it('GET /api/cases/:id returns case with steps', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'X', groupId, versionId });
    const r = await request(app).get(`/api/cases/${c.body.id}`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.steps)).toBe(true);
    expect(r.body.steps).toEqual([]);
  });

  it('POST /api/cases/:id/steps appends', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'Y', groupId, versionId });
    const r = await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        { order: 1, source: 'agent', compiled: [{ kind: 'navigate', url: 'https://example.com/login' }] },
        { order: 2, source: 'agent', compiled: [{ kind: 'click', locator: [{ strategy: 'role', value: 'button[name="登录"]' }] }] },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(2);
  });

  it('POST /api/cases/:id/steps validates DSL', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'Z', groupId, versionId });
    const r = await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [{ order: 1, source: 'agent', action: { kind: 'click' } }],
    });
    expect(r.status).toBe(400);
  });

  it('PUT reorder rewrites order to 1..n', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'R', groupId, versionId });
    const appended = await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [1, 2, 3].map((order) => ({
        order,
        source: 'agent',
        compiled: [{ kind: 'navigate', url: `https://x.test/${order}` }],
      })),
    });
    const ids = appended.body.steps.map((s: { id: string }) => s.id) as string[];
    const reversed = [...ids].reverse();
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps/reorder`)
      .send({ stepIds: reversed });
    expect(r.status).toBe(200);
    expect(r.body.steps.map((s: { id: string }) => s.id)).toEqual(reversed);
    expect(r.body.steps.map((s: { order: number }) => s.order)).toEqual([1, 2, 3]);
  });

  it('PUT reorder rejects partial id list', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'P', groupId, versionId });
    const appended = await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [1, 2].map((order) => ({
        order,
        source: 'agent',
        compiled: [{ kind: 'navigate', url: 'https://x.test' }],
      })),
    });
    const ids = appended.body.steps.map((s: { id: string }) => s.id) as string[];
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps/reorder`)
      .send({ stepIds: [ids[0]] });
    expect(r.status).toBe(400);
  });

  it('DELETE step removes it and compacts order', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'D', groupId, versionId });
    const appended = await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [1, 2, 3].map((order) => ({
        order,
        source: 'agent',
        compiled: [{ kind: 'navigate', url: `https://x.test/${order}` }],
      })),
    });
    const ids = appended.body.steps.map((s: { id: string }) => s.id) as string[];
    const r = await request(app).delete(`/api/cases/${c.body.id}/steps/${ids[1]}`);
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.steps).toHaveLength(2);
    expect(detail.body.steps.map((s: { order: number }) => s.order)).toEqual([1, 2]);
  });

  it('DELETE unknown step returns 404', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'N', groupId, versionId });
    const r = await request(app).delete(`/api/cases/${c.body.id}/steps/00000000-0000-0000-0000-000000000000`);
    expect(r.status).toBe(404);
  });

  it('POST /api/cases rejects unknown groupId', async () => {
    const r = await request(app).post('/api/cases').send({
      title: 'X',
      groupId: '00000000-0000-0000-0000-000000000000',
    });
    expect(r.status).toBe(404);
  });

  it('GET /api/cases?groupId filters', async () => {
    const a = await seedProject(pool);
    const b = await seedProject(pool);
    await request(app).post('/api/cases').send({ title: 'in A', groupId: a.groupId, versionId: a.versionId });
    await request(app).post('/api/cases').send({ title: 'in B', groupId: b.groupId, versionId: b.versionId });
    const r = await request(app).get(`/api/cases?groupId=${a.groupId}`);
    expect(r.body).toHaveLength(1);
    expect(r.body[0].title).toBe('in A');
  });

  it('GET /api/cases?projectId filters across groups', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await request(app).post('/api/cases').send({ title: 'p1', groupId, versionId });
    const other = await seedProject(pool);
    await request(app).post('/api/cases').send({ title: 'p2', groupId: other.groupId, versionId: other.versionId });
    const r = await request(app).get(`/api/cases?projectId=${projectId}`);
    expect(r.body).toHaveLength(1);
    expect(r.body[0].title).toBe('p1');
  });

  it('GET /api/cases/:id resolves url by case url → default env web origin', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const e = await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true) RETURNING id`, [projectId]);
    await pool.query(`INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1,'web','默认 Web','{"name":"web","scheme":"https","host":"proj.test","port":443}', true)`, [e.rows[0]!.id]);
    const c1 = await request(app).post('/api/cases').send({ title: 'inherit', groupId, versionId });
    const d1 = await request(app).get(`/api/cases/${c1.body.id}`);
    expect(d1.body.resolvedUrl).toBe('https://proj.test');

    const c2 = await request(app).post('/api/cases').send({ title: 'own', groupId, versionId, url: 'https://case.test' });
    const d3 = await request(app).get(`/api/cases/${c2.body.id}`);
    expect(d3.body.resolvedUrl).toBe('https://case.test');

    const c3 = await request(app).post('/api/cases').send({ title: 'rel', groupId, versionId, url: '/admin' });
    const d4 = await request(app).get(`/api/cases/${c3.body.id}`);
    expect(d4.body.resolvedUrl).toBe('https://proj.test/admin');
  });

  it('PATCH /api/cases/:id moves case to another group', async () => {
    const a = await seedProject(pool);
    const g2 = (await pool.query(`INSERT INTO "groups"(project_id, name) VALUES ($1, '第二分组') RETURNING id`, [a.projectId])).rows[0]!.id as string;
    const c = await request(app).post('/api/cases').send({ title: 'move', groupId: a.groupId, versionId: a.versionId });
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ groupId: g2 });
    expect(r.status).toBe(200);
    expect(r.body.groupId).toBe(g2);
  });

  it('PATCH window_strategy=custom requires width/height', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'W', groupId, versionId });
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ windowStrategy: 'custom' });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/windowWidth/);
  });

  it('PATCH window_strategy=custom with width/height succeeds', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'W2', groupId, versionId });
    const r = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ windowStrategy: 'custom', windowWidth: 1024, windowHeight: 768 });
    expect(r.status).toBe(200);
    expect(r.body.windowStrategy).toBe('custom');
    expect(r.body.windowWidth).toBe(1024);
    expect(r.body.windowHeight).toBe(768);
  });

  it('PATCH incognito=true persists', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'W3', groupId, versionId });
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ incognito: true });
    expect(r.status).toBe(200);
    expect(r.body.incognito).toBe(true);
  });

  it('PATCH requirementNo sets and clears (nullable free text)', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'REQ', groupId, versionId });
    const set = await request(app).patch(`/api/cases/${c.body.id}`).send({ requirementNo: 'REQ-2024-001' });
    expect(set.status).toBe(200);
    expect(set.body.requirementNo).toBe('REQ-2024-001');
    const clear = await request(app).patch(`/api/cases/${c.body.id}`).send({ requirementNo: null });
    expect(clear.status).toBe(200);
    expect(clear.body.requirementNo).toBeNull();
  });

  it('PATCH description sets and clears (nullable)', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'DESC', groupId, versionId });
    const set = await request(app).patch(`/api/cases/${c.body.id}`).send({ description: '背景说明' });
    expect(set.status).toBe(200);
    expect(set.body.description).toBe('背景说明');
    const clear = await request(app).patch(`/api/cases/${c.body.id}`).send({ description: null });
    expect(clear.status).toBe(200);
    expect(clear.body.description).toBeNull();
  });

  it('PATCH url accepts relative path (same as create) and clears with null', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'U', groupId, versionId });
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ url: '/siemapp/siem/businessmgr/incidentmgr' });
    expect(r.status).toBe(200);
    expect(r.body.url).toBe('/siemapp/siem/businessmgr/incidentmgr');
    const clr = await request(app).patch(`/api/cases/${c.body.id}`).send({ url: null });
    expect(clr.status).toBe(200);
    expect(clr.body.url).toBeNull();
  });

  it('PUT /api/cases/:id/steps replaces all steps with name/delayMs', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'R', groupId, versionId });
    await request(app).post(`/api/cases/${c.body.id}/steps`).send({
      steps: [{ order: 1, source: 'agent', compiled: [{ kind: 'navigate', url: 'https://a.com' }] }],
    });
    const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        { compiled: [{ kind: 'click', locator: [{ strategy: 'text', value: 'Go' }] }], source: 'recorder', instruction: '点 Go', delayMs: 500 },
        { compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#x' }], value: 'v' }], source: 'manual' },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.steps).toHaveLength(2);
    expect(r.body.steps[0].order).toBe(1);
    expect(r.body.steps[0].instruction).toBe('点 Go');
    expect(r.body.steps[0].delayMs).toBe(500);
    const g = await request(app).get(`/api/cases/${c.body.id}`);
    expect(g.body.steps).toHaveLength(2);
  });

  it('PUT /api/cases/:id/steps allows empty array (clear all)', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'E', groupId, versionId });
    const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({ steps: [] });
    expect(r.status).toBe(200);
    expect(r.body.steps).toHaveLength(0);
  });

  it('PUT stores sensitive fill as ciphertext and never echoes plaintext', async () => {
    const { ensureKeyLoaded } = await import('../src/lib/secret-crypto.js');
    ensureKeyLoaded();
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'S', groupId, versionId });
    const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        {
          compiled: [{
            kind: 'fill',
            locator: [{ strategy: 'css', value: 'input[type=password]' }],
            value: 'super-secret',
            sensitive: true,
          }],
          source: 'manual',
        },
      ],
    });
    expect(r.status).toBe(200);
    const body = JSON.stringify(r.body);
    expect(body).not.toContain('super-secret');
    const got = await request(app).get(`/api/cases/${c.body.id}`);
    expect(JSON.stringify(got.body)).not.toContain('super-secret');
  });

  it('PUT rejects upload step with unknown fileId', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'U', groupId, versionId });
    const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        {
          compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: 'no-such' }],
          source: 'manual',
        },
      ],
    });
    expect(r.status).toBe(422);
  });

  it('PUT accepts upload step with valid fileId', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'U2', groupId, versionId });
    const buf = Buffer.from('file-body');
    const up = await request(app)
      .post(`/api/cases/${c.body.id}/attachments`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Filename', 'x.bin')
      .send(buf);
    const r = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        {
          compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: up.body.id }],
          source: 'manual',
        },
      ],
    });
    expect(r.status).toBe(200);
  });

  it('PUT rejects upload step referencing a fileId from another project', async () => {
    // Two separate projects → two separate groups/cases
    const { groupId: gA, versionId: vA } = await seedProject(pool);
    const cA = await request(app).post('/api/cases').send({ title: 'A', groupId: gA, versionId: vA });
    const { groupId: gB, versionId: vB } = await seedProject(pool);
    const cB = await request(app).post('/api/cases').send({ title: 'B', groupId: gB, versionId: vB });
    // Upload under case A
    const up = await request(app)
      .post(`/api/cases/${cA.body.id}/attachments`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Filename', 'a.txt')
      .send(Buffer.from('alpha'));
    const foreignFileId = up.body.id;
    // Try to bind that fileId to a step on case B (different project)
    const r = await request(app).put(`/api/cases/${cB.body.id}/steps`).send({
      steps: [
        {
          compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: foreignFileId }],
          source: 'manual',
        },
      ],
    });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe('upload_unknown_file');
  });

  it('PUT accepts upload step referencing a fileId from the same project but a different case', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const cA = await request(app).post('/api/cases').send({ title: 'A', groupId, versionId });
    const other = await pool.query(`INSERT INTO test_cases(group_id, title) VALUES ($1, 'Other') RETURNING id`, [groupId]);
    const caseB = other.rows[0]!.id as string;
    const up = await request(app)
      .post(`/api/cases/${cA.body.id}/attachments`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Filename', 'shared.txt')
      .send(Buffer.from('shared'));
    const r = await request(app).put(`/api/cases/${caseB}/steps`).send({
      steps: [
        {
          compiled: [{ kind: 'upload', locator: [{ strategy: 'css', value: 'input[type=file]' }], fileId: up.body.id }],
          source: 'manual',
        },
      ],
    });
    expect(r.status).toBe(200);
    // sanity: projectId is the same
    expect(projectId).toBeDefined();
  });

  it('GET /api/cases/:id/steps/secrets/:stepId returns plaintext for recorder token', async () => {
    process.env.RECORDER_TOKEN_SECRET = 'dev-secret-change-me';
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'SC', groupId, versionId });
    const put = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        {
          compiled: [{
            kind: 'fill',
            locator: [{ strategy: 'css', value: 'input[type=password]' }],
            value: 'open-sesame',
            sensitive: true,
          }],
          source: 'manual',
        },
      ],
    });
    const stepId = put.body.steps[0].id;
    const r = await request(app)
      .get(`/api/cases/${c.body.id}/steps/secrets/${stepId}`)
      .set('Authorization', 'Bearer dev-secret-change-me');
    expect(r.status).toBe(200);
    expect(r.body.value).toBe('open-sesame');
  });

  it('GET secrets without token returns 403', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'SN', groupId, versionId });
    const put = await request(app).put(`/api/cases/${c.body.id}/steps`).send({
      steps: [
        {
          compiled: [{
            kind: 'fill',
            locator: [{ strategy: 'css', value: '#x' }],
            value: 'v',
            sensitive: true,
          }],
          source: 'manual',
        },
      ],
    });
    const stepId = put.body.steps[0].id;
    const r = await request(app).get(`/api/cases/${c.body.id}/steps/secrets/${stepId}`);
    expect(r.status).toBe(403);
  });

  it('GET /api/cases backfills lastRun/lastRcaCategory and filters by ?lastRun= buckets', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const mkCase = async (title: string) =>
      (await request(app).post('/api/cases').send({ title, groupId, versionId })).body.id as string;
    const degradedId = await mkCase('降级通过');
    const failedId = await mkCase('失败带归因');
    const healedId = await mkCase('自愈通过');
    const passedId = await mkCase('正常通过');
    await mkCase('从未执行');

    // DISTINCT ON ordering probe: the degraded case first got an older failed report, then a newer passed+degraded
    // one — the latest must win (bucket degraded, not failed). Degraded+healed co-present → degraded precedence.
    await pool.query(
      `INSERT INTO reports(case_id, status, duration_ms, step_results, healed, degraded, created_at) VALUES
        ($1, 'failed', 100, '[{"status":"failed"}]'::jsonb, false, false, now() - interval '10 min'),
        ($1, 'passed', 100, '[{"status":"passed","degraded":true,"healed":true}]'::jsonb, true, true, now() - interval '5 min'),
        ($2, 'failed', 200, '[{"status":"failed"}]'::jsonb, false, false, now() - interval '5 min'),
        ($3, 'passed', 150, '[{"status":"passed","healed":true}]'::jsonb, true, false, now() - interval '5 min'),
        ($4, 'passed', 120, '[{"status":"passed"}]'::jsonb, false, false, now() - interval '5 min')`,
      [degradedId, failedId, healedId, passedId],
    );
    // Two plan runs carrying different RCA categories on the failed case — the newest (4 min ago) must win
    const plan = (await pool.query(
      `INSERT INTO execution_plans(project_id, name) VALUES ($1, '自愈种子计划') RETURNING id`,
      [projectId],
    )).rows[0]!.id as string;
    const olderRun = (await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy, started_at) VALUES ($1, $2, 'failed', 'run_all', now() - interval '10 min') RETURNING id`,
      [plan, projectId],
    )).rows[0]!.id as string;
    const newerRun = (await pool.query(
      `INSERT INTO plan_runs(plan_id, project_id, status, strategy, started_at) VALUES ($1, $2, 'failed', 'run_all', now() - interval '4 min') RETURNING id`,
      [plan, projectId],
    )).rows[0]!.id as string;
    await pool.query(
      `INSERT INTO plan_run_cases(plan_run_id, case_id, "order", status, step_kind, rca) VALUES
        ($1, $2, 1, 'failed', 'business', '{"category":"environment"}'::jsonb),
        ($3, $2, 1, 'failed', 'business', '{"category":"case_issue"}'::jsonb)`,
      [olderRun, failedId, newerRun],
    );

    const list = await request(app).get(`/api/cases?projectId=${projectId}`);
    expect(list.status).toBe(200);
    const byTitle = new Map((list.body as Array<{ id: string; title: string; lastRun: { reportId: string; status: string; healed: boolean; degraded: boolean; at: string } | null; lastRcaCategory: string | null }>).map((c) => [c.title, c]));
    expect(byTitle.get('降级通过')!.lastRun).toMatchObject({ status: 'passed', degraded: true, healed: true });
    expect(byTitle.get('降级通过')!.lastRcaCategory).toBeNull();
    expect(byTitle.get('失败带归因')!.lastRun).toMatchObject({ status: 'failed' });
    expect(byTitle.get('失败带归因')!.lastRcaCategory).toBe('case_issue');
    expect(byTitle.get('自愈通过')!.lastRun).toMatchObject({ status: 'passed', healed: true, degraded: false });
    expect(byTitle.get('正常通过')!.lastRun).toMatchObject({ status: 'passed', healed: false, degraded: false });
    expect(byTitle.get('从未执行')!.lastRun).toBeNull();

    const titlesOf = async (v: string) =>
      ((await request(app).get(`/api/cases?projectId=${projectId}&lastRun=${v}`)).body as Array<{ title: string }>).map((c) => c.title).sort();
    expect(await titlesOf('degraded')).toEqual(['降级通过']);
    expect(await titlesOf('failed')).toEqual(['失败带归因']);
    expect(await titlesOf('healed')).toEqual(['自愈通过']);
    expect(await titlesOf('passed')).toEqual(['正常通过']);
    expect(await titlesOf('degraded,failed')).toEqual(['失败带归因', '降级通过']);
  });
});

describe('case platform binding via environment objects', () => {
  /** Creates an environment in the project; the mobile / desktop objects live inside it. */
  async function seedEnv(projectId: string, name: string): Promise<string> {
    const row = await pool.query(
      `INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, $2, false) RETURNING id`,
      [projectId, name],
    );
    return row.rows[0]!.id as string;
  }

  async function seedMobileObject(envId: string, label: string): Promise<void> {
    await pool.query(
      `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default)
       VALUES ($1, 'mobile', $2, $3::jsonb, true)`,
      [envId, label, JSON.stringify({ os: 'ios', deviceRef: label })],
    );
  }

  async function seedDesktopObject(envId: string, label: string): Promise<void> {
    await pool.query(
      `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default)
       VALUES ($1, 'desktop', $2, $3::jsonb, true)`,
      [envId, label, JSON.stringify({ host: '10.0.0.1', port: 4311 })],
    );
  }

  it('rejects switching to mobile without a mobile object in the bound environment', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'no-mobile-env');
    const c = await request(app).post('/api/cases').send({ title: 'MOBILE-无对象', groupId, versionId });
    const bind = await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    expect(bind.status).toBe(200);
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ platform: 'mobile' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('mobile_config_required');
  });

  it('rejects switching to desktop without a desktop object in the bound environment', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'no-desktop-env');
    const c = await request(app).post('/api/cases').send({ title: 'DESKTOP-无对象', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ platform: 'desktop' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('desktop_config_required');
  });

  it('accepts switching to mobile when the bound environment has a mobile object', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'mobile-env');
    await seedMobileObject(envId, 'iPhone 15');
    const c = await request(app).post('/api/cases').send({ title: 'MOBILE-有对象', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    const r = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ platform: 'mobile', mobileServiceRef: 'iPhone 15' });
    expect(r.status).toBe(200);
    expect(r.body.platform).toBe('mobile');
    expect(r.body.mobileServiceRef).toBe('iPhone 15');
    // The ref persists on the case and reads back unchanged.
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.mobileServiceRef).toBe('iPhone 15');
  });

  it('clears mobileServiceRef and desktopServiceRef when switching to web', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'both-objects-env');
    await seedMobileObject(envId, 'iPhone 15');
    await seedDesktopObject(envId, 'relay-1');
    const c = await request(app).post('/api/cases').send({ title: 'WEB-清空', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    // Bind BOTH refs first: a "cleared" assertion only means something if the value was non-null before.
    const bound = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ mobileServiceRef: 'iPhone 15', desktopServiceRef: 'relay-1' });
    expect(bound.status).toBe(200);
    expect(bound.body.mobileServiceRef).toBe('iPhone 15');
    expect(bound.body.desktopServiceRef).toBe('relay-1');

    const back = await request(app).patch(`/api/cases/${c.body.id}`).send({ platform: 'web' });
    expect(back.status).toBe(200);
    expect(back.body.platform).toBe('web');
    expect(back.body.mobileServiceRef).toBeNull();
    expect(back.body.desktopServiceRef).toBeNull();
  });

  it('changing the environment clears a ref that is not re-supplied', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envA = await seedEnv(projectId, 'env-a');
    await seedMobileObject(envA, 'iPhone 15');
    const envB = await seedEnv(projectId, 'env-b'); // no mobile object
    const c = await request(app).post('/api/cases').send({ title: 'ENV-切换清引用', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envA });
    const bind = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ platform: 'mobile', mobileServiceRef: 'iPhone 15' });
    expect(bind.status).toBe(200);
    expect(bind.body.mobileServiceRef).toBe('iPhone 15');
    // Switching only the environment must not require envB to carry a mobile object (the platform is unchanged),
    // but the ref is not re-supplied → cleared (the label may not exist in the new environment).
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envB });
    expect(r.status).toBe(200);
    expect(r.body.defaultEnvId).toBe(envB);
    expect(r.body.mobileServiceRef).toBeNull();
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.mobileServiceRef).toBeNull();
  });

  it('changing the environment keeps a re-supplied valid ref', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envA = await seedEnv(projectId, 'env-a2');
    await seedMobileObject(envA, 'iPhone 15');
    const envB = await seedEnv(projectId, 'env-b2');
    await seedMobileObject(envB, 'Pixel 7');
    const c = await request(app).post('/api/cases').send({ title: 'ENV-切换带引用', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envA });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ platform: 'mobile', mobileServiceRef: 'iPhone 15' });
    const r = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ defaultEnvId: envB, mobileServiceRef: 'Pixel 7' });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.defaultEnvId).toBe(envB);
    expect(detail.body.mobileServiceRef).toBe('Pixel 7');
  });

  it('changing the environment clears a desktop ref that is not re-supplied', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envA = await seedEnv(projectId, 'env-a-desktop');
    await seedDesktopObject(envA, 'relay-1');
    const envB = await seedEnv(projectId, 'env-b-desktop'); // no desktop object
    const c = await request(app).post('/api/cases').send({ title: 'ENV-切换清桌面引用', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envA });
    const bind = await request(app).patch(`/api/cases/${c.body.id}`).send({ desktopServiceRef: 'relay-1' });
    expect(bind.status).toBe(200);
    expect(bind.body.desktopServiceRef).toBe('relay-1');
    const r = await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envB });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.defaultEnvId).toBe(envB);
    expect(detail.body.desktopServiceRef).toBeNull();
  });

  it('switching to desktop clears a stale mobile ref', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'switch-env');
    await seedMobileObject(envId, 'iPhone 15');
    await seedDesktopObject(envId, 'relay-1');
    const c = await request(app).post('/api/cases').send({ title: 'PLATFORM-清跨端引用', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    const bind = await request(app).patch(`/api/cases/${c.body.id}`).send({ mobileServiceRef: 'iPhone 15' });
    expect(bind.status).toBe(200);
    expect(bind.body.mobileServiceRef).toBe('iPhone 15');
    const sw = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ platform: 'desktop', desktopServiceRef: 'relay-1' });
    expect(sw.status).toBe(200);
    expect(sw.body.platform).toBe('desktop');
    expect(sw.body.mobileServiceRef).toBeNull();
    expect(sw.body.desktopServiceRef).toBe('relay-1');
  });

  it('rejects a supplied ref that does not exist in the bound environment', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'ref-check-env');
    await seedMobileObject(envId, 'iPhone 15');
    const c = await request(app).post('/api/cases').send({ title: 'REF-不存在', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    // No platform switch: the supplied label must still resolve in the bound environment.
    const plain = await request(app).patch(`/api/cases/${c.body.id}`).send({ mobileServiceRef: 'NO-SUCH-DEVICE' });
    expect(plain.status).toBe(400);
    expect(plain.body.error).toBe('mobile_config_required');
    const switched = await request(app)
      .patch(`/api/cases/${c.body.id}`)
      .send({ platform: 'mobile', mobileServiceRef: 'NO-SUCH-DEVICE' });
    expect(switched.status).toBe(400);
    expect(switched.body.error).toBe('mobile_config_required');
  });

  it('a re-supplied desktop ref must exist in the bound environment too', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    const envId = await seedEnv(projectId, 'desktop-ref-env');
    await seedDesktopObject(envId, 'relay-1');
    const c = await request(app).post('/api/cases').send({ title: 'DESKTOP-REF', groupId, versionId });
    await request(app).patch(`/api/cases/${c.body.id}`).send({ defaultEnvId: envId });
    const ok = await request(app).patch(`/api/cases/${c.body.id}`).send({ desktopServiceRef: 'relay-1' });
    expect(ok.status).toBe(200);
    expect(ok.body.desktopServiceRef).toBe('relay-1');
    const ghost = await request(app).patch(`/api/cases/${c.body.id}`).send({ desktopServiceRef: 'ghost' });
    expect(ghost.status).toBe(400);
    expect(ghost.body.error).toBe('desktop_config_required');
  });
});

describe('steps PUT migration', () => {
  it('upgrades legacy assertText on PUT, target=specifiedElement match=equals', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'M', groupId, versionId });
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps`)
      .send({
        steps: [
          {
            source: 'manual',
            compiled: [{
              kind: 'assertText',
              locator: [{ strategy: 'css', value: '.msg' }],
              equals: 'ok',
            }],
          },
        ],
      });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    const a = detail.body.steps[0].compiled[0];
    expect(a.target).toBe('specifiedElement');
    expect(a.match).toBe('equals');
    expect(a.intentLocator).toBeUndefined();
  });

  it('preserves explicit target/match on PUT', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'M2', groupId, versionId });
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps`)
      .send({
        steps: [
          {
            source: 'manual',
            compiled: [{
              kind: 'assertText',
              locator: [],
              target: 'page' as const,
              match: 'regex' as const,
              equals: '^ok',
            }],
          },
        ],
      });
    expect(r.status).toBe(200);
    const detail = await request(app).get(`/api/cases/${c.body.id}`);
    expect(detail.body.steps[0].compiled[0].target).toBe('page');
    expect(detail.body.steps[0].compiled[0].match).toBe('regex');
  });

  // Step-level assertion jsonb: PUT is the unified maintenance write entry (web edit/undo/drag/clipboard/recorder) —
  // historically the field was stripped by zod + absent from insert values, so every full replace silently wiped it.
  it('PUT accepts and persists step assertion (string→canonical, object passthrough, absent→null)', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'A1', groupId, versionId });
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps`)
      .send({
        steps: [
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/x' }], assertion: '  页面包含登录成功  ' },
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/y' }],
            assertion: { kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '已有断言' } },
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/z' }] },
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/w' }], assertion: '   ' },
        ],
      });
    expect(r.status).toBe(200);
    expect(r.body.steps[0].assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '页面包含登录成功' });
    expect(r.body.steps[1].assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '已有断言' });
    expect(r.body.steps[2].assertion).toBeNull();
    expect(r.body.steps[3].assertion).toBeNull();
    // Full-replace semantics: an edit that omits assertion means the user cleared it — persisted as null
    const r2 = await request(app)
      .put(`/api/cases/${c.body.id}/steps`)
      .send({ steps: [{ source: 'manual', compiled: [{ kind: 'navigate', url: '/x' }] }] });
    expect(r2.status).toBe(200);
    expect(r2.body.steps[0].assertion).toBeNull();
  });

  it('PUT assertion object gate: junk shapes and trivially-true equals collapse to null', async () => {
    const { groupId, versionId } = await seedProject(pool);
    const c = await request(app).post('/api/cases').send({ title: 'A2', groupId, versionId });
    const r = await request(app)
      .put(`/api/cases/${c.body.id}/steps`)
      .send({
        steps: [
          // junk object: dispatch only judges assertText — persisting it would display an assertion that never runs
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/x' }], assertion: { foo: 'bar' } },
          // foreign kind: same silent-no-op class
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/y' }], assertion: { kind: 'click', locator: [] } },
          // non-string equals → legacy rebuild would yield equals:'' ('page contains ""' is trivially true)
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/z' }], assertion: { kind: 'assertText', equals: 123 } },
          // legacy {kind:'assertText', text} migrates and survives
          { source: 'manual', compiled: [{ kind: 'navigate', url: '/w' }], assertion: { kind: 'assertText', text: '列表出现新行' } },
        ],
      });
    expect(r.status).toBe(200);
    expect(r.body.steps[0].assertion).toBeNull();
    expect(r.body.steps[1].assertion).toBeNull();
    expect(r.body.steps[2].assertion).toBeNull();
    expect(r.body.steps[3].assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '列表出现新行' });
  });
});
