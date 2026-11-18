/**
 * agent-device SDK boundary.
 *
 * The installed SDK (0.21.23) exposes `createAgentDeviceClient` / `createLocalArtifactAdapter`
 * only — there is no `acquireDevice`, so the session is assembled here from the client
 * namespaces. Everything SDK-shaped lives in this file: snapshot node mapping, the selector
 * dialect (`key=value` terms, `||` alternatives), ref/point action targets and error
 * normalization. `agentDeviceClient.ts` keeps the small iTest-facing surface on top.
 */
import type { AgentDeviceClient, DeviceCommandBaseOptions } from 'agent-device';
import type { Locator } from '@itest/shared';
import { logger } from '../logger.js';
import { matchLocator, type AccessibilityNode, type AccessibilitySnapshot } from './deviceSnapshot.js';

type SdkModule = typeof import('agent-device');

/** Session name used when a caller does not provide one; per-run sessions override it. */
const DEFAULT_SESSION = 'itest-mobile';

export interface AgentDeviceTargetOptions {
  /** Session name of this run; concurrent runs must not share a device session. */
  session: string;
  platform: 'ios' | 'android';
  /** Device identifier on the target host (simulator name / udid / emulator serial). */
  device: string;
  /** Remote device machine base URL (agent-device proxy). null/undefined = local mode. */
  daemonBaseUrl?: string | null;
  /** Bearer token for the remote device machine. */
  daemonAuthToken?: string | null;
  /** Lease backend for the device reservation; null = no lease (local mode). */
  leaseBackend?: 'ios-simulator' | 'android-instance' | null;
  deviceKey?: string | null;
  clientId?: string | null;
  runId?: string | null;
  tenant?: string | null;
}

/** Lease heartbeat period: the daemon expires a lease that stops heartbeating. */
const LEASE_HEARTBEAT_MS = 60_000;

export type TextMatchMode = 'equals' | 'contains' | 'notContains' | 'regex';

let sdkPromise: Promise<SdkModule> | null = null;
/** Lazy import: the SDK is heavy and only needed when a mobile case actually runs. */
async function loadSdk(): Promise<SdkModule> {
  if (!sdkPromise) {
    sdkPromise = import('agent-device').catch((e) => {
      sdkPromise = null;
      logger.warn({ err: e }, 'failed to load agent-device SDK');
      throw e;
    });
  }
  return sdkPromise;
}

let clientPromise: Promise<AgentDeviceClient> | null = null;
/** One client for the whole process: it addresses devices per request, so a single instance
 *  can drive many device machines. The device selection rides on every request's overrides. */
async function getSharedClient(): Promise<AgentDeviceClient> {
  if (!clientPromise) {
    clientPromise = loadSdk().then((sdk) =>
      sdk.createAgentDeviceClient({ session: DEFAULT_SESSION, cwd: process.cwd() }),
    );
  }
  return clientPromise;
}

/** Error name the engine uses to tell "the device cannot do this" from "the step failed". */
export const UNSUPPORTED_CAPABILITY = 'MobileUnsupportedCapability';

export function unsupportedCapability(message: string): Error {
  const err = new Error(message);
  err.name = UNSUPPORTED_CAPABILITY;
  return err;
}

/** The SDK puts a hint on the error itself and sometimes inside the free-form details bag. */
function readDetailHint(details: Record<string, unknown> | undefined): string | undefined {
  const h = details?.hint;
  return typeof h === 'string' ? h : undefined;
}

/** Normalizes an SDK error into a plain Error carrying the SDK code and hint, while keeping
 *  `name` so the engine can still tell an unsupported capability from a step failure. */
export function toStepError(e: unknown, sdk?: SdkModule): Error {
  const source = e instanceof Error ? e : new Error(String(e));
  let code: string | undefined;
  let hint: string | undefined;
  let message = source.message;
  if (sdk && sdk.isAgentDeviceError(source)) {
    const normalized = sdk.normalizeAgentDeviceError(source);
    code = normalized.code;
    hint = normalized.hint ?? readDetailHint(normalized.details);
    message = normalized.message || message;
  } else {
    const raw = source as { code?: unknown; details?: { hint?: unknown } };
    if (typeof raw.code === 'string') code = raw.code;
    if (typeof raw.details?.hint === 'string') hint = raw.details.hint;
  }
  const parts = [message];
  if (code) parts.push(`(${code})`);
  if (hint) parts.push(hint);
  const err = new Error(parts.join(' '));
  err.name = source.name || 'Error';
  return err;
}

/** Selector keys the SDK understands, keyed by iTest locator strategy.
 *  css/xpath/predicate have no mobile counterpart (the accessibility tree is not a DOM). */
