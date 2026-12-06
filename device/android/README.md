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

Then run the web app on the laptop (`cd web && npm run dev`), open its `http://localhost` address,
choose the Strong check and connect to `ws://localhost:8765` ("Connect over the network", or the
Android OS-Enclave button if your web build has it). An `https` page cannot use this link.

Keep the app in the foreground with the screen on while you connect. The screen is held awake
only while a check runs.

## Live demo

The app opens on a calm light **Demo view**: it fits one screen and shows no raw numbers.

1. **Status pills** under the logo: `Standalone · USB ready` becomes `Connected to browser` (or
   `Port error`). Next to it, the field chip says `Field clean`, `Passive metal` or `Active EM`
   (`Calibrating…` at first). Tap `Passive metal`, or **Zero magnetic field** under the button, to
   re-zero in your hand before walking up to someone.
2. **Hero check card.** Press **Check my hand**: a 1.4 s buzz after a short settle, then
   `You're human.` or the reason it was rejected (soft surface, rigid surface, metal, active EM).
   The button then reads **Check again**.
3. **Strong check.** Start it from the browser (Meridian Bank). The card switches to
   `Living signature`, stepping through `Buzz 1/3` to `3/3`, then `You're human. Signed.` or
   `Could not verify.` Hold the phone still in your hand until then. Repeat with the phone on the
   table to show a rejection. If the Demo lab is open when a check starts, the app returns to the
   Demo view by itself.
4. **Footer cards.** *Evidence & details* is collapsed; tap it for tremor, grip, magnetic field and,
   after a Strong check, the signed verdict, `ctx` and a short signature. *What left this phone*
   states that no raw sensor data is sent, only the signed verdict and score.

### Demo lab

The **Demo lab** pill at top right swaps the Demo view for the engineering tools (the pill then
reads **← Demo**; the back button also returns). Hand checks and Strong checks update both views; calibration steps stay in the lab.

- **Raw magnetometer:** live µT, DC Δ and EM µT/s, XYZ and gauge. **Zero in Hand** re-zeroes it:
  bare hand is `CLEAN`, a steel object or ring held still is `STATIC METAL`, a magnet or servo
  moving nearby is `DYNAMIC MOTOR`.
- **Material calibration lab:** six environments (hand, both hands, fabric, steel, plastic,
  cardboard) measured with the 1.4 s buzz and compared in a table.
- **Haptic body-resonance:** pick `1.4 s buzz` or `0.25 s buzz`, press **Run Haptic Test**, and tap
  the waveform to switch between the captured probe and the live trace.

The phone has no pulse sensor, so the cardio axis is always reported as `na`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Browser says nothing answered | App open? Run `adb forward tcp:8765 tcp:8765` again; check `adb devices`. |
| Pill stays on "Standalone" | Open the web app from `localhost` or `127.0.0.1`; other origins are refused. |
| Always `STATIC METAL` | Remove magnetic cases and mounts, move away from the laptop, press **Zero magnetic field** (or **Zero in Hand** in the Demo lab). |
| Signature rejected by server | Rebuild with the server's `DEVICE_MASTER_KEY`, then reinstall. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | `adb uninstall com.pulse.enclave`, then install (the debug keystore changed). |
