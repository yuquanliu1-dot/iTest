import { EngineUnavailable, type Engine, type EngineInput } from './engine.js';
import type { ExecStepResult } from './cdp.js';
import { maskSensitiveValues, materializeExpectedOutcome } from './cdp.js';
import { acquireDevice, type AgentDeviceSession } from './agentDeviceClient.js';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { logger } from '../logger.js';
import type { StepAction } from '@itest/shared';
import { substituteVars, materializeValue } from '@itest/shared';
import { runCaseVisionAssert } from './visionAssert.js';
import type { PreflightReport } from '@itest/shared';
import { resolveDeviceTarget } from '../services/deviceTargets.service.js';

const SCREENSHOTS_DIR = resolve(process.cwd(), 'screenshots');

/** Caches the bundleId needed on the mobile path onto the engine instance, for appRestart/appOpen to fall back on when no bundleId is specified.
 *  Written at prepare time; unchanged for as long as the mobile engine is held. */
function getOrCacheBundleId(engine: MobileEngine, opts: { explicit?: string }): string {
  if (opts.explicit) return opts.explicit;
  if (engine.cachedBundleId) return engine.cachedBundleId;
  throw new Error('mobile engine: appRef.bundleId missing (set in case row)');
}

export class MobileEngine implements Engine {
  readonly platform = 'mobile' as const;
  private session: AgentDeviceSession | null = null;
  private reportId: string | null = null;
  /** Cache of caseRow.appRef.bundleId; unchanged for the MobileEngine's lifetime. */
  cachedBundleId: string | null = null;

