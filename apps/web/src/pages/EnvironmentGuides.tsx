import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { randomHex, relayCommand, relayCommandWin, proxyCommand, DESKTOP_DEBUG_CMD } from '../lib/envGuides';
import { copyTextToClipboard } from '../lib/clipboard';
import Segmented from '../components/ui/Segmented';

/** Shared mini-button style (guide-internal actions: generate / copy / download). */
function miniBtnStyle(color?: string): React.CSSProperties {
  return { borderColor: 'var(--border)', background: 'var(--card)', color: color ?? 'var(--foreground)' };
}

/** Mini copy button with transient "copied" feedback (shared helper handles the LAN-HTTP fallback). */
function CopyButton({ text, disabled }: { text: string; disabled?: boolean }) {
  const { t } = useTranslation('environments');
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyTextToClipboard(text)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }
  };
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={copy}
      className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px] disabled:opacity-50"
      style={miniBtnStyle(copied ? 'var(--success)' : undefined)}
    >
      {copied ? t('guide.copied') : t('guide.copy')}
    </button>
  );
}

/** Collapsible guide shell (collapse state is per-open, never persisted — design §2). */
function GuideShell({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  const { t } = useTranslation('environments');
  const [open, setOpen] = useState(true);
  return (
    <div
      className="flex flex-col gap-2.5 rounded-[var(--radius-lg)] px-3.5 py-3"
      style={{ border: '1px solid color-mix(in oklch, var(--primary) 18%, transparent)', background: 'var(--primary-soft)' }}
    >
      <div className="flex items-baseline gap-2">
        <span className="text-[12px] font-semibold" style={{ color: 'var(--primary)' }}>{title}</span>
        <span className="text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{subtitle}</span>
        <button
          type="button"
          className="ml-auto shrink-0 text-[11px]"
          style={{ color: 'var(--muted-foreground)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('guide.collapse') : t('guide.expand')}
        </button>
      </div>
      {open && children}
    </div>
  );
}

function Step({ no, title, why, children }: { no: number; title: string; why?: string; children?: ReactNode }) {
  return (
    <div className="flex gap-2">
      <span
        className="mt-[2px] inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
        style={{ background: 'var(--primary)', color: 'var(--primary-foreground)' }}
      >
        {no}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="text-[12.5px] font-medium">
          {title}
          {why && <span className="font-normal" style={{ color: 'var(--muted-foreground)' }}> {why}</span>}
        </div>
        {children}
      </div>
    </div>
  );
}

/** One-line command display + whole-line copy; disabled until the token exists (copying the placeholder is useless). */
function CmdBlock({ cmd, copyDisabled }: { cmd: string; copyDisabled?: boolean }) {
  return (
    <div className="flex items-start gap-2 rounded-[var(--radius-md)] px-2 py-1.5" style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
      <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] leading-relaxed">{cmd}</code>
      <CopyButton text={cmd} disabled={copyDisabled} />
    </div>
  );
}

/** Token input + generate button; the generated token flows straight into the command block below.
 *  In edit mode the field stays blank (the stored token is never echoed), so `onReveal` loads it on
 *  demand — otherwise the command can't be copied without generating and overwriting the old token. */
function TokenRow({ value, onChange, placeholder, bytes, onReveal, revealing }: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  bytes: number;
  onReveal?: () => void;
  revealing?: boolean;
}) {
  const { t } = useTranslation('environments');
  return (
    <div className="flex items-center gap-1.5">
      <label className="shrink-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.tokenLabel')}</label>
      <input
        className="input-base min-w-0 flex-1 font-mono text-[11.5px]"
        style={{ padding: '5px 8px' }}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
      {onReveal && (
        <button
          type="button"
          disabled={revealing}
          className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px] disabled:opacity-50"
          style={miniBtnStyle()}
          onClick={onReveal}
        >
          {revealing ? t('guide.revealing') : t('guide.revealStored')}
        </button>
      )}
      <button
        type="button"
        className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px]"
        style={miniBtnStyle()}
        onClick={() => onChange(randomHex(bytes))}
      >
        {t('guide.generate')}
      </button>
    </div>
  );
}

/** Desktop object guide: 3 steps from infra/desktop-node; RELAY_PORT live-follows the form's relay-port field.
 *  Step-2 command has an OS toggle — the POSIX `VAR=value cmd` prefix does not run on Windows cmd. */
