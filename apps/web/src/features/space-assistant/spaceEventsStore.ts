import { create } from 'zustand';

/** Backend confirm_request event (pick-related fields; used for confirmId dedup). */
export interface SpaceConfirmRequest {
  confirmId: string;
  toolName: string;
  action: string;
  summary: string;
  diff?: string;
  risk: 'update' | 'delete' | 'secret';
}

export type StageKind = 'case' | 'case_op' | 'scenario' | 'environment' | 'plan' | 'dataset' | 'group';

export interface StageObject {
  key: string;
  kind: StageKind;
  id: string;
  action: string;
  diff?: string;
}

export interface AnnounceState {
  summary: string;
  total: number;
  done: number;
}

/** browser_live events: the assistant-thread authoring browser (start carries liveUrl; end freezes the frame for replay). */
export interface BrowserLiveState {
  liveUrl: string | null;
  result: string | null;
  seq: number;
}

/** perform_login environment-credential login progress (driven by login_progress SSE events): live-streams the whole login in the right rail. */
export interface LoginProgressState {
  /** Login username configured on the environment; null = unknown (batch path / no credentials). */
  user: string | null;
  /** Login target URL. */
  targetUrl: string | null;
  result: 'passed' | 'failed' | null;
  /** Browser live view stream URL (MJPEG multipart, decoded directly by <img>); null = unavailable. */
  liveUrl: string | null;
  /** seq of this round's start event (globally monotonic on the backend): when multiple cards have liveUrl, use it to pick the latest round. */
  seq?: number;
}

/** artifact SSE event (AI-produced file download card). */
export interface ArtifactItem {
  token: string;
  name: string;
  size: number;
  count?: number;
  at: string;
}

/** Staged entries: written by stage_case / stage_scenario / stage_environment / stage_plan.
 *  payload is the single object of the corresponding kind in StageDoc; the frontend renders preview/checkboxes directly. */
export interface StagedItem<TPayload = unknown> {
  localId: string;
  kind: Exclude<StageKind, 'group'>;
  payload: TPayload;
  stagedAt: string;
}

/** threadId → (localId → item); upserted by backend stage events; removed after save succeeds. */
export type StagedByThread = Map<string, Map<string, StagedItem>>;

/** threadId → set of selected `kind:localId`. */
export type StagedSelection = Map<string, Set<string>>;

interface SpaceEventsState {
  /** Currently active thread id; written on SpaceWorkspace mount, StagePanel uses it to fetch the staged list. */
  threadId: string;
  confirms: SpaceConfirmRequest[];
  /** stage event sequence (only a local render key for frontend stageHistory; do not confuse with the backend seq). */
  stageHistory: StageObject[];
  /** Replay-dedup baseline on reconnect: threadId → the max event seq already processed for that thread. When replayed events (re-sent
   *  by original seq after the snapshot) overlap live events, seq ≤ baseline is dropped directly; missed events (seq > baseline) are naturally covered. */
  lastSeqByThread: Map<string, number>;
  announce: AnnounceState | null;
  /** Assistant authoring browser channel (driven by browser_live events). Deliberately not cleared on agent_start:
   *  the channel outlives single rounds (10-min idle TTL) so its liveUrl stays valid across turns; end freezes the
   *  frame and a new start overwrites wholesale. Only reset() clears it. */
  browserLive: BrowserLiveState | null;
  /** perform_login environment-credential login progress (driven by login_progress events). Completed cards are not
   *  cleared on agent_start — the right-rail live view frozen frame/replay survives across rounds; a new round's events overwrite wholesale. */
  loginProgress: LoginProgressState | null;
  /** Staged object pool: user preview/checkboxes → source of truth for the save payload. */
  stagedByThread: StagedByThread;
  stagedSelection: StagedSelection;
  /** threadId → AI-produced file list (driven by artifact events; cap 20 per thread, newer evicts oldest).
   *  Not cleared on agent_start — deliverables are results, not in-flight progress. */
  artifactsByThread: Map<string, ArtifactItem[]>;
  /** threadId → the artifact list request failed. Distinct from an empty list: the deliverables exist but
   *  could not be loaded, so the UI must show the failure (with retry) instead of showing nothing. */
  artifactsErrorByThread: Map<string, boolean>;
  /** Pi client subscription dispatch entry: only accepts space custom events, ignores pi contract events. */
  ingest: (e: Record<string, unknown>) => void;
  setCurrentThreadId: (threadId: string) => void;
  removeConfirm: (confirmId: string) => void;
  /** Bulk replace (populated from listStage on first entering the space page / on route switch). */
  setStaged: (threadId: string, doc: { cases: unknown[]; scenarios: unknown[]; environments: unknown[]; plans: unknown[]; caseOps?: unknown[]; datasets?: unknown[] }) => void;
  toggleStaged: (threadId: string, kind: Exclude<StageKind, 'group'>, localId: string) => void;
  selectAllStaged: (threadId: string, kind: Exclude<StageKind, 'group'>, selected: boolean) => void;
  /** Called after save: clears persisted entries + selection marks from the frontend view. */
  removeStagedLocal: (threadId: string, kind: Exclude<StageKind, 'group'>, localIds: string[]) => void;
  /** Hydrates persisted artifacts after switching threads (merges REST list with SSE events, dedup by token). */
  hydrateArtifacts: (threadId: string, items: Array<{ token: string; name: string; size: number; count: number | null; createdAt: string }>) => void;
  /** Records / clears the artifact list failure for a thread. */
  setArtifactsError: (threadId: string, failed: boolean) => void;
  reset: () => void;
}

