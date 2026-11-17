import { useTranslation } from 'react-i18next';

/**
 * Execution-platform badge for plan rows.
 *
 * Web stays unmarked — it is the product default and the platform every case used to be — so a
 * web-only plan keeps its quiet look. Only the non-web platforms get a chip, matching the
 * assistant's staging panel (which badges desktop only).
 *
 * Desktop = primary outline, mobile = warning outline.
 */
export default function PlatformBadge({ platform }: { platform?: string | null }) {
  const { t } = useTranslation();
  if (platform !== 'desktop' && platform !== 'mobile') return null;
  const tone = platform === 'desktop' ? 'primary' : 'warning';
  return (
    <span
      className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
      style={{ border: `1px solid var(--${tone})`, color: `var(--${tone})`, background: 'var(--popover)' }}
      title={t('cases:platform')}
    >
      {t(platform === 'desktop' ? 'cases:platformDesktop' : 'cases:platformMobile')}
    </span>
  );
}
