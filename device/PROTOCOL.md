# Pulse device protocol

One JSON object per line, in both directions. The same messages are used whatever carries them:
USB serial at 115200 baud (ESP32) or a WebSocket (Raspberry Pi). The browser side is
`web/src/sensors/device.ts`. Change both sides together.

## Browser to device

| Message | Meaning |
|---|---|
| `{"cmd":"hello"}` | Introduce yourself. |
| `{"cmd":"start","nonce":"<32 hex>","n":3}` | Run one check with `n` stimuli. The nonce comes from the server and must be signed back. |

## Device to browser

| Message | Meaning |
|---|---|
| `{"type":"hello","id":"pulse-01","fw":"0.1","pulse":true,"gyro":false,"touch":true,"camera":false}` | Answer to `hello`: which sensors this device has. `"sim":true` marks a stand-in with a scripted body; the screen labels it. |
| `{"type":"s","t":12345,"p":50123,"m":0.02}` | One sample. The ESP32 sends about 50 a second all the time (so a Pi can read them); the Pi sends one per camera frame while a check runs. `t` = device clock in ms, `p` = raw pulse value, `m` = how fast the hand is turning, in degrees a second (0 when there is no gyroscope), `f` = 1 when a finger is on the pulse sensor, 0 when not (absent when the device has no finger detector), `p2` = raw reading of the second, infrared pulse sensor (absent when there is none). For display only. |
| `{"type":"stim","i":0,"side":"L","t":15000}` | The device has just fired stimulus `i` on side `L` or `R`. The browser flashes that half of the screen and beeps at once. |
| `{"type":"react","i":0,"ms":210}` | The device measured a reaction to stimulus `i`, `ms` after it. For display only. |
| `{"type":"frame","jpg":"<base64 JPEG>"}` | Raspberry Pi only: a small picture from the device's camera, about 10 a second, for showing on the screen. It goes to the user's own browser over the local link and is never sent to the server. |
| `{"type":"verdict","nonce":"<same>","pass":true,"score":92,"bpm":71,"reactions":3,"sig":"<64 hex>"}` | The device's decision and its signature. Ends the check. An extra `"finger":false` means the finger left the pulse sensor for more than half a second after the first 3 s, so the pulse was not counted; `"finger":true` means it stayed. With a second, infrared pulse sensor there is also `"bpm2"` (its heart rate, 0 when it found none) and `"agree"` (true when the two rates are within 8 beats a minute). These extra fields are not covered by the signature: they explain the verdict, and only `pass` and `score` are signed. |

## Rules the device must keep

1. **The device chooses the moments and the sides.** After `start` it waits a baseline of 12 s,
   then fires each stimulus after a random gap of 3.5 to 7 s, from its hardware random source.
   The browser never tells it when.
2. **The device decides.** `pass` and `score` come from what the device measured itself. Nothing
   the browser sends after `start` may change them.
3. **The signature** is HMAC-SHA256 with the device key over the exact text
   `<nonce>|<1 or 0>|<score>`, written as 64 lowercase hex characters. `score` is a whole number
   from 0 to 100. Example text: `522a0e982f4f7be7d6b91fb8187918c8|1|92`.
   The server builds the same text in `deviceMessage()` in `web/server/core.ts`.
4. The verdict must arrive within 60 s of `start`, or the browser gives up.
5. Lines that do not start with `{` are ignored by the browser, so boot messages are harmless.

## What "pass" means on the device

A pulse is present (45 to 180 beats a minute, at least 6 beats, intervals that vary a little but
not wildly) **and** the body reacted to at least 2 of the 3 stimuli within 60 to 700 ms. Which
reaction is measured depends on the sensors: a flinch on the gyroscope, a touch on the touch pin,
or (Raspberry Pi with the camera) a blink or an eye movement toward the stimulus side.
