import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * liveViewBus unit tests. Real Redis is out of unit-test scope (covered by the prod228 smoke):
 * - envelope encode/decode: pure-function round-trip / illegal input;
 * - REDIS_URL missing: all primitives no-op (the run precondition for local dev and the existing live-view.test.ts);
 * - vi.doMock('ioredis'): simulates the pub/sub connection, verifying publish params and messageBuffer dispatch/subscription bookkeeping.
 */
import {
  encodeEvent,
  decodeEvent,
  heartbeatSet,
  heartbeatClear,
  publishFrame,
  publishEnd,
  publishAction,
  appendRecording,
  expireRecording,
  clearRecording,
  remoteSourceAlive,
  readRemoteRecording,
  remoteRecordingInfo,
  subscribeMirror,
  viewersIncr,
  viewersDecr,
  viewersTouch,
  viewersGet,
  VIEWERS_TTL_MS,
  EV_FRAME,
  EV_END,
  EV_ACTION,
  MAX_REC_FRAMES,
  REC_TTL_MS,
} from '../src/execute/liveViewBus.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

describe('信封编解码', () => {
  it('帧 round-trip：type/ts/jpeg 字节保真', () => {
    const ts = 1729750000123.456;
    const buf = encodeEvent(EV_FRAME, ts, JPEG);
    expect(buf.length).toBe(9 + JPEG.length);
    const ev = decodeEvent(buf)!;
    expect(ev.type).toBe(EV_FRAME);
    expect(ev.ts).toBe(ts);
    expect(ev.payload.equals(JPEG)).toBe(true);
  });

  it('end 信封无 payload；空 payload 帧也合法', () => {
    const end = decodeEvent(encodeEvent(EV_END, 42))!;
    expect(end.type).toBe(EV_END);
    expect(end.ts).toBe(42);
    expect(end.payload.length).toBe(0);
    const empty = decodeEvent(encodeEvent(EV_FRAME, 1, Buffer.alloc(0)))!;
    expect(empty.type).toBe(EV_FRAME);
    expect(empty.payload.length).toBe(0);
  });

  it('action round-trip：type/ts/JSON payload 保真（EV_ACTION 不是未知类型）', () => {
    const ts = 1729750000456.789;
    const payload = Buffer.from('{"kind":"click","label":"按钮「登录」"}', 'utf8');
    const ev = decodeEvent(encodeEvent(EV_ACTION, ts, payload))!;
    expect(ev.type).toBe(EV_ACTION);
    expect(ev.ts).toBe(ts);
    expect(ev.payload.equals(payload)).toBe(true);
  });

  it('非法输入 → null：截断 / 未知 type / 空 buffer', () => {
    expect(decodeEvent(Buffer.alloc(8))).toBeNull();
    expect(decodeEvent(Buffer.alloc(0))).toBeNull();
    const bad = encodeEvent(EV_FRAME, 1, JPEG);
    bad.writeUInt8(0x7f, 0);
    expect(decodeEvent(bad)).toBeNull();
    // biome-ignore lint/suspicious/noExplicitAny: deliberately feeding a non-Buffer
    expect(decodeEvent(undefined as never)).toBeNull();
  });
});

