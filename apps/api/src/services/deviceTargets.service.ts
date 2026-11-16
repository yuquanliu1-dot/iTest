/**
 * Device target domain service: CRUD for the mobile devices a case can run against.
 *
 * A device target binds a device reference (simulator name / udid / emulator serial) to a project.
 * It optionally points at a *remote device machine* — an agent-device proxy on another host that
 * owns the simulators. The remote auth token is stored AES-256-GCM as {c,i,t} and is always masked
 * on the way out; only the executor-facing resolver returns it in plaintext.
 */
import { asc, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { deviceTargets, testCases } from '../db/schema.js';
import { HttpError } from '../middleware/errorHandler.js';
import { encrypt, decrypt } from '../lib/secret-crypto.js';

/** Display placeholder for the daemon auth token; never a real secret. */
export const TOKEN_MASK = '••••••••';

/** AES-256-GCM triplet stored in device_targets.remote_auth_token. */
export interface RemoteAuthToken {
  c: string;
  i: string;
  t: string;
}

export interface DeviceTargetSaveBody {
  name: string;
  mobileOs: 'ios' | 'android';
  deviceRef: string;
  appBundleId?: string | null;
  appPath?: string | null;
  launchArgs?: string[];
  /** Remote device machine endpoint (agent-device proxy URL); null/empty = local mode. */
  remoteEndpoint?: string | null;
  /** Daemon auth token: plaintext in, never stored or returned in plaintext. */
  remoteAuthToken?: string | null;
}

/** Executor-facing view of a device target: the auth token is decrypted here. */
export interface ResolvedDeviceTarget {
  id: string;
  name: string;
  mobileOs: 'ios' | 'android';
  deviceRef: string;
  remoteEndpoint: string | null;
  authToken: string | null;
  appBundleId: string | null;
  appPath: string | null;
  launchArgs: string[];
}

function encryptToken(plain: string): RemoteAuthToken {
  const e = encrypt(plain);
  return { c: e.ciphertext.toString('base64'), i: e.iv.toString('base64'), t: e.tag.toString('base64') };
}

function decryptToken(triplet: RemoteAuthToken): string {
  return decrypt({
    ciphertext: Buffer.from(triplet.c, 'base64'),
    iv: Buffer.from(triplet.i, 'base64'),
    tag: Buffer.from(triplet.t, 'base64'),
  });
}

/** Output masking: the stored token becomes the placeholder plus a hasRemoteAuthToken flag,
 *  so a caller can tell "encrypted and saved" without reverse-parsing the placeholder. */
function maskTarget(row: typeof deviceTargets.$inferSelect) {
  const hasRemoteAuthToken = Boolean(row.remoteAuthToken);
  return {
    ...row,
    remoteAuthToken: hasRemoteAuthToken ? TOKEN_MASK : null,
    hasRemoteAuthToken,
  };
}

/** Save-time normalization of the remote fields.
 *  - the endpoint is trimmed; empty ⇒ local mode (null)
 *  - the token: a non-empty plaintext is encrypted; an empty input keeps the previous ciphertext
 *    (no-overwrite semantics, same as the environment objects); the masked placeholder is rejected
 *    — it is a display value, not a secret
 *  - a remote endpoint without any token is rejected: the daemon refuses a non-loopback address
 *    without auth, and the env var is the zero-config escape hatch for a single-machine setup */
function normalizeRemoteFields(
  body: DeviceTargetSaveBody,
  prev?: { remoteAuthToken?: RemoteAuthToken | null },
): { remoteEndpoint: string | null; remoteAuthToken: RemoteAuthToken | null } {
  const endpoint = body.remoteEndpoint?.trim() ? body.remoteEndpoint.trim() : null;
  if (body.remoteAuthToken === TOKEN_MASK) {
    throw new HttpError(400, 'invalid_remote_auth_token', '鉴权 token 不能是掩码值');
  }
  let token = prev?.remoteAuthToken ?? null;
  if (typeof body.remoteAuthToken === 'string' && body.remoteAuthToken.length > 0) {
    token = encryptToken(body.remoteAuthToken);
  }
  if (endpoint && !token && !process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN) {
    throw new HttpError(400, 'missing_remote_auth_token', '配置远程设备机地址时必须提供鉴权 token');
  }
  return { remoteEndpoint: endpoint, remoteAuthToken: token };
}

async function getRawDeviceTarget(id: string) {
  const rows = await db.select().from(deviceTargets).where(eq(deviceTargets.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function listDeviceTargets(projectId: string) {
  const rows = await db.select().from(deviceTargets).where(eq(deviceTargets.projectId, projectId)).orderBy(asc(deviceTargets.createdAt));
  return rows.map(maskTarget);
}

export async function getDeviceTarget(id: string) {
  const row = await getRawDeviceTarget(id);
  return row ? maskTarget(row) : null;
}

/** Executor-side resolution: the auth token comes from the stored ciphertext, else from
 *  AGENT_DEVICE_DAEMON_AUTH_TOKEN (single-machine zero-config), else null. */
export async function resolveDeviceTarget(id: string): Promise<ResolvedDeviceTarget | null> {
  const row = await getRawDeviceTarget(id);
  if (!row) return null;
  let authToken: string | null = null;
  if (row.remoteAuthToken) {
    try {
      authToken = decryptToken(row.remoteAuthToken);
    } catch (e) {
      throw new HttpError(500, 'remote_auth_token_decrypt_failed', `设备机鉴权 token 解密失败：${(e as Error).message}`);
    }
  }
  if (!authToken) authToken = process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN || null;
  return {
    id: row.id,
    name: row.name,
    mobileOs: row.mobileOs === 'android' ? 'android' : 'ios',
    deviceRef: row.deviceRef,
    remoteEndpoint: row.remoteEndpoint,
    authToken,
    appBundleId: row.appBundleId,
    appPath: row.appPath,
    launchArgs: row.launchArgs ?? [],
  };
}

export async function createDeviceTarget(projectId: string, body: DeviceTargetSaveBody) {
  const remote = normalizeRemoteFields(body);
  try {
    const rows = await db.insert(deviceTargets).values({
      projectId,
      name: body.name.trim(),
      mobileOs: body.mobileOs,
      deviceRef: body.deviceRef.trim(),
      appBundleId: body.appBundleId ?? null,
      appPath: body.appPath ?? null,
      launchArgs: body.launchArgs ?? [],
      remoteEndpoint: remote.remoteEndpoint,
      remoteAuthToken: remote.remoteAuthToken,
    }).returning();
    return maskTarget(rows[0]!);
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
      throw new HttpError(409, 'name_conflict', 'device target name already exists in this project');
    }
    throw e;
  }
}

export async function updateDeviceTarget(id: string, body: DeviceTargetSaveBody) {
  const existing = await getRawDeviceTarget(id);
  if (!existing) throw new HttpError(404, 'not_found', 'device target not found');
  const remote = normalizeRemoteFields(body, existing);
  try {
    const rows = await db.update(deviceTargets).set({
      name: body.name.trim(),
      mobileOs: body.mobileOs,
      deviceRef: body.deviceRef.trim(),
      appBundleId: body.appBundleId ?? null,
      appPath: body.appPath ?? null,
      launchArgs: body.launchArgs ?? [],
      remoteEndpoint: remote.remoteEndpoint,
      remoteAuthToken: remote.remoteAuthToken,
      updatedAt: new Date(),
    }).where(eq(deviceTargets.id, id)).returning();
    return maskTarget(rows[0]!);
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
      throw new HttpError(409, 'name_conflict', 'device target name already exists in this project');
    }
    throw e;
  }
}

export async function deleteDeviceTarget(id: string) {
  const deleted = await db.delete(deviceTargets).where(eq(deviceTargets.id, id)).returning({ id: deviceTargets.id });
  if (deleted.length === 0) throw new HttpError(404, 'not_found', 'device target not found');
}

/** Reference count before delete (mobile cases bound to this device target; after delete FK set null unbinds automatically, the count only feeds the confirm dialog). */
export async function deviceTargetUsage(id: string): Promise<{ caseCount: number }> {
  const rows = await db.select({ id: testCases.id }).from(testCases).where(eq(testCases.mobileDeviceTargetId, id));
  return { caseCount: rows.length };
}
