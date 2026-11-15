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
