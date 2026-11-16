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
  const { deviceTargetsRoute } = await import('../src/routes/deviceTargets.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api', deviceTargetsRoute);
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

describe('deviceTargets.service', () => {
  it('createDeviceTarget + listDeviceTargets roundtrip', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createDeviceTarget(projectId, {
      name: 'svc-1',
      mobileOs: 'ios',
      deviceRef: 'iPhone 17 Pro',
    });
    expect(created.id).toBeTruthy();
    expect(created.name).toBe('svc-1');
    const list = await svc.listDeviceTargets(projectId);
    expect(list.find((t) => t.id === created.id)).toBeTruthy();
  });

  it('createDeviceTarget duplicate name → HttpError 409 name_conflict', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    await svc.createDeviceTarget(projectId, { name: 'dup-name', mobileOs: 'android', deviceRef: 'Pixel 9' });
    const e = await svc
      .createDeviceTarget(projectId, { name: 'dup-name', mobileOs: 'android', deviceRef: 'Pixel 9' })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(409);
    expect((e as { code?: string }).code).toBe('name_conflict');
  });

  it('updateDeviceTarget updates fields + advances updatedAt', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createDeviceTarget(projectId, {
      name: 'upd-1',
      mobileOs: 'ios',
      deviceRef: 'iPhone 15',
    });
    // wait a tick so updatedAt differs
    await new Promise((r) => setTimeout(r, 5));
    const updated = await svc.updateDeviceTarget(created.id, {
      name: 'upd-1-renamed',
      mobileOs: 'android',
      deviceRef: 'Pixel 8',
    });
    expect(updated.name).toBe('upd-1-renamed');
    expect(updated.mobileOs).toBe('android');
    expect(updated.deviceRef).toBe('Pixel 8');
    expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  it('updateDeviceTarget on missing id → HttpError 404', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const e = await svc
      .updateDeviceTarget('00000000-0000-0000-0000-000000000000', { name: 'x', mobileOs: 'ios', deviceRef: 'y' })
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(404);
  });

  it('deleteDeviceTarget + getDeviceTarget returns null', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createDeviceTarget(projectId, {
      name: 'del-1',
      mobileOs: 'ios',
      deviceRef: 'iPhone 17 Pro',
    });
    await svc.deleteDeviceTarget(created.id);
    expect(await svc.getDeviceTarget(created.id)).toBeNull();
  });

  it('deleteDeviceTarget on missing id → HttpError 404', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const e = await svc
      .deleteDeviceTarget('00000000-0000-0000-0000-000000000000')
      .catch((err: unknown) => err);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(404);
  });

  it('FK cascade: deleting a device target nulls test_cases.mobile_device_target_id', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const target = await svc.createDeviceTarget(projectId, {
      name: 'fk-target',
      mobileOs: 'ios',
      deviceRef: 'iPhone 17 Pro',
    });
    const caseId = await newCase('fk-bound');
    await pool.query(
      `UPDATE test_cases SET platform='mobile', mobile_os='ios', mobile_device_target_id=$1, app_ref=$2 WHERE id=$3`,
      [target.id, JSON.stringify({ bundleId: 'com.example.app' }), caseId],
    );
    // sanity check
    const before = await pool.query(`SELECT mobile_device_target_id FROM test_cases WHERE id = $1`, [caseId]);
    expect(before.rows[0].mobile_device_target_id).toBe(target.id);

    await svc.deleteDeviceTarget(target.id);

    const after = await pool.query(`SELECT mobile_device_target_id FROM test_cases WHERE id = $1`, [caseId]);
    expect(after.rows[0].mobile_device_target_id).toBeNull();
  });
});

