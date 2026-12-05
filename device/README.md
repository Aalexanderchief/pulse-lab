# The Pulse device

The strong check's hardware. It measures the body itself, picks the stimulus moments itself,
decides, and signs its verdict with a key the browser never sees. Messages: `PROTOCOL.md`.

```
USB camera ──> Raspberry Pi ──(Wi-Fi or cable, WebSocket)──> the check screen on the laptop
                    ^
pulse sensor ──> ESP32 ──(USB)        optional: lamps and buzzer on the Pi's pins
```

- **Raspberry Pi (`pi/`)**: the trusted part. The camera plugs into it, so the picture never
  passes through software an attacker controls. It reads blinks, eye movements and the face's
  pulse, and signs.
- **ESP32 (`esp32/`)**: reads the analog pulse sensor and streams it to the Pi over USB. On its
  own (no Pi) it can also run a simpler signed check: pulse plus a button press after its lamp flashes.

## Device keys

Each device holds only its own key, `HMAC-SHA256(DEVICE_MASTER_KEY, deviceId)` in hex. Never put the
master key on a device. Make a device's key on a trusted machine that has the master key set:

```
node -e "console.log(require('crypto').createHmac('sha256', process.env.DEVICE_MASTER_KEY).update(process.argv[1]).digest('hex'))" pulse-pi-01
```

The ids are `pulse-pi-01` (Pi, or its `--id`), `pulse-esp-01` (ESP32 alone) and `pulse-fake`.
A server with no `DEVICE_MASTER_KEY` uses `DEVICE_KEY` as it is; then give the devices that same value.

## Raspberry Pi

Needs Raspberry Pi OS 64-bit and Python 3.9 to 3.12.

```
cd device/pi
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
echo "DEVICE_KEY=this-device-key" > ../secrets.env     # git-ignored, see "Device keys"
echo "PAIRING_TOKEN=pick-a-token" >> ../secrets.env    # else a random one is printed at each start
python pulse_device.py                         # camera only
python pulse_device.py --sensor /dev/ttyUSB0   # with the ESP32 pulse sensor
python pulse_device.py --gpio 17,27,22         # with left lamp, right lamp, buzzer on those pins
```

The service accepts only pages from `http://localhost:5173`, `http://127.0.0.1:5173` and
`http://localhost:4173` (change with `--allowed-origins`), and only one screen at a time. Nothing,
the camera picture included, is sent until the screen gives the pairing token (`--pairing-token`,
`PAIRING_TOKEN`). The link is plain `ws://`, so use a network you trust.

Then on the laptop open the app **from http://localhost** (`npm run dev` in `web/`), choose
Strong check, type `ws://<the Pi's address>:8765` enter the pairing token and press "Connect over the network". A page
on https cannot open a link to a device on the local network, so the deployed site cannot be
used for this; set `VITE_API_BASE=https://<the deployed site>` in `web/.env.local` if the
verdict should still be verified by the deployed server.

**First thing to check on the Pi:** `pip install mediapipe` must succeed and the service must
keep up (it prints nothing while healthy; watch the picture on the check screen). If the face
tracker does not install on this Pi, tell the team at once: the fallback is the ESP32-only device.

A check takes about 12 s: 3 stimuli (always 3) after a 5 s baseline. It passes with a pulse and at
least 2 reactions. The "physical" axis is always `na` (no IR or gyroscope check exists yet), so a
flat rhythm (`warn`, e.g. a pacemaker) cannot pass on this hardware.

`--pulse-optional` passes on reactions alone. If you use it, do not say on stage that this
device reads a pulse.

### Without the Pi

```
python fake_device.py --port 8765          # a scripted living person
python fake_device.py --port 8765 --dead   # no pulse, no reactions: signs a failed verdict
python -m unittest                         # the check logic on a virtual clock (pytest works too)
```

The fake runs the real check and the real signing in front of a scripted body, and the screen
labels it "Simulated device".

## ESP32

Wiring: sensor signal to **GPIO 34**, sensor + to **3V3 (never 5 V)**, sensor - to GND.
Tape the sensor to a fingertip with light, steady pressure and cover the back of its board.

```
cd device/esp32
cp include/secrets.example.h include/secrets.h     # then set DEVICE_KEY to the key for pulse-esp-01
pio run -t upload
pio device monitor        # a line of {"type":"s",...} about 50 times a second
```

For an ESP32-S3 change `board` in `platformio.ini` and check the pin numbers at the top of
`src/main.cpp` (the on-board lamp and the BOOT button differ between boards).

Used alone: in the app choose Strong check and "Connect over USB" (Chrome or Edge). When the
board's lamp flashes, press the BOOT button. That press is deliberate, not a reflex: it proves
a hand is at the device, and the pulse proves the hand is alive. Say it that way on stage.
A press counts from 60 to 700 ms after the flash. If no pulse is found with a finger on the sensor,
tune `NOISE_FLOOR`, `ENVELOPE_MAX` and `RAIL_MARGIN` at the top of `src/main.cpp`.

## State on 2026-12-05

- The check logic and signing are tested with the scripted body (13 tests). The browser has not
  been run against this version of the device code.
- `pulse_device.py` has **never run on a Pi** or with a camera. Its origin, token and single-screen
  rules and its serial parser were tried once with the camera libraries stubbed out.
- In 500 simulated faces with drifting light and no pulse, 8 were read as having one
  (`MIN_SNR = 0.32`). A pass still needs the reactions too.
- The flat-rhythm `warn` is unreliable: timing jitter alone usually lifts a perfectly regular
  signal over the 2 ms limit, so it reads as `pass`.
- The ESP32 firmware has **not been compiled for the board** since this change and has **never run
  on one**. It was built and run on a PC against a stand-in for Arduino, with a synthetic signal;
  its signing matches the server's (`esp32/test/test_hmac.cpp`).
- The web app must send the pairing token in `hello` before it can talk to the Pi.
