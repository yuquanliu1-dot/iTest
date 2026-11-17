import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { randomUUID } from 'node:crypto';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';
import type { SpaceToolsContext } from '../src/pi/space/tools/context.js';
import type { ToolExecutor } from '../src/pi/tools.js';
import { resolveConfirmation } from '../src/pi/space/confirm.js';

// Note: the buildEnvironmentsTools chain statically imports db/client (DATABASE_URL only points at the container inside beforeAll),
// so it must be dynamically imported inside the test body (same pattern as space-tools-cases.test.ts), otherwise queries hit the default local DB.
async function toolOf(ctx: SpaceToolsContext): Promise<ToolExecutor> {
  return (await import('../src/pi/space/tools/environments.js')).buildEnvironmentsTools(ctx)[0]!;
}

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

function makeCtx(over: Partial<SpaceToolsContext> = {}): { ctx: SpaceToolsContext; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const ctx: SpaceToolsContext = {
    threadId: randomUUID(), versionId: '', projectId: '', repo: { cwd: null, issue: null, noRepo: false },
    emit: (e) => events.push(e), ...over,
  };
  return { ctx, events };
}

/** execute runs async DB queries before confirm → poll and wait for confirm_request. */
async function untilConfirm(events: Array<Record<string, unknown>>): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const e = events.find((x) => x.type === 'confirm_request');
    if (e) return String(e.confirmId);
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('confirm_request not emitted');
}

