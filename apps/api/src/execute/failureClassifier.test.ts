import { describe, it, expect } from 'vitest';
import { classify } from './failureClassifier.js';

const newReasons = [
  'EnvMissing',
  'EnvDbMissing',
  'EnvSyslogMissing',
  'SyslogConnectFailed',
  'SyslogAuthFailed',
  'SyslogFileMissing',
  'SyslogTimeout',
  'LogAssertionFailed',
  'EnvSshMissing',
  'SshConnectFailed',
  'SshAuthFailed',
  'SshTimeout',
  'SshCommandFailed',
  'SshAssertionFailed',
] as const;

describe('classify - new failure reasons', () => {
  for (const name of newReasons) {
    it(`classifies ${name}`, () => {
      const err = Object.assign(new Error(`failure: ${name}`), { name });
      expect(classify(err).reason).toBe(name);
    });
  }
});

describe('classify - existing classification smoke', () => {
  it('classifies DisabledTimeout from ElementNotStable disabled', () => {
    const err = Object.assign(new Error('disabled'), { name: 'ElementNotStable', reason: 'disabled' });
    expect(classify(err).reason).toBe('DisabledTimeout');
  });

  it('classifies LoadingTimeout from ElementNotStable loading', () => {
    const err = Object.assign(new Error('loading'), { name: 'ElementNotStable', reason: 'loading' });
    expect(classify(err).reason).toBe('LoadingTimeout');
  });

  it('classifies OverlayTimeout from ElementNotStable overlay', () => {
    const err = Object.assign(new Error('overlay'), { name: 'ElementNotStable', reason: 'overlay' });
    expect(classify(err).reason).toBe('OverlayTimeout');
  });

  it('classifies AssertionMismatch on plain assertText failure', () => {
    const err = new Error('assertText failed');
    expect(classify(err).reason).toBe('AssertionMismatch');
  });

  it('does not infer NotLoggedIn from the expected value wording (login state comes from page observation)', () => {
    const err = new Error('assertText failed');
    expect(classify(err, { action: { kind: 'assertText', equals: '请先登录' } }).reason).toBe('AssertionMismatch');
  });

  it('classifies SlowLoad when durationMs > 15000', () => {
    const err = new Error('some failure');
    expect(classify(err, { durationMs: 20000 }).reason).toBe('SlowLoad');
  });

  it('classifies AiTaskAbandoned by name before the SlowLoad duration fallback', () => {
    const err = Object.assign(new Error('aiTask 放弃：目标不存在'), { name: 'AiTaskAbandoned' });
    expect(classify(err, { durationMs: 40000 }).reason).toBe('AiTaskAbandoned');
  });

  it('classifies AiTaskAbandoned by message prefix (older unnamed throws)', () => {
    expect(classify(new Error('aiTask 超过 20 轮未完成：x'), { durationMs: 40000 }).reason).toBe('AiTaskAbandoned');
  });

  it('falls back to Unknown', () => {
    const err = new Error('totally unrelated');
    expect(classify(err).reason).toBe('Unknown');
  });

  it('classifies LocatorAllFailed by message', () => {
    const err = new Error('all locator candidates failed');
    expect(classify(err).reason).toBe('LocatorAllFailed');
  });
});
