import { describe, it, expect } from 'vitest';
import { mapAiActionsToCompiled } from '../src/execute/aiActionMap.js';

describe('mapAiActionsToCompiled 凭据占位符', () => {
  it('带 @ref 的 fill 同样不固化（固化会把字面量冻进 compiled）', () => {
    const r = mapAiActionsToCompiled([
      { type: 'click', selector: '#submit' },
      { type: 'fill', selector: '#u', value: '__ITEST_USERNAME@backend__' },
    ]);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toMatch(/凭据占位符/);
    // The message must name the @ref attribution form -- only then do the model/user see from the reason that "this service's credential" was rejected too
    expect(r.ok === false && r.reason).toContain('@');
  });

  it('普通 fill 照常固化；watch 截图跳过不阻断', () => {
    const r = mapAiActionsToCompiled([
      { type: 'screenshot', selector: '#captcha' },
      { type: 'fill', selector: '#name', value: '张三' },
      { type: 'wait', ms: 1500 },
    ]);
    expect(r.ok).toBe(true);
    expect(r.ok && r.compiled).toEqual([
      { kind: 'fill', locator: [{ strategy: 'css', value: '#name' }], value: '张三' },
      { kind: 'waitFor', locator: [], timeoutMs: 1500 },
    ]);
    expect(r.ok && r.skippedCount).toBe(1);
  });
});

describe('mapAiActionsToCompiled :has-text 选择器', () => {
  it('尾缀 :has-text("Y")（伪类修饰目标元素本身）→ text 定位（prod228 查询按钮整步 aiTask 的映射缺口）', () => {
    const r = mapAiActionsToCompiled([{ type: 'click', selector: 'button:has-text("查询")' }]);
    expect(r).toEqual({ ok: true, skippedCount: 0, compiled: [{ kind: 'click', locator: [{ strategy: 'text', value: '查询' }] }] });
  });

  it('中段 :has-text（目标是伪类之后的元素）语义不保真 → 仍按专有语法拒绝', () => {
    const r = mapAiActionsToCompiled([{ type: 'fill', selector: 'div:has-text("x") input', value: 'v' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('Playwright 专有语法');
  });
});

describe('mapAiActionsToCompiled text= 引号形态（固化边界剥引号防线）', () => {
  it('text="常德市"（Playwright 精确匹配语法，实测时引擎自己剥引号）固化时同样剥引号 — 否则冻结后回放 getByText 视引号为字面字符恒 0 命中（SOC 日志查询用例 11 连败根因）', () => {
    const r = mapAiActionsToCompiled([{ type: 'click', selector: 'text="常德市"' }]);
    expect(r).toEqual({ ok: true, skippedCount: 0, compiled: [{ kind: 'click', locator: [{ strategy: 'text', value: '常德市' }] }] });
  });

  it('text=「导出」与 text=“用户名”（中文引号形态）同样剥引号', () => {
    const r1 = mapAiActionsToCompiled([{ type: 'click', selector: 'text=「导出」' }]);
    expect(r1.ok && r1.compiled).toEqual([{ kind: 'click', locator: [{ strategy: 'text', value: '导出' }] }]);
    const r2 = mapAiActionsToCompiled([{ type: 'fill', selector: 'text=“用户名”', value: 'v' }]);
    expect(r2.ok && r2.compiled).toEqual([{ kind: 'fill', locator: [{ strategy: 'text', value: '用户名' }], value: 'v' }]);
  });

  it('引号不在首尾（text=点击"导出"按钮）不剥，原样保留', () => {
    const r = mapAiActionsToCompiled([{ type: 'click', selector: 'text=点击"导出"按钮' }]);
    expect(r.ok && r.compiled).toEqual([{ kind: 'click', locator: [{ strategy: 'text', value: '点击"导出"按钮' }] }]);
  });
});

describe('mapAiActionsToCompiled aria-ref 选择器（探索 ref 直点泄漏防线）', () => {
  it('click/fill 带 aria-ref（ref 绑定探索页面实例的快照存储，回放环境永远解析不到）→ 按专有语法拒绝固化', () => {
    for (const action of [
      { type: 'click' as const, selector: 'aria-ref=e12' },
      { type: 'click' as const, selector: 'aria-ref=f2e47' },
      { type: 'fill' as const, selector: 'aria-ref=e32', value: '普通文本' },
    ]) {
      const r = mapAiActionsToCompiled([action]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain('Playwright 专有语法');
    }
  });
});

describe('mapAiActionsToCompiled 裸标签门（第二道防线）', () => {
  it('click/fill 纯裸标签（无 #.[: 特异性）→ 特异性不足拒绝固化', () => {
    const c = mapAiActionsToCompiled([{ type: 'click', selector: 'span' }]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toContain('特异性不足');
    const f = mapAiActionsToCompiled([{ type: 'fill', selector: 'textarea', value: 'v' }]);
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.reason).toContain('特异性不足');
  });

  it('带特异性 selector 照常固化（类名/属性不受裸标签门影响）', () => {
    const r = mapAiActionsToCompiled([{ type: 'click', selector: 'button.el-button' }]);
    expect(r).toEqual({ ok: true, skippedCount: 0, compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: 'button.el-button' }] }] });
  });
});

describe('mapAiActionsToCompiled 激活态选择器门（第二道防线）', () => {
  it('click/fill 命中激活态 class（router-link-active/is-active）→ 拒绝固化（回放时激活态可能不存在）', () => {
    // Regression motive: 2026-10-28 prod228 live record -- "enter XX menu" got solidified as
    // a.router-link-exact-active.router-link-active; on replay via deep link the class doesn't exist and must break.
    const c = mapAiActionsToCompiled([{ type: 'click', selector: 'a.router-link-exact-active.router-link-active' }]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toContain('激活态');
    const c2 = mapAiActionsToCompiled([{ type: 'click', selector: 'li.is-active > a' }]);
    expect(c2.ok).toBe(false);
    if (!c2.ok) expect(c2.reason).toContain('激活态');
    const f = mapAiActionsToCompiled([{ type: 'fill', selector: 'input.is-active', value: 'v' }]);
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.reason).toContain('激活态');
  });

  it('普通类名含 active 子串不受误伤（如 btn-active-confirm / inactive）', () => {
    const r = mapAiActionsToCompiled([{ type: 'click', selector: 'button.tab-item.inactive' }]);
    expect(r.ok).toBe(true);
    const r2 = mapAiActionsToCompiled([{ type: 'click', selector: '#menu-active-panel' }]);
    expect(r2.ok).toBe(true);
  });
});

describe('mapAiActionsToCompiled 坐标动作（未解析回 selector）', () => {
  it('click/fill 无 selector（坐标未解析回稳定选择器）→ 整步保守保持 aiTask', () => {
    const r = mapAiActionsToCompiled([
      { type: 'click', x: 500, y: 400 },
      { type: 'fill', x: 200, y: 100, value: 'v' },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('未解析回稳定选择器');
  });

  it('坐标动作解析回 selector 后（onAction 已回填）照常固化', () => {
    const r = mapAiActionsToCompiled([
      { type: 'click', selector: '#hit' },
      { type: 'fill', selector: '#name', value: '分类A' },
    ]);
    expect(r.ok).toBe(true);
  });
});

describe('mapAiActionsToCompiled 取证动作（探索会话专用）', () => {
  it('sql 动作无对应机械 DSL → 整步保持 aiTask（不静默跳过）', () => {
    const r = mapAiActionsToCompiled([
      { type: 'click', selector: '#submit' },
      { type: 'sql', query: 'SELECT id FROM assets' },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('数据库取证动作');
  });
});
