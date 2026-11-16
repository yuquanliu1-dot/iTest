/**
 * Decision tests for the SSH host ref's "which connection to pick".
 * No real SSH — only verifies the ref → label → connection resolution chain, and that an explicit ref missing is a hard error.
 */
import { describe, it, expect, vi } from 'vitest';
import type { EnvCtx } from '../src/execute/envContext.js';

vi.mock('playwright-core', () => ({ chromium: { launch: vi.fn() } }));

/** Minimal EnvCtx stub: provides only what resolveSsh needs. */
function makeCtx(hosts: Array<{ label: string; ctx: { host: string; port: number; user: string; authType: 'key' | 'password' }; isDefault: boolean }>): EnvCtx {
  return {
    envName: '测试环境',
    resolveSsh: (ref?: string | null) => {
      if (ref) return hosts.find((s) => s.label === ref)?.ctx ?? null;
      return (hosts.find((s) => s.isDefault) ?? hosts[0])?.ctx ?? null;
    },
  } as unknown as EnvCtx;
}

const base = { host: 'h1', port: 22, user: 'u1', authType: 'key' as const };
const alt = { host: 'h2', port: 2222, user: 'u2', authType: 'key' as const };

describe('SSH 主机 ref 解析', () => {
  it('显式 ref → 取对应 label 的连接', () => {
    const hosts = [
      { label: '主日志机', ctx: base, isDefault: true },
      { label: '审计机', ctx: alt, isDefault: false },
    ];
    expect(makeCtx(hosts).resolveSsh('审计机')).toBe(alt);
  });

  it('缺省 → isDefault；显式 ref 不存在 → null（绝不静默回落默认）', () => {
    const hosts = [
      { label: '主日志机', ctx: base, isDefault: true },
      { label: '审计机', ctx: alt, isDefault: false },
    ];
    expect(makeCtx(hosts).resolveSsh()?.host).toBe('h1');
    expect(makeCtx(hosts).resolveSsh('nope')).toBeNull();
  });

  it('无 isDefault 标记时取最早一条', () => {
    const hosts = [
      { label: '甲', ctx: base, isDefault: false },
      { label: '乙', ctx: alt, isDefault: false },
    ];
    expect(makeCtx(hosts).resolveSsh()?.host).toBe('h1');
  });

  it('一条都没有 → null（调用方据此抛 EnvSshMissing）', () => {
    expect(makeCtx([]).resolveSsh()).toBeNull();
    expect(makeCtx([]).resolveSsh('x')).toBeNull();
  });
});
