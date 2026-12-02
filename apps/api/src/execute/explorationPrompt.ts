/**
 * Exploratory-testing session: prompts and artifact contracts.
 * Opposite in direction to the execution prompt (aiTask.SYSTEM_PROMPT_BASE「忠实/不加戏」) — exploration demands 「主动找茬」 (actively hunt for defects).
 * The action JSON protocol stays consistent with runAiTask's parser (coordinate main channel + selector fallback).
 */
import { z } from 'zod';
import { getExplorationPersona, type ExplorationReproStep, type StepAction } from '@itest/shared';
import { mapAiActionsToCompiled } from './aiActionMap.js';
import type { AiAction } from './aiTask.js';
import type { CodeScope } from './codeScope.js';

/** Per-session findings cap: excess is dropped (a double guard on cost and review burden). */
export const EXPLORATION_MAX_FINDINGS = 20;

/** Per-session DB evidence-probe cap: querying the DB is an evidence channel, not the main exploration path — over quota is rejected (keeps the model from burning its budget scanning the DB). */
export const EXPLORATION_MAX_SQL_PROBES = 20;

/** Per-session repo-read cap: code reading is likewise an evidence channel (same shape as EXPLORATION_MAX_SQL_PROBES). */
export const EXPLORATION_MAX_REPO_READS = 30;

/** Per-session negative-result ledger cap: exclusions give the model a sense of direction, not an unbounded memory. */
export const EXPLORATION_MAX_EXCLUDED = 20;

