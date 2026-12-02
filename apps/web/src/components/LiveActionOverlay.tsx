/**
 * Live action-trace overlay: draws "what the automation just did" on top of the live frame —
 * a mouse cursor gliding to the target, a click ripple, the target's box, and a human-readable
 * label chip ("点击 按钮「登录」").
 *
 * The overlay is a client-side layer ABOVE the <img>: the SUT DOM is never touched (the platform's
 * innerText assertions and AI vision screenshots depend on a clean page), and the animation lifetime
 * is ours to choose — a DOM-injected highlight lasted only as long as the action itself, usually
 * shorter than one screencast frame, so viewers never saw it.
 *
 * Events arrive on the same MJPEG connection as a second part type (Content-Type: application/json);
 * their coordinates are normalized 0..1 against the viewport the frame was captured from, so they are
 * mapped through the frame's object-contain letterbox onto the rendered image.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CSSProperties, RefObject } from 'react';

/** Wire shape produced by apps/api/src/execute/liveView.ts emitAction. */
export type LiveActionKind = 'click' | 'fill' | 'press' | 'select' | 'check' | 'scroll' | 'navigate' | 'back';

export interface LiveActionEvent {
  kind: LiveActionKind;
  /** Normalized 0..1 against the vw×vh viewport; absent when the target was not resolvable. */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** Human-readable target descriptor ("按钮「保存」"); never carries a typed value. */
  label?: string;
  ts: number;
  vw?: number;
  vh?: number;
}

const KINDS: ReadonlySet<string> = new Set<LiveActionKind>([
  'click', 'fill', 'press', 'select', 'check', 'scroll', 'navigate', 'back',
]);

/** Actions that happen "at a point" get the ripple; navigate/back/scroll are label-only. */
const RIPPLE_KINDS: ReadonlySet<LiveActionKind> = new Set<LiveActionKind>([
  'click', 'fill', 'press', 'select', 'check',
]);

const VERB_KEY: Record<LiveActionKind, string> = {
  click: 'cases:actionClick',
  fill: 'cases:actionFill',
  press: 'cases:actionPress',
  select: 'cases:actionSelect',
  check: 'cases:actionCheck',
  scroll: 'cases:actionScroll',
  navigate: 'cases:actionNavigate',
  back: 'cases:actionBack',
};

/** How long one action's trace stays on screen (the last event's timer). */
const HOLD_MS = 2500;

/** Action-trace part payload → event. Malformed JSON / unknown shape → null (the frame stream must never break). */
export function parseLiveAction(raw: Uint8Array): LiveActionEvent | null {
  try {
    const o = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') return null;
    const kind = o.kind;
    if (typeof kind !== 'string' || !KINDS.has(kind)) return null;
    if (typeof o.ts !== 'number' || !Number.isFinite(o.ts)) return null;
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const ev: LiveActionEvent = { kind: kind as LiveActionKind, ts: o.ts };
    const x = num(o.x);
    const y = num(o.y);
    const w = num(o.w);
    const h = num(o.h);
    const vw = num(o.vw);
    const vh = num(o.vh);
    if (x !== undefined) ev.x = x;
    if (y !== undefined) ev.y = y;
    if (w !== undefined) ev.w = w;
    if (h !== undefined) ev.h = h;
    if (vw !== undefined) ev.vw = vw;
    if (vh !== undefined) ev.vh = vh;
    if (typeof o.label === 'string' && o.label) ev.label = o.label;
    return ev;
  } catch {
    return null;
  }
}

/** The frame content rect inside the rendered image box (centered letterbox, object-contain geometry). */
interface Geometry {
  ox: number;
  oy: number;
  cw: number;
  ch: number;
}

