import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

/**
 * The relay Authorization header is observable only at the CDP connect boundary, so playwright's
 * connectOverCDP is stubbed. The stub defaults to the REAL implementation, so the connection-failure
 * tests keep exercising the real client; only the header tests override it.
 */
const { connectOverCDPMock, realConnectOverCDP } = vi.hoisted(() => ({
  connectOverCDPMock: vi.fn(),
  // A mutable holder: vi.hoisted's destructured bindings are const, but the mock factory needs
  // to hand the real implementation back to the test body.
  realConnectOverCDP: { impl: null as null | typeof import('playwright-core').chromium['connectOverCDP'] },
}));

vi.mock('playwright-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('playwright-core')>();
  // Bind the receiver: playwright's connectOverCDP is a method that reads `this.name()` first, so an
  // unbound delegate would reject with a TypeError instead of ever reaching the network layer.
  realConnectOverCDP.impl = actual.chromium.connectOverCDP.bind(actual.chromium);
  // Override on top of the real chromium object (prototype preserved): a plain spread would drop
  // prototype methods (launch, launchPersistentContext, …) and turn them into undefined.
  return { ...actual, chromium: Object.assign(Object.create(actual.chromium), { connectOverCDP: connectOverCDPMock }) };
});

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

beforeEach(() => {
  // Default to the real CDP client; the header tests override this with a stub.
  connectOverCDPMock.mockReset();
  connectOverCDPMock.mockImplementation((...args: Parameters<NonNullable<typeof realConnectOverCDP.impl>>) => realConnectOverCDP.impl!(...args));
});

let envCounter = 0;

