/**
 * Browser action tools (pi chain): navigate / click / fill / press / select / scroll / back / wait.
 *
 * Gate porting (semantics verbatim-identical to legacy aiTask; implementation in execute/gates.ts):
 * - Scope gate: the navigate origin whitelist = the start origin only, deliberately excluding the environment
 *   loginUrl origin — proven on prod 2026-11-10: adding it to the whitelist reopens the "navigate to the real
 *   system + log in with real credentials + write data" path. Start origin unparseable → whitelist is an empty
 *   array = all navigate rejected (conservative closure).
 * - Destructive gate: judged before click by the clicked element's visible text (text+placeholder+value+selector
 *   concatenated; when the element cannot be read, the selector string still participates). Default reject; the
 *   allow_destructive explicit switch is the only authorization source — charter wording is not authorization.
 *   Secondary confirm dialogs: Playwright auto-dismisses when no dialog listener is registered — deliberately
 *   registering no dialog listener keeps this default (a native confirm can never be "confirmed").
 * - Credential substitution: fill placeholders (sentinel/brace forms) are replaced with real values inside the
 *   tool; the action trail's value is always the pre-substitution literal (trailStepOf reads the tool input's
 *   original value). EnvMissing/SecretMissing are terminal errors: the tool does not throw (iron law) — it goes
 *   through the onFatal callback so the runner terminates the session; retrying would only burn turns.
 * - Brittle-selector gate: XPath/positional chains rejected up front (screenshot/read_text follow the same rule).
 *
 * Iron law (shared across the pi tool layer): tools never throw; all executionMode:'sequential' (evidence-frame race defense).
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { isOpenDropdownFilter } from '../../execute/dropdownFilter.js';
import { brittleSelectorReason, destructiveActionReason, scopeViolationReason } from '../../execute/gates.js';
import { emitAction } from '../../execute/liveView.js';
import { toolErr, toolOk, type ActionEffect } from './result.js';
import type { ToolDeps } from './observe.js';

/** Brief settle after an action (same params as legacy settleAfterAction): let navigation/re-render land before the next action. */
async function settleAfterAction(page: ToolDeps['page']): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => undefined);
  await page.waitForTimeout(150);
}

/** Target box for the live-view action trace (lazy: resolved only when someone is watching the stream). */
function traceBoxOf(page: ToolDeps['page'], target: string) {
  return (): Promise<{ x: number; y: number; width: number; height: number } | null> =>
    page.locator(target).first().boundingBox().catch(() => null);
}

/** Outcome of one action: its mechanical effect + the note about tabs it opened. */
interface ActionOutcome {
  effect: ActionEffect;
  /** Model-facing note (empty when nothing tab-related happened). */
  note: string;
}

/**
 * Runs one action and records what it actually did (the platform's ground truth).
 *
 * Why this exists (prod228 2026-12-01): the SUT opened a new tab on click while the current page stayed
 * byte-identical — the model read the unchanged page as "the click did nothing" and reported a false-positive
 * defect. The platform sees the new page in the context, so the platform says so: the action's effect is
 * 'opened_tab' and the model is told to switch to the new tab instead of concluding "no response".
 *
 * 'none' means only "no tab, no navigation" — not proof that nothing happened (a toast or an in-place
 * re-render is invisible to this check).
 */
async function runAction(deps: ToolDeps, fn: () => Promise<void>): Promise<ActionOutcome> {
  const w = beginAction(deps);
  await fn();
  return endAction(deps, w);
}

/** The measurement window of one action (when it started, how many tabs existed, the URL before it). */
interface ActionWindow {
  t0: number;
  baseline: number;
  beforeUrl: string;
}

/** Opens an action's measurement window (before the interaction). */
function beginAction(deps: ToolDeps): ActionWindow {
  return { t0: Date.now(), baseline: deps.tabs?.openedCount() ?? 0, beforeUrl: deps.page.url() };
}