const MAX_STAGE_HISTORY = 50;
let stageSeq = 0;
/** SSE events do not carry threadId (added by the backend's emitThreadEvent but not read by the frontend);
 *  staged previews are written against the currently active thread; threadId lives in the store, written on SpaceWorkspace mount,
 *  and StagePanel subscribes to the same state, avoiding the mount-timing race of window globals. */

function keyOf(kind: Exclude<StageKind, 'group'>, localId: string): string {
  return `${kind}:${localId}`;
}

/**
 * Reconnect contract: after react-pi auto-reconnects, the server replays buffered in-session custom events
 * (browser_live/login_progress/announce/stage, within 60min) plus still-pending confirm cards in original order.
 * This store dedups by thread seq: already-processed live events don't take effect twice on replay, missed events
 * are covered naturally, so progress/confirm/staged previews survive reconnects. Snapshot frames (type='snapshot') hit no branch, naturally ignored.
 */
export const useSpaceEventsStore = create<SpaceEventsState>((set, get) => ({
  threadId: '',
  confirms: [],
  stageHistory: [],
  lastSeqByThread: new Map(),
  announce: null,
  browserLive: null,
  loginProgress: null,
  stagedByThread: new Map(),
  stagedSelection: new Map(),
  artifactsByThread: new Map(),
  artifactsErrorByThread: new Map(),
  ingest: (e) => {
    // Reconnect replay dedup: after the snapshot the server re-sends buffered in-session events by original seq, which may
    // overlap live events already processed — seq <= the thread's max seen seq = processed, drop; first sight advances the baseline.
    // Snapshot frames don't hit this store's branches but carry a higher seq; exclude them first or replays (seq < snapshot seq) get filtered wholesale.
    if (e.type !== 'snapshot') {
      const seq = e.seq;
      if (typeof seq === 'number') {
        const tid = typeof e.threadId === 'string' ? e.threadId : '';
        if (tid) {
          if (seq <= (get().lastSeqByThread.get(tid) ?? -1)) return;
          set((s) => {
            const next = new Map(s.lastSeqByThread);
            next.set(tid, seq);
            return { lastSeqByThread: next };
          });
        }
      }
    }
    if (e.type === 'confirm_request') {
      const c = e as unknown as SpaceConfirmRequest;
      set((s) => (s.confirms.some((x) => x.confirmId === c.confirmId) ? s : { confirms: [...s.confirms, c] }));
      return;
    }
    if (e.type === 'stage') {
      const kind = e.kind as Exclude<StageKind, 'group'>;
      const action = e.action as string;
      const id = e.id as string;
      const obj: StageObject = { key: `s${++stageSeq}`, kind: e.kind as StageKind, id, action, ...(typeof e.diff === 'string' ? { diff: e.diff } : {}) };
      // action='stage' with payload: upsert into stagedByThread (live preview)
      // action='remove': delete from stagedByThread (cleared after successful persistence)
      const patch = (s: SpaceEventsState): Partial<SpaceEventsState> => {
        const next = new Map(s.stagedByThread);
        const map = new Map(next.get(s.threadId) ?? []);
        if (action === 'stage' && e.payload) {
          map.set(id, { localId: id, kind, payload: e.payload, stagedAt: (e.payload as { stagedAt?: string }).stagedAt ?? '' });
        } else if (action === 'remove') {
          map.delete(id);
        }
        next.set(s.threadId, map);
        return { stagedByThread: next };
      };
      set((s) => ({
        ...patch(s),
        stageHistory: [...s.stageHistory, obj].slice(-MAX_STAGE_HISTORY),
        announce: s.announce ? { ...s.announce, done: s.announce.done + 1 } : s.announce,
      }));
      return;
    }
    if (e.type === 'announce') {
      set({
        announce: { summary: String(e.summary ?? ''), total: Number(e.total ?? 0), done: 0 },
      });
      return;
    }
    if (e.type === 'browser_live') {
      const seq = typeof e.seq === 'number' ? e.seq : 0;
      if (e.phase === 'start') {
        set({ browserLive: { liveUrl: (e.liveUrl as string) ?? null, result: null, seq } });
        return;
      }
      // end: freeze — keep the last liveUrl so the frozen frame/replay survives (the live stream is dead, the recording replays).
      set({ browserLive: { liveUrl: get().browserLive?.liveUrl ?? null, result: 'ended', seq } });
      return;
    }
    if (e.type === 'login_progress') {
      const phase = e.phase as string;
      if (phase === 'start') {
        set({
          loginProgress: {
            user: typeof e.user === 'string' ? e.user : null,
            targetUrl: typeof e.targetUrl === 'string' ? e.targetUrl : null,
            result: null,
            liveUrl: typeof e.liveUrl === 'string' ? e.liveUrl : null,
            ...(typeof e.seq === 'number' ? { seq: e.seq } : {}),
          },
        });
        return;
      }
      if (phase === 'end') {
        set((s) =>
          s.loginProgress
            ? {
                loginProgress: {
                  ...s.loginProgress,
                  result: e.result === 'failed' ? ('failed' as const) : ('passed' as const),
                },
              }
            : s,
        );
      }
      return;
    }
    if (e.type === 'artifact') {
      const item: ArtifactItem = {
        token: String(e.token ?? ''),
        name: String(e.name ?? 'export.xmind'),
        size: Number(e.size ?? 0),
        ...(typeof e.count === 'number' ? { count: e.count } : {}),
        at: new Date().toISOString(),
      };
      if (!item.token) return;
      const tid = typeof e.threadId === 'string' && e.threadId ? e.threadId : get().threadId;
      set((s) => {
        const list = s.artifactsByThread.get(tid) ?? [];
        if (list.some((x) => x.token === item.token)) return s; // replay dedup (token is naturally idempotent)
        const next = new Map(s.artifactsByThread);
        next.set(tid, [...list.slice(-19), item]);
        return { artifactsByThread: next };
      });
      return;
    }
    if (e.type === 'agent_start') {
      // New round starts: clear the previous round's announce (stage history kept); login only clears "unfinished"
      // cards (running cards left behind by stopped runs/errors). Completed progress cards must be kept — the right-rail
      // live view's frozen frame and replay depend on them, and a finished liveUrl 404s on new connections, remount =
      // black screen: the B-path per-item confirm discussion window must not lose its view. A new round's events
      // overwrite wholesale when they arrive. browserLive is deliberately not touched: the authoring browser channel
      // outlives rounds (10-min idle TTL), its liveUrl stays valid across turns until end/new start replaces it.
      set((s) => {
        const loginStale = s.loginProgress !== null && s.loginProgress.result === null;
        if (!s.announce && !loginStale) return s;
        return {
          announce: null,
          loginProgress: loginStale ? null : s.loginProgress,
        };
      });
    }
  },
  removeConfirm: (confirmId) =>
    set((s) => ({ confirms: s.confirms.filter((c) => c.confirmId !== confirmId) })),
  setCurrentThreadId: (threadId) => set({ threadId }),
  setStaged: (threadId, doc) => set((s) => {
    const next = new Map(s.stagedByThread);
    const map = new Map<string, StagedItem>();
    const upsert = (kind: Exclude<StageKind, 'group'>, x: unknown) => {
      const obj = x as { localId: string; stagedAt?: string };
      map.set(obj.localId, {
        localId: obj.localId,
        kind,
        payload: x,
        stagedAt: obj.stagedAt ?? '',
      });
    };
    for (const x of doc.cases) upsert('case', x);
    for (const x of doc.scenarios) upsert('scenario', x);
    for (const x of doc.environments) upsert('environment', x);
    for (const x of doc.plans) upsert('plan', x);
    for (const x of (doc.caseOps ?? [])) upsert('case_op', x);
    for (const x of (doc.datasets ?? [])) upsert('dataset', x);
    next.set(threadId, map);
    return { stagedByThread: next };
  }),
  toggleStaged: (threadId, kind, localId) => set((s) => {
    const next = new Map(s.stagedSelection);
    const set0 = new Set(next.get(threadId) ?? []);
    const k = keyOf(kind, localId);
    if (set0.has(k)) set0.delete(k); else set0.add(k);
    next.set(threadId, set0);
    return { stagedSelection: next };
  }),
  selectAllStaged: (threadId, kind, selected) => set((s) => {
    const staged = s.stagedByThread.get(threadId);
    const next = new Map(s.stagedSelection);
    const set0 = new Set(next.get(threadId) ?? []);
    if (!staged) return s;
    for (const [localId, item] of staged.entries()) {
      if (item.kind !== kind) continue;
      const k = keyOf(kind, localId);
      if (selected) set0.add(k); else set0.delete(k);
    }
    next.set(threadId, set0);
    return { stagedSelection: next };
  }),
  removeStagedLocal: (threadId, kind, localIds) => set((s) => {
    const map = s.stagedByThread.get(threadId);
    if (!map) return s;
    const nextMap = new Map(map);
    for (const lid of localIds) nextMap.delete(lid);
    const next = new Map(s.stagedByThread);
    next.set(threadId, nextMap);
    const sel = new Map(s.stagedSelection);
    const selSet = new Set(sel.get(threadId) ?? []);
    for (const lid of localIds) selSet.delete(keyOf(kind, lid));
    sel.set(threadId, selSet);
    return { stagedByThread: next, stagedSelection: sel };
  }),
  hydrateArtifacts: (threadId, items) => set((s) => {
    const existing = s.artifactsByThread.get(threadId) ?? [];
    const seen = new Set(existing.map((x) => x.token));
    const merged = [...existing];
    for (const it of items) {
      if (seen.has(it.token)) continue;
      seen.add(it.token);
      merged.push({ token: it.token, name: it.name, size: it.size, ...(it.count != null ? { count: it.count } : {}), at: it.createdAt });
    }
    // Sort ascending by time to align with SSE append order; the cap of 20 matches the ingest branch.
    merged.sort((a, b) => a.at.localeCompare(b.at));
    const next = new Map(s.artifactsByThread);
    next.set(threadId, merged.slice(-20));
    return { artifactsByThread: next };
  }),
  setArtifactsError: (threadId, failed) => set((s) => {
    const next = new Map(s.artifactsErrorByThread);
    if (failed) next.set(threadId, true);
    else next.delete(threadId);
    return { artifactsErrorByThread: next };
  }),
  reset: () => set({
    confirms: [], stageHistory: [], announce: null, browserLive: null, loginProgress: null,
    stagedByThread: new Map(), stagedSelection: new Map(), lastSeqByThread: new Map(),
    artifactsByThread: new Map(), artifactsErrorByThread: new Map(),
  }),
}));