/** A stub browser shaped like a connected CDP browser: one context, no pages. */
function makeStubBrowser() {
  return { contexts: () => [{ pages: () => [] }], close: vi.fn(async () => undefined) };
}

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

  it('probing a disabled desktop object → 409 object_disabled', async () => {
    const { objectId } = await makeObject('desktop', 'disabled-relay', {
      host: '127.0.0.1', port: 4311, enabled: false, token: 'tok',
    });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('object_disabled');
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
    // Matching the refusal text is what proves the REAL client reached the network layer; a binding
    // or typing bug in the delegate would surface as a TypeError instead.
    expect(r.body.error).toMatch(/ECONNREFUSED/i);
  });

  it('probing an unknown object id → 404 not_found', async () => {
    const r = await request(app).post('/api/environment-objects/00000000-0000-0000-0000-000000000000/probe');
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('a desktop object with a token connects with the Authorization header carrying the plaintext token', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'header-relay', {
      host: '127.0.0.1', port: 4311, token: 'plain-relay-token',
    });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock).toHaveBeenCalledTimes(1);
    const [url, options] = connectOverCDPMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:4311');
    // noDefaults is what lets Electron connect at all: its CDP has no browser-context management,
    // so playwright's default Browser.setDownloadBehavior(browserContextId) init is fatal there.
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer plain-relay-token' }, timeout: 5000, noDefaults: true });
  });

  it('a desktop object without a token connects with no headers key at all', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'no-header-relay', { host: '127.0.0.1', port: 4311 });
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock).toHaveBeenCalledTimes(1);
    const [, options] = connectOverCDPMock.mock.calls[0]!;
    expect(options.headers).toBeUndefined();
    expect(options).toMatchObject({ timeout: 5000, noDefaults: true });
  });

  it('a corrupt stored secret → 500 invalid_object_secret (the credential is broken, not the relay)', async () => {
    const { objectId } = await makeObject('desktop', 'corrupt-relay', {
      host: '127.0.0.1', port: 4311, token: 'plain-relay-token',
    });
    // Corrupt the stored AES triplet directly in the DB: a present-but-undecryptable secret.
    await pool.query(
      `UPDATE environment_objects SET payload = jsonb_set(payload, '{secret}', '{"c":"AAAA","i":"AAAA","t":"AAAA"}') WHERE id = $1`,
      [objectId],
    );
    const r = await request(app).post(`/api/environment-objects/${objectId}/probe`);
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('invalid_object_secret');
    expect(r.body.message).toBe('桌面端凭据解密失败，请重新保存 token');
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

describe('POST /environments/probe-desktop', () => {
  it('form values probe directly: the token goes into the Authorization header', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '10.1.1.5', port: 4311, token: 'form-tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.windows).toEqual([]);
    const [url, options] = connectOverCDPMock.mock.calls[0]!;
    expect(url).toBe('http://10.1.1.5:4311');
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer form-tok' }, timeout: 5000 });
  });

  it('empty form token + objectId → falls back to the stored ciphertext', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'stored-form-relay', { host: '127.0.0.1', port: 4311, token: 'stored-tok' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: 'Bearer stored-tok' } });
  });

  it('no token anywhere → connects with no headers key at all', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '127.0.0.1', port: 4311 });
    expect(r.body.ok).toBe(true);
    expect(connectOverCDPMock.mock.calls[0]![1].headers).toBeUndefined();
  });

  it('unreachable relay → 200 ok:false with ECONNREFUSED (real client)', async () => {
    const r = await request(app).post('/api/environments/probe-desktop').send({ host: '127.0.0.1', port: 1, token: 'tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/ECONNREFUSED/i);
  });

  it('objectId that does not exist → 404 not_found', async () => {
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId: '00000000-0000-0000-0000-000000000000', host: '127.0.0.1', port: 4311, token: 't' });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('objectId pointing at a mobile object → 400 invalid_object_type', async () => {
    const { objectId } = await makeObject('mobile', 'm-not-desktop', { os: 'android', deviceRef: 'Pixel_7' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311, token: 't' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('a disabled stored object is still probeable (connectivity semantics, no enabled gate)', async () => {
    connectOverCDPMock.mockImplementation(async () => makeStubBrowser() as never);
    const { objectId } = await makeObject('desktop', 'disabled-form-probe', { host: '127.0.0.1', port: 4311, enabled: false, token: 'tok' });
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it('corrupt stored secret with empty form token → 200 ok:false carrying the decrypt reason', async () => {
    const { objectId } = await makeObject('desktop', 'corrupt-form-probe', { host: '127.0.0.1', port: 4311, token: 'plain-relay-token' });
    await pool.query(
      `UPDATE environment_objects SET payload = jsonb_set(payload, '{secret}', '{"c":"AAAA","i":"AAAA","t":"AAAA"}') WHERE id = $1`,
      [objectId],
    );
    const r = await request(app).post('/api/environments/probe-desktop').send({ objectId, host: '127.0.0.1', port: 4311 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('凭据解密失败');
  });

  it('missing host or out-of-range port → 400 validation_failed', async () => {
    const r1 = await request(app).post('/api/environments/probe-desktop').send({ port: 4311 });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toBe('validation_failed');
    const r2 = await request(app).post('/api/environments/probe-desktop').send({ host: 'h', port: 70000 });
    expect(r2.status).toBe(400);
  });
});

describe('POST /environments/test-mobile', () => {
  // A REAL local http server stands in for the agent-device proxy, modelled on the installed SDK's
  // proxy.js: GET /health is answered UNAUTHENTICATED (the SDK returns from the /health branch
  // before the token check), and POST /rpc is the route that actually enforces the token (401 with
  // the JSON-RPC "Invalid proxy token" body). Everything else is a 404 from the route gate.
  let stub: http.Server;
  let stubPort: number;
  type StubRequest = {
    route: 'health' | 'rpc' | 'other';
    method?: string;
    authorization?: string;
    agentToken?: string;
    contentType?: string;
    body?: string;
  };
  let requests: StubRequest[];

  beforeAll(async () => {
    requests = [];
    stub = http.createServer((req, res) => {
      const route = req.url === '/health' ? 'health' : req.url === '/rpc' ? 'rpc' : 'other';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        requests.push({
          route,
          method: req.method,
          authorization: req.headers.authorization,
          agentToken: req.headers['x-agent-device-token'],
          contentType: req.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (route === 'health') {
          // Unauthenticated, exactly like the real proxy.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (route === 'rpc') {
          const authed = req.headers.authorization === 'Bearer good-tok' && req.headers['x-agent-device-token'] === 'good-tok';
          if (!authed) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 'itest-probe', error: { code: -32001, message: 'Invalid proxy token' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 'itest-probe', result: {} }));
          return;
        }
        res.writeHead(404).end('Not found');
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    stubPort = (stub.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it('health 200 → ok:true with latencyMs; BOTH auth headers sent', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(typeof r.body.latencyMs).toBe('number');
    // The token is validated on /rpc, so that is where the headers must carry it.
    const rpc = requests.filter((q) => q.route === 'rpc').at(-1);
    expect(rpc).toMatchObject({ authorization: 'Bearer good-tok', agentToken: 'good-tok' });
  });

  it('proxy answers 401 → ok:false carrying 401', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'wrong' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('401');
  });

  it('refused endpoint → ok:false with fetch failed (real fetch, loopback so the token gate passes)', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'http://127.0.0.1:1', token: 't' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/fetch failed|ECONNREFUSED/i);
  });

  it('non-loopback endpoint without any token → ok:false BEFORE any request is sent', async () => {
    requests = []; // isolate: earlier tests logged requests; this probe must add none
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'http://10.0.0.5:4310' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('令牌');
    expect(requests).toHaveLength(0);
  });

  it('empty endpoint → ok:false with the local-mode hint', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({});
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('本地模式');
  });

  it('objectId that does not exist → 404 not_found', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ objectId: '00000000-0000-0000-0000-000000000000', endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('objectId pointing at a desktop object → 400 invalid_object_type', async () => {
    const { objectId } = await makeObject('desktop', 'dt-not-mobile', { host: '127.0.0.1', port: 4311 });
    const r = await request(app).post('/api/environments/test-mobile').send({ objectId, endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('empty form token + objectId → stored mobile secret used for both headers', async () => {
    const { objectId } = await makeObject('mobile', 'm-stored-tok', { os: 'android', deviceRef: 'Pixel_7', token: 'good-tok' });
    const r = await request(app).post('/api/environments/test-mobile').send({ objectId, endpoint: `http://127.0.0.1:${stubPort}` });
    expect(r.body.ok).toBe(true);
    const rpc = requests.filter((q) => q.route === 'rpc').at(-1);
    expect(rpc).toMatchObject({ authorization: 'Bearer good-tok', agentToken: 'good-tok' });
  });

  it('invalid endpoint URL → ok:false with the URL hint', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'not-a-url', token: 't' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('URL');
  });

  it('a redirecting proxy → ok:false, the redirect is not followed', async () => {
    // 302 without a Location header: undici cannot follow it even with redirect:'follow' (default),
    // so this pins that any 3xx lands in the ok:false branch rather than succeeding.
    const redirector = http.createServer((_req, res) => {
      res.writeHead(302);
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const port = (redirector.address() as AddressInfo).port;
    try {
      const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${port}`, token: 't' });
      expect(r.body.ok).toBe(false);
      expect(r.body.error).toContain('302');
    } finally {
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
    }
  });

  it('a non-http(s) endpoint scheme → ok:false with the URL hint', async () => {
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: 'ftp://10.0.0.5:4310', token: 't' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('URL');
  });

  it('wrong token → ok:false', async () => {
    // Regression pin: the real proxy answers /health unauthenticated, so a wrong token can only be
    // caught on /rpc. The error must carry 401 so the web layer maps it to the token-mismatch hint.
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'wrong' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('401');
  });

  it('the real proxy serves /health unauthenticated — health alone cannot validate the token', async () => {
    // Prove the stub's own behaviour: /health needs no credentials at all…
    const raw = await fetch(`http://127.0.0.1:${stubPort}/health`);
    expect(raw.status).toBe(200);
    // …yet the api still refuses a wrong token, because phase 2 probes the token-protected /rpc.
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'wrong' });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('401');
  });

  it('a proxy whose /health is not 200 → ok:false before the rpc probe', async () => {
    let rpcHits = 0;
    const bad = http.createServer((req, res) => {
      if (req.url === '/rpc') {
        rpcHits++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"jsonrpc":"2.0","id":"itest-probe","result":{}}');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise<void>((resolve) => bad.listen(0, '127.0.0.1', resolve));
    const port = (bad.address() as AddressInfo).port;
    try {
      const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${port}`, token: 'good-tok' });
      expect(r.body.ok).toBe(false);
      expect(r.body.error).toContain('404');
      expect(rpcHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => bad.close(() => resolve()));
    }
  });

  it('the rpc probe sends the JSON-RPC body and both auth headers', async () => {
    requests = [];
    const r = await request(app).post('/api/environments/test-mobile').send({ endpoint: `http://127.0.0.1:${stubPort}`, token: 'good-tok' });
    expect(r.body.ok).toBe(true);
    const rpc = requests.filter((q) => q.route === 'rpc').at(-1);
    expect(rpc).toBeDefined();
    expect(rpc!.method).toBe('POST');
    expect(rpc!.contentType).toContain('application/json');
    expect(rpc!.authorization).toBe('Bearer good-tok');
    expect(rpc!.agentToken).toBe('good-tok');
    const parsed = JSON.parse(rpc!.body ?? '{}') as { jsonrpc?: string; method?: string };
    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.method).toBe('server/discover');
  });
});

describe('POST /environment-objects/:id/reveal-token', () => {
  it('desktop object → returns the decrypted token', async () => {
    const { objectId } = await makeObject('desktop', 'reveal-desktop', { host: '10.1.1.5', port: 4311, token: 'relay-plain-1' });
    const r = await request(app).post(`/api/environment-objects/${objectId}/reveal-token`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ token: 'relay-plain-1' });
  });

  it('mobile object → returns the decrypted token too', async () => {
    const { objectId } = await makeObject('mobile', 'reveal-mobile', { os: 'ios', deviceRef: 'iPhone 15', token: 'proxy-plain-1' });
    const r = await request(app).post(`/api/environment-objects/${objectId}/reveal-token`);
    expect(r.status).toBe(200);
    expect(r.body.token).toBe('proxy-plain-1');
  });

  it('object with no stored token → 200 with an empty token, not an error', async () => {
    const { objectId } = await makeObject('desktop', 'reveal-none', { host: '10.1.1.5', port: 4311 });
    const r = await request(app).post(`/api/environment-objects/${objectId}/reveal-token`);
    expect(r.status).toBe(200);
    expect(r.body.token).toBe('');
  });

  it('db object → 400 invalid_object_type (only desktop/mobile carry a generated token)', async () => {
    const { objectId } = await makeObject('db', 'reveal-db', { host: 'db.example.com', port: 5432, dbName: 'app', user: 'u', password: 'p' });
    const r = await request(app).post(`/api/environment-objects/${objectId}/reveal-token`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_object_type');
  });

  it('missing object → 404 not_found', async () => {
    const r = await request(app).post('/api/environment-objects/00000000-0000-0000-0000-000000000000/reveal-token');
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('corrupt ciphertext → 500 invalid_object_secret (never hand back garbage)', async () => {
    const { objectId } = await makeObject('desktop', 'reveal-corrupt', { host: '10.1.1.5', port: 4311, token: 'plain' });
    await pool.query(
      `UPDATE environment_objects SET payload = jsonb_set(payload, '{secret}', '{"c":"AAAA","i":"AAAA","t":"AAAA"}') WHERE id = $1`,
      [objectId],
    );
    const r = await request(app).post(`/api/environment-objects/${objectId}/reveal-token`);
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('invalid_object_secret');
  });
});
