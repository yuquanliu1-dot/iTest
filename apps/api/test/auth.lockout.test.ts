import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { randomUUID } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { SCHEMA_SQL, SEED_USER_PASSWORD } from './helpers/db.js';

// Brute-force lockout: MAX_FAILED_ATTEMPTS=5 consecutive failures → locked 15 minutes (see auth.service login).
// Each scenario gets its own user so failure counters never bleed across cases (shared DB per file).
let pool: Pool;
let app: import('express').Express;

let orgId: string;
const PASSWORD = 'LockTest123!';

async function createUser(username: string, password: string, opts: { mustChange?: boolean } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users(id, username, password_hash, display_name, must_change_password, password_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, username, hashSync(password, 4), username, opts.mustChange ? true : false, opts.mustChange ? null : new Date()],
  );
  await pool.query(`INSERT INTO organization_members(organization_id, user_id, is_manager, is_user) VALUES ($1, $2, true, true)`, [orgId, id]);
  return id;
}

async function attempt(username: string, password: string) {
  return request(app).post('/api/auth/login').send({ username, password });
}

/** Pulls failed_login_attempts/locked_until straight from the DB (assert on persisted state, not just HTTP codes). */
async function counterOf(username: string): Promise<{ failed: number; lockedUntil: Date | null }> {
  const r = await pool.query(`SELECT failed_login_attempts, locked_until FROM users WHERE username = $1`, [username]);
  return { failed: r.rows[0].failed_login_attempts, lockedUntil: r.rows[0].locked_until };
}

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);

  orgId = randomUUID();
  await pool.query(`INSERT INTO organizations(id, name, path) VALUES ($1, '主组织', $2)`, [orgId, `/${orgId}/`]);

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

describe('登录连续失败锁定', () => {
  it('前 4 次错误 → 逐次 401 invalid_credentials，计数累加', async () => {
    await createUser('lockee1', PASSWORD);
    for (let i = 1; i <= 4; i++) {
      const r = await attempt('lockee1', 'wrong-pass');
      expect(r.status).toBe(401);
      expect(r.body.error).toBe('invalid_credentials');
      expect((await counterOf('lockee1')).failed).toBe(i);
    }
    expect((await counterOf('lockee1')).lockedUntil).toBeNull();
  });

  it('第 5 次错误 → 仍 401（锁在本次落库）；第 6 次 → 429 account_locked', async () => {
    const fifth = await attempt('lockee1', 'wrong-pass');
    expect(fifth.status).toBe(401);
    expect((await counterOf('lockee1')).lockedUntil).not.toBeNull();

    const sixth = await attempt('lockee1', 'wrong-pass');
    expect(sixth.status).toBe(429);
    expect(sixth.body.error).toBe('account_locked');
    // counter untouched while locked (no verify happens)
    expect((await counterOf('lockee1')).failed).toBe(5);
  });

  it('锁内提交正确密码 → 仍 429（闸先于校验，登录不当密码 oracle）', async () => {
    const r = await attempt('lockee1', PASSWORD);
    expect(r.status).toBe(429);
    expect(r.body.error).toBe('account_locked');
    expect(r.body.message).toContain('锁定');
  });

  it('锁过期后正确密码 → 200 且计数清零；后续从 0 重新累计', async () => {
    await pool.query(`UPDATE users SET locked_until = now() - interval '1 minute' WHERE username = 'lockee1'`);
    const ok = await attempt('lockee1', PASSWORD);
    expect(ok.status).toBe(200);
    expect((await counterOf('lockee1')).failed).toBe(0);
    expect((await counterOf('lockee1')).lockedUntil).toBeNull();

    // reset proven: 4 more failures stay 401 (would re-lock immediately had the counter survived)
    for (let i = 1; i <= 4; i++) {
      expect((await attempt('lockee1', 'wrong-pass')).status).toBe(401);
    }
    expect((await counterOf('lockee1')).lockedUntil).toBeNull();
    // and the 5th failure locks again
    expect((await attempt('lockee1', 'wrong-pass')).status).toBe(401);
    expect((await counterOf('lockee1')).lockedUntil).not.toBeNull();
  });

  it('中途成功清零：3 错 → 成功 → 4 错全部 401（计数未跨成功累加）', async () => {
    await createUser('lockee2', PASSWORD);
    for (let i = 0; i < 3; i++) await attempt('lockee2', 'wrong-pass');
    expect((await attempt('lockee2', PASSWORD)).status).toBe(200);
    for (let i = 1; i <= 4; i++) {
      const r = await attempt('lockee2', 'wrong-pass');
      expect(r.status).toBe(401);
    }
    expect((await counterOf('lockee2')).failed).toBe(4);
    expect((await counterOf('lockee2')).lockedUntil).toBeNull();
  });

  it('未知用户名连续失败 → 恒 401（无锁状态可挂）', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await attempt('no-such-user', 'whatever123!');
      expect(r.status).toBe(401);
      expect(r.body.error).toBe('invalid_credentials');
    }
  });

  it('锁定的 must_change 用户走 /change-password → 改密清锁，自动登录 200', async () => {
    const id = await createUser('lockee3', PASSWORD, { mustChange: true });
    // login while clean issues the change token (password_change_required, not a session)
    const pre = await attempt('lockee3', PASSWORD);
    expect(pre.body.status).toBe('password_change_required');
    const token = pre.body.passwordChangeToken;

    // lock by hand, then change password with the (token-backed, not password-backed) flow
    await pool.query(`UPDATE users SET failed_login_attempts = 5, locked_until = now() + interval '15 minutes' WHERE id = $1`, [id]);
    const changed = await request(app).post('/api/auth/change-password').send({ passwordChangeToken: token, newPassword: 'NewPass456!' });
    expect(changed.status).toBe(200);
    expect(changed.body.status).toBe('ok');
    // auto-login inside change-password passed the lock gate because the reset landed first
    const { rows } = await pool.query(`SELECT failed_login_attempts, locked_until FROM users WHERE id = $1`, [id]);
    expect(rows[0].failed_login_attempts).toBe(0);
    expect(rows[0].locked_until).toBeNull();
  });
});