/** Closes the window: what the action actually did (tab opened / navigation / nothing platform-observable). */
async function endAction(deps: ToolDeps, w: ActionWindow): Promise<ActionOutcome> {
  await deps.tabs?.waitForOpened(250, w.baseline);
  const t1 = Date.now();
  const opened = deps.tabs?.takeOpenedBetween(w.t0, t1) ?? [];
  if (opened.length > 0) {
    const listed = opened.map((p) => `#${deps.tabs!.indexOf(p)} ${p.url()}`);
    return {
      effect: 'opened_tab',
      note: `（本次操作新开了 ${opened.length} 个标签页：${listed.join('、')}——用 switch_tab 切过去查看，不要据此判定「点了没反应」）`,
    };
  }
  return { effect: deps.page.url() !== w.beforeUrl ? 'navigated' : 'none', note: '' };
}

/** Diagnosis for a click Playwright refused with「Element is outside of the viewport」.
 *
 *  Why (prod228 2026-12-02 态势感知 big screen): the layout is wider than the 1280×800 viewport and the page
 *  never scrolls it into view (fixed big-screen layout), so `.text` elements resolve to x≈-1103 — Playwright
 *  cannot click them. The raw error told the model nothing; it answered with `.text:visible` (Playwright's
 *  `:visible` only means "has a box", not "on screen" — still x≈-1103) and then positional chains, burning turns.
 *  Report where the target actually is and what a reachable alternative looks like. */
async function offViewportHint(page: ToolDeps['page'], target: string): Promise<string> {
  const vp = page.viewportSize();
  const box = await page.locator(target).first().boundingBox().catch(() => null);
  const where = [
    box ? `目标框 x=${Math.round(box.x)} y=${Math.round(box.y)} w=${Math.round(box.width)} h=${Math.round(box.height)}` : '',
    vp ? `视口 ${vp.width}x${vp.height}` : '',
  ].filter(Boolean).join('，');
  const prefix = where ? `。诊断：${where}——` : '。诊断：';
  return `${prefix}目标在可视区外，且页面没有把它滚进视野（页面比视口宽/高且不可滚动，或目标位于固定定位层）。:visible 只表示「元素有尺寸」，不代表在屏幕内。请改用元素清单/可点击元素清单里视口内的目标（或滚动、切换标签页后重试）；若该入口只在更宽的窗口下可见，如实说明它在当前视口不可达。`;
}

/** Brittle-selector unified rejection text (click/fill/screenshot/read_text share the same wording). */
function brittleReject(tool: string, sel: string, reason: string): string {
  return `${tool} ${sel}: error 脆弱 selector 被拒（${reason}）。改用元素清单里给出的 selector。`;
}

/** Tag → Chinese role word for the friendly target label (unmapped tags fall back to the tag name itself). */
const ROLE_ZH: Record<string, string> = {
  button: '按钮',
  a: '链接',
  input: '输入框',
  textarea: '文本域',
  select: '下拉框',
};

/** Element info read inside the page (one evaluate roundtrip). Shared by the click destructive-gate read
 * (gateText/value) and the friendly-label builder (text/ariaLabel/labelText/placeholder/inputType). */
interface ElementInfo {
  tag: string;
  inputType?: string;
  /** Gate judgment text: textContent (includes hidden text), 80 chars. */
  gateText?: string;
  /** Visible-ish text for the accessible-name approximation: innerText || textContent, 30 chars. */
  text?: string;
  ariaLabel?: string;
  /** Associated <label for=id> / wrapping <label> text — the real accessible-name source for form controls. */
  labelText?: string;
  placeholder?: string;
}

function readElementInfo() {
  return (el: Element) => {
    const id = el.id ? CSS.escape(el.id) : '';
    const labelEl = id ? el.ownerDocument.querySelector(`label[for="${id}"]`) : null;
    return {
      tag: el.tagName.toLowerCase(),
      inputType: (el as HTMLInputElement).type ?? '',
      gateText: (el.textContent ?? '').trim().slice(0, 80),
      text: ((el as HTMLElement).innerText || el.textContent || '').trim().slice(0, 30),
      ariaLabel: el.getAttribute('aria-label') ?? '',
      labelText: ((labelEl as HTMLElement | null)?.innerText ?? (el.closest('label') as HTMLElement | null)?.innerText ?? '')
        .trim()
        .slice(0, 30),
      placeholder: el.getAttribute('placeholder') ?? '',
      value: (el as HTMLInputElement).value?.slice(0, 80) ?? '',
    };
  };
}