const SELECTOR_KEY_BY_STRATEGY: Record<string, string> = {
  accessibilityId: 'id',
  testId: 'id',
  label: 'label',
  text: 'text',
  role: 'role',
};

/** Quotes a selector value: the SDK splits terms on whitespace and only strips surrounding
 *  quotes, so a value with spaces (or a quote of its own) must be escaped. */
export function quoteSelectorValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Builds an SDK selector expression from an iTest locator array.
 *  The array is an OR set, which maps onto the SDK's `||` fallback chain. */
export function selectorFromLocators(locators: Locator[]): string {
  const terms: string[] = [];
  for (const l of locators) {
    const key = SELECTOR_KEY_BY_STRATEGY[l.strategy];
    if (!key) continue;
    terms.push(`${key}=${quoteSelectorValue(l.value)}`);
  }
  if (terms.length === 0) {
    throw unsupportedCapability(
      `no mobile selector for locators [${locators.map((l) => `${l.strategy}=${l.value}`).join(', ')}]`,
    );
  }
  return terms.join('||');
}

export function describeLocators(locators: Locator[]): string {
  return locators.map((l) => `${l.strategy}=${l.value}`).join(' || ');
}

/** Node text preference mirrors the SDK's own rule: text-like nodes carry their value,
 *  everything else is labelled by its label. */
function isTextLikeType(type: string): boolean {
  const t = type.toLowerCase();
  return (
    t.includes('textfield') ||
    t.includes('securetextfield') ||
    t.includes('search') ||
    t.includes('edittext') ||
    t.includes('textview') ||
    t.includes('textarea')
  );
}

/** Maps one SDK snapshot node onto the iTest node shape. */
export function mapSnapshotNode(raw: Record<string, unknown>): AccessibilityNode {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const type = str(raw.type) ?? '';
  const label = str(raw.label);
  const value = str(raw.value);
  const identifier = str(raw.identifier);
  const contentDescription = str(raw.contentDescription);
  const text = isTextLikeType(type)
    ? (value ?? label ?? identifier)
    : (label ?? value ?? identifier);
  const rect = raw.rect as { x?: number; y?: number; width?: number; height?: number } | undefined;
  const bounds =
    rect && typeof rect.x === 'number' && typeof rect.y === 'number' &&
    typeof rect.width === 'number' && typeof rect.height === 'number'
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      : undefined;
  return {
    accessibilityId: identifier,
    label: label ?? contentDescription,
    role: str(raw.role),
    bounds,
    text,
    ref: str(raw.ref),
  };
}

/** SDK action targets address a snapshot node by its ref, which the daemon mints in the
 *  `@e14` form — a bare `e14` is rejected as a malformed selector term. */
export function toActionRef(ref: string): string {
  return ref.startsWith('@') ? ref : `@${ref}`;
}

/** Finds the first node matching the locator array: locator order wins (the most precise
 *  locator is listed first), tree order breaks ties inside one locator. */
export function findNodeByLocators(
  nodes: AccessibilityNode[],
  locators: Locator[],
): AccessibilityNode | null {
  for (const l of locators) {
    for (const n of nodes) {
      if (matchLocator(l, n)) return n;
    }
  }
  return null;
}

/** How the SDK addresses the device: by its name, or by its platform id
 *  (Android / HarmonyOS serial, Apple udid). */
type DeviceSelection = { device: string } | { serial: string } | { udid: string };

export class AgentDeviceAdapter {
  /** Lease held on the remote device machine; null in local mode. */
  private leaseId: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** Resolved once per session: the device ref may name a device or carry its id. */
  private selection: DeviceSelection = { device: '' };

  private constructor(
    private readonly sdk: SdkModule,
    private readonly client: AgentDeviceClient,
    private readonly opts: AgentDeviceTargetOptions,
  ) {}

  static async create(opts: AgentDeviceTargetOptions): Promise<AgentDeviceAdapter> {
    const sdk = await loadSdk();
    const client = await getSharedClient();
    const adapter = new AgentDeviceAdapter(sdk, client, opts);
    adapter.selection = await adapter.resolveDeviceSelection();
    // A remote device machine is shared: reserve the device before driving it.
    if (opts.daemonBaseUrl && opts.leaseBackend) await adapter.acquireLease();
    return adapter;
  }

  /** The device ref is either the device's name or its platform id (Android serial, Apple udid).
   *  The SDK's `device` selector only matches names, so a ref that equals a listed device id is
   *  addressed by `serial` / `udid` instead. A failed listing keeps the name selector. */
  private async resolveDeviceSelection(): Promise<DeviceSelection> {
    const ref = this.opts.device;
    try {
      const devices = await this.client.devices.list(this.connectionOverrides());
      const match = devices.find(
        (d) => d.id === ref || d.identifiers?.udid === ref || d.identifiers?.serial === ref,
      );
      if (!match) return { device: ref };
      if (match.identifiers?.udid === ref) return { udid: ref };
      if (match.identifiers?.serial === ref) return { serial: ref };
      // The id matched but the identifiers do not name it: the platform decides the selector.
      return this.opts.platform === 'android' ? { serial: ref } : { udid: ref };
    } catch (e) {
      logger.warn({ err: e, device: ref }, 'device list failed; addressing the device by name');
      return { device: ref };
    }
  }