export const EXPLORATION_SYSTEM_PROMPT_BASE = `你是 Web 探索式测试智能体，在真实浏览器里按章程（charter）主动找茬：发现行为异常、校验缺失、状态错乱、体验破绽并如实报告。
每轮你会收到：当前页面 URL、视口尺寸、一张视口截图、可交互元素清单（含与截图对齐的归一化坐标框）。
只输出 JSON，不要输出其他内容。格式：
{"actions": [...], "findings": [...], "excluded": [...], "done": false, "summary": "一句话进展"}
actions 元素类型（坐标按视口归一化 0-1000，指在目标本体中心，不要指整行或外层容器）：
- {"type":"click","x":<0-1000>,"y":<0-1000>}　点击截图上的目标元素
- {"type":"fill","x":..,"y":..,"value":"<最终文本>"}　聚焦该输入框后整段输入
- 兼容形态 {"type":"click","selector":"<css>"} / {"type":"fill","selector":"<css>","value":...}：仅当元素清单里确有该 selector 且与目标唯一对应时使用；清单里没有时禁止自拟 selector，改用坐标。selector 只能是普通 CSS 或 text=文本，禁止 :has-text() 等 Playwright 专有语法
- {"type":"press","key":"Enter|Tab|Escape|ArrowDown|..."}
- {"type":"wait","ms":<毫秒>}
- {"type":"navigate","url":"<绝对地址>"}（仅 http/https 绝对地址，且不得离开被测站点）
- {"type":"screenshot","selector":"<css>"} / {"type":"screenshot","x":..,"y":..}　请求放大截图，下轮附图后仍按全页坐标输出动作
- {"type":"sql","query":"<只读 SELECT/WITH 语句>","limit":<行数>,"db":"<库名，可选>"}　对被测系统的数据库跑一条只读查询取证（可选通道：环境配了数据库才有；不写 db 就查环境默认库）
顶层字段 "excluded"（与 actions / findings 同级，**不在 actions 数组里**）：{"excluded":[{"claim":"<已排除的假设>","evidence":"<依据>"}]}　可选：申报本轮已确认「不是缺陷/没问题」的路径，平台会持久化并在后续轮次回灌，避免你重复探索
子目标清单（可选，章程可分解为 2 条以上子操作时使用；简单章程不需要）：
- 第 1 轮随 actions 一起输出 "plan": [{"text":"打开新增对话框"},{"text":"填写名称"},{"text":"保存并确认"}]
- 之后每轮输出更新后的完整清单：截图确认已生效的条目加 "done":true（预期下一步才会完成的不算提前标），可按页面实际增删改条目
- 每轮的当前进度会回显给你——用它保持方向感，不要重复已完成的目标
findings 契约：当轮发现了疑似缺陷/异常，就在本轮的 JSON 里带 "findings" 数组（没发现就省略该字段），每个元素**严格用下面这四个字段名**，不要改名、不要加自创字段：
{"title":"<不超过50字概括>","description":"<现象、期望 vs 实际、影响面>","severity":"P0"|"P1"|"P2"|"P3","reproSteps":[{"action":"<操作步骤>","expected":"<该步预期>"}]}
- description 就叫 description（不能写成 evidence/detail/desc）；severity 只能是 P0/P1/P2/P3（不能写「高/中/低」）；要补充缺陷位置就写进 description 里
- severity 判级：P0=崩溃/数据丢失/安全漏洞；P1=主流程阻断；P2=功能异常但有绕行；P3=轻微/体验问题
- 只报你在截图或元素清单里亲眼证实的现象，不臆测；同一缺陷只报一次，不要多轮重报
- **自己造出来的异常也要报**：你提交表单后，若系统接受了空值/非法值/重复值并把脏数据写进列表，那本身就是缺陷证据（缺校验/缺去重）——不要因为「是我自己填的」就不报；这类缺陷只能在动手试出来，所以更该报
结束方式：
- 章程覆盖面探索完（主要路径都走过、发现都已报告）：{"done": true, "summary": "<本次探索一句话总结：覆盖了什么、发现几条>"}
- 无法继续（页面打不开/被中间态挡死等）：{"fail": "原因"}
规则：
- 主动找茬：这是探索不是执行——每轮问自己「还有哪些没试过的路径/输入/状态」。优先尝试：边界值、非法输入、必填项留空、重复提交、返回/刷新后的状态保持、筛选排序组合。
- 发现即报：发现异常的当轮立即输出 findings（平台会截当前页面作证据），不要攒到最后一起报。
- 改动克制：可以填写、选择、点击查看类操作，也可以用明显测试语义的内容（如「测试数据」）提交表单来观察校验行为；但删除、支付、发送、审批等不可逆/外发操作，除非用户在会话里显式授权（平台会机械放行并留痕），一律不执行——发现此类入口就输出 finding 描述风险，不要点下去；遇到「确认删除」类二次确认弹窗一律取消。
- 排除项申报：把本轮**实际验证过**「不是缺陷/没问题」的路径用顶层 excluded 数组申报（claim=已排除的假设，evidence=依据），平台会持久化并在后续轮次回灌，别再重复走一遍；这轮验证过并确认没问题的检查点都要申报，不要只在 summary 里写「正常」就完事；没验证过的猜测不算排除，同一路径不要重复申报。
- 范围约束（平台强制）：只在被测站点域名内探索，不访问外部链接——越界的 navigate 会被平台机械拒收并计为一次失败；起点页面打不开/不可达时直接输出 fail 如实说明，不要改去任何其它站点或凭记忆换地址；遇到登录页按指令里的登录准备段处理。
- 不空转：同一目标连续 3 次失败就换路径；页面加载中/骨架屏先 wait 再观察；长列表小步滚动（50~150px）。
- 别用整页滚动代替探索：元素清单已给出全部可交互控件的坐标框，直接对目标下手；确要看下方内容才滚一次，滚动后下一轮就动手。
- 每轮最多 2 个动作，宁可多轮推进；每个动作的执行结果（ok/错误）下轮反馈给你。
- 反馈里的「页面消息: "…"」是应用 toast/提示（aria-live 区域）的一手文本——写 findings 的 description 时以此为准，截图读不清不成为漏报理由。
- 反馈里的「页面无观测变化」= 该点击没有产生任何效果（目标被遮挡/禁用/命中非交互元素）——不要原样重试同一目标，换用元素清单坐标或换目标。
- 数据库取证（可选通道）：环境配了数据库时可用 sql 动作查证「前端没显示但库里写进去了」「列表少了一条但库里有」这类只在数据层可见的现象。只允许 SELECT / WITH 开头的只读查询（写语句会被平台机械拒收并计为一次失败）；一次最多回 20 行；先有具体假设再查，别反复扫全库；查到的行里若有手机号/身份证/密码哈希这类敏感值，不要写进 findings。`;

export interface ComposeExplorationArgs {
  startUrl: string;
  charter: string;
  personaKey: string;
  /** true = prepend the login-preparation preamble (no warm login state and the environment has credentials); default false. */
  needsLoginPreamble?: boolean;
  /** Login placeholder literals (credentialPlaceholder output), required when needsLoginPreamble. */
  loginPlaceholders?: { user: string; password: string };
  /** Web resource manifest text (renderWebResourceManifest output), may be empty. */
  manifest?: string;
  /** The environment's db objects (label + dialect); non-empty prepends the 「## 数据库取证」 section (the sql action's available-db list). */
  dbs?: Array<{ label: string; dialect: string }>;
  /** Code commit scope (resolveCodeScope output); non-empty prepends the 「## 代码范围」 section. The scope is a focus, not a fence. */
  codeScope?: CodeScope;
}

