import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject, seedProjectInOrg } from './helpers/db.js';

let pool: Pool;
let app: import('express').Express;
let projectId: string;
let groupId: string;
let versionId: string;
let userId: string;
let username: string;
let orgId: string;
let orgPath: string;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const seed = await seedProject(pool);
  projectId = seed.projectId;
  groupId = seed.groupId;
  versionId = seed.versionId;
  userId = seed.userId;
  username = seed.username;
  orgId = seed.orgId;
  orgPath = seed.orgPath;
  const { default: express } = await import('express');
  const { executionNodesRoute } = await import('../src/routes/executionNodes.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api', executionNodesRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

async function newCase(title: string): Promise<string> {
  const r = await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title) VALUES ($1, $2, $3) RETURNING id`,
    [groupId, versionId, title],
  );
  return r.rows[0]!.id as string;
}

describe('executionNodes.service', () => {
  it('createExecutionNode + listExecutionNodes roundtrip (token masked)', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createExecutionNode(projectId, {
      name: 'svc-1',
      host: '10.0.0.5',
      port: 9444,
      authToken: 'svc-secret',
    });
    expect(created.id).toBeTruthy();
    expect(created.name).toBe('svc-1');
    expect(created.authToken).toBe(TOKEN_MASK);
    expect(created.hasAuthToken).toBe(true);
    const list = await svc.listExecutionNodes(projectId);
    expect(list.find((n) => n.id === created.id)).toBeTruthy();
    // plaintext must not leak through the list either
    expect(JSON.stringify(list)).not.toContain('svc-secret');
  });

  it('createExecutionNode without a token → HttpError 400 missing_auth_token (token is mandatory)', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const e = await svc
      .createExecutionNode(projectId, { name: 'no-token', host: '10.0.0.6', port: 9444 })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(400);
    expect((e as { code?: string }).code).toBe('missing_auth_token');
  });

  it('createExecutionNode duplicate name → HttpError 409 name_conflict', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    await svc.createExecutionNode(projectId, { name: 'dup-node', host: '10.0.0.7', port: 9444, authToken: 'x' });
    const e = await svc
      .createExecutionNode(projectId, { name: 'dup-node', host: '10.0.0.8', port: 9445, authToken: 'x' })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(409);
    expect((e as { code?: string }).code).toBe('name_conflict');
  });

  it('submitting the masked placeholder as the token → HttpError 400 invalid_auth_token', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const e = await svc
      .createExecutionNode(projectId, { name: 'mask-literal', host: '10.0.0.9', port: 9444, authToken: TOKEN_MASK })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { code?: string }).code).toBe('invalid_auth_token');
  });

  it('updateExecutionNode updates fields + advances updatedAt; empty token keeps the stored ciphertext', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const created = await svc.createExecutionNode(projectId, {
      name: 'upd-node',
      host: '10.0.0.10',
      port: 9444,
      authToken: 'first-secret',
    });
    const before = await pool.query(`SELECT auth_token FROM execution_nodes WHERE id = $1`, [created.id]);
    await new Promise((r) => setTimeout(r, 5));
    const updated = await svc.updateExecutionNode(created.id, {
      name: 'upd-node-renamed',
      host: '10.0.0.11',
      port: 9445,
      authToken: '',
      enabled: false,
    });
    expect(updated.name).toBe('upd-node-renamed');
    expect(updated.host).toBe('10.0.0.11');
    expect(updated.port).toBe(9445);
    expect(updated.enabled).toBe(false);
    expect(updated.hasAuthToken).toBe(true);
    expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    const after = await pool.query(`SELECT auth_token FROM execution_nodes WHERE id = $1`, [created.id]);
    expect(JSON.stringify(after.rows[0]?.auth_token)).toBe(JSON.stringify(before.rows[0]?.auth_token));
  });

  it('updateExecutionNode on missing id → HttpError 404', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const e = await svc
      .updateExecutionNode('00000000-0000-0000-0000-000000000000', { name: 'x', host: 'h', port: 1, authToken: 't' })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(404);
  });

  it('deleteExecutionNode + getExecutionNode returns null; delete missing → HttpError 404', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const created = await svc.createExecutionNode(projectId, {
      name: 'del-node',
      host: '10.0.0.12',
      port: 9444,
      authToken: 'x',
    });
    await svc.deleteExecutionNode(created.id);
    expect(await svc.getExecutionNode(created.id)).toBeNull();
    const e = await svc
      .deleteExecutionNode('00000000-0000-0000-0000-000000000000')
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(404);
  });

  it('FK set null: deleting a node nulls test_cases.desktop_node_id', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const node = await svc.createExecutionNode(projectId, {
      name: 'fk-node',
      host: '10.0.0.13',
      port: 9444,
      authToken: 'x',
    });
    const caseId = await newCase('fk-desktop-bound');
    await pool.query(`UPDATE test_cases SET platform='desktop', desktop_node_id=$1 WHERE id=$2`, [node.id, caseId]);
    const before = await pool.query(`SELECT desktop_node_id FROM test_cases WHERE id = $1`, [caseId]);
    expect(before.rows[0]?.desktop_node_id).toBe(node.id);

    await svc.deleteExecutionNode(node.id);

    const after = await pool.query(`SELECT desktop_node_id, platform FROM test_cases WHERE id = $1`, [caseId]);
    expect(after.rows[0]?.desktop_node_id).toBeNull();
    // platform stays desktop: binding loss is visible, not silently reverted to web
    expect(after.rows[0]?.platform).toBe('desktop');
  });

  it('executionNodeUsage counts bound desktop cases', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const node = await svc.createExecutionNode(projectId, {
      name: 'usage-node',
      host: '10.0.0.14',
      port: 9444,
      authToken: 'x',
    });
    const caseId = await newCase('usage-bound');
    await pool.query(`UPDATE test_cases SET desktop_node_id=$1 WHERE id=$2`, [node.id, caseId]);
    const usage = await svc.executionNodeUsage(node.id);
    expect(usage.caseCount).toBe(1);
  });

  it('resolveExecutionNode returns the decrypted token; corrupted ciphertext → 500 node_auth_token_decrypt_failed', async () => {
    const svc = await import('../src/services/executionNodes.service.js');
    const created = await svc.createExecutionNode(projectId, {
      name: 'resolve-node',
      host: '10.0.0.15',
      port: 9444,
      authToken: 'resolve-plaintext',
    });
    const resolved = await svc.resolveExecutionNode(created.id);
    expect(resolved?.host).toBe('10.0.0.15');
    expect(resolved?.port).toBe(9444);
    expect(resolved?.authToken).toBe('resolve-plaintext');

    const doomed = await svc.createExecutionNode(projectId, {
      name: 'corrupt-node',
      host: '10.0.0.16',
      port: 9444,
      authToken: 'fine-secret',
    });
    await pool.query(`UPDATE execution_nodes SET auth_token = $1 WHERE id = $2`, [
      JSON.stringify({ c: 'bm90LXJlYWw=', i: 'bm90LXJlYWw=', t: 'bm90LXJlYWw=' }),
      doomed.id,
    ]);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    const e = await svc.resolveExecutionNode(doomed.id).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(500);
    expect((e as { code?: string }).code).toBe('node_auth_token_decrypt_failed');
  });
});

describe('executionNodes routes', () => {
  it('POST creates and returns the row with the token masked', async () => {
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const r = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'route-node', host: '192.168.1.50', port: 9444, authToken: 'route-secret' });
    expect(r.status).toBe(200);
    expect(r.body.id).toBeTruthy();
    expect(r.body.name).toBe('route-node');
    expect(r.body.host).toBe('192.168.1.50');
    expect(r.body.port).toBe(9444);
    expect(r.body.authToken).toBe(TOKEN_MASK);
    expect(r.body.hasAuthToken).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('route-secret');
  });

  it('GET list + GET detail', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'route-list-node', host: '10.1.1.1', port: 9444, authToken: 'x' });
    const list = await request(app).get(`/api/projects/${projectId}/execution-nodes`);
    expect(list.status).toBe(200);
    expect(list.body.find((n: { id: string }) => n.id === created.body.id)).toBeTruthy();
    const detail = await request(app).get(`/api/projects/${projectId}/execution-nodes/${created.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(created.body.id);
  });

  it('PUT updates fields', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'route-put-node', host: '10.1.1.2', port: 9444, authToken: 'x' });
    const r = await request(app)
      .put(`/api/projects/${projectId}/execution-nodes/${created.body.id}`)
      .send({ name: 'route-put-node-2', host: '10.1.1.3', port: 9445, authToken: '', enabled: false });
    expect(r.status).toBe(200);
    expect(r.body.name).toBe('route-put-node-2');
    expect(r.body.host).toBe('10.1.1.3');
    expect(r.body.port).toBe(9445);
    expect(r.body.enabled).toBe(false);
    expect(r.body.hasAuthToken).toBe(true);
  });

  it('DELETE returns { ok: true }, GET detail then 404', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'route-del-node', host: '10.1.1.4', port: 9444, authToken: 'x' });
    const del = await request(app).delete(`/api/projects/${projectId}/execution-nodes/${created.body.id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    const gone = await request(app).get(`/api/projects/${projectId}/execution-nodes/${created.body.id}`);
    expect(gone.status).toBe(404);
  });

  it('cross-project isolation: GET via foreign project URL → 404', async () => {
    const otherId = await seedProjectInOrg(pool, orgId, '别家-EN');
    const created = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'iso-node', host: '10.1.1.5', port: 9444, authToken: 'x' });
    const r = await request(app).get(`/api/projects/${otherId}/execution-nodes/${created.body.id}`);
    expect(r.status).toBe(404);
  });

  it('POST with missing name → 400 (zod)', async () => {
    const r = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: '', host: '10.1.1.6', port: 9444, authToken: 'x' });
    expect(r.status).toBe(400);
  });

  it('POST with out-of-range port → 400 (zod)', async () => {
    const r = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name: 'bad-port', host: '10.1.1.7', port: 70000, authToken: 'x' });
    expect(r.status).toBe(400);
  });
});

describe('case desktop node binding', () => {
  async function newNode(name: string): Promise<string> {
    const r = await request(app)
      .post(`/api/projects/${projectId}/execution-nodes`)
      .send({ name, host: '10.2.0.1', port: 9444, authToken: 'bind-secret' });
    return r.body.id as string;
  }

  it('PATCH with platform=desktop + valid node → 200', async () => {
    const nodeId = await newNode('bind-node-1');
    const caseId = await newCase('desktop-bind');
    const r = await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({ platform: 'desktop', desktopNodeId: nodeId });
    expect(r.status).toBe(200);
    expect(r.body.platform).toBe('desktop');
    expect(r.body.desktopNodeId).toBe(nodeId);
  });

  it('PATCH platform=desktop without desktopNodeId → 400 desktop_config_required', async () => {
    const caseId = await newCase('desktop-missing-node');
    const r = await request(app).patch(`/api/cases/${caseId}`).send({ platform: 'desktop' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('desktop_config_required');
  });

  it('PATCH platform=web nulls desktop fields', async () => {
    const nodeId = await newNode('bind-node-2');
    const caseId = await newCase('desktop-then-web');
    await request(app).patch(`/api/cases/${caseId}`).send({ platform: 'desktop', desktopNodeId: nodeId });
    const r = await request(app).patch(`/api/cases/${caseId}`).send({ platform: 'web' });
    expect(r.status).toBe(200);
    expect(r.body.platform).toBe('web');
    expect(r.body.desktopNodeId).toBeNull();
  });

  it('PATCH desktopNodeId from another project → 400 execution_node_project_mismatch', async () => {
    const otherId = await seedProjectInOrg(pool, orgId, '别家-ENBIND');
    const otherNode = await pool.query(
      `INSERT INTO execution_nodes(project_id, name, host, port, auth_token) VALUES ($1, '外案节点', '10.9.9.9', 9444, $2::jsonb) RETURNING id`,
      [otherId, JSON.stringify({ c: 'bm90LXJlYWw=', i: 'bm90LXJlYWw=', t: 'bm90LXJlYWw=' })],
    );
    const caseId = await newCase('cross-project-node-bind');
    const r = await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({ platform: 'desktop', desktopNodeId: otherNode.rows[0]!.id });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('execution_node_project_mismatch');
  });
});
