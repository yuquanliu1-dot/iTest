import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import LiveViewImg, { takeMjpegFrame, takeMjpegPart } from './LiveViewImg';
import { parseLiveAction } from './LiveActionOverlay';
import '../i18n';

/** The <img> in the zoom dialog (distinguished from the thumbnail <img>: that one lives inside the dialog). */
function zoomImage(): HTMLImageElement | null {
  const dialog = document.querySelector('[role="dialog"]');
  const imgs = Array.from(dialog?.querySelectorAll('img') ?? []) as HTMLImageElement[];
  return imgs[0] ?? null;
}

/** The thumbnail <img> in the card (the one not inside the dialog). */
function thumbImage(): HTMLImageElement | null {
  const all = Array.from(document.querySelectorAll('img')) as HTMLImageElement[];
  return all.find((el) => !el.closest('[role="dialog"]')) ?? null;
}

/** One complete MJPEG part: header (with Content-Length) + body + trailing \r\n. */
function mjpegPart(bodyLen = 3): Uint8Array<ArrayBuffer> {
  const head = new TextEncoder().encode(
    `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${bodyLen}\r\n\r\n`,
  );
  const all = new Uint8Array(head.length + bodyLen + 2);
  all.set(head, 0);
  all.set(new Uint8Array(bodyLen), head.length);
  all.set(new TextEncoder().encode('\r\n'), head.length + bodyLen);
  return all;
}

