import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

let pool: Pool;
let app: import('express').Express;
let projectId: string;
let userId: string;
let username: string;
let orgId: string;
let orgPath: string;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { environmentsRoute } = await import('../src/routes/environments.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const seed = await seedOrg(pool);
  userId = seed.userId; username = seed.username; orgId = seed.orgId; orgPath = seed.orgPath;
  const seeded = await seedProject(pool);
  projectId = seeded.projectId;
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api', environmentsRoute);
  app.use(errorHandler);
}, 60000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end().catch(() => undefined);
  await pool.end();
});

async function rawPayload(objectId: string): Promise<Record<string, unknown>> {
  const row = await pool.query('select payload from environment_objects where id = $1', [objectId]);
  return row.rows[0].payload as Record<string, unknown>;
}

describe('environment objects: mobile / desktop', () => {
  it('creates a mobile object and masks its token', async () => {
    const { createEnvironment, insertEnvironmentObject, listEnvironments } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'mobile-env' });
    const obj = await insertEnvironmentObject(env.id, {
      objectType: 'mobile',
      label: 'iPhone 15',
      payload: { os: 'ios', deviceRef: 'iPhone 15', token: 'secret-token' },
    });
    expect(obj.label).toBe('iPhone 15');
    expect(obj.hasSecret).toBe(true);
    // The plaintext token must never reach the DB; the stored secret is the AES triplet.
    const payload = await rawPayload(obj.id);
    expect(payload.token).toBeUndefined();
    expect(payload.secret).toMatchObject({ c: expect.any(String), i: expect.any(String), t: expect.any(String) });
    // The list view masks the secret.
    const envs = await listEnvironments(projectId);
    const listed = envs.find((e) => e.id === env.id)!.objects.find((o) => o.id === obj.id)!;
    expect((listed.payload as Record<string, unknown>).secret).toBe('••••••••');
  });

  it('rejects a mobile object without os or deviceRef', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'mobile-env-bad' });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'bad', payload: { deviceRef: 'x' },
    })).rejects.toMatchObject({ status: 400 });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'bad2', payload: { os: 'ios' },
    })).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a desktop object without host or with a non-integer port', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'desktop-env' });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'd1', payload: { port: 4311 },
    })).rejects.toMatchObject({ status: 400 });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'd2', payload: { host: '10.0.0.1', port: 43.11 },
    })).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a duplicate label within the same environment and type', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'dup-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'dev', payload: { os: 'ios', deviceRef: 'a' } });
    await expect(insertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'dev', payload: { os: 'ios', deviceRef: 'b' },
    })).rejects.toMatchObject({ status: 409 });
  });

  it('allows the same label under a different type', async () => {
    const { createEnvironment, insertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'cross-type-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'same', payload: { os: 'ios', deviceRef: 'a' } });
    const d = await insertEnvironmentObject(env.id, { objectType: 'desktop', label: 'same', payload: { host: '10.0.0.1', port: 4311 } });
    expect(d.label).toBe('same');
  });

  it('keeps the stored ciphertext when the token is left empty on update', async () => {
    const { createEnvironment, insertEnvironmentObject, updateEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'keep-secret-env' });
    const obj = await insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'keep', payload: { host: '10.0.0.1', port: 4311, token: 'tok' },
    });
    const updated = await updateEnvironmentObject(obj.id, { payload: { host: '10.0.0.2', port: 4312 } });
    expect(updated.hasSecret).toBe(true);
    const payload = await rawPayload(obj.id);
    expect((payload.secret as { c: string }).c).toBeTruthy();
    expect(payload.host).toBe('10.0.0.2');
  });

  it('rejects a rename that collides with a sibling label of the same type', async () => {
    const { createEnvironment, insertEnvironmentObject, updateEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'rename-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'a', payload: { os: 'ios', deviceRef: 'a' } });
    const b = await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'b', payload: { os: 'ios', deviceRef: 'b' } });
    await expect(updateEnvironmentObject(b.id, { label: 'a' })).rejects.toMatchObject({ status: 409 });
  });

  it('createEnvironment with an inline objects[] validates mobile payloads and label uniqueness', async () => {
    const { createEnvironment } = await import('../src/services/environments.service.js');
    await expect(createEnvironment(projectId, {
      name: 'inline-bad',
      objects: [{ objectType: 'mobile', label: 'x', payload: { os: 'ios' } }],
    })).rejects.toMatchObject({ status: 400 });

    await expect(createEnvironment(projectId, {
      name: 'inline-dup',
      objects: [
        { objectType: 'mobile', label: 'same', payload: { os: 'ios', deviceRef: 'a' } },
        { objectType: 'mobile', label: 'same', payload: { os: 'ios', deviceRef: 'b' } },
      ],
    })).rejects.toMatchObject({ status: 409 });
  });

  it('upsert merges an existing mobile object without tripping the label check', async () => {
    const { createEnvironment, insertEnvironmentObject, upsertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'upsert-env' });
    await insertEnvironmentObject(env.id, { objectType: 'mobile', label: 'up', payload: { os: 'ios', deviceRef: 'a', token: 'tok' } });
    const merged = await upsertEnvironmentObject(env.id, {
      objectType: 'mobile', label: 'up', payload: { os: 'android', deviceRef: 'b' },
    });
    expect(merged.label).toBe('up');
    const payload = await rawPayload(merged.id);
    expect(payload.os).toBe('android');
    expect((payload.secret as { c: string }).c).toBeTruthy();
  });

  it('upsert without a token keeps the previously stored ciphertext byte-identical', async () => {
    const { createEnvironment, insertEnvironmentObject, upsertEnvironmentObject } =
      await import('../src/services/environments.service.js');
    const env = await createEnvironment(projectId, { name: 'upsert-empty-token-env' });
    const created = await insertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'relay', payload: { host: '10.0.0.1', port: 4311, token: 'tok' },
    });
    const before = await rawPayload(created.id);
    const ciphertextBefore = (before.secret as { c: string }).c;
    expect(ciphertextBefore).toBeTruthy();

    // The incoming payload carries no token at all: the merge branch must keep the old ciphertext.
    const merged = await upsertEnvironmentObject(env.id, {
      objectType: 'desktop', label: 'relay', payload: { host: '10.0.0.2', port: 4312 },
    });
    expect(merged.id).toBe(created.id);
    expect(merged.hasSecret).toBe(true);

    const after = await rawPayload(merged.id);
    expect((after.secret as { c: string }).c).toBe(ciphertextBefore);
    expect(after.secret).toEqual(before.secret);
    // The non-secret fields did take effect, so the merge path was genuinely exercised.
    expect(after.host).toBe('10.0.0.2');
    expect(after.port).toBe(4312);
    expect(JSON.stringify(after)).not.toContain('tok');
  });
});

