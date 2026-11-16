import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeApiError } from '../i18n';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ExecutionNode } from '../api/client';
import Icon from '../components/Icon';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import EmptyState from '../components/ui/EmptyState';
import IconButton from '../components/ui/IconButton';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/Modal';
import { useUIStore } from '../stores/ui';
import { fullDateTime } from '../lib/format';

type Draft = {
  name: string;
  host: string;
  port: string;
  /** Plaintext token input: empty means "keep the stored token" (the masked placeholder is never preloaded). */
  authToken: string;
  enabled: boolean;
};

const emptyDraft: Draft = { name: '', host: '', port: '9444', authToken: '', enabled: true };

export default function ExecutionNodesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const toast = useUIStore((s) => s.showToast);
  const qc = useQueryClient();
  const { t } = useTranslation('node');
  const { data: list, isLoading } = useQuery({
    queryKey: ['executionNodes', projectId],
    queryFn: () => api.executionNodes.list(projectId!),
    enabled: !!projectId,
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ExecutionNode | null>(null);
  // Per-node probe results (last probe wins): id → { ok, text }
  const [probeResults, setProbeResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  // The stored token comes back masked, so the dialog only knows whether one exists.
  const editingNodeHasToken = useMemo(
    () => (editingId ? (list?.find((x) => x.id === editingId)?.hasAuthToken ?? false) : false),
    [editingId, list],
  );

  const save = useMutation({
    mutationFn: async (d: Draft) => {
      const body = {
        name: d.name.trim(),
        host: d.host.trim(),
        port: Number(d.port),
        authToken: d.authToken.trim() || null,
        enabled: d.enabled,
      };
      return editingId
        ? api.executionNodes.update(projectId!, editingId, body)
        : api.executionNodes.create(projectId!, body);
    },
    onSuccess: () => {
      toast(t('saved'), 'success');
      setDraft(null);
      setEditingId(null);
      qc.invalidateQueries({ queryKey: ['executionNodes', projectId] });
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const remove = useMutation({
    mutationFn: (node: ExecutionNode) => api.executionNodes.remove(projectId!, node.id),
    onSuccess: () => {
      toast(t('deleted'), 'success');
      setConfirmDelete(null);
      qc.invalidateQueries({ queryKey: ['executionNodes', projectId] });
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const probe = useMutation({
    mutationFn: (node: ExecutionNode) => api.executionNodes.probe(projectId!, node.id),
    onSuccess: (r, node) => {
      const text = r.ok
        ? (r.windows.length > 0 ? t('probeWindows', { count: r.windows.length, titles: r.windows.map((w) => w.title).join('、') }) : t('probeNoWindow'))
        : t('probeFailed', { error: r.error ?? '' });
      setProbeResults((prev) => ({ ...prev, [node.id]: { ok: r.ok, text } }));
      if (r.ok) toast(t('probeOk'), 'success');
    },
    onError: (e: Error, node) => {
      setProbeResults((prev) => ({ ...prev, [node.id]: { ok: false, text: localizeApiError(e) } }));
    },
  });

  const onEdit = (n: ExecutionNode) => {
    setEditingId(n.id);
    setDraft({
      name: n.name,
      host: n.host,
      port: String(n.port),
      // The stored token comes back masked: never preload it, an empty field means "keep it".
      authToken: '',
      enabled: n.enabled,
    });
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="flex items-center gap-3 px-6 py-3 shrink-0" style={{ borderBottom: '1px solid var(--border)' }}>
        <Button variant="ghost" size="sm" onClick={() => navigate('/')}>
          <Icon name="chevronLeft" size={12} />
          {t('back')}
        </Button>
        <span style={{ width: 1, height: 16, background: 'var(--border)' }} />
        <h1 className="text-[16px] font-semibold">{t('title')}</h1>
        <div className="flex-1" />
        <Button onClick={() => { setEditingId(null); setDraft({ ...emptyDraft }); }}>
          <Icon name="plus" size={12} />
          {t('addTitle')}
        </Button>
      </div>
      <div className="flex-1 overflow-y-auto p-6">
        {isLoading ? (
          <Icon name="loader" size={16} className="animate-spin" />
        ) : (list?.length ?? 0) === 0 ? (
          <EmptyState icon="terminal" title={t('emptyTitle')} description={t('emptyDescription')} />
        ) : (
          <div className="flex flex-col gap-2">
            {list!.map((node) => {
              const pr = probeResults[node.id];
              return (
              <div key={node.id} className="bg-card border rounded-[var(--radius-md)] p-4 flex items-center gap-3">
                <Icon name="terminal" size={20} />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium flex items-center gap-2">
                    {node.name}
                    {!node.enabled && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ color: 'var(--muted-foreground)', background: 'var(--muted)' }}>
                        {t('disabledBadge')}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono" style={{ color: 'var(--muted-foreground)' }}>
                    {node.host}:{node.port}
                  </div>
                  {pr && (
                    <div className="text-[11px] mt-1 break-all" style={{ color: pr.ok ? 'var(--success, #22c55e)' : 'var(--destructive)' }}>
                      {pr.text}
                    </div>
                  )}
                </div>
                <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{fullDateTime(node.updatedAt)}</span>
                <Button variant="ghost" size="sm" disabled={probe.isPending || !node.enabled} onClick={() => probe.mutate(node)}>
                  {probe.isPending && probe.variables?.id === node.id ? t('probing') : t('probe')}
                </Button>
                <IconButton icon="pencil" title={t('edit')} onClick={() => onEdit(node)} />
                <IconButton icon="trash" title={t('common:delete')} tone="destructive" onClick={() => setConfirmDelete(node)} />
              </div>
              );
            })}
          </div>
        )}
      </div>
      {draft && (
        <Dialog open onOpenChange={(o) => !o && setDraft(null)}>
          <DialogContent style={{ maxWidth: 520 }}>
            <DialogHeader><DialogTitle>{editingId ? t('editTitle') : t('addTitle')}</DialogTitle></DialogHeader>
            <div className="flex flex-col gap-3 px-5 py-4">
              <Input
                label={t('nameLabel')}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="desktop-node-01"
              />
              <Input
                label={t('hostLabel')}
                value={draft.host}
                onChange={(e) => setDraft({ ...draft, host: e.target.value })}
                placeholder="10.0.0.5"
              />
              <Input
                label={t('portLabel')}
                value={draft.port}
                onChange={(e) => setDraft({ ...draft, port: e.target.value.replace(/\D/g, '') })}
                placeholder="9444"
              />
              <div className="flex flex-col gap-1">
                <Input
                  label={t('tokenLabel')}
                  type="password"
                  value={draft.authToken}
                  onChange={(e) => setDraft({ ...draft, authToken: e.target.value })}
                  placeholder={editingId && editingNodeHasToken ? t('tokenKeep') : ''}
                />
                <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
                  {t('tokenHint')}
                </span>
              </div>
              <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                />
                {t('enabledLabel')}
              </label>
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDraft(null)}>{t('common:cancel')}</Button>
              <Button
                disabled={!draft.name.trim() || !draft.host.trim() || !/^\d+$/.test(draft.port) || save.isPending}
                onClick={() => save.mutate(draft)}
              >
                {save.isPending ? t('saving') : t('common:save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {confirmDelete && (
        <Dialog open onOpenChange={(o) => !o && setConfirmDelete(null)}>
          <DialogContent style={{ maxWidth: 420 }}>
            <DialogHeader><DialogTitle>{t('deleteTitle')}</DialogTitle></DialogHeader>
            <div className="px-5 py-4 text-[13px]" style={{ color: 'var(--muted-foreground)' }}>
              {t('deleteConfirm', { name: confirmDelete.name })}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirmDelete(null)}>{t('common:cancel')}</Button>
              <Button
                variant="danger"
                disabled={remove.isPending}
                onClick={() => remove.mutate(confirmDelete)}
              >
                {remove.isPending ? t('deleting') : t('confirmDelete')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
