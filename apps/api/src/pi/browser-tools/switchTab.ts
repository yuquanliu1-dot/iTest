/**
 * switch_tab (exploration chain): the model moves the whole tool set to another tab.
 *
 * Why it exists: the SUT's click handlers may open a new tab (window.open / target=_blank / ctrl+click).
 * Without a way to follow the tab, the model sees a byte-identical page and concludes "the click did nothing" —
 * a false-positive defect (prod228 2026-12-01, SOC 大屏「通报总数」). The channel itself lives in tabs.ts;
 * this tool is the model's handle on it.
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { toolErr, toolOk } from './result.js';
import type { ToolDeps } from './observe.js';

export function createSwitchTabTool(deps: ToolDeps) {
  return defineTool({
    name: 'switch_tab',
    label: 'switch_tab',
    description:
      '切换到另一个标签页。index 取自 observe 反馈里的「标签页」清单（0 起，0 = 初始页）。切换后所有工具都作用于新标签页，先 observe 看新标签页的内容。',
    promptGuidelines: [
      '点击后当前页面毫无变化时，先看 observe 的标签页清单与最近动作的「效果」列——平台会机械记录该动作是否开出了新标签页或发生了跳转；开出了新标签页就用 switch_tab 切过去看，不要据此判定「点了没反应」',
    ],
    parameters: Type.Object({ index: Type.Number({ description: '标签页编号（0 起）' }) }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const tabs = deps.tabs;
      if (!tabs) {
        return toolErr('本会话未启用标签页通道', 'switch_tab: error 当前会话没有标签页通道，无法切换标签页。');
      }
      const index = Math.trunc(Number(params.index));
      const r = tabs.switchTo(index);
      if (!r.ok) {
        return toolErr(r.message, `switch_tab ${index}: error ${r.message}。用 observe 的标签页清单核对编号。`);
      }
      return toolOk(r.message, `switch_tab ${index}: ok（${r.message}）。先 observe 查看新标签页的内容。`);
    },
  });
}
