# Pulse device protocol

One JSON object per line, in both directions. The same messages are used whatever carries them:
USB serial at 115200 baud (ESP32) or a WebSocket (Raspberry Pi). The browser side is
`web/src/sensors/device.ts`. Change both sides together.

A browser ignores message types and fields it does not know. Added on 2026-12-05: `"tasks"` in
`hello`, the `task` and `task_done` messages, `"tasks"` in `verdict`, and random first-stimulus
moments (see the rules below).

**Version 0.2 (2026-12-06) changes the signature**, so devices and server change together: the
signed text now also covers the transaction (`ctx`) and the device's id, each device signs with
its own key, `start` carries `ctx` instead of `n`, and every device fires 3 stimuli whatever the
browser asks. The verdict also names the device and the transaction and reports its `axes`. A
device on 0.1 is refused with `bad-signature`. The Android app (branch `v0.2-android-enclave`)
speaks this version too.

**Version 0.3 (2026-12-06) makes the strong check two steps on two devices.** Nothing changes on
the devices: each still runs one check and signs it as below. The browser runs the phone first
(step 1: metal near the hand on its magnetometer, and how it shakes in a hand when it vibrates),
then the Pulse sensor (step 2, the ESP32 or the Pi: the pulse, and the gyroscope's tremor of a
hand), both on the **same** `nonce` and `ctx`, and sends both verdicts to the server together:
`{"challenge":{...},"level":"strong","devices":[<phone>,<sensor>]}`, each entry
`{"deviceId","pass","score","sig","axes"}`. The server checks each signature with that device's
own key and accepts only exactly two different devices; the check passes only when both signed a
pass, its score is the lower of the two, and the token names both (`"devices":[...]`). One
device alone is refused with `bad-devices`, the same device twice with `same-device-twice`.

## Browser to device

| Message | Meaning |
|---|---|
| `{"cmd":"hello"}` | Introduce yourself. |
| `{"cmd":"knock"}` | ESP32 with the relay only, and only when no check is running: tap once and answer `{"type":"knock","peak":<mg>,"ring":<percent>,"raw":<mg>,"n":<readings>}`. For trying the knock test by hand: `raw` is the largest shake seen even when it is under the 30 mg that counts as a knock (then `peak` is 0), `n` the number of accelerometer readings taken. |
| `{"cmd":"burst","n":20,"hz":4}` | ESP32 with the relay only, and only when no check is running: `n` taps (up to 60) at `hz` a second (1 to 5), then `{"type":"burst","hz":4,"on":[...],"off":[...]}`: each tap's peak shake at switch-on and at release, in thousandths of g. For comparing mounts and hand positions. |
| `{"cmd":"buzz","hz":30,"ms":1000}` | ESP32 with the relay only, and only when no check is running: switch the relay `hz` times a second (1 to 80) for `ms` (100 to 5000), then `{"type":"buzz","hz":30,"ms":1000,"rms":<mg>,"still":<mg>,"peak":<mg>,"n":<readings>}`. `rms` is the average shake while buzzing, `still` the same measure over the 200 ms before it. Write the command with no spaces. |
| `{"cmd":"trace"}` | ESP32 with the relay only, and only when no check is running: one knock, then every accelerometer reading of it as `{"type":"trace","rest":[x,y,z],"us":[...],"x":[...],"y":[...],"z":[...]}` (microseconds after the tap; thousandths of g). For looking at the knock by hand. |
| `{"cmd":"start","nonce":"<32 hex>","ctx":"<64 hex or empty>"}` | Run one check. Both come from the server's challenge and are signed back. `ctx` is empty, or the SHA-256 of what the person is approving (a bank transfer, say). The device refuses to start unless `nonce` is exactly 32 and `ctx` exactly 0 or 64 lowercase hex characters, so no `\|` can reach the signed text. An `"n"` from an older browser is ignored. |

## Device to browser