/** Role word: checkbox/radio read their implicit role from the input type; other tags use ROLE_ZH or the tag itself. */
function roleWordOf(info: ElementInfo): string {
  if (info.tag === 'input') {
    if (info.inputType === 'checkbox') return '复选框';
    if (info.inputType === 'radio') return '单选框';
    return '输入框';
  }
  return ROLE_ZH[info.tag] ?? info.tag;
}

/** Accessible-name approximation: aria-label > <label> > text > placeholder. select and checkbox/radio never fall
 * back to text (select.innerText is concatenated option noise; checkboxes have none) — a bare role word means
 * "no trustworthy name", which keeps the promotion-side role-locator mapping from compiling a garbage name. */
function accessibleNameOf(info: ElementInfo): string {
  const base = info.ariaLabel || info.labelText || '';
  if (info.tag === 'select') return base;
  if (info.tag === 'input' && (info.inputType === 'checkbox' || info.inputType === 'radio')) return base;
  if (info.tag === 'input' || info.tag === 'textarea') return base || info.placeholder || '';
  return base || info.text || '';
}

/** 按钮「保存」 shape used by the trail display and (promotion-side) the role-locator mapping. */
function labelFromElementInfo(info: ElementInfo): string {
  const word = roleWordOf(info);
  const name = accessibleNameOf(info);
  return name ? `${word}「${name}」` : word;
}

/**
 * Chinese role word → playwright role, for building the role-locator value (`button[name="保存"]`)
 * that case promotion compiles and the replay resolver parses (locator-resolver.ts role branch).
 * Words outside this map (bare tag names like svg/div) have no trustworthy replayable role.
 */
const ARIA_WORD_TO_ROLE: Record<string, string> = {
  按钮: 'button',
  链接: 'link',
  输入框: 'textbox',
  文本域: 'textbox',
  下拉框: 'combobox',
  复选框: 'checkbox',
  单选框: 'radio',
};

/** ElementInfo → role-locator ingredients. Quotes/newlines in the name are rejected: `"` would end the
 * replay resolver's name-capture regex early (parsed name ≠ validated name → the proof would not transfer). */
