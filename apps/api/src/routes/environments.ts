import { Router, type Request } from 'express';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { resolveDbDialect, defaultDbPort } from '@itest/shared';
import { db } from '../db/client.js';
import { environmentObjects } from '../db/schema.js';
import { HttpError } from '../middleware/errorHandler.js';
import {
  listEnvironments, createEnvironment, updateEnvironment, deleteEnvironment, environmentUsage,
  insertEnvironmentObject, updateEnvironmentObject, deleteEnvironmentObject, getEnvironment,
  maskObjectPayload, probeEnvironmentObject, probeDesktopRelay,
} from '../services/environments.service.js';
import { assertEnvironmentVisible, assertProjectVisible } from '../services/projectAccess.js';
import { createQueryPool, safeDecrypt, type SshCtx } from '../execute/envContext.js';
import { hasSecretTriplet } from '../lib/secret-crypto.js';
import { probeSsh } from '../execute/sshExec.js';

export const environmentsRoute = Router();

const OBJECT_TYPES = ['db', 'ssh', 'web', 'mobile', 'desktop'] as const;

environmentsRoute.get('/projects/:projectId/environments', async (req, res) => {
  const projectId = (req.params as { projectId: string }).projectId;
  await assertProjectVisible(projectId, req.user!);
  res.json(await listEnvironments(projectId));
});

const ObjectTypeEnum = z.enum(OBJECT_TYPES);
const ObjectBody = z.object({
  objectType: ObjectTypeEnum,
  label: z.string().max(120).optional(),
  payload: z.record(z.unknown()).default({}),
  isDefault: z.boolean().optional(),
});
const CreateBody = z.object({
  name: z.string().min(1).max(120),
  objects: z.array(ObjectBody).max(10).optional(),
});

environmentsRoute.post('/projects/:projectId/environments', async (req, res) => {
  const projectId = (req.params as { projectId: string }).projectId;
  await assertProjectVisible(projectId, req.user!);
  const body = CreateBody.parse(req.body);
  const env = await createEnvironment(projectId, body, req.user!.userId);
  res.json(await getEnvironment(env.id));
});

const EnvPatchBody = z.object({
  name: z.string().min(1).max(120).optional(),
  isDefault: z.boolean().optional(),
});

environmentsRoute.patch('/environments/:id', async (req, res) => {
  await assertEnvironmentVisible(req.params.id!, req.user!);
  const body = EnvPatchBody.parse(req.body);
  res.json(await updateEnvironment(req.params.id!, body));
});

environmentsRoute.delete('/environments/:id', async (req, res) => {
  await assertEnvironmentVisible(req.params.id!, req.user!);
  const { caseCount, planCount } = await environmentUsage(req.params.id!);
  if (req.query.confirm !== 'true' && (caseCount > 0 || planCount > 0)) {
    res.json({ ok: false, requiresConfirm: true, caseCount, planCount });
    return;
  }
  await deleteEnvironment(req.params.id!);
  res.json({ ok: true, caseCount, planCount });
});

environmentsRoute.post('/environments/:id/objects', async (req, res) => {
  const environmentId = req.params.id!;
  await assertEnvironmentVisible(environmentId, req.user!);
  const body = ObjectBody.parse(req.body);
  res.json(await insertEnvironmentObject(environmentId, body));
});

environmentsRoute.patch('/environment-objects/:id', async (req, res) => {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, req.params.id)))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  await assertEnvironmentVisible(existing.environmentId, req.user!);
  const body = z.object({
    label: z.string().max(120).optional(),
    payload: z.record(z.unknown()).optional(),
  }).parse(req.body);
  res.json(maskObjectPayload(await updateEnvironmentObject(req.params.id!, body)));
});

environmentsRoute.delete('/environment-objects/:id', async (req, res) => {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, req.params.id)))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  await assertEnvironmentVisible(existing.environmentId, req.user!);
  await deleteEnvironmentObject(req.params.id!);
  res.json({ ok: true });
});

// Probe a desktop device object: connect through its relay and list the remote app's windows.
// 200 + ok:false means the probe failed (same convention as /environments/test-db and /environments/test-ssh).
environmentsRoute.post('/environment-objects/:id/probe', async (req, res) => {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, req.params.id)))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  await assertEnvironmentVisible(existing.environmentId, req.user!);
  res.json(await probeEnvironmentObject(req.params.id!));
});

type SecretTriple = { c?: string; i?: string; t?: string } | null | undefined;

/** objectId fallback: decrypt the stored ciphertext of that object (empty credentials reuse the old ciphertext, same semantics as saving).
 *  Object missing → 404; no ciphertext → ''; decryption failure → error (caller returns 200 ok:false).
 *  Returns the original payload too — the caller still needs its url (jdbc prefix) to infer the DB type. */
