import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PointerEvent as ReactPointerEvent } from 'react';
import Icon from './Icon';
import LiveActionOverlay, { parseLiveAction, type LiveActionEvent } from './LiveActionOverlay';
import { Dialog, DialogContent } from './ui/Modal';

/** Frame form: live = real-time stream, replay = recording replay, frozen = ended and frozen. Only the badge text/dot color differ. */
export type LiveViewMode = 'live' | 'replay' | 'frozen';

const BADGE: Record<LiveViewMode, { text: string; dot: string }> = {
  live: { text: 'cases:live', dot: 'var(--destructive)' },
  replay: { text: 'cases:replay', dot: 'var(--info)' },
  frozen: { text: 'cases:ended', dot: 'var(--muted-foreground)' },
};

/** Frame height bounds (px). The default 220 matches the pre-redesign value; the drag handle sits below. */
const DEFAULT_H = 220;
const MIN_H = 120;
const MAX_H = 640;

function ModeBadge({ mode }: { mode: LiveViewMode }) {
  const { t } = useTranslation();
  const badge = BADGE[mode];
  return (
    <span
      className="absolute left-1.5 top-1.5 flex items-center gap-1 rounded-full px-1.5 py-px text-[10px]"
      style={{ background: 'rgba(0,0,0,0.55)', color: '#fff' }}
    >
      <span className="inline-block size-1.5 rounded-full" style={{ background: badge.dot }} />
      {t(badge.text)}
    </span>
  );
}

/** Framing guard: no parseable part within this many accumulated bytes → drop the buffer (malformed stream). */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/**
 * One complete MJPEG part from the front of buf[0..len).
 * Returns { kind, body, consumed } when a full part (header + Content-Length bytes + trailing \r\n)
 * has arrived, null while incomplete, 'reset' when the stream is unframable (missing Content-Length /
 * runaway buffer) — the caller then drops the accumulation instead of growing it unbounded.
 * Every part this API writes carries Content-Length (liveView.ts resSubscriber + replay), so length-based
 * framing is exact; the body bytes are copied out because the caller reuses the buffer.
 * Two part kinds share the stream: image/jpeg frames and application/json action-trace events.
 */
export function takeMjpegPart(
  buf: Uint8Array<ArrayBuffer>,
  len: number,
): { kind: 'frame' | 'action'; body: Uint8Array<ArrayBuffer>; consumed: number } | null | 'reset' {
  let headEnd = -1;
  outer: for (let i = 0; i + 4 <= len; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      headEnd = i;
      break outer;
    }
  }
  if (headEnd < 0) return len > MAX_BUFFERED_BYTES ? 'reset' : null;
  const head = new TextDecoder().decode(buf.subarray(0, headEnd));
  const m = /Content-Length:\s*(\d+)/i.exec(head);
  if (!m) return 'reset';
  const start = headEnd + 4;
  const end = start + Number(m[1]);
  if (len < end + 2) return null; // body + trailing \r\n not fully arrived
  const kind = /Content-Type:\s*application\/json/i.test(head) ? 'action' : 'frame';
  return { kind, body: buf.slice(start, end), consumed: end + 2 };
}

/**
 * Frame-only view of takeMjpegPart (kept for callers/tests that predate action-trace parts).
 * An action part returns null here — the stream reader must use takeMjpegPart to consume it.
 */
export function takeMjpegFrame(
  buf: Uint8Array<ArrayBuffer>,
  len: number,
): { frame: Uint8Array<ArrayBuffer>; consumed: number } | null | 'reset' {
  const part = takeMjpegPart(buf, len);
  if (part === null || part === 'reset') return part;
  if (part.kind === 'action') return null;
  return { frame: part.body, consumed: part.consumed };
}

/** Browser live view (playground): the MJPEG multipart stream is read with fetch + AbortController and each
 *  completed frame is handed to the <img> as a blob URL. A native <img src> can NOT be aborted — Chrome keeps
 *  the stream connection alive through DOM removal, SPA route changes and even full page navigation, so the
 *  connection kept receiving the full frame stream (and being counted as a viewer server-side, keeping the pump
 *  at the viewed tier with highlight injection) until the source was torn down — the prod228 "ghost connection"
 *  root cause (2026-11-19 attribution). abort() in the cleanup is the only thing that actually closes it.
 *  Contract kept from the <img src> era: the server winding the stream down = the last frame freezes (a clean
 *  end fires no error, same as native), retry=true remounts the reader after 2s on a genuine failure (404 while
 *  cross-replica queuing is temporary) with ?r=N making the re-issue explicit. Clicking the frame (or the zoom
 *  button) opens a fullscreen dialog fed from the SAME in-memory latest frame — no second request at all (the
 *  old same-src trick leaned on browser in-flight reuse; with the reader there is simply nothing to request).
 *  No frame yet → the dialog shows "unavailable"; it turns live the moment the first frame lands. */
