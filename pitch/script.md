# Pulse: pitch script and demo runbook

About 4 minutes 30 seconds with the full demo, if the demo keeps to 1 min 50 (see "Timing"). For a 3-minute slot, cut slides 4 and 8 and the fifth
demo step. The slides are a private Claude artifact (ask Alex to share it); this file has the same words.

## Script

| # | Slide | Time | What to say |
|---|---|---|---|
| 1 | Pulse | 10 s | "We are [names]. This is Pulse: a CAPTCHA for a world where being clever proves nothing." |
| 2 | Every CAPTCHA tests something you do on purpose | 15 s | "Pick the traffic lights. Type the wobbly letters. Move the mouse like a person. Each of those is a thing you do on purpose, and anything you can do on purpose, a machine can learn to do. So testing behaviour is a race we lose." |
| 3 | We test what happens to you | 25 s | "So we stopped testing what you do, and started testing what happens to you. Your heart beats whether you want it to or not. When a light flashes at a moment nobody could predict, you react in under half a second. And your hand is never perfectly still. These three numbers are real: they are from our first complete pass at ten to four this morning. We do not claim AI can never fake this. We claim that faking it needs a body." |
| 4 | One check, two strengths | 25 s | "It comes in two strengths. The quick check needs only a camera and works like a CAPTCHA does today. We are honest that software alone can be fooled. So for anything that matters there is the strong check, in two steps on two devices. First the phone in your hand, while the camera gives you two instructions: the phone vibrates, feels how your hand answers, and its magnetometer checks that no metal or motor is near it. Then a small unit with a pulse sensor and a gyroscope: it reads your heartbeat and the tremor of your hand. Each device measures you itself, decides itself, and signs its answer, and both must pass." |
| 5 | One person, four attackers | 1 min 50 | The live demo, below. |
| 6 | Only the devices are trusted | 35 s | "Why did the server refuse those two? Because only the devices are trusted, and each one has its own secret key. That key is made from a master key only our server holds, mixed with the device's name, so a key pulled out of one device cannot sign for any other, and a stolen device can be switched off on the server. Each device signs its verdict together with a one-time code from the server and the exact transfer being approved. The browser only carries the messages: change one character, or send an old one again, and the signature no longer fits. The strong check needs both signatures, the phone's and the sensor's. And look at what actually leaves the room: a few small fields. No pulse data, no camera picture. The server keeps nothing, so there is no database to leak." |
| 7 | What we proved, and what we did not | 20 s | "We want to be exact about what 24 hours gave us. Proven: a complete signed pass with a real person, forged and replayed verdicts refused by the deployed server, and a clean gap between a hand and a table. Not proven: we tested on one person, so we do not know the pass rate. The camera-only check has not faced a real-time deepfake. Our vibration test did not work, and we say so. And the camera unit exists as tested code, not yet as a running device." |
| 8 | Why not a fingerprint? | 15 s | "You will ask: phones already have fingerprints. A fingerprint says who you are. It is the same pattern for life, and it is personal data. Pulse says something different: that somebody alive is here, right now. It gives a new answer every time and identifies no one. They belong together." |
| 9 | From a demo to a product | 15 s | "Next: the camera moves into a second unit so the face is signed too, each verdict gets tied to one single transfer, and the unit talks to the bank directly. Picture 2080: your AI agent does your banking, and for the transfer that matters, the bank asks for one thing an agent cannot give. A CAPTCHA was always a cost barrier. Bots are free. Bodies are not. Thank you." |

## Demo runbook

**Where to run it.** The two-step check needs this branch on the laptop: `cd web && npm run dev`, then
the `http://localhost` address in Chrome or Edge. The phone app answers only pages opened from
`localhost`, so the two steps cannot run on the live site. The live site,
https://pulse-proof-of-body.vercel.app, still runs `main`: the hand unit alone, signing as protocol
0.1. It only works with a board that carries `main`'s firmware and the shared key.

**Not done yet on this branch (2026-12-06, 10:45):** no check has run with the real phone and the real
board together. The board's firmware for it has never been built or flashed. Do both before trusting
anything below.