function roleLocatorInfoOf(info: ElementInfo): { role: string; name: string } | null {
  const role = ARIA_WORD_TO_ROLE[roleWordOf(info)];
  const name = accessibleNameOf(info);
  if (!role || !name || /["\n]/.test(name)) return null;
  return { role, name };
}

/**
 * Exploration-time execution proof for the role-locator mapping: after reading the element, resolve
 * `getByRole(role, { name })` on the live page — the exact call shape the replay resolver uses
 * (substring + case-insensitive, no exact option) — and require a unique match (count === 1).
 * When it passes, the recorded value is known to resolve to exactly one element on a page of this
 * shape, which is what lets promotion compile the step mechanically instead of falling back to NL.
 * Frame-scoped refs (`f1e32`) are skipped: getByRole on the page object only sees the main frame,
 * so a "unique match" there proves nothing about the frame the ref actually pointed into.
 */
async function validatedRoleLocatorOf(page: ToolDeps['page'], target: string, info: ElementInfo): Promise<string | undefined> {
  if (!/^aria-ref=/.test(target) || /^aria-ref=f\d/.test(target)) return undefined;
  const loc = roleLocatorInfoOf(info);
  if (!loc) return undefined;
  try {
    if ((await page.getByRole(loc.role as never, { name: loc.name }).count()) !== 1) return undefined;
    return `${loc.role}[name="${loc.name}"]`;
  } catch {
    return undefined;
  }
}

/**
 * Friendly descriptor + validated role locator for an aria-ref target, read from the live element.
 * A raw ref like aria-ref=f16e5 means nothing to a human reading the session trail; the label goes
 * into the tool result details (targetLabel) and the runner lifts it into the trail step, while the
 * validated locator (when count===1 on the live page) rides along as validatedRoleLocator — the
 * promotion-side mechanical-compile proof. CSS-selector targets already read fine as-is — only refs
 * get the lookup. Read failure (stale ref before the action even runs) returns an empty meta and the
 * trail keeps showing the raw ref.
 */
async function ariaRefMeta(page: ToolDeps['page'], target: string): Promise<{ label?: string; validatedRoleLocator?: string }> {
  if (!/^aria-ref=/.test(target)) return {};
  try {
    const info = await page.locator(target).first().evaluate(readElementInfo());
    return {
      label: labelFromElementInfo(info),
      validatedRoleLocator: await validatedRoleLocatorOf(page, target, info),
    };
  } catch {
    return {};
  }
}

/** Human-readable descriptor of a target for the live-view action trace: the target only — never a typed value. */
async function traceLabelOf(page: ToolDeps['page'], target: string): Promise<string | undefined> {
  try {
    const info = await page.locator(target).first().evaluate(readElementInfo());
    return labelFromElementInfo(info);
  } catch {
    return undefined;
  }
}

export function createNavigateTool(deps: ToolDeps) {
  return defineTool({
    name: 'navigate',
    label: 'navigate',
    description: '导航到指定 URL。仅接受 http/https 绝对地址，且不得离开被测站点的起点域名——越界会被平台拒收。',
    promptGuidelines: ['起点页面打不开时如实结束并说明，不要改去任何其它站点或凭记忆换地址'],
    parameters: Type.Object({ url: Type.String({ description: '绝对地址，如 https://host/path' }) }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      if (deps.desktop) {
        return toolErr(
          '桌面实测通道不支持 navigate',
          'navigate: error 桌面实测通道不支持 navigate——已附着在桌面应用的现有窗口上，应用当前状态即起点。用 observe 看当前界面元素再操作。',
        );
      }
      const url = params.url.trim();
      if (!/^https?:\/\//.test(url)) {
        return toolErr('导航地址非法（只接受 http/https 绝对地址）', `navigate ${url}: error 仅接受 http/https 绝对地址。`);
      }
      const reason = scopeViolationReason(url, deps.scopeOrigins);
      if (reason) {
        return toolErr(
          `越界被拒：${reason}`,
          `navigate ${url}: error 探索范围被拒（${reason}）。只能在起点站点的域名内探索；若起点页面打不开，如实结束并说明，不要改去其它站点。`,
        );
      }
      try {
        const { effect, note } = await runAction(deps, async () => {
          // Live-view action trace: the viewer's overlay shows where the automation is going.
          await emitAction(deps.page, 'navigate', url.slice(0, 80));
          await deps.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          // Aligned with legacy init-goto: wait for SPA hydrate; a 5s fallback so long-lived-connection pages do not block.
          await deps.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
        });
        return toolOk(
          `已打开 ${deps.page.url()}`,
          `navigate ${url}: ok（当前 URL：${deps.page.url()}）${note}。下一步调用 observe 获取页面截图与元素清单。`,
          undefined,
          undefined,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `打开失败：${msg.slice(0, 120)}`,
          `navigate ${url}: error ${msg.slice(0, 200)}。起点页面打不开/不可达时如实结束并说明，不要改去其它站点。`,
        );
      }
    },
  });
}

export function createClickTool(deps: ToolDeps) {
  return defineTool({
    name: 'click',
    label: 'click',
    description: '点击页面元素。target 用元素清单里的 selector，或最近一次 observe 语义树里的 ref（写成 aria-ref=e12）。不要自造 XPath/位置链，会被拒收。',
    promptGuidelines: [
      '点击前确认目标在最近一次 observe 的元素清单里；点击后必先 observe 确认页面变化再决策',
      '元素有尺寸（:visible）不等于在屏幕内：反馈提示「目标在可视区外」时换视口内的目标，不要加 :visible 或位置链重试',
      '被平台判为破坏性/不可逆的入口会被拒收——不要重试或改写措辞绕过，改为 report_finding 描述该入口的风险',
    ],
    parameters: Type.Object({ target: Type.String({ description: '目标元素 CSS selector（取自元素清单）' }) }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const target = params.target.trim();
      const brittle = brittleSelectorReason(target);
      if (brittle) {
        return toolErr(`脆弱 selector 被拒（${brittle}）`, brittleReject('click', target, brittle));
      }
      // Destructive gate: visible-text judgment (text+placeholder+value+selector concatenated; when the element
      // cannot be read, the selector string still participates — same rule as legacy). An unreadable judgment does not misfire (passes).
      // The same read also yields the friendly target label for aria-ref targets (zero extra roundtrip).
      let targetText = '';
      let label: string | undefined;
      let validatedRoleLocator: string | undefined;
      // Live-view action-trace label: the target's human-readable descriptor (any target, not just aria-ref).
      let traceLabel: string | undefined;
      try {
        const info = await deps.page.locator(target).first().evaluate(readElementInfo());
        targetText = [info?.gateText ?? info?.text, info?.placeholder, info?.value, target].filter(Boolean).join(' ');
        traceLabel = labelFromElementInfo(info);
        if (/^aria-ref=/.test(target)) {
          label = labelFromElementInfo(info);
          validatedRoleLocator = await validatedRoleLocatorOf(deps.page, target, info);
        }
      } catch {
        targetText = target;
      }
      const reason = destructiveActionReason(targetText);
      if (reason && deps.allowDestructive !== true) {
        return toolErr(
          `破坏性操作被拒（${reason}）`,
          `click ${targetText.slice(0, 60)}: error 该目标被平台判为破坏性/不可逆操作（${reason}），已机械拒收。不要重试或改写措辞绕过；改为 report_finding 描述该入口的风险与缺失的确认机制。`,
          label,
          validatedRoleLocator,
        );
      }
      try {
        const { effect, note } = await runAction(deps, async () => {
          // Live-view action trace: the viewer's overlay draws the cursor / ripple on the clicked target.
          await emitAction(deps.page, 'click', traceLabel, traceBoxOf(deps.page, target));
          await deps.page.locator(target).first().click({ timeout: 5000, force: true });
          await settleAfterAction(deps.page);
        });
        return toolOk(
          `已点击，当前页面 ${deps.page.url()}`,
          `click ${target}: ok（当前 URL：${deps.page.url()}）${note}。先 observe 确认页面变化。`,
          label,
          validatedRoleLocator,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Off-viewport failures get a locational diagnosis instead of the generic「先 observe」line — observing
        // will show the same page and the same off-screen target, so that guidance only wastes another turn.
        const offViewport = /outside of the viewport/i.test(msg);
        return toolErr(
          offViewport ? '点击失败：目标在可视区外' : `点击失败：${msg.slice(0, 120)}`,
          offViewport
            ? `click ${target}: error ${msg.slice(0, 160)}${await offViewportHint(deps.page, target)}`
            : `click ${target}: error ${msg.slice(0, 200)}。先 observe 核对当前页面（弹窗/跳转/加载中都会让目标消失）。`,
          label,
          validatedRoleLocator,
        );
      }
    },
  });
}

export function createFillTool(deps: ToolDeps) {
  return defineTool({
    name: 'fill',
    label: 'fill',
    description: '向输入框填入文本。登录凭据必须用平台给定的占位符字面量（平台替换为真实值），绝不要猜测或输出真实凭据。',
    promptGuidelines: ['填写后先确认返回的实际值与目标一致再继续；远程搜索下拉（已展开的过滤框）平台会自动跳过失焦'],
    parameters: Type.Object({
      target: Type.String({ description: '目标输入框 CSS selector（取自元素清单）或 aria-ref=eN（取自最近一次 observe 语义树）' }),
      value: Type.String({ description: '要填入的文本（凭据用占位符字面量）' }),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const target = params.target.trim();
      const rawValue = params.value;
      const brittle = brittleSelectorReason(target);
      if (brittle) {
        return toolErr(`脆弱 selector 被拒（${brittle}）`, brittleReject('fill', target, brittle));
      }
      let realValue = rawValue;
      try {
        realValue = deps.valueSub ? deps.valueSub(rawValue) : rawValue;
      } catch (e) {
        // Missing credentials is an environment-level hard error (EnvMissing/SecretMissing; actionable configuration
        // guidance is in the message): feeding it back would only make the model idle-burn turns swapping selectors —
        // terminate the session (onFatal); the error line is still returned as usual here.
        const err = e instanceof Error ? e : new Error(String(e));
        deps.onFatal?.(err);
        return toolErr(`凭据缺失：${err.message.slice(0, 120)}`, `fill ${target}: error ${err.message}`);
      }
      const substituted = realValue !== rawValue;
      // Friendly label + validated role locator for aria-ref targets (one lookup, before the fill; CSS selectors read fine as-is).
      const meta = await ariaRefMeta(deps.page, target);
      const label = meta.label;
      const validatedRoleLocator = meta.validatedRoleLocator;
      // Live-view action-trace label: the target's descriptor only — the typed value (raw or substituted) never enters the payload.
      const traceLabel = await traceLabelOf(deps.page, target);
      try {
        const loc = deps.page.locator(target).first();
        const win = beginAction(deps);
        await emitAction(deps.page, 'fill', traceLabel, traceBoxOf(deps.page, target));
        await loc.fill('', { timeout: 5000 });
        await loc.pressSequentially(realValue, { delay: 20 });
        // Read back BEFORE blur: this is the authoritative "did typing land" signal. Components that clear on focus
        // loss (remote-search dropdowns, some custom widgets) wipe the value on blur, so reading after the Tab below
        // would falsely look empty even though the text was typed correctly.
        const actual = await loc.inputValue({ timeout: 3000 }).catch(() => '');
        // An expanded dropdown's filter input must not blur: blur clears the query word and closes the candidate
        // panel (fatal to remote-search dropdowns). Judged after typing — only then may the panel be open (legacy order).
        const keepOpen = await isOpenDropdownFilter(loc);
        let blurCleared = false;
        if (!keepOpen && actual === realValue) {
          // React controlled forms often only commit state / trigger validation on blur.
          await deps.page.keyboard.press('Tab').catch(() => undefined);
          await deps.page.waitForTimeout(80);
          // A field that emptied on blur is blur-clearing: refocus and retype so the typed state survives for the
          // next step (e.g. clicking a candidate), and never report the wipe as a failure — typing did succeed.
          const afterBlur = await loc.inputValue({ timeout: 3000 }).catch(() => actual);
          if (afterBlur !== realValue) {
            await loc.focus({ timeout: 3000 }).catch(() => undefined);
            await loc.pressSequentially(realValue, { delay: 20 }).catch(() => undefined);
            blurCleared = true;
          }
        } else if (!keepOpen) {
          // Typing did not land cleanly; still blur so the component's own validation can surface (legacy behavior).
          await deps.page.keyboard.press('Tab').catch(() => undefined);
          await deps.page.waitForTimeout(80);
        }
        if (actual !== realValue) {
          const tail = substituted
            ? `实际值与目标不一致（实际值长度 ${actual.length}）。`
            : `实际值 "${actual.slice(0, 80)}" 与目标 "${rawValue.slice(0, 80)}" 不一致。`;
          return toolErr(
            '回读值与目标不一致',
            `fill ${target}: ${tail}先 observe 核对目标框是否正确，必要时换 selector 重填。`,
            label,
            validatedRoleLocator,
          );
        }
        await settleAfterAction(deps.page);
        const note = blurCleared ? '（该控件失焦会清空，已重新聚焦填入并保持焦点）' : '';
        const { effect, note: effectNote } = await endAction(deps, win);
        return toolOk(
          substituted ? '已填入（占位符已替换）' : '已填入',
          `fill ${target}: ok（已填入${substituted ? '（占位符已替换）' : ''}）${note}${effectNote}。`,
          label,
          validatedRoleLocator,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `填写失败：${msg.slice(0, 120)}`,
          `fill ${target}: error ${msg.slice(0, 200)}。先 observe 核对当前页面与元素清单。`,
          label,
          validatedRoleLocator,
        );
      }
    },
  });
}

export function createPressTool(deps: ToolDeps) {
  return defineTool({
    name: 'press',
    label: 'press',
    description: '按下键盘键（页面级）：Enter 提交、Escape 关弹窗、Tab 切焦点等。键名用 Playwright 键名（Enter/Escape/Tab/ArrowDown...）。本工具只按键名，不能输入文字——输入文本（含中文）请用 fill。',
    promptGuidelines: ['press 只接受键名（Enter/Tab/Escape...），不能用来输入文字或中文——要往输入框填内容一律用 fill。'],
    parameters: Type.Object({ key: Type.String({ description: '键名，如 Enter、Escape、ArrowDown' }) }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const key = params.key.trim().slice(0, 30);
      try {
        const { effect, note } = await runAction(deps, async () => {
          // Live-view action trace: a page-level key press has no target box, only the key name.
          await emitAction(deps.page, 'press', key);
          await deps.page.keyboard.press(key as never);
          await settleAfterAction(deps.page);
        });
        return toolOk(
          `已按键 ${key}，当前页面 ${deps.page.url()}`,
          `press ${key}: ok（当前 URL：${deps.page.url()}）${note}。Enter/Escape 常触发提交或关弹窗，先 observe。`,
          undefined,
          undefined,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `按键失败：${msg.slice(0, 120)}`,
          `press ${key}: error ${msg.slice(0, 200)}（键名需是 Playwright 键名）。`,
        );
      }
    },
  });
}

export function createSelectTool(deps: ToolDeps) {
  return defineTool({
    name: 'select',
    label: 'select',
    description: '在原生 <select> 下拉框中按可见文本或 value 选中一项。组件库自绘下拉（Element UI/Ant Design）不支持本工具——用 click 展开后再 click 选项。',
    parameters: Type.Object({
      target: Type.String({ description: '<select> 元素 CSS selector（取自元素清单）或 aria-ref=eN（取自最近一次 observe 语义树）' }),
      value: Type.String({ description: '要选中的选项文本或 value' }),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const target = params.target.trim();
      const value = params.value;
      const brittle = brittleSelectorReason(target);
      if (brittle) {
        return { content: [{ type: 'text', text: brittleReject('select', target, brittle) }], details: undefined, isError: true };
      }
      const loc = deps.page.locator(target).first();
      try {
        const info = await loc.evaluate(readElementInfo());
        const label: string | undefined = /^aria-ref=/.test(target) ? labelFromElementInfo(info) : undefined;
        // Live-view action-trace label: the target's descriptor (the chosen option stays in the picture, not in the payload).
        const traceLabel = labelFromElementInfo(info);
        if (info.tag !== 'select') {
          return toolErr(
            `目标不是原生 <select>（是 ${info.tag}）`,
            `select ${target}: error 目标不是原生 <select>（是 ${info.tag}）。组件库自绘下拉请用 click 展开、再 click 点选选项。`,
            label,
          );
        }
        // Try selecting by value first; on failure fall back to visible text (what the model gives is usually UI copy).
        const win = beginAction(deps);
        try {
          await emitAction(deps.page, 'select', traceLabel, traceBoxOf(deps.page, target));
          await loc.selectOption(value, { timeout: 3000 });
        } catch {
          await loc.selectOption({ label: value }, { timeout: 3000 });
        }
        await settleAfterAction(deps.page);
        const { effect, note } = await endAction(deps, win);
        return toolOk(
          `已选「${value.slice(0, 40)}」`,
          `select ${target}: ok（已选「${value.slice(0, 60)}」）${note}。先 observe 确认联动结果。`,
          label,
          undefined,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `选择失败：${msg.slice(0, 120)}`,
          `select ${target}: error ${msg.slice(0, 200)}。确认目标在元素清单里，且选项文本/value 存在于该下拉。`,
        );
      }
    },
  });
}

export function createScrollTool(deps: ToolDeps) {
  return defineTool({
    name: 'scroll',
    label: 'scroll',
    description: '小步滚动页面（50~150px）。用于把视口外但页内有目标滚进元素清单——不要用滚动代替探索整页。',
    parameters: Type.Object({
      direction: Type.Union([Type.Literal('up'), Type.Literal('down')], { description: '滚动方向' }),
      amount: Type.Optional(Type.Number({ description: '像素数，缺省 120（50~150）' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const amount = Math.min(150, Math.max(50, Math.round(params.amount ?? 120)));
      const dy = params.direction === 'up' ? -amount : amount;
      try {
        // Live-view action trace: a scroll has no target point — the direction and distance are what the viewer needs.
        await emitAction(deps.page, 'scroll', `${params.direction === 'up' ? '向上' : '向下'} ${amount}px`);
        await deps.page.mouse.wheel(0, dy);
        await deps.page.waitForTimeout(200);
        return toolOk(
          `已滚动 ${params.direction} ${amount}px`,
          `scroll ${params.direction} ${amount}px: ok。视口变了，元素清单需重新 observe 获取。`,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(`滚动失败：${msg.slice(0, 120)}`, `scroll: error ${msg.slice(0, 200)}`);
      }
    },
  });
}

export function createBackTool(deps: ToolDeps) {
  return defineTool({
    name: 'back',
    label: 'back',
    description: '浏览器后退（回到上一页）。',
    parameters: Type.Object({}),
    executionMode: 'sequential',
    execute: async () => {
      try {
        const { effect, note } = await runAction(deps, async () => {
          // Live-view action trace: back has no target and no label — the kind alone tells the viewer what happened.
          await emitAction(deps.page, 'back', undefined);
          await deps.page.goBack({ timeout: 10_000 }).catch(() => undefined);
          await settleAfterAction(deps.page);
        });
        return toolOk(
          `已后退，当前页面 ${deps.page.url()}`,
          `back: ok（当前 URL：${deps.page.url()}）${note}。先 observe 重新获取页面状态。`,
          undefined,
          undefined,
          effect,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(`后退失败：${msg.slice(0, 120)}`, `back: error ${msg.slice(0, 200)}`);
      }
    },
  });
}

export function createWaitTool(deps: ToolDeps) {
  return defineTool({
    name: 'wait',
    label: 'wait',
    description: '等待：传 ms 睡指定时长（≤5000ms）；传 selector 等该元素可见（≤5000ms）。页面加载中/骨架屏时先等待再 observe。',
    parameters: Type.Object({
      ms: Type.Optional(Type.Number({ description: '等待毫秒数（100~5000）' })),
      selector: Type.Optional(Type.String({ description: '等该元素变为可见（取自元素清单，或 aria-ref=eN 取自最近一次 observe 语义树）' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const sel = params.selector?.trim();
      try {
        if (sel) {
          const brittle = brittleSelectorReason(sel);
          if (brittle) {
            return toolErr(`脆弱 selector 被拒（${brittle}）`, brittleReject('wait', sel, brittle));
          }
          await deps.page.locator(sel).first().waitFor({ state: 'visible', timeout: 5000 });
          // Label read only after the wait succeeded: the point of wait is that the element may not exist yet —
          // reading before would stall the label lookup instead of waiting for the element. (No role-locator
          // validation here: wait is bookkeeping, not a promotion-relevant action.)
          const { label } = await ariaRefMeta(deps.page, sel);
          return toolOk(`元素已可见：${sel}`, `wait ${sel}: ok（元素已可见）。`, label);
        }
        const ms = Math.min(5000, Math.max(100, Math.round(params.ms ?? 1000)));
        await deps.page.waitForTimeout(ms);
        return toolOk(`已等待 ${ms}ms`, `wait ${ms}ms: ok。时间到，先 observe 获取最新页面状态。`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `等待失败：${msg.slice(0, 120)}`,
          `wait: error ${msg.slice(0, 200)}。元素迟迟不出现就先 observe 看当前实际页面。`,
        );
      }
    },
  });
}