describe('REDIS_URL 缺失 → 全部 no-op', () => {
  beforeEach(() => {
    delete process.env.REDIS_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('发布/心跳/录制/观看者回写系列不抛、不建连接', () => {
    expect(() => {
      heartbeatSet('k');
      heartbeatClear('k');
      publishFrame('k', Date.now(), JPEG);
      publishEnd('k');
      publishAction('k', Date.now(), Buffer.from('{}'));
      appendRecording('k', Date.now(), JPEG);
      expireRecording('k');
      clearRecording('k');
      viewersIncr('k');
      viewersDecr('k');
      viewersTouch('k');
    }).not.toThrow();
  });

  it('读取系列返回空值：remoteSourceAlive=false / readRemoteRecording=[] / remoteRecordingInfo=null / viewersGet=0', async () => {
    await expect(remoteSourceAlive('k')).resolves.toBe(false);
    await expect(readRemoteRecording('k')).resolves.toEqual([]);
    await expect(remoteRecordingInfo('k')).resolves.toBeNull();
    await expect(viewersGet('k')).resolves.toBe(0);
  });

  it('subscribeMirror 退订函数可调（无连接、无异常）', () => {
    const unsub = subscribeMirror('k', { onFrame: () => {}, onEnd: () => {} });
    expect(() => unsub()).not.toThrow();
  });
});

// ── mock ioredis: simulating the minimal command set used by this module ─────────────────────────────────

interface FakeCall {
  cmd: string;
  args: unknown[];
}

class FakeRedis {
  static all: FakeRedis[] = [];
  listeners: Record<string, Array<(...args: never[]) => void>> = {};
  calls: FakeCall[] = [];
  /** Fixed return value per command name (default null); an Error instance → reject (tests the catch path). */
  results: Record<string, unknown> = {};
  pipelineOps: FakeCall[] = [];
  constructor() {
    FakeRedis.all.push(this);
  }
  on(evt: string, cb: (...args: never[]) => void) {
    (this.listeners[evt] ??= []).push(cb);
    return this;
  }
  emit(evt: string, ...args: unknown[]) {
    for (const cb of [...(this.listeners[evt] ?? [])]) (cb as (...a: unknown[]) => void)(...args);
  }
  private exec(cmd: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ cmd, args });
    const v = this.results[cmd];
    if (v instanceof Error) return Promise.reject(v);
    return Promise.resolve(v ?? null);
  }
  set(...args: unknown[]) { return this.exec('set', ...args); }
  del(...args: unknown[]) { return this.exec('del', ...args); }
  exists(...args: unknown[]) { return this.exec('exists', ...args); }
  publish(...args: unknown[]) { return this.exec('publish', ...args); }
  incr(...args: unknown[]) { return this.exec('incr', ...args); }
  decr(...args: unknown[]) { return this.exec('decr', ...args); }
  get(...args: unknown[]) { return this.exec('get', ...args); }
  llen(...args: unknown[]) { return this.exec('llen', ...args); }
  pexpire(...args: unknown[]) { return this.exec('pexpire', ...args); }
  pttl(...args: unknown[]) { return this.exec('pttl', ...args); }
  lrangeBuffer(...args: unknown[]) { return this.exec('lrangeBuffer', ...args); }
  subscribe(...args: unknown[]) { return this.exec('subscribe', ...args); }
  unsubscribe(...args: unknown[]) { return this.exec('unsubscribe', ...args); }
  pipeline() {
    const ops = this.pipelineOps;
    const api = {
      rpush: (...args: unknown[]) => { ops.push({ cmd: 'rpush', args }); return api; },
      ltrim: (...args: unknown[]) => { ops.push({ cmd: 'ltrim', args }); return api; },
      pexpire: (...args: unknown[]) => { ops.push({ cmd: 'pexpire', args }); return api; },
      incr: (...args: unknown[]) => { ops.push({ cmd: 'incr', args }); return api; },
      exec: async () => {
        this.calls.push({ cmd: 'pipeline.exec', args: [...ops] });
        return [] as unknown[];
      },
    };
    return api;
  }
  callsOf(cmd: string): FakeCall[] {
    return this.calls.filter((c) => c.cmd === cmd);
  }
}

/** Dynamically load a fresh bus module with fake ioredis attached (connection state resets with the module). */
async function freshBusWithFakeRedis() {
  vi.resetModules();
  FakeRedis.all = [];
  vi.doMock('ioredis', () => ({ default: FakeRedis }));
  return import('../src/execute/liveViewBus.js');
}