async function storedSecret(objectId: string, req: Request): Promise<{ secret: string; error?: string; payload: Record<string, unknown> }> {
  const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
  await assertEnvironmentVisible(row.environmentId, req.user!);
  const p = (row.payload ?? {}) as { secret?: SecretTriple } & Record<string, unknown>;
  if (hasSecretTriplet(p.secret)) {
    try {
      return { secret: safeDecrypt(p.secret), payload: p };
    } catch (e) {
      return { secret: '', error: `凭据解密失败：${e instanceof Error ? e.message : String(e)}`, payload: p };
    }
  }
  return { secret: '', payload: p };
}

// Show the stored token of a desktop/mobile object so the setup guide can re-display the relay/proxy
// command on a later visit (the token is generated by the platform and otherwise never echoed back).
// Only these two types carry a generated token: db/ssh/web credentials stay non-revealable.
environmentsRoute.post('/environment-objects/:id/reveal-token', async (req, res) => {
  const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, req.params.id!)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
  await assertEnvironmentVisible(row.environmentId, req.user!);
  if (row.objectType !== 'desktop' && row.objectType !== 'mobile') {
    throw new HttpError(400, 'invalid_object_type', '只有桌面端/移动端对象才有可回显的访问令牌');
  }
  const stored = await storedSecret(req.params.id!, req);
  if (stored.error) throw new HttpError(500, 'invalid_object_secret', stored.error);
  res.json({ token: stored.secret });
});

// mysql2/ssh2 network errors often only carry code (e.g. ETIMEDOUT/ECONNREFUSED) with an empty message → concatenate to keep it readable
function probeErrorText(e: unknown): string {
  if (e instanceof Error) {
    return [e.message, (e as NodeJS.ErrnoException).code].filter(Boolean).join(' ') || '未知错误';
  }
  return String(e) || '未知错误';
}

const TestDbBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when the password is left empty, fall back to the object's stored ciphertext
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  dbName: z.string().min(1),
  user: z.string().min(1),
  password: z.string().optional(), // Plaintext left empty → keep the old ciphertext (same semantics as saving)
  dbType: z.enum(['postgres', 'mysql', 'gauss100']).optional(),
  url: z.string().optional(), // jdbc url: used to infer DB type when dbType is missing (same logic as runtime resolveDbDialect)
});

// Probe DB connectivity using the form's current values (unsaved is fine); HTTP 200 + ok:false means the probe failed (same convention as /settings/llm/test)
environmentsRoute.post('/environments/test-db', async (req, res) => {
  const body = TestDbBody.parse(req.body);
  let password = body.password ?? '';
  let url = body.url;
  if (body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (!password && stored.error) {
      res.json({ ok: false, error: stored.error });
      return;
    }
    password = stored.secret;
    // The form doesn't show url, but the stored object's url is the fallback signal for "infer DB type when dbType is missing" — backfill it.
    const storedUrl = stored.payload.url;
    url = url ?? (typeof storedUrl === 'string' ? storedUrl : undefined);
  }
  // DB type resolution matches runtime (apps/api/src/execute/envContext.ts): dbType takes priority;
  // otherwise infer from the jdbc url prefix; only fall back to postgres when neither is available.
  const dialect = resolveDbDialect({ dbType: body.dbType, url });
  const pool = createQueryPool({
    dialect,
    host: body.host,
    port: body.port ?? defaultDbPort(dialect),
    database: body.dbName,
    user: body.user,
    password,
  });
  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1', []);
    res.json({ ok: true, latencyMs: Date.now() - startedAt });
  } catch (e) {
    res.json({ ok: false, error: probeErrorText(e) });
  } finally {
    await pool.end().catch(() => undefined);
  }
});

const TestSshBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when credentials are left empty, fall back to the object's stored ciphertext
  host: z.string().min(1),
  sshPort: z.number().int().min(1).max(65535).optional(), // Same name as payload.sshPort: shared by the same form mapping
  user: z.string().min(1),
  authType: z.enum(['key', 'password']),
  privateKey: z.string().optional(),
  password: z.string().optional(),
});

// Probe the SSH host with the form's current values (unsaved is fine; a trivial command verifies the login works);
// 200 + ok:false means the probe failed
environmentsRoute.post('/environments/test-ssh', async (req, res) => {
  const body = TestSshBody.parse(req.body);
  let secret = body.authType === 'password' ? (body.password ?? '') : (body.privateKey ?? '');
  if (!secret && body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (stored.error) {
      res.json({ ok: false, error: stored.error });
      return;
    }
    secret = stored.secret;
  }
  const env: SshCtx = {
    host: body.host,
    port: body.sshPort ?? 22,
    user: body.user,
    authType: body.authType,
    ...(body.authType === 'password' ? { password: secret } : { privateKey: Buffer.from(secret) }),
  };
  try {
    const latencyMs = await probeSsh(env);
    res.json({ ok: true, latencyMs });
  } catch (e) {
    res.json({ ok: false, error: probeErrorText(e) });
  }
});

const ProbeDesktopBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when the token is left empty, fall back to the object's stored ciphertext
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  token: z.string().optional(),
});