describe('environment objects routes: mobile / desktop', () => {
  it('POST a mobile object succeeds and masks the token', async () => {
    const env = await request(app).post(`/api/projects/${projectId}/environments`).send({ name: 'route-mobile-env' });
    expect(env.status).toBe(200);
    const r = await request(app).post(`/api/environments/${env.body.id}/objects`).send({
      objectType: 'mobile',
      label: 'iPhone 15',
      payload: { os: 'ios', deviceRef: 'iPhone 15', token: 'route-secret' },
    });
    expect(r.status).toBe(200);
    expect(r.body.objectType).toBe('mobile');
    expect(r.body.label).toBe('iPhone 15');
    expect(r.body.hasSecret).toBe(true);
    expect(r.body.payload.secret).toBe('••••••••');
    expect(r.body.payload.token).toBeUndefined();
    const payload = await rawPayload(r.body.id);
    expect(JSON.stringify(payload)).not.toContain('route-secret');
  });

  it('POST a mobile object with an invalid payload → 400', async () => {
    const env = await request(app).post(`/api/projects/${projectId}/environments`).send({ name: 'route-mobile-bad-env' });
    const r = await request(app).post(`/api/environments/${env.body.id}/objects`).send({
      objectType: 'mobile',
      label: 'bad',
      payload: { os: 'ios' },
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_mobile_payload');
  });

  it('POST a desktop object succeeds', async () => {
    const env = await request(app).post(`/api/projects/${projectId}/environments`).send({ name: 'route-desktop-env' });
    const r = await request(app).post(`/api/environments/${env.body.id}/objects`).send({
      objectType: 'desktop',
      label: 'relay-1',
      payload: { host: '10.0.0.1', port: 4311, token: 'desktop-secret' },
    });
    expect(r.status).toBe(200);
    expect(r.body.objectType).toBe('desktop');
    expect(r.body.hasSecret).toBe(true);
    const payload = await rawPayload(r.body.id);
    expect(JSON.stringify(payload)).not.toContain('desktop-secret');
  });

  it('POST a desktop object with a non-integer port → 400', async () => {
    const env = await request(app).post(`/api/projects/${projectId}/environments`).send({ name: 'route-desktop-bad-env' });
    const r = await request(app).post(`/api/environments/${env.body.id}/objects`).send({
      objectType: 'desktop',
      label: 'bad',
      payload: { host: '10.0.0.1', port: 43.11 },
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_desktop_payload');
  });

  it('POST a duplicate mobile label in the same environment → 409', async () => {
    const env = await request(app).post(`/api/projects/${projectId}/environments`).send({ name: 'route-dup-env' });
    const payload = { os: 'ios', deviceRef: 'iPhone 15' };
    await request(app).post(`/api/environments/${env.body.id}/objects`).send({ objectType: 'mobile', label: 'dup', payload });
    const r = await request(app).post(`/api/environments/${env.body.id}/objects`).send({ objectType: 'mobile', label: 'dup', payload });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('environment_object_label_conflict');
  });
});
