/**
 * save_repair_result tool tests. The 'fixed' path is the heart of the auto-apply contract:
 * snapshot (raw rows) → policy gates (banned ops / patch-key allowlist / same-case) → preflight →
 * apply → staging cleared → repair row terminal with beforeSnapshot + appliedAt. Everything never
 * throws — failures come back as ok:false with a readable reason.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';
import type { SpaceToolsContext } from '../src/pi/space/tools/context.js';

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_case_ops (
      thread_id text NOT NULL,
      local_id text NOT NULL,
      version_id uuid NOT NULL,
      case_id uuid NOT NULL,
      op varchar(30) NOT NULL,
      payload jsonb NOT NULL,
      summary text NOT NULL,
      diff text,
      staged_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT ai_stage_case_ops_pk PRIMARY KEY(thread_id, local_id)
    )`);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

interface Fixture {
  ctx: SpaceToolsContext;
  events: Array<Record<string, unknown>>;
  caseId: string;
  stepId: string;
  repairId: string;
  originalInstruction: string;
  originalCompiled: unknown;
}

/** Seeds case + one step + a running repair row owned by a fresh repair thread; returns the fixture. */
async function seedRepairFixture(): Promise<Fixture> {
  const { groupId, versionId, projectId } = await seedProject(pool);
  const caseId = (await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title, url, expected_outcome) VALUES ($1, $2, '自愈目标用例', '/old', '旧预期') RETURNING id`,
    [groupId, versionId],
  )).rows[0]!.id as string;
  const originalInstruction = '旧指令：点击登录';
  const originalCompiled = [{ kind: 'click', locator: [{ strategy: 'role', value: 'button[name="登录"]' }] }];
  const stepId = (await pool.query(
    `INSERT INTO test_steps(case_id, "order", source, instruction, compiled) VALUES ($1, 1, 'manual', $2, $3::jsonb) RETURNING id`,
    [caseId, originalInstruction, JSON.stringify(originalCompiled)],
  )).rows[0]!.id as string;
  const threadId = randomUUID();
  const repairId = (await pool.query(
    `INSERT INTO case_repairs(case_id, version_id, batch_id, thread_id, status, "trigger") VALUES ($1, $2, $3, $4, 'running', 'manual') RETURNING id`,
    [caseId, versionId, randomUUID(), threadId],
  )).rows[0]!.id as string;
  const events: Array<Record<string, unknown>> = [];
  const ctx: SpaceToolsContext = {
    threadId,
    versionId,
    projectId,
    repo: { cwd: null, issue: null, noRepo: false },
    emit: (e) => events.push(e),
    createdByUserId: null,
    manager: false,
    purpose: 'repair',
  };
  return { ctx, events, caseId, stepId, repairId, originalInstruction, originalCompiled };
}

async function stageOp(threadId: string, versionId: string, caseId: string, localId: string, payload: unknown, summary = '自愈修改'): Promise<void> {
  const action = (payload as { action?: string }).action ?? 'update_step';
  await pool.query(
    `INSERT INTO ai_stage_case_ops(thread_id, local_id, version_id, case_id, op, payload, summary) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [threadId, localId, versionId, caseId, action, JSON.stringify(payload), summary],
  );
}

async function buildTool(ctx: SpaceToolsContext) {
  const { buildSaveRepairResultTool } = await import('../src/pi/space/tools/saveRepairResult.js');
  return buildSaveRepairResultTool(ctx);
}