| Message | Meaning |
|---|---|
| `{"type":"hello","id":"pulse-01","fw":"0.1","pulse":true,"gyro":false,"touch":true,"camera":false}` | Answer to `hello`: which sensors this device has. `"sim":true` marks a stand-in with a scripted body; the screen labels it. `"tasks":true` (Raspberry Pi and its stand-in) means the device gives and judges face tasks itself; absent or false (ESP32) means it gives none. `"lamps":true` (a Pi started with `--gpio`) means the device flashes its own lamp on one side: the screen then beeps but does not flash, because a white screen would light both sides at once. |
| `{"type":"task","i":0,"kind":"left","t":15500,"ms":3800}` | The device has just given face task `i`. `kind` is one of `blink` (blink twice), `left` (turn your head left), `right` (turn your head right), `nod` (nod your head), `tilt` (tilt your head to either side); left and right are the subject's own. `t` = device clock in ms, `ms` = how long the subject has to follow it. The browser shows the instruction at once and hides it after `ms`. |
| `{"type":"task_done","i":0,"done":true,"ms":640,"detail":"turned after 640 ms"}` | The window of task `i` has closed and the device judged it. `ms` = from the instruction to the first sign of following it, `null` when not done. `detail` is one line for the evidence list (for example `turned the wrong way`, `only one blink`, `head did not nod`). For display only. |
| `{"type":"s","t":12345,"p":50123,"m":0.02}` | One sample. The ESP32 sends about 50 a second all the time (so a Pi can read them); the Pi sends one per camera frame while a check runs. `t` = device clock in ms, `p` = raw pulse value, `m` = how fast the hand is turning, in degrees a second (0 when there is no gyroscope). For display only. |
| `{"type":"stim","i":0,"side":"L","t":15000}` | The device has just fired stimulus `i` on side `L` or `R`. The browser flashes the whole screen white and beeps at once. `side` is still sent (it picks the device's own lamp) but the screen no longer shows it (since 2026-12-05). |
| `{"type":"react","i":0,"ms":210}` | The device measured a reaction to stimulus `i`, `ms` after it. For display only. |
| `{"type":"frame","jpg":"<base64 JPEG>"}` | Raspberry Pi only: a small picture from the device's camera, about 10 a second, for showing on the screen. It goes to the user's own browser over the local link and is never sent to the server. |
| `{"type":"verdict","nonce":"<same>","ctx":"<same>","deviceId":"pulse-pi-01","pass":true,"score":92,"bpm":71,"reactions":3,"tasks":[{"kind":"left","done":true,"ms":640},{"kind":"blink","done":true,"ms":910}],"axes":{"cardio":"pass","reflex":"pass","physical":"na","stimulusLocked":true},"sig":"<64 hex>"}` | The device's decision and its signature. Ends the check. `deviceId` is the id the device signed with (the same as in its `hello`). `axes` are the three kinds of evidence: `cardio` (a pulse: `pass`, `warn` when its rhythm is too regular to be sure, `fail`, or `na` with no pulse sensor), `reflex` (reactions to the stimuli: `pass` or `fail`), `physical` (the device's own proof of a body: on the hand unit, the tremor rule below; `pass`, `fail`, or `na` when nothing measures it) and `stimulusLocked` (a response came right after a stimulus). `tasks` lists every face task given, in order (`ms` is `null` when not done); it is empty or absent when the device gave none. With side lamps (a Pi started with `--gpio`) there are `"looked"` and `"lookedAway"`, the number of flashes after which the eyes turned toward the lit lamp or away from it, and `"gazeRequired"` (true when the Pi was started with `--require-gaze`: then a pass needs `looked` to be larger than `lookedAway`). With a gyroscope under the hand (ESP32 used alone, or a Pi reading the hand unit) there are `"held"` and `"tremor"`: `tremor` is the unit's average turning rate in the stillest second of the check, in degrees a second, counted from 3 s after the start, and `held` is false when that is under 0.4, which means the unit lay somewhere instead of in a hand; its pulse is then not counted. With the relay fitted (ESP32 used alone) there are also `"buzz"` (the unit's average shake while the relay buzzed for half a second at the very end of the check, in thousandths of g) and `"vibration"` (true when the unit was held and that is at least 305). The number alone does not tell a hand from a table, so it only counts for a held unit. That is low-trust evidence: it adds 10 of the 100 points to the signed score and is never needed to pass. `axes` and these extra fields are not covered by the signature: they explain the verdict, and only `pass` and `score` are signed (they already include the tasks), together with the nonce, the ctx and the device id. |

