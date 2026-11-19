import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const { stageList, projectGroups } = vi.hoisted(() => ({
  stageList: vi.fn(),
  projectGroups: vi.fn(),
}));
vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      assistant: { ...actual.api.assistant, stage: { ...actual.api.assistant.stage, list: stageList } },
      projects: { ...actual.api.projects, groups: projectGroups },
    },
  };
});

// jsdom has no EventSource; the panel opens an SSE stream on mount.
vi.stubGlobal(
  'EventSource',
  class {
    onmessage: ((e: { data: string }) => void) | null = null;
    close() {}
  },
);

import StagePanel from './StagePanel';
import { useSpaceEventsStore } from './spaceEventsStore';
import '../../i18n';

const store = () => useSpaceEventsStore.getState();

/** Staged case payload as returned by the backend stage list. */
function stagedCase(localId: string, platform: 'web' | 'desktop') {
  return {
    localId,
    title: `用例 ${localId}`,
    description: null,
    priority: null,
    url: null,
    steps: [],
    defaultEnvId: null,
    expectedOutcome: null,
    datasetLocalId: null,
    coverageTypes: [],
    platform,
    stagedAt: '2026-11-17T00:00:00.000Z',
  };
}

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return render(<StagePanel projectId="p1" versionId="v1" />, { wrapper });
}

beforeEach(() => {
  store().reset();
  stageList.mockReset();
  projectGroups.mockReset();
  projectGroups.mockResolvedValue([]);
});

describe('StagePanel desktop badge', () => {  it('桌面端用例显示「桌面端」徽标', async () => {
    stageList.mockResolvedValue({
      cases: [stagedCase('c-desktop', 'desktop')],
      scenarios: [],
      environments: [],
      plans: [],
      caseOps: [],
      datasets: [],
    });
    store().setCurrentThreadId('t1');

    renderPanel();

    await waitFor(() => expect(screen.getByText('用例 c-desktop')).toBeTruthy());
    expect(screen.getByText('桌面端')).toBeTruthy();
  });

  it('Web 用例不显示平台徽标', async () => {
    stageList.mockResolvedValue({
      cases: [stagedCase('c-web', 'web')],
      scenarios: [],
      environments: [],
      plans: [],
      caseOps: [],
      datasets: [],
    });
    store().setCurrentThreadId('t1');

    renderPanel();

    await waitFor(() => expect(screen.getByText('用例 c-web')).toBeTruthy());
    expect(screen.queryByText('桌面端')).toBeNull();
  });
});

describe('StagePanel 修改标签', () => {
  it('每条修改都写明改哪个用例/哪一步，并带出改动内容', async () => {
    stageList.mockResolvedValue({
      cases: [],
      scenarios: [],
      environments: [],
      plans: [],
      caseOps: [
        {
          localId: 'op-1',
          caseId: 'c1',
          op: 'insert_step',
          payload: { action: 'insert_step' },
          summary: '在「城市列表用例」步骤 #3 后插入新步骤',
          diff: 'instruction: 下拉查找常德市 → 展开区县\nassertion: 列表出现常德市\ncompiled: click',
          stagedAt: '2026-11-19T00:00:00.000Z',
        },
      ],
      datasets: [],
    });
    store().setCurrentThreadId('t1');

    renderPanel();

    // The 修改 tab is the one carrying the staged ops
    fireEvent.click(screen.getByRole('button', { name: /修改/ }));
    await waitFor(() => expect(screen.getByText('在「城市列表用例」步骤 #3 后插入新步骤')).toBeTruthy());
    // The content of the change (not just the position) is visible
    expect(screen.getByText(/下拉查找常德市/)).toBeTruthy();
    // The op code is shown as a readable label
    expect(screen.getByText('插步骤')).toBeTruthy();
  });
});