export default function LiveViewImg({
  url,
  mode = 'live',
  retry = false,
  onFrameHeightChange,
  onFrameVisibleChange,
}: {
  url: string;
  mode?: LiveViewMode;
  retry?: boolean;
  /** Adaptive mode (used by the detail page's side-by-side layout): passing onFrameHeightChange enables it —
   *  the frame stretches proportionally to its column width (w-full + height:auto), zero padding and zero cropping inside the box;
   *  the actually rendered height is handed back to the page via callback (on img load + ResizeObserver as a fallback for geometry changes;
   *  side-by-side grid column-width changes don't trigger window resize, so RO is required).
   *  Omitting it keeps old behavior (w-full filling the column, maxHeight cap + drag handle). */
  onFrameHeightChange?: (h: number) => void;
  /** Whether the frame window exists (true on mount, false when the stream breaks and the frame is removed) — the side-by-side layout decides based on this. */
  onFrameVisibleChange?: (visible: boolean) => void;
}) {
  const { t } = useTranslation();
  const [broken, setBroken] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** objectURL of the latest decoded frame; null until the first frame lands (thumbnail blank, dialog "unavailable"). */
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const frameUrlRef = useRef<string | null>(null);
  /** Latest action-trace event from the same multipart stream (the overlay draws it above the frame). */
  const [action, setAction] = useState<LiveActionEvent | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const zoomImgRef = useRef<HTMLImageElement>(null);
  // Adaptive = the page needs the frame's true height to align with the session-process card; fixed-height mode (default 220, draggable) is for other usages.
  const adaptive = onFrameHeightChange != null;
  const [innerHeight, setInnerHeight] = useState(DEFAULT_H);
  const height = innerHeight;
  const applyHeight = (h: number) => {
    setInnerHeight(h);
    onFrameHeightChange?.(h);
  };
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);
  // Height reporting: take the img's rendered height (under width:100% + height:auto that's column width / frame aspect ratio).
  // onLoad covers first load and every subsequent frame swap; RO covers geometry changes between frames.
  useEffect(() => {
    if (!adaptive || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const h = imgRef.current?.clientHeight ?? 0;
      if (h > 0) onFrameHeightChange?.(h);
    });
    if (imgRef.current) ro.observe(imgRef.current);
    return () => ro.disconnect();
  }, [adaptive, attempt, onFrameHeightChange]);
  const reportFrameHeight = () => {
    const h = imgRef.current?.clientHeight ?? 0;
    if (h > 0) onFrameHeightChange?.(h);
  };
  useEffect(() => {
    if (!broken || !retry) return;
    const timer = setTimeout(() => {
      setAttempt((a) => a + 1);
      setBroken(false);
    }, 2000);
    return () => clearTimeout(timer);
  }, [broken, retry]);
  // Frame-window visibility reporting: mounted/source switched → frame exists; stream broke, frame removed → false; unmount (including frame removal on session switch) cleanup → false —
  // this component owns the truth end to end, so the page doesn't need to zero it itself on session switch (the parent effect runs later than the child's and would swallow the report).
  useEffect(() => {
    onFrameVisibleChange?.(!broken);
    return () => onFrameVisibleChange?.(false);
  }, [broken, url, onFrameVisibleChange]);

  // The stream reader. Deps [src, broken]: a retry flips broken back to false with a fresh ?r=N src → refetch;
  // cleanup aborts the in-flight fetch, which is what actually closes the TCP connection (see doc comment).
  const src = attempt === 0 ? url : `${url}${url.includes('?') ? '&' : '?'}r=${attempt}`;
  useEffect(() => {
    if (broken) return;
    setAction(null); // a new source (session switch / retry) starts with a clean trace
    const ctrl = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(src, { credentials: 'include', signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`live stream HTTP ${res.status}`);
        const reader = res.body.getReader();
        let buf = new Uint8Array(64 * 1024);
        let len = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (cancelled) return;
          if (done) return; // clean end: freeze on the last frame (native <img> fired no error either)
          if (len + value.length > buf.length) {
            const grown = new Uint8Array(Math.max(buf.length * 2, len + value.length));
            grown.set(buf.subarray(0, len));
            buf = grown;
          }
          buf.set(value, len);
          len += value.length;
          for (;;) {
            const part = takeMjpegPart(buf, len);
            if (part === null) break;
            if (part === 'reset') {
              len = 0;
              break;
            }
            buf.copyWithin(0, part.consumed, len);
            len -= part.consumed;
            // Action-trace part: feeds the overlay only — it must not touch the frame (no blob URL, no <img> swap).
            if (part.kind === 'action') {
              const ev = parseLiveAction(part.body);
              if (ev) setAction(ev);
              continue;
            }
            const next = URL.createObjectURL(new Blob([part.body], { type: 'image/jpeg' }));
            const prev = frameUrlRef.current;
            frameUrlRef.current = next;
            setFrameUrl(next);
            if (prev) URL.revokeObjectURL(prev); // the img has a whole frame period (≥200ms) to have switched off it
          }
        }
      } catch {
        if (!cancelled && !ctrl.signal.aborted) setBroken(true);
      }
    })();
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [src, broken]);
  // Last frame's blob lives until unmount (frozen display + zoom dialog depend on it).
  useEffect(
    () => () => {
      if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
    },
    [],
  );
  if (broken) return null;

  /** Open the zoom dialog: fed from the same latest-frame state as the thumbnail — no request involved. */
  const openZoom = () => setZoomed(true);

  const onHandleDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = { startY: e.clientY, startH: height };
    document.body.style.userSelect = 'none';
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    applyHeight(Math.min(MAX_H, Math.max(MIN_H, d.startH + (e.clientY - d.startY))));
  };
  const onHandleUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    document.body.style.userSelect = '';
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  return (
    <>
      <div
        className="relative cursor-zoom-in overflow-hidden rounded-[var(--radius-sm)]"
        style={{ border: '1px solid var(--border)', background: 'var(--popover)' }}
        onClick={openZoom}
        role="button"
        tabIndex={0}
        aria-label={t('cases:zoomStage')}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openZoom(); } }}
      >
        <img
          ref={imgRef}
          src={frameUrl ?? undefined}
          onLoad={reportFrameHeight}
          alt={t(BADGE[mode].text)}
          className={adaptive ? 'block w-full' : 'block w-full object-contain'}
          style={adaptive ? { width: '100%' } : { maxHeight: height }}
        />
        <LiveActionOverlay event={action} imgRef={imgRef} />
        <ModeBadge mode={mode} />
        <span
          className="absolute right-1.5 top-1.5 flex items-center rounded-full px-1.5 py-px"
          style={{ background: 'rgba(0,0,0,0.55)', color: '#fff' }}
        >
          <Icon name="maximize" size={11} />
        </span>
      </div>

      {/* Drag handle: adjusts frame height. Placed below the frame to avoid conflicting with click-to-zoom.
          Hit area 14px (the thin line is only 1px — invisible and unclickable for users), with a short dash in the middle as a visual grip.
          Not rendered in adaptive mode — height is decided by the frame aspect ratio; manual resizing would invite the padding back. */}
      {!adaptive && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('common:dragToResizeImage')}
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          className="flex shrink-0 cursor-row-resize items-center justify-center"
          style={{ height: 14, touchAction: 'none', marginTop: 2 }}
        >
          <div
            style={{
              width: 36,
              height: 3,
              borderRadius: 2,
              background: 'var(--border)',
            }}
          />
        </div>
      )}

      <Dialog open={zoomed} onOpenChange={(o) => !o && setZoomed(false)}>
        <DialogContent
          style={{
            maxWidth: 'calc(100vw - 48px)',
            width: 'auto',
            background: 'transparent',
            border: 'none',
            boxShadow: 'none',
            padding: 0,
          }}
        >
          <div className="relative">
            {frameUrl ? (
              <img
                ref={zoomImgRef}
                src={frameUrl}
                alt={t(BADGE[mode].text)}
                className="block rounded-[6px] object-contain"
                style={{ maxWidth: 'calc(100vw - 48px)', maxHeight: 'calc(100vh - 100px)' }}
              />
            ) : (
              <div
                className="flex items-center justify-center rounded-[6px]"
                style={{ width: 320, height: 180, background: 'var(--muted)', color: 'var(--muted-foreground)', fontSize: 13 }}
              >
                {t('cases:liveViewUnavailable')}
              </div>
            )}
            {frameUrl && <LiveActionOverlay event={action} imgRef={zoomImgRef} />}
            <ModeBadge mode={mode} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