**Keys.** `web/.env.local` needs `DEVICE_MASTER_KEY` (and `VITE_DEV_DEVICE_MASTER_KEY` for the simulated
devices). The phone app is built with the same master key (`device/android/README.md`); the board is
flashed with its own derived key (`device/README.md`, "Device keys").

**Ten minutes before**
1. Warm the hand that wears the pulse sensor. A cold finger gives no pulse.
2. Phone on USB with the Pulse app open and the screen on: the check screen connects it by itself.
   Zero the magnetic field in the app, away from the laptop and any metal.
3. Board on USB, 9 V battery clipped on, sensor taped lightly to a fingertip of the hand that will rest
   on the table. The other hand holds the unit. The screen connects the board by itself once Chrome
   was allowed to open its port (the first time: Demo controls, Connect over USB, the CP210x port).
4. Strong check. Both slots must be filled: "Step 1 · Android phone" and "Step 2 · ESP32 / Raspberry Pi".
5. Pass one check with "Both steps". The first check of a session asks to confirm the warning about
   flashing light: confirm it now, not on stage. A pass also stores the verdict that step 4 of the
   demo sends again.

**If one device fails on the day:** the Strong check has "Step 1 only" (phone and camera) and "Step 2
only" (the hand unit). Say which one you are showing.

**Timing.** Both steps take about a minute and a half: the hand unit's step alone is 25 to 37 s. Four
strong runs do not fit in 1 min 50: run step 1 of the table live, and for steps 3 to 5 switch to
"Step 2 only" or cut one.

**On stage**

| Step | Do | Expect |
|---|---|---|
| 1. A person | Wait for the green "Pulse sensor ready" chip. Start. Step 1: hold the phone still in the hand while it buzzes, and follow the two instructions on screen. Then "Continue to Step 2": fingertip on the sensor, at each flash shake the unit or press BOOT. | "You're human. Signed.", both steps passed. |
| 2. A still photo | Demo controls: "Simulated attacker: a still photo of you". Switch to Quick check. Start. | Instructions not followed, no reaction: fail. |
| 3. A changed verdict | Back to "A person", Strong check. Tick "Simulated attacker: change the device's verdict in the browser". Start, stay still. | "Rejected by the server." |
| 4. An old verdict | Untick that, tick "Simulated attacker: send the last accepted verdict again". Start. | "Rejected by the server", with the line about the one-time code. |
| 5. On the table | Untick both. Put the phone down for step 1, or the unit down for step 2 (sensor still on the finger). Start. | Not human: the step on the table signed "fail", and one failed step fails the check. |

**If the live pass fails twice:** play the recorded video of a pass and say so. Steps 3 and 4 need
only that the check runs to the end, not that it passes.

## Questions a judge may ask

- **Can an AI fake a pulse on camera?** In the camera-only check, in principle yes, with a generator
  good enough to run live. That is the reason the strong check has its own sensors and a signature.
- **What stops someone wiring a pulse signal into the unit?** Today, nothing but effort: the signature
  proves the unit decided, not that a finger was on it. A sealed unit with a secure chip is the answer.
- **Why is there a cable?** It was the part we could prove in 24 hours. In the product the unit sends
  its signed verdict straight to the bank's server.
- **Is the verdict encrypted?** No, it is signed, and that is what matters: nothing in it is secret,
  but nobody can change it. Each device signs with HMAC-SHA256 and a key of its own, made from a
  master key only the server holds and the device's name. The server makes the same key and checks.
  The product version signs inside a secure chip with a key that never leaves it.
- **Why two devices?** Each covers what the other cannot: the phone has no pulse sensor, the pulse
  unit cannot see metal or a motor near the hand. A forger has to fool both at the same moment, on
  the same one-time code, and steal two keys.
- **What data do you keep?** None. The server holds no database; a few small fields reach it (from each device: its name, pass, score and signature) and it answers
  with a token that expires in two minutes.
- **How often does a real person pass?** We do not know. One person passed after several failures
  caused by a cold finger and our own bugs, which are fixed.
