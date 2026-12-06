# pulse-lab

Working repository for **Pulse**, a proof-of-body CAPTCHA (Deutsche Bank HackITall 2026). This is
the messy one. The tidy `pulse` repository is built from it at the code freeze.

Pulse tests what a person cannot help doing. It reads a pulse, fires a flash and a beep at a moment
nobody can predict, and checks that eyes and heart answer within human reflex time: the pupils shrink
after the flash and widen again, as only a living eye does (the lab at `#/pupil` shows every number).
The claim is "faking this needs a body", never "AI cannot fake this".

## Run it

```
cd web
npm install
cp .env.example .env.local     # then fill in the three values below
npm run dev                    # http://localhost:5173
npm test
```

`.env.local` (never committed):

```
SERVER_SECRET=any-long-random-string
DEVICE_KEY=the-same-key-that-is-flashed-into-the-device
VITE_DEV_DEVICE_KEY=the-same-key-again     # dev only: lets the stand-in device sign
```

With `DEVICE_MASTER_KEY` instead of `DEVICE_KEY` (and `VITE_DEV_DEVICE_MASTER_KEY` instead of
`VITE_DEV_DEVICE_KEY`) every device signs with its own key, made from the master key and its id,
so a key taken from one device cannot sign for another. The Android app needs this. How each
device gets its key: [device/README.md](device/README.md#device-keys). Optional:
`REVOKED_DEVICES` (device ids to refuse, separated by commas), `SITE_SECRET` and
`REQUIRE_SITE_SECRET=1` (a site proves itself to `/api/siteverify`).

Use Chrome or Edge on the laptop. A phone needs the deployed https address: browsers give a page
no camera over plain http, except on localhost.

## The screens

| Address | What it is |
|---|---|
| `/#/` | Landing page |
| `/#/verify?level=quick` | Quick check: camera only, verdict decided in the browser |
| `/#/verify?level=strong` | Strong check in two steps: the Android phone with this laptop's camera, then the hand unit (ESP32 or Pi). Each device measures, decides and signs; either step can also run alone |
| `/#/phone` | Opened on a phone from the QR code: fingertip pulse sensor |

In `npm run dev` the strong check's **Demo controls** drawer offers two stand-in devices ("Simulated device" and "Simulated,
sensor empty") so the screen can be worked on without the hardware. They do not exist in the
deployed site.

## Where things are

```
web/src/signal/      the maths: filters, beat detection, reactions, verdict. Pure functions, tested.
web/src/signal/config.ts   EVERY threshold. Tune here at the venue, nowhere else.
web/src/sensors/     camera face tracker, phone finger sensor, phone pairing, device link
web/src/session/     one run of the check, start to server answer
web/src/screens/     the four screens
web/server/core.ts   challenge, verify, siteverify. No database: everything is signed and handed back.
web/api/             the three Vercel functions (thin wrappers over server/core.ts)
web/public/attackers/  the simulated attackers' recordings (see the README there)
device/PROTOCOL.md   the messages between the browser and the Pulse device
device/pi/           the Raspberry Pi device service: camera, face tracker, check, signing
device/esp32/        firmware for the ESP32 with the analog pulse sensor
device/README.md     how to set both up
docs/HAPTIC_AND_HAND_DEVICE.md  2-second phone haptic/magnetic lab & ESP32 handheld enclave approach
```

## State of this branch on 2026-12-06, 11:00

This branch joins `main`, `stefan` and `stefan-bogdan`. The tests pass (191 in `web`, 41 in
`device/pi`) and the page loads. **Not done on this code:** a check with the real phone and the real
board, and building or flashing the board's firmware (`device/README.md`). The live site still runs
`main`: the hand unit alone, with the older signature. The two-step check needs `npm run dev` on
`localhost` (the phone app answers no other address) and `DEVICE_MASTER_KEY` in `.env.local`
(`device/README.md`, "Device keys"). How to demo it: `pitch/script.md`.

## State on 2026-12-05, 14:30

Checked in a browser on one laptop:
- Strong check with the stand-in device: signed verdict accepted by the server.
- Forged verdict (the "change the device's verdict" switch): the server rejects it.
- Quick check on a real webcam: runs to a verdict; blinks and eye movements were detected.
- Pupil reflex in the `#/pupil` lab, one person, one webcam (1280 × 720): a real eye was counted on
  21 of 28 flashes; a photo and a video of that eye on a phone on 0 of 16. Now part of the quick
  check (two flashes, one reflex needed), not yet tried there on a real webcam.

Not working or not checked yet:
- **The face pulse did not read** on two casual tries with a person who was not sitting still.
  It needs a still, evenly lit face and threshold tuning. Until then a real person fails the
  quick check on "no pulse". Use the phone finger sensor as the pulse source to compare.
- The phone finger sensor and the phone pairing have never run on a phone.
- The network link to the device works with a scripted stand-in (`device/pi/fake_device.py`).
  The real Pi service (`pulse_device.py`) has never run on hardware. The ESP32 hand unit has:
  on 2026-12-06 it passed one full Strong check through the browser over USB with a real person
  (details and everything that failed on the way: `device/README.md`).
- The eye-direction sign (`gazeSign` in config.ts) is derived from the tracker's documentation, not
  yet confirmed on a face: look left and right on purpose and check the evidence rows.
- Deployed on 2026-12-06 at **https://pulse-proof-of-body.vercel.app**. Checked on the live
  address: the page and the face tracker's files load, no secret is in the served script, a
  verdict signed with the device key is accepted and one with a wrong signature is rejected
  (`bad-signature`). Not yet done there: a check in a browser, with or without the board.

## Deploy (Vercel)

The Vercel project is `pulse-proof-of-body`, linked to the `web` folder, with the production
settings `SERVER_SECRET` and `DEVICE_KEY` or `DEVICE_MASTER_KEY` (never the `VITE_` ones). The board must be
flashed with the key the server expects from it (`device/esp32/include/secrets.h`; see
[device/README.md](device/README.md#device-keys)), or the server rejects every signed verdict. The files in `web/api/` become the functions.

It does not deploy by itself on a push. After pulling, from the `web` folder:

```
npx vercel@latest deploy --prod
```

## Rules

- No secrets in git. The device key lives in `.env.local`, in Vercel's settings and in the
  device's own git-ignored secrets file.
- Simulated attackers are always labelled as simulated, on screen and on stage.
- Raw frames and pulse samples never go to the server. If a change would send them, stop and talk.
