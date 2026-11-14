/**
 * Per-thread assistant browser channel for in-chat case authoring.
 * Bootstrap mirrors the exploration runner (env resolve → login cache → context storageState →
 * vision probe → live view) but the browser lives across turns with a 10-min idle TTL instead
 * of a single-run finally close.
 *
 * Deps contract: tool factories capture `deps` by reference and bootstrap mutates the same
 * object in place. Callers that hold a deps object (the native toolset) MUST pass that same
 * object on every ensureAssistantBrowser call — after an idle-TTL drop the next ensure
 * re-bootstraps into that same captured object. The shell ensure builds itself (no deps arg)
 * is for direct/test use.
 */
import type { Browser, Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { resolveEnv, type EnvCtx } from '../../execute/envContext.js';
import { buildCredentialSource, defaultWebRef } from '../../execute/credentialSource.js';
import { makeCredentialValueSub } from '../../execute/aiTask.js';
import { originOf } from '../../execute/gates.js';
import { registerLiveView, type LiveViewHandle } from '../../execute/liveView.js';
import { loginStateKey, getLoginState } from './tools/loginStateCache.js';
import { runLoginPrepareInternal } from './tools/login.js';
import { visionProbeFailure } from '../exploration/model.js';
import type { ToolDeps } from '../browser-tools/observe.js';
import type { SpaceToolsContext } from './tools/context.js';
import { logger } from '../../logger.js';

/** Idle TTL: the channel's browser closes after 10 minutes without any ensure/trail activity. */
const IDLE_TTL_MS = 10 * 60_000;

/** Trail entry: the platform action trail consumed by collect_case_steps (trailToCaseSteps input shape). */
export type AssistantTrailEntry = {
  type?: string; target?: string; ok?: boolean; detail?: string; label?: string;
  validatedRoleLocator?: string; value?: string; ms?: number; key?: string;
};

interface AssistantChannel {
  deps: ToolDeps;
  envCtx: EnvCtx | null;
  browser: Browser | null;
  live: LiveViewHandle | null;
  trail: AssistantTrailEntry[];
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Latest ctx.emit captured at ensure time: dropChannel has no ctx of its own and uses this to announce
   *  the channel's end (freezes the last frame on the web live view). Refreshed on every ensure. */
  emit: ((e: Record<string, unknown>) => void) | null;
}

const channels = new Map<string, AssistantChannel>();

export function channelCount(): number { return channels.size; }

/** The thread's resolved environment (null until a successful browser bootstrap); sql_probe's lazy env resolver reads this. */
export function envOf(threadId: string): EnvCtx | null {
  return channels.get(threadId)?.envCtx ?? null;
}

export function noteTrail(threadId: string, entry: AssistantTrailEntry): void {
  const ch = channels.get(threadId);
  if (!ch) return;
  ch.trail.push(entry);
  bumpIdle(threadId);
}
export function trailSnapshot(threadId: string): AssistantTrailEntry[] {
  return channels.get(threadId)?.trail.slice() ?? [];
}
export function setDestructiveAllowed(threadId: string, v: boolean): void {
  const ch = channels.get(threadId);
  if (ch) ch.deps.allowDestructive = v;
}

/** Frontend-playable MJPEG URL for a thread's live view (same construction as perform_login's live view). */
function liveUrlOf(threadId: string, key: string): string {
  return `/api/assistant/threads/${threadId}/live/${key}`;
}

/** Initial deps shape before bootstrap fills it in place: null page marks "needs bootstrap"; onFatal drops the channel. */
function createShellDeps(threadId: string): ToolDeps {
  return {
    page: null as unknown as Page,
    vision: true,
    scopeOrigins: [],
    allowDestructive: false,
    onFatal: (_err: Error) => { void dropChannel(threadId); },
  };
}

/**
 * Ensure the thread's browser deps are ready; a failed bootstrap cleans up the half-open
 * channel (no null-page zombies). Pass the deps object your tools captured to have bootstrap
 * fill that same object in place (see the file-header deps contract).
 *
 * No in-flight bootstrap guard, by design: one pi agent loop runs per thread and its tools
 * execute under executionMode 'sequential', so concurrent ensures on one thread cannot
 * happen; cross-replica concurrency is gated by the Redis thread-run lock. A future consumer
 * running tools non-sequentially must add its own guard — do not silently assume this is safe.
 */
export async function ensureAssistantBrowser(ctx: SpaceToolsContext, deps?: ToolDeps): Promise<ToolDeps> {
  let ch = channels.get(ctx.threadId);
  if (!ch) {
    ch = {
      deps: deps ?? createShellDeps(ctx.threadId),
      envCtx: null, browser: null, live: null, trail: [], idleTimer: null,
      emit: ctx.emit,
    };
    channels.set(ctx.threadId, ch);
  }
  try {
    if (!ch.deps.page) await bootstrapInto(ch, ctx);
  } catch (e) {
    await dropChannel(ctx.threadId);
    throw e;
  }
  // Keep the emit closure current: a channel surviving its 10-min idle TTL across turns may meet a rebuilt ctx.
  ch.emit = ctx.emit;
  bumpIdle(ctx.threadId);
  return ch.deps;
}

async function bootstrapInto(ch: AssistantChannel, ctx: SpaceToolsContext): Promise<void> {
  const envCtx = await resolveEnv({ versionId: ctx.versionId }, { expectedProjectId: ctx.projectId });
  ch.envCtx = envCtx;
  const webRef = defaultWebRef({ envCtx });
  const cred = webRef ? envCtx.resolveLogin(webRef) : null;
  const startUrl = envCtx.baseUrl || cred?.loginUrl || '';
  if (!startUrl) throw new Error('环境缺少 baseUrl/loginUrl，无法实测：请先在环境管理里为当前版本配置 Web 服务');
  const startOrigin = originOf(startUrl);
  // Login cache read; cold cache → run the shared login routine once (perform_login's core; it saves the cache itself).
  if (cred && !getLoginState(loginStateKey(envCtx.envId, cred.user))) {
    await runLoginPrepareInternal(ctx, { webRef });
  }
  const cachedState = cred ? getLoginState(loginStateKey(envCtx.envId, cred.user)) : null;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  ch.browser = browser;
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    ...(cachedState ? { storageState: cachedState } : {}),
  });
  const page = await context.newPage();
  // Vision probe BEFORE registerLiveView: the CDP screencast mirror breaks the probe screenshot (prod228-proven).
  const visionProbe = ctx.llmModel ? await visionProbeFailure(page, ctx.llmModel) : 'no model for probe';
  ch.deps.page = page;
  ch.deps.vision = visionProbe === null;
  ch.deps.scopeOrigins = startOrigin ? [startOrigin] : [];
  ch.deps.valueSub = cred ? makeCredentialValueSub(buildCredentialSource({ envCtx })) : undefined;
  if (visionProbe) logger.warn({ threadId: ctx.threadId, reason: visionProbe }, 'assistant browser vision probe failed; text-only mode');
  ch.live = registerLiveView(`assistant:${ctx.threadId}`);
  ch.live.setPage(page);
  ctx.emit({ type: 'browser_live', phase: 'start', liveUrl: liveUrlOf(ctx.threadId, ch.live.key) });
}

function bumpIdle(threadId: string): void {
  const ch = channels.get(threadId);
  if (!ch) return;
  if (ch.idleTimer) clearTimeout(ch.idleTimer);
  ch.idleTimer = setTimeout(() => { void dropChannel(threadId); }, IDLE_TTL_MS);
  ch.idleTimer.unref?.();
}

export async function dropChannel(threadId: string): Promise<void> {
  const ch = channels.get(threadId);
  if (!ch) return;
  channels.delete(threadId);
  if (ch.idleTimer) clearTimeout(ch.idleTimer);
  // Announce the end BEFORE closing the live handle so the web side freezes the last frame while the source key is
  // still meaningful. Fire-and-forget: emitThreadEvent silently no-ops without a session record; a throwing emit
  // must never block teardown. Gated on ch.live so a half-bootstrapped channel (start never sent) stays silent.
  if (ch.live) {
    try { ch.emit?.({ type: 'browser_live', phase: 'end' }); } catch { /* SSE subscribers gone */ }
  }
  try { ch.live?.close(); } catch { /* already dead */ }
  try { await ch.browser?.close(); } catch { /* already dead */ }
  try { await ch.envCtx?.close(); } catch { /* pool already closed */ }
}
