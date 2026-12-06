# The Pulse device

The strong check's hardware. It measures the body itself, picks the face tasks and the stimulus
moments itself, decides, and signs its verdict with a key the browser never sees. Messages: `PROTOCOL.md`.

```
   head unit (Pi 5 behind it)
   [LED left] ───── USB camera ───── [LED right]      about 30 cm apart, paper over each LED
                      buzzer
                        │ USB                          Pi ──(Wi-Fi, WebSocket)──> check screen on the laptop
   hand unit (ESP32): fingertip on the pulse sensor, hand resting on the MPU6050
```

Build the hand unit first: it is also the fallback device if the Pi path fails.

## Wiring

| Part | Pin | Goes to |
|---|---|---|
| Pulse sensor | signal / + / - | ESP32 GPIO 34 / 3V3 (never 5 V) / GND |
| Capacitor 100 nF (and 10 uF if you have one) | | across the pulse sensor's + and - |
| MPU6050 | SDA / SCL / VCC / GND | ESP32 GPIO 21 / GPIO 22 / 3V3 / GND |
| Passive buzzer (the hand unit's own beep) | through a transistor | ESP32 GPIO 25 |
| Relay coil (knock test) | through a transistor, fed from a 9 V battery | ESP32 GPIO 26 |
| LED left, LED right | one transistor each | Pi GPIO 17 and GPIO 27 |
| Active buzzer | through a transistor if it is a bare two-pin part | Pi GPIO 22 |

Each white LED needs a transistor, because it wants about 3.2 V and more current than a Pi pin gives:

```
Pi pin ── 1 kΩ ── base            5 V ── resistor ── LED long leg
          emitter ── GND                   LED short leg ── collector
```

Start with a 47 Ω resistor (about 35 mA). Go down to 22 Ω (about 75 mA) only if people do not
react. Single flashes only, never a rapid strobe. Start the service with `--gpio 17,27,22`.

**The build of 2026-12-06: one transistor per lamp, so they flash separately.** Left lamp: a
2N2222A, its base fed from GPIO 17 through about 440 Ω. Right lamp: an S9013 (grade H, a high
gain), its base fed from GPIO 27 through 5 kΩ, which is enough for that transistor at 30 mA; two
220 Ω end to end in its place if the right lamp looks dimmer. Each LED has four 220 Ω side by
side to 5 V (about 30 mA). Start the service with `--gpio 17,27,22`. The lamp on the side the
check picked flashes, and the screen does not flash (it still beeps).

**What the side is used for.** With `--gpio`, the eyes turning toward the lit lamp within 0.12 to
0.7 s counts as a reaction, beside a blink and a hand flinch; turning away does not. The verdict
reports how often they turned toward it and away from it (`looked`, `lookedAway`). Frames with
the eyes shut are left out, since the tracker's guess jumps during a blink. By default the
direction is not required. `--require-gaze` makes it so: no pass unless the eyes turned toward
the lamp more often than away. **Do not use that flag before the direction is confirmed on real
faces:** `GAZE_SIGN` in `pi/signal_math.py` comes from the tracker's documentation, and if it is
the wrong way round every honest person fails. To confirm it, run a few checks and read `looked`
against `lookedAway`: an honest subject should score toward, and if it is the reverse, flip the sign.

**With only one transistor:** hang both LEDs on it, feed its base from GPIO 17 alone through
330 Ω to 2 kΩ, and start the service with `--gpio 17,17,22` (the same pin for both sides, so
every flash lights both lamps). Do not feed one base from two pins through two resistors: the
pin that stays low pulls the base down, and with unequal resistors the lamps stay dark.

**The TCRT5000 was tried and removed (2026-12-06).** It had two jobs, a finger-in-place detector
and a second pulse reading in infrared, and neither earned its place:
- As a pulse sensor it found no heartbeat. Pressed flat it reads 0 to 5 (blinded by its own
  reflected light); held where it reads mid-range (640 to 920), the finger's slow drift moves the
  reading by 150 to 240 counts and no steady rate shows in three recordings of 20 to 30 s.
- As a finger detector it watched a second fingertip, not the one on the pulse sensor, it reacts
  to any object, and it failed an honest run when that finger lifted during a nod. A finger that
  leaves the pulse sensor already breaks the pulse, which fails the check by itself.

Its code is gone from the firmware, the Pi service and the web app.

**The two buzzers.** The active one goes on the Pi (it sounds when switched on). The passive one
goes on the ESP32, which drives it with a tone: `BUZZER_PASSIVE = true` in `esp32/src/main.cpp`.
If you swap them, set that to `false`, and note that the Pi's pin can only switch a buzzer on
and off, so a passive one stays silent there. ESP32 buzzer circuit: GPIO 25 -> 1 kΩ -> base,
emitter -> GND, collector -> buzzer -, buzzer + -> 3V3.

**Knock test (relay XJ3FF-12VDC, 9 V battery).** The relay is glued to the same stiff plate as
the MPU6050, and the hand rests on that plate. Once per check, at a random moment 3 to 6 s after
the start, the firmware clicks the relay and the MPU6050 measures the tap.

```
9 V battery + ── relay coil pin 1
                 relay coil pin 2 ── transistor collector
ESP32 GPIO 26 ── 1 kΩ ── transistor base
transistor emitter ── GND          battery - ── GND (joined with the ESP32's GND)
diode across the two coil pins, stripe toward battery +     (not optional)
```

The two coil pins read a few hundred ohms on a multimeter; leave the two switch pins unconnected.
Never let the 9 V touch an ESP32 pin. Unplug the battery when not testing: it is small.

To test the relay circuit alone (no MPU6050 needed), type `{"cmd":"click"}` and Enter in
`pio device monitor`: the relay clicks once and the board answers `{"type":"click"}`.

Try it by hand first. In `pio device monitor` type `{"cmd":"knock"}` and Enter; the answer is
`{"type":"knock","peak":<mg>,"ring":<percent>}`. Do it ten times with a hand resting on the plate
and ten times with the plate on the table, and write the numbers down. **If the two sets do not
clearly differ, the test does not work with this build and stays out of the pitch.** If they do,
send the numbers and a threshold can be added. Until then the check only reports them; it does
not judge, and it runs only when the ESP32 is used alone (not through the Pi).

The MPU6050 is optional: the firmware looks for it at start-up and says `"gyro":true` in its
hello when it is there. It must sit under the resting hand, fixed so it moves with the hand.

- **Raspberry Pi (`pi/`)**: the trusted part. The camera plugs into it, so the picture never
  passes through software an attacker controls. It reads blinks, eye movements, the head's pose
  and the face's pulse; it gives two face tasks (blink twice, turn left or right, nod, tilt) and
  judges them on its own camera, so they are covered by its signature.
- **ESP32 (`esp32/`)**: reads the analog pulse sensor and streams it to the Pi over USB. On its
  own (no Pi) it can also run a simpler signed check: pulse plus a button press after its lamp flashes.

## Parts planned in docs/HAPTIC_AND_HAND_DEVICE.md (checked against this repository, 2026-12-05 20:50)

That document plans more for the hand unit. None of the rows below has firmware yet; the pins
are reserved here so nobody wires two things to one pin.

| Planned part | Pin | State |
|---|---|---|
| Coin vibration motor (3 V) | Replaced by the relay knock test on GPIO 26 (see "Knock test" above) | Not used |
| Magnetometer GY-271 (QMC5883L / HMC5883L) | Same two wires as the MPU6050: SDA GPIO 21, SCL GPIO 22, plus 3V3 and GND | Not bought, no firmware |
| Touch pad (foil under tape) | ESP32 GPIO 13 | No firmware |
| Force sensor FSR402 | ESP32 **GPIO 32** with a 10 kΩ divider. The document says GPIO 35, which is input-only and would also work | Dropped by the team |
| ESP32's internal Hall sensor | No wiring; keep GPIO 36 and 39 unconnected | `hallRead()` is missing from the ESP32 framework version this firmware builds with, so it would not compile as described |

Two points where that document and the code used to differ no longer do (protocol 0.2, merged
2026-12-06): the phone check is in `web/src/sensors/haptic.ts`, and every device signs
`<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>` with its own key (`PROTOCOL.md`, rule 3).

## Device keys

Every device signs its verdict with its own key (protocol 0.2, [PROTOCOL.md](PROTOCOL.md) rule 3).
Which key that is depends on what the server has:

- **Only `DEVICE_KEY`** (the setup before 0.2): every device holds that same key. Nothing to change.
- **`DEVICE_MASTER_KEY`**: each device holds HMAC-SHA256(master key, its id) as 64 hex characters,
  never the master key. The ids are `pulse-esp-01` (ESP32), `pulse-pi-01` (Raspberry Pi, or its
  `--id`) and `pulse-phone-01` (the Android app, which makes its own key when it is built). On your
  own computer, with the master key in `MASTER`, this prints one device's key to put in its secrets
  file:

  ```
  python -c "import hmac,hashlib,os,sys; print(hmac.new(os.environ['MASTER'].encode(), sys.argv[1].encode(), hashlib.sha256).hexdigest())" pulse-esp-01
  ```

A device on the list in the server's `REVOKED_DEVICES` is refused, whatever it signs.

## Raspberry Pi

Needs Raspberry Pi OS 64-bit and Python 3.9 to 3.12.

```
cd device/pi
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
echo "DEVICE_KEY=this-device-s-own-key" > ../secrets.env     # git-ignored; see "Device keys"
python pulse_device.py                         # camera only
python pulse_device.py --sensor /dev/ttyUSB0   # with the hand unit (pulse sensor and gyroscope)
python pulse_device.py --gpio 17,27,22         # with left lamp, right lamp, buzzer on those pins
```

Then on the laptop open the app **from http://localhost** (`npm run dev` in `web/`), choose
Strong check, type `ws://<the Pi's address>:8765` and press "Connect over the network". A page
on https cannot open a link to a device on the local network, so the deployed site cannot be
used for this; set `VITE_API_BASE=https://<the deployed site>` in `web/.env.local` if the
verdict should still be verified by the deployed server.

**First thing to check on the Pi:** `pip install mediapipe` must succeed and the service must
keep up (it prints nothing while healthy; watch the picture on the check screen). If the face
tracker does not install on this Pi, tell the team at once: the fallback is the ESP32-only device.

`--pulse-optional` passes on reactions alone. If you use it, do not say on stage that this
device reads a pulse.

### Without the Pi

```
python fake_device.py --port 8765          # a scripted living person: follows both tasks, reacts
python fake_device.py --port 8765 --dead   # no pulse, no reactions, no task followed: signs a failed verdict
python -m pytest -q                        # the check logic on a virtual clock (pip install pytest)
```

The fake runs the real check and the real signing in front of a scripted body, and the screen
labels it "Simulated device".

## ESP32

Wiring: sensor signal to **GPIO 34**, sensor + to **3V3 (never 5 V)**, sensor - to GND.
Tape the sensor to a fingertip with light, steady pressure and cover the back of its board.

```
cd device/esp32
cp include/secrets.example.h include/secrets.h     # then set this device's own key in it (see "Device keys")
pio run -t upload
pio device monitor        # a line of {"type":"s",...} about 50 times a second
```

For an ESP32-S3 change `board` in `platformio.ini` and check the pin numbers at the top of
`src/main.cpp` (the on-board lamp and the BOOT button differ between boards).

Used alone: in the app choose Strong check and "Connect over USB" (Chrome or Edge). When the
board's lamp flashes, press the BOOT button, or with the MPU6050 fitted just keep the hand
resting on it: a flinch counts. The press is deliberate, not a reflex: it proves a hand is at
the device, and the pulse proves the hand is alive. Say it that way on stage.

## State on 2026-12-06

- **The firmware in this branch has not been built or flashed yet.** It is `main`'s firmware (the
  tremor rule, a run of evenly spaced beats that repeat their shape, 20 s to read the pulse, the
  buzz at the end) signing as protocol 0.2: every check fires 3 flashes and needs 2 reactions,
  whatever the browser asks, so a check lasts about 25 to 37 s, and the signature also covers the
  transaction and the device's id. The runs below were made with `main`'s firmware (protocol 0.1,
  one flash when the browser asked for one). Build it, flash it, and run a check before trusting
  any number below for it. With `DEVICE_MASTER_KEY` on the server the board needs its own key
  (see "Device keys").
