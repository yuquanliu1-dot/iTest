import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedProject } from './helpers/db.js';
import { EngineUnavailable } from '../src/execute/engine.js';

// Engine mocks at the class level. execute is a hoisted vi.fn so each test
// can reset/resolve per test. prepare/release are placed on the PROTOTYPE
// (not as arrow class fields) so individual tests can spy on them via
// vi.spyOn(MobileEngine.prototype, 'prepare') for one-off behavior such as
// throwing EngineUnavailable.
const { mobileExec, webExec, desktopExec } = vi.hoisted(() => ({
  mobileExec: vi.fn(),
  webExec: vi.fn(),
  desktopExec: vi.fn(),
}));

function makeMobileEngine() {
  class MockMobileEngine {
    platform = 'mobile' as const;
    execute = mobileExec;
  }
  MockMobileEngine.prototype.prepare = vi.fn().mockResolvedValue(undefined);
  MockMobileEngine.prototype.release = vi.fn().mockResolvedValue(undefined);
  return MockMobileEngine;
}
function makeWebEngine() {
  class MockWebEngine {
    platform = 'web' as const;
    execute = webExec;
  }
  MockWebEngine.prototype.prepare = vi.fn().mockResolvedValue(undefined);
  MockWebEngine.prototype.release = vi.fn().mockResolvedValue(undefined);
  return MockWebEngine;
}
function makeDesktopEngine() {
  class MockDesktopEngine {
    platform = 'desktop' as const;
    execute = desktopExec;
  }
  MockDesktopEngine.prototype.prepare = vi.fn().mockResolvedValue(undefined);
  MockDesktopEngine.prototype.release = vi.fn().mockResolvedValue(undefined);
  return MockDesktopEngine;
}

vi.mock('../src/execute/mobileEngine.js', () => ({
  MobileEngine: makeMobileEngine(),
}));
vi.mock('../src/execute/webEngine.js', () => ({
  WebEngine: makeWebEngine(),
}));
vi.mock('../src/execute/desktopEngine.js', () => ({
  DesktopEngine: makeDesktopEngine(),
}));

// runCase imports runCaseUrl lazily — keep default behavior. envContext requires
// a default env row to exist (resolveEnv → EnvMissing otherwise). Tests insert
// that in beforeAll. cdp/visionAssert are not exercised here because the
// engine execute mock short-circuits before they run.

let pool: Pool;
let app: import('express').Express;
let projectId: string;
let groupId: string;
let versionId: string;
let envId: string;
/** The label of the mobile device object inside the environment (the reference key). */
let mobileServiceRef: string;
/** The label of the desktop execution node inside the environment (the reference key). */
let desktopServiceRef: string;
let mobileCaseId: string;
let webCaseId: string;

async function insertMobileCase(title: string, url: string | null = null): Promise<string> {
  const r = await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title, platform, default_env_id, mobile_service_ref, app_ref, url) VALUES ($1, $2, $3, 'mobile', $4, $5, $6, $7) RETURNING id`,
    [groupId, versionId, title, envId, mobileServiceRef, JSON.stringify({ bundleId: 'com.example.app' }), url],
  );
  return r.rows[0]!.id as string;
}

/** A desktop case bound to the environment's desktop execution node. */
async function insertDesktopCase(title: string, url: string | null = null): Promise<string> {
  const r = await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title, platform, default_env_id, desktop_service_ref, url) VALUES ($1, $2, $3, 'desktop', $4, $5, $6) RETURNING id`,
    [groupId, versionId, title, envId, desktopServiceRef, url],
  );
  return r.rows[0]!.id as string;
}

/** Execution is asynchronous (POST returns the running reportId immediately, and it keeps running in the background):
 *  poll the report until status !== 'running', then return the body to the assertion. */
async function waitReportDone(reportId: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rep = await request(app).get(`/api/reports/${reportId}`);
    expect(rep.status).toBe(200);
    if (rep.body.status !== 'running') return rep.body;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`report ${reportId} still running after ${timeoutMs}ms`);
}

