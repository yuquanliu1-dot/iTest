import { Client } from 'ssh2';
import type { CommandStepResult, ObserveLogAction, ObserveLogLineResult, RunCommandAction } from '@itest/shared';
import { substituteVars } from '@itest/shared';
import type { SshCtx } from './envContext.js';

export class SshConnectFailed extends Error {
  constructor(cause: string) {
    super(`ssh connect failed: ${cause}`);
    this.name = 'SshConnectFailed';
  }
}
export class SshAuthFailed extends Error {
  constructor() {
    super('ssh auth failed');
    this.name = 'SshAuthFailed';
  }
}
export class SshTimeout extends Error {
  constructor() {
    super('ssh command timeout');
    this.name = 'SshTimeout';
  }
}
export class SshCommandFailed extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'SshCommandFailed';
  }
}
export class SshAssertionFailed extends Error {
  constructor(expected: string) {
    super(`command assertion failed: ${expected}`);
    this.name = 'SshAssertionFailed';
  }
}
/** The retired observeLog step needs a log file path; a plain SSH host object carries none. */
export class SyslogFileMissing extends Error {
  constructor(p: string) {
    super(`syslog file not accessible: ${p}`);
    this.name = 'SyslogFileMissing';
  }
}

const TRUNCATE = 50;
const TIMEOUT_MS = 15_000;
/** stdout / stderr cap kept in the report (the raw output is judged before truncation). */
const STREAM_MAX = 64 * 1024;

/** Connects per authType: password passes password, key passes privateKey (ssh2 natively supports both). */
function connectSsh(env: SshCtx): Promise<Client> {
  const client = new Client();
  return new Promise((resolve, reject) => {
    client.once('ready', () => resolve(client));
    // ssh2 socket errors often carry only a code (e.g. ECONNREFUSED) with an empty message → join both for readability
    client.once('error', (err) => {
      const code = (err as { code?: string }).code;
      const detail = [err.message, code].filter(Boolean).join(' ') || 'connection failed';
      reject(
        err.message.toLowerCase().includes('auth')
          ? new SshAuthFailed()
          : new SshConnectFailed(detail),
      );
    });
    client.connect({
      host: env.host,
      port: env.port,
      username: env.user,
      ...(env.authType === 'password'
        ? { password: env.password ?? '' }
        : { privateKey: env.privateKey! }),
      readyTimeout: 8000,
    });
  });
}

interface SshExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs one command on the host and collects both streams plus the exit code. */
async function execOnSsh(env: SshCtx, command: string, timeoutMs: number): Promise<SshExecResult> {
  const client = await connectSsh(env);
  try {
    return await new Promise<SshExecResult>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new SshTimeout()), timeoutMs);
      client.exec(command, (err, ch) => {
        if (err) {
          clearTimeout(timer);
          reject(new SshConnectFailed(err.message));
          return;
        }
        // A data listener must be attached to both streams to switch them to flowing mode: an ssh2 channel is a
        // readable stream; with nobody consuming stdout it backpressures → close never fires → every command waits
        // out the full timeout (observed on prod228, 2026-10-22).
        ch.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        ch.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        ch.on('close', (code: number | null) => {
          clearTimeout(timer);
          resolve({ exitCode: code ?? 0, stdout, stderr });
        });
        ch.on('error', (e: Error) => {
          clearTimeout(timer);
          reject(new SshCommandFailed(e.message));
        });
      });
    });
  } finally {
    client.end();
  }
}

/** Connectivity probe: connect → run a trivial command → end. Returns elapsed ms. */
export async function probeSsh(env: SshCtx): Promise<number> {
  const client = await connectSsh(env);
  const startedAt = Date.now();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new SshTimeout()), TIMEOUT_MS);
      client.exec('echo iTest-ssh-probe', (err, ch) => {
        if (err) {
          clearTimeout(timer);
          reject(new SshConnectFailed(err.message));
          return;
        }
        ch.stderr.on('data', () => { /* the probe only cares about the exit code */ });
        ch.on('data', () => { /* same: attach a listener to release stdout backpressure */ });
        ch.on('close', (code: number | null) => {
          clearTimeout(timer);
          if (code !== 0) reject(new SshCommandFailed(`probe exited with code ${code}`));
          else resolve();
        });
        ch.on('error', (e: Error) => {
          clearTimeout(timer);
          reject(new SshConnectFailed(e.message));
        });
      });
    });
    return Date.now() - startedAt;
  } finally {
    client.end();
  }
}