- The check logic, signing and the network link are tested with the scripted body (41 tests in
  `pi/test_check.py`: face tasks, the random first stimulus, the contact pulse sensor, flinch and the
  tremor rule; one of them, the spread of the first stimulus, fails about one run in six by chance);
  one full run through the browser with the fake device, including its face tasks, was accepted
  by the server. The head-turn sign (`HEAD_YAW_SIGN`) is still unconfirmed on a real face.
- `pulse_device.py` **ran on a Raspberry Pi 5 on 2026-12-06** (Raspberry Pi OS Bookworm, Python
  3.11; `pip install -r requirements.txt` worked, with mediapipe 1.3.0 and OpenCV 5.1):
  - One full check driven from a laptop over Wi-Fi: hello, two face tasks, three stimuli, a
    verdict whose signature verified against the device key. It failed as a human check, rightly:
    nobody sat at the camera and the hand unit lay on the table (`held` false, 0.12).
  - The hand unit reads over USB on the Pi at 50 samples a second (`/dev/ttyUSB0`).
  - **The camera is too slow in a dim room.** The 480p USB camera gives 8.7 frames a second on
    automatic exposure there (brightness 71 of 255), far below what blink timing needs. With a
    fixed exposure it gives 30 but the picture is black. It needs bright, steady light on the
    face; nothing in software fixes that. No face has been tracked on the Pi yet.
  - **Power:** the Pi reported under-voltage (`vcgencmd get_throttled` 0x50005, 4.78 V at its
    input). Use a short, thick cable on the power bank's strongest port.
  - A laptop's Wi-Fi hotspot must be on 2.4 GHz for the Pi to see it when the laptop itself is
    on a 5 GHz channel reserved for radar (eduroam, channel 124).
  - **It starts by itself when the Pi is powered on** (`pi/pulse.service`, copied to
    `/etc/systemd/system/` and enabled; written for the user `pi-slave1`, so change the name and
    paths in it for another Pi). After a restart the service answered again within 35 s. If the
    hand unit or the camera is not plugged in it keeps retrying every 3 s.
  - `pi/run-pulse.sh [--gpio 17,27,22]` restarts it with other arguments and remembers them for
    the next start; its log is `~/pulse-service.log`.
  - **The two lamps work** on GPIO 17 and 27, one transistor each, and the service runs with
    `--gpio 17,27,22`. One lamp's group of four 220 ohm resistors was miswired at first; a jumper
    from the collector column to ground is the quick way to tell an LED-side fault from a
    transistor-side one.
  - **First check with a real face on the Pi's camera (07:40, driven by a script, so the person
    could not see the instructions):** the face was tracked at about 8 frames a second; a nod
    was seen ("nodded after 1944 ms"); of two blinks asked for, one was seen; one of three lamp
    flashes drew a reaction (135 ms); no eye turn toward or away from a lamp was seen. No pulse
    and "not held", because the hand unit lay on the table. Signed, signature valid, fail.
  - **The Pi reads the hand unit's pulse with the hand unit's own rule, made stricter.** A run of
    evenly spaced beats, and the wave must look like itself one beat later (0.4 or more; 0.6 for
    a run of only six beats). Without that second condition, noise that trips the beat detector
    at its fastest pace read as "164 beats a minute". All fifteen recordings of the night come
    out right in every window. The ESP32's own firmware does not have the second condition yet.
  - **With a hand unit the screen is sent the sensor's wave**, during a check and between checks,
    so the wave, the number and the "Pulse sensor ready" chip are the real sensor. Before, the
    Pi sent the face's colour from a camera at 8 frames a second, and the screen showed "159".
  - **Every flash lights both lamps together**, once, for 0.18 s (the team's choice: one small lamp
    was easy to miss). With both lit there is no side to look toward, so the eye-direction rule
    is off and a reaction is a blink or a hand flinch. `--one-side` brings back the single lamp on
    a random side, with the eyes turning toward it counted (and `--require-gaze` to demand it).
  - Not yet seen: a clean pulse through the Pi (every recording there was irregular or flat), a
    check through the browser against the Pi, and a pass.
