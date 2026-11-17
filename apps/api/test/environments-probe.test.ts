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

let envCounter = 0;

/** Create an environment with one object of the given type; returns { envId, objectId }. */
async function makeObject(
  objectType: 'db' | 'ssh' | 'web' | 'mobile' | 'desktop',
  label: string,
  payload: Record<string, unknown>,
): Promise<{ envId: string; objectId: string }> {
  const env = await request(app).post(`/api/projects/${projectId}/environments`).send({
    name: `probe-env-${++envCounter}`,
  });
  expect(env.status).toBe(200);
  const obj = await request(app).post(`/api/environments/${env.body.id}/objects`).send({
    objectType, label, payload,
  });
  expect(obj.status).toBe(200);
  return { envId: env.body.id as string, objectId: obj.body.id as string };
}

describe('POST /environment-objects/:id/probe', () => {
  it('probing a non-desktop object → 400 invalid_object_type', async () => {
    const { objectId } = await makeObject('db', 'db-1', { host: 'pg', dbName: 'app', user: 'u' });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('probing a disabled desktop object → 409 node_disabled', async () => {
    const { objectId } = await makeObject('desktop', 'disabled-relay', {
      host: '127.0.0.1', port: 4311, enabled: false, token: 'tok',
    });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('node_disabled');
  });

  it('probing an unreachable relay → 200 with ok:false and an error message', async () => {
    // Port 1 refuses the connection instantly (no timeout wait).
    const { objectId } = await makeObject('desktop', 'dead-relay', {
      host: '127.0.0.1', port: 1, token: 'tok',
    });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.windows).toEqual([]);
    expect(typeof r.body.error).toBe('string');
    expect(r.body.error.length).toBeGreaterThan(0);
  });

  it('probing an unknown object id → 404 not_found', async () => {
    const r = await request(app).post('/api/environment-objects/00000000-0000-0000-0000-000000000000/probe');
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('a desktop object without a token still attempts the connection (no Authorization header)', async () => {
    const { objectId } = await makeObject('desktop', 'tokenless-relay', { host: '127.0.0.1', port: 1 });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.windows).toEqual([]);
    expect(r.body.error.length).toBeGreaterThan(0);
  });

  it('the desktop object stores the relay token encrypted, never in plaintext', async () => {
    const { objectId } = await makeObject('desktop', 'encrypted-relay', {
      host: '127.0.0.1', port: 4311, token: 'plain-relay-token',
    });
    const row = await pool.query('SELECT payload FROM environment_objects WHERE id = $1', [objectId]);
    const payload = row.rows[0].payload as Record<string, unknown>;
    expect(payload.token).toBeUndefined();
    expect(payload.secret).toMatchObject({ c: expect.any(String), i: expect.any(String), t: expect.any(String) });
    expect(JSON.stringify(payload)).not.toContain('plain-relay-token');
    // The stored triplet really decrypts back to the plaintext token.
    const { decrypt } = await import('../src/lib/secret-crypto.js');
    const s = payload.secret as { c: string; i: string; t: string };
    expect(decrypt({
      ciphertext: Buffer.from(s.c, 'base64'),
      iv: Buffer.from(s.i, 'base64'),
      tag: Buffer.from(s.t, 'base64'),
    })).toBe('plain-relay-token');
  });
});
