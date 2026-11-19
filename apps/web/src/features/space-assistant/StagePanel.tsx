import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeApiError } from '../../i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type StageDoc, type StageSaveBody } from '../../api/client';
import Button from '../../components/ui/Button';
import CollapsiblePanel from '../../components/ui/CollapsiblePanel';
import Icon from '../../components/Icon';
import PriorityBadge from '../../components/ui/PriorityBadge';
import { useUIStore } from '../../stores/ui';
import { stepKindLabel } from '../../lib/format';
import { stepSummary } from '../../lib/stepSummary';
import SaveDialog from './SaveDialog';
import {
  useSpaceEventsStore,
  type StageKind,
  type StagedItem,
} from './spaceEventsStore';

type Tab = Exclude<StageKind, 'group'>;

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'case', label: 'assistant:kind.case' },
  { key: 'case_op', label: 'assistant:kind.caseOp' },
  { key: 'scenario', label: 'assistant:kind.scenario' },
  { key: 'environment', label: 'assistant:kind.environment' },
  { key: 'plan', label: 'assistant:kind.plan' },
  { key: 'dataset', label: 'assistant:kind.dataset' },
];

/** Readable label for the modification kind (the raw op code stays as the tooltip). */
const OP_LABEL: Record<StageDoc['caseOps'][number]['op'], string> = {
  update_case: 'assistant:stage.op.updateCase',
  delete_case: 'assistant:stage.op.deleteCase',
  move_case: 'assistant:stage.op.moveCase',
  update_step: 'assistant:stage.op.updateStep',
  insert_step: 'assistant:stage.op.insertStep',
  delete_step: 'assistant:stage.op.deleteStep',
  move_step: 'assistant:stage.op.moveStep',
};

const KIND_LABEL: Record<Tab, string> = {
  case: 'assistant:kind.case',
  case_op: 'assistant:kind.caseOp',
  scenario: 'assistant:kind.scenario',
  environment: 'assistant:kind.environment',
  plan: 'assistant:kind.plan',
  dataset: 'assistant:kind.dataset',
};

interface Props {
  projectId: string;
  versionId: string;
}

/** Split stagedByThread's Map<localId, StagedItem> into lists for the six tabs. */
function partition(staged: Map<string, StagedItem> | undefined): Record<Tab, StagedItem[]> {
  const out: Record<Tab, StagedItem[]> = { case: [], case_op: [], scenario: [], environment: [], plan: [], dataset: [] };
  if (!staged) return out;
  for (const item of staged.values()) out[item.kind as Tab].push(item);
  return out;
}

