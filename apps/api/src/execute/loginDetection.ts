import type { Page } from 'playwright-core';

/** Tri-state login detection. The point of the third value: "no login signals on the page" is not evidence that the
 *  session is valid — treating it as loggedIn skipped the login case and poured an anonymous session into business
 *  cases (the exclusion-style probe on an error page did exactly that: prod228 bd6a1cf0). Callers decide what
 *  'unknown' means for them; it must never silently become "logged in". */
export type LoginState = 'loggedIn' | 'notLoggedIn' | 'unknown';

export interface LoginDetectionConfig {
  /** Plan-configured success selector (plan_case_groups.login_success_selector). A hit is the strongest "logged in" signal. */
  successSelector?: string | null;
  /** Plan-configured unauthorized keywords; the default set applies when empty. */
  unauthorizedKeywords?: string[] | null;
}

export const DEFAULT_LOGIN_KEYWORDS = ['请先登录', '未登录', '未授权', '登录后'];

const URL_LOGIN_HINTS = /(?:^|\/)(login|signin|sign-in|auth|unauthorized)(?:\/|$|\?)/i;

// Common error-page signatures: on a hit this must not be judged as "logged in" (exclusion-style probing is inherently
// false-positive-prone on error pages; prod228 record: a Whitelabel 404 was treated as having no login signals).
const ERROR_PAGE_SIGNATURE = /whitelabel error page|http status \d{3}|\b404 not found\b|\b502 bad gateway\b|\b503 service unavailable\b/i;

export interface LoginDetection {
  state: LoginState;
  reason: string;
}

/** Detects the login state of an already-loaded page. Single source of truth for loginPrepare (skip vs run the login
 *  case) and preflight (report tags). Every probe failure lands in 'unknown', never in 'loggedIn'. */
export async function detectLoginState(
  page: Page,
  cfg: LoginDetectionConfig = {},
  opts: { httpStatus?: number | null } = {},
): Promise<LoginDetection> {
  const keywords = cfg.unauthorizedKeywords && cfg.unauthorizedKeywords.length > 0
    ? cfg.unauthorizedKeywords
    : DEFAULT_LOGIN_KEYWORDS;

  if (cfg.successSelector) {
    try {
      const found = await page.locator(cfg.successSelector).first().count();
      if (found > 0) return { state: 'loggedIn', reason: 'selector hit' };
    } catch {
      return { state: 'unknown', reason: 'success selector probe failed' };
    }
  }

  // The page itself returning an error response (4xx/5xx) proves no usable session.
  if (opts.httpStatus != null && opts.httpStatus >= 400) {
    return { state: 'notLoggedIn', reason: `detection page error (HTTP ${opts.httpStatus})` };
  }

  let url = '';
  try {
    url = page.url();
  } catch {
    // closed/about:blank stub — the remaining probes decide
  }
  if (!URL_LOGIN_HINTS.test(url)) {
    let passwordCount: number;
    try {
      passwordCount = await page.locator('input[type="password"]').count();
    } catch {
      return { state: 'unknown', reason: 'page probe failed' };
    }
    if (passwordCount === 0) {
      let body: string;
      try {
        body = (await page.locator('body').innerText()).slice(0, 4000);
      } catch {
        return { state: 'unknown', reason: 'page text unavailable' };
      }
      if (ERROR_PAGE_SIGNATURE.test(body)) {
        return { state: 'notLoggedIn', reason: 'detection page error (error-page signature)' };
      }
      const hit = keywords.find((k) => body.includes(k));
      if (hit) return { state: 'notLoggedIn', reason: `keyword hit: ${hit}` };
      return { state: 'unknown', reason: 'no login signals' };
    }
    return { state: 'notLoggedIn', reason: 'password input present' };
  }
  return { state: 'notLoggedIn', reason: 'url login hint' };
}
