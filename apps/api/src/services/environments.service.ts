/**
 * Environment domain service: CRUD for environments and their objects (db/ssh/web).
 * Secrets are stored AES-256-GCM as {c,i,t} in payload.secret; outputs always go through maskObjectPayload for masking.
 * User visibility (assertProjectVisible/assertEnvironmentVisible) is the caller's job (HTTP boundary).
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { chromium, type Browser } from 'playwright-core';
import { VAR_NAME_RE, dialectFromJdbcUrl } from '@itest/shared';
import { db } from '../db/client.js';
import { environmentObjects, executionPlans, planCaseGroups, testCases, testEnvironments } from '../db/schema.js';
import { HttpError } from '../middleware/errorHandler.js';
import { encrypt, decrypt, hasSecretTriplet } from '../lib/secret-crypto.js';
import { attachCreators, attachCreator } from '../lib/creator.js';

export const OBJECT_MASK = '••••••••';
const OBJECT_TYPES = ['db', 'ssh', 'web', 'mobile', 'desktop'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

/** Output masking: payload.secret (AES triplet) → OBJECT_MASK, plus a hasSecret flag so the frontend
 *  can tell "encrypted and saved" without reverse-parsing the masked secret. */
export function maskObjectPayload(row: typeof environmentObjects.$inferSelect) {
  const raw = (row.payload ?? {}) as Record<string, unknown>;
  const hasSecret = Boolean(raw.secret);
  const payload = { ...raw };
  if (hasSecret) payload.secret = OBJECT_MASK;
  return { ...row, payload, hasSecret };
}

/**
 * Input normalization: payload.password / payload.privateKey plaintext → encrypted into payload.secret;
 * when absent (left empty) → keep prev's old ciphertext (no-overwrite semantics). The secret field in the input is
 * always dropped (including the OBJECT_MASK placeholder — it's a masked value and must never be written back as real).
 * ssh picks which plaintext field to encrypt by authType (password / privateKey); db / web use password;
 * mobile / desktop use token.
 * Since 0041 web carries app login credentials: user / loginUrl pass through as-is, password is encrypted into payload.secret.
 */
export function normalizeObjectPayload(
  objectType: ObjectType,
  payload: Record<string, unknown>,
  prev?: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...payload };
  // The input's secret is always dropped — it may be a masked string and is never written back
  delete out.secret;
  const plain = objectType === 'ssh'
    ? (out.authType === 'password' ? out.password : out.privateKey)
    : objectType === 'mobile' || objectType === 'desktop'
      ? out.token
      : out.password;
  delete out.password;
  delete out.privateKey;
  // The plaintext token of a mobile / desktop object must never be persisted.
  delete out.token;
  if (typeof plain === 'string' && plain.length > 0) {
    const e = encrypt(plain);
    out.secret = { c: e.ciphertext.toString('base64'), i: e.iv.toString('base64'), t: e.tag.toString('base64') };
  } else if (prev?.secret && typeof prev.secret === 'object') {
    // Keep prev.secret only when it's a valid AES triplet (filters placeholder strings left behind by historical dirty data)
    out.secret = prev.secret;
  }
  return out;
}

/** web object payload validation: name may be empty (empty = default-only service, not referenceable) and when present must be
 *  variable-name characters ≤64; scheme http/https (default http); host required; port an optional integer. Name unique per environment. */