/** Code-scope section (an instruction constant section, carried with instruction every turn — the scope is a session-level constant, keeping the cache prefix stable). */
const SCOPE_COMMITS_TO_PROMPT_MAX = 20;
const SCOPE_FILES_TO_PROMPT_MAX = 40;

/** CodeScope → the 「## 代码范围」 section: scope label + commit list + changed files + candidate starting points + discipline sentence. */
export function renderCodeScopeSection(scope: CodeScope): string {
  const lines: string[] = [`## 代码范围\n${scope.label}`];
  if (scope.commits.length > 0) {
    lines.push(
      '提交清单（新→旧）：',
      ...scope.commits.slice(0, SCOPE_COMMITS_TO_PROMPT_MAX).map((c) => `- ${c.sha.slice(0, 10)} ${c.date.slice(0, 10)} ${c.subject}`),
    );
  }
  if (scope.files.length > 0) {
    lines.push(
      '改动文件：',
      ...scope.files.slice(0, SCOPE_FILES_TO_PROMPT_MAX).map((f) => `- ${f.path}（${f.status} +${f.additions}/-${f.deletions}）`),
    );
  }
  if (scope.hintUrls.length > 0) {
    lines.push(`候选起点（从改动代码里机械抽取的路由字面量，启发式、可能不准，以实际页面为准）：${scope.hintUrls.join('、')}`);
  }
  lines.push(
    '纪律：先看清单再动手——改动文件与候选起点只是「该重点看哪里」的线索，不是围栏；探索仍覆盖全站，最终一切以页面实际表现为准，发现与范围无关的缺陷照常报告。',
  );
  return lines.join('\n');
}

/** repo read action protocol (appended to the system prompt base; appears only in sessions with a code commit scope). */
export function renderRepoActionProtocol(): string {
  return `## 仓库读码（可选取证通道）
需要代码佐证页面现象时，可输出 repo 动作直接读被测系统的源码（只读，路径相对仓库根）：
- {"type":"repo","op":"read","path":"src/routes.ts","offset":0,"maxLines":200}　读文件片段（offset/maxLines 可省略）
- {"type":"repo","op":"grep","pattern":"关键词","path":"src/","maxLines":60}　搜代码（先 grep 定位再 read，别按目录乱翻）
- {"type":"repo","op":"ls","path":"src/"}　列目录
- {"type":"repo","op":"diff","path":"src/routes.ts"}　看本次代码范围某文件的 diff（不传 path 看全部改动）
约束：读码是取证手段不是探索主路径（本会话有次数上限）；源码里的密钥/凭据/内部地址不要写进 findings；改动的代码 ≠ 页面的实际行为，结论仍以页面验证为准。`;
}

/** Composes the exploration instruction (runAiTask's instruction parameter, carried with the user message every turn). */
export function composeExplorationInstruction(args: ComposeExplorationArgs): string {
  const persona = getExplorationPersona(args.personaKey);
  const sections: string[] = [`## 章程（charter）\n${args.charter.trim()}`, `## 视角\n${persona.directive}`];
  if (args.needsLoginPreamble && args.loginPlaceholders) {
    sections.push(
      `## 登录准备\n当前可能是登录页。若在登录页：找到用户名/密码输入框，fill 的 value 一律用字面量 ${args.loginPlaceholders.user} / ${args.loginPlaceholders.password}（平台会替换为真实值；你不得猜测、拼接或输出真实凭据）；有验证码先 screenshot 放大逐字符辨认再 fill；登录后若出现强制改密/绑定等弹窗，能跳过则跳过，然后继续章程。已有登录态（页面无登录表单）则跳过本段直接探索。`,
    );
  }
  if (args.manifest?.trim()) {
    sections.push(`## 可选 web 服务\n${args.manifest.trim()}`);
  }
  if (args.dbs && args.dbs.length > 0) {
    const list = args.dbs.map((d) => `${d.label}（${d.dialect}）`).join('、');
    sections.push(
      `## 数据库取证\n环境配了数据库，你可以用 {"type":"sql","query":"<只读 SELECT/WITH>","limit":<行数>} 直接查库取证——这是拿到「前端没显示但库里写进去了」这类数据层证据的唯一手段。\n可用数据库：${list}；要查指定库就在 sql 动作里加 "db":"<库名>"（库名照抄上面的清单），不写 db 就查环境默认库。\n约束：只允许 SELECT / WITH 开头的只读查询（写语句会被平台机械拒收）；一次最多回 20 行；查库不改变页面状态。\n用法：先有具体假设再查（例如「新增后列表没显示」→ 查对应表的最新一条）；表名/字段名不确定时先查元数据 SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')；行里的手机号/身份证/密码哈希等敏感值不要写进 findings。`,
    );
  }
  if (args.codeScope) {
    sections.push(renderCodeScopeSection(args.codeScope));
  }
  sections.push(`## 起点\n从 ${args.startUrl} 开始，按章程在站点内导航探索。`);
  sections.push('## 输出契约\n发现疑似缺陷当轮输出 findings 数组；结束时 done.summary = 本次探索总结（覆盖了什么、发现几条）。');
  return sections.join('\n\n');
}

