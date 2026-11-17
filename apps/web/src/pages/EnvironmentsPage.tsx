import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeApiError } from '../i18n';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { resolveDbDialect, defaultDbPort } from '@itest/shared';
import { api, type Environment, type EnvironmentObject } from '../api/client';
import { useUIStore } from '../stores/ui';
import { creatorName } from '../lib/creatorName';
import { probeFailureHint } from '../lib/envGuides';
import { DesktopGuide, MobileGuide } from './EnvironmentGuides';
import Icon from '../components/Icon';
import EmptyState from '../components/ui/EmptyState';
import IconButton from '../components/ui/IconButton';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/ui/Modal';
import Input from '../components/ui/Input';
import Button from '../components/ui/Button';
import Segmented from '../components/ui/Segmented';
import {
  PageShell,
  PageShellActions,
  PageShellContent,
  PageShellDescription,
  PageShellHeader,
} from '../components/layout/PageShell';

interface EnvFormState {
  open: boolean;
  mode: 'create' | 'edit';
  id: string | null;
  name: string;
}
const EMPTY_ENV_FORM: EnvFormState = { open: false, mode: 'create', id: null, name: '' };

type ObjType = 'db' | 'ssh' | 'web' | 'mobile' | 'desktop';
interface ObjFormState {
  open: boolean;
  envId: string;
  envName: string;
  objectType: ObjType;
  /** null → new object */
  object: EnvironmentObject | null;
  dbType: 'postgres' | 'mysql' | 'gauss100';
  sshAuth: 'key' | 'password';
  host: string;
  port: string;
  dbName: string;
  user: string;
  password: string;
  sshPort: string;
  filePath: string;
  privateKey: string;
  loginUrl: string;
  /** web service: payload.name (optional, empty means the default service) + scheme + host + port (reuses the host/port fields). */
  webName: string;
  webScheme: 'http' | 'https';
  /** mobile / desktop: the object label is the reference key used by cases. */
  label: string;
  mobileOs: 'ios' | 'android';
  deviceRef: string;
  remoteEndpoint: string;
  desktopHost: string;
  desktopPort: string;
  desktopEnabled: boolean;
  /** plaintext token for mobile / desktop; empty on edit keeps the stored ciphertext. */
  token: string;
}
const EMPTY_OBJ_FORM: ObjFormState = {
  open: false, envId: '', envName: '', objectType: 'db', object: null,
  dbType: 'postgres', sshAuth: 'key',
  host: '', port: '', dbName: '', user: '', password: '', sshPort: '22', filePath: '', privateKey: '',
  loginUrl: '',
  webName: '', webScheme: 'http',
  label: '', mobileOs: 'ios', deviceRef: '', remoteEndpoint: '',
  desktopHost: '', desktopPort: '', desktopEnabled: true, token: '',
};

/** Object type → icon name in the shared Icon registry (row rendering + add-object buttons). */
const OBJ_TYPE_ICON: Record<ObjType, string> = { db: 'database', ssh: 'terminal', web: 'globe', mobile: 'tablet', desktop: 'monitor' };

/** db form → connection params: save payload and "test connection" share the same mapping. An empty password is not sent (backend keeps the old ciphertext). */
function dbFormConn(f: ObjFormState) {
  return {
    dbType: f.dbType,
    host: f.host.trim(),
    ...(f.port.trim() ? { port: Number(f.port) } : {}),
    dbName: f.dbName.trim(),
    user: f.user.trim(),
    ...(f.password ? { password: f.password } : {}),
  };
}

/** SSH host form → connection params: save payload and "test connection" share the same mapping. Empty credentials are not sent (backend keeps the old ciphertext). */
function sshFormConn(f: ObjFormState) {
  return {
    host: f.host.trim(),
    user: f.user.trim(),
    ...(f.sshPort.trim() ? { sshPort: Number(f.sshPort) } : {}),
    authType: f.sshAuth,
    ...(f.sshAuth === 'password'
      ? (f.password ? { password: f.password } : {})
      : (f.privateKey ? { privateKey: f.privateKey } : {})),
  };
}