async function assertWebPayload(
  tx: Pick<typeof db, 'select'>,
  environmentId: string,
  payload: Record<string, unknown>,
  selfObjectId?: string,
) {
  const name = typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : null;
  if (name !== null && !VAR_NAME_RE.test(name)) {
    throw new HttpError(400, 'invalid_web_name', 'web 服务 name 只能包含字母、数字、下划线,且以字母或下划线开头');
  }
  // name capped at 64, aligned with test_cases.web_service_ref varchar(64)
  if (name !== null && name.length > 64) {
    throw new HttpError(400, 'invalid_web_name', 'web 服务 name 长度不能超过 64');
  }
  if (payload.scheme !== undefined && payload.scheme !== null && payload.scheme !== 'http' && payload.scheme !== 'https') {
    throw new HttpError(400, 'invalid_web_scheme', 'web 服务 scheme 只能是 http 或 https');
  }
  if (typeof payload.host !== 'string' || payload.host.trim().length === 0) {
    throw new HttpError(400, 'invalid_web_host', 'web 服务 host 不能为空');
  }
  if (payload.port !== undefined && payload.port !== null && !Number.isInteger(payload.port)) {
    throw new HttpError(400, 'invalid_web_port', 'web 服务 port 必须是整数');
  }
  // Since 0041 web may carry app login credentials (one-to-one): user/loginUrl/password optional, password is transient plaintext,
  // handed to normalizeObjectPayload to encrypt into payload.secret; only light type checks here.
  for (const k of ['user', 'loginUrl', 'password'] as const) {
    const v = payload[k];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      throw new HttpError(400, 'invalid_web_credentials', `web 服务 ${k} 必须是字符串`);
    }
  }
  if (name !== null) {
    const rows = await tx.select({ id: environmentObjects.id, payload: environmentObjects.payload }).from(environmentObjects)
      .where(eq(environmentObjects.environmentId, environmentId));
    const dup = rows.some((r) => {
      if (selfObjectId && r.id === selfObjectId) return false;
      const p = r.payload as Record<string, unknown>;
      return p?.name === name;
    });
    if (dup) throw new HttpError(409, 'web_name_conflict', `web 服务 name "${name}" 在该环境已存在`);
  }
}

/** Label uniqueness within (environment, objectType): the mobile / desktop reference key is the object label,
 *  so two objects of the same type sharing a label would make the reference ambiguous.
 *  Only enforced for mobile / desktop — db / ssh objects have never been label-checked, and existing
 *  production data may already contain duplicates.
 *  The label comparison is an exact, case-sensitive match: the label is the user-visible device name,
 *  so "iPhone" and "iphone" are two distinct objects. */
async function assertObjectLabelAvailable(
  tx: Pick<typeof db, 'select'>,
  environmentId: string,
  objectType: ObjectType,
  label: string,
  selfObjectId?: string,
) {
  const rows = await tx.select({ id: environmentObjects.id, label: environmentObjects.label })
    .from(environmentObjects)
    .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, objectType)));
  const dup = rows.some((r) => r.label === label && r.id !== selfObjectId);
  if (dup) {
    throw new HttpError(409, 'environment_object_label_conflict', `对象名称 "${label}" 在该环境的同类对象中已存在`);
  }
}

/** db object payload validation: dbType legal; host/dbName/user are strings; the url's jdbc dialect must not conflict with dbType.
 *
 *  Why it exists (2026-10-28 prod228 field test): db/syslog payloads had no validation at all before,
 *  and the AI tool's upsert stored whatever was written — a db object with `url: jdbc:mysql://…` but missing
 *  `dbType` got treated as PG at runtime ("default postgres") while dialing MySQL, and the resulting
 *  `Connection terminated unexpectedly` completely masked the real cause.
 *
 *  Two checks:
 *  1. When dbType is given explicitly it must be one of postgres/mysql/gauss100 (a misspelled value fails early —
 *     better than silently walking the default at runtime).
 *  2. When url is present its jdbc dialect must not conflict with dbType (jdbc:mysql:// + dbType=postgres
 *     is a self-contradictory config; reject it outright instead of letting it explode at runtime).
 *
 *  The validation target is the "merged payload". When an inherited url contradicts the caller-declared dbType,
 *  mergeDbPayload drops the stale url before validating — an unrelated field edit shouldn't be rejected by legacy metadata.
 */
function assertDbPayload(payload: Record<string, unknown>): void {
  const dbType = payload.dbType;
  if (dbType !== undefined && dbType !== null && dbType !== 'postgres' && dbType !== 'mysql' && dbType !== 'gauss100') {
    throw new HttpError(400, 'invalid_db_type', '数据库类型只能是 postgres、mysql 或 gauss100');
  }
  for (const k of ['host', 'dbName', 'user'] as const) {
    const v = payload[k];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      throw new HttpError(400, 'invalid_db_payload', `数据库对象 ${k} 必须是字符串`);
    }
  }
  const fromUrl = dialectFromJdbcUrl(payload.url);
  if (fromUrl && dbType !== undefined && dbType !== null && dbType !== fromUrl) {
    throw new HttpError(
      400, 'invalid_db_payload',
      `数据库类型 ${String(dbType)} 与 url 的库型（${fromUrl}）冲突`,
    );
  }
}

