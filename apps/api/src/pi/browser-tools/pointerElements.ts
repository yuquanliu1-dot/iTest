/**
 * Custom clickable elements (the "非原生控件" gap).
 *
 * Why this exists (prod228 2026-12-01, SOC 大屏「通报总数」卡片): the number that opens the detail page is a
 * `<div class="val">0</div>` — a Vue @click target with `cursor:pointer`, no role, no tabindex. The element list
 * only enumerates native controls (button/input/textarea/select/a[href]/[role=…]/[tabindex]), so such an element
 * was **absent from the list altogether**: the model could not address it, and the only thing it could do was guess
 * a positional selector. The click then worked, but the page did not change (the new tab was invisible to it), and
 * the session reported a false-positive defect.
 *
 * How the target is addressed: Playwright's AI aria snapshot marks pointer elements with `cursor=pointer` and
 * assigns them an exact ref (`[ref=e4]`). `aria-ref=e4` hits that one element and nothing else — the CSS
 * alternative does not: `div.val` matches every card on the screen, and the usual disambiguators
 * (`:has-text("0")`, `:nth-of-type(k)`) are either ambiguous or exactly the positional selectors the platform
 * rejects. So the ref is the handle; the text/box are for the model to tell the cards apart.
 *
 * Universality: nothing here is specific to cards or numbers. Any element the SUT makes clickable without a
 * native control (div/span/svg/icon wrappers, table cells, chart slices) lands in the same bucket, and the
 * platform decides membership by the computed `cursor:pointer` the page itself declares — not by a fixed tag list.
 *
 * Selection (prod228 2026-12-02, SOC 态势感知 big screen): taking the first N pointer refs in snapshot order
 * starves the list on pages whose pointer nodes start with structural wrappers — the first 8 refs there were
 * anonymous full-height layout strips, while the 20 clickable event cards sat at positions 9-30 and never
 * reached the model. Without a handle the model guessed a CSS class, hit moving/off-screen matches and burned
 * turns on viewport errors. So: resolve a wider candidate pool, then rank named elements (text/aria-label) ahead
 * of anonymous ones before the cap — an anonymous node is still usable via its box against the screenshot, but
 * a named one is always more actionable.
 */
import type { Page } from 'playwright-core';

/** Cap on the reported custom clickables (a dense dashboard would otherwise flood the model). */
export const POINTER_MAX = 8;

/** How many snapshot pointer refs one observe may resolve. Each ref costs one page roundtrip, so the pool is
 *  bounded; pages with more pointer nodes than this still get the first POINTER_SCAN_MAX by snapshot order. */
export const POINTER_SCAN_MAX = 40;

/** One custom clickable element, addressed by its AI-snapshot ref. */
export interface PointerEntry {
  /** Actionable target: `aria-ref=eN` (only the most recent observe's refs resolve). */
  ref: string;
  tag: string;
  /** Visible text or aria-label (capped) — the model's only way to tell two look-alike cards apart. */
  text?: string;
  /** Viewport-normalized box (aligned with the screenshot), main frame only. */
  box?: [number, number, number, number];
}

/**
 * The AI snapshot's pointer markers → refs.
 *
 * Format (Playwright AI mode, verified on prod228): `- generic [ref=e4] [cursor=pointer]: "0"`. The marker may
 * sit before or after the ref depending on the element's accessible name, so both are located independently on
 * the line. Frame-scoped refs (`f1e32`) are skipped: they live in an iframe, whose coordinates are frame-relative
 * and whose element list the platform does not enumerate either.
 */