describe('源侧发布（mock ioredis）', () => {
  beforeEach(() => {
    process.env.REDIS_URL = 'redis://localhost:6379';
  });
  afterEach(() => {
    delete process.env.REDIS_URL;
    vi.doUnmock('ioredis');
    vi.restoreAllMocks();
  });

  it('heartbeatSet/Clear：键名与 PX 参数正确（普通连接承载发布+读）', async () => {
    const bus = await freshBusWithFakeRedis();
    bus.heartbeatSet('planrun:1');
    bus.heartbeatClear('planrun:1');
    const pub = FakeRedis.all[0]!;
    expect(pub).toBeDefined();
    expect(pub.callsOf('set')[0]).toEqual({ cmd: 'set', args: ['itest:live-active:planrun:1', '1', 'PX', 10_000] });
    expect(pub.callsOf('del')[0]).toEqual({ cmd: 'del', args: ['itest:live-active:planrun:1'] });
  });

  it('publishFrame/End：信封字节可解码回原帧；appendRecording 走 pipeline（rpush/ltrim/pexpire）', async () => {
    const bus = await freshBusWithFakeRedis();
    const ts = 1729750000123.456;
    bus.publishFrame('case:2', ts, JPEG);
    bus.publishEnd('case:2');
    const pub = FakeRedis.all[0]!;
    const frameMsg = pub.callsOf('publish')[0]!.args[1] as Buffer;
    const ev = decodeEvent(frameMsg)!;
    expect(ev.type).toBe(EV_FRAME);
    expect(ev.ts).toBe(ts);
    expect(ev.payload.equals(JPEG)).toBe(true);
    const endMsg = pub.callsOf('publish')[1]!.args[1] as Buffer;
    expect(decodeEvent(endMsg)!.type).toBe(EV_END);

    bus.appendRecording('case:2', ts, JPEG);
    // The fake's pipeline.exec spreads ops into args (args is the op list)
    const pipe = pub.callsOf('pipeline.exec')[0]!.args as unknown as FakeCall[];
    expect(pipe.map((o) => o.cmd)).toEqual(['rpush', 'ltrim', 'pexpire']);
    expect(pipe[0]!.args[0]).toBe('itest:live-rec:case:2');
    expect(decodeEvent(pipe[0]!.args[1] as Buffer)!.payload.equals(JPEG)).toBe(true);
    expect(pipe[1]!.args).toEqual(['itest:live-rec:case:2', -MAX_REC_FRAMES, -1]);
    expect(pipe[2]!.args).toEqual(['itest:live-rec:case:2', REC_TTL_MS]);
    bus.expireRecording('case:2');
    bus.clearRecording('case:2');
    expect(pub.callsOf('pexpire')[0]!.args).toEqual(['itest:live-rec:case:2', REC_TTL_MS]);
    expect(pub.callsOf('del')[0]!.args).toEqual(['itest:live-rec:case:2']);
  });

  it('publishAction：EV_ACTION 信封发到同一频道，payload 原样', async () => {
    const bus = await freshBusWithFakeRedis();
    const payload = Buffer.from('{"kind":"fill","label":"输入框「用户名」"}', 'utf8');
    bus.publishAction('case:3', 123.5, payload);
    const pub = FakeRedis.all[0]!;
    const msg = pub.callsOf('publish')[0]!;
    expect(msg.args[0]).toBe('itest:live:case:3');
    const ev = decodeEvent(msg.args[1] as Buffer)!;
    expect(ev.type).toBe(EV_ACTION);
    expect(ev.ts).toBe(123.5);
    expect(ev.payload.equals(payload)).toBe(true);
  });

  it('观看者回写：INCR+PEXPIRE 走 pipeline、DECR/Touch 键与 TTL 正确、GET 钳负/报错→0', async () => {
    const bus = await freshBusWithFakeRedis();
    bus.viewersIncr('k');
    const pub = FakeRedis.all[0]!;
    const pipe = pub.callsOf('pipeline.exec')[0]!.args as unknown as FakeCall[];
    expect(pipe.map((o) => o.cmd)).toEqual(['incr', 'pexpire']);
    expect(pipe[0]!.args).toEqual(['itest:live-viewers:k']);
    expect(pipe[1]!.args).toEqual(['itest:live-viewers:k', VIEWERS_TTL_MS]);

    bus.viewersDecr('k');
    expect(pub.callsOf('decr')[0]!.args).toEqual(['itest:live-viewers:k']);
    bus.viewersTouch('k');
    expect(pub.callsOf('pexpire')[0]!.args).toEqual(['itest:live-viewers:k', VIEWERS_TTL_MS]);

    pub.results.get = '3';
    await expect(bus.viewersGet('k')).resolves.toBe(3);
    pub.results.get = '-2'; // crash leftover: decr went below 0 → reader clamps to 0
    await expect(bus.viewersGet('k')).resolves.toBe(0);
    pub.results.get = null;
    await expect(bus.viewersGet('k')).resolves.toBe(0);
    pub.results.get = new Error('down');
    await expect(bus.viewersGet('k')).resolves.toBe(0);
  });
});

