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
}

/** Summary length cap: the trail is an audit aid, not a full log. */
const SUMMARY_MAX = 200;

/** Details with the optional target fields (omitted keys stay out of the JSON). */
function detailsWith(summary: string, targetLabel?: string, validatedRoleLocator?: string): ToolDetails {
  return {
    summary: summary.slice(0, SUMMARY_MAX),
    ...(targetLabel ? { targetLabel } : {}),
    ...(validatedRoleLocator ? { validatedRoleLocator } : {}),
  };
}

/** Success result (plain text). */
export function toolOk(summary: string, text: string, targetLabel?: string, validatedRoleLocator?: string): AgentToolResult<ToolDetails> {
  return {
    content: [{ type: 'text', text }],
    details: detailsWith(summary, targetLabel, validatedRoleLocator),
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