/** Assemble the object payload: password/private-key fields are sent as typed; leaving them empty means the backend keeps the old ciphertext (no-overwrite semantics). */
function buildObjectPayload(f: ObjFormState): Record<string, unknown> {
  if (f.objectType === 'db') {
    return dbFormConn(f);
  }
  if (f.objectType === 'web') {
    // Since 0041, web embedded-app login credentials (user/loginUrl left empty → backend keeps the old ciphertext)
    return {
      ...(f.webName.trim() ? { name: f.webName.trim() } : {}),
      scheme: f.webScheme,
      host: f.host.trim(),
      ...(f.port.trim() ? { port: Number(f.port) } : {}),
      ...(f.user.trim() ? { user: f.user.trim() } : {}),
      ...(f.loginUrl.trim() ? { loginUrl: f.loginUrl.trim() } : {}),
      ...(f.password ? { password: f.password } : {}),
    };
  }
  if (f.objectType === 'mobile') {
    return {
      os: f.mobileOs,
      deviceRef: f.deviceRef.trim(),
      ...(f.remoteEndpoint.trim() ? { remoteEndpoint: f.remoteEndpoint.trim() } : {}),
      ...(f.token ? { token: f.token } : {}),
    };
  }
  if (f.objectType === 'desktop') {
    return {
      host: f.desktopHost.trim(),
      // Same relay default as the probe path: a blank port must not become 0 (the backend rejects port < 1)
      port: Number(f.desktopPort.trim() || 9444),
      enabled: f.desktopEnabled,
      ...(f.token ? { token: f.token } : {}),
    };
  }
  return {
    ...sshFormConn(f),
    // Legacy log file path (no input anymore): preserved as-is so editing an unrelated field doesn't break a legacy observeLog case
    ...(f.filePath.trim() ? { filePath: f.filePath.trim() } : {}),
  };
}

function objectSummary(o: EnvironmentObject): string {
  const p = (o.payload ?? {}) as Record<string, unknown>;
  if (o.objectType === 'db') {
    return [p.host, p.port != null ? String(p.port) : null, p.dbName].filter(Boolean).join(':');
  }
  if (o.objectType === 'web') {
    return [p.user ? `${p.user}@` : null, `${p.scheme}://${p.host}`, p.port != null ? String(p.port) : null].filter(Boolean).join(':');
  }
  if (o.objectType === 'mobile') {
    return [p.deviceRef, p.remoteEndpoint].filter(Boolean).join(' · ');
  }
  if (o.objectType === 'desktop') {
    return [p.host, p.port].filter(Boolean).join(':');
  }
  return [p.host, p.user].filter(Boolean).join(' · ');
}

/** Whether the object has access credentials configured: go by the backend's hasSecret flag (no longer rely on reverse-parsing the masked secret). */
function objectHasSecret(o: EnvironmentObject): boolean {
  return Boolean(o.hasSecret);
}