/** ssh object payload validation: host/user required strings; sshPort an optional integer; authType key|password.
 *  The credential itself (password / privateKey) is transient plaintext and never validated here — it is encrypted
 *  into payload.secret by normalizeObjectPayload. */
function assertSshPayload(payload: Record<string, unknown>): void {
  for (const k of ['host', 'user'] as const) {
    const v = payload[k];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      throw new HttpError(400, 'invalid_ssh_payload', `SSH 主机对象 ${k} 必须是字符串`);
    }
  }
  if (payload.host !== undefined && payload.host !== null && String(payload.host).trim().length === 0) {
    throw new HttpError(400, 'invalid_ssh_payload', 'SSH 主机对象 host 不能为空');
  }
  if (payload.user !== undefined && payload.user !== null && String(payload.user).trim().length === 0) {
    throw new HttpError(400, 'invalid_ssh_payload', 'SSH 主机对象 user 不能为空');
  }
  if (payload.sshPort !== undefined && payload.sshPort !== null && !Number.isInteger(payload.sshPort)) {
    throw new HttpError(400, 'invalid_ssh_payload', 'SSH 主机对象 sshPort 必须是整数');
  }
  if (payload.authType !== undefined && payload.authType !== null && payload.authType !== 'key' && payload.authType !== 'password') {
    throw new HttpError(400, 'invalid_ssh_payload', 'SSH 主机对象 authType 只能是 key 或 password');
  }
}

/** mobile object payload validation: os must be ios|android; deviceRef must be a non-empty string;
 *  remoteEndpoint is optional (empty = local simulator). The token is transient plaintext
 *  (encrypted into payload.secret by normalizeObjectPayload) and is never validated here —
 *  the "remote endpoint without token" rule is an execution-time check (the old device-target form
 *  rejected it at save time; environments no longer do). */
function assertMobilePayload(payload: Record<string, unknown>): void {
  if (payload.os !== 'ios' && payload.os !== 'android') {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 os 只能是 ios 或 android');
  }
  if (typeof payload.deviceRef !== 'string' || payload.deviceRef.trim().length === 0) {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 deviceRef 不能为空');
  }
  if (payload.remoteEndpoint !== undefined && payload.remoteEndpoint !== null && typeof payload.remoteEndpoint !== 'string') {
    throw new HttpError(400, 'invalid_mobile_payload', '移动端对象 remoteEndpoint 必须是字符串');
  }
}

/** desktop object payload validation: host must be a non-empty string; port must be an integer 1..65535;
 *  enabled is an optional boolean. The token is transient plaintext (encrypted into payload.secret). */
function assertDesktopPayload(payload: Record<string, unknown>): void {
  if (typeof payload.host !== 'string' || payload.host.trim().length === 0) {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 host 不能为空');
  }
  if (!Number.isInteger(payload.port) || (payload.port as number) < 1 || (payload.port as number) > 65535) {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 port 必须是 1-65535 的整数');
  }
  if (payload.enabled !== undefined && payload.enabled !== null && typeof payload.enabled !== 'boolean') {
    throw new HttpError(400, 'invalid_desktop_payload', '桌面端对象 enabled 必须是布尔值');
  }
}

/** db payload merge (used by update / the upsert-existing branch): inherits prev's metadata (url, type, and other fields the UI doesn't show).
 *
 *  The stale url is dropped only when "the caller explicitly declared a dbType that contradicts the inherited url" —
 *  dbType is the authoritative dialect (resolveDbDialect prefers dbType too); keeping a contradictory url only misleads.
 *  When the caller brings its own url, the caller wins and nothing is dropped.
 */
