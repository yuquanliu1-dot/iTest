import { describe, it, expect, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentDeviceAdapter } from '../src/execute/agentDeviceAdapter.js';

/**
 * Transport-layer verification for a remote device machine (the real agent-device SDK talking
 * HTTP to a stub proxy). This is the no-Xcode/no-Android-SDK stand-in for a device machine:
 * the stub serves the proxy's two routes the api uses — `GET /health` and `POST /rpc` — and we
 * assert what actually lands on the wire: the Authorization header, the RPC method names, and
 * the zero-config refusal for a non-loopback endpoint without a token.
 *
 * The adapter keeps one SDK client per process, so the stubs below are all loopback and the
 * assertions only look at recorded requests.
 */

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
process.env.AGENT_DEVICE_STATE_DIR = process.env.AGENT_DEVICE_STATE_DIR ?? '/tmp/itest-agent-device-transport-test';

interface RecordedRequest {
  path: string;
  method: string;
  auth: string | null;
  xToken: string | null;
  body: Record<string, unknown> | null;
}

interface Stub {
  server: Server;
  requests: RecordedRequest[];
  url: string;
  healthStatus: number;
}

function makeStub(): Stub {
  const requests: RecordedRequest[] = [];
  const stub: Stub = {
    server: createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> | null = null;
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
        } catch {
          body = null;
        }
        requests.push({
          path: req.url ?? '',
          method: req.method ?? '',
          auth: req.headers.authorization ?? null,
          xToken: (req.headers['x-agent-device-token'] as string | undefined) ?? null,
          body,
        });
        if (req.url === '/health') {
          res.writeHead(stub.healthStatus, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              service: 'agent-device-proxy',
              version: '0.21.23-stub',
              rpcProtocolVersion: 2,
              instanceId: 'stub-instance',
            }),
          );
          return;
        }
        if (req.url === '/rpc' && body) {
          const method = String(body.method ?? '');
          const id = body.id ?? null;
          let payload: Record<string, unknown> = {};
          // allocate/heartbeat responses are mapped through the SDK's lease validator:
          // data.lease with mandatory leaseId/tenantId/runId/backend strings.
          if (method === 'agent_device.lease.allocate' || method === 'agent_device.lease.heartbeat') {
            const inp = ((body.params as Record<string, unknown> | undefined)?.input ?? {}) as Record<string, unknown>;
            payload = {
              lease: {
                leaseId: 'lease-stub-1',
                tenantId: String(inp.tenant ?? 'itest'),
                runId: String(inp.runId ?? 'rep'),
                backend: String(inp.leaseBackend ?? 'ios-simulator'),
                createdAt: 1700000000000,
                heartbeatAt: 1700000000000,
              },
            };
          }
          if (method === 'agent_device.lease.release') payload = { released: true };
          if (method === 'agent_device.command') payload = { nodes: [] };
          // The daemon wraps command results in an ok/data envelope.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true, data: payload } }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      });
    }),
    requests,
    url: '',
    healthStatus: 200,
  };
  return new Promise((resolve) => {
    stub.server.listen(0, '127.0.0.1', () => {
      const addr = stub.server.address() as AddressInfo;
      stub.url = `http://127.0.0.1:${addr.port}`;
      resolve(stub);
    });
  });
}

const stubs: Stub[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((s) => new Promise<void>((r) => s.server.close(() => r()))));
});

async function startStub(): Promise<Stub> {
  const s = await makeStub();
  stubs.push(s);
  return s;
}

const TOKEN = 'device-machine-secret-token';

