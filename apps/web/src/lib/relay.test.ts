/**
 * relay.mjs behaviour under test — the HTTP status is the platform's only signal, so the
 * distinction between "token rejected" (401) and "token fine, but my app is down" (502) is the
 * contract that keeps the probe hint truthful. Tests the served copy (public/relay.mjs); its byte
 * parity with infra/desktop-node/relay.mjs is pinned by envGuides.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const RELAY = path.resolve(process.cwd(), 'public/relay.mjs');
const TOKEN = 'relay-test-token';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Raw HTTP/1.1 GET returning { status, body } — the relay answers at the socket level, so its
 *  status must be read verbatim rather than through fetch's normalizations. */
function rawGet(port: number, pathname: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const req = net.connect(port, '127.0.0.1');
    req.on('error', reject);
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('latin1');
      resolve({
        status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0),
        body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n'),
      });
    });
    req.write(
      `GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
        Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') +
        'Connection: close\r\n\r\n',
    );
  });
}

describe('relay.mjs status contract', () => {
  let relayPort: number;
  let cdpPort: number;
  let child: ChildProcess;

  beforeAll(async () => {
    relayPort = await freePort();
    cdpPort = await freePort(); // nothing listens here: every upstream connect is refused
    child = spawn(process.execPath, [RELAY], {
      env: { ...process.env, RELAY_TOKEN: TOKEN, RELAY_PORT: String(relayPort), CDP_PORT: String(cdpPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay did not start')), 5000);
      child.stdout!.on('data', (b: Buffer) => {
        if (b.toString().includes('relay listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  });

  afterAll(() => {
    child?.kill('SIGKILL');
  });

  it('rejects a wrong token with 401', async () => {
    const r = await rawGet(relayPort, '/json/version/', { Authorization: 'Bearer wrong-token' });
    expect(r.status).toBe(401);
    expect(r.body).toBe('relay: unauthorized');
  });

  it('rejects a missing token with 401', async () => {
    expect((await rawGet(relayPort, '/json/version/')).status).toBe(401);
  });

  it('answers 502 — not 401 — when the token is right but the app DevTools port is down', async () => {
    const r = await rawGet(relayPort, '/json/version/', { Authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(502);
    // The body names the port so the user checks CDP_PORT instead of regenerating a token.
    expect(r.body).toContain(`cannot reach the app DevTools port ${cdpPort}`);
    expect(r.body).toContain('ECONNREFUSED');
  });

  // A token pasted from cmd's `set K=V && next` carries a trailing space into RELAY_TOKEN; without
  // trimming, auth fails forever while the token looks identical on both sides.
  it('tolerates surrounding whitespace in RELAY_TOKEN', async () => {
    const spacedPort = await freePort();
    const p = spawn(process.execPath, [RELAY], {
      env: { ...process.env, RELAY_TOKEN: `  ${TOKEN}  `, RELAY_PORT: String(spacedPort), CDP_PORT: String(cdpPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('relay did not start')), 5000);
        p.stdout!.on('data', (b: Buffer) => {
          if (b.toString().includes('relay listening')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      // Not 401 — auth accepted; the 502 shows the request got past the token check.
      expect((await rawGet(spacedPort, '/json/version/', { Authorization: `Bearer ${TOKEN}` })).status).toBe(502);
    } finally {
      p.kill('SIGKILL');
    }
  });

  it('refuses to start without RELAY_TOKEN', async () => {
    const p = spawn(process.execPath, [RELAY], {
      env: { ...process.env, RELAY_TOKEN: '', RELAY_PORT: String(await freePort()) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const code = await new Promise((resolve) => p.once('exit', resolve));
    expect(code).toBe(1);
  });

  // Restarting the relay with a new token while the old process still runs is the most common way
  // to end up probing "the new token" against "the old relay": the new process must die loudly.
  it('exits non-zero with a port-in-use message when another relay owns the port', async () => {
    const p = spawn(process.execPath, [RELAY], {
      env: { ...process.env, RELAY_TOKEN: 'other-token', RELAY_PORT: String(relayPort), CDP_PORT: String(cdpPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    p.stderr!.on('data', (b: Buffer) => { stderr += b.toString(); });
    const code = await new Promise((resolve) => p.once('exit', resolve));
    expect(code).toBe(1);
    expect(stderr).toContain('already in use');
  });
});