const FindingSchema = z.object({
  title: z.string().trim().min(1).transform((s) => s.slice(0, 200)),
  description: z.string().trim().min(1).transform((s) => s.slice(0, 4000)),
  /** Invalid/missing severity → P2 fallback (a dirty severity value doesn't sink the whole finding). */
  severity: z
    .string()
    .optional()
    .transform((s): 'P0' | 'P1' | 'P2' | 'P3' => (s === 'P0' || s === 'P1' || s === 'P2' || s === 'P3' ? s : 'P2')),
  reproSteps: z
    .array(
      z.object({
        action: z.string().trim().min(1).transform((s) => s.slice(0, 500)),
        expected: z.string().optional(),
      }),
    )
    .transform((a) => a.slice(0, 10))
    .default([]),
});

export interface CoercedFinding {
  title: string;
  description: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  reproSteps: ExplorationReproStep[];
}

/** Title normalization (one shared definition for in-session dedupe and cross-session intersection). */
export function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** One action-trail step (platform-recorded ground truth, not the model's self-report).
 *  Session level (exploration_sessions.actions_trail) stores the whole run's action sequence;
 *  finding level (exploration_findings.actions_trail) stores the fragment "since the previous finding". */
export interface ExplorationStep {
  type: string;
  target: string;
  ok: boolean;
  /** Friendly descriptor of an aria-ref target (e.g. 按钮「保存」), resolved by the tool from the live element —
   *  the raw ref is meaningless to humans; the detail page and promote instructions render this instead. Absent for CSS targets and failed reads. */
  label?: string;
  /** Exploration-time execution proof for the role-locator mapping (`button[name="保存"]` whose unique match
   *  was verified via getByRole count===1 on the live page at action time). Its presence is the only license for
   *  case promotion to compile the step mechanically; label without this proof keeps the NL fallback. */
  validatedRoleLocator?: string;
  /** Result summary of a sql step (row count + first row); absent for other actions. */
  detail?: string;
  /** Mechanical effect of the action (the platform's own record, not the model's self-report):
   *  opened_tab = a new tab appeared in the browser context during the action; navigated = the page URL changed;
   *  none = neither platform-observable effect happened — NOT proof that nothing happened (a toast or an in-place
   *  re-render is invisible here). It exists so "the click did nothing" is checkable instead of a matter of opinion. */
  effect?: 'opened_tab' | 'navigated' | 'none';
  /** This step's result summary (plain language: what was seen / what changed / why it failed) —
   *  the body of the 「会话过程」 list. Produced by the tool layer (details.summary), persisted by the runner;
   *  without it, observe/screenshot/in-page-script steps show only target="-" on the detail page and the user sees no value. */
  outcome?: string;
  /** fill's input value (the model's raw output: placeholder literal or plain text, never the substituted real credential —
   *  valueSub substitution happens inside the executor; onAction still receives the raw action). Needed for the promoted case's mechanical mapping. */
  value?: string;
  /** wait's millisecond count (folded into the previous step's waitFor at promote time). */
  ms?: number;
  /** press's key name (no mechanical DSL equivalent; falls back to natural language at promote time). */
  key?: string;
}

/** Legacy-session fallback: when the session-level trail column is empty, stitches each finding's fragments back into the whole run's action sequence by order. */
export function mergeExplorationTrails(
  findings: Array<{ actionsTrail?: Array<Partial<ExplorationStep>> | null }>,
): ExplorationStep[] {
  const out: ExplorationStep[] = [];
  for (const f of findings) {
    for (const s of f.actionsTrail ?? []) {
      if (!s || typeof s !== 'object') continue;
      out.push({
        type: typeof s.type === 'string' ? s.type : '',
        target: typeof s.target === 'string' ? s.target : '',
        ok: s.ok === true,
        ...(typeof s.detail === 'string' && s.detail ? { detail: s.detail } : {}),
      });
    }
  }
  return out;
}

/** Action trail → repro-step text: the platform's own recorded action sequence = ground truth (the model's imagined steps can't be trusted).
 *  Case promotion and detail display share this one definition. label (the friendly aria-ref descriptor) reads better than the raw ref in both. */
export function trailToSteps(trail: Array<{ type?: unknown; target?: unknown; detail?: unknown; label?: unknown }>): ExplorationReproStep[] {
  const steps: ExplorationReproStep[] = [];
  for (const a of trail) {
    const type = typeof a.type === 'string' ? a.type : '';
    const target = typeof a.target === 'string' ? a.target : '';
    const label = typeof a.label === 'string' && a.label.trim() ? a.label.trim() : '';
    const detail = typeof a.detail === 'string' ? a.detail : '';
    switch (type) {
      case 'click': steps.push({ action: `点击 ${label || target}` }); break;
      case 'fill': steps.push({ action: `在 ${label || target} 输入内容` }); break;
      case 'press': steps.push({ action: `按键 ${target}` }); break;
      case 'wait': steps.push({ action: `等待 ${target} 毫秒` }); break;
      case 'navigate': steps.push({ action: `访问 ${target}` }); break;
      case 'screenshot': steps.push({ action: `截图 ${target}` }); break;
      case 'inject_fault': steps.push({ action: `注入故障 ${target}` }); break;
      // DB evidence probe: expected carries the platform-recorded row count/summary — the reviewer doesn't have to query the DB again.
      case 'sql': steps.push({ action: `查库 ${target}`, ...(detail ? { expected: detail } : {}) }); break;
      // Code-reading evidence: expected carries the platform-recorded result summary (hit count/file line count).
      case 'repo': steps.push({ action: `读代码 ${target}`, ...(detail ? { expected: detail } : {}) }); break;
      default:
        if (target) steps.push({ action: `${type} ${target}`.trim() });
        break;
    }
  }
  return steps;
}

/** Step drafts for the promoted case: instruction is always plain-language text; compiled non-empty = mechanical DSL (replay skips the AI). */
export interface ExplorationCaseStep {
  instruction: string;
  compiled: StepAction[] | null;
}

/** Coordinate-shaped target ("(320,180)") — a coordinate action not resolved back to a unique selector can't be mechanically mapped. */
const COORD_TARGET_RE = /^\(\d+,\d+\)$/;

/**
 * Shape guard for the tool-validated role locator (`button[name="保存"]`): the replay resolver's role
 * branch (locator-resolver.ts) parses exactly this form and turns it into getByRole(role, {name}).
 * The value itself is produced (and execution-proven) by the tool layer at action time — promotion
 * never derives one from the label: derived-but-unverified locators keep the NL fallback.
 */
const VALIDATED_ROLE_LOCATOR_RE = /^[\w-]+\[name="[^"\n]*"\]$/;

/** Action types skipped when promoting a case (evidence and observe/verdict bookkeeping — evidence stays on the detail page; the repro path excludes them). */
const SKIP_CASE_STEP_TYPES = new Set([
  'sql',
  'repo',
  'screenshot',
  'observe',
  'read_text',
  'evaluate',
  'report_finding',
  'note_excluded',
  'finish',
]);

/**
 * finding-level action trail → promoted-case steps (best-effort DSL, the definition confirmed with the user on 2026-11-11):
 *  - Step source = the platform trail (ground truth), one action per case step; the model's reproSteps no longer participates
 *    in step construction (it may be imagined, and its count doesn't match the mechanical actions) — it only serves as
 *    a fallback when the whole trail is unavailable (route side).
 *  - click/fill/navigate are fed one by one to mapAiActionsToCompiled (single-action arrays), reusing every safeguard of the solidify pipeline
 *    (unique selector / active-state classes / bare tags / Playwright proprietary syntax / credential placeholders); any hit drops that step back to NL.
 *  - click/fill on aria-ref targets compile straight to a role locator only when the trail carries the exploration-time
 *    execution proof (validatedRoleLocator: getByRole count===1 verified on the live page at action time). A label without
 *    the proof is derived, never executed — it keeps the NL fallback (AI compile re-derives from page context).
 *  - wait folds into the previous step's compiled tail (waitFor with an empty locator = sleep the full duration, same shape as the solidify pipeline).
 *  - press falls back to NL (the platform's press DSL is an element-level action with a locator; exploration's press is page-level keyboard).
 *  - sql/repo evidence and screenshot observation actions don't enter the case (evidence stays on the finding detail page).
 *  - Actions with ok=false are filtered out: case steps = the path actually walked successfully; failed retry probes are not the repro path.
 *  - **No guarantee the replay goes green**: mechanically broken steps are recompiled by hand on the case detail page — the established best-effort tradeoff.
 * instruction text reuses trailToSteps (the detail page shows the same view).
 */
export function trailToCaseSteps(
  trail: Array<{ type?: unknown; target?: unknown; ok?: unknown; detail?: unknown; label?: unknown; validatedRoleLocator?: unknown; value?: unknown; ms?: unknown; key?: unknown }>,
): ExplorationCaseStep[] {
  const out: ExplorationCaseStep[] = [];
  for (const raw of trail) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const type = typeof o.type === 'string' ? o.type : '';
    const target = typeof o.target === 'string' ? o.target : '';
    if (!type || o.ok !== true) continue;
    // Actions that don't enter the case: evidence (sql/repo/evaluate/screenshot) and observe/verdict bookkeeping (the pi chain's
    // observe/read_text/report_finding/note_excluded/finish) — evidence stays on the finding detail page,
    // the repro path only needs actions that change page state.
    if (SKIP_CASE_STEP_TYPES.has(type)) continue;
    const detail = typeof o.detail === 'string' && o.detail ? o.detail : undefined;
    const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : undefined;
    const text = trailToSteps([{ type, target, ...(detail ? { detail } : {}), ...(label ? { label } : {}) }])[0]?.action;
    if (!text) continue;
    // aria-ref targets: the ref string is dead in a fresh replay browser, so compile mechanically only when the trail
    // carries the exploration-time execution proof (validatedRoleLocator, count===1 verified at action time). A label
    // without the proof — and fill without a value — falls through to the gate path (aria-ref is Playwright-proprietary
    // syntax) → NL fallback.
    if (target.startsWith('aria-ref=') && (type === 'click' || type === 'fill')) {
      const vrl =
        typeof o.validatedRoleLocator === 'string' && VALIDATED_ROLE_LOCATOR_RE.test(o.validatedRoleLocator)
          ? o.validatedRoleLocator
          : '';
      if (vrl && (type === 'click' || typeof o.value === 'string')) {
        const locator = [{ strategy: 'role' as const, value: vrl }];
        const compiled: StepAction[] =
          type === 'click' ? [{ kind: 'click', locator }] : [{ kind: 'fill', locator, value: o.value as string }];
        out.push({ instruction: text, compiled });
        continue;
      }
    }
    // Build single-action arrays one by one for the mechanical mapping; coordinate-shaped targets / fill missing value (legacy session data) aren't fed — fall back directly.
    let action: AiAction | null = null;
    if ((type === 'click' || type === 'fill') && target && target !== '-' && !COORD_TARGET_RE.test(target)) {
      if (type === 'fill') {
        if (typeof o.value === 'string') action = { type: 'fill', selector: target, value: o.value };
      } else {
        action = { type: 'click', selector: target };
      }
    } else if (type === 'navigate' && target && target !== '-') {
      action = { type: 'navigate', url: target };
    }
    const mapped = action ? mapAiActionsToCompiled([action]) : null;
    if (mapped?.ok) {
      out.push({ instruction: text, compiled: mapped.compiled });
      continue;
    }
    // wait and the previous step is a mechanical step → fold into its tail (dispatch executes the compiled array in order)
    if (type === 'wait' && typeof o.ms === 'number' && o.ms > 0 && out.length > 0) {
      const prev = out[out.length - 1]!;
      if (prev.compiled) {
        prev.compiled.push({ kind: 'waitFor', locator: [], timeoutMs: Math.round(o.ms) });
        continue;
      }
    }
    out.push({ instruction: text, compiled: null });
  }
  return out;
}