describe('镜像侧读取与订阅（mock ioredis）', () => {
  beforeEach(() => {
    process.env.REDIS_URL = 'redis://localhost:6379';
  });
  afterEach(() => {
    delete process.env.REDIS_URL;
    vi.doUnmock('ioredis');
    vi.restoreAllMocks();
  });

  it('remoteSourceAlive：exists>0 → true；命令报错 → false', async () => {
    const bus = await freshBusWithFakeRedis();
    void bus.remoteSourceAlive('k');
    const pub = FakeRedis.all[0]!;
    pub.results.exists = 1;
    await expect(bus.remoteSourceAlive('k')).resolves.toBe(true);
    pub.results.exists = new Error('down');
    await expect(bus.remoteSourceAlive('k')).resolves.toBe(false);
    expect(pub.callsOf('exists')[0]!.args).toEqual(['itest:live-active:k']);
  });

  it('remoteRecordingInfo：LLEN/首末帧/PTTL 汇总；空列表 → null；读取报错 → null', async () => {
    const bus = await freshBusWithFakeRedis();
    void bus.remoteRecordingInfo('k');
    const pub = FakeRedis.all[0]!;
    const env = encodeEvent(EV_FRAME, 1000, JPEG);
    pub.results.llen = 1;
    pub.results.lrangeBuffer = [env];
    pub.results.pttl = 5000;
    await expect(bus.remoteRecordingInfo('k')).resolves.toEqual({ frames: 1, firstTs: 1000, lastTs: 1000, ttlMs: 5000 });
    pub.results.llen = 0;
    await expect(bus.remoteRecordingInfo('k')).resolves.toBeNull();
    pub.results.llen = new Error('down');
    await expect(bus.remoteRecordingInfo('k')).resolves.toBeNull();
  });

  it('readRemoteRecording：只保留帧事件、按序解出 payload；报错 → []', async () => {
    const bus = await freshBusWithFakeRedis();
    void bus.readRemoteRecording('k');
    const pub = FakeRedis.all[0]!;
    pub.results.lrangeBuffer = [
      encodeEvent(EV_FRAME, 1, JPEG),
      encodeEvent(EV_END, 2),
      Buffer.from('garbage'),
    ];
    const frames = await bus.readRemoteRecording('k');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.ts).toBe(1);
    expect(frames[0]!.data.equals(JPEG)).toBe(true);
    pub.results.lrangeBuffer = new Error('down');
    await expect(bus.readRemoteRecording('k')).resolves.toEqual([]);
  });

  it('subscribeMirror：首订阅触发 SUBSCRIBE；messageBuffer 分发帧/end；非本前缀忽略', async () => {
    const bus = await freshBusWithFakeRedis();
    const got: Array<{ ts: number; jpeg: Buffer }> = [];
    let ended = 0;
    const unsub = bus.subscribeMirror('planrun:9', {
      onFrame: (ts, jpeg) => got.push({ ts, jpeg }),
      onEnd: () => ended++,
    });
    const sub = FakeRedis.all[0]!;
    expect(sub.callsOf('subscribe')[0]!.args).toEqual(['itest:live:planrun:9']);

    const chan = Buffer.from('itest:live:planrun:9');
    sub.emit('messageBuffer', chan, encodeEvent(EV_FRAME, 7, JPEG));
    expect(got).toEqual([{ ts: 7, jpeg: JPEG }]);
    sub.emit('messageBuffer', chan, encodeEvent(EV_END, 8));
    expect(ended).toBe(1);
    sub.emit('messageBuffer', Buffer.from('itest:sse:planrun:9'), encodeEvent(EV_FRAME, 9, JPEG));
    sub.emit('messageBuffer', chan, Buffer.from('junk'));
    expect(got).toHaveLength(1);
    expect(ended).toBe(1);

    unsub();
    expect(sub.callsOf('unsubscribe')[0]!.args).toEqual(['itest:live:planrun:9']);
    sub.emit('messageBuffer', chan, encodeEvent(EV_FRAME, 10, JPEG));
    expect(got).toHaveLength(1); // after unsubscribe the local callback no longer fires
  });

  it('subscribeMirror：EV_ACTION 走 onAction（空 payload 丢弃）；无 onAction 不抛', async () => {
    const bus = await freshBusWithFakeRedis();
    const actions: Array<{ ts: number; body: string }> = [];
    bus.subscribeMirror('k', {
      onFrame: () => {},
      onEnd: () => {},
      onAction: (ts, payload) => actions.push({ ts, body: payload.toString() }),
    });
    const sub = FakeRedis.all[0]!;
    const chan = Buffer.from('itest:live:k');
    sub.emit('messageBuffer', chan, encodeEvent(EV_ACTION, 11, Buffer.from('{"kind":"click"}')));
    expect(actions).toEqual([{ ts: 11, body: '{"kind":"click"}' }]);
    sub.emit('messageBuffer', chan, encodeEvent(EV_FRAME, 12, JPEG)); // frames don't leak into onAction
    sub.emit('messageBuffer', chan, encodeEvent(EV_ACTION, 13)); // empty payload → dropped
    expect(actions).toHaveLength(1);
    // A subscriber without onAction ignores action events silently
    bus.subscribeMirror('k-noact', { onFrame: () => {}, onEnd: () => {} });
    expect(() =>
      sub.emit('messageBuffer', Buffer.from('itest:live:k-noact'), encodeEvent(EV_ACTION, 14, Buffer.from('{}'))),
    ).not.toThrow();
  });

  it('同 key 多镜像共享一条订阅；末个离开才 UNSUBSCRIBE', async () => {
    const bus = await freshBusWithFakeRedis();
    const aFrames: number[] = [];
    const bFrames: number[] = [];
    const unsubA = bus.subscribeMirror('k', { onFrame: (ts) => aFrames.push(ts), onEnd: () => {} });
    const unsubB = bus.subscribeMirror('k', { onFrame: (ts) => bFrames.push(ts), onEnd: () => {} });
    const sub = FakeRedis.all[0]!;
    expect(sub.callsOf('subscribe')).toHaveLength(1); // shared subscription, no duplicate SUBSCRIBE

    sub.emit('messageBuffer', Buffer.from('itest:live:k'), encodeEvent(EV_FRAME, 1, JPEG));
    expect(aFrames).toEqual([1]);
    expect(bFrames).toEqual([1]);

    unsubA();
    sub.emit('messageBuffer', Buffer.from('itest:live:k'), encodeEvent(EV_FRAME, 2, JPEG));
    expect(aFrames).toEqual([1]);
    expect(bFrames).toEqual([1, 2]);
    expect(sub.callsOf('unsubscribe')).toHaveLength(0); // b is still in

    unsubB();
    expect(sub.callsOf('unsubscribe')[0]!.args).toEqual(['itest:live:k']);
    unsubA(); // idempotent
    expect(sub.callsOf('unsubscribe')).toHaveLength(1);
  });
});