  /** Connection-level overrides: where to talk, not which device. */
  private connectionOverrides(): DeviceCommandBaseOptions {
    const o: DeviceCommandBaseOptions = {
      session: this.opts.session,
      platform: this.opts.platform,
    };
    if (this.opts.daemonBaseUrl) o.daemonBaseUrl = this.opts.daemonBaseUrl;
    if (this.opts.daemonAuthToken) o.daemonAuthToken = this.opts.daemonAuthToken;
    if (this.opts.clientId) o.clientId = this.opts.clientId;
    if (this.opts.runId) o.runId = this.opts.runId;
    if (this.opts.tenant) o.tenant = this.opts.tenant;
    return o;
  }

  /** Per-request overrides: device selection plus the remote device machine address. */
  private overrides(): DeviceCommandBaseOptions {
    const o = this.connectionOverrides();
    Object.assign(o, this.selection);
    if (this.leaseId) o.leaseId = this.leaseId;
    if (this.opts.leaseBackend) o.leaseBackend = this.opts.leaseBackend;
    if (this.opts.deviceKey) o.deviceKey = this.opts.deviceKey;
    return o;
  }

  /** Reserves the device on the device machine. A refused reservation means the device is
   *  taken — that is a device problem, not a step failure. */
  private async acquireLease(): Promise<void> {
    const lease = await this.client.leases.allocate({
      ...this.connectionOverrides(),
      tenant: this.opts.tenant ?? 'itest',
      runId: this.opts.runId ?? this.opts.session,
      leaseBackend: this.opts.leaseBackend!,
      deviceKey: this.opts.deviceKey ?? this.opts.device,
    });
    this.leaseId = lease.leaseId;
    this.startHeartbeat();
  }