function mergeDbPayload(prev: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...prev, ...incoming };
  if (incoming.url === undefined && incoming.dbType !== undefined) {
    const fromPrevUrl = dialectFromJdbcUrl(prev.url);
    if (fromPrevUrl && fromPrevUrl !== incoming.dbType) delete merged.url;
  }
  return merged;
}

export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

async function objectsOf(environmentId: string) {
  const rows = await db.select().from(environmentObjects)
    .where(eq(environmentObjects.environmentId, environmentId))
    .orderBy(asc(environmentObjects.createdAt));
  return rows.map(maskObjectPayload);
}

export async function listEnvironments(projectId: string) {
  const envs = await db.select().from(testEnvironments)
    .where(eq(testEnvironments.projectId, projectId))
    .orderBy(asc(testEnvironments.createdAt));
  const objs = envs.length
    ? await db.select().from(environmentObjects)
        .where(inArray(environmentObjects.environmentId, envs.map((e) => e.id)))
        .orderBy(asc(environmentObjects.createdAt))
    : [];
  const byEnv = new Map<string, typeof objs>();
  for (const o of objs) {
    const list = byEnv.get(o.environmentId) ?? [];
    list.push(o);
    byEnv.set(o.environmentId, list);
  }
  return attachCreators(envs.map((e) => ({ ...e, objects: (byEnv.get(e.id) ?? []).map(maskObjectPayload) })));
}

export async function getEnvironment(environmentId: string) {
  const env = (await db.select().from(testEnvironments).where(eq(testEnvironments.id, environmentId)).limit(1))[0];
  if (!env) return null;
  return attachCreator({ ...env, objects: await objectsOf(env.id) });
}

export async function createEnvironment(
  projectId: string,
  input: { name: string; objects?: Array<{ objectType: ObjectType; label?: string; payload: Record<string, unknown>; isDefault?: boolean }> },
  createdByUserId?: string | null,
) {
  return db.transaction(async (tx) => {
    const inserted = (await tx.insert(testEnvironments).values({ projectId, name: input.name, ...(createdByUserId ? { createdByUserId } : {}) }).returning())[0]!;
    if (input.objects?.length) {
      // Validate each object before inserting: web objects go through assertWebPayload; later checks in the same transaction
      // can see already-inserted rows, so two same-named web objects in one request are both rejected (409).
      for (const o of input.objects) {
        if (o.objectType === 'web') {
          await assertWebPayload(tx, inserted.id, o.payload);
        }
        if (o.objectType === 'ssh') {
          assertSshPayload(o.payload);
        }
        if (o.objectType === 'mobile') {
          assertMobilePayload(o.payload);
          await assertObjectLabelAvailable(tx, inserted.id, 'mobile', o.label ?? '默认');
        }
        if (o.objectType === 'desktop') {
          assertDesktopPayload(o.payload);
          await assertObjectLabelAvailable(tx, inserted.id, 'desktop', o.label ?? '默认');
        }
        await tx.insert(environmentObjects).values({
          environmentId: inserted.id,
          objectType: o.objectType,
          label: o.label ?? '默认',
          payload: normalizeObjectPayload(o.objectType, o.payload),
          isDefault: o.isDefault ?? false,
        });
      }
    }
    return inserted;
  }).catch((e) => {
    if (isUniqueViolation(e)) throw new HttpError(409, 'name_conflict', 'environment name already exists in this project');
    throw e;
  });
}

export async function updateEnvironment(environmentId: string, patch: { name?: string; isDefault?: boolean }) {
  const row = await db.transaction(async (tx) => {
    const env = (await tx.select().from(testEnvironments).where(eq(testEnvironments.id, environmentId)).limit(1))[0];
    if (!env) throw new HttpError(404, 'not_found', 'environment not found');
    if (patch.isDefault === true) {
      await tx.update(testEnvironments).set({ isDefault: false }).where(eq(testEnvironments.projectId, env.projectId));
    }
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.isDefault !== undefined) update.isDefault = patch.isDefault;
    return (await tx.update(testEnvironments).set(update).where(eq(testEnvironments.id, environmentId)).returning())[0]!;
  }).catch((e) => {
    if (isUniqueViolation(e)) throw new HttpError(409, 'name_conflict', 'environment name already exists in this project');
    throw e;
  });
  return { ...row, objects: await objectsOf(row.id) };
}