export function DesktopGuide({ token, onTokenChange, relayPort, isEdit, onReveal, revealing }: {
  token: string;
  onTokenChange: (token: string) => void;
  relayPort: string;
  isEdit: boolean;
  /** Edit mode only: fetch the stored token so the command block can be copied without regenerating. */
  onReveal?: () => void;
  revealing?: boolean;
}) {
  const { t } = useTranslation('environments');
  // Per-open state like the collapse toggle (design §2): never persisted.
  const [osKind, setOsKind] = useState<'unix' | 'win'>('unix');
  const placeholder = t('guide.tokenCommandPlaceholder');
  const cmd = osKind === 'win'
    ? relayCommandWin(relayPort, token, placeholder)
    : relayCommand(relayPort, token, placeholder);
  return (
    <GuideShell title={t('guide.desktopTitle')} subtitle={t('guide.desktopSubtitle')}>
      <Step no={1} title={t('guide.desktopStep1Title')} why={t('guide.desktopStep1Why')}>
        <CmdBlock cmd={DESKTOP_DEBUG_CMD} />
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.desktopStep1Note')}</p>
      </Step>
      <Step no={2} title={t('guide.desktopStep2Title')} why={t('guide.desktopStep2Why')}>
        <TokenRow
          value={token}
          onChange={onTokenChange}
          placeholder={isEdit ? t('guide.tokenPlaceholderKeep') : t('guide.tokenPlaceholder')}
          bytes={24}
          onReveal={onReveal}
          revealing={revealing}
        />
        <div className="flex items-center">
          <Segmented
            value={osKind}
            onChange={(v) => setOsKind(v)}
            options={[
              { value: 'unix', label: t('guide.osUnix') },
              { value: 'win', label: t('guide.osWin') },
            ]}
          />
        </div>
        <CmdBlock cmd={cmd} copyDisabled={!token} />
        {isEdit && <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.editTokenKeepHint')}</p>}
        <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
          <a
            href="/relay.mjs"
            download
            className="inline-flex items-center rounded-[var(--radius-sm)] border px-2 py-[2px] text-[11px]"
            style={miniBtnStyle()}
          >
            {t('guide.downloadRelay')}
          </a>
          <span>{t('guide.downloadRelayNote')}</span>
        </div>
      </Step>
      <Step no={3} title={t('guide.desktopStep3Title')} />
    </GuideShell>
  );
}

/** Mobile object guide: remote-device-machine steps; the requirement line follows the form's OS segment. */
export function MobileGuide({ token, onTokenChange, mobileOs, isEdit, onReveal, revealing }: {
  token: string;
  onTokenChange: (token: string) => void;
  mobileOs: 'ios' | 'android';
  isEdit: boolean;
  /** Edit mode only: fetch the stored token so the command block can be copied without regenerating. */
  onReveal?: () => void;
  revealing?: boolean;
}) {
  const { t } = useTranslation('environments');
  const cmd = proxyCommand(token, t('guide.tokenCommandPlaceholder'));
  return (
    <GuideShell title={t('guide.mobileTitle')} subtitle={t('guide.mobileSubtitle')}>
      <Step no={1} title={t('guide.mobileStep1Title')} why={t('guide.mobileStep1Why')}>
        <CmdBlock cmd={t('guide.mobileStep1Command')} />
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>
          {mobileOs === 'ios' ? t('guide.mobileStep1ReqIos') : t('guide.mobileStep1ReqAndroid')}
        </p>
      </Step>
      <Step no={2} title={t('guide.mobileStep2Title')} why={t('guide.mobileStep2Why')}>
        <TokenRow
          value={token}
          onChange={onTokenChange}
          placeholder={isEdit ? t('guide.tokenPlaceholderKeep') : t('guide.tokenPlaceholder')}
          bytes={32}
          onReveal={onReveal}
          revealing={revealing}
        />
        <CmdBlock cmd={cmd} copyDisabled={!token} />
        {isEdit && <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.editTokenKeepHint')}</p>}
      </Step>
      <Step no={3} title={t('guide.mobileStep3Title')}>
        <p className="m-0 text-[11px]" style={{ color: 'var(--muted-foreground)' }}>{t('guide.mobileStep3Note')}</p>
      </Step>
    </GuideShell>
  );
}
