import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { envList } = vi.hoisted(() => ({ envList: vi.fn() }));
vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: { ...actual.api, environments: { ...actual.api.environments, list: envList } },
  };
});

import MobileRecorder from './MobileRecorder';
import '../../i18n';

const env = {
  id: 'env-1',
  projectId: 'p1',
  name: '默认环境',
  isDefault: true,
  objects: [
    {
      id: 'o1',
      environmentId: 'env-1',
      objectType: 'mobile' as const,
      label: 'ios-sim',
      payload: { os: 'ios' },
      hasSecret: false,
      isDefault: false,
      createdAt: '',
      updatedAt: '',
    },
  ],
  createdAt: '',
  updatedBy: undefined,
};

function renderRecorder() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MobileRecorder caseId="c1" projectId="p1" defaultTargetRef="ios-sim" onClose={() => {}} />
    </QueryClientProvider>,
  );
}

describe('MobileRecorder 设备快照真实性', () => {
  beforeEach(() => {
    envList.mockResolvedValue([env]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('未启动会话：不渲染任何占位节点（旧的假树已删除）', async () => {
    renderRecorder();
    await waitFor(() => expect(screen.getByText(/ios-sim/)).toBeTruthy());
    // The old placeholder tree carried these two nodes; a step built from them points at nothing on the device.
    expect(screen.queryByText('登录')).toBeNull();
    expect(screen.queryByText('用户名')).toBeNull();
    expect(screen.queryByText('#login_button')).toBeNull();
    // Only the toolbar buttons (start / finish / close) — the old mock tree added two tappable node buttons.
    expect(screen.getAllByRole('button')).toHaveLength(3);
    // Nothing is connected yet → "no nodes" is the truthful statement.
    expect(screen.getByText('无节点')).toBeTruthy();
  });

  it('会话已启动但快照未到达：显示「快照未到达」，仍无可点击节点', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ sessionId: 's1', viewerUrl: 'http://127.0.0.1/viewer', wsToken: 'tok' }),
    })));
    renderRecorder();
    await waitFor(() => expect(screen.getByText(/ios-sim/)).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /启动/ }));
    });

    // "no nodes" here would claim the device answered with an empty tree — it never answered.
    await waitFor(() => expect(screen.getByText(/快照未到达/)).toBeTruthy());
    expect(screen.queryByText('无节点')).toBeNull();
    expect(screen.queryByText('登录')).toBeNull();
    // No node button exists → no step can be recorded from a node the device never reported.
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });
});