// Probe a desktop relay with the form's current values (unsaved is fine), same 200 + ok:false
// convention as test-db/test-ssh. Connectivity semantics: the enabled flag is NOT checked here
// (the stored-object probe keeps its enabled gate). When objectId is given, its objectType must
// be desktop so a mobile object's token can never be sent to a desktop host.
environmentsRoute.post('/environments/probe-desktop', async (req, res) => {
  const body = ProbeDesktopBody.parse(req.body);
  if (body.objectId) {
    const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, body.objectId)).limit(1))[0];
    if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
    await assertEnvironmentVisible(row.environmentId, req.user!);
    if (row.objectType !== 'desktop') throw new HttpError(400, 'invalid_object_type', '只有桌面端对象才能探测');
  }
  let token = body.token ?? '';
  if (!token && body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (stored.error) {
      res.json({ ok: false, windows: [], error: stored.error });
      return;
    }
    token = stored.secret;
  }
  res.json(await probeDesktopRelay(body.host, body.port, token || undefined));
});

const TestMobileBody = z.object({
  objectId: z.string().uuid().optional(), // Edit mode: when the token is left empty, fall back to the object's stored ciphertext
  endpoint: z.string().optional(),
  token: z.string().optional(),
});

// Test a mobile remote proxy with the form's current values (unsaved is fine). Two-phase probe:
// phase 1 GET <endpoint>/health proves reachability, phase 2 POST <endpoint>/rpc proves the token.
// Empty endpoint = local mode (no peer to test); a non-loopback endpoint with no resolvable token
// fails fast, mirroring the runtime gate. 200 + ok:false means the test failed.
environmentsRoute.post('/environments/test-mobile', async (req, res) => {
  const body = TestMobileBody.parse(req.body);
  if (body.objectId) {
    const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, body.objectId)).limit(1))[0];
    if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
    await assertEnvironmentVisible(row.environmentId, req.user!);
    if (row.objectType !== 'mobile') throw new HttpError(400, 'invalid_object_type', '只有移动端对象才能测试连接');
  }
  const endpoint = (body.endpoint ?? '').trim();
  if (!endpoint) {
    res.json({ ok: false, error: '本地模式没有可测的对端' });
    return;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    res.json({ ok: false, error: '远程端点须为合法的 http/https URL' });
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    res.json({ ok: false, error: '远程端点须为合法的 http/https URL' });
    return;
  }
  let token = body.token ?? '';
  if (!token && body.objectId) {
    const stored = await storedSecret(body.objectId, req);
    if (stored.error) {
      res.json({ ok: false, error: stored.error });
      return;
    }
    token = stored.secret;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]';
  if (!loopback && !token) {
    res.json({ ok: false, error: '非 127.0.0.1 端点必须配令牌' });
    return;
  }
  const startedAt = Date.now();
  // The real agent-device proxy answers GET /health UNAUTHENTICATED (the SDK's request handler
  // returns from the /health branch BEFORE the token check), so /health can prove reachability but
  // never the token. POST /rpc is the route that actually enforces the token, so it is the one
  // that must gate a successful probe.
  // Global fetch: Authorization is NOT on undici's protected-header strip list, so both headers reach the proxy.
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}`, 'x-agent-device-token': token }
    : {};
  try {
    // Phase 1 — reachability.
    const health = await fetch(new URL('/health', url), {
      redirect: 'manual', // /health must not redirect; following one would forward the token headers to the redirect target
      headers: { ...authHeaders },
      signal: AbortSignal.timeout(5000),
    });
    if (health.status >= 300 && health.status < 400) {
      res.json({ ok: false, error: `代理健康检查响应 ${health.status}` });
      return;
    }
    if (!health.ok) {
      res.json({ ok: false, error: `代理健康检查响应 ${health.status}：不是 agent-device 代理` });
      return;
    }
    // Phase 2 — token validation: a read-only JSON-RPC discovery call the daemon answers.
    const rpc = await fetch(new URL('/rpc', url), {
      redirect: 'manual', // same reason as /health: never forward the token headers to a redirect target
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'itest-probe', method: 'server/discover', params: {} }),
      signal: AbortSignal.timeout(5000),
    });
    if (rpc.status === 401) {
      res.json({ ok: false, error: '代理响应 401：令牌无效' });
      return;
    }
    if (rpc.status >= 300 && rpc.status < 400) {
      res.json({ ok: false, error: `代理响应 ${rpc.status}` });
      return;
    }
    if (rpc.status === 404) {
      res.json({ ok: false, error: '代理响应 404：未找到 agent-device 代理路由' });
      return;
    }
    if (!rpc.ok) {
      res.json({ ok: false, error: `代理响应 ${rpc.status}：代理转发失败` });
      return;
    }
    res.json({ ok: true, latencyMs: Date.now() - startedAt });
  } catch (e) {
    res.json({ ok: false, error: probeErrorText(e) });
  }
});