describe('manage_environments 工具', () => {
  it('upsert 新建环境+db 对象(拒绝明文密码);set_secret 确认后密文落库,任何出口无明文', async () => {
    const seed = await seedProject(pool);
    const { ctx, events } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);

    const rejectedPayload = await tool.execute({
      action: 'upsert', name: '生产',
      objects: [{ objectType: 'db', payload: { host: 'h', dbName: 'd', user: 'u', password: 'SUPER-SECRET' } }],
    });
    expect(rejectedPayload).toMatchObject({ ok: false });
    expect((rejectedPayload as { error: string }).error).toContain('set_secret');
    expect(JSON.stringify(events)).not.toContain('SUPER-SECRET');

    const created = await tool.execute({
      action: 'upsert', name: '生产',
      objects: [
        { objectType: 'db', payload: { host: 'h', dbName: 'd', user: 'u' }, isDefault: true },
        { objectType: 'web', payload: { name: 'web', scheme: 'https', host: 'prod.example.com' } },
      ],
    });
    expect(created.ok).toBe(true);
    expect((created as { data: string }).data).not.toContain('SUPER-SECRET');
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='生产'`)).rows[0]!.id as string;
    const objId = (await pool.query(`SELECT id FROM environment_objects WHERE environment_id=$1 AND object_type='db'`, [envId])).rows[0]!.id as string;

    events.length = 0;
    const secret = tool.execute({ action: 'set_secret', environmentId: envId, objectType: 'db', value: 'SUPER-SECRET' });
    const cid = await untilConfirm(events);
    const req = events.find((e) => e.type === 'confirm_request') as Record<string, unknown>;
    expect(String(req.summary)).not.toContain('SUPER-SECRET'); // the summary never echoes plaintext
    expect(String(req.risk)).toBe('secret');
    resolveConfirmation(cid, true);
    expect(await secret).toMatchObject({ ok: true, data: '凭据已加密保存' });

    const raw = (await pool.query(`SELECT payload FROM environment_objects WHERE id=$1`, [objId])).rows[0]!.payload as { secret: { c: string; i: string; t: string } };
    expect(raw.secret.c).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain('SUPER-SECRET');
    expect(JSON.stringify(events)).not.toContain('SUPER-SECRET');

    const list = await tool.execute({ action: 'list' });
    expect((list as { data: string }).data).toContain('••••••••');
    expect((list as { data: string }).data).toContain('"host": "prod.example.com"');
  }, 30_000);

  it('set_secret 被拒 → payload 无 secret;对象不存在 → 不进确认直接报错', async () => {
    const seed = await seedProject(pool);
    const { ctx, events } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);
    await tool.execute({ action: 'upsert', name: '灰度' });
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='灰度'`)).rows[0]!.id as string;

    const missing = await tool.execute({ action: 'set_secret', environmentId: envId, objectType: 'db', value: 'x' });
    expect(missing).toMatchObject({ ok: false });
    expect((missing as { error: string }).error).toContain('先');

    events.length = 0;
    const pending = await tool.execute({ action: 'set_secret', environmentId: envId, objectType: 'ssh', label: '默认', value: 'k' });
    // ssh object doesn't exist → no confirmation, direct error
    expect(pending).toMatchObject({ ok: false });
    expect(events.find((e) => e.type === 'confirm_request')).toBeUndefined();

    await tool.execute({ action: 'upsert', environmentId: envId, objects: [{ objectType: 'ssh', payload: { host: 's', user: 'u', authType: 'password' } }] });
    events.length = 0;
    const p2 = tool.execute({ action: 'set_secret', environmentId: envId, objectType: 'ssh', value: 'SYS-KEY' });
    resolveConfirmation(await untilConfirm(events), false);
    expect(await p2).toMatchObject({ ok: false, error: '用户取消了该操作' });
    const raw = (await pool.query(
      `SELECT o.payload FROM environment_objects o JOIN test_environments e ON e.id=o.environment_id WHERE e.id=$1 AND o.object_type='ssh'`, [envId],
    )).rows[0]!.payload as { secret?: unknown };
    expect(raw.secret).toBeUndefined();
  }, 30_000);

  it('upsert 更新:拒绝 → 取消且环境不变;确认 → 生效且 stage 用确认时同一 diff;仅对象合并(patch 空)不进确认', async () => {
    const seed = await seedProject(pool);
    const { ctx, events } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);
    await tool.execute({ action: 'upsert', name: '灰度环境' });
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='灰度环境'`)).rows[0]!.id as string;

    events.length = 0;
    const rejected = tool.execute({ action: 'upsert', environmentId: envId, name: '改名环境', isDefault: true });
    await untilConfirm(events);
    const req = events.find((e) => e.type === 'confirm_request') as Record<string, unknown>;
    expect(req).toMatchObject({ toolName: 'manage_environments', action: 'upsert', risk: 'update', summary: '更新环境「灰度环境」' });
    expect(String(req.diff)).toContain('name: 灰度环境 → 改名环境');
    expect(String(req.diff)).toContain('isDefault: false → true');
    resolveConfirmation(String(req.confirmId), false);
    expect(await rejected).toMatchObject({ ok: false, error: '用户取消了该操作' });
    const row = (await pool.query(`SELECT name, is_default FROM test_environments WHERE id=$1`, [envId])).rows[0]!;
    expect(row.name).toBe('灰度环境');
    expect(row.is_default).toBe(false);

    events.length = 0;
    const approved = tool.execute({ action: 'upsert', environmentId: envId, name: '改名环境', isDefault: true });
    resolveConfirmation(await untilConfirm(events), true);
    expect(await approved).toMatchObject({ ok: true });
    const stage = events.find((e) => e.type === 'stage') as { diff?: string };
    expect(stage.diff).toContain('name: 灰度环境 → 改名环境');
    expect((await pool.query(`SELECT name, is_default FROM test_environments WHERE id=$1`, [envId])).rows[0]).toMatchObject({ name: '改名环境', is_default: true });

    // Empty patch, objects-only merge → stays auto-executing, no confirmation
    events.length = 0;
    const objOnly = await tool.execute({ action: 'upsert', environmentId: envId, objects: [{ objectType: 'db', payload: { host: 'h' } }] });
    expect(objOnly).toMatchObject({ ok: true });
    expect(events.find((e) => e.type === 'confirm_request')).toBeUndefined();
  }, 30_000);

  it('delete:summary 带引用计数;确认后环境删除且用例引用置空', async () => {
    const seed = await seedProject(pool);
    const { ctx, events } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);
    await tool.execute({ action: 'upsert', name: '要删的环境' });
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='要删的环境'`)).rows[0]!.id as string;
    await pool.query(
      `INSERT INTO test_cases(group_id, version_id, title, default_env_id) SELECT id,$1,'c',$2 FROM groups WHERE project_id=$3 LIMIT 1`,
      [seed.versionId, envId, seed.projectId],
    );

    events.length = 0;
    const pending = tool.execute({ action: 'delete', environmentId: envId });
    const cid = await untilConfirm(events);
    const req = events.find((e) => e.type === 'confirm_request') as { summary: string };
    expect(req.summary).toContain('要删的环境');
    expect(req.summary).toContain('1 个用例');
    resolveConfirmation(cid, true);
    expect(await pending).toMatchObject({ ok: true });
    expect((await pool.query(`SELECT id FROM test_environments WHERE id=$1`, [envId])).rowCount).toBe(0);
    expect((await pool.query(`SELECT default_env_id FROM test_cases WHERE title='c'`)).rows[0]!.default_env_id).toBeNull();
  }, 30_000);

  it('upsert 新建环境+web 对象:object_type=web,payload.name 落库,isDefault=true', async () => {
    const seed = await seedProject(pool);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);

    const created = await tool.execute({
      action: 'upsert', name: 'web 环境',
      objects: [{ objectType: 'web', label: '后端服务', payload: { name: 'backend', scheme: 'http', host: '1.2.3.4', port: 8080 }, isDefault: true }],
    });
    expect(created.ok).toBe(true);
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='web 环境'`)).rows[0]!.id as string;
    const rows = (await pool.query(`SELECT object_type, label, payload, is_default FROM environment_objects WHERE environment_id=$1`, [envId])).rows as Array<{
      object_type: string; label: string; payload: { name?: string }; is_default: boolean;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.object_type).toBe('web');
    expect(rows[0]!.label).toBe('后端服务');
    expect(rows[0]!.payload.name).toBe('backend');
    expect(rows[0]!.is_default).toBe(true);
  }, 30_000);

  it('upserts a mobile object with a token', async () => {
    const seed = await seedProject(pool);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);

    const created = await tool.execute({
      action: 'upsert', name: '移动环境',
      objects: [{ objectType: 'mobile', label: 'iPhone 15', payload: { os: 'ios', deviceRef: 'udid-001', token: 'PLAIN-TOKEN' } }],
    });
    expect(created.ok).toBe(true);
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='移动环境'`)).rows[0]!.id as string;
    const raw = (await pool.query(`SELECT payload FROM environment_objects WHERE environment_id=$1 AND object_type='mobile'`, [envId])).rows[0]!.payload as {
      token?: unknown; secret: { c: string; i: string; t: string };
    };
    // The plaintext token must never be persisted: only the encrypted AES triplet remains
    expect(raw.secret.c).toBeTruthy();
    expect(raw.secret.i).toBeTruthy();
    expect(raw.secret.t).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain('PLAIN-TOKEN');

    const list = await tool.execute({ action: 'list' });
    expect((list as { data: string }).data).not.toContain('PLAIN-TOKEN');
    const envs = JSON.parse((list as { data: string }).data) as Array<{ objects: Array<{ label: string; hasSecret: boolean; payload: { secret?: unknown } }> }>;
    const mobile = envs.flatMap((e) => e.objects).find((o) => o.label === 'iPhone 15')!;
    expect(mobile.hasSecret).toBe(true);
    expect(mobile.payload.secret).toBe('••••••••');
  }, 30_000);

  it('probes a desktop object', async () => {
    const seed = await seedProject(pool);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await toolOf(ctx);

    const created = await tool.execute({
      action: 'upsert', name: '桌面环境',
      objects: [{ objectType: 'desktop', label: '工位机', payload: { host: '127.0.0.1', port: 1 } }],
    });
    expect(created.ok).toBe(true);
    const envId = (await pool.query(`SELECT id FROM test_environments WHERE name='桌面环境'`)).rows[0]!.id as string;
    const objId = (await pool.query(`SELECT id FROM environment_objects WHERE environment_id=$1 AND object_type='desktop'`, [envId])).rows[0]!.id as string;

    // Dead relay port (connection refused instantly) → the probe convention: ok:false + non-empty error, never a throw
    const probed = await tool.execute({ action: 'probe', objectId: objId });
    expect(probed.ok).toBe(true);
    const data = JSON.parse((probed as { data: string }).data) as { ok: boolean; windows: unknown[]; error?: string };
    expect(data.ok).toBe(false);
    expect(typeof data.error).toBe('string');
    expect((data.error ?? '').length).toBeGreaterThan(0);
  }, 30_000);
});
