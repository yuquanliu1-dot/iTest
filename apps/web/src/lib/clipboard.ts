/** Copy text to the system clipboard, returning success (callers toast based on it).
 *  navigator.clipboard is only available in secure contexts (https / localhost): when accessed over http://LAN-IP
 *  it is undefined, and the property access throws a TypeError synchronously — before .catch is attached, presenting as "click does nothing".
 *  Try the clipboard API first; fall back to the execCommand temporary-textarea approach when unavailable/rejected.
 *
 *  The fallback must mount its textarea inside the open modal, not document.body: a focus-trapping
 *  dialog (Radix) yanks focus back the instant the body-level textarea is focused, which drops the
 *  selection — execCommand then returns true while copying nothing (observed on http://LAN-IP where
 *  the clipboard API is unavailable, i.e. every prod deployment). */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied etc. → fall back to execCommand
  }
  try {
    // aria-modal dialogs are the focus traps that break the body-level fallback; mount inside one when present.
    const host = document.querySelector('[role="dialog"][aria-modal="true"]')
      ?? document.querySelector('[role="dialog"]')
      ?? document.body;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    host.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
