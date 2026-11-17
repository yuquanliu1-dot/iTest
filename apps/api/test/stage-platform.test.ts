import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL } from './helpers/db.js';

// stage_case platform plumbing: zod gate (web|desktop only — mobile rejected), persistence
// default, UPSERT update, prompt-guideline discipline line.
let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  // listStage queries all 6 stage tables in parallel; the other 4 are topped up as empty tables
  // (column definitions per src/db/schema.ts) — same pattern as space-tools-datasets.test.ts.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_scenarios (
      thread_id text NOT NULL,
      local_id text NOT NULL,
      version_id uuid NOT NULL,
      requirement_id uuid NOT NULL,
      title varchar(200) NOT NULL,
      description text,
      case_local_ids text[] NOT NULL DEFAULT '{}',
      staged_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT ai_stage_scenarios_pk PRIMARY KEY(thread_id, local_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_environments (
      thread_id text NOT NULL,
      local_id text NOT NULL,
      version_id uuid NOT NULL,
      name varchar(120) NOT NULL,
      base_url text,
      objects jsonb NOT NULL DEFAULT '[]',
      staged_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT ai_stage_environments_pk PRIMARY KEY(thread_id, local_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_plans (
      thread_id text NOT NULL,
      local_id text NOT NULL,
      version_id uuid NOT NULL,
      name varchar(200) NOT NULL,
      environment_id uuid,
      case_local_ids text[] NOT NULL DEFAULT '{}',
      staged_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT ai_stage_plans_pk PRIMARY KEY(thread_id, local_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_datasets (
      thread_id text NOT NULL,
      local_id text NOT NULL,
      version_id uuid NOT NULL,
      name varchar(120) NOT NULL,
      description text,
      columns jsonb NOT NULL DEFAULT '[]',
      rows jsonb NOT NULL DEFAULT '[]',
      staged_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT ai_stage_datasets_pk PRIMARY KEY(thread_id, local_id)
    )`);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ai_stage_cases RESTART IDENTITY CASCADE`);
});

// Note: the stage-tools chain statically imports db/client (DATABASE_URL only points at the container inside beforeAll),
// so it must be dynamically imported inside the test body (same pattern as space-tools-datasets.test.ts), otherwise queries hit the default local DB.
async function stageTools() {
  return await import('../src/pi/space/tools/stage-tools.js');
}

function makeCtx() {
  return {
    threadId: `th-${randomUUID()}`,
    versionId: randomUUID(),
    projectId: randomUUID(),
    repo: { cwd: null, issue: null, noRepo: true },
    emit: vi.fn(),
    createdByUserId: null,
    manager: true,
  } as never;
}

async function stageCaseTool(ctx = makeCtx()) {
  const { buildStageTools } = await stageTools();
  return buildStageTools(ctx).find((t) => t.name === 'stage_case')!;
}

const rowOf = async (localId: string) =>
  (await pool.query(`SELECT platform FROM ai_stage_cases WHERE local_id = $1`, [localId])).rows[0];

describe('stage_case platform', () => {
  it('platform:"desktop" 落库', async () => {
    const localId = randomUUID();
    const r = await (await stageCaseTool()).execute({ localId, title: '桌面用例', platform: 'desktop' });
    expect(r.ok).toBe(true);
    expect((await rowOf(localId))?.platform).toBe('desktop');
  });

  it('缺省 platform → 落库 web', async () => {
    const localId = randomUUID();
    const r = await (await stageCaseTool()).execute({ localId, title: 'Web 用例' });
    expect(r.ok).toBe(true);
    expect((await rowOf(localId))?.platform).toBe('web');
  });

  it('重发 UPSERT 改 platform（幂等覆盖）', async () => {
    const localId = randomUUID();
    // Same thread scope: the re-send must hit the UPSERT branch (thread_id + local_id composite key).
    const ctx = makeCtx();
    await (await stageCaseTool(ctx)).execute({ localId, title: '桌面用例', platform: 'desktop' });
    await (await stageCaseTool(ctx)).execute({ localId, title: '桌面用例', platform: 'web' });
    expect((await rowOf(localId))?.platform).toBe('web');
  });

  it('platform:"mobile" 被拒（移动端建例通道未开放）', async () => {
    const r = await (await stageCaseTool()).execute({ localId: randomUUID(), title: 'X', platform: 'mobile' });
    expect(r.ok).toBe(false);
    expect((r as { error?: string }).error).toContain('platform');
    expect((await pool.query(`SELECT count(*)::int n FROM ai_stage_cases`)).rows[0]!.n).toBe(0);
  });

  it('STAGE_PROMPT_GUIDELINES 带 desktop platform 纪律', async () => {
    const { STAGE_PROMPT_GUIDELINES } = await stageTools();
    expect(STAGE_PROMPT_GUIDELINES.join('\n')).toContain('platform:"desktop"');
  });

  it('读回路径 listStage → desktop 行读作 desktop、缺省行读作 web', async () => {
    const ctx = makeCtx();
    const { buildStageTools } = await stageTools();
    const tool = buildStageTools(ctx).find((t) => t.name === 'stage_case')!;
    const desktopId = randomUUID();
    const defaultId = randomUUID();
    // Same ctx → same thread, so both rows land in one staging area.
    expect((await tool.execute({ localId: desktopId, title: '桌面用例', platform: 'desktop' })).ok).toBe(true);
    expect((await tool.execute({ localId: defaultId, title: 'Web 用例' })).ok).toBe(true);

    const { listStage } = await import('../src/pi/space/tools/stage-tools.js');
    const doc = await listStage(ctx.threadId);
    expect(doc.cases.find((c) => c.localId === desktopId)?.platform).toBe('desktop');
    expect(doc.cases.find((c) => c.localId === defaultId)?.platform).toBe('web');
  });
});
