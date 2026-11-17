#!/usr/bin/env node
/**
 * iTest desktop execution node relay.
 *
 * Runs on the machine hosting the desktop SUT (Electron app). Chromium hard-binds the DevTools
 * server to 127.0.0.1 — `--remote-debugging-address=0.0.0.0` is ignored — so this relay is the
 * only way to expose CDP across the LAN:
 *
 *   iTest platform (playwright-core connectOverCDP)
 *     → relay (this process, Bearer-token authed, any interface)
 *       → 127.0.0.1:CDP_PORT (the app's DevTools server)
 *
 * Auth model: each incoming TCP connection must open with an HTTP request carrying
 * `Authorization: Bearer <RELAY_TOKEN>`. The first request head is inspected before any byte is
 * forwarded; wrong/missing token → 401 + close. Playwright sends the header on both the
 * /json/version fetch and the WebSocket upgrade, so both hops authenticate independently.
 *
 * The relay is transparent beyond the first head: it never rewrites Host (Chromium echoes the
 * Host header back into webSocketDebuggerUrl, which is how playwright finds its way back through
 * the relay for the WS hop). Use the node machine's LAN IP as the host registered in iTest —
 * Chromium's DevTools Host check accepts IP literals only (DNS names are rejected).
 *
 * Env:
 *   RELAY_TOKEN  required; the token to register in iTest's execution-node form
 *   RELAY_PORT   listen port, default 9444
 *   CDP_PORT     the app's loopback DevTools port, default 9333
 *
 * Launch the SUT with (Linux example):
 *   ./myapp --remote-debugging-port=9333 --remote-allow-origins=*
 */
import net from 'node:net';

const TOKEN = process.env.RELAY_TOKEN || '';
const LISTEN_PORT = Number(process.env.RELAY_PORT || 9444);
const CDP_PORT = Number(process.env.CDP_PORT || 9333);

if (!TOKEN) {
  console.error('RELAY_TOKEN is required (the token registered in iTest)');
  process.exit(1);
}

function respond(client, status, reason, body) {
  client.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
    `Connection: close\r\n` +
    `Content-Type: text/plain\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `\r\n` +
    body,
  );
}

function respond401(client) {
  respond(client, 401, 'Unauthorized', 'relay: unauthorized');
}

/** The token was accepted but the app's loopback DevTools port refused. This is NOT an auth
 *  failure and must not answer 401 — the platform would tell the user to regenerate the token
 *  while the real problem is "the SUT app is not running / CDP_PORT is wrong". */
function respond502(client, detail) {
  respond(client, 502, 'Bad Gateway', `relay: cannot reach the app DevTools port ${CDP_PORT} (${detail})`);
}

/** True when the HTTP request head carries the right Bearer token. */
function authorized(head) {
  const m = /^authorization:[ \t]*Bearer[ \t]+(\S+)[ \t]*\r\n/im.exec(head);
  return m !== null && m[1] === TOKEN;
}

const server = net.createServer((client) => {
  client.setTimeout(10000);
  client.once('data', function onHead(chunk) {
    client.setTimeout(0);
    const head = chunk.toString('latin1');
    if (!authorized(head)) {
      console.log(new Date().toISOString(), 'denied connection (bad/missing token)');
      respond401(client);
      return;
    }
    const upstream = net.connect(CDP_PORT, '127.0.0.1');
    // Before the upstream is established no byte of the client's request has been forwarded yet,
    // so the relay can still answer with a real HTTP status. Once it is up, the connection is
    // opaque and an upstream error can only be surfaced by tearing both sides down.
    let connected = false;
    upstream.on('connect', () => { connected = true; });
    upstream.on('error', (err) => {
      console.log(new Date().toISOString(), 'cdp connect failed:', err.message);
      if (!connected) respond502(client, err.code || err.message);
      client.destroy();
      upstream.destroy();
      return;
    });
    // Forward the head (possibly with early payload bytes) then pipe both ways until either side closes.
    upstream.write(chunk);
    client.pipe(upstream);
    upstream.pipe(client);
    const cleanup = () => { client.destroy(); upstream.destroy(); };
    client.on('error', cleanup);
    upstream.on('close', () => client.destroy());
  });
  client.on('timeout', () => client.destroy());
  client.on('error', () => client.destroy());
});

server.listen(LISTEN_PORT, () => {
  console.log(`relay listening on 0.0.0.0:${LISTEN_PORT} -> 127.0.0.1:${CDP_PORT} (token auth enabled)`);
});
