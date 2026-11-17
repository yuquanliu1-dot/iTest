import type { Engine, EngineInput } from './engine.js';
import { executeCaseReal, type ExecContext, type ExecStepResult } from './cdp.js';
import type { PreflightReport } from '@itest/shared';

export class WebEngine implements Engine {
  readonly platform = 'web' as const;

  async prepare(_input: EngineInput): Promise<void> {
    // no-op: WebEngine holds no long-lived resources (browser started/stopped per execute)
  }

  async release(_input: EngineInput): Promise<void> {
    // no-op
  }

  async execute(
    input: EngineInput,
    targetUrl?: string,
    preflightSink?: (r: PreflightReport) => void,
    onStep?: (r: ExecStepResult) => void,
  ): Promise<ExecStepResult[]> {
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
      ...(input.planScope ? { planScope: input.planScope } : {}),
    };
    return executeCaseReal(
      input.caseId,
      input.steps,
      ctx,
      targetUrl,
      input.storageState,
      preflightSink,
      input.caseWindow,
      input.incognito,
      onStep,
    );
  }
}
