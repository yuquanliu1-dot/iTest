/**
 * Native pi tool definitions mounted on space threads (assistant in-chat case authoring).
 *
 * This is the live-testing toolset: 11 browser action/observation tools + http_probe +
 * sql_probe all share ONE ToolDeps object and lazy-bootstrap the per-thread browser on
 * first use (ensureAssistantBrowser fills that same object in place — page, scope whitelist,
 * vision flag land after the first bootstrap; an idle-TTL drop re-bootstraps into it).
 * collect_case_steps mechanically compiles the recorded action trail into case steps;
 * authorize_destructive is the explicit consent switch for the destructive gate.
 *
 * Trail enrichment: the wrap below lifts ok / label / validatedRoleLocator from each tool
 * result into the trail entry — exactly the fields trailToCaseSteps consumes for mechanical
 * compilation. The exploration runner does the same lift inline in its tool_execution_end
 * handler (pi/exploration/runner.ts); that small duplication is deliberate — the runner is
 * left untouched.
 *
 * Tools here return native ToolDefinitions (not ToolExecutor wrappers) so observation tools
 * can attach image blocks — same shape the exploration runner uses. session.ts concatenates
 * buildSpaceNativeTools(ctx) into the session's customTools.
 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import {
  createNavigateTool,
  createClickTool,
  createFillTool,
  createPressTool,
  createSelectTool,
  createScrollTool,
  createBackTool,
  createWaitTool,
} from '../browser-tools/browser.js';
import { createObserveTool, createScreenshotTool, createReadTextTool, type ToolDeps } from '../browser-tools/observe.js';
import { createHttpProbeTool } from '../browser-tools/httpProbe.js';
import { createSqlProbeTool } from '../browser-tools/sqlProbe.js';
import { trailStepOf } from '../browser-tools/trail.js';
import { toolErr, toolOk } from '../browser-tools/result.js';
import { raceAbort } from '../tools.js';
import { trailToCaseSteps } from '../../execute/explorationPrompt.js';
import {
  ensureAssistantBrowser,
  noteTrail,
  trailSnapshot,
  setDestructiveAllowed,
  dropChannel,
  envOf,
  attachDesktopChannel,
} from './assistantBrowser.js';
import type { SpaceToolsContext } from './tools/context.js';

export function buildSpaceNativeTools(ctx: SpaceToolsContext): ToolDefinition[] {
  // ONE deps object shared by every browser/http tool: bootstrap mutates it in place (page,
  // scopeOrigins reassigned on first ensure) — every factory holds this object by reference.
  // A fatal error (missing credentials during fill) drops the channel; the next ensure re-bootstraps.
  const deps: ToolDeps = {
    page: null as never,
    vision: true,
    scopeOrigins: [],
    allowDestructive: false,
    onFatal: (_err) => { void dropChannel(ctx.threadId); },
  };

  // Cookie forwarder for http_probe: reads the browser login state after ensure. Null on empty or
  // failure — the probe goes out without a login state (same leniency as the httpRequest step).
  const cookiesFor = async (url: string): Promise<string | null> => {
    await ensureAssistantBrowser(ctx, deps);
    try {
      const cookies = await deps.page.context().cookies(url);
      const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      return header || null;
    } catch {
      return null;
    }
  };

  /**
   * Lazy-bootstrap wrapper + trail recorder (browser actions, http_probe, sql_probe).
   * Only the bootstrap is guarded: its failure is a channel-not-ready condition and returns a tool
   * error (实测通道未就绪 prefix) instead of throwing. Inner tool errors propagate as-is — the tool
   * layer reports its own failures via toolErr results, and a thrown exception is a genuine tool bug
   * that must not be mislabeled as a bootstrap failure. Trail enrichment covers only the fields
   * trailToCaseSteps consumes (ok/label/validatedRoleLocator; see the file header for the
   * runner-duplication note).
   */
  const wrap = (t: ToolDefinition): ToolDefinition => ({
    ...t,
    executionMode: 'sequential',
    // Stop preempts the whole wrapped call (bootstrap + browser action): pi's loop only checks the signal between
    // tool calls, so without this race a user stop would wait out the in-flight browser op's full timeout. The
    // zombie op still runs to its own bounded end; its trail enrichment and result are discarded (turn is over).
    execute: async (callId, params, signal, onUpdate, tctx) =>
      raceAbort(
        signal,
        (async () => {
          try {
            await ensureAssistantBrowser(ctx, deps);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return toolErr(`实测通道未就绪：${msg.slice(0, 120)}`, `${t.name}: bootstrap error ${msg.slice(0, 200)}`);
          }
          const r = await t.execute(callId, params, signal, onUpdate, tctx);
          const step = trailStepOf(t.name, params);
          if (step) {
            step.ok = !r.isError;
            const details = r.details as { targetLabel?: unknown; validatedRoleLocator?: unknown } | undefined;
            const label = details?.targetLabel;
            if (typeof label === 'string' && label.trim()) step.label = label.trim().slice(0, 60);
            const vrl = details?.validatedRoleLocator;
            if (typeof vrl === 'string' && vrl.trim()) step.validatedRoleLocator = vrl.trim().slice(0, 100);
            noteTrail(ctx.threadId, step);
          }
          return r;
        })(),
      ),
  });

  return [
    // Browser actions (interaction tools carry scope/destructive/brittle gates inside the tool layer).
    wrap(createNavigateTool(deps)),
    wrap(createClickTool(deps)),
    wrap(createFillTool(deps)),
    wrap(createPressTool(deps)),
    wrap(createSelectTool(deps)),
    wrap(createScrollTool(deps)),
    wrap(createBackTool(deps)),
    wrap(createWaitTool(deps)),
    // Observation (evidence-frame semantics: sequential, screenshot = the moment of decision).
    wrap(createObserveTool(deps)),
    wrap(createScreenshotTool(deps)),
    wrap(createReadTextTool(deps)),
    // Forensics probes. http_probe reads the deps OBJECT at execute time (bootstrap reassigns
    // scopeOrigins — a construction-time capture would hold the stale empty whitelist forever).
    wrap(createHttpProbeTool(deps, cookiesFor)),
    // sql_probe resolves the environment lazily inside execute (envOf reads the channel's envCtx,
    // which only exists after the first ensure); dbRefs derive from env.dbs at execute time.
    wrap(createSqlProbeTool({ env: () => envOf(ctx.threadId), dbRefs: [] })),
    // Desktop attach — NOT wrapped: wrap's lazy ensure would bootstrap the web browser first,
    // which is exactly the channel attachDesktopChannel replaces. It swaps the thread's channel
    // to the env's desktop object (Electron via relay CDP) and rewrites the shared deps in place.
    defineTool({
      name: 'attach_desktop',
      label: 'attach_desktop',
      description:
        '附着到环境桌面端对象的现有应用窗口（attach 语义：不启动也不关闭应用，经中继 CDP 连到已在运行的 Electron）。附着后 navigate 不可用，应用当前状态即起点。',
      promptGuidelines: [
        '被测对象是桌面应用（Electron）时先调 attach_desktop（环境里只有一个桌面对象时 label 省略）；附着后 navigate 不可用，直接 observe 看语义树再 click/fill/select 操作',
        '截图/live view 依赖被测窗口在节点机上可见：窗口最小化时截图不可用但语义树（observe）仍可用——需要截图取证时请用户把窗口恢复显示',
        '桌面用例 stage_case 必须带 platform:"desktop"，否则落库后按 web 回放必挂',
        '不要在同一会话轨迹混用 web 与 desktop 动作（collect_case_steps 只编译当前通道的留痕）；attach_desktop 附着时会清空旧轨迹，切换被测对象后重走实测流程即可',
      ],
      parameters: Type.Object({
        label: Type.Optional(Type.String({ description: '环境桌面对象名（环境里只配置了一个时省略）' })),
      }),
      executionMode: 'sequential',
      execute: async (_toolCallId, params, signal) =>
        // Same stop preemption as wrap: a hung relay CDP attach must not keep a stopped turn alive.
        raceAbort(
          signal,
          (async () => {
            try {
              const info = await attachDesktopChannel(ctx, deps, params.label);
              return toolOk(info, `attach_desktop: ok ${info}`);
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              return toolErr(`附着桌面端失败：${msg.slice(0, 120)}`, `attach_desktop: error ${msg.slice(0, 200)}`);
            }
          })(),
        ),
    }),
    // Trail → case-step compiler (no browser needed: pure compile over the recorded trail).
    defineTool({
      name: 'collect_case_steps',
      label: 'collect_case_steps',
      description:
        '把本次会话已真实执行过的页面动作机械编译为用例步骤（每步 instruction + compiled 机械 DSL）。编译只认成功走通的动作；没有真实动作时调用只会得到空结果。',
      promptGuidelines: [
        'compiled 必须原样携带、禁止手改；instruction 可在汇报时润色',
        '编译结果只覆盖「改变页面状态的动作」；observe/截图/查库等取证动作不会进用例',
      ],
      parameters: Type.Object({}),
      executionMode: 'sequential',
      execute: async () => {
        const steps = trailToCaseSteps(trailSnapshot(ctx.threadId));
        if (steps.length === 0) {
          return toolErr(
            '没有可编译的动作',
            'collect_case_steps: error 本次会话还没有真实执行过任何页面动作（或动作全部失败/未改变页面状态）。先用 navigate/click/fill 等工具真实走通操作路径，再调用本工具编译。',
          );
        }
        const lines = steps.map((s, i) => {
          const head = `${i + 1}. ${s.instruction}`;
          return s.compiled
            ? `${head}\n   compiled=${JSON.stringify(s.compiled)}`
            : `${head}\n   compiled=null（该步暂无机械形态，升格后由 AI 按 instruction 重新编译）`;
        });
        const text = [
          `已从本会话真实动作留痕机械编译出 ${steps.length} 个用例步骤：`,
          ...lines,
          '',
          '纪律：instruction 可以改写润色，compiled 必须原样携带、禁止手改（由平台机械编译产生，回放按它执行）；如需断言，依据此前观察到的真实页面状态补写，不要臆造。',
        ].join('\n');
        return toolOk(`编译出 ${steps.length} 个用例步骤`, text);
      },
    }),
    // Explicit consent switch for the destructive gate (default reject; charter wording is not authorization).
    defineTool({
      name: 'authorize_destructive',
      label: 'authorize_destructive',
      description:
        '显式授权破坏性/不可逆操作（删除、提交等被平台默认拒收的入口）。仅当用户在对话里明确要求执行该操作时才调用；charter/任务描述里的措辞不算授权。',
      parameters: Type.Object({ confirm: Type.Boolean({ description: '必须显式传 true 才生效' }) }),
      executionMode: 'sequential',
      execute: async (_toolCallId, params) => {
        if (params.confirm !== true) {
          return toolErr(
            '未授权：confirm 必须显式为 true',
            'authorize_destructive: error 未授权（confirm 不为 true）。只有用户明确要求执行破坏性操作时才可授权；否则改用 report_finding 描述该入口的风险。',
          );
        }
        // Two writes, one field: the channel may not exist yet (authorize before any browser action) —
        // setDestructiveAllowed would silently no-op then. deps.allowDestructive=true is the load-bearing
        // write (ensure reuses this same object); the channel call covers the contract for external readers.
        deps.allowDestructive = true;
        setDestructiveAllowed(ctx.threadId, true);
        return toolOk(
          '已授权破坏性操作',
          'authorize_destructive: ok 本线程后续破坏性操作不再被默认拒收。执行前仍须确认目标正确，执行后立即 observe 核对结果。',
        );
      },
    }),
  ];
}