/** Reference count before delete (case default environments + plan group environments). */
export async function environmentUsage(environmentId: string): Promise<{ caseCount: number; planCount: number }> {
  const caseCount = (await db.select({ id: testCases.id }).from(testCases).where(eq(testCases.defaultEnvId, environmentId))).length;
  const planCount = (await db.selectDistinct({ id: executionPlans.id }).from(executionPlans)
    .innerJoin(planCaseGroups, eq(planCaseGroups.planId, executionPlans.id))
    .where(eq(planCaseGroups.environmentId, environmentId))).length;
  return { caseCount, planCount };
}

export async function deleteEnvironment(environmentId: string): Promise<void> {
  const deleted = await db.delete(testEnvironments).where(eq(testEnvironments.id, environmentId)).returning({ id: testEnvironments.id });
  if (deleted.length === 0) throw new HttpError(404, 'not_found', 'environment not found');
}

/** Creates an object (insert semantics, matching the original route POST /environments/:id/objects). */
export async function insertEnvironmentObject(
  environmentId: string,
  input: { objectType: ObjectType; label?: string; payload: Record<string, unknown>; isDefault?: boolean },
) {
  const row = await db.transaction(async (tx) => {
    if (input.objectType === 'web') {
      await assertWebPayload(tx, environmentId, input.payload);
    }
    if (input.objectType === 'db') {
      assertDbPayload(input.payload);
    }
    if (input.objectType === 'ssh') {
      assertSshPayload(input.payload);
    }
    if (input.objectType === 'mobile') {
      assertMobilePayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'mobile', input.label ?? '默认');
    }
    if (input.objectType === 'desktop') {
      assertDesktopPayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'desktop', input.label ?? '默认');
    }
    if (input.isDefault) {
      await tx.update(environmentObjects).set({ isDefault: false })
        .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, input.objectType)));
    }
    return (await tx.insert(environmentObjects).values({
      environmentId,
      objectType: input.objectType,
      label: input.label ?? '默认',
      payload: normalizeObjectPayload(input.objectType, input.payload),
      isDefault: input.isDefault ?? false,
    }).returning())[0]!;
  });
  return maskObjectPayload(row);
}

/** Upsert (tool semantics): when the same (environmentId, objectType, label) exists, merge the payload (keeping the old ciphertext); otherwise create. */
export async function upsertEnvironmentObject(
  environmentId: string,
  input: { objectType: ObjectType; label?: string; payload: Record<string, unknown>; isDefault?: boolean },
) {
  const label = input.label ?? '默认';
  const row = await db.transaction(async (tx) => {
    if (input.isDefault) {
      await tx.update(environmentObjects).set({ isDefault: false })
        .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, input.objectType)));
    }
    const existing = (await tx.select().from(environmentObjects)
      .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, input.objectType), eq(environmentObjects.label, label)))
      .limit(1))[0];
    if (existing) {
      const prev = (existing.payload ?? {}) as Record<string, unknown>;
      if (input.objectType === 'web') {
        // Validate after merging: partial-field upserts rely on the merge to fill in (e.g. changing only port), so the raw input can't be validated as the whole
        await assertWebPayload(tx, environmentId, { ...prev, ...input.payload }, existing.id);
      }
      // prev is the raw row read straight from the DB (ciphertext triplet included), not the masked row — pass it directly into normalizeObjectPayload
      // input.payload usually comes from the caller (AI tool / HTTP input) and carries no secret
      const merged = input.objectType === 'db' ? mergeDbPayload(prev, input.payload) : { ...prev, ...input.payload };
      if (input.objectType === 'db') {
        assertDbPayload(merged);
      }
      if (input.objectType === 'ssh') {
        assertSshPayload(merged);
      }
      if (input.objectType === 'mobile') {
        assertMobilePayload(merged);
      }
      if (input.objectType === 'desktop') {
        assertDesktopPayload(merged);
      }
      const payload = normalizeObjectPayload(input.objectType, merged, prev);
      const update: Record<string, unknown> = { payload, updatedAt: new Date() };
      if (input.isDefault !== undefined) update.isDefault = input.isDefault;
      return (await tx.update(environmentObjects).set(update).where(eq(environmentObjects.id, existing.id)).returning())[0]!;
    }
    if (input.objectType === 'web') {
      await assertWebPayload(tx, environmentId, input.payload);
    }
    if (input.objectType === 'db') {
      assertDbPayload(input.payload);
    }
    if (input.objectType === 'ssh') {
      assertSshPayload(input.payload);
    }
    if (input.objectType === 'mobile') {
      assertMobilePayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'mobile', label);
    }
    if (input.objectType === 'desktop') {
      assertDesktopPayload(input.payload);
      await assertObjectLabelAvailable(tx, environmentId, 'desktop', label);
    }
    return (await tx.insert(environmentObjects).values({
      environmentId,
      objectType: input.objectType,
      label,
      payload: normalizeObjectPayload(input.objectType, input.payload),
      isDefault: input.isDefault ?? false,
    }).returning())[0]!;
  });
  return maskObjectPayload(row);
}