describe('remote device machine transport (real SDK against a stub proxy)', () => {
  it('remote target with token: health probe + lease RPC + command RPC all carry the bearer token', async () => {
    const stub = await startStub();
    const adapter = await AgentDeviceAdapter.create({
      session: 'itest-mobile-rep-transport',
      platform: 'ios',
      device: 'iPhone 17 Pro',
      daemonBaseUrl: stub.url,
      daemonAuthToken: TOKEN,
      leaseBackend: 'ios-simulator',
      deviceKey: 'iPhone 17 Pro',
      clientId: 'itest-transport-test',
      runId: 'rep-transport',
      tenant: 'itest',
    });

    // The lease allocation went over the wire as agent_device.lease.allocate.
    const alloc = stub.requests.find((r) => r.body && r.body.method === 'agent_device.lease.allocate');
    expect(alloc).toBeTruthy();

    // A device command goes out as agent_device.command (JSON-RPC over POST /rpc).
    await adapter.snapshot();
    const rpcs = stub.requests.filter((r) => r.path === '/rpc');
    expect(rpcs.length).toBeGreaterThanOrEqual(2);
    expect(rpcs.every((r) => r.method === 'POST')).toBe(true);
    // Token rides the headers on every authenticated hop (both accepted spellings).
    for (const r of stub.requests) {
      expect(r.auth).toBe(`Bearer ${TOKEN}`);
      expect(r.xToken).toBe(TOKEN);
    }
    // Lease RPCs are header-only: the SDK suppresses the body token there
    // (includeTokenParam=false for a remote base URL).
    const leaseRpcs = stub.requests.filter((r) => r.path === '/rpc' && String(r.body?.method ?? '').startsWith('agent_device.lease.'));
    expect(leaseRpcs.length).toBeGreaterThanOrEqual(1);
    for (const r of leaseRpcs) {
      const params = (r.body?.params ?? {}) as Record<string, unknown>;
      expect('token' in params).toBe(false);
    }

    await adapter.close();
    const release = stub.requests.find((r) => r.body && r.body.method === 'agent_device.lease.release');
    expect(release).toBeTruthy();
  });

  it('loopback remote without a token is allowed and sends no auth header', async () => {
    const stub = await startStub();
    const adapter = await AgentDeviceAdapter.create({
      session: 'itest-mobile-rep-loopback',
      platform: 'android',
      device: 'Pixel 9',
      daemonBaseUrl: stub.url,
      leaseBackend: 'android-instance',
      deviceKey: 'Pixel 9',
      clientId: 'itest-transport-test',
      runId: 'rep-loopback',
      tenant: 'itest',
    });
    await adapter.snapshot();
    expect(stub.requests.length).toBeGreaterThanOrEqual(2);
    for (const r of stub.requests) {
      expect(r.auth).toBeNull();
      expect(r.xToken).toBeNull();
    }
    await adapter.close();
  });

  it('non-loopback remote without a token is refused before any HTTP request', async () => {
    const stub = await startStub();
    // The SDK refuses a non-loopback daemon base URL without an auth token (INVALID_ARGS,
    // thrown while resolving client settings — nothing may reach the wire).
    await expect(
      AgentDeviceAdapter.create({
        session: 'itest-mobile-rep-noauth',
        platform: 'ios',
        device: 'iPhone 17 Pro',
        daemonBaseUrl: 'http://192.0.2.1:4310',
        leaseBackend: 'ios-simulator',
        deviceKey: 'iPhone 17 Pro',
        clientId: 'itest-transport-test',
        runId: 'rep-noauth',
        tenant: 'itest',
      }),
    ).rejects.toThrow(/requires daemon authentication/i);
    expect(stub.requests).toHaveLength(0);
  });

  it('an unreachable daemon surfaces as a normalized step error mentioning the cause', async () => {
    const stub = await startStub();
    stub.healthStatus = 500; // reachable requires status < 500
    const adapter = await AgentDeviceAdapter.create({
      session: 'itest-mobile-rep-down',
      platform: 'ios',
      device: 'iPhone 17 Pro',
      daemonBaseUrl: stub.url,
      daemonAuthToken: TOKEN,
      // No lease: go straight for a command.
      clientId: 'itest-transport-test',
      runId: 'rep-down',
      tenant: 'itest',
    });
    // MobileEngine.prepare wraps this into EngineUnavailable; at the adapter boundary the
    // SDK's own message must survive normalization.
    await expect(adapter.snapshot()).rejects.toThrow(/Remote daemon is unavailable/i);
  });
});