/** One complete action-trace part (application/json on the same multipart stream). */
function actionPartOf(ev: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  const body = new TextEncoder().encode(JSON.stringify(ev));
  const head = new TextEncoder().encode(
    `--frame\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
  );
  const all = new Uint8Array(head.length + body.length + 2);
  all.set(head, 0);
  all.set(body, head.length);
  all.set(new TextEncoder().encode('\r\n'), head.length + body.length);
  return all;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

/** A stream whose body is fully available up-front (array of chunks). */
function streamFrom(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

/** A stream that stays open until the test pushes/closes it explicitly. */
function controlledStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (c: Uint8Array) => void;
  close: () => void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  return { stream, push: (c) => controller.enqueue(c), close: () => controller.close() };
}

describe('takeMjpegFrame parser', () => {
  /** Narrow the union: fail loudly on null / 'reset' so the returned shape is usable below. */
  function frameOf(r: ReturnType<typeof takeMjpegFrame>): { frame: Uint8Array; consumed: number } {
    if (!r || r === 'reset') throw new Error('expected a complete frame');
    return r;
  }

  it('null while the part is incomplete (header partial / body partial / trailing \\r\\n missing)', () => {
    const part = mjpegPart(3);
    expect(takeMjpegFrame(part.subarray(0, 10), 10)).toBeNull(); // no \r\n\r\n yet
    expect(takeMjpegFrame(part.subarray(0, part.length - 2), part.length - 2)).toBeNull(); // body not fully arrived
  });

  it('extracts a complete frame and consumed covers header + body + trailing \\r\\n', () => {
    const part = mjpegPart(3);
    const two = concat(part, part);
    const r = frameOf(takeMjpegFrame(two, two.length));
    expect(r.frame.length).toBe(3);
    expect(r.consumed).toBe(part.length);
    // second call consumes the remaining part from the same buffer
    const rest = two.subarray(r.consumed);
    expect(frameOf(takeMjpegFrame(rest, rest.length)).frame.length).toBe(3);
  });

  it("'reset' when the part header has no Content-Length (unframable)", () => {
    const bad = new TextEncoder().encode('--frame\r\nContent-Type: image/jpeg\r\n\r\n\x01\x02\x03\r\n');
    expect(takeMjpegFrame(bad, bad.length)).toBe('reset');
  });

  it("'reset' when no parseable part exceeds the buffering guard (runaway buffer)", () => {
    const junk = new Uint8Array(8 * 1024 * 1024 + 1); // > MAX_BUFFERED_BYTES, no \r\n\r\n inside
    expect(takeMjpegFrame(junk, junk.length)).toBe('reset');
  });
});

describe('takeMjpegPart（帧 + 动作事件 part）', () => {
  function partOf(r: ReturnType<typeof takeMjpegPart>): { kind: 'frame' | 'action'; body: Uint8Array; consumed: number } {
    if (!r || r === 'reset') throw new Error('expected a complete part');
    return r;
  }

  it('distinguishes frame and action parts by Content-Type', () => {
    const frame = mjpegPart(3);
    const fr = partOf(takeMjpegPart(frame, frame.length));
    expect(fr.kind).toBe('frame');
    expect(fr.body.length).toBe(3);
    expect(fr.consumed).toBe(frame.length);

    const action = actionPartOf({ kind: 'click', ts: 7 });
    const ar = partOf(takeMjpegPart(action, action.length));
    expect(ar.kind).toBe('action');
    expect(JSON.parse(new TextDecoder().decode(ar.body))).toEqual({ kind: 'click', ts: 7 });
    expect(ar.consumed).toBe(action.length);
  });

  it('null while an action part is incomplete; consumption stays exact when parts are back-to-back', () => {
    const a = actionPartOf({ kind: 'fill', ts: 1 });
    expect(takeMjpegPart(a.subarray(0, a.length - 2), a.length - 2)).toBeNull(); // trailing \r\n missing
    const two = concat(mjpegPart(3), a);
    const first = partOf(takeMjpegPart(two, two.length));
    expect(first.kind).toBe('frame');
    const rest = two.subarray(first.consumed);
    expect(partOf(takeMjpegPart(rest, rest.length)).kind).toBe('action');
  });

  it("'reset' when an action part has no Content-Length (unframable)", () => {
    const bad = new TextEncoder().encode('--frame\r\nContent-Type: application/json\r\n\r\n{}\r\n');
    expect(takeMjpegPart(bad, bad.length)).toBe('reset');
  });

  it('takeMjpegFrame returns null for an action part (stream reader must use takeMjpegPart)', () => {
    const a = actionPartOf({ kind: 'click', ts: 1 });
    expect(takeMjpegFrame(a, a.length)).toBeNull();
  });
});

describe('parseLiveAction', () => {
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

  it('keeps known fields and drops unknown ones', () => {
    const ev = parseLiveAction(
      bytes('{"kind":"click","x":0.5,"y":0.25,"label":"按钮「保存」","ts":10,"vw":1000,"vh":500,"value":"secret"}'),
    );
    expect(ev).toEqual({ kind: 'click', x: 0.5, y: 0.25, label: '按钮「保存」', ts: 10, vw: 1000, vh: 500 });
  });

  it('malformed input / unknown kind / missing ts → null (must never break the frame stream)', () => {
    expect(parseLiveAction(bytes('not json'))).toBeNull();
    expect(parseLiveAction(bytes('null'))).toBeNull();
    expect(parseLiveAction(bytes('{"kind":"explode","ts":1}'))).toBeNull();
    expect(parseLiveAction(bytes('{"kind":"click"}'))).toBeNull();
    expect(parseLiveAction(bytes('{"kind":"click","ts":null}'))).toBeNull();
    expect(parseLiveAction(bytes('{}'))).toBeNull();
  });
});

describe('LiveViewImg fetch reader', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let createdUrls: string[];
  let revokedUrls: string[];
  let urlSeq: number;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    createdUrls = [];
    revokedUrls = [];
    urlSeq = 0;
    // jsdom has no createObjectURL/revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        const u = `blob:frame-${++urlSeq}`;
        createdUrls.push(u);
        return u;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((u: string) => revokedUrls.push(u)),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('first frame lands → thumbnail src becomes the blob URL', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: streamFrom([mjpegPart()]) });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    expect(thumbImage()?.getAttribute('src')).toBe('blob:frame-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a frame split across network chunks still lands (buffer accumulates and re-parses)', async () => {
    const whole = mjpegPart(3);
    fetchMock.mockResolvedValue({ ok: true, body: streamFrom([whole.subarray(0, 12), whole.subarray(12)]) });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    expect(thumbImage()?.getAttribute('src')).toBe('blob:frame-1');
  });

  it('previous blob is revoked when the next frame arrives', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: streamFrom([mjpegPart(), mjpegPart()]) });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    expect(thumbImage()?.getAttribute('src')).toBe('blob:frame-2'); // latest frame wins
    expect(revokedUrls).toEqual(['blob:frame-1']);
  });

  it('action part draws its label over the frame and never becomes a frame', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: streamFrom([mjpegPart(), actionPartOf({ kind: 'click', label: '按钮「登录」', ts: 1 })]),
    });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    expect(thumbImage()?.getAttribute('src')).toBe('blob:frame-1'); // the frame is untouched
    expect(createdUrls).toEqual(['blob:frame-1']); // the action part created no blob URL
    expect(screen.getByText('点击 按钮「登录」')).toBeTruthy();
  });

  it('overlay maps normalized coordinates through the object-contain letterbox', async () => {
    // Rendered box 400×200; event viewport 1000×1000 → scale = min(0.4, 0.2) = 0.2 → content 200×200, ox = 100, oy = 0
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(200);
    fetchMock.mockResolvedValue({
      ok: true,
      body: streamFrom([
        mjpegPart(),
        actionPartOf({ kind: 'click', label: '保存', ts: 5, x: 0.5, y: 0.5, w: 0.1, h: 0.1, vw: 1000, vh: 1000 }),
      ]),
    });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    // point = (ox + x*cw, oy + y*ch) = (100 + 100, 0 + 100)
    const cursor = Array.from(document.querySelectorAll('svg')).find((s) => s.style.left !== '');
    expect(cursor).toBeDefined();
    expect(cursor!.style.left).toBe('200px');
    expect(cursor!.style.top).toBe('100px');
  });

  it('onFrameVisibleChange: true on mount, false when the stream breaks', async () => {
    const onVisible = vi.fn();
    fetchMock.mockRejectedValue(new Error('network reset'));
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" onFrameVisibleChange={onVisible} />);
    await act(async () => {});
    // mount → true; broken flip → effect cleanup reports false, re-run reports false again
    expect(onVisible.mock.calls.map((c) => c[0])).toEqual([true, false, false]);
    expect(document.querySelector('img')).toBeNull(); // broken → frame window removed
  });

  it('clean stream end → freeze on the last frame, no broken / no refetch (retry irrelevant)', async () => {
    const { stream, push, close } = controlledStream();
    fetchMock.mockResolvedValue({ ok: true, body: stream });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" retry />);
    await act(async () => {
      push(mjpegPart());
    });
    await act(async () => {
      close();
    });
    expect(thumbImage()?.getAttribute('src')).toBe('blob:frame-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('unmount aborts the in-flight fetch (the ghost-connection fix)', async () => {
    const { stream } = controlledStream(); // never ends — the abort must close it
    fetchMock.mockResolvedValue({ ok: true, body: stream });
    const { unmount } = render(<LiveViewImg url="/api/explorations/s1/live" />);
    await act(async () => {});
    const signal = (fetchMock.mock.calls[0] as [unknown, { signal: AbortSignal }])[1].signal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    // the last frame's blob is revoked on unmount
  });

  it('unmount revokes the last frame blob', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: streamFrom([mjpegPart()]) });
    const { unmount } = render(<LiveViewImg url="/api/explorations/s1/live" />);
    await act(async () => {});
    unmount();
    expect(revokedUrls).toContain('blob:frame-1');
  });

  it('404 → broken; with retry it refetches with ?r=1 after 2s', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue({ ok: false, status: 404, body: null });
      render(<LiveViewImg url="/api/explorations/s1/live" mode="live" retry />);
      await act(async () => {});
      expect(document.querySelector('img')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await act(async () => {});
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls).toEqual(['/api/explorations/s1/live', '/api/explorations/s1/live?r=1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('zoom dialog shows the latest frame from memory — no second request', async () => {
    fetchMock.mockResolvedValue({ ok: true, body: streamFrom([mjpegPart(), mjpegPart()]) });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    fireEvent.click(thumbImage()!);
    expect(zoomImage()?.getAttribute('src')).toBe('blob:frame-2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('zoom before any frame arrives → unavailable hint', async () => {
    const { stream } = controlledStream(); // stream open but no frame yet
    fetchMock.mockResolvedValue({ ok: true, body: stream });
    render(<LiveViewImg url="/api/explorations/s1/live" mode="live" />);
    await act(async () => {});
    expect(thumbImage()?.getAttribute('src')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '放大画面' }));
    expect(screen.getByText('画面不可用')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