export function extractPointerRefs(snapshot: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const line of snapshot.split('\n')) {
    if (!line.includes('cursor=pointer')) continue;
    const m = /\[ref=([^\]]+)\]/.exec(line);
    if (!m) continue;
    const ref = m[1]!;
    if (ref.startsWith('f') || seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

/** In-page read of one resolved element (anonymous arrow on purpose: a named function would break under tsx's keepNames injection). */
function readPointerInfo() {
  return (el: Element) => {
    const he = el as HTMLElement;
    const r = he.getBoundingClientRect();
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const tag = he.tagName.toLowerCase();
    const role = (he.getAttribute('role') || '').toLowerCase();
    // "Already in the element list" = the native-control query in elementDump.ts would have picked it up.
    const native =
      tag === 'button' ||
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      (tag === 'a' && he.hasAttribute('href')) ||
      role === 'button' ||
      role === 'link' ||
      role === 'textbox' ||
      role === 'combobox' ||
      he.hasAttribute('tabindex');
    return {
      tag,
      native,
      label: ((he.innerText || he.textContent || '').replace(/\s+/g, ' ').trim() ||
        (he.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim()
      ).slice(0, 40),
      visible: r.width >= 2 && r.height >= 2 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw,
      box: [
        Math.round(Math.min(1000, Math.max(0, (r.left / vw) * 1000))),
        Math.round(Math.min(1000, Math.max(0, (r.top / vh) * 1000))),
        Math.round(Math.min(1000, Math.max(0, (r.right / vw) * 1000))),
        Math.round(Math.min(1000, Math.max(0, (r.bottom / vh) * 1000))),
      ],
    };
  };
}

/** One observe's custom clickables + honest truncation bookkeeping: a capped list must not read as "that's all". */
export interface PointerCollection {
  items: PointerEntry[];
  /** Resolvable non-native visible candidates before the POINTER_MAX cap (the real supplement size). */
  total: number;
  /** True when `items` was cut at POINTER_MAX. */
  capped: boolean;
  /** True when the snapshot carried more pointer refs than POINTER_SCAN_MAX: `total` is then a floor, not the page truth. */
  scanCapped: boolean;
}

/**
 * Resolve the snapshot's pointer refs into entries the model can act on.
 *
 * Resolution is one roundtrip per ref (the aria-ref map lives in the driver, so the locator resolves without a
 * page call; the read is the roundtrip). Refs that no longer resolve (stale snapshot) or that the native element
 * list already covers are dropped — the list stays a *supplement*, never a duplicate of the element list.
 *
 * The cap is applied *after* resolution and ranking, not to the raw snapshot order: whatever a page puts first
 * (layout wrappers, decoration) must not consume the whole budget before the named, actionable elements are seen.
 */
export async function collectPointerElements(page: Page, snapshot: string): Promise<PointerCollection> {
  const allRefs = extractPointerRefs(snapshot);
  const refs = allRefs.slice(0, POINTER_SCAN_MAX);
  if (refs.length === 0) return { items: [], total: 0, capped: false, scanCapped: false };
  const resolved = await Promise.all(
    refs.map(async (ref): Promise<PointerEntry | null> => {
      try {
        const info = await page.locator(`aria-ref=${ref}`).first().evaluate(readPointerInfo());
        if (!info || info.native || !info.visible) return null;
        return {
          ref,
          tag: info.tag,
          ...(info.label ? { text: info.label } : {}),
          box: info.box as [number, number, number, number],
        } satisfies PointerEntry;
      } catch {
        return null;
      }
    }),
  );
  const candidates = resolved.filter((e): e is PointerEntry => e !== null);
  const named = candidates.filter((e) => e.text);
  const anonymous = candidates.filter((e) => !e.text);
  const items = [...named, ...anonymous].slice(0, POINTER_MAX);
  return {
    items,
    total: candidates.length,
    capped: candidates.length > items.length,
    scanCapped: allRefs.length > refs.length,
  };
}

/** Pointer entries → model text (the supplement to the element list). */
export function renderPointerElements(collection: PointerCollection): string {
  if (collection.items.length === 0) return '';
  const count = collection.scanCapped
    ? `共 ${collection.total} 个以上`
    : `共 ${collection.total} 个`;
  const cap = collection.capped ? `，清单只列前 ${collection.items.length} 个` : '';
  const lines = collection.items.map((e) => {
    const box = e.box ? ` box=[${e.box.join(',')}]` : '';
    const text = e.text ? ` 「${e.text}」` : '';
    return `- ${e.ref} ${e.tag}${text}${box}`;
  });
  return `可点击但非原生控件（${count}${cap}；元素清单里没有的卡片/数字/图标等，用 ref 直接作 target）：\n${lines.join('\n')}`;
}
