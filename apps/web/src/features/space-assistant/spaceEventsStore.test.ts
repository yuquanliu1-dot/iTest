import { describe, it, expect, beforeEach } from 'vitest';
import { useSpaceEventsStore } from './spaceEventsStore';

const store = () => useSpaceEventsStore.getState();

beforeEach(() => {
  store().reset();
});

describe('login_progress（环境凭据自动登录进度）', () => {
  it('start → 建卡：user/targetUrl/liveUrl 落地，result 为 null（运行中）', () => {
    store().ingest({
      type: 'login_progress',
      phase: 'start',
      user: 'qa01',
      targetUrl: 'http://e/login',
      liveUrl: '/api/assistant/threads/t1/live/abc',
    });
    expect(store().loginProgress).toEqual({
      user: 'qa01',
      targetUrl: 'http://e/login',
      result: null,
      liveUrl: '/api/assistant/threads/t1/live/abc',
    });
  });

  it('end → result=passed，liveUrl 保留（结束后定格帧靠它存活）', () => {
    store().ingest({ type: 'login_progress', phase: 'start', user: 'qa01', liveUrl: '/live/abc' });
    store().ingest({ type: 'login_progress', phase: 'end', result: 'passed' });
    expect(store().loginProgress?.result).toBe('passed');
    expect(store().loginProgress?.liveUrl).toBe('/live/abc');
  });

  it('end → result=failed', () => {
    store().ingest({ type: 'login_progress', phase: 'start', user: 'qa01', liveUrl: '/live/abc' });
    store().ingest({ type: 'login_progress', phase: 'end', result: 'failed' });
    expect(store().loginProgress?.result).toBe('failed');
  });

  it('agent_start 只清「没跑完的」登录卡：已完成的保留（定格帧跨轮存活）', () => {
    store().ingest({ type: 'login_progress', phase: 'start', user: 'qa01', liveUrl: '/live/abc' });
    store().ingest({ type: 'login_progress', phase: 'end', result: 'passed' });
    store().ingest({ type: 'agent_start' });
    expect(store().loginProgress?.result).toBe('passed');

    store().ingest({ type: 'login_progress', phase: 'start', user: 'qa01', liveUrl: '/live/def' });
    store().ingest({ type: 'agent_start' });
    expect(store().loginProgress).toBeNull();
  });
});

describe('browser_live（助手实测浏览器通道）', () => {
  it('start → 建卡：liveUrl 落地，result 为 null（直播中）', () => {
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/api/assistant/threads/t1/live/abc', seq: 1 });
    expect(store().browserLive).toEqual({ liveUrl: '/api/assistant/threads/t1/live/abc', result: null, seq: 1 });
  });

  it('end → 定格：liveUrl 保留，result=ended（结束帧靠它回放）', () => {
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/live/abc', seq: 1 });
    store().ingest({ type: 'browser_live', phase: 'end', seq: 2 });
    expect(store().browserLive).toEqual({ liveUrl: '/live/abc', result: 'ended', seq: 2 });
  });

  it('冷存储直接 end → 不炸：liveUrl=null，result=ended（断线重连只补到 end 帧也成立）', () => {
    store().ingest({ type: 'browser_live', phase: 'end', seq: 1 });
    expect(store().browserLive).toEqual({ liveUrl: null, result: 'ended', seq: 1 });
  });

  it('新一轮 start seq 更大 → 整卡覆盖（旧通道让位新通道）', () => {
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/live/old', seq: 1 });
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/live/new', seq: 2 });
    expect(store().browserLive).toEqual({ liveUrl: '/live/new', result: null, seq: 2 });
  });

  it('reset → 清空', () => {
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/live/abc', seq: 1 });
    store().reset();
    expect(store().browserLive).toBeNull();
  });

  it('agent_start 不清 browserLive：助手浏览器跨轮存活（10 分钟闲时 TTL），end 才定格', () => {
    store().ingest({ type: 'browser_live', phase: 'start', liveUrl: '/live/abc', seq: 1 });
    store().ingest({ type: 'agent_start' });
    expect(store().browserLive?.liveUrl).toBe('/live/abc');
    expect(store().browserLive?.result).toBeNull();
  });
});
