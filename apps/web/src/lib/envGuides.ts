/**
 * Pure helpers for the desktop/mobile object config guides: token generation, copy-ready
 * relay/proxy commands, and the raw-error → "what to do next" mapping. i18n-agnostic —
 * placeholders are passed in by the caller (see pages/EnvironmentGuides.tsx).
 */

/** Step-1 desktop command from infra/desktop-node (language-neutral, so a constant, not i18n). */
export const DESKTOP_DEBUG_CMD = './myapp --remote-debugging-port=9333 --remote-allow-origins=*';

/** crypto.getRandomValues → hex; bytes=24 aligns with `openssl rand -hex 24` (48 chars). */
export function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Relay start command; empty port falls back to the relay default 9444, empty token keeps the localized placeholder. */
export function relayCommand(relayPort: string, token: string, tokenPlaceholder: string): string {
  return `RELAY_TOKEN=${token || tokenPlaceholder} RELAY_PORT=${relayPort.trim() || '9444'} CDP_PORT=9333 node relay.mjs`;
}

/** Windows cmd.exe variant: `VAR=value command` prefixes are POSIX-only there, so set the vars with
 *  `set` first. Joined with `&&` into ONE line on purpose — this string is both displayed and copied,
 *  and users paste it whole; a multi-line block would render as one line (CSS collapses \n) and then
 *  fail when executed. (cmd supports &&; PowerShell 5.1 does not.)
 *
 *  Each assignment is quoted (`set "K=V"`) on purpose: in cmd, `set K=V && next` stores the value
 *  INCLUDING the space before `&&`. A trailing space on RELAY_TOKEN makes every request fail auth
 *  with "bad/missing token" while the token looks identical on screen. Quoting ends the value at the
 *  closing quote, so no stray whitespace can sneak in. */
export function relayCommandWin(relayPort: string, token: string, tokenPlaceholder: string): string {
  return [
    `set "RELAY_TOKEN=${token || tokenPlaceholder}"`,
    `set "RELAY_PORT=${relayPort.trim() || '9444'}"`,
    'set "CDP_PORT=9333"',
    'node relay.mjs',
  ].join(' && ');
}

/** agent-device proxy start command (fixed --daemon-auth-token mode from docs/remote-device-machine.md). */
export function proxyCommand(token: string, tokenPlaceholder: string): string {
  return `agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token ${token || tokenPlaceholder}`;
}

export type ProbeHintKey = 'hintRelayDown' | 'hintTokenMismatch' | 'hintAppNotRunning';

/** Raw probe error → i18n key of the "what to do next" hint; null means show the raw error only.
 *  Order matters: the relay's 502 (it is up, the app's DevTools port is not) must be classified
 *  before the reachability patterns — its body carries ECONNREFUSED too, but that refusal is on
 *  the relay's own loopback, not between the platform and the relay. Auth is checked last. */
export function probeFailureHint(error: string): ProbeHintKey | null {
  if (/502|Bad Gateway|cannot reach the app DevTools port/i.test(error)) return 'hintAppNotRunning';
  if (/ECONNREFUSED|fetch failed|ETIMEDOUT|timeout/i.test(error)) return 'hintRelayDown';
  if (/401|Unauthorized|Invalid proxy token/i.test(error)) return 'hintTokenMismatch';
  return null;
}
