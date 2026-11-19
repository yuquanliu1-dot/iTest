import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { randomUUID } from 'node:crypto';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';
import type { SpaceToolsContext } from '../src/pi/space/tools/context.js';
import type { ToolExecutor } from '../src/pi/tools.js';

// Note: the case-ops-tools chain statically imports db/client (DATABASE_URL only points at the container inside beforeAll),
// so it must be dynamically imported inside the test body (same pattern as space-tools-cases.test.ts), otherwise queries hit the default local database.
async function buildStageCaseOpTool(ctx: SpaceToolsContext): Promise<ToolExecutor> {
  const { buildCaseOpsTools } = await import('../src/pi/space/tools/case-ops-tools.js');
  return buildCaseOpsTools(ctx)[0]!;
}

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  // ai_stage_case_ops is already included in SCHEMA_SQL; keep the idempotent self-create fallback (aligned with src/db/schema.ts)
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

function makeCtx(over: Partial<SpaceToolsContext> = {}): { ctx: SpaceToolsContext; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const ctx: SpaceToolsContext = {
    threadId: randomUUID(), versionId: '', projectId: '', repo: { cwd: null, issue: null, noRepo: false },
    emit: (e) => events.push(e), ...over,
  };
  return { ctx, events };
}

async function insertCase(groupId: string, versionId: string | null, title: string): Promise<string> {
  return (await pool.query(`INSERT INTO test_cases(group_id, version_id, title) VALUES ($1, $2, $3) RETURNING id`, [groupId, versionId, title])).rows[0]!.id as string;
}

async function insertStep(caseId: string, order: number, instruction: string, compiled: unknown): Promise<void> {
  await pool.query(
    `INSERT INTO test_steps(case_id, "order", source, instruction, compiled) VALUES ($1, $2, 'manual', $3, $4::jsonb)`,
    [caseId, order, instruction, compiled === null ? null : JSON.stringify(compiled)],
  );
}

