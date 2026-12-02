import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { randomUUID } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { SCHEMA_SQL, SEED_USER_PASSWORD } from './helpers/db.js';

let pool: Pool;
let app: import('express').Express;

// Org + two users: manager (normal password) / target (forced password change on first login)
let orgId: string;
let orgPath: string;
let managerId: string;
let targetId: string;
const TARGET_INIT_PASSWORD = 'InitPass123!';

async function createUser(username: string, password: string, opts: { mustChange?: boolean } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users(id, username, password_hash, display_name, must_change_password, password_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, username, hashSync(password, 4), username, opts.mustChange ? true : false, opts.mustChange ? null : new Date()],
  );
  return id;
}

function cookieFrom(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  expect(setCookie).toBeTruthy();
  const c = Array.isArray(setCookie) ? setCookie[0]! : setCookie!;
  return c.split(';')[0]!;
}

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);

  orgId = randomUUID();
  orgPath = `/${orgId}/`;
  await pool.query(`INSERT INTO organizations(id, name, path) VALUES ($1, '主组织', $2)`, [orgId, orgPath]);
  managerId = await createUser('manager1', SEED_USER_PASSWORD);
  await pool.query(`INSERT INTO organization_members(organization_id, user_id, is_manager, is_user) VALUES ($1, $2, true, true)`, [orgId, managerId]);
  targetId = await createUser('target1', TARGET_INIT_PASSWORD, { mustChange: true });
  await pool.query(`INSERT INTO organization_members(organization_id, user_id, is_manager, is_user) VALUES ($1, $2, false, true)`, [orgId, targetId]);

  const { default: express } = await import('express');
  const { authRoute } = await import('../src/routes/auth.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  app.use('/api/auth', authRoute);
  app.use(errorHandler);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('POST /api/auth/login', () => {
  it('密码错误 → 401', async () => {
    const r = await request(app).post('/api/auth/login').send({ username: 'manager1', password: 'wrong-pass' });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('invalid_credentials');
  });

  it('用户不存在 → 401（与密码错误同文案）', async () => {
    const r = await request(app).post('/api/auth/login').send({ username: 'no-such-user', password: 'whatever123!' });
    expect(r.status).toBe(401);
    expect(r.body.message).toBe('用户名或密码错误');
  });

  it('登录成功 → Set-Cookie（HttpOnly/SameSite=strict）+ user', async () => {
    const r = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ok');
    expect(r.body.user.username).toBe('manager1');
    expect(r.body.organization.id).toBe(orgId);
    expect(r.body.user.passwordHash).toBeUndefined();
    const c = Array.isArray(r.headers['set-cookie']) ? r.headers['set-cookie'][0]! : r.headers['set-cookie']!;
    expect(c).toContain('authToken=');
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
  });

  it('登录成功 → user 带 languagePreference(DB 默认 zh-CN)', async () => {
    const r = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    expect(r.body.user.languagePreference).toBe('zh-CN');
  });
});

describe('强制改密流程', () => {
  it('must_change_password 用户登录 → password_change_required', async () => {
    const r = await request(app).post('/api/auth/login').send({ username: 'target1', password: TARGET_INIT_PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('password_change_required');
    expect(r.body.passwordChangeToken).toBeTruthy();
    expect(r.body.username).toBe('target1');
  });

  it('弱密码 → 400 weak_password', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'target1', password: TARGET_INIT_PASSWORD });
    const r = await request(app).post('/api/auth/change-password').send({
      passwordChangeToken: login.body.passwordChangeToken,
      newPassword: 'short',
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('weak_password');
  });

  it('改密成功 → 自动登录发 cookie；旧密码失效、新密码可登录', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'target1', password: TARGET_INIT_PASSWORD });
    const newPassword = 'NewPass456!';
    const r = await request(app).post('/api/auth/change-password').send({
      passwordChangeToken: login.body.passwordChangeToken,
      newPassword,
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ok');

    const oldLogin = await request(app).post('/api/auth/login').send({ username: 'target1', password: TARGET_INIT_PASSWORD });
    expect(oldLogin.status).toBe(401);

    const relogin = await request(app).post('/api/auth/login').send({ username: 'target1', password: newPassword });
    expect(relogin.status).toBe(200);
    expect(relogin.body.status).toBe('ok');

    // Token replay after expiry: the old passwordChangeToken was consumed one-shot (the user's tokenVersion has changed, and login no longer demands a change)
    const reuse = await request(app).post('/api/auth/change-password').send({
      passwordChangeToken: login.body.passwordChangeToken,
      newPassword: 'Another789!',
    });
    expect(reuse.status).toBe(401);
  });
});

describe('GET /api/auth/me', () => {
  it('无 cookie → 401', async () => {
    const r = await request(app).get('/api/auth/me');
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('unauthorized');
  });

  it('带 cookie → user + organizations', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    const cookie = cookieFrom(login);
    const r = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(r.status).toBe(200);
    expect(r.body.user.username).toBe('manager1');
    expect(r.body.activeOrganizationId).toBe(orgId);
    expect(r.body.organizations).toHaveLength(1);
    expect(r.body.organizations[0].path).toBe(orgPath);
    expect(r.body.organizations[0].isManager).toBe(true);
  });

  it('伪造 token → 401', async () => {
    const r = await request(app).get('/api/auth/me').set('Cookie', 'authToken=forged.token.value');
    expect(r.status).toBe(401);
  });
});

