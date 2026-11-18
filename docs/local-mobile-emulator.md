# Local Mobile Emulator

Local mode is the default: a mobile device object **without a remote endpoint** makes the api drive
a simulator/emulator on its own host. This runbook covers the Android Emulator path on the api host
(see [remote-device-machine.md](remote-device-machine.md) for the remote variant, which needs no
Android SDK on the api host).

Everything below was verified end to end on macOS arm64: an AVD named `itest_android`
(`system-images;android-34;google_apis;arm64-v8a`), a mobile case replayed through the api, report
`passed`.

## 1. Install the Android SDK and create an AVD

```bash
# Homebrew layout (any SDK root works; note the path for step 2)
brew install --cask android-commandlinetools
export SDK=/opt/homebrew/share/android-commandlinetools

sdkmanager --sdk_root=$SDK "platform-tools" "emulator" "platforms;android-34" "system-images;android-34;google_apis;arm64-v8a"
avdmanager --sdk_root=$SDK create avd -n itest_android -k "system-images;android-34;google_apis;arm64-v8a" -d pixel_7

# Boot it (or let the SDK boot it on demand when a run selects the AVD)
$SDK/emulator/emulator -avd itest_android &
$SDK/platform-tools/adb devices   # -> emulator-5554  device
```

## 2. Start the api with the Android tooling on its environment

The api process needs the SDK root and the tooling on `PATH`:

```bash
export ANDROID_SDK_ROOT=/opt/homebrew/share/android-commandlinetools
export ANDROID_HOME="$ANDROID_SDK_ROOT"
export PATH="$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator:$PATH"
pnpm --filter @itest/api dev
```

## 3. The shared agent-device daemon decides tool discovery

The SDK (0.21.23) routes commands through one shared background daemon whose registry lives at
`~/.agent-device/daemon.json`. The **daemon's** environment — not the client process's — is what
`adb`/`emulator` discovery sees, and it is sticky: a daemon started without the Android variables
makes every later command fail with `adb not found in PATH`, even when the new client process has
them set.

Fix: stop the daemon and let the next (correctly-configured) client start a fresh one:

```bash
pkill -f "agent-device/dist/src/internal/daemon.js"
```

If the daemon was started by a correctly-configured api, nothing to do — all clients share it.

## 4. Configure the mobile object and the case

Environment object (project → 环境/Environments → add object → 移动端/mobile), local mode:

| Field | Value |
| --- | --- |
| OS | Android |
| Device ref | the **AVD name** (`itest_android`) **or** the serial (`emulator-5554`) — both work |

Device-ref semantics (verified against the SDK 0.21.23 device list):

- The SDK's `device` selector matches the device **name** only, and normalizes it (`_` → space), so
  `itest_android` matches the device listed as `itest android`.
- A serial is matched before the name, but only via the SDK's `serial` selector (Apple: `udid`) —
  the api adapter resolves the ref against the device list and addresses the device by `serial` /
  `udid` when the ref is a listed id. A ref that matches neither a name nor an id fails with
  `No device named <ref>`.

Case: switch the platform to 移动端/Mobile in the case detail — the dialog collects the device
object **and** the app package (`bundleId`, required). The run launches `bundleId`, so the app must
be **installed on the emulator already**; `appPath` (optional) installs on the api host only and is
never pushed to a remote device machine.

## 5. Run and inspect

Each run gets its own agent-device session (`itest-mobile-<reportId>`); leftover session
directories under `~/.agent-device/sessions/` from finished runs do **not** block a new run. Within
one session the first command binds it to a device — reusing one session name with a different
device selector errors with `Session … is already bound to …` (iTest never does this; it is only a
trap for hand-written scripts).

Step screenshots land on the api host at `apps/api/screenshots/<reportId>/step-N.png` and are
served at `/screenshots/<reportId>/step-N.png`.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `adb not found in PATH` | The shared daemon was started without the Android variables (step 3) | `pkill -f "agent-device/dist/src/internal/daemon.js"`, then run again from a correctly-configured api |
| `No device named <ref>` | The device ref matches neither a device name nor a serial/udid | Use the AVD name or the exact serial from `adb devices` |
| `emulator not found in PATH` | The api process has no `emulator` on `PATH`/SDK root | Set `ANDROID_SDK_ROOT`/`ANDROID_HOME` and the `PATH` entries from step 2 |
| `DEVICE_IN_USE` | Another run (or a hand-written probe session) holds the device | Wait for it to finish, or stop the other run / close its session |
| The app does not start | `bundleId` wrong, or the app is not installed on the emulator | `adb shell pm list packages \| grep <id>`; install with `adb install <apk>` |
| Screenshots missing from the report | The run wrote them under a different report id | Check `apps/api/screenshots/<reportId>/` for the id in the report URL |