## Rules the device must keep

1. **The device chooses the tasks, the number of stimuli, the moments and the sides**, from its
   hardware random source. The browser never tells it what, how many or when: every check fires
   **3 stimuli** (a browser that could ask for one would need a single lucky reaction).
   - With face tasks (Raspberry Pi): two different tasks, never both `left` and `right`. The
     first is given 1.5 s after `start`, the second 1.5 + 3.8 + 0.6 = 5.9 s after it; each may be
     followed from 250 ms to 3.8 s after it is given. The first stimulus fires at a random moment
     0.3 to 1.8 s after the last task window ends (so 10 to 11.5 s after `start`).
   - Without face tasks (ESP32): the first stimulus fires at a random moment 9 to 12 s after `start`.
   - Each further stimulus follows after a random gap of 3.5 to 7 s. The first moment is never a
     fixed one: with a single stimulus, a fixed moment could be learned and played back.
   - The device judges each task once its window has closed (and sends `task_done`) before any
     stimulus fires.
2. **The device decides.** `pass` and `score` come from what the device measured itself. Nothing
   the browser sends after `start` may change them.
3. **The signature** is HMAC-SHA256 with the device's own key over the exact text
   `<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>`, written as 64 lowercase hex characters. `score` is
   a whole number from 0 to 100; `ctx` may be empty. Example text:
   `522a0e982f4f7be7d6b91fb8187918c8||pulse-esp-01|1|92`. The server builds the same text in
   `deviceMessage()` in `web/server/protocol.ts`, and the same vectors are tested on every side
   (`web/server/core.test.ts`, `pi/test_check.py`, `esp32/test/test_hmac.cpp`).
   - **The device's own key.** When the server has `DEVICE_MASTER_KEY`, a device's key is
     HMAC-SHA256(`DEVICE_MASTER_KEY`, deviceId) as 64 lowercase hex characters, used as the key
     text. A device holds only its own key, never the master key, so a key taken from one device
     cannot sign for another. Without `DEVICE_MASTER_KEY` the server uses `DEVICE_KEY` for every
     device (the setup before 0.2), and each device holds that same key.
   - The server refuses a device listed in `REVOKED_DEVICES`, and a verdict that comes back less
     than 10 s after its challenge was issued.
4. The verdict must arrive within 60 s of `start`, or the browser gives up. In a strong check each
   of the two steps gets its own 60 s; the challenge lives 120 s, enough for both.
5. Lines that do not start with `{` are ignored by the browser, so boot messages are harmless.

## What "pass" means on the device

A pulse is present (45 to 180 beats a minute, at least 6 beats, intervals that vary a little but
not wildly) **and** the body reacted to at least 2 of the 3 stimuli within 60 to 700 ms
**and**, when the device gives face tasks, every task was followed. Which reaction is measured
depends on the sensors: a flinch on the gyroscope, a touch on the touch pin, or (Raspberry Pi
with the camera) a startled blink. The flash fills the whole screen, so an eye movement toward a
side no longer counts.

A face task is judged on the device's own camera, by the same rules as `judgeTask` in
`web/src/signal/tasks.ts` (thresholds in `pi/signal_math.py`, kept in step with
`web/src/signal/config.ts`). The rest pose is the median of the last 200 ms before the
instruction; nothing earlier than 250 ms after the instruction counts.

| Task | Followed when |
|---|---|
| `blink` | 2 blink onsets inside the window. |
| `left`, `right` | The first head turn of at least 0.25 (yaw, in face widths) goes the asked way. A first turn the wrong way fails the task, whatever follows. |
| `nod` | The head goes down by at least 0.07 (pitch, share of the eyes-to-chin distance), then back to within half of that. |
| `tilt` | The head tilts at least 10 degrees to either side. |

Score: with face tasks, 40 for the pulse + 35 × the share of tasks followed + 20 × the share of
stimuli answered + up to 5 when the heart rate rose by 2 beats a minute or more after a stimulus
(read only from a contact sensor), at most 100. Without face tasks, 50 for the pulse + 40 × the
share of stimuli answered.
