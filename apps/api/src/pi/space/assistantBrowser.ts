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
import { pickWindow } from '../../execute/desktopEngine.js';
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
  if (!startUrl) throw new Error('环境缺少 baseUrl/loginUrl，无法实测：请先在环境管理里为当前版本配置 WEB端');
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

/**
 * Attach the thread's live-testing channel to the environment's desktop object (Electron app via
 * its relay.mjs CDP endpoint). Replaces any existing web channel — one deps object + one live
 * view per thread, so every other tool keeps working unchanged on the desktop window.
 *
 * Failure semantics: after the mode-replace point (old browser disconnected, old pool retired,
 * new envCtx installed) any failure tears the WHOLE channel down and resets the shared deps —
 * tools hold deps by reference, so a stale non-null deps.page would make the next
 * ensureAssistantBrowser skip re-bootstrap (zombie channel serving a dead page).
 *
 * Single-threaded per channel: relies on the same sequential-execution model as ensureAssistantBrowser
 * (executionMode:'sequential' + the thread-run lock) — concurrent attaches on one thread are out of contract.
 */
export async function attachDesktopChannel(
  ctx: SpaceToolsContext,
  deps: ToolDeps,
  label?: string,
): Promise<string> {
  let ch = channels.get(ctx.threadId);
  if (!ch) {
    ch = { deps, envCtx: null, browser: null, live: null, trail: [], idleTimer: null, emit: ctx.emit };
  }
  const envCtx = await resolveEnv({ versionId: ctx.versionId }, { expectedProjectId: ctx.projectId });
  let replaced = false;
  try {
    const entry = envCtx.resolveDesktopEntry(label ?? null);
    if (!entry) {
      throw new Error(
        label
          ? `环境没有可用的桌面端对象「${label}」：先在 项目→环境 里添加桌面端对象（host/port/token），或改用环境里已配置的对象名`
          : '环境没有可用的桌面端对象：先在 项目→环境 里添加桌面端对象（host/port/token），或在对话里指明对象名',
      );
    }
    if (!entry.enabled) throw new Error(`桌面端对象 ${entry.label} 已停用：在环境管理里启用后再试`);
    if (!entry.token) throw new Error(`桌面端对象 ${entry.label} 缺少令牌：在环境管理里补齐 token`);
    // Mode replace: disconnect the existing web browser (close() on a connectOverCDP browser is
    // disconnect-only — the desktop app is NOT touched) and retire the old web connection pool.
    if (ch.browser) {
      await ch.browser.close().catch(() => {});
      ch.browser = null;
    }
    const oldEnv = ch.envCtx;
    ch.envCtx = envCtx;
    replaced = true;
    if (oldEnv) await oldEnv.close().catch(() => {});
    let browser: Browser;
    try {
      // Verbatim DesktopEngine connection contract (noDefaults: Electron CDP lacks browser-context management).
      browser = await chromium.connectOverCDP(`http://${entry.host}:${entry.port}`, {
        headers: { Authorization: `Bearer ${entry.token}` },
        noDefaults: true,
        timeout: 15_000,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`无法连接桌面机 ${entry.host}:${entry.port}（15s 超时）：确认该机 relay.mjs 在跑、端口/令牌与环境配置一致（${msg.slice(0, 120)}）`);
    }
    ch.browser = browser;
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error('已连上中继但应用没有浏览器上下文：确认被测应用已在桌面机上启动且带 --remote-debugging-port');
    }
    const page = pickWindow(context);
    if (!page) throw new Error('应用没有可操作的窗口：确认主窗口已打开');
    // Minimized windows stop compositing (visibilityState=hidden) and page.screenshot hangs — decide
    // vision with a short screenshot probe instead of the 30s visionProbeFailure. The a11y semantic
    // tree (observe) is unaffected either way.
    const shotsOk = await page.screenshot({ timeout: 5_000 }).then(() => true).catch(() => false);
    deps.page = page;
    deps.desktop = true;
    deps.scopeOrigins = [];
    deps.valueSub = undefined;
    deps.vision = shotsOk;
    // Web + desktop actions must never mix into one collect_case_steps compile.
    ch.trail.length = 0;
    ch.live?.close();
    ch.live = registerLiveView(`assistant:${ctx.threadId}`);
    ch.live.setPage(page);
    ctx.emit({ type: 'browser_live', phase: 'start', liveUrl: liveUrlOf(ctx.threadId, ch.live.key) });
    ch.emit = ctx.emit;
    channels.set(ctx.threadId, ch);
    bumpIdle(ctx.threadId);
    const title = await page.title().catch(() => '');
    return [
      `已附着桌面端「${entry.label}」窗口「${title}」（${page.url()}）。`,
      shotsOk
        ? '截图与 live view 可用。'
        : '窗口最小化中：截图/live view 暂不可用，语义树（observe）仍可用——需要截图取证时请用户把窗口恢复显示。',
      'navigate 不可用：应用当前状态即起点。下一步用 observe 看语义树再 click/fill；桌面用例 stage_case 必须带 platform:"desktop"。',
    ].join('');
  } catch (e) {
    await envCtx.close().catch(() => {});
    if (replaced) {
      if (ch.browser) {
        await ch.browser.close().catch(() => {});
        ch.browser = null;
      }
      await dropChannel(ctx.threadId);
      deps.page = null as unknown as Page;
      deps.desktop = false;
    }
    throw e;
  }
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
  // Tools hold deps by reference (the native toolset passes the same object to every ensure), so the
  // dropped channel's page must be reset to null or the next ensure skips re-bootstrap and every
  // browser op fails with "Target page, context or browser has been closed" until the process
  // restarts — prod228 2026-11-18: the 10-min idle TTL dropped the browser, the user came back
  // 47 min later and hit 15 consecutive failures; perform_login (fresh launch) kept working, which
  // masked the dead-channel cause. Same reset attachDesktopChannel's failure path already does.
  ch.deps.page = null as unknown as Page;
  ch.deps.desktop = false;
}