- The ESP32 firmware's signing code is tested on a PC against the server's vectors
  (`esp32/test/test_hmac.cpp`). **It ran on the real hand unit on 2026-12-06** (one person, over
  USB, driven by a script and not yet through the browser):
  - Two full checks. The pulse was found at 71 and 75 beats per minute, and both signatures
    verified against the device key. The first failed with 0 of 3 reactions
    (nobody reacted); the second passed with 3 of 3, at 317, 283 and 336 ms. The messages do not
    say whether a reaction was a flinch or a press of BOOT, so the flinch thresholds
    (`FLINCH_MIN_DPS`, `FLINCH_FACTOR`, also in `pi/signal_math.py`) are still unproven.
  - The pulse sensor's wave is small (about 50 to 70 counts of 4095) and needs the sensor taped
    to the finger: pressing by hand gave no usable pulse. Each sample is the mean of 20 ms of
    reads; with single reads the heartbeat was lost in the converter's noise.
  - One check through the browser over USB: connected, run and signed, and the server accepted
    the board's verdict and rejected an edited copy (`bad-signature`). It failed as a human check
    (the finger detector, since removed, saw a finger lift).
  - **The knock test measures a knock but does not tell a hand from a table.** With the relay
    taped beside the MPU6050 on a wooden spoon, 20 taps at 4 a second in each position
    (`{"cmd":"burst"}`), peak shake in mg as median (range):

    | Position | Switch-on | Release |
    |---|---|---|
    | Lying on the table, untouched | 482 (345 to 577) | 628 (448 to 780) |
    | Held by the far end | 492 (360 to 629) | 854 (573 to 1066) |
    | A hand resting beside the parts | 468 (318 to 540) | 808 (565 to 887) |

    The switch-on peak is the same everywhere. The release peak is about a third higher when the
    spoon is held up than when it lies on the table, but the ranges overlap, and where the hand
    holds it makes no difference. One tap's peak varies by a fifth by itself (the tap is shorter
    than the gap between two readings). One person, one run: keep it "measured, not judged".
  - **Buzzing the relay (`{"cmd":"buzz"}`) gives a strong, steady vibration.** Average shake over
    one second, hands off: 102 mg at 10 switches a second, 166 at 20, 209 at 30, 242 at 40, 282 at
    50, 317 at 60. With the relay and the MPU6050 taped side by side on a wooden spoon, at 60 a
    second, three buzzes of 1.5 s in each position (one person, one run):

    | Position | Shake while buzzing (mg) | Shake in the 200 ms before, relay off (mg) |
    |---|---|---|
    | On the table, hands off | 300, 303, 303 | 4.3, 4.3, 4.3 |
    | Held by the far end | 390, 386, 388 | 13.7, 18.7, 13.4 |
    | A hand resting beside the parts | 319, 320, 320 | 12.0, 8.9, 7.0 |
    | On the table again | 314, 318, 315 | 4.3, 4.7, 4.4 |

    What this shows and does not show:
    - A reading repeats within about 1%, but the table itself drifted from about 302 to 316 between
      runs (in an earlier run that never left the table: 316, 312, 310, 302).
    - Held by the far end the spoon shakes about a quarter more than on the table, every time.
    - A hand beside the parts (320) cannot be told from the table (302 to 316). It does shake less
      than the far-end hold, so the hand takes something away, but not against a table.
    - **The shake before the buzz separated a hand from the table in all six readings** (7 to 19 mg
      against 4.3 to 4.7): a hand is never still. Anything hand-held would show it, so it says
      "held by something alive or moving", not "skin". Nothing in the code judges it yet.
  - **Tremor rule (in the verdict): the unit must be held by a hand.** A hand is never still.
    One-second averages of the gyroscope's turning rate: lying on a table never above 0.15
    degrees a second, in a hand never below 0.94 (in the air or resting on the table; 15 s each).
    The stillest second of a check, counted from 3 s after the start, must be at least 0.4, or
    the pulse does not count (`held`, `tremor` in the verdict). Checks on the board: table 0.13
    and 0.14, not held; hand 0.75, 1.0, 1.28 and 1.76, held. One run had the unit picked up late
    and read "not held", which is why the first 3 s are now left out. It proves "held by something
    that moves a little", not skin: a unit taped to anything that trembles would pass it.
  - **Vibration evidence (in the verdict, low trust): 10 of the 100 points, never needed to
    pass.** At the very end of a check the relay buzzes for half a second at 60 a second and the average
    shake is reported (`buzz`). Held in a hand it read 343 to 419 mg; lying on a table 235 to 367,
    depending on how it lay. **So this number does not tell a hand from a table**, and the points
    are only given to a unit the tremor rule found held and that shook at 305 mg or more.
    It adds little beyond the tremor rule; it is there because the team wants the response shown.
  - **The buzz must come last.** It stops every other reading for 0.7 s. Placed 3 to 6 s into the
    check it fell inside the 12 s the pulse is read from (a check with one flash lasts only 12 to
    15 s) and the board found no pulse on a finger that read a clean 92 beats a minute when left
    alone. With the buzz after everything else, two checks with one flash found 82 and 84.
  - **First full pass through the browser with a real person (2026-12-06, 03:50):** Strong
    check over USB, "You're human. Signed.", score 100. The board read 81 beats a minute, counted
    1 of 1 reactions (474 ms), found the unit held (1.82 degrees a second in its stillest second)
    and gave the vibration points (367 mg); the laptop saw both face instructions followed. One
    person, one pass, after several failed attempts: the pass rate is not known.
  - **A strong reading at 09:00, cause not established.** On the unchanged 3.3 V wiring the same
    finger once gave a swing of 100 to 220 counts a second around a level of 2600 (the usual
    resting level is 1840) and read 80 beats a minute; minutes later the reading sat flat at
    4070, the top of the scale. Both point to much more light reaching the sensor than its own
    green light gives, most likely the bright lamp added for the Pi's camera shining through or
    past the fingertip. An earlier version of this note said the sensor had been rewired to 5 V
    with a divider: that was a wrong assumption, the wiring was never changed. Whether light
    through the fingertip is a dependable way to a stronger pulse has not been tested.
  - The size of the wave also dips for a few seconds now and then (220 down to 25 and back within
    ten seconds, finger still). The beat detector used to lose two to four beats in such a dip.
  - **The pulse in a fingertip comes and goes by itself, and that is what fails most checks.**
    With the finger still, the wave's swing went from 5 counts to 126 over 20 s in one recording,
    and in another held 160 to 240 for 30 s and then fell to 23 within 3 s, with the level steady
    and no jolt. Four recordings in a row were flat (swing 13 to 19) on a finger that read a clean
    92 and 75 beats a minute minutes before and 83 to 88 minutes after. The sensor reacts fully to
    light (0 to 4092 when the finger is lifted) and the relay buzz does not disturb it (swing 160
    to 240 before and after a buzz). The likely cause is the finger's own blood flow closing down
    (cold hands at night); not proven. Warm the hand before a check.
  - **The board's pulse rule is a run of 6 evenly spaced beats** in the last 12 s, not all the
    beats of the 12 s together: one jolt used to blind the beat detector for about 10 s. Replayed
    over eleven recordings of that night: the four with a pulse always pass (one passed half the
    time before), the six without never pass.
  - **The flinch works with the gyroscope:** in one held check, three jerks of the hand after the
    flash were caught at 235, 213 and 174 ms with no button pressed. They were deliberate jerks;
    whether a resting hand flinches enough by itself is still not known.
  - The Pi service (`pi/check.py`) has the tremor rule too (same numbers; tested with a scripted hand
    unit that lies on a table, one that is held, and one picked up late). It does not have the
    vibration evidence: the buzz runs only inside the ESP32's own check.
  - **Our MPU6050's z axis is faulty:** it sticks at its limit or jumps by a step when the relay
    taps it, which read as knocks of up to 13 g. The knock is measured on x and y only.
    `{"cmd":"trace"}` prints every reading of one knock.
  - This board does not enter download mode by itself: hold BOOT while uploading.
