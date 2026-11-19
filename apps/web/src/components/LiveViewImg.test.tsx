import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import LiveViewImg, { takeMjpegFrame } from './LiveViewImg';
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
