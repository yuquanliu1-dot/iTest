/**
 * Single source for the recorder auth token.
 *
 * Three places used to inline `process.env.RECORDER_TOKEN_SECRET ?? 'dev-secret-change-me'` independently
 * (recorder/ws.ts, routes/secrets.ts, routes/recorder.ts). A production deploy that forgot the env var silently
 * fell back to a public constant — and that constant is the Bearer secret guarding `/steps/secrets/:stepId`,
 * which decrypts the stored step secret. Only ws.ts warned; the two routes did not.
 *
 * Match auth.service.ts's rule: a missing or default secret is a production misconfiguration (fail closed),
 * not a silent default. Dev/test keep the dev default so local runs and tests work unconfigured.
 */
const DEV_DEFAULT = 'dev-secret-change-me';

export function getRecorderSecret(): string {
  const value = process.env.RECORDER_TOKEN_SECRET;
  if (!value || value === DEV_DEFAULT) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RECORDER_TOKEN_SECRET must be set to a non-default value in production');
    }
    return DEV_DEFAULT;
  }
  return value;
}