describe('save_repair_result 工具', () => {
  it('fixed 全链:快照取原始行 → 策略闸 → preflight → apply → 暂存清空 → 行终态 fixed', async () => {
    const f = await seedRepairFixture();
    const localId = randomUUID();
    const newCompiled = [{ kind: 'click', locator: [{ strategy: 'testId', value: 'login-btn' }] }];
    await stageOp(f.ctx.threadId, f.ctx.versionId, f.caseId, localId, {
      action: 'update_step', stepId: f.stepId, caseId: f.caseId,
      instruction: '新指令：点击登录按钮', compiled: newCompiled,
    }, '修正定位');

    const tool = await buildTool(f.ctx);
    const r = await tool.execute({
      repairId: f.repairId, status: 'fixed', category: 'case_issue',
      summary: 'locator 失效,改为 testId 定位', replayVerified: true,
      appliedOpLocalIds: [localId], verifyNotes: '回放两步全部通过',
    });
    expect(r.ok).toBe(true);

    // The step really changed
    const step = (await pool.query(`SELECT instruction, compiled FROM test_steps WHERE id=$1`, [f.stepId])).rows[0]!;
    expect(step.instruction).toBe('新指令：点击登录按钮');
    expect(step.compiled).toEqual(newCompiled);
    // Staging rows are cleared + remove events emitted
    const staged = await pool.query(`SELECT local_id FROM ai_stage_case_ops WHERE thread_id=$1`, [f.ctx.threadId]);
    expect(staged.rows).toHaveLength(0);
    expect(f.events).toContainEqual(expect.objectContaining({ type: 'stage', kind: 'case_op', id: localId, action: 'remove' }));

    // The repair row carries the verdict + raw snapshot + appliedAt
    const row = (await pool.query(`SELECT status, category, result, applied_at, before_snapshot FROM case_repairs WHERE id=$1`, [f.repairId])).rows[0]!;
    expect(row.status).toBe('fixed');
    expect(row.category).toBe('case_issue');
    expect(row.applied_at).toBeTruthy();
    const snap = row.before_snapshot as { case: { id: string; url: string }; steps: Array<{ instruction: string; compiled: unknown }> };
    expect(snap.case.id).toBe(f.caseId);
    expect(snap.case.url).toBe('/old');
    expect(snap.steps).toHaveLength(1);
    // Snapshot equals the PRE-repair state (not the applied one)
    expect(snap.steps[0]!.instruction).toBe(f.originalInstruction);
    expect(snap.steps[0]!.compiled).toEqual(f.originalCompiled);
  }, 30_000);

  it('second call on a terminal row is refused', async () => {
    const f = await seedRepairFixture();
    const tool = await buildTool(f.ctx);
    const first = await tool.execute({ repairId: f.repairId, status: 'no_fix', category: 'system_defect', summary: '系统缺陷,只记证据' });
    expect(first.ok).toBe(true);
    const second = await tool.execute({ repairId: f.repairId, status: 'no_fix', category: 'system_defect', summary: '重复保存' });
    expect(second.ok).toBe(false);
    expect((second as { ok: false; error: string }).error).toContain('已落库');
  }, 30_000);

  it('fixed without replayVerified is rejected by the schema gate and the row stays running', async () => {
    const f = await seedRepairFixture();
    const tool = await buildTool(f.ctx);
    const r = await tool.execute({ repairId: f.repairId, status: 'fixed', category: 'case_issue', summary: '没验证就想落库' });
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: string }).error).toContain('replayVerified');
    const row = (await pool.query(`SELECT status FROM case_repairs WHERE id=$1`, [f.repairId])).rows[0]!;
    expect(row.status).toBe('running');
  }, 30_000);

  it('foreign thread is refused', async () => {
    const f = await seedRepairFixture();
    const foreignCtx: SpaceToolsContext = { ...f.ctx, threadId: randomUUID() };
    const tool = await buildTool(foreignCtx);
    const r = await tool.execute({ repairId: f.repairId, status: 'no_fix', category: 'other', summary: '别的线程想改' });
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: string }).error).toContain('不属于当前修复线程');
  }, 30_000);

  it('banned ops (delete_case) and update_case out-of-allowlist patches are refused, staging kept', async () => {
    const f = await seedRepairFixture();
    const tool = await buildTool(f.ctx);
    const bannedId = randomUUID();
    await stageOp(f.ctx.threadId, f.ctx.versionId, f.caseId, bannedId, { action: 'delete_case', caseId: f.caseId }, '删用例');
    const r1 = await tool.execute({ repairId: f.repairId, status: 'fixed', category: 'case_issue', summary: 'x', replayVerified: true, appliedOpLocalIds: [bannedId] });
    expect(r1.ok).toBe(false);
    expect((r1 as { ok: false; error: string }).error).toContain('不允许');
    const row1 = (await pool.query(`SELECT status FROM case_repairs WHERE id=$1`, [f.repairId])).rows[0]!;
    expect(row1.status).toBe('running');

    const wideId = randomUUID();
    await stageOp(f.ctx.threadId, f.ctx.versionId, f.caseId, wideId, { action: 'update_case', caseId: f.caseId, patch: { title: '改名', url: '/old' } }, '越界 patch');
    const r2 = await tool.execute({ repairId: f.repairId, status: 'fixed', category: 'case_issue', summary: 'x', replayVerified: true, appliedOpLocalIds: [wideId] });
    expect(r2.ok).toBe(false);
    expect((r2 as { ok: false; error: string }).error).toContain('越界字段');
    // Staging survived both refusals (AI can retry in the same turn)
    const staged = await pool.query(`SELECT local_id FROM ai_stage_case_ops WHERE thread_id=$1`, [f.ctx.threadId]);
    expect(staged.rows).toHaveLength(2);
  }, 30_000);

  it('missing staged localId is refused with the ids named', async () => {
    const f = await seedRepairFixture();
    const tool = await buildTool(f.ctx);
    const ghostId = randomUUID();
    const r = await tool.execute({ repairId: f.repairId, status: 'fixed', category: 'case_issue', summary: 'x', replayVerified: true, appliedOpLocalIds: [ghostId] });
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: string }).error).toContain(ghostId);
  }, 30_000);
});
