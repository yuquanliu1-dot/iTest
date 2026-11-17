import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { EngineUnavailable, type Engine, type EngineInput } from './engine.js';
import { executeCaseInBrowser, type ExecContext, type ExecStepResult } from './cdp.js';
import type { PreflightReport } from '@itest/shared';
import { logger } from '../logger.js';
import type { DesktopEntry } from './envContext.js';

/** CDP connect budget through the relay: a LAN host answers in ms; 15s absorbs one cold app/relay. */
const CONNECT_TIMEOUT_MS = 15_000;

/** Desktop (Electron) engine: attaches to a remote execution node over CDP and replays the case
 *  inside the app's already-open BrowserWindow.
 *
 *  Topology: api (playwright-core) → node relay (Bearer token, TCP) → loopback CDP of the app.
 *  Chromium hard-binds the DevTools server to 127.0.0.1 (--remote-debugging-address is ignored),
 *  so the relay is the only cross-host transport; the Bearer header rides on the /json/version
 *  fetch and the WS upgrade alike (each relay connection authenticates independently).
 *
 *  Electron's CDP rejects Target.createTarget ("Not supported"), so context.newPage() is not an
 *  option: executeCaseInBrowser adopts the existing window via the existingPage seam — the only
 *  desktop-specific deviation from the web step machinery. All desktop cases' app instances keep
 *  running between runs (attach semantics); browser.close() on a connectOverCDP browser only
 *  disconnects this client. */
export class DesktopEngine implements Engine {
  readonly platform = 'desktop' as const;

  /** The resolved desktop device object (resolved by the caller and handed in). */
  private desktop: DesktopEntry | null = null;

  /** Validates the bound device (enabled / token set) at prepare time so a misconfiguration
   *  surfaces as EngineUnavailable before the report's step phase, same gate placement as MobileEngine.
   *  The CDP connection itself opens per execute and is never held between runs. */
  async prepare(input: EngineInput): Promise<void> {
    const desktop = input.desktop;
    if (!desktop) {
      throw new EngineUnavailable('desktop case missing desktop device configuration');
    }
    if (!desktop.enabled) throw new EngineUnavailable(`desktop device ${desktop.label} is disabled`);
    if (!desktop.token) throw new EngineUnavailable(`desktop device ${desktop.label} has no auth token`);
    this.desktop = desktop;
  }

  async release(_input: EngineInput): Promise<void> {
    // no-op: the relay connection opens/closes inside execute; the remote app is never killed from here.
  }

  async execute(
    input: EngineInput,
    _targetUrl?: string,
    preflightSink?: (r: PreflightReport) => void,
    onStep?: (r: ExecStepResult) => void,
  ): Promise<ExecStepResult[]> {
    const node = this.desktop;
    if (!node) throw new EngineUnavailable('desktop device not prepared');

    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(`http://${node.host}:${node.port}`, {
        ...(node.token ? { headers: { Authorization: `Bearer ${node.token}` } } : {}),
        // Same reason as the probe: Electron's CDP lacks browser-context management, so playwright's
        // default-context init (`Browser.setDownloadBehavior` + browserContextId) fails the whole
        // connect with "Browser context management is not supported". Steps only touch the existing
        // window, so the default overrides are never needed.
        noDefaults: true,
        timeout: CONNECT_TIMEOUT_MS,
      });
    } catch (e) {
      throw new EngineUnavailable(
        `cannot connect to desktop device ${node.label} (${node.host}:${node.port}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      const context = browser.contexts()[0];
      if (!context) {
        throw new EngineUnavailable(`desktop device ${node.label}: app has no browser context (is the SUT running?)`);
      }
      const page = pickWindow(context);
      if (!page) {
        throw new EngineUnavailable(`desktop device ${node.label}: no open window to drive`);
      }
      const ctx: ExecContext = {
        reportId: input.reportId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.envCtx ? { envCtx: input.envCtx } : {}),
        ...(input.expectedOutcome ? { expectedOutcome: input.expectedOutcome } : {}),
        caseTitle: input.caseTitle,
        caseUrl: input.caseUrl,
        ...(input.caseWebOrigin ? { caseWebOrigin: input.caseWebOrigin } : {}),
        ...(input.caseWebServiceRef ? { caseWebServiceRef: input.caseWebServiceRef } : {}),
        ...(input.initialVars ? { initialVars: input.initialVars } : {}),
        ...(input.sensitiveVarKeys ? { sensitiveVarKeys: input.sensitiveVarKeys } : {}),
        ...(input.liveView ? { liveView: input.liveView } : {}),
        ...(input.aiFallback ? { aiFallback: input.aiFallback } : {}),
        ...(input.shouldAbort ? { shouldAbort: input.shouldAbort } : {}),
      };
      return await executeCaseInBrowser(
        input.caseId,
        input.steps,
        ctx,
        browser,
        context,
        // No init navigation on desktop: the app's current state is the starting point (a case-level
        // url is meaningless against an Electron window and stays null by convention).
        undefined,
        preflightSink,
        // Window strategy is web semantics; the SUT's own window geometry is respected as-is.
        undefined,
        onStep,
        undefined,
        page,
      );
    } finally {
      // Disconnect-only: tears down this client's transport; the remote Electron app keeps running.
      await browser.close().catch((e) => logger.warn({ err: e }, 'desktop engine disconnect failed'));
    }
  }
}

/** Window pick: Electron apps sometimes hold a hidden about:blank helper window ahead of the real
 *  BrowserWindow; prefer a concrete-URL page, falling back to the first page (probe-validated shape:
 *  single-window apps expose exactly one page here). */
/** First page whose URL is not about:blank (fallback: the first page). Shared with the assistant desktop attach channel. */
export function pickWindow(context: BrowserContext): Page | null {
  const pages = context.pages();
  if (pages.length === 0) return null;
  return pages.find((p) => p.url() && p.url() !== 'about:blank') ?? pages[0]!;
}
