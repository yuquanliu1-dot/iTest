/**
 * Exploration tool-set assembly (pi chain).
 *
 * ToolDefinition uses pi's native defineTool shape (content supports ImageContent ⇒ vision
 * available); it does not reuse the repo's own pi/tools.ts ToolExecutor — the latter is plain
 * text, has no image channel, no label.
 * Tools receive dependencies via factories, so page stubs are easy to swap in tests.
 *
 * Assembly list (16 resident): navigate/observe/screenshot/read_text/click/fill/press/select/
 * scroll/back/switch_tab/wait/evaluate/report_finding/note_excluded/finish + conditionally mounted
 * sql_probe (with databases) / repo_read (with a version repo on disk — scope resolved or
 * ensured) / inject_fault (with the fault-injection authorization bit).
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { RepoReadRequest, RepoReadResult } from '../../../execute/aiTask.js';
import {
  createObserveTool,
  createReadTextTool,
  createScreenshotTool,
  type ToolDeps,
} from '../../browser-tools/observe.js';
import {
  createBackTool,
  createClickTool,
  createFillTool,
  createNavigateTool,
  createPressTool,
  createScrollTool,
  createSelectTool,
  createWaitTool,
} from '../../browser-tools/browser.js';
import { createSwitchTabTool } from '../../browser-tools/switchTab.js';
import { createEvaluateTool } from './evaluate.js';
import { createFinishTool, createNoteExcludedTool, createReportFindingTool } from './finding.js';
import { createRepoReadTool, createSqlProbeTool, type SqlProbeEnv } from './forensics.js';
import { createInjectFaultTool, type FaultController } from './fault.js';
import type { FindingStore } from '../findings.js';

export type { ToolDeps };

/** Full tool-set dependencies (injected by the runner at assembly). sql/repo channels are mounted per session data availability. */
export interface ExplorationDeps extends ToolDeps {
  findings: FindingStore;
  /** Declare exclusions → number of entries actually recorded (dedup/capping in the runner-side ledger). */
  noteExcluded(items: Array<{ claim: string; evidence?: string }>): number;
  /** Wrap-up: summary + subgoal completion reported back by the model (goals is undefined when there are no subgoals). */
  onFinish(summary: string, goals?: Array<{ id: string; done: boolean }>): void;
  /** sql_probe is mounted only when dbRefs is non-empty. */
  sql?: { env: SqlProbeEnv; dbRefs: Array<{ label: string; dialect: string }> };
  /** repo_read is mounted when the version repo is on disk (scope resolved OR repo ensured). */
  repo?: { channel: (req: RepoReadRequest) => Promise<RepoReadResult>; hasDiff: boolean };
  /**
   * Fault-injection controller (D2): **mounted only when the session carries the explicit
   * allow_fault_injection authorization bit** — unauthorized = the tool simply does not exist
   * (mechanical rejection, not prompt persuasion).
   */
  fault?: FaultController;
}

export function createExplorationTools(deps: ExplorationDeps): ToolDefinition[] {
  const tools: ToolDefinition[] = [
    createNavigateTool(deps),
    createObserveTool(deps),
    createScreenshotTool(deps),
    createReadTextTool(deps),
    createClickTool(deps),
    createFillTool(deps),
    createPressTool(deps),
    createSelectTool(deps),
    createScrollTool(deps),
    createBackTool(deps),
    createSwitchTabTool(deps),
    createWaitTool(deps),
    createEvaluateTool(deps),
    createReportFindingTool(deps),
    createNoteExcludedTool(deps),
    createFinishTool(deps),
  ];
  if (deps.sql) tools.push(createSqlProbeTool(deps.sql));
  if (deps.repo) tools.push(createRepoReadTool(deps.repo));
  if (deps.fault) tools.push(createInjectFaultTool({ fault: deps.fault }));
  return tools;
}
