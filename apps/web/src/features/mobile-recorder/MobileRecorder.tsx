import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeApiError } from '../../i18n';
import { useQuery } from '@tanstack/react-query';
import { api, type Environment } from '../../api/client';
import { useUIStore } from '../../stores/ui';
import { type StepClip } from '../../stores/stepClipboard';
import Button from '../../components/ui/Button';
import Icon from '../../components/Icon';

interface AccessibilityNode {
  accessibilityId?: string;
  label?: string;
  role?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  text?: string;
}

/** One selectable mobile device: an environment mobile object (label is the reference key; os feeds the option text). */
interface MobileTarget {
  label: string;
  os: string;
}

export interface MobileRecorderProps {
  caseId: string;
  /** The case's bound mobile device (environment object label); preselects the dropdown. */
  defaultTargetRef?: string;
  /** The case's bound environment id; absent → the project's default environment. */
  environmentId?: string;
  /** The projectId currently selected by the user in ProjectsHome (used for environments.list). The caller fetches it from the store. */
  projectId: string;
  onClose: () => void;
}

/** Mobile recording UI (placeholder implementation):
 *  - Top toolbar: mobile device dropdown + start/finish/close buttons
 *  - Center: iframe embedding viewerUrl (placeholder text; viewerUrl is currently provided by the backend API)
 *  - Right: accessibility tree list — populated only by a real device snapshot; no placeholder nodes are shown
 *  - Tapping a node → pushes a step to onRecordedSteps; the caller writes it into case.steps
 *
 * The backend REST/WS protocol will be wired through the environment mobile-object flow once that commit lands;
 * this component only handles "presentation + event flow" and doesn't talk to the protocol directly. */
