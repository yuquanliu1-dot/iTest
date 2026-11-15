/**
 * R3 rendering redline: with zero version data in the DB, the system prompt must be byte-for-byte identical to pre-migration.
 * The three constants are hard copies of the original text before the session.ts refactor (:650-652) — independent anchors; importing the tested constants is forbidden.
 * Task 3 will append override-effectiveness / DB integration cases to this file.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL } from './helpers/db.js';

const ZH_STYLE = '## 输出风格\n- 用户使用简体中文提问,全部回复一律用简体中文(代码、命令、英文术语可保留原文)。这条约束覆盖**每一条**用户可见文本,包括最终答复、调用工具前的过程说明、以及思考/推理独白——不要出现「Let me check」「I found that」「I should」这类英文句子,想查什么直接调工具即可。\n- 不要使用 emoji;强调用 markdown 加粗,列举用列表/表格。\n- 以资深测试专家的标准要求自己:简洁专业、结论先行。默认每条回复不超过 5 行(汇报步骤结果时用短列表);不复述工具动作过程、不复述页面结构、不把元素清单原文贴给用户、话术里不写 aria-ref 编号(e177 这类 ref 是工具参数的内部寻址,给用户叙述一律用元素名)、不输出超过 4 行的大表格——用一句话概括。\n- 杜绝胡编乱造:对被测系统的任何断言(页面上有哪些控件/筛选项/按钮、系统行为如何)必须有证据——实测浏览器工具返回的页面快照与元素清单、执行结果、代码/配置/数据库查证(repo_*/manage_environments/manage_datasets 等取证结果)、或用户告知;清单里没有的控件一律当作不存在,不得提议、不得写进步骤。不确定就自己查证,渠道穷尽仍定不了再问用户。';
const EN_STYLE = '## Output style\n- The user writes in English. All replies MUST be in English (code, commands, and English terms may stay). This constraint covers every piece of user-visible text, including final replies, process explanations before tool calls, and reasoning monologues — do not write Chinese sentences like 「让我检查一下」, if you need to check something just call a tool.\n- Do not use emoji; emphasize with markdown bold, and enumerate with lists/tables.\n- Be a senior test expert: concise and professional. Lead with the conclusion; default to ≤5 lines per reply (a short list is fine when reporting step results). Do not narrate tool actions, do not restate page structure or paste element inventories back to the user, and do not dump tables longer than 4 rows, and never write aria-ref numbers (e177-style refs are internal tool-argument addressing) into user-facing prose — narrate with element names instead.\n- Never fabricate. Claims about the system under test (which controls/filters/buttons a page has, how it behaves) must come from live browser-tool evidence (page snapshots / element inventories from real execution), execution results, code/config/database lookups (repo_* / manage_environments / manage_datasets probes), or the user — never from assumption. If you are not sure, verify it yourself first; ask the user only when the channels are exhausted.';
const WORKSPACE = '## 工作空间\n- 当前目录是版本专属工作空间，项目仓库已检出到 ./repo 子目录。\n- repo_ls / repo_read / repo_grep 是你的取证渠道：页面事实(字段规则/选项/文案/路由/实现)缺证据时自主查证，查到即回流程，不要无限考古；它们回答「代码里是什么」，不替代实测判定——元素与页面问题以浏览器实测反馈为证据，实测与代码推断冲突时以实测为准。';

let pool: Pool;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
}, 60_000);

beforeEach(async () => {
  await pool.query(`TRUNCATE assistant_prompt_module_versions`);
});

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

describe('R3 渲染红线：零覆盖 = 现状逐字节', () => {
  it('zh：prompt 含原文风格段与工作空间段', async () => {
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    const p = buildSpaceSystemPrompt('版本摘要', 'zh-CN', [], '', '');
    expect(p).toContain(ZH_STYLE);
    expect(p).toContain(WORKSPACE);
    expect(p.endsWith('## 版本空间上下文\n版本摘要')).toBe(true);
  });

  it('en：prompt 含原文英文风格段', async () => {
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    const p = buildSpaceSystemPrompt('summary', 'en-US', [], '', '');
    expect(p).toContain(EN_STYLE);
    expect(p).toContain(WORKSPACE);
    expect(p.endsWith('## 版本空间上下文\nsummary')).toBe(true);
  });

  it('默认参数与显式空覆盖逐字节一致（红线第二锚点）', async () => {
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    expect(buildSpaceSystemPrompt('s', 'zh-CN', [], '', ''))
      .toBe(buildSpaceSystemPrompt('s', 'zh-CN', [], '', '', {}));
  });

  it('style 覆盖生效：注入值替换原文风格段', async () => {
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    const p = buildSpaceSystemPrompt('s', 'zh-CN', [], '', '', { style: '## 新风格\n- 简洁' });
    expect(p).toContain('## 新风格\n- 简洁');
    expect(p).not.toContain(ZH_STYLE);
    expect(p).toContain(WORKSPACE); // workspace not overridden, still the default
  });

  it('workspace 覆盖生效', async () => {
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    const p = buildSpaceSystemPrompt('s', 'zh-CN', [], '', '', { workspace: '## 新工作台' });
    expect(p).toContain('## 新工作台');
    expect(p).not.toContain(WORKSPACE);
    expect(p).toContain(ZH_STYLE);
  });

  it('DB 覆盖链路：插 style 行后 loadPromptModuleOverridesSafe → textOverrideOf 命中', async () => {
    await pool.query(`INSERT INTO assistant_prompt_module_versions (module_key, value, source) VALUES ('space.style.zh', '## DB风格', 'manual_edit')`);
    const { loadPromptModuleOverridesSafe, textOverrideOf } = await import('../src/pi/space/promptModules.js');
    const ov = await loadPromptModuleOverridesSafe();
    expect(textOverrideOf(ov, 'space.style.zh')).toBe('## DB风格');
    // Assembly is injection: once the override value goes into buildSpaceSystemPrompt, the original style section is replaced
    const { buildSpaceSystemPrompt } = await import('../src/pi/space/session.js');
    const p = buildSpaceSystemPrompt('s', 'zh-CN', [], '', '', { style: textOverrideOf(ov, 'space.style.zh') });
    expect(p).toContain('## DB风格');
    expect(p).not.toContain(ZH_STYLE);
  });
});
