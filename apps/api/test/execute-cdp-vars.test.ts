import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { Page } from 'playwright-core';
import type { EnvCtx } from '../src/execute/envContext.js';

// Mock playwright-core: no real browser — the dispatcher logic is what is under test.
vi.mock('playwright-core', () => {
  const makeLocator = () => ({
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    press: vi.fn().mockResolvedValue(undefined),
    hover: vi.fn().mockResolvedValue(undefined),
    waitFor: vi.fn().mockResolvedValue(undefined),
    isVisible: vi.fn().mockResolvedValue(true),
    isChecked: vi.fn().mockResolvedValue(false),
    check: vi.fn().mockResolvedValue(undefined),
    uncheck: vi.fn().mockResolvedValue(undefined),
    selectOption: vi.fn().mockResolvedValue(undefined),
    innerText: vi.fn().mockResolvedValue('ORD-2048'),
    inputValue: vi.fn().mockResolvedValue('ORD-2048'),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-image')),
    filter: vi.fn().mockReturnThis(),
    first: vi.fn().mockReturnThis(),
    count: vi.fn().mockResolvedValue(1),
    pressSequentially: vi.fn().mockResolvedValue(undefined),
    // waitTargetEnabled's readiness probe (false = not disabled)
    evaluate: vi.fn().mockResolvedValue(false),
  });
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn().mockReturnValue(makeLocator()),
    getByRole: vi.fn().mockReturnValue(makeLocator()),
    getByText: vi.fn().mockReturnValue(makeLocator()),
    screenshot: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    url: vi.fn(() => 'https://example.com/path'),
    evaluate: vi.fn().mockResolvedValue('登录成功'),
    keyboard: { press: vi.fn().mockResolvedValue(undefined) },
  };
  return {
    chromium: {
      launch: vi.fn().mockResolvedValue({
        newContext: () => ({ newPage: () => Promise.resolve(page) }),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    },
  };
});

// Mock the SSH executor: the runCommand branch only needs a captured value, not a real host.
vi.mock('../src/execute/sshExec.js', () => ({
  runSshCommand: vi.fn(async () => ({
    exitCode: 0,
    stdout: 'ORD-77',
    stderr: '',
    saved: { varName: 'orderNo', value: 'ORD-77' },
  })),
  probeSsh: vi.fn(async () => 0),
  runObserveLog: vi.fn(),
}));

import { executeCaseReal } from '../src/execute/cdp.js';
import { createPlanVarScope, mergeProducedVars } from '../src/execute/planVars.js';

/** A tiny local HTTP server for the httpRequest saveAs capture. */
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ORD-55' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const CASE_ID = '00000000-0000-4000-8000-00000000v001'.replace('v', '0');

describe('cdp · step capture records', () => {
  it('an extract step records the captured value on its own step result', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'extract', locator: [{ strategy: 'css', value: '#no' }], varName: 'orderNo' }] }],
      { reportId: 'r-extract' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderNo: 'ORD-2048' });
  });

  it('an httpRequest saveAs records the captured value', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{
        order: 1,
        compiled: [{
          kind: 'httpRequest',
          method: 'GET',
          url: `${baseUrl}/order`,
          headers: [],
          // The DSL schema defaults timeoutMs to 10000 at authoring time; a raw fixture without it would fire setTimeout(undefined) instantly.
          timeoutMs: 10000,
          saveAs: { varName: 'orderId', from: 'body', path: 'id' },
        }],
      }],
      { reportId: 'r-http' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderId: 'ORD-55' });
  });

  it('a runCommand saveAs records the captured value', async () => {
    const envCtx = {
      resolveSsh: () => ({ label: 'host', host: '127.0.0.1', port: 22, user: 'u', password: 'p' }),
      sshHosts: [],
    } as unknown as EnvCtx;
    const results = await executeCaseReal(
      CASE_ID,
      [{
        order: 1,
        compiled: [{
          kind: 'runCommand',
          command: 'cat /tmp/order',
          saveAs: { varName: 'orderNo', from: 'stdout' },
        }],
      }],
      { reportId: 'r-cmd', envCtx },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderNo: 'ORD-77' });
  });

  it('a step that captures nothing records nothing', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://example.com' }] }],
      { reportId: 'r-none' },
    );
    expect(results[0]!.capturedVars).toBeUndefined();
  });
});

describe('cdp · missing-variable message inside a plan run', () => {
  it('with a plan scope the message gains the "not produced" note and the produced names', async () => {
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { userName: 'u', token: 't' }, 'login');
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{orderNo}}' }] }],
      { reportId: 'r-missing', planScope: scope },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('var-missing: {{orderNo}}');
    expect(results[0]!.error).toContain('计划变量未产出');
    expect(results[0]!.error).toContain('userName, token');
  });

  it('without a plan scope the message is unchanged', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{orderNo}}' }] }],
      { reportId: 'r-missing-plain' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('var-missing: {{orderNo}}');
    expect(results[0]!.error).not.toContain('计划变量未产出');
  });
});
