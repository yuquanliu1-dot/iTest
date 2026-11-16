import type { Locator } from '@itest/shared';

/** One accessibility node of a mobile screen.
 *  `ref` is the snapshot ref minted by the agent-device daemon (`e12`); it is the precise
 *  action target for the next interaction and is preferred over the rect center. */
export interface AccessibilityNode {
  accessibilityId?: string;
  label?: string;
  role?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  text?: string;
  ref?: string;
}

export interface AccessibilitySnapshot {
  nodes: AccessibilityNode[];
}

export function snapshotToLocators(node: AccessibilityNode): Locator[] {
  const out: Locator[] = [];
  if (node.accessibilityId) out.push({ strategy: 'accessibilityId', value: node.accessibilityId });
  if (node.label) out.push({ strategy: 'label', value: node.label });
  if (node.role && node.bounds) {
    const cx = node.bounds.x + node.bounds.width / 2;
    const cy = node.bounds.y + node.bounds.height / 2;
    out.push({ strategy: 'predicate', value: `role==${node.role} && bounds.center==(${cx},${cy})` });
  }
  return out;
}

export function findBounds(
  snapshot: AccessibilitySnapshot,
  predicate: (n: AccessibilityNode) => boolean,
): { x: number; y: number; width: number; height: number } | null {
  for (const n of snapshot.nodes) {
    if (predicate(n) && n.bounds) return n.bounds;
  }
  return null;
}

/** Locator match against a snapshot node.
 *  Mobile locators live in the accessibility tree, so css/xpath/predicate (web-only strategies)
 *  never match here — they are reported as "element not found" by the caller. */
export function matchLocator(l: Locator, n: AccessibilityNode): boolean {
  if (l.strategy === 'accessibilityId') return n.accessibilityId === l.value;
  if (l.strategy === 'testId') return n.accessibilityId === l.value;
  if (l.strategy === 'label') return n.label === l.value;
  if (l.strategy === 'text') return n.text === l.value;
  if (l.strategy === 'role') return n.role === l.value;
  return false;
}