export async function updateEnvironmentObject(objectId: string, patch: { label?: string; payload?: Record<string, unknown> }) {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  const prev = (existing.payload ?? {}) as Record<string, unknown>;
  // db objects merge prev: the payload's url(jdbc:…) and type are metadata the UI form doesn't show;
  // the form only sends dbType/host/port/dbName/user on each save — without the merge, saving would wipe the url,
  // and the url is exactly the fallback signal for "dialect when dbType is missing" (wiping it silently destroys the dialect evidence).
  // Merge only for db: web's payload is a user-clearable field set (clearing loginUrl must actually clear it),
  // and a blanket merge would resurrect cleared fields.
  const merged = patch.payload !== undefined && existing.objectType === 'db'
    ? mergeDbPayload(prev, patch.payload)
    : patch.payload;
  const payload = merged !== undefined
    ? normalizeObjectPayload(existing.objectType as ObjectType, merged, prev)
    : undefined;
  if (payload !== undefined && existing.objectType === 'web') {
    await assertWebPayload(db, existing.environmentId, payload, objectId);
  }
  if (payload !== undefined && existing.objectType === 'db') {
    assertDbPayload(payload);
  }
  if (payload !== undefined && existing.objectType === 'ssh') {
    assertSshPayload(payload);
  }
  if (payload !== undefined && existing.objectType === 'mobile') {
    assertMobilePayload(payload);
  }
  if (payload !== undefined && existing.objectType === 'desktop') {
    assertDesktopPayload(payload);
  }
  if (patch.label !== undefined && (existing.objectType === 'mobile' || existing.objectType === 'desktop')) {
    await assertObjectLabelAvailable(db, existing.environmentId, existing.objectType as ObjectType, patch.label, objectId);
  }
  const rows = await db.update(environmentObjects).set({
    ...(patch.label !== undefined ? { label: patch.label } : {}),
    ...(payload !== undefined ? { payload: payload as object, updatedAt: new Date() } : {}),
  }).where(eq(environmentObjects.id, objectId)).returning();
  return maskObjectPayload(rows[0]!);
}

export async function deleteEnvironmentObject(objectId: string): Promise<void> {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  await db.transaction(async (tx) => {
    await tx.delete(environmentObjects).where(eq(environmentObjects.id, objectId));
    if (existing.isDefault) {
      const sibling = (await tx.select({ id: environmentObjects.id }).from(environmentObjects)
        .where(and(eq(environmentObjects.environmentId, existing.environmentId), eq(environmentObjects.objectType, existing.objectType)))
        .orderBy(asc(environmentObjects.createdAt)).limit(1))[0];
      if (sibling) await tx.update(environmentObjects).set({ isDefault: true }).where(eq(environmentObjects.id, sibling.id));
    }
  });
}

