import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { NuqsAdapter } from 'nuqs/adapters/react-router/v6';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// api mocks only the endpoints used by the list and the row inline actions (creating a session/matrix is out of scope for this suite).
const { explorationList, explorationCancel, explorationRemove, explorationRemoveBatch, explorationCreate } = vi.hoisted(() => ({
  explorationList: vi.fn(),
  explorationCancel: vi.fn(),
  explorationRemove: vi.fn(),
  explorationRemoveBatch: vi.fn(),
  explorationCreate: vi.fn(),
}));
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      explorations: {
        ...actual.api.explorations,
        list: explorationList,
        cancel: explorationCancel,
        remove: explorationRemove,
        removeBatch: explorationRemoveBatch,
        create: explorationCreate,
      },
    },
  };
});

import Explorations from './Explorations';
import '../i18n';

const base = {
  projectId: 'p1',
  versionId: 'v1',
  title: '资产页探索',
  charter: '核查资产管理页的增删是否落库',
  persona: 'qa',
  startUrl: null,
  cancelRequested: false,
  allowDestructive: false,
  allowFaultInjection: false,
  windowWidth: null,
  windowHeight: null,
  summary: null,
  error: null,
  turnsUsed: 0,
  usage: null,
  startedAt: null,
  finishedAt: null,
  createdAt: '2026-11-11T00:00:00.000Z',
  updatedAt: '2026-11-11T00:00:00.000Z',
  createdBy: { id: 'u1', username: 'admin', displayName: '管理员' },
};

function mockList(items: Array<Record<string, unknown>>) {
  explorationList.mockResolvedValue({ items, total: items.length, page: 1, limit: 20 });
}

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/p/p1/v/v1/explorations']}>
        <NuqsAdapter>
          <Routes>
            <Route path="/p/:projectId/v/:versionId/explorations" element={<Explorations />} />
          </Routes>
        </NuqsAdapter>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('探索会话列表（表格视图）', () => {
  beforeEach(() => {
    explorationList.mockReset();
    explorationCancel.mockReset();
    explorationRemove.mockReset();
    explorationRemoveBatch.mockReset();
    explorationCreate.mockReset();
    explorationCancel.mockResolvedValue({ ok: true });
    explorationRemove.mockResolvedValue({ ok: true });
    explorationRemoveBatch.mockResolvedValue({ count: 2 });
    explorationCreate.mockResolvedValue({ ...base, id: 's-new' });
  });

  it('缺陷候选列：有候选记数（>0 警示色格带 title）', async () => {
    mockList([{ ...base, id: 's1', status: 'completed', findingsCount: 3 }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    expect(screen.getByTitle('缺陷候选').textContent).toContain('3');
  });

  it('无缺陷候选 → 记 0（无 title，弱化为静音灰）', async () => {
    mockList([{ ...base, id: 's1', status: 'completed' }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    expect(screen.queryByTitle('缺陷候选')).toBeNull();
    expect(screen.getByText('0')).toBeTruthy();
  });

  it('运行中会话：给取消按钮，不给删除（执行器还在写）', async () => {
    mockList([{ ...base, id: 's1', status: 'running', findingsCount: 0 }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    expect(screen.getByLabelText('取消探索')).toBeTruthy();
    expect(screen.queryByLabelText('删除会话')).toBeNull();
    expect(screen.queryByLabelText('以此章程重跑')).toBeNull();
  });

  it('终态会话：给重跑与删除按钮', async () => {
    mockList([{ ...base, id: 's1', status: 'completed', findingsCount: 1 }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    expect(screen.getByLabelText('以此章程重跑')).toBeTruthy();
    expect(screen.getByLabelText('删除会话')).toBeTruthy();
    expect(screen.queryByLabelText('取消探索')).toBeNull();
  });

  it('点取消 → 调 cancel 接口', async () => {
    mockList([{ ...base, id: 's1', status: 'running', findingsCount: 0 }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('取消探索'));
    await waitFor(() => expect(explorationCancel).toHaveBeenCalledWith('s1'));
  });

  it('点重跑 → 以同一章程建新会话（透传人格、授权位与轮次——全参数复用）', async () => {
    mockList([
      {
        ...base,
        id: 's1',
        status: 'completed',
        findingsCount: 0,
        allowDestructive: true,
        allowFaultInjection: true,
        budgetTurns: 120,
        startUrl: 'http://localhost:4173/login',
        windowWidth: 1440,
        windowHeight: 900,
      },
    ]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('以此章程重跑'));
    await waitFor(() => expect(explorationCreate).toHaveBeenCalled());
    const arg = explorationCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.charter).toBe('核查资产管理页的增删是否落库');
    expect(arg.persona).toBe('qa');
    expect(arg.allowDestructive).toBe(true);
    expect(arg.allowFaultInjection).toBe(true);
    expect(arg.budgetTurns).toBe(120);
    expect(arg.startUrl).toBe('http://localhost:4173/login');
    expect(arg.windowWidth).toBe(1440);
    expect(arg.windowHeight).toBe(900);
  });

  it('重跑：原会话 budgetTurns=null（后端默认）→ 不传该键', async () => {
    mockList([{ ...base, id: 's1', status: 'completed', findingsCount: 0, budgetTurns: null }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('以此章程重跑'));
    await waitFor(() => expect(explorationCreate).toHaveBeenCalled());
    const arg = explorationCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect('budgetTurns' in arg).toBe(false);
  });

  it('批量删除：全选 → 工具条批量按钮 → 确认弹窗 → 调 removeBatch', async () => {
    mockList([
      { ...base, id: 's1', status: 'completed', findingsCount: 0 },
      { ...base, id: 's2', status: 'cancelled', findingsCount: 0, title: '另一场探索' },
    ]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('select all rows on this page'));
    fireEvent.click(screen.getByText('批量删除'));
    await waitFor(() => expect(screen.getByText('删除会话会一并删除其缺陷候选与证据截图，且不可恢复。共 2 个会话将被删除。')).toBeTruthy());
    expect(explorationRemoveBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除 2 个' }));
    await waitFor(() => expect(explorationRemoveBatch).toHaveBeenCalledWith(['s1', 's2']));
  });

  it('点删除 → 先弹确认，确认后才调 remove', async () => {
    mockList([{ ...base, id: 's1', status: 'completed', findingsCount: 0 }]);
    renderList();
    await waitFor(() => expect(screen.getByText('资产页探索')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('删除会话'));
    await waitFor(() =>
      expect(screen.getByText('删除会话会一并删除其缺陷候选与证据截图，且不可恢复。')).toBeTruthy(),
    );
    expect(explorationRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(explorationRemove).toHaveBeenCalledWith('s1'));
  });
});