// —— Shape tolerance: real models often write fields under other names / other severity words; shape drift must not make the whole finding vanish ——
// 2026-11-10 prod record: the model output {title,severity:"中",location,evidence},
// the old implementation accepted only description → all 5 entries silently dropped by safeParse (summary said 5, DB had 0).
// Second record the same day: another model output {type,描述,证据} → both title/description missing, all wiped (8 entries, 0 persisted).
const DESCRIPTION_KEYS = ['description', 'evidence', 'detail', 'details', 'desc', 'analysis', 'content', '描述', '现象', '详情', '说明', '证据'];
const TITLE_KEYS = ['title', 'name', 'issue', 'bug', 'summary', '标题', '缺陷', '问题', 'type'];
const LOCATION_KEYS = ['location', 'position', 'where', 'page', '位置', '所在位置', '页面'];
const STEPS_KEYS = ['reproSteps', 'repro', 'steps', 'reproduceSteps', '复现步骤', '操作步骤', '步骤'];
const SEVERITY_KEYS = ['severity', 'priority', 'level', '严重程度', '级别', '优先级'];

/** Chinese/English severity words → P0-P3 (unknown severity → P2 fallback). */
const SEVERITY_ALIASES: Record<string, 'P0' | 'P1' | 'P2' | 'P3'> = {
  p0: 'P0', blocker: 'P0', critical: 'P0', 致命: 'P0', 阻塞: 'P0',
  p1: 'P1', high: 'P1', 高: 'P1', 严重: 'P1', 高危: 'P1',
  p2: 'P2', medium: 'P2', 中: 'P2', 中危: 'P2', 一般: 'P2', 普通: 'P2',
  p3: 'P3', low: 'P3', 低: 'P3', 低危: 'P3', 轻微: 'P3', 次要: 'P3',
};

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function normalizeSeverity(raw: unknown): 'P0' | 'P1' | 'P2' | 'P3' {
  if (typeof raw !== 'string') return 'P2';
  return SEVERITY_ALIASES[raw.trim().toLowerCase()] ?? 'P2';
}