// ── liveView × bus integration (mocking the whole bus module; asserts hook calls and mirror fallback)─────────

const JPEG2 = Buffer.from([0xff, 0xd8, 0xff, 0xda]);
const FRAME_HEADER = Buffer.from('--frame\r\nContent-Type: image/jpeg');

function countBytes(buf: Buffer, pat: Buffer): number {
  let n = 0;
  let i = 0;
  while ((i = buf.indexOf(pat, i)) !== -1) {
    n++;
    i += pat.length;
  }
  return n;
}

/** Fake req/res (same fakeConn as live-view.test.ts: captures writeHead/write/end and the close callback). */
function fakeConn() {
  let onClose: (() => void) | null = null;
  const chunks: Array<string | Buffer> = [];
  const res = {
    headers: null as Record<string, string> | null,
    status: 0,
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(chunk);
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) chunks.push(chunk);
      this.writableEnded = true;
    },
  };
  const req = { on: (_e: 'close', fn: () => void) => { onClose = fn; } };
  return {
    req,
    res,
    close: () => onClose?.(),
    body: () => Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : c))),
    hasJpeg: () => Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : c))).includes(JPEG),
  };
}

/** Dynamically load a fresh liveView module with a spy bus attached. redisReady defaults to true (fallback is testable); override per case. */
async function freshLiveViewWithBus() {
  vi.resetModules();
  const bus = {
    redisReady: vi.fn(() => true),
    heartbeatSet: vi.fn(),
    heartbeatClear: vi.fn(),
    publishFrame: vi.fn(),
    publishEnd: vi.fn(),
    publishAction: vi.fn(),
    appendRecording: vi.fn(),
    expireRecording: vi.fn(),
    clearRecording: vi.fn(),
    remoteSourceAlive: vi.fn(async () => false),
    remoteRecordingInfo: vi.fn(async () => null),
    readRemoteRecording: vi.fn(async () => [] as Array<{ ts: number; data: Buffer }>),
    subscribeMirror: vi.fn(() => () => {}),
    viewersIncr: vi.fn(),
    viewersDecr: vi.fn(),
    viewersTouch: vi.fn(),
    viewersGet: vi.fn(async () => 0),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  vi.doMock('../src/execute/liveViewBus.js', () => ({
    MAX_REC_FRAMES: 1200,
    REC_TTL_MS: 30 * 60_000,
    EV_FRAME: 0x01,
    EV_END: 0x02,
    EV_ACTION: 0x03,
    encodeEvent: vi.fn(),
    decodeEvent: vi.fn(),
    ...bus,
  }));
  vi.doMock('../src/logger.js', () => ({ logger }));
  const mod = await import('../src/execute/liveView.js');
  return { mod, bus, logger };
}

describe('liveView × bus 集成', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/execute/liveViewBus.js');
    vi.doUnmock('../src/logger.js');
    vi.restoreAllMocks();
  });

  it('源侧钩子：register 清录制+心跳；fanout 发布帧；record 追加；tick 续心跳；close 发布 end+清心跳+过期录制', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    const live = mod.registerLiveView('planrun:it');
    expect(bus.clearRecording).toHaveBeenCalledWith('planrun:it');
    expect(bus.heartbeatSet).toHaveBeenCalledWith('planrun:it');

    live.setPage({ screenshot: async () => JPEG } as never); // no context() → screencast fails silently, falling back to polling
    await vi.advanceTimersByTimeAsync(1); // first tick: heartbeat + screenshot → fanout → publishFrame + appendRecording
    expect(bus.heartbeatSet).toHaveBeenCalledWith('planrun:it');
    expect(bus.publishFrame).toHaveBeenCalledWith('planrun:it', expect.any(Number), JPEG);
    expect(bus.appendRecording).toHaveBeenCalledWith('planrun:it', expect.any(Number), JPEG);
    expect(bus.publishEnd).not.toHaveBeenCalled();

    live.close();
    expect(bus.publishEnd).toHaveBeenCalledWith('planrun:it');
    expect(bus.heartbeatClear).toHaveBeenCalledWith('planrun:it');
    expect(bus.expireRecording).toHaveBeenCalledWith('planrun:it');
  });

  it('emitAction：有观看者 → 本地写 action part 且经 publishAction 过桥；无人观看 → 零成本', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    const page = { screenshot: async () => JPEG, viewportSize: () => ({ width: 1000, height: 500 }) };
    const live = mod.registerLiveView('trace:1');
    live.setPage(page as never);
    // No subscriber yet → lazy box never resolved, nothing published
    let boxCalls = 0;
    await mod.emitAction(page as never, 'click', 'x', () => {
      boxCalls++;
      return Promise.resolve(null);
    });
    expect(boxCalls).toBe(0);
    expect(bus.publishAction).not.toHaveBeenCalled();

    const conn = fakeConn();
    await mod.handleLiveView(conn.req, conn.res, 'trace:1');
    await mod.emitAction(page as never, 'click', '按钮「登录」', () =>
      Promise.resolve({ x: 100, y: 50, width: 200, height: 100 }),
    );
    expect(bus.publishAction).toHaveBeenCalledTimes(1);
    const [key, ts, payload] = bus.publishAction.mock.calls[0]! as [string, number, Buffer];
    expect(key).toBe('trace:1');
    expect(ts).toEqual(expect.any(Number));
    expect(JSON.parse(payload.toString())).toEqual({
      kind: 'click',
      label: '按钮「登录」',
      ts,
      vw: 1000,
      vh: 500,
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
    });
    // Same payload went down the local connection as the JSON part type
    const body = conn.body();
    expect(body.includes(Buffer.from('Content-Type: application/json'))).toBe(true);
    expect(body.includes(payload)).toBe(true);
    live.close();
  });

  it('无 REDIS_URL（redisReady=false）：本地无源 → 同步 404，不触碰桥', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    bus.redisReady.mockReturnValue(false);
    const conn = fakeConn();
    void mod.handleLiveView(conn.req, conn.res, 'nope');
    expect(conn.res.status).toBe(404); // synchronous path (no await inserted)
    expect(bus.remoteSourceAlive).not.toHaveBeenCalled();

    const meta = fakeConn();
    void mod.handleLiveReplayMeta(meta.res as never, 'nope');
    expect(JSON.parse(meta.body().toString())).toEqual({ available: false });

    const rp = fakeConn();
    void mod.handleLiveReplay(rp.req, rp.res, 'nope');
    expect(rp.res.status).toBe(404);
    expect(bus.readRemoteRecording).not.toHaveBeenCalled();
  });

  it('镜像 live：本地无源 + 桥上心跳活着 → subscribeMirror 转发帧/end；断开退订', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    bus.remoteSourceAlive.mockResolvedValue(true);
    const unsubscribe = vi.fn();
    let handlers: {
      onFrame: (ts: number, jpeg: Buffer) => void;
      onEnd: () => void;
      onAction: (ts: number, payload: Buffer) => void;
    } | null = null;
    bus.subscribeMirror.mockImplementation((_key: string, h: typeof handlers) => {
      handlers = h;
      return unsubscribe;
    });
    const conn = fakeConn();
    await mod.handleLiveView(conn.req, conn.res, 'planrun:9');
    expect(conn.res.status).toBe(200);
    expect(conn.res.headers?.['Content-Type']).toBe('multipart/x-mixed-replace; boundary=frame');
    expect(conn.res.headers?.['X-Accel-Buffering']).toBe('no');
    expect(bus.subscribeMirror).toHaveBeenCalledWith('planrun:9', expect.any(Object));

    handlers!.onFrame(1, JPEG);
    expect(conn.hasJpeg()).toBe(true);
    // Action-trace events forwarded verbatim as the JSON part type on the same stream
    handlers!.onAction(2, Buffer.from('{"kind":"click","ts":2}'));
    expect(conn.body().includes(Buffer.from('Content-Type: application/json'))).toBe(true);
    expect(conn.body().includes(Buffer.from('{"kind":"click","ts":2}'))).toBe(true);
    handlers!.onEnd();
    expect(conn.res.writableEnded).toBe(true);
    conn.close();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('镜像观看者回写：连接即 INCR；touch ≥5s 节流；onEnd+close 只 DECR 一次并落断流日志', async () => {
    const { mod, bus, logger } = await freshLiveViewWithBus();
    bus.remoteSourceAlive.mockResolvedValue(true);
    let handlers: { onFrame: (ts: number, jpeg: Buffer) => void; onEnd: () => void } | null = null;
    bus.subscribeMirror.mockImplementation((_key: string, h: typeof handlers) => {
      handlers = h;
      return () => {};
    });
    const conn = fakeConn();
    await mod.handleLiveView(conn.req, conn.res, 'planrun:tw');
    expect(bus.viewersIncr).toHaveBeenCalledWith('planrun:tw');

    handlers!.onFrame(1, JPEG); // first frame touches immediately (lastTouchAt=0 → renewed once right away)
    handlers!.onFrame(2, JPEG); // immediately-following frame → inside the throttle window, no touch
    expect(bus.viewersTouch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    handlers!.onFrame(3, JPEG); // past the window → second touch (long-silent streams don't expire the counter early)
    expect(bus.viewersTouch).toHaveBeenCalledTimes(2);

    handlers!.onEnd(); // source finishes → finish: unsubscribe + DECR + log
    conn.close(); // Node still fires close after a normal end → done guard, must not DECR twice
    expect(bus.viewersDecr).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      { key: 'planrun:tw', path: 'mirror', durationMs: expect.any(Number), bytes: JPEG.length * 3 },
      'live stream ended',
    );
  });

  it('跨副本降档治理：viewersGet→1（本地零订阅）→ 轮询切 500ms 档 + 尝试起 screencast；→0 回落 2000ms', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    let viewers = 1;
    bus.viewersGet.mockImplementation(async () => viewers);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const pollDelays = (): number[] =>
      // The polling tiers only have 500/2000; the screenshot soft-timeout's 2500ms timer is excluded
      setTimeoutSpy.mock.calls.map((c) => c[1] as number).filter((d) => d === 500 || d === 2000);
    const screenshot = vi.fn(async () => JPEG);
    const newCDPSession = vi.fn(async () => { throw new Error('no cdp'); });
    const live = mod.registerLiveView('it-cross');
    live.setPage({ screenshot, context: () => ({ newCDPSession }) } as never);
    await vi.advanceTimersByTimeAsync(4000); // first tick (old 2000ms tier) + several beats: remoteViewers has refreshed to 1
    expect(pollDelays()).toContain(500); // someone on the bridge is watching → viewer tier
    expect(newCDPSession).toHaveBeenCalled(); // → screencast attempted (fake fails silently, falls back to polling)

    viewers = 0;
    await vi.advanceTimersByTimeAsync(2500); // wait for remoteViewers to refresh to 0 and the tier switch to complete
    setTimeoutSpy.mockClear();
    await vi.advanceTimersByTimeAsync(4000);
    expect(pollDelays()).not.toContain(500); // after zeroing out, falls back to the no-viewer tier
    expect(pollDelays()).toContain(2000);
  });

  it('本地无源 + 桥上心跳已死（remoteSourceAlive=false）→ 404', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    bus.remoteSourceAlive.mockResolvedValue(false);
    const conn = fakeConn();
    await mod.handleLiveView(conn.req, conn.res, 'planrun:9');
    expect(conn.res.status).toBe(404);
    expect(bus.subscribeMirror).not.toHaveBeenCalled();
  });

  it('镜像回放 meta：本地无录制 → remoteRecordingInfo 汇总出 available JSON', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    bus.remoteRecordingInfo.mockResolvedValue({ frames: 2, firstTs: 1000, lastTs: 3000, ttlMs: 5000 });
    const conn = fakeConn();
    await mod.handleLiveReplayMeta(conn.res as never, 'k');
    expect(conn.res.status).toBe(200);
    const body = JSON.parse(conn.body().toString()) as Record<string, unknown>;
    expect(body).toEqual({ available: true, frames: 2, durationMs: 2000, expiresAt: expect.any(Number) });
  });

  it('镜像回放：本地无录制 → readRemoteRecording 取帧按本地同款节奏播出、末帧 end', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    bus.readRemoteRecording.mockResolvedValue([
      { ts: 0, data: JPEG },
      { ts: 2000, data: JPEG2 },
    ]);
    const conn = fakeConn();
    await mod.handleLiveReplay(conn.req, conn.res, 'k');
    expect(conn.res.status).toBe(200);
    expect(conn.res.headers?.['Content-Type']).toBe('multipart/x-mixed-replace; boundary=frame');
    expect(countBytes(conn.body(), FRAME_HEADER)).toBe(1); // first frame out immediately
    expect(conn.hasJpeg()).toBe(true);
    await vi.advanceTimersByTimeAsync(2600); // frame gap 2000 → next frame + end
    const body = conn.body();
    expect(countBytes(body, FRAME_HEADER)).toBe(2);
    expect(body.includes(JPEG2)).toBe(true);
    expect(conn.res.writableEnded).toBe(true);
  });

  it('本地有录制时优先本地：不触碰 readRemoteRecording', async () => {
    const { mod, bus } = await freshLiveViewWithBus();
    const live = mod.registerLiveView('local-rec');
    live.setPage({ screenshot: async () => JPEG } as never);
    await vi.advanceTimersByTimeAsync(1); // first frame recorded
    live.close();
    const rp = fakeConn();
    await mod.handleLiveReplay(rp.req, rp.res, 'local-rec');
    expect(rp.res.status).toBe(200);
    expect(bus.readRemoteRecording).not.toHaveBeenCalled();
  });
});
