/**
 * Judgment and wrap-up tools (pi chain): report_finding (A1 evidence frame) / note_excluded
 * (exclusion ledger) / finish.
 *
 * - report_finding: the model proactively reports a defect → the tool settles+screenshots
 *   internally (decision frame) → persists to DB → the frame image is returned for self-check.
 *   legacy screenshotted in the onFindings callback (after the next round of JSON arrived and the
 *   page had already changed) — that evidence/decision mismatch was a structural legacy flaw,
 *   pinned down mechanically here.
 * - note_excluded: declares "excluded hypothesis + basis" — the minimal slice of externalized
 *   memory. Stores exclusions only, not beliefs.
 * - finish: explicit wrap-up (summary + coverage ledger snapshot persisted with the terminal state).
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { toolErr, toolOk, toolOkImage } from '../../browser-tools/result.js';
import type { ExplorationDeps } from './index.js';

export function createReportFindingTool(deps: ExplorationDeps) {
  return defineTool({
    name: 'report_finding',
    label: 'report_finding',
    description:
      '报告一条**已验证**的缺陷（页面行为异常/校验缺失/状态错乱/环境配置问题）。工具会立即截取当前页面作为证据帧并落库，截图回传供你核对。每次只报一条。验证记录为必填：先重新触发确认可复现、做根因分析并判定归属类别（必要时用 repo_read 读码定位）、写清预期 vs 实际与证据，才能上报；未验证、复现失败或判定为测试误操作的候选不会被落库推荐。结论若是「该操作没有任何响应」，verification.noResponse 填 true 并给出证据动作编号——平台会用动作记录核对这类结论。',
    promptGuidelines: [
      '上报前先验证：重新触发同样的操作/再次观察，确认异常再次出现（reproduced=true）才算验证通过',
      '根因分析（上报 code 类前必做）：先定位症状（报错的接口/异常渲染的元素），再沿调用链向上追源头——grep 首个命中常是症状点不是根因，继续问「谁传入了坏值/谁漏了校验/谁没处理返回」；evidence 里的 file:line 必须附一句因果链（这段代码为何造成页面现象），只贴行号=没定位到；追不到源头就如实写「现象+已排除的方向」，不编造行号、猜测不当结论',
      '假设要可证伪：形成单一假设「X 是根因，因为 Y」，用页面上的最小实验验证（换条数据/换个入口/再触发一次），实验与假设矛盾就换假设继续查，不硬报；跨层证据对齐再定层——接口实际返回、库内实际数据（sql_probe）、源码实际处理（repo_read）三方一致才能归因到前端/后端/数据/环境',
      '类别判定：页面行为与产品预期不符=code；环境配置缺失/错误、服务不可达、登录态异常=environment；测试数据缺失/脏数据=data；功能正常但难用/误导/文案错误=ux；复核后确认异常由测试员自身误操作导致（操作路径走错、自造数据不当），非产品行为=misoperation；难以归类=other。除 misoperation 外所有类别都是真缺陷，都必须上报——环境/数据问题不是「不算缺陷」，模型不要自行过滤',
      'misoperation 会被自动记入排除账本、不落库为缺陷：不要重报同一候选；若复核后确认是产品行为问题，改回真实类别并按完整 verification 块重新上报',
      '「点了没反应」是最容易误报的结论：点击可能开了新标签页/触发了跳转而当前页看起来没变。observe 的「最近动作」里平台会记录每个动作的实际效果（新开了标签页 / 页面跳转 / 无可观察变化）；结论是「该操作没有任何响应」时，verification.noResponse 填 true 并引用那个动作编号（evidenceActionIndex），平台会拿记录核对你的结论——与记录矛盾的上报会被拒收',
      '复核后发现是预期行为、或无法复现：不要调用本工具，改用 note_excluded 记入排除账本',
      '同一缺陷只报一次；报完核对回传的截图帧，与描述不符时在描述里修正后再继续探索',
    ],
    parameters: Type.Object({
      title: Type.String({ description: '缺陷短标题（一句话说清现象）' }),
      description: Type.String({ description: '现象描述：预期 vs 实际、证据（文本/接口/数据）、影响' }),
      severity: Type.Optional(Type.String({ description: '严重程度 P0/P1/P2/P3，缺省 P2' })),
      reproSteps: Type.Optional(Type.Array(Type.String(), { description: '复现步骤（从进入站点开始，一步一句）' })),
      verification: Type.Object(
        {
          reproduced: Type.Boolean({
            description: '是否已复现复核：重新触发/再次观察后异常再次出现=true；无法复现=false（false 会被拒收并记入排除账本）',
          }),
          category: Type.Union(
            [
              Type.Literal('code'),
              Type.Literal('environment'),
              Type.Literal('data'),
              Type.Literal('ux'),
              Type.Literal('misoperation'),
              Type.Literal('other'),
            ],
            {
              description:
                '根因归属：code=代码缺陷（功能/逻辑/权限/计算/状态流转与预期不符）；environment=环境配置问题（配置缺失或错误、服务不可达、登录态异常、依赖故障）；data=数据问题（测试数据缺失/脏数据/前置数据不成立）；ux=体验问题（功能正常但难用、误导性交互、文案错误）；misoperation=测试误操作（测试员自身操作或自造数据导致，非产品缺陷，自动入排除账本）；other=其他或证据不足。除 misoperation 外都会作为缺陷推荐给用户',
            },
          ),
          expected: Type.String({ description: '预期行为（一句话）' }),
          actual: Type.String({ description: '实际行为（一句话）' }),
          evidence: Type.Optional(
            Type.Array(Type.String(), { description: '证据清单（元素文本/接口行为/查库结果/配置值），最多 5 条', maxItems: 5 }),
          ),
          confidence: Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')], {
            description: '置信度：证据充分且逻辑闭环=high；有合理怀疑=medium；仅初步迹象=low',
          }),
          noResponse: Type.Boolean({
            description:
              '本条结论的核心是否是「该操作没有任何可观察响应」（点了没反应 / 无跳转 / 无弹窗 / 无变化）。true=是，平台会拿动作记录（observe 的最近动作编号）机械核对；false=不是（结论是别的东西，如报错、错值、缺校验）',
          }),
          evidenceActionIndex: Type.Optional(
            Type.Number({
              description:
                'noResponse=true 时必填：结论所依据的动作编号（observe 反馈「最近动作」里的 #编号）。平台会核对该编号动作的实际效果；与「无响应」矛盾的上报会被拒收',
            }),
          ),
        },
        { description: '验证记录（必填）：复现复核 + 归类 + 预期 vs 实际 + 证据 + 是否「无响应」结论' },
      ),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const steps = (params.reproSteps ?? [])
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(0, 10)
        .map((s) => ({ action: s.trim().slice(0, 500) }));
      const title = params.title.trim().slice(0, 60);
      const v = params.verification;
      // Mechanical gate 1: no verification record → reject and return the checklist (unverified candidates never reach the user).
      if (!v || typeof v !== 'object') {
        return toolErr(
          `候选「${title}」未落库：缺少验证记录。上报前必须先验证——重新触发确认可复现、做根因分析并判定归属类别（code/environment/data/ux/misoperation/other）、写清预期 vs 实际与证据。`,
          '补全 verification 块后再报：reproduced=true、category=code|environment|data|ux|misoperation|other、expected、actual、evidence[]、confidence。若复核发现是预期行为或无法复现，不要上报，改用 note_excluded 记入排除账本。',
        );
      }
      // Mechanical gate 2: reproduction failed → not a confirmed defect; auto-record the exclusion so the candidate
      // never silently disappears, then reject (nothing lands in findings, the user sees only verified defects).
      if (v.reproduced !== true) {
        deps.noteExcluded([
          {
            claim: `未复现候选：${title}`,
            evidence: `复现复核失败：${String(v.actual ?? '').trim().slice(0, 500)}`,
          },
        ]);
        return toolErr(
          `候选「${title}」未落库（复现复核失败）。已自动记入排除账本，用户不会看到该候选。`,
          '不要换措辞重报同一候选。若后来重新触发后异常稳定出现，可按完整 verification 块重新上报。',
        );
      }
      // Mechanical gate 3: tester misoperation is not a product defect — auto-ledger + reject, never lands in findings.
      if (v.category === 'misoperation') {
        const ledgerEvidence = [
          `根因：测试误操作（预期 ${String(v.expected ?? '').trim()}，实际 ${String(v.actual ?? '').trim()}）`,
          ...(Array.isArray(v.evidence) ? v.evidence : []),
        ]
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .join('；')
          .slice(0, 500);
        deps.noteExcluded([{ claim: `误操作候选：${title}`, evidence: ledgerEvidence }]);
        return toolErr(
          `候选「${title}」未落库（判定为测试误操作，非产品缺陷）。已自动记入排除账本。`,
          '不要重报同一候选。若复核后确认是产品行为问题，改回真实类别并按完整 verification 块重新上报。',
        );
      }
      // Mechanical gate 4: a "the operation produced no observable response" conclusion must name the action it
      // rests on, and the platform's own record of that action must not contradict it.
      //
      // Why (prod228 2026-12-01): the SUT opened a new tab on click while the current page stayed byte-identical;
      // the model read the unchanged page as "the click did nothing" and filed a false-positive defect. The platform
      // knows the click opened a tab — a claim contradicted by the record is not a defect, it is a misreading.
      // The check is a contradiction test, never a verdict on the SUT: 'none' (nothing platform-observable) does
      // not block a report, only a recorded tab/navigation does.
      const noResponse = v.noResponse === true;
      let evidenceAction: { index: number; type: string; target: string; effect?: string; outcome?: string } | undefined;
      if (noResponse) {
        const cite =
          typeof v.evidenceActionIndex === 'number' && Number.isFinite(v.evidenceActionIndex)
            ? Math.trunc(v.evidenceActionIndex)
            : null;
        if (cite === null) {
          return toolErr(
            `候选「${title}」未落库：「无响应」结论必须给出证据动作编号（evidenceActionIndex）。`,
            '平台要机械核对该动作的实际效果（新开了标签页 / 页面跳转 / 无可观察变化），没有编号就无法核对。请从 observe 的「最近动作」清单里取编号后重报。',
          );
        }
        const ledger = deps.actions?.() ?? [];
        const action = ledger[cite];
        if (!action) {
          return toolErr(
            `候选「${title}」未落库：证据动作编号 ${cite} 不存在（本次会话共记录 ${ledger.length} 个动作）。`,
            '用 observe 的「最近动作」清单核对编号后重报。',
          );
        }
        if (action.effect === 'opened_tab' || action.effect === 'navigated') {
          const what = action.effect === 'opened_tab' ? '开出了新标签页' : '发生了页面跳转';
          return toolErr(
            `候选「${title}」未落库：与平台的动作记录矛盾——第 ${cite} 号动作（${action.type} ${action.target}）实际${what}。`,
            `平台记录到的效果与「该操作没有任何响应」的结论冲突。请先用 switch_tab 切到新开的标签页（或重新 observe 当前页）核实真实现象：确有缺陷就按真实现象重新上报（noResponse 填 false 并写清实际响应），确属预期行为就用 note_excluded 记录。`,
          );
        }
        evidenceAction = {
          index: cite,
          type: action.type,
          target: action.target,
          ...(action.effect ? { effect: action.effect } : {}),
          ...(action.outcome ? { outcome: action.outcome } : {}),
        };
      }
      const raw = {
        title: params.title,
        description: params.description,
        ...(params.severity?.trim() ? { severity: params.severity.trim() } : {}),
        ...(steps.length > 0 ? { reproSteps: steps } : {}),
      };
      // Category whitelist-normalize: an out-of-vocabulary value degrades to 'other' rather than being dropped.
      const CATEGORIES = ['code', 'environment', 'data', 'ux', 'misoperation', 'other'] as const;
      const r = await deps.findings.report(raw, {
        category: (CATEGORIES as readonly string[]).includes(v.category) ? v.category : 'other',
        expected: String(v.expected ?? '').trim().slice(0, 500),
        actual: String(v.actual ?? '').trim().slice(0, 500),
        evidence: (Array.isArray(v.evidence) ? v.evidence : [])
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .slice(0, 5)
          .map((x) => x.trim().slice(0, 500)),
        confidence: v.confidence === 'high' || v.confidence === 'low' ? v.confidence : 'medium',
        noResponse,
        ...(evidenceAction ? { evidenceAction } : {}),
      });
      if (!r.ok) {
        return toolErr(`缺陷未落库：${title}`, r.message);
      }
      if (r.imageBase64 && deps.vision) {
        return toolOkImage(`缺陷 #${r.order}「${title}」已落库`, r.message, r.imageBase64, 'image/png');
      }
      return toolOk(`缺陷 #${r.order}「${title}」已落库`, r.message);
    },
  });
}

export function createNoteExcludedTool(deps: ExplorationDeps) {
  return defineTool({
    name: 'note_excluded',
    label: 'note_excluded',
    description: '申报「已排除的假设 + 依据」：验证过某条路径/假设没有问题后申报，避免后续重复探索。账本有上限，只报有依据的排除项。',
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          claim: Type.String({ description: '被排除的假设，一句话' }),
          evidence: Type.Optional(Type.String({ description: '排除依据（看到了什么/查到什么）' })),
        }),
        { description: '排除项列表（一次可报多条）', maxItems: 5 },
      ),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const accepted = deps.noteExcluded(params.items);
      return accepted > 0
        ? toolOk(`已记入排除项 ${accepted} 条`, `已记入排除账本 ${accepted} 条。已排除的路径不要重复探索。`)
        : toolOk('未新增排除项（账本已满或与已申报重复）', '账本已满或条目与已申报重复，未新增。继续探索其它路径。');
    },
  });
}

export function createFinishTool(deps: ExplorationDeps & { onFinish(summary: string, goals?: Array<{ id: string; done: boolean }>): void }) {
  return defineTool({
    name: 'finish',
    label: 'finish',
    description: '结束探索并提交总结。主要路径都看过、或被卡住无法继续时调用。总结写：覆盖了什么、发现几条缺陷、无法继续的原因（如有）。',
    promptGuidelines: ['调用 finish 后不要再调用其它工具'],
    parameters: Type.Object({
      // Markdown with sections + bullets is rendered by the detail page's md renderer; a run-on paragraph renders as an unreadable wall.
      summary: Type.String({
        description:
          '本次探索总结，Markdown 格式：用小标题分节（如 ## 概览 / ## 覆盖情况 / ## 未覆盖及原因），覆盖与未覆盖分条列点，每条一行；禁止输出一整段流水长文',
      }),
      goals: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({ description: '子目标 id（如 g1）' }),
            done: Type.Boolean({ description: '该子目标是否已在页面上验证完成' }),
          }),
          { description: '子目标完成情况（章程分解出的子目标逐条回告，没验证过的别标 done）', maxItems: 10 },
        ),
      ),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const summary = params.summary.trim().slice(0, 4000);
      const goals = (params.goals ?? [])
        .filter((g): g is { id: string; done: boolean } => typeof g?.id === 'string' && g.id.trim() !== '')
        .map((g) => ({ id: g.id.trim().slice(0, 16), done: g.done === true }));
      deps.onFinish(summary || '探索结束', goals.length > 0 ? goals : undefined);
      const done = goals.filter((g) => g.done).length;
      return toolOk(
        goals.length > 0 ? `已提交总结（子目标 ${done}/${goals.length} 完成）` : '已提交总结',
        '收到，正在收尾会话。',
      );
    },
  });
}