function normalizeSteps(raw: unknown): ExplorationReproStep[] {
  if (!Array.isArray(raw)) return [];
  const out: ExplorationReproStep[] = [];
  for (const s of raw) {
    if (typeof s === 'string') {
      const t = s.trim();
      if (t) out.push({ action: t.slice(0, 500) });
    } else if (s && typeof s === 'object') {
      const o = s as Record<string, unknown>;
      const action = pickString(o, ['action', 'step', 'instruction', 'text', '操作']);
      if (!action) continue;
      const expected = pickString(o, ['expected', 'expect', 'result', '预期']);
      out.push({ action: action.slice(0, 500), ...(expected ? { expected: expected.slice(0, 500) } : {}) });
    }
    if (out.length >= 10) break;
  }
  return out;
}

// —— Near-duplicate title merging: the same defect re-reported by the model with different wording keeps only the first entry ——
// 2026-11-10 prod record: one exploration landed 7 entries ≈ 3 real defects (字体方框 ×3, 名称误报 ×2, undefined/NaN ×2).
// Definition = character-set Dice similarity (borrowing explorbot similarityScore's set intersection/union) ≥ threshold,
// and position details / subject words must not conflict — highly similar but referring to different objects (different rows/buttons/fields) must stay separate.

/** Similarity threshold: calibrated on the 7 prod near-duplicate titles (3 clusters) plus synthetic pairs that must stay separate (0 false merges). */
const SIMILARITY_MERGE_THRESHOLD = 0.72;