async function insertWebCase(title: string, url: string | null = null): Promise<string> {
  const r = await pool.query(
    `INSERT INTO test_cases(group_id, version_id, title, url) VALUES ($1, $2, $3, $4) RETURNING id`,
    [groupId, versionId, title, url],
  );
  return r.rows[0]!.id as string;
}

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const seed = await seedProject(pool);
  projectId = seed.projectId;
  groupId = seed.groupId;
  versionId = seed.versionId;
  // default env (otherwise resolveEnv throws EnvMissing → runCase writes a failed
  // report before reaching the engine branch).
  const env = await pool.query(
    `INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true) RETURNING id`,
    [projectId],
  );
  envId = env.rows[0]!.id as string;
  // The mobile device now lives inside the environment as a 'mobile' object; its label is the reference key.
  mobileServiceRef = 'runcase-device';
  await pool.query(
    `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1, 'mobile', $2, $3, true)`,
    [envId, mobileServiceRef, JSON.stringify({ os: 'ios', deviceRef: 'iPhone 17 Pro' })],
  );
  // The desktop execution node: host + port + an encrypted token (the runtime entry requires all three).
  desktopServiceRef = 'runcase-relay';
  const { encrypt } = await import('../src/lib/secret-crypto.js');
  const { ciphertext, iv, tag } = encrypt('desktop-token');
  await pool.query(
    `INSERT INTO environment_objects(environment_id, object_type, label, payload, is_default) VALUES ($1, 'desktop', $2, $3, true)`,
    [envId, desktopServiceRef, JSON.stringify({
      host: '127.0.0.1',
      port: 4311,
      secret: { c: ciphertext.toString('base64'), i: iv.toString('base64'), t: tag.toString('base64') },
    })],
  );
  mobileCaseId = await insertMobileCase('runcase-mobile');
  webCaseId = await insertWebCase('runcase-web');

  const { default: express } = await import('express');
  const { executeRoute } = await import('../src/routes/execute.js');
  const { reportsRoute } = await import('../src/routes/reports.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(seed.userId, seed.username, seed.orgId, seed.orgPath);
    next();
  });
  app.use('/api', executeRoute);
  app.use('/api/reports', reportsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(() => {
  mobileExec.mockReset();
  webExec.mockReset();
  desktopExec.mockReset();
});

describe('runCase platform routing', () => {
  it('mobile case → MobileEngine.execute called with the resolved mobile device object; web not called', async () => {
    mobileExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    webExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    const r = await request(app).post(`/api/cases/${mobileCaseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);
    expect(mobileExec).toHaveBeenCalledTimes(1);
    expect(webExec).not.toHaveBeenCalled();
    const input = mobileExec.mock.calls[0]![0] as import('../src/execute/engine.js').EngineInput;
    expect(input.appRef?.bundleId).toBe('com.example.app');
    expect(input.mobile?.label).toBe(mobileServiceRef);
    expect(input.mobile?.os).toBe('ios');
    expect(input.mobile?.deviceRef).toBe('iPhone 17 Pro');

    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.status).toBe(200);
    expect(rep.body.status).toBe('passed');
    expect(rep.body.platform).toBe('mobile');
    expect(rep.body.mobileOs).toBe('ios');
    // The device snapshot carries the environment object's label.
    expect(rep.body.deviceName).toBe(mobileServiceRef);
  });

  it('MobileEngine.prepare throws EngineUnavailable → report.failureReason=EngineUnavailable, status=failed', async () => {
    const { MobileEngine } = await import('../src/execute/mobileEngine.js');
    vi.spyOn(MobileEngine.prototype, 'prepare').mockRejectedValueOnce(
      new EngineUnavailable('test device not available'),
    );
    mobileExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    const r = await request(app).post(`/api/cases/${mobileCaseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);
    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.status).toBe(200);
    expect(rep.body.status).toBe('failed');
    expect(rep.body.stepResults).toHaveLength(1);
    expect(rep.body.stepResults[0].failureReason).toBe('EngineUnavailable');
    expect(rep.body.stepResults[0].humanMessage).toContain('移动端引擎不可用');
    // The synthesized failed step also carries a start time — the report page uniformly shows "started HH:MM:SS", no gaps
    expect(rep.body.stepResults[0].startedAt).toBeTruthy();
    expect(Number.isNaN(new Date(rep.body.stepResults[0].startedAt).getTime())).toBe(false);
    // mobileExec must NOT have been called when prepare failed
    expect(mobileExec).not.toHaveBeenCalled();
  });

  it('web engine 执行抛错 → 合成 CDPUnavailable 失败步也带 startedAt', async () => {
    webExec.mockRejectedValue(new Error('page.goto: net::ERR_CONNECTION_REFUSED'));
    const r = await request(app).post(`/api/cases/${webCaseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);
    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.body.status).toBe('failed');
    expect(rep.body.stepResults).toHaveLength(1);
    expect(rep.body.stepResults[0].failureReason).toBe('CDPUnavailable');
    // The synthesized failed step also carries a start time (verified on prod228: when the browser fails to start this step had no timestamp, leaving a gap on the report page)
    expect(rep.body.stepResults[0].startedAt).toBeTruthy();
    // Case-level start/end times must land too — an engine crash doesn't mean the report never ran
    expect(rep.body.startedAt).toBeTruthy();
    expect(rep.body.finishedAt).toBeTruthy();
  });

  it('web case → WebEngine.execute called; mobile not called', async () => {
    webExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    mobileExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    const r = await request(app).post(`/api/cases/${webCaseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);
    expect(webExec).toHaveBeenCalledTimes(1);
    expect(mobileExec).not.toHaveBeenCalled();
    const input = webExec.mock.calls[0]![0] as import('../src/execute/engine.js').EngineInput;
    expect(input.mobile).toBeUndefined();

    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.body.status).toBe('passed');
    expect(rep.body.platform).toBe('web');
  });

  it('dataset-bound mobile case → multiple reports (one per row), each routed to MobileEngine', async () => {
    // create a dataset and bind to the mobile case
    const { createDataset } = await import('../src/services/datasets.service.js');
    const ds = await createDataset(projectId, {
      name: 'mobile-ds',
      columns: [
        { name: 'username', sensitive: false },
        { name: 'password', sensitive: true },
      ],
      rows: [
        { disabled: false, cells: { username: 'a', password: 'pw-1' } },
        { disabled: false, cells: { username: 'b', password: 'pw-2' } },
      ],
    });
    const dsCaseId = await insertMobileCase('mobile-ds-case');
    await pool.query(`UPDATE test_cases SET dataset_id = $1 WHERE id = $2`, [ds.id, dsCaseId]);

    mobileExec.mockReset();
    mobileExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);
    const r = await request(app).post(`/api/cases/${dsCaseId}/execute`);
    expect(r.status).toBe(200);
    expect(r.body.reportIds).toHaveLength(2);
    expect(r.body.reportId).toBe(r.body.reportIds[0]);
    await waitReportDone(r.body.reportIds[0]);
    await waitReportDone(r.body.reportIds[1]);
    expect(mobileExec).toHaveBeenCalledTimes(2);
    // row 0 should see decrypted initialVars
    const firstInput = mobileExec.mock.calls[0]![0] as import('../src/execute/engine.js').EngineInput;
    expect(firstInput.initialVars).toEqual({ username: 'a', password: 'pw-1' });
    expect(firstInput.sensitiveVarKeys).toEqual(['password']);

    const rep0 = await request(app).get(`/api/reports/${r.body.reportIds[0]}`);
    expect(rep0.body.datasetRowIndex).toBe(0);
    expect(rep0.body.status).toBe('passed');
    const rep1 = await request(app).get(`/api/reports/${r.body.reportIds[1]}`);
    expect(rep1.body.datasetRowIndex).toBe(1);
    expect(rep1.body.status).toBe('passed');
  });
});

