/**
 * Unified exit for tool results (pi chain): every tool carries a one-line **result summary**
 * (details.summary).
 *
 * Why it is needed: the trail only records "what action was taken" (type/target), so the detail
 * page's "session process" used to look like — "observe page -", "page script -", "screenshot -":
 * actions present, conclusions absent. Users could see no value in the process.
 * The tool layer is the only place that knows "what this step actually saw / changed / why it
 * failed", so the summary is produced here:
 * - text (content): the full feedback for the model (unchanged);
 * - summary (details): a one-line conclusion for the trail and detail page — pi's details do not
 *   enter model context, no tokens burned.
 */
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';

/**
 * Mechanical effect of one action (the platform's own ground truth for "did anything happen").
 *
 * Why a code and not prose: the failure mode this exists to kill is "the model reads an unchanged page as
 * 'the click did nothing'" (prod228 2026-12-01: a click that opened a new tab, the main page byte-identical,
 * the session reported a false-positive defect). The platform knows what happened; the model must not have to
 * infer it from pixels.
 *
 * - opened_tab: a new page appeared in the browser context during this action (window.open / target=_blank / ctrl+click);
 * - navigated: the active page's URL changed (same tab);
 * - none: neither platform-observable effect happened — **not** proof that nothing happened (a toast or an
 *   in-place re-render is invisible here); it only means "no tab, no navigation".
 */
export type ActionEffect = 'opened_tab' | 'navigated' | 'none';

/**
 * One entry of the session action ledger (ordinal-addressed).
 *
 * The ordinal is the session-wide action number the model sees in observe's feedback; citing it lets the platform
 * check a "the operation had no response" claim against what that action actually did (see the finding-evidence gate).
 */
export interface ActionLedgerEntry {
  index: number;
  type: string;
  target: string;
  /** Friendly target descriptor (aria-ref targets only). */
  label?: string;
  /** Mechanical effect recorded for that action. */
  effect?: ActionEffect;
  /** Result summary (what the step saw / why it failed). */
  outcome?: string;
  ok: boolean;
}

/** Trail-summary payload inside a tool result (details field). */
export interface ToolDetails {
  summary: string;
  /** Friendly descriptor of an aria-ref target, resolved from the live element (e.g. 按钮「保存」) —
   *  the raw ref is meaningless to humans; the detail page renders this in the target slot. Absent for CSS-selector targets. */
  targetLabel?: string;
  /** Role locator (`button[name="保存"]`) whose unique match (count===1) was verified against the live page
   *  at action time — the exploration-time execution proof that lets case promotion compile the step
   *  mechanically instead of falling back to NL. Absent when unverified (frame refs, ambiguous/no match). */
  validatedRoleLocator?: string;
  /** Mechanical effect of the action (opened_tab / navigated / none) — the platform's ground truth, used by the
   *  finding-evidence gate to refute a "the operation had no response" claim that contradicts the record. */
  effect?: ActionEffect;
}

/** Summary length cap: the trail is an audit aid, not a full log. */
const SUMMARY_MAX = 200;

/** Details with the optional target fields (omitted keys stay out of the JSON). */
function detailsWith(summary: string, targetLabel?: string, validatedRoleLocator?: string, effect?: ActionEffect): ToolDetails {
  return {
    summary: summary.slice(0, SUMMARY_MAX),
    ...(targetLabel ? { targetLabel } : {}),
    ...(validatedRoleLocator ? { validatedRoleLocator } : {}),
    ...(effect ? { effect } : {}),
  };
}

/** Success result (plain text). */
export function toolOk(summary: string, text: string, targetLabel?: string, validatedRoleLocator?: string, effect?: ActionEffect): AgentToolResult<ToolDetails> {
  return {
    content: [{ type: 'text', text }],
    details: detailsWith(summary, targetLabel, validatedRoleLocator, effect),
  };
}

/** Success result (text + image block). */
export function toolOkImage(
  summary: string,
  text: string,
  data: string,
  mimeType: string,
): AgentToolResult<ToolDetails> {
  return {
    content: [
      { type: 'text', text },
      { type: 'image', data, mimeType },
    ],
    details: { summary: summary.slice(0, SUMMARY_MAX) },
  };
}

/** Failure result (the summary states the failure reason — the detail page must show "why it failed"). */
export function toolErr(summary: string, text: string, targetLabel?: string, validatedRoleLocator?: string): AgentToolResult<ToolDetails> {
  return {
    content: [{ type: 'text', text }],
    details: detailsWith(summary, targetLabel, validatedRoleLocator),
    isError: true,
  };
}
