/**
 * http_probe tool unit tests: the assistant authoring toolset's HTTP forensics probe.
 * - Scope gate: out-of-environment origin rejected mechanically, request never fired;
 * - In-scope request: real node:http roundtrip against a local server, response rendered
 *   with status + a ready-made compiledStep JSON (shared zod HttpRequestAction shape).
 *
 * The tool receives the shared ToolDeps OBJECT (the same object browser tools capture) and
 * reads scopeOrigins at execute time — bootstrap reassigns the array, a construction-time
 * capture would see the stale empty whitelist forever (aliasing trap).
 */
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import type { ToolDeps } from '../src/pi/browser-tools/observe.js';

function fakeDeps(scopeOrigins: string[]): ToolDeps {
  return { page: null as never, vision: true, scopeOrigins, allowDestructive: false };
}

describe('http_probe tool', () => {
  it('越界 origin 直接拒绝且不发请求', async () => {
    const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
    const tool = createHttpProbeTool(fakeDeps(['http://127.0.0.1:1']), async () => null);
    const r = await tool.execute('x', { url: 'http://10.0.0.5/admin', method: 'GET' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/不在允许范围|越界/);
  });

  it('命中 origin 时返回状态与 compiledStep', async () => {
    const server = createServer((_q, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
      const tool = createHttpProbeTool(fakeDeps([`http://127.0.0.1:${port}`]), async () => null);
      const r = await tool.execute('x', { url: `http://127.0.0.1:${port}/ping` });
      expect(r.isError).toBeFalsy();
      const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
      expect(text).toMatch(/200/);
      expect(text).toMatch(/"kind":"httpRequest"/);
    } finally {
      server.close();
    }
  });

  it('转发会话 Cookie 时 compiledStep 带 carryLoginState:true，Cookie 不写进 compiledStep', async () => {
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.cookie);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
      const tool = createHttpProbeTool(fakeDeps([`http://127.0.0.1:${port}`]), async () => 'sid=abc');
      const r = await tool.execute('x', { url: `http://127.0.0.1:${port}/api` });
      expect(r.isError).toBeFalsy();
      expect(seen[0]).toBe('sid=abc');
      const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
      expect(text).toMatch(/"carryLoginState":true/);
      expect(text).not.toMatch(/"Cookie"/);
    } finally {
      server.close();
    }
  });

  it('显式 Cookie 头存在时不转发会话 Cookie（carryLoginState:false）', async () => {
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.cookie);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
      const tool = createHttpProbeTool(fakeDeps([`http://127.0.0.1:${port}`]), async () => 'sid=from-session');
      const r = await tool.execute('x', {
        url: `http://127.0.0.1:${port}/api`,
        headers: [{ key: 'Cookie', value: 'sid=explicit' }],
      });
      expect(r.isError).toBeFalsy();
      expect(seen[0]).toBe('sid=explicit');
      const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
      expect(text).toMatch(/"carryLoginState":false/);
    } finally {
      server.close();
    }
  });

  it('传输层失败返回可读错误并提示 allowTransportFailure', async () => {
    const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
    // Port 1 on localhost: connection refused (nothing listens there).
    const tool = createHttpProbeTool(fakeDeps(['http://127.0.0.1:1']), async () => null);
    const r = await tool.execute('x', { url: 'http://127.0.0.1:1/ping' });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('');
    expect(text).toMatch(/allowTransportFailure/);
  });

  it('未知 method 被拒', async () => {
    const { createHttpProbeTool } = await import('../src/pi/browser-tools/httpProbe.js');
    const tool = createHttpProbeTool(fakeDeps(['http://127.0.0.1:1']), async () => null);
    const r = await tool.execute('x', { url: 'http://127.0.0.1:1/ping', method: 'TRACE' });
    expect(r.isError).toBe(true);
  });
});