describe('deviceTargets routes', () => {
  it('POST creates and returns the row', async () => {
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-1', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    expect(r.status).toBe(200);
    expect(r.body.id).toBeTruthy();
    expect(r.body.name).toBe('route-1');
    expect(r.body.mobileOs).toBe('ios');
  });

  it('POST duplicate name → 409', async () => {
    await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-dup', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-dup', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('name_conflict');
  });

  it('GET list returns rows', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-list', mobileOs: 'android', deviceRef: 'Pixel 9' });
    const r = await request(app).get(`/api/projects/${projectId}/device-targets`);
    expect(r.status).toBe(200);
    expect(r.body.find((t: { id: string }) => t.id === created.body.id)).toBeTruthy();
  });

  it('GET 详情 returns single row', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-detail', mobileOs: 'ios', deviceRef: 'iPhone 16' });
    const r = await request(app).get(`/api/projects/${projectId}/device-targets/${created.body.id}`);
    expect(r.status).toBe(200);
    expect(r.body.id).toBe(created.body.id);
    expect(r.body.deviceRef).toBe('iPhone 16');
  });

  it('PUT updates fields', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-put', mobileOs: 'ios', deviceRef: 'iPhone 14' });
    const r = await request(app)
      .put(`/api/projects/${projectId}/device-targets/${created.body.id}`)
      .send({ name: 'route-put', mobileOs: 'android', deviceRef: 'Pixel 7' });
    expect(r.status).toBe(200);
    expect(r.body.mobileOs).toBe('android');
    expect(r.body.deviceRef).toBe('Pixel 7');
  });

  it('DELETE returns { ok: true }, GET 详情 then 404', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'route-del', mobileOs: 'ios', deviceRef: 'iPhone 15' });
    const del = await request(app).delete(`/api/projects/${projectId}/device-targets/${created.body.id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    const gone = await request(app).get(`/api/projects/${projectId}/device-targets/${created.body.id}`);
    expect(gone.status).toBe(404);
  });

  it('cross-project isolation: GET via foreign project URL → 404', async () => {
    const otherId = await seedProjectInOrg(pool, orgId, '别家-DT');
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'iso-target', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    const r = await request(app).get(`/api/projects/${otherId}/device-targets/${created.body.id}`);
    expect(r.status).toBe(404);
  });

  it('POST with missing name → 400 (zod)', async () => {
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: '', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    expect(r.status).toBe(400);
  });

  it('POST with invalid mobileOs → 400 (zod)', async () => {
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name: 'bad-os', mobileOs: 'symbian', deviceRef: 'whatever' });
    expect(r.status).toBe(400);
  });
});

describe('case mobile target binding', () => {
  async function newTarget(name: string): Promise<string> {
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({ name, mobileOs: 'ios', deviceRef: 'iPhone 17 Pro' });
    return r.body.id as string;
  }

  it('PATCH with platform=mobile + valid fields → 200', async () => {
    const targetId = await newTarget('bind-1');
    const caseId = await newCase('mobile-bind');
    const r = await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({
        platform: 'mobile',
        mobileOs: 'ios',
        mobileDeviceTargetId: targetId,
        appRef: { bundleId: 'com.example.app' },
      });
    expect(r.status).toBe(200);
    expect(r.body.platform).toBe('mobile');
    expect(r.body.mobileOs).toBe('ios');
    expect(r.body.mobileDeviceTargetId).toBe(targetId);
    expect(r.body.appRef).toEqual({ bundleId: 'com.example.app' });
  });

  it('PATCH platform=mobile but missing appRef → 400 mobile_config_required', async () => {
    const targetId = await newTarget('bind-2');
    const caseId = await newCase('mobile-missing-appref');
    const r = await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({ platform: 'mobile', mobileOs: 'ios', mobileDeviceTargetId: targetId });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('mobile_config_required');
  });

  it('PATCH platform=web nulls mobile fields', async () => {
    const targetId = await newTarget('bind-3');
    const caseId = await newCase('mobile-then-web');
    // set mobile first
    await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({
        platform: 'mobile',
        mobileOs: 'ios',
        mobileDeviceTargetId: targetId,
        appRef: { bundleId: 'com.example.app' },
      });
    // flip to web
    const r = await request(app).patch(`/api/cases/${caseId}`).send({ platform: 'web' });
    expect(r.status).toBe(200);
    expect(r.body.platform).toBe('web');
    expect(r.body.mobileOs).toBeNull();
    expect(r.body.mobileDeviceTargetId).toBeNull();
    expect(r.body.appRef).toBeNull();
  });

  it('PATCH mobileDeviceTargetId from another project → 400 device_target_project_mismatch', async () => {
    const otherId = await seedProjectInOrg(pool, orgId, '别家-BIND');
    const otherTarget = await pool.query(
      `INSERT INTO device_targets(project_id, name, mobile_os, device_ref) VALUES ($1, '外案', 'ios', 'iPhone 17 Pro') RETURNING id`,
      [otherId],
    );
    const caseId = await newCase('cross-project-bind');
    const r = await request(app)
      .patch(`/api/cases/${caseId}`)
      .send({
        platform: 'mobile',
        mobileOs: 'ios',
        mobileDeviceTargetId: otherTarget.rows[0]!.id,
        appRef: { bundleId: 'com.example.app' },
      });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('device_target_project_mismatch');
  });
});

describe('remote device machine fields (endpoint + encrypted token)', () => {
  async function rawRow(id: string): Promise<Record<string, unknown> | undefined> {
    const r = await pool.query(`SELECT remote_endpoint, remote_auth_token FROM device_targets WHERE id = $1`, [id]);
    return r.rows[0];
  }

  it('POST with endpoint+token masks the response and stores an AES triplet, never plaintext', async () => {
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({
        name: 'remote-1',
        mobileOs: 'ios',
        deviceRef: 'iPhone 17 Pro',
        remoteEndpoint: 'http://device-host:4310',
        remoteAuthToken: 'device-machine-secret-token',
      });
    expect(r.status).toBe(200);
    expect(r.body.remoteEndpoint).toBe('http://device-host:4310');
    expect(r.body.remoteAuthToken).toBe(TOKEN_MASK);
    expect(r.body.hasRemoteAuthToken).toBe(true);

    const row = await rawRow(r.body.id);
    const stored = row?.remote_auth_token as Record<string, unknown>;
    // {c,i,t} triplet, base64 — the plaintext must not be recoverable from the row alone.
    expect(typeof stored?.c).toBe('string');
    expect(typeof stored?.i).toBe('string');
    expect(typeof stored?.t).toBe('string');
    expect(JSON.stringify(stored)).not.toContain('device-machine-secret-token');
  });

  it('GET list/detail never leak the plaintext token', async () => {
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({
        name: 'remote-mask',
        mobileOs: 'android',
        deviceRef: 'Pixel 9',
        remoteEndpoint: 'http://device-host-2:4310',
        remoteAuthToken: 'another-secret',
      });
    const list = await request(app).get(`/api/projects/${projectId}/device-targets`);
    const inList = list.body.find((t: { id: string }) => t.id === created.body.id);
    expect(inList.remoteAuthToken).toBe(TOKEN_MASK);
    expect(JSON.stringify(list.body)).not.toContain('another-secret');
    const detail = await request(app).get(`/api/projects/${projectId}/device-targets/${created.body.id}`);
    expect(detail.body.remoteAuthToken).toBe(TOKEN_MASK);
  });

  it('PUT with an empty token keeps the stored ciphertext; a new token replaces it', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({
        name: 'remote-put',
        mobileOs: 'ios',
        deviceRef: 'iPhone 17 Pro',
        remoteEndpoint: 'http://device-host:4310',
        remoteAuthToken: 'first-secret',
      });
    const id = created.body.id as string;
    const before = await rawRow(id);
    const beforeJson = JSON.stringify(before?.remote_auth_token);

    const keep = await request(app)
      .put(`/api/projects/${projectId}/device-targets/${id}`)
      .send({ name: 'remote-put', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro', remoteEndpoint: 'http://device-host:4310', remoteAuthToken: '' });
    expect(keep.status).toBe(200);
    expect(keep.body.hasRemoteAuthToken).toBe(true);
    expect(JSON.stringify((await rawRow(id))?.remote_auth_token)).toBe(beforeJson);

    const replace = await request(app)
      .put(`/api/projects/${projectId}/device-targets/${id}`)
      .send({ name: 'remote-put', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro', remoteEndpoint: 'http://device-host:4310', remoteAuthToken: 'second-secret' });
    expect(replace.status).toBe(200);
    const after = await rawRow(id);
    expect(JSON.stringify(after?.remote_auth_token)).not.toBe(beforeJson);
    expect(JSON.stringify(after)).not.toContain('second-secret');
  });

  it('clearing the endpoint returns the target to local mode (endpoint null, token kept)', async () => {
    const created = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({
        name: 'remote-clear',
        mobileOs: 'ios',
        deviceRef: 'iPhone 17 Pro',
        remoteEndpoint: 'http://device-host:4310',
        remoteAuthToken: 'kept-secret',
      });
    const r = await request(app)
      .put(`/api/projects/${projectId}/device-targets/${created.body.id}`)
      .send({ name: 'remote-clear', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro', remoteEndpoint: null });
    expect(r.status).toBe(200);
    expect(r.body.remoteEndpoint).toBeNull();
    expect(r.body.hasRemoteAuthToken).toBe(true);
  });

  it('endpoint without a token (and no env var) → 400 missing_remote_auth_token', async () => {
    const prev = process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    delete process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    try {
      const r = await request(app)
        .post(`/api/projects/${projectId}/device-targets`)
        .send({ name: 'remote-noauth', mobileOs: 'ios', deviceRef: 'iPhone 17 Pro', remoteEndpoint: 'http://192.0.2.1:4310' });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('missing_remote_auth_token');
    } finally {
      if (prev !== undefined) process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = prev;
    }
  });

  it('submitting the masked placeholder as the token → 400 invalid_remote_auth_token', async () => {
    const { TOKEN_MASK } = await import('../src/services/deviceTargets.service.js');
    const r = await request(app)
      .post(`/api/projects/${projectId}/device-targets`)
      .send({
        name: 'remote-masklit',
        mobileOs: 'ios',
        deviceRef: 'iPhone 17 Pro',
        remoteEndpoint: 'http://device-host:4310',
        remoteAuthToken: TOKEN_MASK,
      });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_remote_auth_token');
  });

  it('resolveDeviceTarget returns the decrypted token; falls back to the env var; null when neither', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createDeviceTarget(projectId, {
      name: 'remote-resolve',
      mobileOs: 'ios',
      deviceRef: 'iPhone 17 Pro',
      remoteEndpoint: 'http://device-host:4310',
      remoteAuthToken: 'resolve-plaintext',
    });
    const prev = process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    delete process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    try {
      const resolved = await svc.resolveDeviceTarget(created.id);
      expect(resolved?.remoteEndpoint).toBe('http://device-host:4310');
      expect(resolved?.authToken).toBe('resolve-plaintext');
    } finally {
      if (prev !== undefined) process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = prev;
    }

    // no stored token → env var fallback (single-machine zero-config)
    const envOnly = await svc.createDeviceTarget(projectId, {
      name: 'remote-resolve-env',
      mobileOs: 'android',
      deviceRef: 'Pixel 9',
    });
    process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = 'env-fallback-token';
    try {
      const resolved = await svc.resolveDeviceTarget(envOnly.id);
      expect(resolved?.authToken).toBe('env-fallback-token');
    } finally {
      delete process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    }

    // neither → null
    const resolved = await svc.resolveDeviceTarget(envOnly.id);
    expect(resolved?.authToken).toBeNull();
  });

  it('a corrupted stored token surfaces as 500 remote_auth_token_decrypt_failed', async () => {
    const svc = await import('../src/services/deviceTargets.service.js');
    const created = await svc.createDeviceTarget(projectId, {
      name: 'remote-corrupt',
      mobileOs: 'ios',
      deviceRef: 'iPhone 17 Pro',
      remoteEndpoint: 'http://device-host:4310',
      remoteAuthToken: 'fine-secret',
    });
    await pool.query(`UPDATE device_targets SET remote_auth_token = $1 WHERE id = $2`, [
      JSON.stringify({ c: 'bm90LXJlYWw=', i: 'bm90LXJlYWw=', t: 'bm90LXJlYWw=' }),
      created.id,
    ]);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    const e = await svc.resolveDeviceTarget(created.id).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(HttpError);
    expect((e as { status?: number }).status).toBe(500);
    expect((e as { code?: string }).code).toBe('remote_auth_token_decrypt_failed');
  });
});