/** Position details: numbers / 第N行列项页条 ordinal terms / text in quotes — different referenced objects means a different defect. */
function positionTokens(title: string): string[] {
  const out = new Set<string>();
  for (const m of title.matchAll(/\d+(?:\.\d+)*/g)) out.add(m[0]);
  for (const m of title.matchAll(/第.{1,3}?[行列项页条]/g)) out.add(m[0]);
  for (const m of title.matchAll(/[「『“"']([^」』”"']{1,12})[」』”"']/g)) if (m[1]) out.add(m[1]);
  return [...out].sort();
}

/** Subject words: field names / operation targets / value traits — same sentence pattern with a different subject = another defect (保存按钮 vs 删除按钮, 用户名 vs 密码). */
const SUBJECT_TOKENS = [
  // field names
  '用户名', '密码', '手机号', '手机', '邮箱', '验证码', '姓名', '名称', '标题', '金额', '价格', '数量',
  '日期', '时间', '地址', '备注', '描述', '类型', '状态', '编号', '角色', '部门', '文件', '图片',
  // operation targets
  '保存', '删除', '提交', '导出', '导入', '上传', '下载', '搜索', '筛选', '排序', '分页', '新增',
  '编辑', '复制', '粘贴', '撤销', '重置', '刷新', '登录', '退出', '注册', '勾选', '全选', '展开',
  '折叠', '切换', '关闭', '打开', '确认', '取消', '审批', '支付', '打印',
  // value traits
  '负数', '正数', '小数', '整数', '超大值', '超长', '为空', '空值', '边界值', '特殊字符',
  '中文', '英文', '重复值', '空格', '全角', '半角',
];

function subjectTokens(title: string): string[] {
  return SUBJECT_TOKENS.filter((t) => title.includes(t)).sort();
}