export default function MobileRecorder({ caseId, defaultTargetRef, environmentId, projectId, onClose }: MobileRecorderProps) {
  const toast = useUIStore((s) => s.showToast);
  const { t } = useTranslation();
  const [targetRef, setTargetRef] = useState<string | undefined>(defaultTargetRef);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  /** The device accessibility snapshot: null = no snapshot has arrived yet, [] = the device reported an empty tree.
   *  The two are different facts and must not collapse into one: "no nodes" claims the device answered with nothing. */
  const [snapshot, setSnapshot] = useState<AccessibilityNode[] | null>(null);
  const [recordedSteps, setRecordedSteps] = useState<StepClip[]>([]);

  const { data: environments } = useQuery({
    queryKey: ['environments', projectId],
    queryFn: () => api.environments.list(projectId),
    enabled: !!projectId,
  });

  // Environment resolution: the case's bound environment wins; fall back to the project default (same rule as CaseDetail's caseEnvId).
  const selectedEnvId = environmentId ?? (environments ?? []).find((e) => e.isDefault)?.id ?? null;
  // Mobile device candidates = mobile objects of the selected environment; the label is what the case binds by.
  const mobileTargets = useMemo<MobileTarget[]>(() => {
    const env: Environment | undefined = (environments ?? []).find((e) => e.id === selectedEnvId);
    if (!env) return [];
    return env.objects
      .filter((o) => o.objectType === 'mobile')
      .map((o) => ({ label: o.label, os: String((o.payload as Record<string, unknown>)?.os ?? '') }));
  }, [environments, selectedEnvId]);

  // Start a mobile recording session (placeholder: fetch directly to the backend; will merge with the ws protocol later)
  const start = async () => {
    if (!targetRef) { toast(t('mobile:pleaseSelectTarget'), 'error'); return; }
    try {
      const r = await fetch('/api/recorder/mobile-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ caseId, mobileServiceRef: targetRef }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({ message: t('mobile:startFailed') }));
        throw new Error(err.message ?? t('mobile:startFailed'));
      }
      const data = await r.json() as { sessionId: string; viewerUrl: string; wsToken: string };
      setSessionId(data.sessionId);
      setViewerUrl(data.viewerUrl);
      // The device snapshot is pushed by the backend over WS; until it lands the tree stays empty.
      // Placeholder nodes are never rendered: a step built from an invented accessibilityId would point at nothing on the device.
      setSnapshot(null);
    } catch (e) {
      toast(e instanceof Error ? localizeApiError(e) : String(e), 'error');
    }
  };

  const finish = async () => {
    if (!sessionId) return;
    try {
      const r = await fetch(`/api/recorder/mobile-sessions/${sessionId}/finish`, { method: 'POST' });
      if (!r.ok) throw new Error('finish failed');
      const data = await r.json() as { inserted: number };
      toast(t('mobile:wroteSteps', { count: data.inserted }), 'success');
      onClose();
    } catch (e) {
      toast(e instanceof Error ? localizeApiError(e) : String(e), 'error');
    }
  };

  const tapNode = (n: AccessibilityNode) => {
    if (!sessionId) { toast(t('mobile:startSessionFirst'), 'error'); return; }
    // A step may only come from a node the device actually reported: no snapshot → nothing is tappable.
    if (!snapshot) { toast(t('mobile:snapshotPending'), 'error'); return; }
    if (!n.accessibilityId && !n.label) return;
    const compiled = [{
      kind: 'tap',
      locator: [
        ...(n.accessibilityId ? [{ strategy: 'accessibilityId', value: n.accessibilityId }] : []),
        ...(n.label ? [{ strategy: 'label', value: n.label }] : []),
      ],
    }];
    const step: StepClip = {
      action: compiled[0],
      source: 'mobile-recorder',
      instruction: n.label ?? n.accessibilityId ?? '',
      compiled,
    };
    setRecordedSteps((prev) => [...prev, step]);
  };

  /** Append the recorded steps to the case in batch (replaceSteps is the unified way, aligned with the existing UI entry point). */
  const flushToCase = async () => {
    if (recordedSteps.length === 0) { toast(t('mobile:noStepsRecorded'), 'info'); return; }
    try {
      const current = await api.cases.get(caseId);
      const next = [
        ...current.steps.map((s) => ({
          action: (Array.isArray(s.compiled) && s.compiled[0]) || {},
          source: s.source,
          delayMs: s.delayMs ?? undefined,
          instruction: s.instruction ?? undefined,
          compiled: s.compiled ?? undefined,
          assertion: s.assertion ?? undefined,
        })),
        ...recordedSteps.map((s) => ({
          action: s.action,
          source: s.source,
          delayMs: s.delayMs ?? undefined,
          instruction: s.instruction ?? undefined,
          compiled: s.compiled ?? undefined,
        })),
      ];
      await api.cases.replaceSteps(caseId, next);
      toast(t('mobile:wroteSteps', { count: recordedSteps.length }), 'success');
      onClose();
    } catch (e) {
      toast(e instanceof Error ? localizeApiError(e) : String(e), 'error');
    }
  };

  useEffect(() => {
    return () => { /* cleanup WS on unmount */ };
  }, []);

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-3 px-4 py-2 shrink-0" style={{ borderBottom: '1px solid var(--border)' }}>
        <Icon name="tablet" size={14} />
        <span className="text-[13px] font-medium">{t('mobile:title')}</span>
        <select
          className="input-base input-sm"
          value={targetRef ?? ''}
          onChange={(e) => setTargetRef(e.target.value || undefined)}
        >
          <option value="">{t('mobile:selectTarget')}</option>
          {mobileTargets.map((target) => (
            <option key={target.label} value={target.label}>{target.label} ({target.os})</option>
          ))}
        </select>
        <Button size="sm" onClick={start} disabled={!targetRef || !!sessionId}>
          <Icon name="play" size={12} />
          {t('mobile:start')}
        </Button>
        <Button size="sm" onClick={finish} disabled={!sessionId}>
          <Icon name="check" size={12} />
          {t('mobile:finish')}
        </Button>
        <div className="flex-1" />
        <Button size="sm" variant="ghost" onClick={onClose}>{t('common:close')}</Button>
      </div>
      <div className="flex-1 grid grid-cols-2 gap-3 p-3 min-h-0">
        <div className="border rounded-[var(--radius-md)] overflow-hidden bg-[#000]">
          {viewerUrl ? (
            <iframe src={viewerUrl} className="w-full h-full" title="device preview" />
          ) : (
            <div className="flex items-center justify-center h-full text-[12px]" style={{ color: 'var(--muted-foreground)' }}>
              {t('mobile:previewHint')}
            </div>
          )}
        </div>
        <div className="border rounded-[var(--radius-md)] overflow-y-auto p-2 text-[11px] font-mono">
          <div className="text-[11px] mb-2 font-medium uppercase tracking-[0.03em]" style={{ color: 'var(--muted-foreground)' }}>
            Accessibility Tree
          </div>
          {snapshot === null ? (
            // No device snapshot yet: after a session started the device has been asked and has not answered —
            // saying "no nodes" there would claim the device reported an empty tree.
            <div style={{ color: 'var(--muted-foreground)' }}>
              {sessionId ? t('mobile:snapshotPending') : t('mobile:noNodes')}
            </div>
          ) : snapshot.length === 0 ? (
            <div style={{ color: 'var(--muted-foreground)' }}>{t('mobile:noNodes')}</div>
          ) : (
            snapshot.map((n, i) => (
              <button
                key={i}
                type="button"
                className="block w-full text-left px-2 py-1 hover:bg-[var(--muted)]"
                onClick={() => tapNode(n)}
              >
                <span style={{ color: 'var(--primary)' }}>{n.role ?? '?'}</span>{' '}
                {n.accessibilityId && <span style={{ color: 'var(--info)' }}>#{n.accessibilityId}</span>}{' '}
                {n.label && <span>{n.label}</span>}
                {n.bounds && (
                  <span style={{ color: 'var(--muted-foreground)' }}>
                    {' '}({Math.round(n.bounds.x)},{Math.round(n.bounds.y)})
                  </span>
                )}
              </button>
            ))
          )}
          {recordedSteps.length > 0 && (
            <div className="mt-3 pt-2" style={{ borderTop: '1px solid var(--border)' }}>
              <div className="text-[11px] mb-1 font-medium uppercase tracking-[0.03em]" style={{ color: 'var(--muted-foreground)' }}>
                {t('mobile:recordedCount', { count: recordedSteps.length })}
              </div>
              <Button size="sm" onClick={flushToCase}>
                <Icon name="save" size={12} />
                {t('mobile:writeToCase')}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
