import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import type { RunCommandAction } from '@itest/shared';

const execMock = vi.fn();
const connectMock = vi.fn();
const endMock = vi.fn();

vi.mock('ssh2', () => ({
  Client: class FakeClient extends EventEmitter {
    connect(cfg: unknown) {
      connectMock(cfg);
      // Default: emit 'ready' so happy-path calls resolve.
      // Tests that want an error override this method on the prototype.
      const self = this as unknown as FakeClient;
      queueMicrotask(() => self.emit('ready'));
    }
    exec(cmd: string, cb: (err: null, ch: unknown) => void) {
      execMock(cmd);
      const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
      (stream as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
      cb(null, stream);
    }
    end() { endMock(); }
  },
}));

import {
  runSshCommand, probeSsh, runObserveLog,
  SshConnectFailed, SshCommandFailed, SshTimeout, SyslogFileMissing,
} from './sshExec.js';

/** What the fake channel emits once the listeners are attached. */
type ExecBehavior =
  | { stdout?: string; stderr?: string; code?: number }
  | { hang: true };

/** Installs a fake exec on the ssh2 Client prototype; returns a restore function. */
async function overrideExec(behavior: ExecBehavior) {
  const { Client } = await import('ssh2');
  const Orig = (Client as unknown as { prototype: Record<string, unknown> }).prototype;
  const original = Orig.exec;
  Orig.exec = function (cmd: string, cb: (err: null, ch: unknown) => void) {
    execMock(cmd);
    const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    (stream as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
    cb(null, stream);
    queueMicrotask(() => {
      if ('hang' in behavior) return; // never closes → the caller's timeout fires
      if (behavior.stdout) stream.emit('data', Buffer.from(behavior.stdout));
      if (behavior.stderr) stream.stderr.emit('data', Buffer.from(behavior.stderr));
      stream.emit('close', behavior.code ?? 0);
    });
  };
  return () => { Orig.exec = original; };
}

const KEY_ENV = { host: '10.0.0.5', port: 22, user: 'itest', authType: 'key' as const, privateKey: Buffer.from('FAKEKEY') };
const PW_ENV = { host: '10.0.0.6', port: 2222, user: 'itest', authType: 'password' as const, password: 'hunter2' };

function commandAction(over: Partial<RunCommandAction> = {}): RunCommandAction {
  return { kind: 'runCommand', command: 'echo hello', timeoutMs: 5000, ...over };
}

beforeEach(() => {
  execMock.mockReset();
  connectMock.mockReset();
  endMock.mockReset();
});

describe('runSshCommand', () => {
  it('runs the command verbatim and collects stdout/stderr + exit code', async () => {
    const restore = await overrideExec({ stdout: 'hello\n', stderr: 'warn\n', code: 3 });
    try {
      const result = await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ command: 'tail -n 200 /var/log/app.log | grep -i timeout' }),
        vars: {},
      });

      expect(execMock).toHaveBeenCalledTimes(1);
      expect(execMock.mock.calls[0]?.[0]).toBe('tail -n 200 /var/log/app.log | grep -i timeout');
      expect(result.host).toBe('10.0.0.5');
      expect(result.command).toBe('tail -n 200 /var/log/app.log | grep -i timeout');
      expect(result.stdout).toBe('hello\n');
      expect(result.stderr).toBe('warn\n');
      expect(result.exitCode).toBe(3);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(endMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('connects with privateKey for key auth', async () => {
    const restore = await overrideExec({ stdout: 'ok' });
    try {
      await runSshCommand({ env: KEY_ENV, action: commandAction(), vars: {} });
      const cfg = connectMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(cfg.host).toBe('10.0.0.5');
      expect(cfg.port).toBe(22);
      expect(cfg.username).toBe('itest');
      expect(cfg.privateKey).toBe(KEY_ENV.privateKey);
    } finally {
      restore();
    }
  });

  it('connects with password (no privateKey in cfg) when authType is password', async () => {
    const restore = await overrideExec({ stdout: 'ok' });
    try {
      await runSshCommand({ env: PW_ENV, action: commandAction(), vars: {} });
      const cfg = connectMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(cfg.password).toBe('hunter2');
      expect(cfg).not.toHaveProperty('privateKey');
    } finally {
      restore();
    }
  });

  it('substitutes {{var}} in the command', async () => {
    const restore = await overrideExec({ stdout: 'ok' });
    try {
      await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ command: 'grep -n "{{token}}" /etc/app.conf' }),
        vars: { token: 'abc123' },
      });
      expect(execMock.mock.calls[0]?.[0]).toBe('grep -n "abc123" /etc/app.conf');
    } finally {
      restore();
    }
  });

  it('missing {{var}} → var-missing error (no command is run)', async () => {
    const restore = await overrideExec({ stdout: 'ok' });
    try {
      await expect(
        runSshCommand({ env: KEY_ENV, action: commandAction({ command: 'echo {{nope}}' }), vars: {} }),
      ).rejects.toThrow(/var-missing: \{\{nope\}\}/);
      expect(execMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('assertion contains: hit → matched true', async () => {
    const restore = await overrideExec({ stdout: 'service started on 8080\n' });
    try {
      const result = await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ assertion: { match: 'contains', expected: 'started' } }),
        vars: {},
      });
      expect(result.assertion).toEqual({ matched: true, expected: 'started', match: 'contains' });
    } finally {
      restore();
    }
  });

  it('assertion contains: miss → matched false', async () => {
    const restore = await overrideExec({ stdout: 'service stopped\n' });
    try {
      const result = await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ assertion: { match: 'contains', expected: 'started' } }),
        vars: {},
      });
      expect(result.assertion?.matched).toBe(false);
    } finally {
      restore();
    }
  });

  it('saveAs with a regex pattern captures the group', async () => {
    const restore = await overrideExec({ stdout: 'token=XYZ789\n' });
    try {
      const result = await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ saveAs: { varName: 'token', from: 'stdout', pattern: 'token=(\\w+)' } }),
        vars: {},
      });
      expect(result.saved).toEqual({ varName: 'token', value: 'XYZ789' });
    } finally {
      restore();
    }
  });

  it('saveAs without a pattern takes the trimmed whole output', async () => {
    const restore = await overrideExec({ stdout: '  42  \n' });
    try {
      const result = await runSshCommand({
        env: KEY_ENV,
        action: commandAction({ saveAs: { varName: 'answer', from: 'stdout' } }),
        vars: {},
      });
      expect(result.saved).toEqual({ varName: 'answer', value: '42' });
    } finally {
      restore();
    }
  });

  it('times out when the command never closes', async () => {
    const restore = await overrideExec({ hang: true });
    try {
      await expect(
        runSshCommand({ env: KEY_ENV, action: commandAction({ timeoutMs: 1000 }), vars: {} }),
      ).rejects.toBeInstanceOf(SshTimeout);
      expect(endMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('reports a connect failure as SshConnectFailed', async () => {
    const { Client } = await import('ssh2');
    const Orig = (Client as unknown as { prototype: Record<string, unknown> }).prototype;
    const original = Orig.connect;
    Orig.connect = function (cfg: unknown) {
      connectMock(cfg);
      const self = this as unknown as EventEmitter;
      queueMicrotask(() => self.emit('error', new Error('connection refused')));
    };
    try {
      await expect(
        runSshCommand({ env: KEY_ENV, action: commandAction(), vars: {} }),
      ).rejects.toBeInstanceOf(SshConnectFailed);
    } finally {
      Orig.connect = original;
    }
  });
});

describe('probeSsh', () => {
  it('runs a trivial echo and resolves the latency', async () => {
    const restore = await overrideExec({ stdout: 'iTest-ssh-probe\n' });
    try {
      const ms = await probeSsh(PW_ENV);
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(execMock.mock.calls[0]?.[0]).toBe('echo iTest-ssh-probe');
      expect(endMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('rejects with SshCommandFailed when the probe exits non-zero', async () => {
    const restore = await overrideExec({ stderr: 'boom\n', code: 1 });
    try {
      await expect(probeSsh(PW_ENV)).rejects.toBeInstanceOf(SshCommandFailed);
    } finally {
      restore();
    }
  });
});

describe('runObserveLog (legacy path)', () => {
  it('connects with privateKey and execs a tail + awk pipeline', async () => {
    const restore = await overrideExec({
      stdout: '2026-10-03T10:00:00Z login ok for user=alice\n2026-10-03T10:00:01Z session opened\n',
    });
    try {
      const env = { ...KEY_ENV, filePath: '/var/log/syslog' };
      const action = {
        kind: 'observeLog' as const,
        windowMs: 60000,
        keywords: ['login'],
        fromLine: 200,
      };
      const since = new Date('2026-10-03T09:00:00Z');

      const result = await runObserveLog({ env, action, since });

      expect(connectMock).toHaveBeenCalledTimes(1);
      const cfg = connectMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(cfg.host).toBe('10.0.0.5');
      expect(cfg.privateKey).toBe(env.privateKey);

      expect(execMock).toHaveBeenCalledTimes(1);
      const cmd = execMock.mock.calls[0]?.[0] as string;
      expect(cmd.startsWith('tail -n 200')).toBe(true);
      expect(cmd).toContain('awk');
      expect(cmd).toContain('grep');

      expect(endMock).toHaveBeenCalledTimes(1);
      expect(result.matchedLineCount).toBe(2);
      expect(result.lines[0]?.ts).toBe('2026-10-03T10:00:00Z');
    } finally {
      restore();
    }
  });

  // The retired step needs a log file path; a plain SSH host object carries none → the step must fail
  // with an actionable message instead of running a broken pipeline.
  it('throws SyslogFileMissing when the SSH host has no filePath', async () => {
    await expect(
      runObserveLog({
        env: KEY_ENV,
        action: { kind: 'observeLog' as const, windowMs: 60000, keywords: [], fromLine: 100 },
        since: new Date('2026-10-03T09:00:00Z'),
      }),
    ).rejects.toBeInstanceOf(SyslogFileMissing);
    expect(execMock).not.toHaveBeenCalled();
  });

  it('exports SyslogFileMissing error class', () => {
    expect(SyslogFileMissing).toBeDefined();
    const e = new SyslogFileMissing('/var/log/missing.log');
    expect(e.name).toBe('SyslogFileMissing');
    expect(e.message).toContain('/var/log/missing.log');
  });
});