/**
 * The initial navigation url is a web-only concept: a mobile case enters through the app launch and a desktop case
 * attaches to the app's already-open window. Resolving the url for those platforms only exposed them to a web-shaped
 * url grammar (a deep link, or a missing web service in a device-only environment) — a failure unrelated to the case.
 */
describe('runCase · the initial navigation url is a web-only concept', () => {
  it('a mobile case with a non-web url runs (the url is not a web address on this platform)', async () => {
    const caseId = await insertMobileCase('mobile-deeplink', 'myapp://orders/1');
    mobileExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);

    const r = await request(app).post(`/api/cases/${caseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);

    expect(mobileExec).toHaveBeenCalledTimes(1);
    // Neither a url nor an initial navigation target reaches the engine.
    const input = mobileExec.mock.calls[0]![0] as import('../src/execute/engine.js').EngineInput;
    expect(input.caseUrl).toBeNull();
    expect(mobileExec.mock.calls[0]![1]).toBeUndefined();
    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.body.status).toBe('passed');
  });

  it('a desktop case with a relative url runs (no web service needed in the environment)', async () => {
    const caseId = await insertDesktopCase('desktop-relative', '/orders');
    desktopExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);

    const r = await request(app).post(`/api/cases/${caseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);

    expect(desktopExec).toHaveBeenCalledTimes(1);
    const input = desktopExec.mock.calls[0]![0] as import('../src/execute/engine.js').EngineInput;
    expect(input.caseUrl).toBeNull();
    expect(desktopExec.mock.calls[0]![1]).toBeUndefined();
    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.body.status).toBe('passed');
  });

  it('a web case with a non-web url still fails with WebServiceMissing (the url matters on web)', async () => {
    const caseId = await insertWebCase('web-deeplink', 'myapp://orders/1');
    webExec.mockResolvedValue([{ order: 1, status: 'passed', durationMs: 0 }]);

    const r = await request(app).post(`/api/cases/${caseId}/execute`);
    expect(r.status).toBe(200);
    await waitReportDone(r.body.reportId);

    const rep = await request(app).get(`/api/reports/${r.body.reportId}`);
    expect(rep.body.status).toBe('failed');
    expect(rep.body.stepResults[0].failureReason).toBe('WebServiceMissing');
    expect(webExec).not.toHaveBeenCalled();
  });

  it('the case detail of a mobile case with a non-web url still loads (the url is not resolved for display)', async () => {
    const caseId = await insertMobileCase('mobile-deeplink-detail', 'myapp://orders/2');
    const detail = await request(app).get(`/api/cases/${caseId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.resolvedUrl).toBeNull();
  });
});