/** Tool set_secret: replaces payload.secret (encrypted) directly, leaving every other field untouched. Returns the masked row. */
export async function setEnvironmentObjectSecret(objectId: string, plain: string) {
  const existing = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!existing) throw new HttpError(404, 'not_found', 'environment object not found');
  const e = encrypt(plain);
  const payload = {
    ...((existing.payload ?? {}) as Record<string, unknown>),
    secret: { c: e.ciphertext.toString('base64'), i: e.iv.toString('base64'), t: e.tag.toString('base64') },
  };
  const updated = (await db.update(environmentObjects).set({ payload: payload as object, updatedAt: new Date() })
    .where(eq(environmentObjects.id, objectId)).returning())[0]!;
  return maskObjectPayload(updated);
}

/** Locates an object by (environmentId, objectType, label) (used by the set_secret tool). Returns the raw row (ciphertext included). */
export async function findEnvironmentObject(environmentId: string, objectType: ObjectType, label?: string) {
  const row = (await db.select().from(environmentObjects)
    .where(and(eq(environmentObjects.environmentId, environmentId), eq(environmentObjects.objectType, objectType), eq(environmentObjects.label, label ?? '默认')))
    .limit(1))[0];
  return row ?? null;
}

/**
 * Connect to a desktop relay and list the SUT app's windows. Shared core of the stored-object probe
 * (probeEnvironmentObject) and the form-value probe route (POST /environments/probe-desktop).
 *
 * Teardown is disconnect-only: browser.close() on a connectOverCDP browser closes the transport,
 * never the remote app. A connection failure is reported as ok:false with the raw error text
 * (the established probe convention), never thrown.
 */
export async function probeDesktopRelay(
  host: string,
  port: number,
  token?: string,
): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(
      `http://${host}:${port}`,
      {
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        // Electron's CDP does not implement browser-context management: playwright's default
        // context init sends `Browser.setDownloadBehavior` with a browserContextId and the whole
        // connect fails with "Browser context management is not supported" (Electron 22 /
        // Chrome 108 on the SUT). noDefaults skips those default-context overrides, which neither
        // the probe nor step execution uses.
        noDefaults: true,
        timeout: 5000,
      },
    );
    const ctx = browser.contexts()[0];
    const pages = ctx?.pages() ?? [];
    const windows: Array<{ title: string; url: string }> = [];
    for (const p of pages) {
      windows.push({ title: await p.title().catch(() => ''), url: p.url() });
    }
    return { ok: true, windows };
  } catch (e) {
    return { ok: false, windows: [], error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

/**
 * Probe a stored desktop device object: load the row, check its gates (type/enabled), decrypt the
 * stored relay token, then list the remote Electron app's windows through the relay.
 *
 * A corrupt stored secret is NOT swallowed: the decrypt failure is re-thrown as an explicit
 * HttpError(500, 'invalid_object_secret'), because silently probing without the Authorization
 * header would report a misleading "relay unreachable" instead of "your stored credential is broken".
 */
export async function probeEnvironmentObject(objectId: string): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, objectId)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'environment object not found');
  if (row.objectType !== 'desktop') {
    throw new HttpError(400, 'invalid_object_type', '只有桌面端对象才能探测');
  }
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  const host = typeof payload.host === 'string' ? payload.host : '';
  const port = typeof payload.port === 'number' ? payload.port : Number.NaN;
  if (payload.enabled === false) {
    throw new HttpError(409, 'object_disabled', '桌面端已停用，先启用再探测');
  }
  // The relay token is stored as an AES triplet; a missing/incomplete triplet means "no token"
  // and the probe connects without an Authorization header. A present-but-corrupt triplet is a
  // broken stored credential — it must not degrade into an unauthenticated probe.
  let token: string | undefined;
  if (hasSecretTriplet(payload.secret)) {
    const s = payload.secret as { c: string; i: string; t: string };
    try {
      token = decrypt({
        ciphertext: Buffer.from(s.c, 'base64'),
        iv: Buffer.from(s.i, 'base64'),
        tag: Buffer.from(s.t, 'base64'),
      });
    } catch (e) {
      throw new HttpError(500, 'invalid_object_secret', '桌面端凭据解密失败，请重新保存 token');
    }
  }
  return probeDesktopRelay(host, port, token);
}
