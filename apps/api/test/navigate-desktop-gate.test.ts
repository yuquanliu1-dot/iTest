import { describe, it, expect } from 'vitest';
import { createNavigateTool } from '../src/pi/browser-tools/browser.js';
import type { ToolDeps } from '../src/pi/browser-tools/observe.js';

/** navigate is the only tool with no desktop semantics: attached to an Electron window there is
 *  nothing to navigate — the app's current state is the starting point (DesktopEngine convention). */
describe('navigate desktop gate', () => {
  const textOf = (r: unknown) =>
    (r as { content?: Array<{ type: string; text: string }> }).content?.map((c) => c.text).join('') ?? '';

  it('deps.desktop=true → navigate 拒收并指引改用 observe', async () => {
    const tool = createNavigateTool({ desktop: true } as unknown as ToolDeps);
    const r = await tool.execute('c1', { url: 'https://sut.example.com/app' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('桌面实测通道不支持 navigate');
    expect(textOf(r)).toContain('observe');
  });

  it('deps.desktop 未置位 → 原逻辑不变（非法 URL 仍报格式错，且先于 desktop 闸）', async () => {
    const tool = createNavigateTool({ desktop: false, scopeOrigins: [] } as unknown as ToolDeps);
    const r = await tool.execute('c1', { url: 'not-a-url' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('http/https');
  });
});
