import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

describe('StagePanel desktop badge', () => {
  it('桌面端用例显示「桌面端」徽标', async () => {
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
