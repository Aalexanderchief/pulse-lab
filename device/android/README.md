# Pulse OS Enclave (Android)

A phone as a Pulse device (`pulse-phone-01`): raw magnetometer, IMU and vibrator, answering the
browser over a WebSocket on `127.0.0.1:8765`. The messages are those of [`../PROTOCOL.md`](../PROTOCOL.md).
Android 8.0+ (API 26), portrait, plain SDK views, no Gradle and no external libraries.

## Build

Needs the Android SDK (build-tools 36.0.0, platform 34, default `~/Android/Sdk` or `$ANDROID_HOME`),
a JDK (default Android Studio's `jbr`, or `$JAVA_HOME`), `python3` and `zip`.

```bash
cd device/android
./build.sh          # JVM tests, then build/pulse-enclave.apk (debug-signed)
```

The device key is derived from `DEVICE_MASTER_KEY`, read from the environment, then
`device/android/secrets.env`, then `web/.env.local`. If none has it, a public development key is
used. The server that checks the verdict must have the **same** master key, or the signature fails.
The derived key is compiled into the APK and can be extracted from it: this is a demo, not a
hardware-backed enclave.

## Install and connect

With USB debugging on and the phone plugged in:

```bash
adb install -r build/pulse-enclave.apk
adb shell am start -n com.pulse.enclave/.MainActivity
adb forward tcp:8765 tcp:8765      # again after every replug
```

The server listens on the phone's loopback only, so nothing on the Wi-Fi can reach it.

Then run the web app on the laptop (`cd web && npm run dev`), open its `http://localhost` address
and choose the Strong check: the phone connects by itself (the dev server forwards the port). The
phone is the strong check's **step 1**; step 2 is the Pulse sensor (ESP32 or Pi), and the check
starts only with both connected. Both sign the same challenge, each with its own key. An `https`
page cannot use this link.

Keep the app in the foreground with the screen on while you connect. The screen is held awake
only while a check runs.

## Live demo

1. **Status pill** at the top: `WS :8765 · Waiting for browser`, then `Connected to browser`.
2. **Magnetometer.** Hold the phone away from the laptop and metal, then press **Zero in Hand**.
   - Bare hand: green `CLEAN`.
   - Bring a steel object or ring close and hold it still: amber `STATIC METAL`.
   - Move a magnet or run a servo nearby: red `DYNAMIC MOTOR`.
3. **Haptic test.** Pick `1.4 s buzz` or `0.25 s buzz` and press **Run Haptic Test**.
   - Held in the hand: `LIVE HUMAN HAND`. Lying on a table: `RIGID TABLE`.
   - With a magnet nearby while held: `HAND + MAGNETIC WARN`.
   - Tap the waveform to switch between the captured probe and the live trace.
4. **Strong check.** Start it from the browser (Meridian Bank). The **Living Signature Active**
   card shows the `ctx` prefix and each of the 3 buzzes, then `HUMAN · SIGNED` or `REJECTED` with
   the score and a shortened signature. Hold the phone still in your hand until then.
   Repeat with the phone on the table to show a rejection.

The phone has no pulse sensor, so the cardio axis is always reported as `na`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Browser says nothing answered | App open? Run `adb forward tcp:8765 tcp:8765` again; check `adb devices`. |
| Pill stays on "Waiting" | Open the web app from `localhost` or `127.0.0.1`; other origins are refused. |
| Always `STATIC METAL` | Remove magnetic cases and mounts, move away from the laptop, press **Zero in Hand**. |
| Signature rejected by server | Rebuild with the server's `DEVICE_MASTER_KEY`, then reinstall. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | `adb uninstall com.pulse.enclave`, then install (the debug keystore changed). |
