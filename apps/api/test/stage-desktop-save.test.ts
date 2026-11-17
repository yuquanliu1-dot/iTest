import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

// stage/save platform passthrough: desktop rows carry platform into test_cases and auto-bind the
// env's default desktop object label; unresolvable → null without blocking; web rows never
// resolve the desktop env at all.
const { resolveEnv } = vi.hoisted(() => ({ resolveEnv: vi.fn() }));
vi.mock('../src/execute/envContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/execute/envContext.js')>();
  return { ...actual, resolveEnv };
});

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? Buffer.alloc(32, 1).toString('base64');
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_stage_environments (thread_id text NOT NULL, local_id text NOT NULL, version_id uuid NOT NULL, name varchar(120) NOT NULL, base_url text, objects jsonb NOT NULL DEFAULT '[]', staged_at timestamp NOT NULL DEFAULT now(), CONSTRAINT ai_stage_environments_pk PRIMARY KEY(thread_id, local_id));
    CREATE TABLE IF NOT EXISTS ai_stage_plans (thread_id text NOT NULL, local_id text NOT NULL, version_id uuid NOT NULL, name varchar(200) NOT NULL, environment_id uuid, case_local_ids text[] NOT NULL DEFAULT '{}', staged_at timestamp NOT NULL DEFAULT now(), CONSTRAINT ai_stage_plans_pk PRIMARY KEY(thread_id, local_id));`);
  const { default: exp } = await import('express');
  const { spaceRoute } = await import('../src/pi/space/router.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  const { userId, username, orgId, orgPath } = await (await import('./helpers/db.js')).seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app = exp();
  app.use(exp.json());
  app.use((req, _res, next) => { req.user = managerUserOf(userId, username, orgId, orgPath); next(); });
  app.use('/api/assistant', spaceRoute);
  app.use(errorHandler);
  await import('../src/db/client.js');
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(async () => {
  resolveEnv.mockReset();
  await pool.query(`TRUNCATE ai_threads, ai_stage_cases, ai_stage_case_ops, ai_stage_environments, ai_stage_plans,
    test_steps, test_cases, test_environments, execution_plans, plan_case_groups, plan_cases RESTART IDENTITY CASCADE`);
});

/** Version thread + one staged case draft (with one compiled step, passing the dead-step guard).
 *  opts.threadId reuses an existing thread (so two drafts can be saved in one request);
 *  opts.versionId reuses the existing project/version (same project ⇒ the same group). */
async function seedDraft(
  title = '桌面用例',
  opts: { threadId?: string; versionId?: string } = {},
): Promise<{ threadId: string; localId: string; groupId: string; versionId: string }> {
  const seeded = await seedProject(pool);
  const versionId = opts.versionId ?? seeded.versionId;
  // The case's group must live in the version's project (cross-project groups are rejected on save),
  // so a reused version must reuse the group of ITS project — not the freshly seeded one.
  const groupId = opts.versionId
    ? (await pool.query(`SELECT id FROM "groups" WHERE project_id = (SELECT project_id FROM project_versions WHERE id = $1) LIMIT 1`, [versionId])).rows[0]!.id as string
    : seeded.groupId;
  const threadId = opts.threadId ?? randomUUID();
  if (!opts.threadId) {
    await pool.query(`INSERT INTO ai_threads(id, kind, version_id, pi_thread_id) VALUES ($1,'version',$2,'')`, [threadId, versionId]);
  }
  const localId = randomUUID();
  await pool.query(
    `INSERT INTO ai_stage_cases(thread_id, local_id, version_id, title, steps) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [threadId, localId, versionId, title, JSON.stringify([{ action: '点击保存按钮', compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#save' }] }] }])],
  );
  return { threadId, localId, groupId, versionId };
}

function mockDesktopEnv(entry: { label: string } | null) {
  const envCtx = {
    resolveDesktopEntry: vi.fn(() => entry),
    close: vi.fn(async () => {}),
  };
  resolveEnv.mockResolvedValue(envCtx);
  return envCtx;
}

describe('POST /threads/:id/stage/save — platform passthrough + desktop auto-bind', () => {
  it('desktop 行 → 用例 platform=desktop 且自动绑定默认桌面对象 label；envCtx 用完关闭', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    const envCtx = mockDesktopEnv({ label: 'Tester' });

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);

    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('desktop');
    expect(row.desktop_service_ref).toBe('Tester');
    expect(resolveEnv).toHaveBeenCalledTimes(1);
    expect(envCtx.close).toHaveBeenCalled();
  });

  it('desktop 行但环境解析不到桌面对象 → desktop_service_ref 存 null，保存不阻断', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    mockDesktopEnv(null);

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('desktop');
    expect(row.desktop_service_ref).toBeNull();
  });

  it('resolveEnv 抛错（环境异常）→ 同样不阻断，desktop_service_ref 为 null', async () => {
    const { threadId, localId, groupId } = await seedDraft();
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [localId]);
    resolveEnv.mockRejectedValue(new Error('env gone'));

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.desktop_service_ref).toBeNull();
  });

  it('web 行（默认）→ 不解析桌面环境，platform=web', async () => {
    const { threadId, localId, groupId } = await seedDraft('Web 用例');

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('web');
    expect(row.desktop_service_ref).toBeNull();
    expect(resolveEnv).not.toHaveBeenCalled();
  });

  // ai_stage_cases.platform is plain text with no CHECK constraint → an out-of-band writer can store
  // 'mobile'/'WEB'/'' straight into the stage table. The save path must degrade unknown values to
  // 'web' instead of persisting them verbatim (runCase dispatches desktop/mobile/web by value, so a
  // leaked 'mobile' would silently replay a web case on the mobile engine).
  it('带外写入的未知 platform（如 mobile）→ 落库归一为 web，不解析桌面环境', async () => {
    const { threadId, localId, groupId } = await seedDraft('带外 platform 用例');
    await pool.query(`UPDATE ai_stage_cases SET platform='mobile' WHERE local_id=$1`, [localId]);

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);
    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('web');
    expect(row.desktop_service_ref).toBeNull();
    expect(resolveEnv).not.toHaveBeenCalled();
  });

  // Replay parity: the saved case carries no default env (CreateCaseInput has no defaultEnvId, so the
  // staged default_env_id is dropped on save) → replay resolves the VERSION env (runCase.ts:270-276),
  // and attach_desktop also attaches against the version env (assistantBrowser.ts:121). If the save-time
  // lookup followed the staged row's default_env_id instead, the bound label would live in an env replay
  // never uses → resolveDesktopEntry returns null → the desktop case has no desktop node to drive.
  it('暂存行带 default_env_id（≠ 版本环境）→ 仍绑定版本环境的默认桌面对象（回放一致性）', async () => {
    const { threadId, localId, groupId } = await seedDraft('带 default_env_id 的桌面用例');
    // A staged row pointing at a DIFFERENT environment than the version's env (the env need not exist —
    // resolveEnv is mocked here).
    await pool.query(`UPDATE ai_stage_cases SET default_env_id = $2, platform = 'desktop' WHERE local_id = $1`,
      [localId, randomUUID()]);
    mockDesktopEnv({ label: 'Tester' });

    const r = await request(app).post(`/api/assistant/threads/${threadId}/stage/save`)
      .send({ cases: [{ localId, groupId }] });
    expect(r.status).toBe(200);

    const row = (await pool.query(`SELECT platform, desktop_service_ref FROM test_cases`)).rows[0]!;
    expect(row.platform).toBe('desktop');
    // The pin: the env lookup must be the version env only — an extra caseEnvId slot makes this fail.
    expect(resolveEnv).toHaveBeenCalledWith(
      { versionId: expect.any(String) },
      { expectedProjectId: expect.any(String) },
    );
    expect(row.desktop_service_ref).toBe('Tester');
  });

  // A batch may mix desktop and web cases. The web case must not be bound to a desktop object, and the
  // env lookup happens ONCE for the whole request (memoized per request), driven by the desktop case only.
  // TWO desktop cases are needed to actually pin the memo: with a single desktop case the lookup count
  // is 1 whether or not the per-request memo exists (a per-case lookup would also be 1).
  it('混合批次（2 个桌面 + 1 个 Web）→ 桌面环境只解析一次，Web 用例不绑定桌面对象', async () => {
    const desktop = await seedDraft('批次里的桌面用例 A');
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [desktop.localId]);
    // The other two drafts live in the SAME thread (⇒ one save request) and reuse the SAME version
    // (⇒ the same project ⇒ the same group; a cross-project group is rejected on save).
    const desktopB = await seedDraft('批次里的桌面用例 B', { threadId: desktop.threadId, versionId: desktop.versionId });
    await pool.query(`UPDATE ai_stage_cases SET platform='desktop' WHERE local_id=$1`, [desktopB.localId]);
    const web = await seedDraft('批次里的 Web 用例', { threadId: desktop.threadId, versionId: desktop.versionId });
    mockDesktopEnv({ label: 'Tester' });

    const r = await request(app).post(`/api/assistant/threads/${desktop.threadId}/stage/save`)
      .send({ cases: [
        { localId: desktop.localId, groupId: desktop.groupId },
        { localId: desktopB.localId, groupId: desktopB.groupId },
        { localId: web.localId, groupId: web.groupId },
      ] });
    expect(r.status).toBe(200);

    const rows = (await pool.query(`SELECT title, platform, desktop_service_ref FROM test_cases ORDER BY title`)).rows as
      Array<{ title: string; platform: string; desktop_service_ref: string | null }>;
    expect(rows).toHaveLength(3);
    const byTitle = new Map(rows.map((x) => [x.title, x]));
    const desktopA = byTitle.get('批次里的桌面用例 A')!;
    const desktopBRow = byTitle.get('批次里的桌面用例 B')!;
    const webRow = byTitle.get('批次里的 Web 用例')!;
    expect(desktopA.platform).toBe('desktop');
    expect(desktopA.desktop_service_ref).toBe('Tester');
    expect(desktopBRow.platform).toBe('desktop');
    expect(desktopBRow.desktop_service_ref).toBe('Tester');
    expect(webRow.platform).toBe('web');
    expect(webRow.desktop_service_ref).toBeNull();
    // One env lookup for the whole batch — NOT one per desktop case (two desktop cases ⇒ a
    // per-case lookup would be 2 and fail here).
    expect(resolveEnv).toHaveBeenCalledTimes(1);
  });
});
