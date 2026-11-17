import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { copyTextToClipboard } from './clipboard';

describe('copyTextToClipboard', () => {
  const originalExec = document.execCommand;

  beforeEach(() => {
    // Simulate a LAN-HTTP page: navigator.clipboard is absent (non-secure context)
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });

  afterEach(() => {
    document.execCommand = originalExec;
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.body.innerHTML = '';
  });

  it('uses the clipboard API when available (secure context)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await expect(copyTextToClipboard('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('falls back to execCommand in non-secure contexts', async () => {
    const exec = vi.fn().mockReturnValue(true);
    document.execCommand = exec;
    await expect(copyTextToClipboard('cmd text')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('returns false when the fallback throws', async () => {
    document.execCommand = vi.fn(() => { throw new Error('copy blocked'); });
    await expect(copyTextToClipboard('x')).resolves.toBe(false);
  });

  // Radix Dialog traps focus: a textarea appended to document.body loses the selection the
  // moment it is focused, so execCommand copies nothing. The helper must mount the textarea
  // inside the open dialog (or the active element's subtree) instead.
  it('mounts the fallback textarea inside the open dialog, not document.body', async () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);

    let parentAtCopy: Element | null = null;
    document.execCommand = vi.fn(() => {
      parentAtCopy = document.querySelector('textarea')?.parentElement ?? null;
      return true;
    });

    await copyTextToClipboard('in-dialog');
    expect(parentAtCopy).toBe(dialog);
  });

  it('falls back to document.body when no dialog is open', async () => {
    let parentAtCopy: Element | null = null;
    document.execCommand = vi.fn(() => {
      parentAtCopy = document.querySelector('textarea')?.parentElement ?? null;
      return true;
    });
    await copyTextToClipboard('no-dialog');
    expect(parentAtCopy).toBe(document.body);
  });
});