import { describe, it, expect } from 'vitest';
import { randomHex, relayCommand, relayCommandWin, proxyCommand, probeFailureHint, DESKTOP_DEBUG_CMD } from './envGuides';
import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('randomHex', () => {
  it('produces 2n lowercase hex chars of crypto randomness', () => {
    expect(randomHex(24)).toMatch(/^[0-9a-f]{48}$/);
    expect(randomHex(32)).toMatch(/^[0-9a-f]{64}$/);
    expect(randomHex(24)).not.toBe(randomHex(24));
  });
});

describe('relayCommand', () => {
  it('embeds the token and RELAY_PORT', () => {
    expect(relayCommand('5555', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=5555 CDP_PORT=9333 node relay.mjs');
  });
  it('empty port falls back to the relay default 9444', () => {
    expect(relayCommand('', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
    expect(relayCommand('   ', 'tok', '<先生成令牌>')).toBe('RELAY_TOKEN=tok RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
  });
  it('empty token keeps the localized placeholder', () => {
    expect(relayCommand('9444', '', '<先生成令牌>')).toBe('RELAY_TOKEN=<先生成令牌> RELAY_PORT=9444 CDP_PORT=9333 node relay.mjs');
  });
});

describe('proxyCommand', () => {
  it('embeds the fixed daemon token', () => {
    expect(proxyCommand('tok', '<先生成令牌>')).toBe('agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token tok');
  });
  it('empty token keeps the localized placeholder', () => {
    expect(proxyCommand('', '<先生成令牌>')).toBe('agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token <先生成令牌>');
  });
});

describe('relayCommandWin', () => {
  // One line on purpose: the block is both displayed and copied, and users paste it whole —
  // a multi-line block that renders as one line (CSS collapses \n) would fail when run.
  it('joins the set commands and the launch with && so it runs as a single command', () => {
    expect(relayCommandWin('5555', 'tok', '<先生成令牌>')).toBe(
      'set "RELAY_TOKEN=tok" && set "RELAY_PORT=5555" && set "CDP_PORT=9333" && node relay.mjs',
    );
  });
  it('never contains a newline', () => {
    expect(relayCommandWin('9444', 'tok', '<先生成令牌>')).not.toMatch(/\n/);
  });
  it('empty port falls back to 9444; empty token keeps the localized placeholder', () => {
    expect(relayCommandWin('', '', '<先生成令牌>')).toBe(
      'set "RELAY_TOKEN=<先生成令牌>" && set "RELAY_PORT=9444" && set "CDP_PORT=9333" && node relay.mjs',
    );
    expect(relayCommandWin('   ', 'tok', '<先生成令牌>')).toBe(
      'set "RELAY_TOKEN=tok" && set "RELAY_PORT=9444" && set "CDP_PORT=9333" && node relay.mjs',
    );
  });
  // cmd's `set K=V && next` keeps the space before && inside the value, so an unquoted token would
  // carry a trailing space and the relay would deny every request ("bad/missing token") while the
  // command looks correct on screen. Quoting is the only defence — assert it directly.
  it('quotes every assignment so cmd cannot swallow the space before && into the value', () => {
    const cmd = relayCommandWin('9444', 'abc123', '<placeholder>');
    for (const kv of ['RELAY_TOKEN=abc123', 'RELAY_PORT=9444', 'CDP_PORT=9333']) {
      expect(cmd).toContain(`set "${kv}"`);
    }
    // No bare assignment may survive (a bare one would eat the following space).
    expect(cmd).not.toMatch(/set [A-Z_]+=/);
  });
});

describe('DESKTOP_DEBUG_CMD', () => {
  it('matches the runbook command', () => {
    expect(DESKTOP_DEBUG_CMD).toBe('./myapp --remote-debugging-port=9333 --remote-allow-origins=*');
  });
});

describe('probeFailureHint', () => {
  it.each([
    ['connect ECONNREFUSED 1.2.3.4:9444', 'hintRelayDown'],
    ['fetch failed', 'hintRelayDown'],
    ['The operation was aborted due to timeout', 'hintRelayDown'],
    ['connect ETIMEDOUT 1.2.3.4:9444', 'hintRelayDown'],
    ['401 Unauthorized', 'hintTokenMismatch'],
    ['Invalid proxy token', 'hintTokenMismatch'],
    ['代理响应 401', 'hintTokenMismatch'],
    ['桌面端凭据解密失败', null],
    ['随机错误', null],
  ])('maps %s → %s', (error, expected) => {
    expect(probeFailureHint(error)).toBe(expected);
  });
  it('checks unreachable BEFORE auth (ECONNREFUSED wins over a coincidental 401)', () => {
    expect(probeFailureHint('connect ECONNREFUSED 127.0.0.1:401')).toBe('hintRelayDown');
  });
  // The relay answers 502 when the SUT's loopback DevTools port refuses (its body carries
  // ECONNREFUSED as well) — that must read as "start the app", never as "regenerate the token".
  it('maps the relay 502 (upstream app down) to hintAppNotRunning, not the relay-down hint', () => {
    const body =
      'Unexpected status 502 when connecting to http://10.0.0.9:9444/json/version/.\n' +
      'relay: cannot reach the app DevTools port 9333 (ECONNREFUSED)';
    expect(probeFailureHint(body)).toBe('hintAppNotRunning');
  });
  it('prefers hintAppNotRunning over the ECONNREFUSED substring inside the relay 502 body', () => {
    expect(probeFailureHint('502 Bad Gateway: connect ECONNREFUSED 127.0.0.1:9333')).toBe('hintAppNotRunning');
  });
});

describe('静态资源漂移闸', () => {
  it('public/relay.mjs 与 infra/desktop-node/relay.mjs 字节一致（防只改一份）', () => {
    const served = readFileSync(path.resolve(process.cwd(), 'public/relay.mjs'));
    const source = readFileSync(path.resolve(process.cwd(), '../../infra/desktop-node/relay.mjs'));
    expect(served.equals(source)).toBe(true);
  });
});

describe('i18n 版本漂移闸', () => {
  it('guide.mobileStep1Command pins agent-device to the version installed under apps/api (SDK upgrade → update the copy)', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(process.cwd(), '../../apps/api/node_modules/agent-device/package.json'), 'utf8')) as { version: string };
    for (const lang of ['zh-CN', 'en-US'] as const) {
      const json = JSON.parse(
        readFileSync(path.resolve(process.cwd(), `src/i18n/locales/${lang}/environments.json`), 'utf8'),
      ) as { guide: { mobileStep1Command: string } };
      expect(json.guide.mobileStep1Command).toBe(`npm i -g agent-device@${pkg.version}`);
    }
  });
});