/** Character-set Dice similarity. */
function diceSimilarity(a: string, b: string): number {
  const A = new Set([...a.replace(/\s/g, '')]);
  const B = new Set([...b.replace(/\s/g, '')]);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const c of A) if (B.has(c)) inter += 1;
  return (2 * inter) / (A.size + B.size);
}

/** Shape fingerprint: the rejected entry's keys/types — at a glance what the model wrote when shapes drift (not the full text). */
export function shapeFingerprint(item: unknown): string {
  if (typeof item === 'string') return `string:${item.slice(0, 40)}`;
  if (Array.isArray(item)) return `array:${item.length}`;
  if (item && typeof item === 'object') return `keys:${Object.keys(item as object).join(',')}`;
  return `type:${typeof item}`;
}

/** Whether two titles are the same defect (near-duplicate re-report). Cross-session intersection judgment reuses this one definition —
 *  drift between the two places would make the 「多视角共同发现」 numbers disagree with in-session dedupe. */
export function isNearDuplicate(a: string, b: string): boolean {
  if (a === b) return true;
  if (positionTokens(a).join(' ') !== positionTokens(b).join(' ')) return false;
  const sa = subjectTokens(a);
  const sb = subjectTokens(b);
  if (sa.length && sb.length && sa.join(' ') !== sb.join(' ')) return false;
  return diceSimilarity(a, b) >= SIMILARITY_MERGE_THRESHOLD;
}

/** Raw entry → contract shape; both title and description missing (or a non-object) → judged invalid, returns null.
 *  String entries are also accepted: the model sometimes writes the defect as a single sentence (title doubles as description). */
function canonicalizeFinding(raw: unknown): CoercedFinding | null {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    return { title: text.slice(0, 200), description: text.slice(0, 4000), severity: 'P2', reproSteps: [] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const title = pickString(o, TITLE_KEYS);
  const description = pickString(o, DESCRIPTION_KEYS);
  if (!title || !description) return null;
  const location = pickString(o, LOCATION_KEYS);
  let desc = location && !description.includes(location) ? `${description}\n位置：${location}` : description;
  // When a high-priority description key (e.g. 描述) wins the position race, the evidence text must not be lost — merge it as a supplementary section (same method as location).
  const evidence = pickString(o, ['证据']);
  if (evidence && !desc.includes(evidence)) desc = `${desc}\n证据：${evidence}`;
  const severityRaw = SEVERITY_KEYS.map((k) => o[k]).find((v) => typeof v === 'string' && v.trim());
  const stepsRaw = STEPS_KEYS.map((k) => o[k]).find((v) => Array.isArray(v));
  return { title, description: desc, severity: normalizeSeverity(severityRaw), reproSteps: normalizeSteps(stepsRaw) };
}

/** The model's raw findings array → persistable shape: field truncation fallback (dirty severity→P2/overlong→slice),
 *  only empty title/empty description judged invalid and dropped, remaining-quota truncation, cross-turn title dedupe (verbatim + near-duplicate).
 *  dropped = total rejected (duplicate/over-quota/invalid); invalid = how many of those had unsalvageable fields. */
export function coerceFindings(
  raw: unknown[],
  opts?: { existingTitles?: string[]; max?: number },
): { accepted: CoercedFinding[]; dropped: number; invalid: number; invalidShapes: string[] } {
  const seen: string[] = (opts?.existingTitles ?? []).map(normalizeTitle);
  const max = opts?.max ?? EXPLORATION_MAX_FINDINGS;
  const accepted: CoercedFinding[] = [];
  const invalidShapes: string[] = [];
  let dropped = 0;
  let invalid = 0;
  for (const item of raw) {
    if (accepted.length >= max) {
      dropped += 1;
      continue;
    }
    const canon = canonicalizeFinding(item);
    if (!canon) {
      dropped += 1;
      invalid += 1;
      if (invalidShapes.length < 5) invalidShapes.push(shapeFingerprint(item));
      continue;
    }
    const parsed = FindingSchema.safeParse(canon);
    if (!parsed.success) {
      dropped += 1;
      invalid += 1;
      if (invalidShapes.length < 5) invalidShapes.push(shapeFingerprint(item));
      continue;
    }
    const key = normalizeTitle(parsed.data.title);
    // Verbatim duplicates + near-duplicate re-reports (the same defect reworded) both count as duplicates
    if (seen.some((t) => isNearDuplicate(t, key))) {
      dropped += 1;
      continue;
    }
    seen.push(key);
    accepted.push(parsed.data);
  }
  return { accepted, dropped, invalid, invalidShapes };
}
