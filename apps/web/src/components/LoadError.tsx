import { useTranslation } from 'react-i18next';

/**
 * Failure state for a loaded region: a failed request must not look like "there is nothing here".
 * Callers render this instead of the empty state and hand in a retry action.
 */
export default function LoadError({ onRetry, message }: { onRetry: () => void; message?: string }) {
  const { t } = useTranslation();
  return (
    <div style={{ textAlign: 'center', padding: 20, color: 'var(--destructive)', fontSize: 12 }}>
      <div>{message ?? t('common:loadFailed')}</div>
      <button
        onClick={onRetry}
        className="rounded text-[12px]"
        style={{ marginTop: 8, padding: '4px 12px', border: '1px solid var(--border)', background: 'var(--popover)', color: 'var(--primary)', cursor: 'pointer' }}
      >
        {t('common:retry')}
      </button>
    </div>
  );
}
