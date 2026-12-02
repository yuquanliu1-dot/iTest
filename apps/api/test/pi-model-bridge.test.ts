import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedLlmChannel } from './helpers/db.js';

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
});

afterAll(async () => {
  // This file indirectly holds db/client.js's singleton pool via modelBridge.js — close it before stopping the container,
  // otherwise stopping the container breaks leftover connections with 57P01 (same handling as pi-tools.test.ts / pi-workspace.test.ts).
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE settings`);
});

describe('readLlmConfig', () => {
  it('returns null when no channel configured', async () => {
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toBeNull();
  });

  it('returns parsed config when fully configured', async () => {
    await seedLlmChannel(pool, {
      provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1',
    });
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toEqual({
      provider: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  it('treats invalid provider as unconfigured', async () => {
    await pool.query(`INSERT INTO settings(key, value) VALUES ('llm_channels', $1)`, [
      JSON.stringify([{ id: 'a', name: 'A', provider: 'bogus', apiKey: 'sk-test', model: 'm' }]),
    ]);
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toBeNull();
  });

  it('treats empty apiKey as unconfigured', async () => {
    await seedLlmChannel(pool, { provider: 'openai', apiKey: '', model: 'gpt-4o-mini' });
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toBeNull();
  });

  it('parses channel maxTokens into maxTokens', async () => {
    await seedLlmChannel(pool, { provider: 'anthropic', apiKey: 'sk-test', model: 'Auto', maxTokens: 16384 });
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toEqual({
      provider: 'anthropic',
      apiKey: 'sk-test',
      model: 'Auto',
      baseUrl: null,
      maxTokens: 16384,
    });
  });

  it('ignores invalid channel maxTokens（乱码/非正数）→ 无 maxTokens 字段', async () => {
    await pool.query(`INSERT INTO settings(key, value) VALUES ('llm_channels', $1)`, [
      JSON.stringify([{ id: 'a', name: 'A', provider: 'anthropic', apiKey: 'sk-test', model: 'Auto', maxTokens: 'abc' }]),
    ]);
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    const cfg = await readLlmConfig();
    expect(cfg).not.toBeNull();
    expect(cfg!.maxTokens).toBeUndefined();
  });
});

describe('readLlmConfig 多渠道结构', () => {
  async function insertChannels(channels: unknown[], defaultId: string) {
    await pool.query(`INSERT INTO settings(key, value) VALUES ($1, $2), ($3, $4)`, [
      'llm_channels', JSON.stringify(channels), 'llm_default_channel', JSON.stringify(defaultId),
    ]);
  }

  it('新结构生效：返回默认渠道 config（baseUrl null/maxTokens 透传）', async () => {
    await insertChannels(
      [
        { id: 'a', name: 'A', provider: 'anthropic', apiKey: 'sk-a', model: 'Auto', maxTokens: 4096 },
        { id: 'b', name: 'B', provider: 'openai', apiKey: 'sk-b', model: 'm', baseUrl: 'https://gw.example.com' },
      ],
      'b',
    );
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toEqual({
      provider: 'openai',
      apiKey: 'sk-b',
      model: 'm',
      baseUrl: 'https://gw.example.com',
    });
  });

  it('默认渠道缺 apiKey/model → null', async () => {
    await insertChannels([{ id: 'a', name: 'A', provider: 'anthropic', apiKey: '', model: 'Auto' }], 'a');
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toBeNull();
  });

  it('旧版 5 个单键不再被读取 → null（已由启动迁移折成渠道）', async () => {
    await pool.query(`INSERT INTO settings(key, value) VALUES
      ('llm_provider','"anthropic"'),
      ('llm_api_key','"sk-legacy"'),
      ('llm_model','"old"')`);
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toBeNull();
  });
});

/** The default channel id points at nothing (channel deleted by hand, malformed entry dropped by parseChannels).
 *  Substituting another channel would silently run the AI on a model the user never picked → the resolvers must fail loudly. */
describe('默认渠道 id 失效（stale default id）', () => {
  async function insertChannels(channels: unknown[], defaultId: string) {
    await pool.query(`INSERT INTO settings(key, value) VALUES ($1, $2), ($3, $4)`, [
      'llm_channels', JSON.stringify(channels), 'llm_default_channel', JSON.stringify(defaultId),
    ]);
  }

  const oneChannel = [{ id: 'a', name: 'A', provider: 'anthropic', apiKey: 'sk-a', model: 'Auto' }];

  it('readLlmConfig → 报错（HttpError 502 llm_default_channel_invalid），不静默改用第一个渠道', async () => {
    await insertChannels(oneChannel, 'gone');
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    await expect(readLlmConfig()).rejects.toThrow(/默认渠道 id/);
    const { HttpError } = await import('../src/middleware/errorHandler.js');
    await expect(readLlmConfig()).rejects.toBeInstanceOf(HttpError);
    await expect(readLlmConfig()).rejects.toMatchObject({ status: 502, code: 'llm_default_channel_invalid' });
  });

  it('resolveLlmClient → 报错，不静默改用第一个渠道', async () => {
    await insertChannels(oneChannel, 'gone');
    const { resolveLlmClient } = await import('../src/agent/llmSettings.js');
    await expect(resolveLlmClient()).rejects.toThrow(/默认渠道 id/);
  });

  it('resolveExplorationModel → 报错（无视觉渠道时默认渠道必须可解析）', async () => {
    await insertChannels(oneChannel, 'gone');
    const { resolveExplorationModel } = await import('../src/pi/exploration/model.js');
    await expect(resolveExplorationModel()).rejects.toThrow(/默认渠道 id/);
  });

  it('默认渠道 id 为空（从未选过默认）→ 回落第一个渠道（无既定选择可背叛）', async () => {
    await insertChannels(oneChannel, '');
    const { readLlmConfig } = await import('../src/pi/modelBridge.js');
    expect(await readLlmConfig()).toMatchObject({ provider: 'anthropic', model: 'Auto' });
    const { resolveLlmClient } = await import('../src/agent/llmSettings.js');
    expect((await resolveLlmClient()).config.model).toBe('Auto');
  });
});

describe('resolveLlmClient', () => {
  it('reads channel maxTokens into config.maxTokens', async () => {
    await seedLlmChannel(pool, { provider: 'anthropic', apiKey: 'sk-test', model: 'Auto', maxTokens: 16384 });
    const { resolveLlmClient } = await import('../src/agent/llmSettings.js');
    const { config } = await resolveLlmClient();
    expect(config.maxTokens).toBe(16384);
  });

  it('invalid channel maxTokens → config.maxTokens undefined（回退 client 默认）', async () => {
    await pool.query(`INSERT INTO settings(key, value) VALUES ('llm_channels', $1)`, [
      JSON.stringify([{ id: 'a', name: 'A', provider: 'anthropic', apiKey: 'sk-test', model: 'Auto', maxTokens: 0 }]),
    ]);
    const { resolveLlmClient } = await import('../src/agent/llmSettings.js');
    const { config } = await resolveLlmClient();
    expect(config.maxTokens).toBeUndefined();
  });
});

describe('synthesizeModel', () => {
  /** Minimal Anthropic-shaped SSE stub that captures the request body posted to /v1/messages. */
  async function startCaptureStub() {
    let captured: { messages: Array<{ role: string; content: unknown[] }> } | null = null;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
          { type: 'message_stop' },
        ];
        for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return { server, baseUrl: `http://127.0.0.1:${port}`, body: () => captured };
  }

  /** Context whose middle turn carries an UNSIGNED thinking block — the shape the gateway alias emits.
   *  Provenance must match what the synthesized model itself records (provider 'anthropic', its own id):
   *  pi's transformMessages unconditionally downgrades unsigned thinking for cross-model history, and the
   *  allowEmptySignature branch in convertMessages only governs same-model replay — the prod228 400 path. */
  function replayContext(): unknown {
    return {
      messages: [
        { role: 'user', content: 'hi', timestamp: Date.now() },
        {
          role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model: 'deepseek-v4.1-flash',
          content: [{ type: 'thinking', thinking: 'internal note', thinkingSignature: '' }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
          stopReason: 'stop', timestamp: Date.now(),
        },
        { role: 'user', content: 'continue', timestamp: Date.now() },
      ],
    };
  }

  async function streamOnce(model: unknown, context: unknown): Promise<string> {
    const { getApiProvider } = await import('@earendil-works/pi-ai/compat');
    const provider = getApiProvider('anthropic-messages')!;
    let reason = 'none';
    for await (const ev of provider.streamSimple(model as never, context as never, { apiKey: 'sk-test' })) {
      if (ev.type === 'done') reason = ev.reason;
      else if (ev.type === 'error') throw new Error(`stream errored: ${ev.error.errorMessage ?? 'unknown'}`);
    }
    return reason;
  }

  function assistantBlocks(body: { messages: Array<{ role: string; content: unknown[] }> } | null): unknown[] {
    const turns = body!.messages.filter((m) => m.role === 'assistant');
    expect(turns).toHaveLength(1);
    return turns[0]!.content;
  }

  it('carries compat.allowEmptySignature for gateway aliases', async () => {
    const { synthesizeModel } = await import('../src/pi/modelBridge.js');
    const m = synthesizeModel('anthropic', 'deepseek-v4.1-flash', 'http://192.168.2.197:3000');
    expect(m.compat).toEqual({ allowEmptySignature: true });
  });

  it('unsigned thinking is kept as a thinking block on the wire (allowEmptySignature)', async () => {
    const { synthesizeModel } = await import('../src/pi/modelBridge.js');
    const stub = await startCaptureStub();
    try {
      const model = synthesizeModel('anthropic', 'deepseek-v4.1-flash', stub.baseUrl);
      expect(await streamOnce(model, replayContext())).toBe('stop');
      // The block must be passed back intact — this is what satisfies the thinking-mode
      // upstream's "content[].thinking must be passed back" invariant (prod228 400s).
      expect(assistantBlocks(stub.body())).toEqual([
        { type: 'thinking', thinking: 'internal note', signature: '' },
      ]);
    } finally {
      await new Promise<void>((r) => stub.server.close(() => r()));
    }
  });

  it('without the compat flag the same block degrades to plain text (the 400 trigger)', async () => {
    const { synthesizeModel } = await import('../src/pi/modelBridge.js');
    const stub = await startCaptureStub();
    try {
      const model = { ...synthesizeModel('anthropic', 'deepseek-v4.1-flash', stub.baseUrl), compat: undefined };
      expect(await streamOnce(model, replayContext())).toBe('stop');
      expect(assistantBlocks(stub.body())).toEqual([
        { type: 'text', text: 'internal note' },
      ]);
    } finally {
      await new Promise<void>((r) => stub.server.close(() => r()));
    }
  });
});
