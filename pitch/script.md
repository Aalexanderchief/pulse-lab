# Pulse: pitch script and demo runbook

About 4 minutes 30 seconds with the full demo. For a 3-minute slot, cut slides 4 and 8 and the fifth
demo step. The slides are a private Claude artifact (ask Alex to share it); this file has the same words.

## Script

| # | Slide | Time | What to say |
|---|---|---|---|
| 1 | Pulse | 10 s | "We are [names]. This is Pulse: a CAPTCHA for a world where being clever proves nothing." |
| 2 | Every CAPTCHA tests something you do on purpose | 15 s | "Pick the traffic lights. Type the wobbly letters. Move the mouse like a person. Each of those is a thing you do on purpose, and anything you can do on purpose, a machine can learn to do. So testing behaviour is a race we lose." |
| 3 | We test what happens to you | 25 s | "So we stopped testing what you do, and started testing what happens to you. Your heart beats whether you want it to or not. When a light flashes at a moment nobody could predict, you react in under half a second. And your hand is never perfectly still. These three numbers are real: they are from our first complete pass at ten to four this morning. We do not claim AI can never fake this. We claim that faking it needs a body." |
| 4 | One check, two strengths | 25 s | "It comes in two strengths. The quick check needs only a camera and works like a CAPTCHA does today. We are honest that software alone can be fooled. So for anything that matters there is the strong check, in two steps on two devices. First the phone in your hand: it vibrates, feels how your hand answers, and its magnetometer checks that no metal or motor is near it. Then a small unit with a pulse sensor and a gyroscope: it reads your heartbeat and the tremor of your hand. Each device measures you itself, decides itself, and signs its answer, and both must pass." |
| 5 | One person, four attackers | 1 min 50 | The live demo, below. |
| 6 | Only the devices are trusted | 35 s | "Why did the server refuse those two? Because only the devices are trusted, and each one has its own secret key. That key is made from a master key only our server holds, mixed with the device's name, so a key pulled out of one device cannot sign for any other, and a stolen device can be switched off on the server. Each device signs its verdict together with a one-time code from the server and the exact transfer being approved. The browser only carries the messages: change one character, or send an old one again, and the signature no longer fits. The strong check needs both signatures, the phone's and the sensor's. And look at what actually leaves the room: a few small fields. No pulse data, no camera picture. The server keeps nothing, so there is no database to leak." |
| 7 | What we proved, and what we did not | 20 s | "We want to be exact about what 24 hours gave us. Proven: a complete signed pass with a real person, forged and replayed verdicts refused by the deployed server, and a clean gap between a hand and a table. Not proven: we tested on one person, so we do not know the pass rate. The camera-only check has not faced a real-time deepfake. Our vibration test did not work, and we say so. And the camera unit exists as tested code, not yet as a running device." |
| 8 | Why not a fingerprint? | 15 s | "You will ask: phones already have fingerprints. A fingerprint says who you are. It is the same pattern for life, and it is personal data. Pulse says something different: that somebody alive is here, right now. It gives a new answer every time and identifies no one. They belong together." |
| 9 | From a demo to a product | 15 s | "Next: the camera moves into a second unit so the face is signed too, each verdict gets tied to one single transfer, and the unit talks to the bank directly. Picture 2080: your AI agent does your banking, and for the transfer that matters, the bank asks for one thing an agent cannot give. A CAPTCHA was always a cost barrier. Bots are free. Bodies are not. Thank you." |

## Demo runbook

Use the live site, https://pulse-proof-of-body.vercel.app, in Chrome or Edge. It matches the key on
the board. Do not use `localhost` unless the folder is on `main`.

**Ten minutes before**
1. Warm the hand that wears the pulse sensor. A cold finger gives no pulse.
2. Phone on USB with the Pulse app open and the screen on. The check screen connects it by itself in
   `npm run dev`; on the live site run `adb forward tcp:8765 tcp:8765` first and press "Connect the
   Android phone". Press **Zero in Hand** in the app, away from the laptop and any metal.
3. Board on USB, 9 V battery clipped on, sensor taped lightly to a fingertip of the hand that will rest
   on the table. The other hand holds the unit.
4. Open the site, Strong check, Demo controls, Connect over USB, pick the CP210x port. Both chips must
   show: "1 · Android phone" and "2 · Pulse sensor".
5. Pass one check. This also stores the verdicts that step 4 of the demo sends again.
6. The phone and the board must sign with keys the server can check: the phone app is built with the
   server's `DEVICE_MASTER_KEY` (see `device/android/README.md`), the board holds its own derived key.

**Timing.** The strong check now takes about a minute (two steps). Four strong runs do not fit in
1 min 50: run step 1 live, and for steps 3 to 5 either cut one or start them while talking.

**On stage**

| Step | Do | Expect |
|---|---|---|
| 1. A person | Wait for the green "Pulse sensor ready" chip. Start. Step 1: hold the phone still in the hand while it buzzes. Step 2 (after "3, 2, 1"): fingertip on the sensor, follow the two instructions, at the flash shake the unit or press BOOT. | "You're human. Signed.", both devices named. |
| 2. A still photo | Demo controls: "Simulated attacker: a still photo of you". Switch to Quick check. Start. | No pulse, instructions not followed: fail. |
| 3. A changed verdict | Back to "A person", Strong check. Tick "change the devices' verdicts in the browser". Start, stay still. | "Rejected by the server." |
| 4. An old verdict | Untick that, tick "send the last accepted verdicts again". Start. | "Rejected by the server", with the line about the one-time code. |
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