  async prepare(input: EngineInput): Promise<void> {
    if (!input.deviceTargetId || !input.mobileOs) {
      throw new EngineUnavailable('mobile case missing deviceTargetId or mobileOs');
    }
    const appRef = input.appRef;
    if (!appRef?.bundleId) throw new EngineUnavailable('mobile case missing appRef.bundleId');
    let target;
    try {
      target = await resolveDeviceTarget(input.deviceTargetId);
    } catch (e) {
      throw new EngineUnavailable(`device target resolution failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!target) throw new EngineUnavailable(`device target not found: ${input.deviceTargetId}`);
    // The daemon refuses a non-loopback address without auth — fail before the run instead of
    // letting the SDK reject the first request.
    if (target.remoteEndpoint && !target.authToken) {
      throw new EngineUnavailable(`remote device machine ${target.remoteEndpoint} has no auth token`);
    }
    this.cachedBundleId = appRef.bundleId;
    try {
      this.session = await acquireDevice({
        mobileOs: target.mobileOs,
        deviceRef: target.deviceRef,
        bundleId: appRef.bundleId,
        // The app bundle is installed from the case's appRef (a path on the api host); on a remote
        // device machine the adapter skips the install — the device machine must have it preinstalled.
        ...(appRef.appPath ? { appPath: appRef.appPath } : {}),
        launchArgs: appRef.launchArgs ?? [],
        // One device session per run: concurrent runs must not share a session.
        session: `itest-mobile-${input.reportId}`,
        remoteEndpoint: target.remoteEndpoint,
        authToken: target.authToken,
        runId: input.reportId,
        tenant: 'itest',
      });
      this.reportId = input.reportId;
    } catch (e) {
      throw new EngineUnavailable(`agent-device session failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async release(_input: EngineInput): Promise<void> {
    // Closing releases the device on the host (on a remote device machine it frees the simulator).
    try {
      await this.session?.client.close();
    } catch (e) {
      logger.warn({ err: e }, 'mobile session close failed');
    }
    this.session = null;
    this.reportId = null;
  }

  async execute(input: EngineInput, _targetUrl?: string, _preflightSink?: (r: PreflightReport) => void, onStep?: (r: ExecStepResult) => void): Promise<ExecStepResult[]> {
    if (!this.session) throw new EngineUnavailable('mobile session not prepared');
    const results: ExecStepResult[] = [];
    const vars: Record<string, string> = { ...(input.initialVars ?? {}) };
    for (const step of input.steps) {
      const started = Date.now();
      const compiled = step.compiled;
      if (!Array.isArray(compiled) || compiled.length === 0) {
        const missing: ExecStepResult = {
          order: step.order, status: 'failed', durationMs: 0,
          startedAt: new Date(started).toISOString(),
          instruction: step.instruction ?? undefined,
          compiled: Array.isArray(step.compiled) ? step.compiled : undefined,
          error: `compile-missing: 第 ${step.order} 步未编译`,
          failureReason: 'MobileUnsupportedCapability',
          humanMessage: '移动端步骤缺少 compiled DSL',
        };
        results.push(missing);
        onStep?.(missing);
        break;
      }
      try {
        for (const sub of compiled as StepAction[]) {
          await this.dispatchMobile(sub, vars);
        }
        const screenshot = await this.captureStepScreenshot(input.reportId, step.order);
        const passedResult: ExecStepResult = {
          order: step.order, status: 'passed', durationMs: Date.now() - started, screenshot,
          startedAt: new Date(started).toISOString(),
          instruction: step.instruction ?? undefined,
          compiled: Array.isArray(step.compiled) ? step.compiled : undefined,
        };
        results.push(passedResult);
        onStep?.(passedResult);
      } catch (e) {
        let msg = e instanceof Error ? e.message : String(e);
        if (input.sensitiveVarKeys?.length) msg = maskSensitiveValues(msg, vars, input.sensitiveVarKeys);
        const screenshot = await this.captureStepScreenshot(input.reportId, step.order);
        const reason: 'MobileUnsupportedCapability' | 'MobileStepFailed' =
          e instanceof Error && e.name === 'MobileUnsupportedCapability' ? 'MobileUnsupportedCapability' : 'MobileStepFailed';
        const failedResult: ExecStepResult = {
          order: step.order, status: 'failed', durationMs: Date.now() - started,
          startedAt: new Date(started).toISOString(),
          instruction: step.instruction ?? undefined,
          compiled: Array.isArray(step.compiled) ? step.compiled : undefined,
          error: msg, screenshot, failureReason: reason,
          humanMessage: reason === 'MobileUnsupportedCapability' ? '当前 mobile 引擎不支持该动作' : `agent-device 命令失败：${msg}`,
        };
        results.push(failedResult);
        onStep?.(failedResult);
        break;
      }
    }
    // Case-level vision fallback: on the mobile path page=undefined → runCaseVisionAssert short-circuits internally and returns null.
    if (input.expectedOutcome && results.every((r) => r.status === 'passed')) {
      const va = await runCaseVisionAssert({
        page: undefined,
        reportId: input.reportId,
        caseTitle: input.caseTitle,
        caseUrl: input.caseUrl,
        caseWebOrigin: input.caseWebOrigin ?? null,
        expectedOutcome: materializeExpectedOutcome(input.expectedOutcome, vars),
        vars,
        sensitiveVarKeys: input.sensitiveVarKeys ?? [],
      });
      if (va?.failureStep) results.push(va.failureStep);
      else if (va?.onLastPass) {
        const last = results[results.length - 1];
        if (last) last.visionAssert = { passed: true, ...va.onLastPass };
      }
    }
    return results;
  }

  /** Dispatches one compiled action onto the device.
   *  Locators are passed as iTest locator arrays (OR set); the SDK boundary resolves them to a
   *  snapshot ref (preferred) or the node's rect center. */
  private async dispatchMobile(action: StepAction, vars: Record<string, string>): Promise<void> {
    const session = this.session!;
    switch (action.kind) {
      case 'tap': {
        await session.client.tap(action.locator, {
          ...(action.doubleTap ? { doubleTap: true } : {}),
          ...(action.longPressMs ? { longPressMs: action.longPressMs } : {}),
        });
        return;
      }
      case 'swipe': {
        await session.client.swipe(action.from, action.to);
        return;
      }
      case 'fill': {
        if (action.sensitive) {
          // The mobile path holds no secretResolver (not implemented yet); sensitive=true on mobile must throw unsupported
          throw unsupported('fill with sensitive=true not supported on mobile engine yet');
        }
        await session.client.fill(action.locator, materializeValue(action.value ?? '', vars));
        return;
      }
      case 'click': {
        await session.client.click(action.locator);
        return;
      }
      case 'assertVisible': {
        await session.client.assertVisible(action.locator);
        return;
      }
      case 'assertText': {
        const value = substituteVars(action.equals, vars).value;
        await session.client.assertText(action.locator, value, action.match);
        return;
      }
      case 'screenshot': {
        const dir = join(SCREENSHOTS_DIR, this.reportId!);
        await mkdir(dir, { recursive: true });
        const name = substituteVars(action.name, vars).value || 'snap';
        await session.client.screenshot(join(dir, `${name}.png`));
        return;
      }
      case 'setAppearance':
        await session.client.setAppearance(action.mode); return;
      case 'setNetwork':
        await session.client.setNetwork(action.state); return;
      case 'setLocation':
        await session.client.setLocation(action.latitude, action.longitude); return;
      case 'home':
        await session.client.home(); return;
      case 'appBack':
        await session.client.appBack(); return;
      case 'appRestart':
        await session.client.restartApp(getOrCacheBundleId(this, {})); return;
      case 'appOpen':
        await session.client.openApp(getOrCacheBundleId(this, { explicit: action.bundleId })); return;
      default: {
        const err = new Error(`mobile engine does not support kind=${(action as { kind: string }).kind}`);
        err.name = 'MobileUnsupportedCapability';
        throw err;
      }
    }
  }

  private async captureStepScreenshot(reportId: string, stepIndex: number): Promise<string | undefined> {
    try {
      const dir = join(SCREENSHOTS_DIR, reportId);
      await mkdir(dir, { recursive: true });
      const filename = `step-${stepIndex}.png`;
      // Absolute path: in remote mode the SDK downloads the artifact to this path on the api host.
      await this.session?.client.screenshot(resolve(dir, filename));
      return `/screenshots/${reportId}/${filename}`;
    } catch (e) {
      logger.warn({ err: e, reportId, stepIndex }, 'mobile step screenshot failed');
      return undefined;
    }
  }
}

function unsupported(msg: string): Error {
  const err = new Error(msg);
  err.name = 'MobileUnsupportedCapability';
  return err;
}
