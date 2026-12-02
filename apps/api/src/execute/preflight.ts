import type { Page } from 'playwright-core';
import type { PreflightReport } from '@itest/shared';
import { detectLoginState, type LoginDetectionConfig } from './loginDetection.js';

interface CaseRowLite { url?: string | null; title: string }

export interface PreflightOptions {
  /** True when the caller (init-goto) has already navigated to the target page: skip this function's second goto. A same-URL page.goto
   *  equals a full page reload — it knocks a slow SPA back to its startup phase, and here we only wait for domcontentloaded — the prod228
   *  report 02c812ea's step 1 rushing into a blank page (LocatorAllFailed count=0) was exactly this. When skipped, urlReachable is
   *  directly true: if init-goto's goto throws, it propagates at the call site and never reaches here. */
  skipNavigate?: boolean;
  /** Login-detection configuration (a plan group with login preparation). Its presence means the execution's login
   *  state actually matters — only then does an 'unknown' outcome surface in the report summary. */
  loginDetection?: LoginDetectionConfig;
}

export async function preflight(page: Page, caseRow: CaseRowLite, opts: PreflightOptions = {}): Promise<PreflightReport> {
  const started = Date.now();
  let urlReachable = true;
  let urlNote: string | undefined;
  let httpStatus: number | null = null;
  if (caseRow.url && caseRow.url.trim() && !opts.skipNavigate) {
    try {
      const resp = await page.goto(caseRow.url, { waitUntil: 'domcontentloaded', timeout: 8000 });
      httpStatus = resp?.status() ?? null;
    } catch (e) {
      urlReachable = false;
      urlNote = e instanceof Error ? e.message : String(e);
    }
  }
  // One detector for skip-vs-run-login and for the report: 'no login signals' is 'unknown', never 'logged in'. The
  // compat `loggedIn` boolean keeps its old meaning for the summary path (only an explicit logged-out verdict flips it).
  const detection = await detectLoginState(page, opts.loginDetection ?? {}, { httpStatus });
  let tabsObserved: number[] | undefined;
  try {
    const ctx = page.context();
    const pages = ctx.pages();
    tabsObserved = pages.map((_, i) => i);
  } catch {
    tabsObserved = undefined;
  }
  let sourceOrigin: string | undefined;
  let currentOrigin: string | undefined;
  let originMismatch: boolean | undefined;
  try {
    if (caseRow.url) sourceOrigin = new URL(caseRow.url).origin;
    const u = page.url();
    currentOrigin = new URL(u).origin;
    originMismatch = sourceOrigin && currentOrigin ? sourceOrigin !== currentOrigin : undefined;
  } catch {
    /* noop */
  }
  return {
    urlReachable,
    urlNote,
    loggedIn: detection.state !== 'notLoggedIn',
    loginState: detection.state,
    loginNote: detection.reason,
    loginConfigured: !!opts.loginDetection,
    sourceOrigin,
    currentOrigin,
    originMismatch,
    tabsObserved,
    durationMs: Date.now() - started,
  };
}
