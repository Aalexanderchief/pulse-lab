# Pulse device protocol

One JSON object per line, in both directions. The same messages are used whatever carries them:
USB serial at 115200 baud (ESP32) or a WebSocket (Raspberry Pi). The browser side is
`web/src/sensors/device.ts`. Change both sides together.

## Browser to device

| Message | Meaning |
|---|---|
| `{"cmd":"hello","token":"<optional pairing token>"}` | Introduce yourself (Pi requires valid Origin + pairing token before streaming frames or accepting `start`). |
| `{"cmd":"start","nonce":"<32 hex>","ctx":"<64 hex or empty>"}` | Run one check. The device **always hardcodes 3 stimuli** (any `n` from the browser is ignored to prevent stimulus-count bypass). `nonce` and `ctx` come from the server and must be strict lowercase hex (blocks `|` delimiter injection). |

## Device to browser

| Message | Meaning |
|---|---|
| `{"type":"hello","id":"pulse-pi-01","fw":"0.2","pulse":true,"gyro":true,"touch":false,"camera":true,"ir":true,"leds":true,"finger":true}` | Answer to `hello`: which sensors this device has (`"finger":true` when a TCRT5000 finger-in-place detector is attached). `"sim":true` marks a stand-in with a scripted body; the screen always labels it as simulated. |
| `{"type":"s","t":12345,"p":50123,"m":0.02,"f":1,"p2":412}` | One sample. The ESP32 sends about 50 a second all the time (so a Pi can read them); the Pi forwards contact samples or camera frames while a check runs. `t` = device clock in ms, `p` = pulse value, `m` = hand rotation speed in deg/s (0 when there is no gyroscope), `f` = 1 when a finger is on the pulse sensor, 0 when not (absent without finger detector), `p2` = raw reading of the second infrared pulse sensor (absent when none). For display only. |
| `{"type":"stim","i":0,"side":"L","t":15000}` | The device has just fired stimulus `i` on side `L` or `R` (and its own GPIO LEDs/flash when wired). The browser flashes that half of the screen and beeps at once. |
| `{"type":"react","i":0,"ms":210}` | The device measured a reaction to stimulus `i`, `ms` after it. For display only. |
| `{"type":"frame","jpg":"<base64 JPEG>"}` | Raspberry Pi only: a small picture from the device's camera, about 10 a second, sent only after authentication. Stays on the local link and is never sent to the server. |
| `{"type":"verdict","nonce":"<32 hex>","ctx":"<64 hex or empty>","deviceId":"pulse-pi-01","pass":true,"score":92,"bpm":71,"reactions":3,"finger":true,"bpm2":72,"agree":true,"axes":{"cardio":"pass","reflex":"pass","physical":"pass","stimulusLocked":true},"sig":"<64 hex>"}` | The device's 3-axis decision and its per-device HMAC signature. Optional explanatory fields (not signed): `"finger"` (whether the finger stayed on the sensor), `"bpm2"` (second IR pulse BPM), `"agree"` (true when both pulse rates are within 8 BPM). Ends the check. |

## Rules the device must keep

1. **The device chooses the moments, the sides, and the stimulus count.** The device always runs
   **3 stimuli** (never trusting a browser-supplied count). After `start` it waits a baseline
   (supplemented by its pre-warmed sensor buffer), then fires each stimulus after a random gap
   from its hardware random source (`secrets` / `esp_random`).
2. **The device validates inputs before signing.** `nonce` must be exactly 32 hex chars; `ctx` must
   be empty or exactly 64 hex chars. No `|` characters are ever signed.
3. **The device decides.** `pass`, `score`, and `axes` come solely from what the device measured.
   Nothing the browser sends after `start` may change them.
4. **Per-device key & canonical signature.** Each device is provisioned with its own unique key
   `K_dev = HMAC-SHA256(DEVICE_MASTER_KEY, deviceId)` (never the master key itself, so compromising
   one device cannot forge verdicts for another). The signature is HMAC-SHA256 with `K_dev` over
   the exact text:
   `<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>`
   written as 64 lowercase hex characters (`score` is an integer `0..100`).
   Example: `522a0e982f4f7be7d6b91fb8187918c8||pulse-pi-01|1|92`.
   The server builds the same text in `deviceMessage()` in `web/server/core.ts`.
5. The verdict must arrive within 60 s of `start`, or the browser gives up.
6. Lines that do not start with `{` are ignored by the browser, so boot messages are harmless.

## What "pass" means on the device (3-axis quorum)

The device evaluates three independent physiological axes:
- **Cardiovascular (`cardio`)**: pulse present (45–180 BPM, ≥6 beats, SNR ≥ 0.24, variable HRV; steady rhythm with low RMSSD is marked `warn` to accommodate 2080 pacemakers/implants) + optional stimulus-locked HR startle delta (≥ +2 BPM).
- **Involuntary Reflex (`reflex`)**: reacted to ≥2 of 3 stimuli within 60–700 ms (blink, directional gaze, gyro micro-flinch, IR pupil, or button fallback).
- **Physicality (`physical`)**: hardware anti-spoof integrity (IR anti-screen reflectance / live micro-motion / contact-sensor physics).

**Pass rule**: at least **2 independent axes** must pass **and** at least 1 stimulus-locked response must be present (so a pre-recorded human replay with a pulse cannot pass without reacting to unpredictable stimuli, while an augmented human with a pacemaker still passes on Reflex + Physicality).