  /** Keeps the lease alive while the run lasts; the daemon expires a silent lease. */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.leaseId) return;
      this.client.leases
        .heartbeat({ ...this.overrides(), leaseId: this.leaseId })
        .catch((e) => logger.warn({ err: e, leaseId: this.leaseId }, 'device lease heartbeat failed'));
    }, LEASE_HEARTBEAT_MS);
    // The timer must not keep the process alive on its own.
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /** The remote device machine endpoint, or null in local mode. */
  get remoteEndpoint(): string | null {
    return this.opts.daemonBaseUrl ?? null;
  }

  async snapshot(): Promise<AccessibilitySnapshot> {
    try {
      const result = await this.client.capture.snapshot(this.overrides());
      const nodes = (result.nodes ?? []) as unknown as Record<string, unknown>[];
      return { nodes: nodes.map(mapSnapshotNode) };
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  /** Resolves a locator array to a snapshot node. */
  private async resolveNode(locators: Locator[]): Promise<AccessibilityNode> {
    const snap = await this.snapshot();
    const node = findNodeByLocators(snap.nodes, locators);
    if (!node) {
      throw new Error(`element not found: ${describeLocators(locators)}`);
    }
    return node;
  }

  /** Action target: the snapshot ref when the daemon minted one, the rect center otherwise. */
  private async resolveTarget(locators: Locator[]): Promise<{ ref: string } | { x: number; y: number }> {
    const node = await this.resolveNode(locators);
    if (node.ref) return { ref: toActionRef(node.ref) };
    const b = node.bounds;
    if (!b) {
      throw new Error(`element has neither a ref nor bounds: ${describeLocators(locators)}`);
    }
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }

  /** Resolves a locator array to a point (swipe needs coordinates, not refs). */
  private async resolvePoint(locators: Locator[]): Promise<{ x: number; y: number }> {
    const node = await this.resolveNode(locators);
    const b = node.bounds;
    if (!b) {
      throw new Error(`element has no bounds: ${describeLocators(locators)}`);
    }
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }

  async click(locators: Locator[]): Promise<void> {
    try {
      const target = await this.resolveTarget(locators);
      await this.client.interactions.click({ ...this.overrides(), ...target });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async tap(
    locators: Locator[],
    opts?: { doubleTap?: boolean; longPressMs?: number },
  ): Promise<void> {
    try {
      const target = await this.resolveTarget(locators);
      if (opts?.longPressMs) {
        await this.client.interactions.longPress({ ...this.overrides(), ...target, durationMs: opts.longPressMs });
        return;
      }
      await this.client.interactions.click({
        ...this.overrides(),
        ...target,
        ...(opts?.doubleTap ? { doubleTap: true } : {}),
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async fill(locators: Locator[], value: string): Promise<void> {
    try {
      const target = await this.resolveTarget(locators);
      await this.client.interactions.fill({ ...this.overrides(), ...target, text: value });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async swipe(from: Locator[], to: Locator[]): Promise<void> {
    try {
      const fromPoint = await this.resolvePoint(from);
      const toPoint = await this.resolvePoint(to);
      await this.client.interactions.swipe({
        ...this.overrides(),
        from: { x: fromPoint.x, y: fromPoint.y },
        to: { x: toPoint.x, y: toPoint.y },
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async assertVisible(locators: Locator[]): Promise<void> {
    try {
      await this.client.interactions.is({
        ...this.overrides(),
        predicate: 'visible',
        selector: selectorFromLocators(locators),
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  /** Text assertion.
   *  `equals` goes through the SDK predicate (exact match on the node text);
   *  the other modes compare the node text locally because the SDK only knows exact equality. */
  async assertText(locators: Locator[], equals: string, match: TextMatchMode = 'equals'): Promise<void> {
    if (match === 'equals') {
      try {
        await this.client.interactions.is({
          ...this.overrides(),
          predicate: 'text',
          selector: selectorFromLocators(locators),
          value: equals,
        });
        return;
      } catch (e) {
        throw toStepError(e, this.sdk);
      }
    }
    const node = await this.resolveNode(locators);
    const actual = node.text ?? '';
    const ok =
      match === 'contains'
        ? actual.includes(equals)
        : match === 'notContains'
          ? !actual.includes(equals)
          : new RegExp(equals).test(actual);
    if (!ok) {
      throw new Error(`assertText failed: expected ${match} "${equals}", actual "${actual}"`);
    }
  }

  async screenshot(path: string): Promise<void> {
    try {
      await this.client.capture.screenshot({ ...this.overrides(), path });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async setAppearance(mode: 'light' | 'dark'): Promise<void> {
    if (this.opts.platform !== 'ios') {
      throw unsupportedCapability('appearance is an iOS simulator capability');
    }
    try {
      await this.client.settings.update({ ...this.overrides(), setting: 'appearance', state: mode });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async setNetwork(state: 'online' | 'offline' | 'airplane'): Promise<void> {
    try {
      if (state === 'airplane') {
        await this.client.settings.update({ ...this.overrides(), setting: 'airplane', state: 'on' });
        return;
      }
      await this.client.settings.update({
        ...this.overrides(),
        setting: 'wifi',
        state: state === 'online' ? 'on' : 'off',
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async setLocation(latitude: number, longitude: number): Promise<void> {
    try {
      await this.client.settings.update({
        ...this.overrides(),
        setting: 'location',
        state: 'set',
        latitude,
        longitude,
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async home(): Promise<void> {
    try {
      await this.client.command.home(this.overrides());
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async appBack(): Promise<void> {
    try {
      await this.client.command.back(this.overrides());
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async openApp(bundleId: string, launchArgs?: string[]): Promise<void> {
    try {
      await this.client.apps.open({
        ...this.overrides(),
        app: bundleId,
        launchArgs: launchArgs ?? [],
        waitMs: 30000,
      });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  async restartApp(bundleId: string): Promise<void> {
    try {
      await this.client.apps.open({ ...this.overrides(), app: bundleId, relaunch: true });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  /** Installs an app bundle.
   *  Remote device machines cannot receive the file in this batch (the SDK upload path is out of
   *  scope), so a remote target with an appPath is skipped with a warning — the device machine
   *  must have the app preinstalled. */
  async installApp(appPath: string): Promise<void> {
    if (this.opts.daemonBaseUrl) {
      logger.warn(
        { appPath, daemonBaseUrl: this.opts.daemonBaseUrl },
        'remote device machine: app install skipped, the device machine must have the app preinstalled',
      );
      return;
    }
    try {
      await this.client.apps.install({ ...this.overrides(), appPath });
    } catch (e) {
      throw toStepError(e, this.sdk);
    }
  }

  /** Closes the session (releases the simulator on the device machine) and frees the lease. */
  async close(): Promise<void> {
    this.stopHeartbeat();
    try {
      await this.client.sessions.close(this.overrides());
    } catch (e) {
      throw toStepError(e, this.sdk);
    } finally {
      if (this.leaseId) {
        const leaseId = this.leaseId;
        this.leaseId = null;
        try {
          await this.client.leases.release({ ...this.overrides(), leaseId });
        } catch (e) {
          logger.warn({ err: e, leaseId }, 'device lease release failed');
        }
      }
    }
  }
}