/** Step rendering for case rows (collapsed). */
function CaseSteps({ steps }: { steps: StageDoc['cases'][number]['steps'] }) {
  const { t } = useTranslation();
  if (!steps.length) return null;
  return (
    <details className="mt-1">
      <summary
        className="cursor-pointer select-none"
        style={{ color: 'var(--muted-foreground)', fontSize: 11 }}
      >
        {t('assistant:stage.stepsCount', { count: steps.length })}
      </summary>
      <ol className="mt-1 ml-4 list-decimal">
        {steps.map((s, i) => (
          <li key={i} className="mb-1">
            <div>{s.action}</div>
            {s.assertion && (
              <div className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
                {t('assistant:stage.assertion', { text: s.assertion })}
              </div>
            )}
            <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted-foreground)' }}>
              {t('assistant:stage.compiledLabel')}
              {s.compiled == null ? (
                <span style={{ color: '#92400e' }}>{t('assistant:stage.uncompiledWarning')}</span>
              ) : (
                <ol className="ml-4 list-decimal">
                  {s.compiled.map((sub, j) => (
                    <li key={j}>
                      <span style={{ color: 'var(--primary)' }}>{t(stepKindLabel((sub as { kind?: string }).kind ?? ''))}</span>{' '}
                      {stepSummary({ compiled: [sub] }, t)}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** Fetch stage list + subscribe to SSE stage events. SSE updates the store immediately; list is fetched on mount and on SSE stage events. */
function useStageDoc(threadId: string): { refetch: () => void } {
  const qc = useQueryClient();
  const ingest = useSpaceEventsStore((s) => s.ingest);
  const q = useQuery({
    queryKey: ['stage-doc', threadId],
    queryFn: async () => {
      const doc = await api.assistant.stage.list(threadId);
      useSpaceEventsStore.getState().setStaged(threadId, doc);
      return doc;
    },
    enabled: !!threadId,
    staleTime: 5_000,
  });
  useEffect(() => {
    if (!threadId) return;
    const es = new EventSource(`/api/assistant/threads/${threadId}/events?snapshot=false`);
    es.onmessage = (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (payload?.type === 'stage') {
          ingest(payload);
          // On SSE stage event, re-fetch the list once to cover staged objects possibly missing from the store
          void qc.invalidateQueries({ queryKey: ['stage-doc', threadId] });
        }
      } catch {
        /* ignore */
      }
    };
    return () => es.close();
  }, [threadId, ingest, qc]);
  return { refetch: q.refetch };
}

/** Staged panel: Tabs + per-row checkboxes + "Save selected" button. SSE updates live + one list fetch on mount as fallback. */
export default function StagePanel({ projectId, versionId }: Props) {
  const { t } = useTranslation();
  void versionId; // unused for now; kept as a jump parameter for future "open in case library" etc.
  const qc = useQueryClient();
  // threadId is stored in spaceEventsStore, written on SpaceWorkspace mount; subscribing to the same state avoids the timing race of window globals
  const activeThreadId = useSpaceEventsStore((s) => s.threadId);
  const stagedByThread = useSpaceEventsStore((s) =>
    activeThreadId ? s.stagedByThread.get(activeThreadId) : undefined,
  );
  const selection = useSpaceEventsStore((s) =>
    activeThreadId ? s.stagedSelection.get(activeThreadId) : undefined,
  );
  const toggle = useSpaceEventsStore((s) => s.toggleStaged);
  const selectAll = useSpaceEventsStore((s) => s.selectAllStaged);
  const removeStaged = useSpaceEventsStore((s) => s.removeStagedLocal);

  const partitioned = useMemo(() => partition(stagedByThread), [stagedByThread]);
  const total = useMemo(
    () =>
      partitioned.case.length +
      partitioned.case_op.length +
      partitioned.scenario.length +
      partitioned.environment.length +
      partitioned.plan.length +
      partitioned.dataset.length,
    [partitioned],
  );

  const { refetch } = useStageDoc(activeThreadId);

  const [tab, setTab] = useState<Tab>('case');
  const [saveOpen, setSaveOpen] = useState(false);
  const toast = useUIStore((s) => s.showToast);

  const tabItems = partitioned[tab];
  const tabAllSelected = tabItems.length > 0 && tabItems.every((x) => selection?.has(`${tab}:${x.localId}`));

  // case/plan need a group selected; environment/scenario don't
  const groupsQ = useQuery({
    queryKey: ['project', projectId, 'groups'],
    queryFn: () => api.projects.groups(projectId),
    enabled: !!projectId,
  });

  const saveMut = useMutation({
    mutationFn: (body: StageSaveBody) => api.assistant.stage.save(activeThreadId, body),
    onSuccess: (res) => {
      const totalSaved =
        (res.savedCases ?? 0) +
        (res.savedCaseOps ?? 0) +
        (res.savedScenarios ?? 0) +
        (res.savedEnvironments ?? 0) +
        (res.savedPlans ?? 0) +
        (res.savedDatasets ?? 0);
      toast(t('assistant:stage.savedCount', { count: totalSaved }), 'success');
      // Sync-clear the local view (the SSE remove event will refresh again as a fallback)
      removeStaged(activeThreadId, 'case', partitioned.case.map((x) => x.localId));
      removeStaged(activeThreadId, 'case_op', partitioned.case_op.map((x) => x.localId));
      removeStaged(activeThreadId, 'scenario', partitioned.scenario.map((x) => x.localId));
      removeStaged(activeThreadId, 'environment', partitioned.environment.map((x) => x.localId));
      removeStaged(activeThreadId, 'plan', partitioned.plan.map((x) => x.localId));
      removeStaged(activeThreadId, 'dataset', partitioned.dataset.map((x) => x.localId));
      setSaveOpen(false);
      void refetch();
      // Keep data fresh when the user jumps back to CaseDetail (modification-type persistence affects specific cases)
      qc.invalidateQueries({ queryKey: ['cases'] });
      // Dataset management page/binding dropdowns need fresh data
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
    onError: (e: Error) => toast(localizeApiError(e) || t('assistant:stage.saveFailed'), 'error'),
  });

  const renderCaseRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['cases'][number];
    const key = `case:${it.localId}`;
    const checked = !!selection?.has(key);
    const boundDataset = p.datasetLocalId
      ? (partitioned.dataset.find(
          (d) => (d.payload as StageDoc['datasets'][number]).localId === p.datasetLocalId,
        )?.payload as StageDoc['datasets'][number] | undefined)
      : undefined;
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'case', it.localId)}
        />
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold">{p.title}</span>
            {p.priority && <PriorityBadge priority={p.priority} />}
            {p.platform === 'desktop' && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                style={{ border: '1px solid var(--primary)', color: 'var(--primary)', background: 'var(--popover)' }}
              >
                {t('cases:platformDesktop')}
              </span>
            )}
          </div>
          {p.description && (
            <div style={{ color: 'var(--muted-foreground)' }}>{p.description}</div>
          )}
          {p.url && (
            <div className="text-[11px] break-all" style={{ color: 'var(--muted-foreground)' }}>{p.url}</div>
          )}
          {p.coverageTypes?.length ? (
            <div className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
              {t('assistant:stage.coverage', {
                items: p.coverageTypes.map((k) => t(`groups:coverage.${k}`)).join(t('assistant:stage.coverageJoin')),
              })}
            </div>
          ) : null}
          {p.datasetLocalId && (
            <div className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
              {boundDataset ? t('assistant:stage.datasetBound', { name: boundDataset.name }) : t('assistant:stage.datasetMissing')}
            </div>
          )}
          <CaseSteps steps={p.steps} />
        </div>
      </label>
    );
  };

  const renderScenarioRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['scenarios'][number];
    const key = `scenario:${it.localId}`;
    const checked = !!selection?.has(key);
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'scenario', it.localId)}
        />
        <div className="flex-1">
          <div className="font-semibold">{p.title}</div>
          {p.description && <div style={{ color: 'var(--muted-foreground)' }}>{p.description}</div>}
        </div>
      </label>
    );
  };

  const renderEnvRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['environments'][number];
    const key = `environment:${it.localId}`;
    const checked = !!selection?.has(key);
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'environment', it.localId)}
        />
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <span className="font-semibold">{p.name}</span>
            {p.baseUrl && (
              <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{p.baseUrl}</span>
            )}
          </div>
          {p.objects.length > 0 && (
            <div className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
              {t('assistant:stage.envObjects', { count: p.objects.length })}
            </div>
          )}
        </div>
      </label>
    );
  };

  const renderPlanRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['plans'][number];
    const key = `plan:${it.localId}`;
    const checked = !!selection?.has(key);
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'plan', it.localId)}
        />
        <div className="flex-1">
          <div className="font-semibold">{p.name}</div>
          <div className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
            {t('assistant:stage.planCases', { count: p.caseLocalIds.length })}
          </div>
        </div>
      </label>
    );
  };

  const renderDatasetRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['datasets'][number];
    const key = `dataset:${it.localId}`;
    const checked = !!selection?.has(key);
    const disabledCount = p.rows.filter((r) => r.disabled).length;
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'dataset', it.localId)}
        />
        <div className="flex-1 min-w-0">
          <div className="font-semibold">{p.name}</div>
          {p.description && (
            <div style={{ color: 'var(--muted-foreground)' }}>{p.description}</div>
          )}
          <div className="flex flex-wrap items-center gap-1 mt-1">
            {p.columns.map((c) => (
              <span
                key={c.name}
                className="text-[10px] px-1 rounded"
                style={{
                  color: 'var(--muted-foreground)',
                  border: '1px solid var(--border)',
                  background: 'var(--popover)',
                }}
                title={c.sensitive ? t('assistant:stage.sensitiveTitle') : undefined}
              >
                {`{{${c.name}}}`}
                {c.sensitive ? ' 🔒' : ''}
              </span>
            ))}
          </div>
          {p.rows.length > 0 && (
            <details className="mt-1">
              <summary
                className="cursor-pointer select-none"
                style={{ color: 'var(--muted-foreground)', fontSize: 11 }}
              >
                {t('assistant:stage.rows', {
                  count: p.rows.length,
                  disabledSuffix: disabledCount > 0 ? t('assistant:stage.rowsDisabled', { count: disabledCount }) : '',
                })}
              </summary>
              <div className="mt-1 overflow-x-auto">
                <table className="text-[11px] whitespace-nowrap" style={{ borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      {p.columns.map((c) => (
                        <th key={c.name} style={{ border: '1px solid var(--border)', padding: '2px 6px', textAlign: 'left' }}>
                          {c.name}
                          {c.sensitive ? ' 🔒' : ''}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.rows.map((r, i) => (
                      <tr key={i} style={{ opacity: r.disabled ? 0.5 : 1 }}>
                        {p.columns.map((c) => (
                          <td key={c.name} style={{ border: '1px solid var(--border)', padding: '2px 6px' }}>
                            {r.cells[c.name] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>
      </label>
    );
  };

  const renderCaseOpRow = (it: StagedItem) => {
    const p = it.payload as StageDoc['caseOps'][number];
    const key = `case_op:${it.localId}`;
    const checked = !!selection?.has(key);
    const destructive = p.op === 'delete_case' || p.op === 'delete_step';
    return (
      <label key={it.localId} className="flex items-start gap-2 text-[12px] cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={() => toggle(activeThreadId, 'case_op', it.localId)}
        />
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <span
              className="font-semibold"
              style={{ color: destructive ? 'var(--destructive, #b91c1c)' : 'inherit' }}
            >
              {p.summary}
            </span>
            <span
              className="text-[10px] px-1 rounded"
              title={p.op}
              style={{
                color: 'var(--muted-foreground)',
                border: '1px solid var(--border)',
                background: 'var(--popover)',
              }}
            >
              {t(OP_LABEL[p.op])}
            </span>
          </div>
          {p.diff && (
            <pre
              className="mt-1 text-[11px] whitespace-pre-wrap"
              style={{ color: 'var(--muted-foreground)' }}
            >
              {p.diff}
            </pre>
          )}
        </div>
      </label>
    );
  };

  const renderTab = () => {
    if (tabItems.length === 0) {
      return (
        <div className="text-[12px] text-center py-6" style={{ color: 'var(--muted-foreground)' }}>
          {t('assistant:stage.emptyList')}
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2">
        {tab === 'case' && tabItems.map(renderCaseRow)}
        {tab === 'case_op' && tabItems.map(renderCaseOpRow)}
        {tab === 'scenario' && tabItems.map(renderScenarioRow)}
        {tab === 'environment' && tabItems.map(renderEnvRow)}
        {tab === 'plan' && tabItems.map(renderPlanRow)}
        {tab === 'dataset' && tabItems.map(renderDatasetRow)}
      </div>
    );
  };

  const selectedTotal = selection?.size ?? 0;

  return (
    <CollapsiblePanel title={t('assistant:stage.panelTitle', { count: total })} defaultOpen divider={false}>
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex items-center gap-1 px-3 py-2 shrink-0" style={{ borderBottom: '1px solid var(--border)' }}>
        {TABS.map((tabItem) => {
          const count = partitioned[tabItem.key].length;
          const active = tab === tabItem.key;
          return (
            <button
              key={tabItem.key}
              type="button"
              onClick={() => setTab(tabItem.key)}
              className={`btn-tint rounded px-2 py-1 text-[12px] ${active ? 'btn-sel' : ''}`}
              style={{
                // Brighten tabs with staged items (not muted), paired with the count badge for at-a-glance visibility; the active state is still led by btn-sel
                color: active ? 'var(--primary)' : count > 0 ? 'var(--foreground)' : 'var(--muted-foreground)',
                fontWeight: active ? 600 : 400,
              }}
              aria-current={active}
            >
              {t(tabItem.label)}
              {count > 0 ? (
                <span className="ml-1 inline-flex items-center rounded-full bg-primary/10 px-1.5 py-[1px] text-[10px] font-semibold leading-none text-primary">
                  {count}
                </span>
              ) : (
                <span className="ml-1">({count})</span>
              )}
            </button>
          );
        })}
        {tabItems.length > 0 && (
          <button
            type="button"
            className="btn-tint ml-auto text-[11px] rounded px-1 hover:underline underline-offset-2"
            style={{ color: 'var(--muted-foreground)' }}
            onClick={() => selectAll(activeThreadId, tab, !tabAllSelected)}
          >
            {tabAllSelected ? t('assistant:stage.deselectAll') : t('assistant:stage.selectAll')}
          </button>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        {total === 0 ? (
          <div className="flex-1 flex items-center justify-center min-h-[120px]">
            <p className="text-[12px] text-center" style={{ color: 'var(--muted-foreground)' }}>
              {t('assistant:stage.emptyHint')}
            </p>
          </div>
        ) : (
          renderTab()
        )}
      </div>
      {total > 0 && (
        <div
          className="flex items-center gap-2 px-4 py-2.5 shrink-0"
          style={{ borderTop: '1px solid var(--border)' }}
        >
          <span className="text-[12px]" style={{ color: 'var(--muted-foreground)' }}>
            {t('plans:selectedCount', { count: selectedTotal })}
          </span>
          <div className="flex-1" />
          <Button
            size="sm"
            disabled={selectedTotal === 0 || saveMut.isPending}
            onClick={() => setSaveOpen(true)}
          >
            <Icon name="save" size={12} />
            {saveMut.isPending ? t('common:saving') : t('assistant:stage.saveSelected')}
          </Button>
        </div>
      )}
      <SaveDialog
        open={saveOpen}
        onOpenChange={setSaveOpen}
        groups={groupsQ.data ?? []}
        saving={saveMut.isPending}
        partitioned={partitioned}
        selection={selection ?? new Set<string>()}
        onSave={(groupId) => {
          const body: StageSaveBody = {
            cases: partitioned.case
              .filter((x) => selection?.has(`case:${x.localId}`))
              .map((x) => ({ localId: x.localId, groupId })),
            caseOps: partitioned.case_op
              .filter((x) => selection?.has(`case_op:${x.localId}`))
              .map((x) => ({ localId: x.localId })),
            scenarios: partitioned.scenario
              .filter((x) => selection?.has(`scenario:${x.localId}`))
              .map((x) => ({ localId: x.localId })),
            environments: partitioned.environment
              .filter((x) => selection?.has(`environment:${x.localId}`))
              .map((x) => ({ localId: x.localId })),
            plans: partitioned.plan
              .filter((x) => selection?.has(`plan:${x.localId}`))
              .map((x) => ({ localId: x.localId })),
            datasets: partitioned.dataset
              .filter((x) => selection?.has(`dataset:${x.localId}`))
              .map((x) => ({ localId: x.localId })),
          };
          saveMut.mutate(body);
        }}
        kindLabel={t(KIND_LABEL[tab])}
      />
      </div>
    </CollapsiblePanel>
  );
}