describe('stage_case_op 工具', () => {
  it('update_case 绑定/解绑数据集:暂存→applyCaseOp 落库', async () => {
    const seed = await seedProject(pool);
    const { createDataset } = await import('../src/services/datasets.service.js');
    const ds = await createDataset(seed.projectId, {
      name: '登录账号',
      columns: [
        { name: 'username', sensitive: false },
        { name: 'password', sensitive: true },
      ],
      rows: [{ cells: { username: 'alice', password: 'p1' } }],
    });
    const caseId = await insertCase(seed.groupId, seed.versionId, '绑定数据集用例');
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await buildStageCaseOpTool(ctx);
    const { applyCaseOp } = await import('../src/pi/space/tools/case-ops-tools.js');

    // Stage the binding
    const staged = await tool.execute({ localId: randomUUID(), action: 'update_case', caseId, patch: { datasetId: ds.id } });
    expect(staged.ok).toBe(true);
    expect((staged as { ok: true; data: string }).data).toContain('已暂存');

    // Persist → dataset_id bound
    await applyCaseOp('update_case', JSON.parse(JSON.stringify({ action: 'update_case', caseId, patch: { datasetId: ds.id } })), ctx);
    const bound = (await pool.query(`SELECT dataset_id FROM test_cases WHERE id=$1`, [caseId])).rows[0]!;
    expect(bound.dataset_id).toBe(ds.id);

    // Unbind: patch.datasetId = null → NULL
    const staged2 = await tool.execute({ localId: randomUUID(), action: 'update_case', caseId, patch: { datasetId: null } });
    expect(staged2.ok).toBe(true);
    await applyCaseOp('update_case', JSON.parse(JSON.stringify({ action: 'update_case', caseId, patch: { datasetId: null } })), ctx);
    const freed = (await pool.query(`SELECT dataset_id FROM test_cases WHERE id=$1`, [caseId])).rows[0]!;
    expect(freed.dataset_id).toBeNull();
  }, 30_000);

  it('跨项目数据集绑定被拒绝:applyCaseOp 抛 dataset_project_mismatch', async () => {
    const seed = await seedProject(pool);
    const other = await seedProject(pool);
    const { createDataset } = await import('../src/services/datasets.service.js');
    const ds = await createDataset(other.projectId, {
      name: '他项目数据集',
      columns: [{ name: 'username', sensitive: false }],
      rows: [],
    });
    const caseId = await insertCase(seed.groupId, seed.versionId, '本项目用例');
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const { applyCaseOp } = await import('../src/pi/space/tools/case-ops-tools.js');

    await expect(
      applyCaseOp('update_case', JSON.parse(JSON.stringify({ action: 'update_case', caseId, patch: { datasetId: ds.id } })), ctx),
    ).rejects.toMatchObject({ code: 'dataset_project_mismatch' });
  }, 30_000);

  it('insert_step/update_step 暂存响应附前瞻变量体检', async () => {
    const seed = await seedProject(pool);
    const { createDataset } = await import('../src/services/datasets.service.js');
    const ds = await createDataset(seed.projectId, {
      name: '登录账号',
      columns: [
        { name: 'username', sensitive: false },
        { name: 'password', sensitive: true },
      ],
      rows: [{ cells: { username: 'alice', password: 'p1' } }],
    });
    const caseId = await insertCase(seed.groupId, seed.versionId, '登录用例');
    await pool.query(`UPDATE test_cases SET dataset_id = $1 WHERE id = $2`, [ds.id, caseId]);
    await insertStep(caseId, 1, '打开页面', [{ kind: 'navigate', locator: [{ strategy: 'css', value: 'body' }], url: 'https://x/' }]);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await buildStageCaseOpTool(ctx);

    // Reference a bound dataset column → health check passes
    const good = await tool.execute({
      localId: randomUUID(), action: 'insert_step', caseId, instruction: '填用户名',
      compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#u' }], value: '{{username}}' }],
    });
    expect(good.ok).toBe(true);
    expect((good as { ok: true; data: string }).data).toContain('变量体检:通过');

    // Reference an undefined variable → health check names ghost
    const bad = await tool.execute({
      localId: randomUUID(), action: 'insert_step', caseId, instruction: '填幽灵',
      compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#g' }], value: '{{ghost}}' }],
    });
    expect(bad.ok).toBe(true);
    const badData = (bad as { ok: true; data: string }).data;
    expect(badData).toContain('变量体检:');
    expect(badData).not.toContain('变量体检:通过');
    expect(badData).toContain('ghost');

    // update_step carries the health check too
    const stepId = (await pool.query(`SELECT id FROM test_steps WHERE case_id=$1 ORDER BY "order" LIMIT 1`, [caseId])).rows[0]!.id as string;
    const up = await tool.execute({
      localId: randomUUID(), action: 'update_step', caseId, stepId,
      compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#u2' }], value: '{{username}}' }],
    });
    expect(up.ok).toBe(true);
    expect((up as { ok: true; data: string }).data).toContain('变量体检:通过');
  }, 30_000);

  it('update_step/insert_step 支持断言字段:字符串归一化落库/null 清除/缺省不动', async () => {
    const seed = await seedProject(pool);
    const caseId = await insertCase(seed.groupId, seed.versionId, '断言用例');
    await insertStep(caseId, 1, '打开页面', [{ kind: 'navigate', locator: [{ strategy: 'css', value: 'body' }], url: 'https://x/' }]);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await buildStageCaseOpTool(ctx);
    const { applyCaseOp } = await import('../src/pi/space/tools/case-ops-tools.js');
    const stepId = (await pool.query(`SELECT id FROM test_steps WHERE case_id=$1 ORDER BY "order" LIMIT 1`, [caseId])).rows[0]!.id as string;

    // update_step with a natural-language assertion string → staging accepted (summary names assertion) + persistence canonicalizes
    const staged = await tool.execute({ localId: randomUUID(), action: 'update_step', caseId, stepId, assertion: '列表出现新行' });
    expect(staged.ok).toBe(true);
    expect((staged as { ok: true; data: string }).data).toContain('断言');
    await applyCaseOp('update_step', JSON.parse(JSON.stringify({ action: 'update_step', caseId, stepId, assertion: '列表出现新行' })), ctx);
    const withAssertion = (await pool.query(`SELECT assertion FROM test_steps WHERE id=$1`, [stepId])).rows[0]!;
    expect(withAssertion.assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '列表出现新行' });

    // Omitted assertion = no change (stays)
    await applyCaseOp('update_step', JSON.parse(JSON.stringify({ action: 'update_step', caseId, stepId, instruction: '换个说法' })), ctx);
    const unchanged = (await pool.query(`SELECT assertion FROM test_steps WHERE id=$1`, [stepId])).rows[0]!;
    expect(unchanged.assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '列表出现新行' });

    // assertion null = explicit clear
    await applyCaseOp('update_step', JSON.parse(JSON.stringify({ action: 'update_step', caseId, stepId, assertion: null })), ctx);
    const cleared = (await pool.query(`SELECT assertion FROM test_steps WHERE id=$1`, [stepId])).rows[0]!;
    expect(cleared.assertion).toBeNull();

    // insert_step carries assertion too
    await applyCaseOp('insert_step', JSON.parse(JSON.stringify({ action: 'insert_step', caseId, instruction: '新步骤', assertion: '出现成功提示' })), ctx);
    const inserted = (await pool.query(`SELECT assertion FROM test_steps WHERE case_id=$1 ORDER BY "order" DESC LIMIT 1`, [caseId])).rows[0]!;
    expect(inserted.assertion).toEqual({ kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '出现成功提示' });
  }, 30_000);

  it('暂存摘要带用例名与改动内容（面板要能看出改哪一步、改了什么）', async () => {
    const seed = await seedProject(pool);
    const caseId = await insertCase(seed.groupId, seed.versionId, '城市列表用例');
    await insertStep(caseId, 1, '打开页面', [{ kind: 'navigate', locator: [{ strategy: 'css', value: 'body' }], url: 'https://x/' }]);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await buildStageCaseOpTool(ctx);

    // insert_step: the summary names the case + position, the diff carries the new step's content
    const insLocalId = randomUUID();
    const ins = await tool.execute({
      localId: insLocalId, action: 'insert_step', caseId, afterOrder: 1,
      instruction: '下拉查找常德市 → 展开区县 → 不勾选区县，按 Enter 仅确认到市级',
      assertion: '列表出现常德市',
      compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#city' }] }],
    });
    expect(ins.ok).toBe(true);
    const insRow = (await pool.query(`SELECT summary, diff FROM ai_stage_case_ops WHERE local_id=$1`, [insLocalId])).rows[0]!;
    expect(insRow.summary).toContain('城市列表用例'); // which case
    expect(insRow.summary).toContain('#1'); // which position
    expect(insRow.diff).toContain('下拉查找常德市'); // what content
    expect(insRow.diff).toContain('列表出现常德市');
    expect(insRow.diff).toContain('compiled: click');

    // update_step: the recompiled step shows its kind change (arrays are invisible to the scalar diff)
    const stepId = (await pool.query(`SELECT id FROM test_steps WHERE case_id=$1 ORDER BY "order" LIMIT 1`, [caseId])).rows[0]!.id as string;
    const updLocalId = randomUUID();
    const upd = await tool.execute({
      localId: updLocalId, action: 'update_step', caseId, stepId,
      instruction: '打开城市列表页',
      compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#city' }] }],
    });
    expect(upd.ok).toBe(true);
    const updRow = (await pool.query(`SELECT summary, diff FROM ai_stage_case_ops WHERE local_id=$1`, [updLocalId])).rows[0]!;
    expect(updRow.summary).toContain('城市列表用例');
    expect(updRow.summary).toContain('#1');
    expect(updRow.diff).toContain('instruction: 打开页面 → 打开城市列表页');
    expect(updRow.diff).toContain('compiled: navigate → click');
  }, 30_000);

  it('update_case patch 扩容:requirementNo/webServiceRef/tagIds/scenarioId 落库;跨需求 scenarioId 由服务层拒绝', async () => {
    const seed = await seedProject(pool);
    // requirement + scenario under the same project; tag under the project's org
    const reqId = (await pool.query(`INSERT INTO requirements(project_id, title, content) VALUES ($1,'需求','内容') RETURNING id`, [seed.projectId])).rows[0]!.id as string;
    const scId = (await pool.query(`INSERT INTO scenarios(requirement_id, title) VALUES ($1,'场景') RETURNING id`, [reqId])).rows[0]!.id as string;
    const orgId = (await pool.query(`SELECT pl.organization_id FROM projects p JOIN product_lines pl ON pl.id = p.product_line_id WHERE p.id=$1`, [seed.projectId])).rows[0]!.organization_id as string;
    const tagId = (await pool.query(`INSERT INTO tags(organization_id, name, color) VALUES ($1,'冒烟','34c759') RETURNING id`, [orgId])).rows[0]!.id as string;
    const caseId = await insertCase(seed.groupId, seed.versionId, '扩容用例');
    await pool.query(`UPDATE test_cases SET requirement_id=$1 WHERE id=$2`, [reqId, caseId]);
    const { ctx } = makeCtx({ projectId: seed.projectId, versionId: seed.versionId });
    const tool = await buildStageCaseOpTool(ctx);
    const { applyCaseOp } = await import('../src/pi/space/tools/case-ops-tools.js');

    const patch = { requirementNo: 'REQ-2024-001', tagIds: [tagId], webServiceRef: 'web', scenarioId: scId };
    const staged = await tool.execute({ localId: randomUUID(), action: 'update_case', caseId, patch });
    expect(staged.ok).toBe(true);
    await applyCaseOp('update_case', JSON.parse(JSON.stringify({ action: 'update_case', caseId, patch })), ctx);
    const row = (await pool.query(`SELECT requirement_no, web_service_ref, scenario_id FROM test_cases WHERE id=$1`, [caseId])).rows[0]!;
    expect(row.requirement_no).toBe('REQ-2024-001');
    expect(row.web_service_ref).toBe('web');
    expect(row.scenario_id).toBe(scId);
    const tagRow = (await pool.query(`SELECT tag_id FROM case_tags WHERE case_id=$1`, [caseId])).rows[0]!;
    expect(tagRow.tag_id).toBe(tagId);

    // scenarioId from another requirement passes zod but the service rejects it (readable error, not swallowed)
    const req2 = (await pool.query(`INSERT INTO requirements(project_id, title, content) VALUES ($1,'需求2','内容') RETURNING id`, [seed.projectId])).rows[0]!.id as string;
    const sc2 = (await pool.query(`INSERT INTO scenarios(requirement_id, title) VALUES ($1,'场景2') RETURNING id`, [req2])).rows[0]!.id as string;
    await expect(
      applyCaseOp('update_case', JSON.parse(JSON.stringify({ action: 'update_case', caseId, patch: { scenarioId: sc2 } })), ctx),
    ).rejects.toMatchObject({ code: 'scenario_mismatch' });
  }, 30_000);
});