export default function EnvironmentsPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const toast = useUIStore((s) => s.showToast);
  const qc = useQueryClient();
  const { t } = useTranslation();

  const envsQ = useQuery({
    queryKey: ['environments', projectId],
    queryFn: () => api.environments.list(projectId!),
    enabled: !!projectId,
  });

  const [envForm, setEnvForm] = useState<EnvFormState>(EMPTY_ENV_FORM);
  const [objForm, setObjForm] = useState<ObjFormState>(EMPTY_OBJ_FORM);
  const [confirmEnv, setConfirmEnv] = useState<{ env: Environment; caseCount: number; planCount: number } | null>(null);
  /** Always show a confirm modal before deleting an object — even at reference count 0 the request only goes out after confirmation. */
  const [confirmObj, setConfirmObj] = useState<{ id: string; label: string } | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['environments', projectId] });

  const saveEnv = useMutation({
    mutationFn: () => {
      const name = envForm.name.trim();
      return envForm.mode === 'create'
        ? api.environments.create(projectId!, { name })
        : api.environments.patch(envForm.id!, { name });
    },
    onSuccess: () => {
      toast(envForm.mode === 'create' ? t('environments:created') : t('environments:updated'), 'success');
      setEnvForm(EMPTY_ENV_FORM);
      invalidate();
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const setDefault = useMutation({
    mutationFn: (id: string) => api.environments.patch(id, { isDefault: true }),
    onSuccess: () => {
      toast(t('environments:defaultUpdated'), 'success');
      invalidate();
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const removeEnv = useMutation({
    mutationFn: ({ id, confirm }: { id: string; confirm: boolean }) =>
      api.environments.remove(id, { confirm }),
    onSuccess: (r, vars) => {
      // When the backend returns requiresConfirm, the frontend shows a second-confirm modal with reference counts; otherwise done.
      if (r.requiresConfirm) {
        const env = envsQ.data?.find((e) => e.id === vars.id);
        if (env) setConfirmEnv({ env, caseCount: r.caseCount ?? 0, planCount: r.planCount ?? 0 });
        return;
      }
      toast(t('environments:deleted'), 'success');
      setConfirmEnv(null);
      invalidate();
    },
    onError: (e: Error) => {
      toast(localizeApiError(e), 'error');
      setConfirmEnv(null);
    },
  });

  const saveObj = useMutation({
    mutationFn: () => {
      const payload = buildObjectPayload(objForm);
      if (objForm.object) return api.environments.patchObject(objForm.object.id, { label: objForm.label.trim(), payload });
      const env = envsQ.data?.find((e) => e.id === objForm.envId);
      const typeHasDefault = env?.objects.some((o) => o.objectType === objForm.objectType && o.isDefault) ?? false;
      return api.environments.createObject(objForm.envId, {
        objectType: objForm.objectType,
        // The label is the reference key cases bind by — it must persist even when the user leaves it empty on a db/ssh legacy flow
        label: objForm.label.trim() || undefined,
        payload,
        isDefault: !typeHasDefault,
      });
    },
    onSuccess: () => {
      toast(objForm.object ? t('environments:objConfigSaved') : t('environments:objAdded'), 'success');
      setObjForm(EMPTY_OBJ_FORM);
      invalidate();
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const removeObj = useMutation({
    mutationFn: (id: string) => api.environments.removeObject(id),
    onSuccess: () => {
      toast(t('environments:objDeleted'), 'success');
      invalidate();
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  // Desktop probe: asks the relay for its window list; 200 + ok:false IS the failure convention (the error text is already user-facing)
  const probeObj = useMutation({
    mutationFn: (id: string) => api.environments.probeObject(id),
    onSuccess: (r) => {
      if (r.ok) {
        toast(t('environments:probeOk', { count: r.windows.length }), 'success');
        return;
      }
      // Single toast slot: compose the raw error and the "what to do next" hint into one string (design §5 ②).
      const errText = r.error || t('environments:probeFailed');
      const hintKey = probeFailureHint(errText);
      toast(hintKey ? `${t('environments:probeFailed')} · ${errText} —— ${t(`environments:${hintKey}`)}` : errText, 'error');
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  // Connection test: uses the form's current values (works even unsaved); with edit-state credentials left empty, the backend falls back to the stored ciphertext
  const testConn = useMutation({
    mutationFn: () => {
      if (objForm.objectType === 'db') {
        return api.environments.testDb({ objectId: objForm.object?.id, ...dbFormConn(objForm) });
      }
      return api.environments.testSsh({ objectId: objForm.object?.id, ...sshFormConn(objForm) });
    },
  });

  // Desktop form-value probe: uses the form's current host/port/token (works unsaved); connectivity
  // semantics, so no enabled gate here. Port left empty falls back to the relay default 9444.
  const probeDesktopForm = useMutation({
    mutationFn: () =>
      api.environments.probeDesktop({
        objectId: objForm.object?.id,
        host: objForm.desktopHost.trim(),
        port: Number(objForm.desktopPort.trim() || 9444),
        ...(objForm.token ? { token: objForm.token } : {}),
      }),
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  // Mobile form-value test: tests the remote proxy endpoint; the UI disables the button when the
  // endpoint is empty (local mode) and the server also refuses empty endpoints (double safeguard).
  const testMobileForm = useMutation({
    mutationFn: () =>
      api.environments.testMobile({
        objectId: objForm.object?.id,
        ...(objForm.remoteEndpoint.trim() ? { endpoint: objForm.remoteEndpoint.trim() } : {}),
        ...(objForm.token ? { token: objForm.token } : {}),
      }),
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  // Reveal the stored desktop/mobile token so the guide can show the full relay/proxy command on a
  // later visit (the token is never echoed on read; without this the user must regenerate and overwrite it).
  const revealToken = useMutation({
    mutationFn: (objectId: string) => api.environments.revealToken(objectId),
    onSuccess: (r) => {
      if (!r.token) {
        toast(t('environments:guide.noStoredToken'), 'error');
        return;
      }
      setObjForm((f) => ({ ...f, token: r.token }));
    },
    onError: (e: Error) => toast(localizeApiError(e), 'error'),
  });

  const openObjForm = (env: Environment, objectType: ObjType, object: EnvironmentObject | null) => {
    testConn.reset();
    probeDesktopForm.reset();
    testMobileForm.reset();
    revealToken.reset();
    const p = (object?.payload ?? {}) as Record<string, unknown>;
    setObjForm({
      ...EMPTY_OBJ_FORM,
      open: true,
      envId: env.id,
      envName: env.name,
      objectType,
      object,
      // When dbType is missing, infer it from the url's jdbc prefix (same logic as the backend's resolveDbDialect):
      // legacy data has only jdbc:mysql:// with no dbType; backfilling it as postgres would push users to the wrong database type.
      dbType: resolveDbDialect(p),
      sshAuth: p.authType === 'password' ? 'password' : 'key',
      host: String(p.host ?? ''),
      port: p.port != null ? String(p.port) : '',
      dbName: String(p.dbName ?? ''),
      user: String(p.user ?? ''),
      // Password/private key are never echoed back: submitting empty keeps the old ciphertext
      sshPort: p.sshPort != null ? String(p.sshPort) : '22',
      // Legacy log file path (only carried by objects created for the retired observeLog step): kept as-is so
      // editing an unrelated field does not break a legacy case; there is no input for it anymore.
      filePath: String(p.filePath ?? ''),
      loginUrl: String(p.loginUrl ?? ''),
      webName: String(p.name ?? ''),
      webScheme: p.scheme === 'https' ? 'https' : 'http',
      // mobile / desktop read-back: the label is the reference key; the token is never echoed back (empty keeps the stored ciphertext)
      label: object?.label ?? '',
      mobileOs: p.os === 'android' ? 'android' : 'ios',
      deviceRef: String(p.deviceRef ?? ''),
      remoteEndpoint: String(p.remoteEndpoint ?? ''),
      desktopHost: String(p.host ?? ''),
      desktopPort: p.port != null ? String(p.port) : '',
      desktopEnabled: p.enabled !== false,
      token: '',
    });
  };

  const envs = envsQ.data ?? [];

  return (
    <PageShell>
      <PageShellHeader>
        <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 self-center">
          <IconButton icon="chevronLeft" title={t('environments:backToProject')} onClick={() => navigate('/')} />
          <h1 className="min-w-0 truncate text-2xl font-medium tracking-tight md:text-3xl">
            {t('environments:title')}
          </h1>
        </div>
        <PageShellActions>
          <Button onClick={() => setEnvForm({ open: true, mode: 'create', id: null, name: '' })}>
            <Icon name="plus" size={14} />
            {t('environments:createEnv')}
          </Button>
        </PageShellActions>
        <PageShellDescription>
          {t('environments:description')}
        </PageShellDescription>
      </PageShellHeader>

      <PageShellContent>
        {envsQ.isLoading ? (
          <div className="flex flex-1 items-center justify-center" style={{ color: 'var(--muted-foreground)', fontSize: 13 }}>
            <Icon name="loader" size={16} className="animate-spin" />
            <span style={{ marginLeft: 8 }}>{t('environments:loading')}</span>
          </div>
        ) : envsQ.isError ? (
          <div className="text-[13px]" style={{ color: 'var(--destructive)' }}>
            {t('common:loadFailed')}：{(envsQ.error as Error | null)?.message ?? t('common:unknownError')}
          </div>
        ) : envs.length === 0 ? (
          <EmptyState icon="database" title={t('environments:emptyTitle')} description={t('environments:emptyDescription')} />
        ) : (
          <div className="flex flex-col gap-3" data-stagger>
            {envs.map((env) => (
              <div
                key={env.id}
                className="rounded-[var(--radius-sm)] overflow-hidden"
                style={{ border: '1px solid var(--border)', background: 'var(--card)' }}
              >
                <div className="flex items-center gap-3 px-3 py-2" style={{ background: 'var(--muted)' }}>
                  <Icon name="database" size={13} style={{ color: 'var(--muted-foreground)', flexShrink: 0 }} />
                  <div className="flex flex-col min-w-0">
                    <span className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>
                      {env.name}
                    </span>
                    {env.createdBy && (
                      <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
                        {t('environments:createdByWithName', { name: creatorName(env.createdBy) })}
                      </span>
                    )}
                  </div>
                  {env.isDefault && (
                    <span
                      className="text-[10px] font-semibold uppercase px-1.5 py-[1px] rounded"
                      style={{ background: 'var(--primary-soft)', color: 'var(--primary)', letterSpacing: '0.04em' }}
                    >
                      {t('environments:default')}
                    </span>
                  )}
                  <div className="flex-1" />
                  <div className="flex items-center gap-1">
                    <IconButton
                      icon="star"
                      title={env.isDefault ? t('environments:alreadyDefaultEnv') : t('environments:setDefaultEnv')}
                      onClick={() => setDefault.mutate(env.id)}
                      disabled={env.isDefault}
                    />
                    <IconButton icon="pencil" title={t('environments:editEnv')} onClick={() => setEnvForm({ open: true, mode: 'edit', id: env.id, name: env.name })} />
                    <IconButton
                      icon="trash"
                      title={t('environments:deleteEnv')}
                      tone="destructive"
                      onClick={() => setConfirmEnv({ env, caseCount: 0, planCount: 0 })}
                    />
                  </div>
                </div>
                <div className="px-3 py-2 flex flex-col">
                  {env.objects.length === 0 && (
                    <div className="text-[12px] py-1" style={{ color: 'var(--muted-foreground)' }}>
                      {t('environments:emptyObjects')}
                    </div>
                  )}
                  {env.objects.map((o) => (
                    <div
                      key={o.id}
                      className="flex items-center gap-3 py-1.5 hairline-top"
                      style={{ borderColor: 'var(--muted)' }}
                    >
                      <Icon
                        name={OBJ_TYPE_ICON[o.objectType]}
                        size={12}
                        style={{ color: 'var(--muted-foreground)', flexShrink: 0 }}
                      />
                      <span className="text-[12px] font-medium" style={{ color: 'var(--muted-foreground)' }}>
                        {t(`environments:objTypes.${o.objectType}`)}
                        {o.label ? ` · ${o.label}` : ''}
                      </span>
                      {o.isDefault && (
                        <span
                          className="text-[10px] px-1.5 py-[1px] rounded"
                          style={{ background: 'var(--primary-soft)', color: 'var(--primary)' }}
                        >
                          {t('environments:default')}
                        </span>
                      )}
                      <span className="text-[11px] truncate" style={{ color: 'var(--muted-foreground)' }}>
                        {objectSummary(o) || t('environments:notFilled')}
                      </span>
                      {objectHasSecret(o) ? (
                        <span
                          className="text-[10px] px-1.5 py-[1px] rounded"
                          style={{
                            background: 'var(--success-soft, rgba(16, 185, 129, 0.12))',
                            color: 'var(--success, #16a34a)',
                          }}
                          title={t('environments:secretStoredTooltip')}
                        >
                          {t('environments:configured')}
                        </span>
                      ) : (
                        <span
                          className="text-[10px] px-1.5 py-[1px] rounded"
                          style={{
                            background: 'var(--warning-soft, rgba(234, 179, 8, 0.12))',
                            color: 'var(--warning, #ca8a04)',
                          }}
                          title={t('environments:noSecretTooltip')}
                        >
                          {t('environments:notConfigured')}
                        </span>
                      )}
                      <div className="flex-1" />
                      <div className="flex items-center gap-1">
                        {o.objectType === 'desktop' && (
                          <IconButton
                            icon="plug"
                            title={t('environments:probeObj')}
                            onClick={() => probeObj.mutate(o.id)}
                            disabled={probeObj.isPending}
                          />
                        )}
                        <IconButton icon="pencil" title={t('environments:editObj')} onClick={() => openObjForm(env, o.objectType, o)} />
                        <IconButton
                          icon="trash"
                          title={t('environments:deleteObj')}
                          tone="destructive"
                          onClick={() => setConfirmObj({ id: o.id, label: `${t(`environments:objTypes.${o.objectType}`)}${o.label ? ` · ${o.label}` : ''}` })}
                        />
                      </div>
                    </div>
                  ))}
                  <div className="flex items-center gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => openObjForm(env, 'db', null)}
                      className="flex items-center gap-1.5 text-[12px]"
                      style={{ background: 'transparent', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0 }}
                    >
                      <Icon name="plus" size={12} />
                      {t('environments:objTypes.db')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openObjForm(env, 'ssh', null)}
                      className="flex items-center gap-1.5 text-[12px]"
                      style={{ background: 'transparent', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0 }}
                    >
                      <Icon name="plus" size={12} />
                      {t('environments:objTypes.ssh')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openObjForm(env, 'web', null)}
                      className="flex items-center gap-1.5 text-[12px]"
                      style={{ background: 'transparent', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0 }}
                    >
                      <Icon name="globe" size={12} />
                      {t('environments:objTypes.web')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openObjForm(env, 'mobile', null)}
                      className="flex items-center gap-1.5 text-[12px]"
                      style={{ background: 'transparent', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0 }}
                    >
                      <Icon name="tablet" size={12} />
                      {t('environments:objTypes.mobile')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openObjForm(env, 'desktop', null)}
                      className="flex items-center gap-1.5 text-[12px]"
                      style={{ background: 'transparent', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0 }}
                    >
                      <Icon name="monitor" size={12} />
                      {t('environments:objTypes.desktop')}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </PageShellContent>

      {/* Environment create/rename dialog */}
      <Dialog open={envForm.open} onOpenChange={(open) => setEnvForm((f) => ({ ...f, open }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{envForm.mode === 'create' ? t('environments:createEnv') : t('environments:editEnv')}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3 px-5 py-4">
            <Input
              label={t('environments:form.nameLabel')}
              placeholder={t('environments:form.namePlaceholder')}
              value={envForm.name}
              onChange={(e) => setEnvForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div className="flex justify-end gap-2 px-5 py-4 hairline-top sticky bottom-0 bg-popover rounded-b-lg" style={{ borderColor: 'var(--border)' }}>
            <Button variant="ghost" onClick={() => setEnvForm(EMPTY_ENV_FORM)}>{t('common:cancel')}</Button>
            <Button disabled={!envForm.name.trim() || saveEnv.isPending} onClick={() => saveEnv.mutate()}>
              {saveEnv.isPending ? t('environments:saving') : t('common:save')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Object (DB / SSH host / web / mobile / desktop) edit dialog */}
      <Dialog open={objForm.open} onOpenChange={(open) => setObjForm((f) => ({ ...f, open }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t(objForm.object ? 'environments:form.modeEdit' : 'environments:form.modeAdd')} {t(`environments:objTypes.${objForm.objectType}`)} · {objForm.envName}
            </DialogTitle>
          </DialogHeader>
          <div className="flex-1 min-h-0 px-5 py-4 overflow-y-auto flex flex-col gap-3">
            {objForm.objectType === 'db' ? (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.dbTypeLabel')}</label>
                  <Segmented
                    value={objForm.dbType}
                    onChange={(v) => setObjForm((f) => ({ ...f, dbType: v }))}
                    options={[
                      { value: 'postgres', label: 'PostgreSQL' },
                      { value: 'mysql', label: 'MySQL' },
                      { value: 'gauss100', label: 'GaussDB 100' },
                    ]}
                  />
                </div>
                <Input label={t('environments:form.dbHost')} value={objForm.host} onChange={(e) => setObjForm((f) => ({ ...f, host: e.target.value }))} placeholder="db.example.com" />
                <Input label={t('environments:form.dbPort')} value={objForm.port} onChange={(e) => setObjForm((f) => ({ ...f, port: e.target.value }))} placeholder={String(defaultDbPort(objForm.dbType))} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input label={t('environments:form.dbName')} value={objForm.dbName} onChange={(e) => setObjForm((f) => ({ ...f, dbName: e.target.value }))} />
                  {objForm.dbType === 'gauss100' && (
                    <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                      {t('environments:form.dbNameGaussHint')}
                    </p>
                  )}
                </div>
                <Input label={t('environments:form.dbUser')} value={objForm.user} onChange={(e) => setObjForm((f) => ({ ...f, user: e.target.value }))} />
                <Input
                  label={t('environments:form.dbPassword')}
                  type="password"
                  value={objForm.password}
                  onChange={(e) => setObjForm((f) => ({ ...f, password: e.target.value }))}
                  placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.leaveBlankUnset')}
                />
              </>
            ) : objForm.objectType === 'web' ? (
              <>
                <Input
                  label={t('environments:form.webNameLabel')}
                  value={objForm.webName}
                  onChange={(e) => setObjForm((f) => ({ ...f, webName: e.target.value }))}
                  placeholder={t('environments:form.webNamePlaceholder')}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.scheme')}</label>
                  <select
                    className="input-base"
                    value={objForm.webScheme}
                    onChange={(e) => setObjForm((f) => ({ ...f, webScheme: e.target.value as 'http' | 'https' }))}
                  >
                    <option value="http">http</option>
                    <option value="https">https</option>
                  </select>
                </div>
                <Input
                  label={t('environments:form.host')}
                  value={objForm.host}
                  onChange={(e) => setObjForm((f) => ({ ...f, host: e.target.value }))}
                  placeholder={t('environments:form.hostPlaceholder')}
                />
                <Input
                  label={t('environments:form.port')}
                  value={objForm.port}
                  onChange={(e) => setObjForm((f) => ({ ...f, port: e.target.value }))}
                  placeholder={t('environments:form.portPlaceholder')}
                />
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.webHelp')}
                </p>
                <p className="text-[11px] font-medium m-0 pt-1" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.webCredsTitle')}
                </p>
                <Input
                  label={t('environments:form.loginUrl')}
                  value={objForm.loginUrl}
                  onChange={(e) => setObjForm((f) => ({ ...f, loginUrl: e.target.value }))}
                  placeholder={t('environments:form.loginUrlPlaceholder')}
                />
                <Input label={t('environments:form.userName')} value={objForm.user} onChange={(e) => setObjForm((f) => ({ ...f, user: e.target.value }))} />
                <Input
                  label={t('environments:form.password')}
                  type="password"
                  value={objForm.password}
                  onChange={(e) => setObjForm((f) => ({ ...f, password: e.target.value }))}
                  placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.leaveBlankUnset')}
                />
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.loginHelp')}
                </p>
              </>
            ) : objForm.objectType === 'mobile' ? (
              <>
                <MobileGuide
                  token={objForm.token}
                  onTokenChange={(token) => setObjForm((f) => ({ ...f, token }))}
                  mobileOs={objForm.mobileOs}
                  isEdit={!!objForm.object}
                  onReveal={objForm.object ? () => revealToken.mutate(objForm.object!.id) : undefined}
                  revealing={revealToken.isPending}
                />
                <Input
                  label={t('environments:form.objNameLabel')}
                  value={objForm.label}
                  onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder={t('environments:form.objNamePlaceholder')}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.mobileOsLabel')}</label>
                  <Segmented
                    value={objForm.mobileOs}
                    onChange={(v) => setObjForm((f) => ({ ...f, mobileOs: v }))}
                    options={[
                      { value: 'ios', label: 'iOS' },
                      { value: 'android', label: 'Android' },
                    ]}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.deviceRef')}
                    value={objForm.deviceRef}
                    onChange={(e) => setObjForm((f) => ({ ...f, deviceRef: e.target.value }))}
                    placeholder={t('environments:form.deviceRefPlaceholder')}
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.deviceRefHint')}</p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.remoteEndpoint')}
                    value={objForm.remoteEndpoint}
                    onChange={(e) => {
                      // Any endpoint edit invalidates the previous result — clear it so a stale
                      // success/error never contradicts the endpoint currently in the form.
                      testMobileForm.reset();
                      setObjForm((f) => ({ ...f, remoteEndpoint: e.target.value }));
                    }}
                    placeholder={t('environments:form.remoteEndpointPlaceholder')}
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.endpointHint')}</p>
                </div>
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.mobileHelp')}
                </p>
              </>
            ) : objForm.objectType === 'desktop' ? (
              <>
                <DesktopGuide
                  token={objForm.token}
                  onTokenChange={(token) => setObjForm((f) => ({ ...f, token }))}
                  relayPort={objForm.desktopPort}
                  isEdit={!!objForm.object}
                  onReveal={objForm.object ? () => revealToken.mutate(objForm.object!.id) : undefined}
                  revealing={revealToken.isPending}
                />
                <Input
                  label={t('environments:form.objNameLabel')}
                  value={objForm.label}
                  onChange={(e) => setObjForm((f) => ({ ...f, label: e.target.value }))}
                  placeholder={t('environments:form.objNamePlaceholder')}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.desktopHost')}
                    value={objForm.desktopHost}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopHost: e.target.value }))}
                    placeholder="192.168.30.50"
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--warning)' }}>⚠ {t('environments:form.hostIpHint')}</p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <Input
                    label={t('environments:form.desktopPort')}
                    value={objForm.desktopPort}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopPort: e.target.value }))}
                    placeholder="9444"
                  />
                  <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>ⓘ {t('environments:form.relayPortHint')}</p>
                </div>
                <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={objForm.desktopEnabled}
                    onChange={(e) => setObjForm((f) => ({ ...f, desktopEnabled: e.target.checked }))}
                  />
                  {t('environments:form.enabledLabel')}
                </label>
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.desktopHelp')}
                </p>
              </>
            ) : (
              <>
                <Input label={t('environments:form.sshHost')} value={objForm.host} onChange={(e) => setObjForm((f) => ({ ...f, host: e.target.value }))} placeholder="logs.example.com" />
                <Input label={t('environments:form.sshUser')} value={objForm.user} onChange={(e) => setObjForm((f) => ({ ...f, user: e.target.value }))} />
                <Input label={t('environments:form.sshPort')} value={objForm.sshPort} onChange={(e) => setObjForm((f) => ({ ...f, sshPort: e.target.value }))} placeholder="22" />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.authTypeLabel')}</label>
                  <Segmented
                    value={objForm.sshAuth}
                    onChange={(v) => setObjForm((f) => ({ ...f, sshAuth: v }))}
                    options={[
                      { value: 'key', label: t('environments:form.sshPrivateKey') },
                      { value: 'password', label: t('environments:form.password') },
                    ]}
                  />
                </div>
                {objForm.sshAuth === 'password' ? (
                  <Input
                    label={t('environments:form.sshPassword')}
                    type="password"
                    value={objForm.password}
                    onChange={(e) => setObjForm((f) => ({ ...f, password: e.target.value }))}
                    placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.leaveBlankUnset')}
                  />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted-foreground)' }}>{t('environments:form.sshPrivateKeyPem')}</label>
                    <textarea
                      className="input-base"
                      rows={6}
                      value={objForm.privateKey}
                      onChange={(e) => setObjForm((f) => ({ ...f, privateKey: e.target.value }))}
                      placeholder={objForm.object ? t('environments:form.leaveBlankModify') : t('environments:form.firstAddFill')}
                    />
                  </div>
                )}
                <p className="text-[11px] m-0" style={{ color: 'var(--muted-foreground)' }}>
                  {t('environments:form.sshHelp')}
                </p>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 px-5 py-3 hairline-top shrink-0" style={{ borderColor: 'var(--border)' }}>
            {(objForm.objectType === 'db' || objForm.objectType === 'ssh') && (
              <>
                <Button
                  variant="ghost"
                  className="shrink-0"
                  disabled={
                    testConn.isPending ||
                    !objForm.host.trim() ||
                    !objForm.user.trim() ||
                    (objForm.objectType === 'db' ? !objForm.dbName.trim() : false)
                  }
                  onClick={() => testConn.mutate()}
                >
                  {testConn.isPending ? t('environments:testing') : t('common:testConnection')}
                </Button>
                {testConn.isPending && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:connecting')}</span>
                )}
                {testConn.isSuccess && testConn.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--success)' }}>{t('common:connected')} · {testConn.data.latencyMs}ms</span>
                )}
                {testConn.isSuccess && !testConn.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--destructive)' }}>{t('common:testConnectionFailed')}：{testConn.data.error}</span>
                )}
              </>
            )}
            {objForm.objectType === 'desktop' && (
              <>
                <Button variant="ghost" className="shrink-0" disabled={probeDesktopForm.isPending || !objForm.desktopHost.trim()} onClick={() => probeDesktopForm.mutate()}>
                  {probeDesktopForm.isPending ? t('environments:testing') : t('environments:probeObj')}
                </Button>
                {probeDesktopForm.isPending && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:connecting')}</span>
                )}
                {probeDesktopForm.isSuccess && probeDesktopForm.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--success)' }}>
                    {t('environments:probeOk', { count: probeDesktopForm.data.windows.length })}
                  </span>
                )}
                {probeDesktopForm.isSuccess && !probeDesktopForm.data.ok && (
                  <span className="flex min-w-0 flex-col text-[12px]" style={{ color: 'var(--destructive)' }}>
                    <span className="break-words">{probeDesktopForm.data.error || t('environments:probeFailed')}</span>
                    {(() => {
                      const hintKey = probeFailureHint(probeDesktopForm.data.error ?? '');
                      return hintKey ? <span className="break-words">{t(`environments:${hintKey}`)}</span> : null;
                    })()}
                  </span>
                )}
              </>
            )}
            {objForm.objectType === 'mobile' && (
              <>
                <Button variant="ghost" className="shrink-0" disabled={testMobileForm.isPending || !objForm.remoteEndpoint.trim()} onClick={() => testMobileForm.mutate()}>
                  {testMobileForm.isPending ? t('environments:testing') : t('common:testConnection')}
                </Button>
                {testMobileForm.isPending && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:connecting')}</span>
                )}
                {!objForm.remoteEndpoint.trim() && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--muted-foreground)' }}>{t('environments:form.testConnLocalMode')}</span>
                )}
                {testMobileForm.isSuccess && testMobileForm.data.ok && (
                  <span className="text-[12px] min-w-0 break-words" style={{ color: 'var(--success)' }}>
                    {t('common:connected')} · {testMobileForm.data.latencyMs}ms
                  </span>
                )}
                {testMobileForm.isSuccess && !testMobileForm.data.ok && (
                  <span className="flex min-w-0 flex-col text-[12px]" style={{ color: 'var(--destructive)' }}>
                    <span className="break-words">{testMobileForm.data.error || t('common:testConnectionFailed')}</span>
                    {(() => {
                      const hintKey = probeFailureHint(testMobileForm.data.error ?? '');
                      return hintKey ? <span className="break-words">{t(`environments:${hintKey}`)}</span> : null;
                    })()}
                  </span>
                )}
              </>
            )}
            <div className="flex-1" />
            <Button variant="ghost" className="shrink-0" onClick={() => setObjForm(EMPTY_OBJ_FORM)} disabled={saveObj.isPending}>{t('common:cancel')}</Button>
            <Button className="shrink-0" disabled={saveObj.isPending} onClick={() => saveObj.mutate()}>
              {saveObj.isPending ? t('environments:saving') : objForm.object ? t('common:save') : t('environments:form.modeAdd')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete environment confirm: the frontend always shows a modal first, then sends the request; backend requiresConfirm is kept as a double safeguard. */}
      <Dialog open={!!confirmEnv} onOpenChange={(open) => { if (!open) setConfirmEnv(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('environments:deleteEnv')}</DialogTitle></DialogHeader>
          <div className="px-5 py-4 text-[13px]" style={{ color: 'var(--muted-foreground)' }}>
            {t('environments:deleteConfirmPrefix', { name: confirmEnv?.env.name })}{confirmEnv && (confirmEnv.caseCount > 0 || confirmEnv.planCount > 0)
              ? t('environments:deleteConfirmReferenced', { caseCount: confirmEnv.caseCount, planCount: confirmEnv.planCount })
              : t('environments:deleteConfirmUnreferenced')}
          </div>
          <div className="flex justify-end gap-2 px-5 py-4 hairline-top sticky bottom-0 bg-popover rounded-b-lg" style={{ borderColor: 'var(--border)' }}>
            <Button variant="ghost" onClick={() => setConfirmEnv(null)}>{t('common:cancel')}</Button>
            <Button
              variant="danger"
              disabled={removeEnv.isPending}
              onClick={() => confirmEnv && removeEnv.mutate({ id: confirmEnv.env.id, confirm: true })}
            >
              {removeEnv.isPending ? t('environments:deleting') : t('environments:confirmDelete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    {/* Delete object confirm dialog — regardless of reference count, confirm first then send, avoiding accidental clicks. */}
      <Dialog open={!!confirmObj} onOpenChange={(open) => { if (!open) setConfirmObj(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('environments:deleteObj')}</DialogTitle></DialogHeader>
          <div className="px-5 py-4 text-[13px]" style={{ color: 'var(--muted-foreground)' }}>
            {t('environments:objDeleteConfirm', { label: confirmObj?.label })}
          </div>
          <div className="flex justify-end gap-2 px-5 py-4 hairline-top sticky bottom-0 bg-popover rounded-b-lg" style={{ borderColor: 'var(--border)' }}>
            <Button variant="ghost" onClick={() => setConfirmObj(null)}>{t('common:cancel')}</Button>
            <Button
              variant="danger"
              disabled={removeObj.isPending}
              onClick={() => {
                if (!confirmObj) return;
                removeObj.mutate(confirmObj.id);
                setConfirmObj(null);
              }}
            >
              {removeObj.isPending ? t('environments:deleting') : t('environments:confirmDelete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
