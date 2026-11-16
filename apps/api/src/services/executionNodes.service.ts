/**
 * Execution node domain service: CRUD for remote desktop-execution hosts.
 *
 * An execution node is a machine hosting the desktop SUT (Electron) whose DevTools CDP is exposed
 * through a token-authed TCP relay. The relay auth token is stored AES-256-GCM as {c,i,t} and is
 * always masked on the way out; only the executor-facing resolver and the probe return it in
 * plaintext (in memory, never persisted back).
 */
import { chromium, type Browser } from 'playwright-core';
import { asc, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { executionNodes, testCases } from '../db/schema.js';
import { HttpError } from '../middleware/errorHandler.js';
import { encrypt, decrypt } from '../lib/secret-crypto.js';
import { TOKEN_MASK } from './deviceTargets.service.js';

/** AES-256-GCM triplet stored in execution_nodes.auth_token. */
export interface NodeAuthToken {
  c: string;
  i: string;
  t: string;
}

export interface ExecutionNodeSaveBody {
  name: string;
  host: string;
  port: number;
  /** Relay auth token: plaintext in, never stored or returned in plaintext. */
  authToken?: string | null;
  enabled?: boolean;
}

/** Executor-facing view of an execution node: the relay auth token is decrypted here. */
export interface ResolvedExecutionNode {
  id: string;
  name: string;
  host: string;
  port: number;
  authToken: string | null;
  enabled: boolean;
}

function encryptToken(plain: string): NodeAuthToken {
  const e = encrypt(plain);
  return { c: e.ciphertext.toString('base64'), i: e.iv.toString('base64'), t: e.tag.toString('base64') };
}

function decryptToken(triplet: NodeAuthToken): string {
  return decrypt({
    ciphertext: Buffer.from(triplet.c, 'base64'),
    iv: Buffer.from(triplet.i, 'base64'),
    tag: Buffer.from(triplet.t, 'base64'),
  });
}

/** Output masking: the stored token becomes the placeholder plus a hasAuthToken flag,
 *  so a caller can tell "encrypted and saved" without reverse-parsing the placeholder. */
function maskNode(row: typeof executionNodes.$inferSelect) {
  const hasAuthToken = Boolean(row.authToken);
  return {
    ...row,
    authToken: hasAuthToken ? TOKEN_MASK : null,
    hasAuthToken,
  };
}

/** Save-time normalization of the relay auth token.
 *  - a non-empty plaintext is encrypted
 *  - an empty input keeps the previous ciphertext (no-overwrite semantics, same as device targets)
 *  - the masked placeholder is rejected — it is a display value, not a secret
 *  Unlike device targets (which have an env-var escape for single-machine setups), a node token is
 *  mandatory: the relay always runs on another host, so an unauthenticated CDP relay on the LAN is
 *  not an accepted configuration. */
function normalizeAuthToken(
  body: ExecutionNodeSaveBody,
  prev?: NodeAuthToken | null,
): NodeAuthToken {
  if (body.authToken === TOKEN_MASK) {
    throw new HttpError(400, 'invalid_auth_token', '鉴权 token 不能是掩码值');
  }
  if (typeof body.authToken === 'string' && body.authToken.length > 0) {
    return encryptToken(body.authToken);
  }
  if (prev) return prev;
  throw new HttpError(400, 'missing_auth_token', '执行节点必须提供中继鉴权 token');
}

async function getRawExecutionNode(id: string) {
  const rows = await db.select().from(executionNodes).where(eq(executionNodes.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function listExecutionNodes(projectId: string) {
  const rows = await db.select().from(executionNodes).where(eq(executionNodes.projectId, projectId)).orderBy(asc(executionNodes.createdAt));
  return rows.map(maskNode);
}

export async function getExecutionNode(id: string) {
  const row = await getRawExecutionNode(id);
  return row ? maskNode(row) : null;
}

/** Executor-side resolution: the relay auth token comes back decrypted for the engine/probe. */
export async function resolveExecutionNode(id: string): Promise<ResolvedExecutionNode | null> {
  const row = await getRawExecutionNode(id);
  if (!row) return null;
  let authToken: string | null = null;
  if (row.authToken) {
    try {
      authToken = decryptToken(row.authToken);
    } catch (e) {
      throw new HttpError(500, 'node_auth_token_decrypt_failed', `执行节点鉴权 token 解密失败：${(e as Error).message}`);
    }
  }
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    authToken,
    enabled: row.enabled,
  };
}

export async function createExecutionNode(projectId: string, body: ExecutionNodeSaveBody) {
  const token = normalizeAuthToken(body);
  try {
    const rows = await db.insert(executionNodes).values({
      projectId,
      name: body.name.trim(),
      host: body.host.trim(),
      port: body.port,
      authToken: token,
      enabled: body.enabled ?? true,
    }).returning();
    return maskNode(rows[0]!);
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
      throw new HttpError(409, 'name_conflict', 'execution node name already exists in this project');
    }
    throw e;
  }
}

export async function updateExecutionNode(id: string, body: ExecutionNodeSaveBody) {
  const existing = await getRawExecutionNode(id);
  if (!existing) throw new HttpError(404, 'not_found', 'execution node not found');
  const token = normalizeAuthToken(body, existing.authToken ?? null);
  try {
    const rows = await db.update(executionNodes).set({
      name: body.name.trim(),
      host: body.host.trim(),
      port: body.port,
      authToken: token,
      enabled: body.enabled ?? existing.enabled,
      updatedAt: new Date(),
    }).where(eq(executionNodes.id, id)).returning();
    return maskNode(rows[0]!);
  } catch (e: unknown) {
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
      throw new HttpError(409, 'name_conflict', 'execution node name already exists in this project');
    }
    throw e;
  }
}

export async function deleteExecutionNode(id: string) {
  const deleted = await db.delete(executionNodes).where(eq(executionNodes.id, id)).returning({ id: executionNodes.id });
  if (deleted.length === 0) throw new HttpError(404, 'not_found', 'execution node not found');
}

/** Reference count before delete (desktop cases bound to this node; after delete FK set null unbinds automatically, the count only feeds the confirm dialog). */
export async function executionNodeUsage(id: string): Promise<{ caseCount: number }> {
  const rows = await db.select({ id: testCases.id }).from(testCases).where(eq(testCases.desktopNodeId, id));
  return { caseCount: rows.length };
}

/** Probe a node: connect through the relay and list the Electron app's windows.
 *  Disconnect-only teardown (browser.close() on a connectOverCDP browser closes the transport,
 *  never the remote app). */
export async function probeExecutionNode(id: string): Promise<{ ok: boolean; windows: Array<{ title: string; url: string }>; error?: string }> {
  const node = await resolveExecutionNode(id);
  if (!node) throw new HttpError(404, 'not_found', 'execution node not found');
  if (!node.enabled) {
    throw new HttpError(409, 'node_disabled', '执行节点已停用，先启用再探测');
  }
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(
      `http://${node.host}:${node.port}`,
      {
        ...(node.authToken ? { headers: { Authorization: `Bearer ${node.authToken}` } } : {}),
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
