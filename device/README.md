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
| TCRT5000 (finger in place) | D0 / A0 / VCC / GND | ESP32 GPIO 27 / GPIO 35 / 3V3 / GND |
| Infrared LED above the fingertip (experiment) | long leg / short leg | 3V3 through 100 Ω / GND |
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

The TCRT5000 sits right beside the pulse sensor, facing the same fingertip. Turn the small
screw on its board until its light comes on with a finger over it and goes off without. If a
check then says the finger left while it did not, the board's output is the other way round:
flip `FINGER_ACTIVE_LOW` in `esp32/src/main.cpp`. **If the TCRT5000 is not fitted, set
`PIN_FINGER` to -1**, or every check fails on "the finger left".

**Second pulse reading, in infrared.** GPIO 35 is streamed as `p2` in every sample line. With a
finger resting on the TCRT5000 (and, for a stronger signal, an infrared LED shining down through
the fingertip), watch `p2` in `pio device monitor`: it should rise and fall about once a second,
by more than a few counts. The device finds beats in it and reports `bpm2` and `agree` in the
verdict; the screen shows them. By default this is **reported only**. Once the signal is proven
on several people, make it count: `REQUIRE_IR_AGREEMENT = true` in `esp32/src/main.cpp`, or
`--require-ir-agreement` on the Pi.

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
| Touch pad (foil under tape) | ESP32 GPIO 13 | No firmware; the TCRT5000 already detects the finger |
| Force sensor FSR402 | ESP32 **GPIO 32** with a 10 kΩ divider. The document says GPIO 35, which is now the infrared pulse reading | Dropped by the team |
| ESP32's internal Hall sensor | No wiring; keep GPIO 36 and 39 unconnected | `hallRead()` is missing from the ESP32 framework version this firmware builds with, so it would not compile as described |

Three more points where that document and the code differ today:
- It says the phone check is "implemented in `web/src/sensors/haptic.ts`". That file is not in the repository.
- It describes a signed message `<nonce>|<ctx>|<deviceId>|<1|0>|<score>` with a key derived per device. The code signs `<nonce>|<1 or 0>|<score>` with one shared key (`PROTOCOL.md`, rule 3).
- It does not mention the TCRT5000 finger detector or the second, infrared pulse reading, which are built.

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

## State on 2026-12-05

- The check logic, signing and the network link are tested with the scripted body (28 tests in
  `pi/test_check.py`: face tasks, the random first stimulus, finger, flinch and infrared pulse);
  one full run through the browser with the fake device, including its face tasks, was accepted
  by the server. The head-turn sign (`HEAD_YAW_SIGN`) is still unconfirmed on a real face.
- `pulse_device.py` (camera and face tracker on the Pi) has **never run**: no Pi was available
  when it was written.
- The ESP32 firmware compiles for the `esp32dev` board, and its signing code is tested on a PC
  against the server's vectors (`esp32/test/test_hmac.cpp`). It has **never run on a board**:
  the beat detection, the button timing and the flinch thresholds are untested against real
  sensors. **Whether a flash and a beep make a resting hand flinch enough to measure is not known:**
  try it on a few people and adjust `FLINCH_MIN_DPS` and `FLINCH_FACTOR` (the same numbers are in
  `esp32/src/main.cpp` and `pi/signal_math.py`). Its first stimulus now comes at a random moment
  9 to 12 s after start; that build compiles (PlatformIO 6.2, 2026-12-05) but has not run on a board.
