/**
 * iTest-facing entry over the agent-device SDK boundary.
 *
 * Everything SDK-shaped lives in `agentDeviceAdapter.ts` (snapshot mapping, selector dialect,
 * ref/point targets, error normalization). This file resolves an iTest device target into the
 * session the mobile engine drives, and keeps the locator dialect on iTest's side: the
 * compiled DSL carries iTest locator arrays, not SDK selector strings.
 */
import type { Locator } from '@itest/shared';
import { hostname } from 'node:os';
import { AgentDeviceAdapter, type TextMatchMode } from './agentDeviceAdapter.js';
import type { AccessibilitySnapshot } from './deviceSnapshot.js';

/** The action surface the mobile engine drives. `AgentDeviceAdapter` implements it. */
export interface AgentDeviceClientSurface {
  snapshot(): Promise<AccessibilitySnapshot>;
  tap(locators: Locator[], opts?: { doubleTap?: boolean; longPressMs?: number }): Promise<void>;
  click(locators: Locator[]): Promise<void>;
  swipe(from: Locator[], to: Locator[]): Promise<void>;
  fill(locators: Locator[], value: string): Promise<void>;
  assertVisible(locators: Locator[]): Promise<void>;
  assertText(locators: Locator[], equals: string, match?: TextMatchMode): Promise<void>;
  screenshot(path: string): Promise<void>;
  setAppearance(mode: 'light' | 'dark'): Promise<void>;
  setNetwork(state: 'online' | 'offline' | 'airplane'): Promise<void>;
  setLocation(latitude: number, longitude: number): Promise<void>;
  home(): Promise<void>;
  appBack(): Promise<void>;
  openApp(bundleId: string, launchArgs?: string[]): Promise<void>;
  restartApp(bundleId: string): Promise<void>;
  installApp(appPath: string): Promise<void>;
  /** Releases the device session (on a remote device machine this frees the simulator). */
  close(): Promise<void>;
}

export interface AgentDeviceSession {
  deviceId: string;
  client: AgentDeviceClientSurface;
}

export interface AcquireDeviceOptions {
  mobileOs: 'ios' | 'android';
  /** Device identifier on the target host (simulator name / udid / emulator serial). */
  deviceRef: string;
  bundleId: string;
  appPath?: string;
  launchArgs?: string[];
  /** Session name of this run; concurrent runs must not share a device session. */
  session?: string;
  /** Remote device machine endpoint (agent-device proxy URL); null = local mode. */
  remoteEndpoint?: string | null;
  /** Bearer token for the remote device machine. */
  authToken?: string | null;
  runId?: string | null;
  clientId?: string | null;
  tenant?: string | null;
}

/** Opens a device session and launches the app under test.
 *  Failure throws; the caller maps it to EngineUnavailable (device problems are not step failures). */
export async function acquireDevice(opts: AcquireDeviceOptions): Promise<AgentDeviceSession> {
  const remote = Boolean(opts.remoteEndpoint);
  const adapter = await AgentDeviceAdapter.create({
    session: opts.session ?? 'itest-mobile',
    platform: opts.mobileOs,
    device: opts.deviceRef,
    ...(opts.remoteEndpoint ? { daemonBaseUrl: opts.remoteEndpoint } : {}),
    ...(opts.authToken ? { daemonAuthToken: opts.authToken } : {}),
    // A remote device machine is shared between runs: reserve the device with a lease.
    ...(remote ? { leaseBackend: opts.mobileOs === 'ios' ? 'ios-simulator' : 'android-instance' } : {}),
    deviceKey: opts.deviceRef,
    clientId: opts.clientId ?? hostname(),
    runId: opts.runId ?? opts.session ?? 'itest-mobile',
    tenant: opts.tenant ?? 'itest',
  });
  if (opts.appPath) await adapter.installApp(opts.appPath);
  await adapter.openApp(opts.bundleId, opts.launchArgs);
  return { deviceId: opts.deviceRef, client: adapter };
}
