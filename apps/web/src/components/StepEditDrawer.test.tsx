import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// api is not hit during a plain click-step render, but child editors import it — mock with the real module spread.
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, api: { ...actual.api } };
});

import StepEditDrawer from './StepEditDrawer';
import type { StepClip } from '../stores/stepClipboard';
import '../i18n';

/** Regression motive (parity batch review 2026-11-15): both DrawerForm save branches used to build a fresh
 *  {action, source, instruction, compiled} literal with no assertion — since PUT /steps is full-replace
 *  (absent assertion → null), editing any step in the drawer silently wiped an AI-staged step assertion. */
const assertion = { kind: 'assertText', locator: [], target: 'page', match: 'contains', equals: '提示成功' };

function renderDrawer(clip: StepClip, mode: 'edit' | 'create' = 'edit') {
  const onSave = vi.fn();
  render(
    <MemoryRouter>
      <StepEditDrawer initial={clip} mode={mode} onSave={onSave} onClose={() => {}} />
    </MemoryRouter>,
  );
  return { onSave };
}

describe('StepEditDrawer assertion passthrough', () => {
  it('edit mode: saving an existing step keeps the clip assertion in the onSave payload', async () => {
    const { onSave } = renderDrawer({
      action: { kind: 'click', locator: [{ strategy: 'css', value: '#del' }] },
      source: 'agent',
      instruction: '点击删除',
      compiled: [{ kind: 'click', locator: [{ strategy: 'css', value: '#del' }] }],
      assertion,
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0].assertion).toEqual(assertion);
    expect(onSave.mock.calls[0]![0].compiled).toEqual([{ kind: 'click', locator: [{ strategy: 'css', value: '#del' }] }]);
  });

  it('create-mode placeholder save (empty locator) also carries assertion', async () => {
    const { onSave } = renderDrawer({
      action: { kind: 'click', locator: [] },
      source: 'agent',
      instruction: '占位步骤',
      compiled: [],
      assertion,
    }, 'create');
    fireEvent.click(screen.getByRole('button', { name: '添加步骤' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0].assertion).toEqual(assertion);
    expect(onSave.mock.calls[0]![0].compiled).toEqual([]);
  });
});

/** runCommand form: the saved action must carry the command text, the ssh ref, the timeout, the assertion and the saveAs block. */
describe('StepEditDrawer runCommand', () => {
  it('编辑命令、保存变量与断言后，onSave 拿到完整映射', () => {
    const { onSave } = renderDrawer({
      action: { kind: 'runCommand', sshRef: '', command: 'echo hi', timeoutMs: 15000 },
      source: 'manual',
      instruction: '在主机上跑一条命令',
      compiled: [{ kind: 'runCommand', sshRef: '', command: 'echo hi', timeoutMs: 15000 }],
    });

    fireEvent.change(screen.getByPlaceholderText('tail -n 200 /var/log/app.log | grep -i timeout'), {
      target: { value: 'tail -n 200 /var/log/app.log' },
    });
    fireEvent.change(screen.getByPlaceholderText('变量名'), { target: { value: 'logText' } });
    fireEvent.change(screen.getByPlaceholderText('正则（留空取整段输出）'), { target: { value: 'timeout' } });
    fireEvent.click(screen.getByRole('button', { name: '+ 附加断言' }));
    fireEvent.change(screen.getByPlaceholderText('期望文本'), { target: { value: 'timeout' } });

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0].action).toMatchObject({
      kind: 'runCommand',
      command: 'tail -n 200 /var/log/app.log',
      timeoutMs: 15000,
      saveAs: { varName: 'logText', from: 'stdout', pattern: 'timeout', group: 1 },
      assertion: { match: 'contains', expected: 'timeout' },
    });
  });

  it('留空的断言与变量名不会写进 action', () => {
    const { onSave } = renderDrawer({
      action: { kind: 'runCommand', command: 'echo hi', timeoutMs: 15000 },
      source: 'manual',
      instruction: '',
      compiled: [{ kind: 'runCommand', command: 'echo hi', timeoutMs: 15000 }],
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const action = onSave.mock.calls[0]![0].action as Record<string, unknown>;
    expect(action.command).toBe('echo hi');
    expect(action.assertion).toBeUndefined();
    expect(action.saveAs).toBeUndefined();
    expect(action.sshRef).toBeUndefined();
  });
});
