import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';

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

describe('buildSpaceSummary', () => {
  it('拼出项目/版本/ref、环境、分组、需求与计数,且不含密钥', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await pool.query(`UPDATE project_versions SET ref='release-1', ref_kind='tag' WHERE id=$1`, [versionId]);
    await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1,'生产',true), ($1,'灰度',false)`, [projectId]);
    await pool.query(`INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) SELECT id,'web','默认 Web',$2,true FROM test_environments WHERE project_id=$1 AND name='生产'`, [projectId, JSON.stringify({ name: 'web', scheme: 'https', host: 'prod.example.com', port: 443 })]);
    await pool.query(`INSERT INTO environment_objects(environment_id, object_type, payload) SELECT id,'db',$2 FROM test_environments WHERE project_id=$1 LIMIT 1`, [projectId, JSON.stringify({ host: 'h', password: 'SUPER-SECRET' })]);
    await pool.query(`INSERT INTO requirements(project_id, title, content) VALUES ($1,'登录模块','内容'), ($1,'支付模块','内容')`, [projectId]);
    await pool.query(`INSERT INTO test_cases(group_id, version_id, title) VALUES ($1,$2,'用例A'), ($1,$2,'用例B')`, [groupId, versionId]);
    await pool.query(`INSERT INTO execution_plans(project_id, version_id, name) VALUES ($1,$2,'冒烟计划')`, [projectId, versionId]);

    const { buildSpaceSummary } = await import('../src/pi/space/summary.js');
    const s = await buildSpaceSummary(versionId);
    expect(s.projectId).toBe(projectId);
    expect(s.text).toContain('生产');
    expect(s.text).toContain('web 服务:web=https://prod.example.com');
    expect(s.text).toContain('release-1');
    expect(s.text).toContain('登录模块');
    expect(s.text).toContain('用例 2 条');
    expect(s.text).toContain('执行计划 1 个');
    expect(s.text).not.toContain('SUPER-SECRET');
  }, 30_000);

  it('version 不存在 → 抛错', async () => {
    const { buildSpaceSummary } = await import('../src/pi/space/summary.js');
    await expect(buildSpaceSummary('00000000-0000-0000-0000-000000000000')).rejects.toThrow();
  }, 30_000);

  it('移动端/桌面端环境对象按标签+所属环境进摘要', async () => {
    const { projectId, versionId } = await seedProject(pool);
    await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1,'机房',true)`, [projectId]);
    await pool.query(`INSERT INTO environment_objects(environment_id, object_type, label, payload) SELECT id,'mobile',$2,$3 FROM test_environments WHERE project_id=$1 AND name='机房'`, [projectId, 'iPhone 15', JSON.stringify({ os: 'ios', deviceRef: 'udid-1' })]);
    await pool.query(`INSERT INTO environment_objects(environment_id, object_type, label, payload) SELECT id,'desktop',$2,$3 FROM test_environments WHERE project_id=$1 AND name='机房'`, [projectId, '工位机', JSON.stringify({ host: '127.0.0.1', port: 9222 })]);

    const { buildSpaceSummary } = await import('../src/pi/space/summary.js');
    const s = await buildSpaceSummary(versionId);
    expect(s.text).toContain('移动端/桌面端对象:');
    expect(s.text).toContain('iPhone 15(移动端@机房)');
    expect(s.text).toContain('工位机(桌面端@机房)');
  }, 30_000);

  it('溢出省略号:恰好 20 条需求无省略号,21 条截断加 …', async () => {
    const { projectId, versionId } = await seedProject(pool);
    const reqs = Array.from({ length: 21 }, (_, i) => `需求${String(i + 1).padStart(2, '0')}`);
    await pool.query(
      `INSERT INTO requirements(project_id, title, content) SELECT $1, t.title, 'c' FROM unnest($2::text[]) AS t(title)`,
      [projectId, reqs],
    );

    const { buildSpaceSummary } = await import('../src/pi/space/summary.js');
    const over = await buildSpaceSummary(versionId);
    expect(over.text).toContain('需求20=');
    expect(over.text).toContain('…');
    expect(over.text).not.toContain('需求21=');

    await pool.query(`DELETE FROM requirements WHERE project_id=$1 AND title='需求21'`, [projectId]);
    const exact = await buildSpaceSummary(versionId);
    expect(exact.text).toContain('需求20=');
    expect(exact.text).not.toContain('…');
  }, 30_000);
});