function matchesOne(s: string, match: 'equals' | 'contains' | 'regex', expected: string): boolean {
  if (match === 'equals') return s.trim() === expected;
  if (match === 'contains') return s.includes(expected);
  if (match === 'regex') {
    try {
      return new RegExp(expected).test(s);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * runCommand step: runs one command on the SSH host and judges its output.
 * The exit code is the success criterion (non-zero → the caller fails the step); the optional assertion
 * judges stdout on top of that, and saveAs extracts a value for later steps.
 */
export async function runSshCommand(opts: {
  env: SshCtx;
  action: RunCommandAction;
  vars: Record<string, string>;
}): Promise<CommandStepResult> {
  const { env, action, vars } = opts;
  const { value: command, missing } = substituteVars(action.command, vars);
  if (missing.length > 0) throw new Error(`var-missing: {{${missing[0]!}}}`);

  const t0 = Date.now();
  const { exitCode, stdout: rawOut, stderr: rawErr } = await execOnSsh(env, command, action.timeoutMs);
  const durationMs = Date.now() - t0;

  const stdout = rawOut.length > STREAM_MAX ? rawOut.slice(0, STREAM_MAX) : rawOut;
  const stderr = rawErr.length > STREAM_MAX ? rawErr.slice(0, STREAM_MAX) : rawErr;
  const truncated = stdout.length < rawOut.length || stderr.length < rawErr.length;

  const result: CommandStepResult = {
    host: env.host,
    command,
    exitCode,
    stdout,
    stderr,
    durationMs,
    ...(truncated ? { truncated: true } : {}),
  };

  if (action.assertion) {
    // Judged on the raw stdout: truncation is a display concern and must not change the verdict.
    result.assertion = {
      matched: matchesOne(rawOut, action.assertion.match, action.assertion.expected),
      expected: action.assertion.expected,
      match: action.assertion.match,
    };
  }

  if (action.saveAs) {
    const { varName, from, pattern, group } = action.saveAs;
    const source = from === 'stderr' ? rawErr : rawOut;
    let value: string;
    if (pattern) {
      let m: RegExpExecArray | null = null;
      try {
        m = new RegExp(pattern).exec(source);
      } catch {
        m = null;
      }
      value = m ? (m[group ?? 1] ?? '') : '';
    } else {
      value = source.trim();
    }
    result.saved = { varName, value };
  }

  return result;
}

/**
 * Legacy path of the retired observeLog step: reads a log file through the host's fixed tail|awk|grep pipeline.
 * Kept so historical cases still replay; new cases use runCommand (the pipeline is the user's own command there).
 */
export async function runObserveLog(opts: {
  env: SshCtx;
  action: ObserveLogAction;
  since: Date;
}): Promise<ObserveLogLineResult> {
  const { env, action, since } = opts;
  if (!env.filePath) {
    throw new SyslogFileMissing('当前 SSH 对象未配置日志文件路径，旧「日志观察」步骤请改写为「命令执行」步骤');
  }

  const sinceIso = since.toISOString();
  const kwPattern = action.keywords
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const cmd = [
    `tail -n ${action.fromLine} '${env.filePath}'`,
    `awk -v since="${sinceIso}" '$1 >= since'`,
    kwPattern ? `grep -Ei '${kwPattern}'` : 'cat',
  ].join(' | ');

  const t0 = Date.now();
  // The pipeline's exit code is the last stage's (grep returns 1 when nothing matched — the normal case here),
  // so it is not judged; only the collected lines are.
  const { stdout: raw } = await execOnSsh(env, cmd, TIMEOUT_MS);
  const durationMs = Date.now() - t0;

  let lines = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ');
      if (space > 0 && /^\d{4}-\d{2}-\d{2}T/.test(line.slice(0, space))) {
        return { ts: line.slice(0, space), raw: line };
      }
      return { raw: line };
    });

  const truncated = lines.length > TRUNCATE;
  if (truncated) lines = lines.slice(0, TRUNCATE);

  let assertion: ObserveLogLineResult['assertion'];
  if (action.assertion) {
    assertion = {
      matched: lines.some((l) =>
        matchesOne(l.raw, action.assertion!.match, action.assertion!.expected),
      ),
      expected: action.assertion.expected,
      match: action.assertion.match,
    };
  }

  return {
    matchedLineCount: lines.length,
    durationMs,
    lines,
    ...(truncated ? { truncated: true } : {}),
    assertion,
  };
}
