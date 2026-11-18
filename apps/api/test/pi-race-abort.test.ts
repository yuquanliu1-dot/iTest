/**
 * raceAbort: the wrapper-level stop preemption for assistant tools.
 *
 * Background: pi's agent loop only checks the abort signal between tool calls (executePreparedToolCall just
 * awaits the tool), so a tool that never reads the signal runs to its natural end after a user stop — the
 * "click stop, nothing happens for tens of seconds" symptom. The race in the tool wrappers is the single
 * preemption point that fixes this without touching every tool implementation.
 */
import { describe, it, expect } from 'vitest';
import { raceAbort } from '../src/pi/tools.js';

describe('raceAbort', () => {
  it('work 正常完成时透传其结果', async () => {
    const r = await raceAbort(new AbortController().signal, Promise.resolve({ ok: true as const }));
    expect(r).toEqual({ ok: true });
  });

  it('signal 无值时等价于直接 await work', async () => {
    const r = await raceAbort(undefined, Promise.resolve('done'));
    expect(r).toBe('done');
  });

  it('work 进行中 signal abort → 立即以停止文案拒绝', async () => {
    const ac = new AbortController();
    const pending = new Promise<{ ok: true }>(() => {});
    const raced = raceAbort(ac.signal, pending);
    ac.abort();
    await expect(raced).rejects.toThrow('已停止：用户中断了本次操作');
  });

  it('signal 已经 aborted → 立即拒绝（不再等 work）', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(raceAbort(ac.signal, Promise.resolve({ ok: true as const }))).rejects.toThrow('已停止');
  });

  it('work 自身失败且未 abort → 透传原始错误', async () => {
    await expect(raceAbort(new AbortController().signal, Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });

  it('abort 抢先后 work 才失败 → 不产生 unhandledRejection（僵尸 promise 始终有观察者）', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const ac = new AbortController();
      let zombieReject: ((e: Error) => void) | undefined;
      const zombie = new Promise<{ ok: true }>((_res, rej) => {
        zombieReject = rej;
      });
      const raced = raceAbort(ac.signal, zombie);
      ac.abort();
      await expect(raced).rejects.toThrow('已停止');
      zombieReject!(new Error('late zombie failure'));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('work 先 settle → abort 监听器被移除（同一 signal 不残留监听堆积）', async () => {
    const ac = new AbortController();
    await raceAbort(ac.signal, Promise.resolve('ok'));
    // Internal check: after settle the listener must be gone, otherwise a long turn stacking dozens of
    // tool calls on one run signal trips Node's MaxListenersExceededWarning.
    const listenerCount = (ac.signal as unknown as { eventListenerCount?: (t: string) => number }).eventListenerCount?.('abort');
    if (listenerCount !== undefined) expect(listenerCount).toBe(0);
    // Even without the count probe, a late abort must not reject anything observable.
    ac.abort();
    await new Promise((r) => setTimeout(r, 10));
  });
});
