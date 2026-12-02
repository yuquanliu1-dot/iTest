/**
 * In-memory stand-in for the ioredis client the cache module talks to.
 * TTL is honoured (an expired entry reads as a miss), so cache-expiry behaviour can be exercised without a real redis.
 */
export interface FakeRedis {
  store: Map<string, { value: string; expiresAt: number }>;
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, mode: 'PX', ttl: number) => Promise<'OK'>;
  scan: (cursor: string, ...args: unknown[]) => Promise<[string, string[]]>;
  del: (...keys: string[]) => Promise<number>;
  disconnect: () => void;
  on: (event: string, listener: (...a: unknown[]) => void) => void;
  connect: () => Promise<void>;
  ping: () => Promise<string>;
}

export function makeFakeRedis(): FakeRedis {
  const store = new Map<string, { value: string; expiresAt: number }>();
  return {
    store,
    get: async (key) => {
      const e = store.get(key);
      if (!e) return null;
      if (e.expiresAt && e.expiresAt < Date.now()) {
        store.delete(key);
        return null;
      }
      return e.value;
    },
    set: async (key, v, _mode, ttl) => {
      store.set(key, { value: v, expiresAt: Date.now() + ttl });
      return 'OK' as const;
    },
    scan: async (cursor, ...args) => {
      // Command signature [cursor, 'MATCH', pattern, 'COUNT', n] or a [cursor, ...] placeholder
      const matchIdx = args.indexOf('MATCH');
      const pattern = matchIdx >= 0 ? String(args[matchIdx + 1] ?? '') : '';
      const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
      const keys = [...store.keys()].filter((k) => regex.test(k));
      return [cursor === '0' ? '0' : '0', keys] as [string, string[]];
    },
    del: async (...keys) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    disconnect: () => {},
    on: () => {},
    connect: async () => {},
    ping: async () => 'PONG',
  };
}