describe('POST /api/auth/switch-org', () => {
  it('非成员 → 403', async () => {
    const otherOrg = randomUUID();
    await pool.query(`INSERT INTO organizations(id, name, path) VALUES ($1, '别的组织', $2)`, [otherOrg, `/${otherOrg}/`]);
    const login = await request(app).post('/api/auth/login').send({ username: 'target1', password: 'NewPass456!' });
    const r = await request(app).post('/api/auth/switch-org').set('Cookie', cookieFrom(login)).send({ organizationId: otherOrg });
    expect(r.status).toBe(403);
  });

  it('成员切换 → 200，/me 激活组织更新', async () => {
    const subOrg = randomUUID();
    await pool.query(`INSERT INTO organizations(id, name, parent_id, path) VALUES ($1, '子组织', $2, $3)`, [
      subOrg,
      orgId,
      `${orgPath}${subOrg}/`,
    ]);
    await pool.query(`INSERT INTO organization_members(organization_id, user_id, is_manager, is_user) VALUES ($1, $2, true, true)`, [subOrg, managerId]);

    const login = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    const cookie = cookieFrom(login);
    const r = await request(app).post('/api/auth/switch-org').set('Cookie', cookie).send({ organizationId: subOrg });
    expect(r.status).toBe(200);
    expect(r.body.organization.id).toBe(subOrg);

    const me = await request(app).get('/api/auth/me').set('Cookie', cookieFrom(r));
    expect(me.body.activeOrganizationId).toBe(subOrg);
  });
});

describe('登出与 tokenVersion 吊销', () => {
  it('logout 后旧 cookie 立即 401', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    const cookie = cookieFrom(login);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);

    const out = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(out.status).toBe(200);
    expect(out.body.ok).toBe(true);

    const after = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });
});

describe('PATCH /api/auth/me/password 自助改密', () => {
  it('当前密码错 → 400', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'target1', password: 'NewPass456!' });
    const r = await request(app)
      .patch('/api/auth/me/password')
      .set('Cookie', cookieFrom(login))
      .send({ currentPassword: 'wrong!', newPassword: 'Whatever123!' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('wrong_password');
  });

  it('改密成功 → 旧会话吊销、需用新密码登录', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'target1', password: 'NewPass456!' });
    const cookie = cookieFrom(login);
    const r = await request(app)
      .patch('/api/auth/me/password')
      .set('Cookie', cookie)
      .send({ currentPassword: 'NewPass456!', newPassword: 'FinalPass789!' });
    expect(r.status).toBe(200);

    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
    const relogin = await request(app).post('/api/auth/login').send({ username: 'target1', password: 'FinalPass789!' });
    expect(relogin.status).toBe(200);
  });
});

describe('tokenVersion 缓存（redis 开启时）', () => {
  // 回归：tokenVersion 的缓存键必须带上 token 自身的版本。
  // 旧实现把「当前 tokenVersion」按 userId 缓存 30s，登出/改密把版本 +1 之后，缓存里还是旧值，
  // 于是刚发出的新会话被判为无效（/me 401 → 前端弹回登录页 → 要登好几次），旧会话反而还能继续用。
  // 注意：测试环境默认没有 redis（缓存整体降级为直读 DB），所以必须注入 fake redis 才能复现。
  it('登出后新发的 cookie 立即可用，旧 cookie 立即失效', async () => {
    const { __setClientForTests, __resetClientForTests } = await import('../src/lib/cache.js');
    const { makeFakeRedis } = await import('./helpers/fakeRedis.js');
    __setClientForTests(makeFakeRedis() as never);
    try {
      const first = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
      const firstCookie = cookieFrom(first);
      // 这次 /me 把当前 tokenVersion 写进缓存（TTL 30s）
      expect((await request(app).get('/api/auth/me').set('Cookie', firstCookie)).status).toBe(200);

      // 登出：tokenVersion+1
      const out = await request(app).post('/api/auth/logout').set('Cookie', firstCookie);
      expect(out.status).toBe(200);

      // 新会话立即可用：新 cookie 带的是新 tokenVersion，不能被旧缓存判为无效
      // （这一条是用户可见的症状：刚登录就被判未登录 → 前端弹回登录页 → 要登好几次）
      const second = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
      const secondCookie = cookieFrom(second);
      expect((await request(app).get('/api/auth/me').set('Cookie', secondCookie)).status).toBe(200);

      // 旧会话立即失效（吊销不再等缓存过期）
      expect((await request(app).get('/api/auth/me').set('Cookie', firstCookie)).status).toBe(401);
    } finally {
      __resetClientForTests();
    }
  });
});

describe('tokenVersion 服务端吊销', () => {
  it('直接铸的 token 在 DB tokenVersion 不匹配时被拒', async () => {
    // Bump manager1's tokenVersion by hand, simulating a logout from another device
    await pool.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [managerId]);
    const login = await request(app).post('/api/auth/login').send({ username: 'manager1', password: SEED_USER_PASSWORD });
    const cookie = cookieFrom(login);
    // The post-login token matches the latest tokenVersion -> usable
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
    // Bump again -> the old token is invalidated
    await pool.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [managerId]);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
  });
});