const CHIP_STYLE: CSSProperties = {
  maxWidth: '90%',
  padding: '2px 6px',
  borderRadius: 4,
  background: 'rgba(0,0,0,0.78)',
  color: '#fff',
  fontSize: 11,
  lineHeight: '16px',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

export default function LiveActionOverlay({
  event,
  imgRef,
}: {
  event: LiveActionEvent | null;
  /** The <img> the overlay sits on; its client box is the drawn frame's box. */
  imgRef: RefObject<HTMLImageElement | null>;
}) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const [cur, setCur] = useState<LiveActionEvent | null>(null);
  const [visible, setVisible] = useState(false);
  const [geom, setGeom] = useState<Geometry | null>(null);

  // The latest event drives the overlay; it fades out HOLD_MS after the last action.
  useEffect(() => {
    if (!event) return;
    setCur(event);
    setVisible(true);
    const timer = setTimeout(() => setVisible(false), HOLD_MS);
    return () => clearTimeout(timer);
  }, [event]);

  // Letterbox math: the frame is imagery of a vw×vh viewport drawn with object-contain into the img box,
  // so the content rect is centered and scaled by min(boxW/vw, boxH/vh). In adaptive mode (w-full, height:auto)
  // the box aspect equals the viewport aspect and the same formula degenerates to zero offsets.
  useLayoutEffect(() => {
    const measure = () => {
      const img = imgRef.current;
      const host = hostRef.current;
      const boxW = img?.clientWidth || host?.clientWidth || 0;
      const boxH = img?.clientHeight || host?.clientHeight || 0;
      const vw = cur?.vw || img?.naturalWidth || 0;
      const vh = cur?.vh || img?.naturalHeight || 0;
      if (!boxW || !boxH || !vw || !vh) {
        setGeom(null);
        return;
      }
      const scale = Math.min(boxW / vw, boxH / vh);
      const cw = vw * scale;
      const ch = vh * scale;
      setGeom({ ox: (boxW - cw) / 2, oy: (boxH - ch) / 2, cw, ch });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    if (hostRef.current) ro.observe(hostRef.current);
    return () => ro.disconnect();
  }, [cur, imgRef]);

  const point = cur && geom && cur.x !== undefined && cur.y !== undefined
    ? { x: geom.ox + cur.x * geom.cw, y: geom.oy + cur.y * geom.ch }
    : null;
  const rect = cur && geom && point && cur.w !== undefined && cur.h !== undefined
    ? { left: point.x, top: point.y, width: cur.w * geom.cw, height: cur.h * geom.ch }
    : null;
  const verb = cur ? t(VERB_KEY[cur.kind]) : '';
  const label = cur?.label?.trim();
  // The mechanical path's label is the step's own instruction ("点击登录按钮") — don't double the verb.
  const text = cur ? (label ? (label.startsWith(verb) ? label : `${verb} ${label}`) : verb) : '';
  const labelStyle: CSSProperties = point
    ? { left: point.x, top: point.y < 34 ? point.y + 14 : point.y - 6, transform: point.y < 34 ? 'translate(-50%, 0)' : 'translate(-50%, -100%)' }
    : { left: '50%', top: 10, transform: 'translateX(-50%)' };

  return (
    <div ref={hostRef} className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      {visible && point && (
        <svg
          viewBox="0 0 16 20"
          width={16}
          height={20}
          style={{
            position: 'absolute',
            left: point.x,
            top: point.y,
            transition: 'left 220ms ease-out, top 220ms ease-out',
            filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.45))',
          }}
        >
          <path d="M1 1 L1 15.5 L4.6 12 L7.2 18 L9.4 16.9 L6.8 11 L11.6 10.6 Z" fill="#fff" stroke="#111" strokeWidth="1.1" strokeLinejoin="round" />
        </svg>
      )}

      {cur && (
        <div
          key={cur.ts}
          className="absolute inset-0"
          style={{ opacity: visible ? 1 : 0, transition: 'opacity 300ms ease-out' }}
        >
          {RIPPLE_KINDS.has(cur.kind) && point && (
            <span
              style={{
                position: 'absolute',
                left: point.x,
                top: point.y,
                width: 44,
                height: 44,
                marginLeft: -22,
                marginTop: -22,
                borderRadius: '50%',
                border: '2px solid #ff4d4f',
                background: 'rgba(255,77,79,0.18)',
                animation: 'live-ripple 600ms ease-out forwards',
              }}
            />
          )}
          {rect && (
            <div
              style={{
                position: 'absolute',
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                boxSizing: 'border-box',
                border: '2px solid #ff4d4f',
                borderRadius: 3,
                background: 'rgba(255,77,79,0.10)',
                animation: 'live-target-pulse 1.2s ease-in-out infinite',
              }}
            />
          )}
          <div style={{ position: 'absolute', ...labelStyle, ...CHIP_STYLE }}>{text}</div>
        </div>
      )}
    </div>
  );
}
