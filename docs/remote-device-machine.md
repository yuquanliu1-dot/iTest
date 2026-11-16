# Remote Device Machine

A **device machine** is a host that owns the simulators/emulators. The api drives it over HTTP
through an [agent-device](https://github.com/callstack/agent-device) proxy, so the api itself needs
neither Xcode nor the Android SDK.

The connection is configured **per device target** (`/p/:projectId/device-targets`): a remote
endpoint plus an auth token. A device target without a remote endpoint stays in local mode — the
api drives a simulator on its own host.

```
iTest api  ──HTTP──▶  agent-device proxy  ──▶  simulator / emulator
   (device target:     (device machine)
    endpoint + token)
```

## 1. Prepare the device machine

```bash
# The SDK version must match the one the api uses (apps/api/package.json -> agent-device).
npm i -g agent-device@0.21.23

# iOS only: download and prepare the simulator runner.
agent-device prepare ios-runner
```

Requirements per platform:

| Platform | Needs on the device machine |
| --- | --- |
| iOS Simulator | macOS with Xcode, `agent-device prepare ios-runner` done |
| Android Emulator | Android SDK + a running AVD, `adb` on `PATH` |

## 2. Start the proxy

The agent-device daemon only listens on `127.0.0.1`, so cross-machine access goes through the
proxy, and the proxy itself must be bound to a non-loopback interface:

```bash
# A fixed token so the api can authenticate; the proxy prints it when it starts.
export AGENT_DEVICE_DAEMON_AUTH_TOKEN=$(openssl rand -hex 32)

agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token "$AGENT_DEVICE_DAEMON_AUTH_TOKEN"
```

The proxy prints:

```
✓ Proxy listening at http://0.0.0.0:4310

Provide this to the agent-device instance connecting:

Daemon base URL: <tunnel URL>
Daemon auth token: <token>
```

Flags: `--host <host>` (default `127.0.0.1`), `--port <port>` (default: a free port), and
`--daemon-auth-token <token>`. Without `--daemon-auth-token` the proxy generates a random token
and prints it — copy that value into the device target.

Ports must be reachable from the api host. Exposing the proxy to an untrusted network gives full
control over the device machine: treat the token as a production secret (rotate it, prefer a VPN or
an SSH tunnel over a public port).

## 3. Configure the device target

In the device target form (project → Device Targets):

| Field | Value |
| --- | --- |
| Remote device machine address | `http://<device-machine-host>:4310` |
| Device machine auth token | the proxy token from step 2 |

The token is stored AES-256-GCM (`ENCRYPTION_KEY`) and always reads back masked; leaving the field
empty on an edit keeps the saved token. An endpoint without a token is rejected — a non-loopback
address always requires authentication.

Single-machine shortcut: leave the token empty and set `AGENT_DEVICE_DAEMON_AUTH_TOKEN` in the
api container's environment. It is used when the device target has no stored token.

> The remote device machine must have the app **preinstalled**. The api skips the install step for
> a remote target (the `.app`/`.apk` path is a path on the api host), so install the bundle on
> the device machine yourself.

## 4. Run a mobile case

Bind the case to the device target and execute it as usual. Each run gets its own agent-device
session (`itest-mobile-<reportId>`) and, for a remote target, a device lease
(`ios-simulator` / `android-instance`) that is heartbeated every 60 s and released when the run
ends.

Two guards keep concurrent runs off the same device: the lease (a refused reservation means the
device is taken — the run is refused as *device unavailable*, not as a failed step) and
`apps.open`, which waits up to 30 s for a busy device and then fails with `DEVICE_IN_USE`.

Step screenshots are written on the **api** host at `apps/api/screenshots/<reportId>/step-N.png`
and served at `/screenshots/<reportId>/step-N.png` — the SDK downloads the remote artifact to that
absolute path.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Remote daemon is unavailable` | The api cannot reach the proxy, or `/health` fails | Check the endpoint URL, the port and any firewall between the hosts |
| `Remote daemon base URL for non-loopback hosts requires daemon authentication` | The endpoint is not loopback but no token was sent | Set the token on the device target (or `AGENT_DEVICE_DAEMON_AUTH_TOKEN`) |
| `Invalid proxy token` (401) | The stored token does not match the proxy token | Re-copy the token printed by the proxy and save the device target again |
| `DEVICE_IN_USE` | Another run holds the device | Wait for the other run to finish, or stop it |
| `rpcProtocolVersion` mismatch | The proxy and the api use different SDK versions | Pin the device machine to the same version as `apps/api/package.json` (`agent-device@0.21.23`) |
| iOS commands fail with a runner error | The simulator runner was never prepared | Run `agent-device prepare ios-runner` on the device machine |
| The app does not start on a remote target | The bundle is not installed on the device machine | Install it there; the remote install path is not supported |

## Notes

- The proxy serves `GET /health`, `POST /rpc`, `GET /artifacts/*` and `POST /upload*` (the
  `/agent-device/*` prefix is also accepted). The api talks to `/health` and `/rpc` only.
- The api sends the token as `Authorization: Bearer <token>` (and `x-agent-device-token`), so the
  token is the only credential in play — it grants full control of the device machine.
- Screenshots are the only artifact the mobile path downloads; there is no live view and no
  screen recording for mobile cases.
