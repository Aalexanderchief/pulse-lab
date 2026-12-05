# The Pulse device

The strong check's hardware. It measures the body itself, picks the face tasks and the stimulus
moments itself, decides, and signs its verdict with a key the browser never sees. Messages: `PROTOCOL.md`.

```
USB camera ──> Raspberry Pi ──(Wi-Fi or cable, WebSocket)──> the check screen on the laptop
                    ^
pulse sensor ──> ESP32 ──(USB)        optional: lamps and buzzer on the Pi's pins
```

- **Raspberry Pi (`pi/`)**: the trusted part. The camera plugs into it, so the picture never
  passes through software an attacker controls. It reads blinks, eye movements, the head's pose
  and the face's pulse; it gives two face tasks (blink twice, turn left or right, nod, tilt) and
  judges them on its own camera, so they are covered by its signature.
- **ESP32 (`esp32/`)**: reads the analog pulse sensor and streams it to the Pi over USB. On its
  own (no Pi) it can also run a simpler signed check: pulse plus a button press after its lamp flashes.

## Raspberry Pi

Needs Raspberry Pi OS 64-bit and Python 3.9 to 3.12.

```
cd device/pi
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
echo "DEVICE_KEY=the-same-key-as-the-server" > ../secrets.env     # git-ignored
python pulse_device.py                         # camera only
python pulse_device.py --sensor /dev/ttyUSB0   # with the ESP32 pulse sensor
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
cp include/secrets.example.h include/secrets.h     # then set DEVICE_KEY in it
pio run -t upload
pio device monitor        # a line of {"type":"s",...} about 50 times a second
```

For an ESP32-S3 change `board` in `platformio.ini` and check the pin numbers at the top of
`src/main.cpp` (the on-board lamp and the BOOT button differ between boards).

Used alone: in the app choose Strong check and "Connect over USB" (Chrome or Edge). When the
board's lamp flashes, press the BOOT button. That press is deliberate, not a reflex: it proves
a hand is at the device, and the pulse proves the hand is alive. Say it that way on stage.

## State on 2026-12-05

- The check logic, signing and the network link are tested with the scripted body (one full run
  through the browser, accepted by the server, before the face tasks were added).
- Face tasks on the Pi (head pose, task picking and judging, the random first stimulus) are
  tested on the virtual clock (20 tests in `pi/test_check.py`) and the fake device was checked
  over a WebSocket. The browser does not yet show the device's `task` messages, and the
  head-turn sign (`HEAD_YAW_SIGN`) is still unconfirmed on a real face.
- `pulse_device.py` (camera and face tracker on the Pi) has **never run**: no Pi was available
  when it was written.
- The ESP32 firmware compiles for the `esp32dev` board, and its signing code is tested on a PC
  against the server's vectors (`esp32/test/test_hmac.cpp`). It has **never run on a board**:
  the beat detection and the button timing are untested against a real sensor. Its first
  stimulus now comes at a random moment 9 to 12 s after start; that change has not been compiled.
