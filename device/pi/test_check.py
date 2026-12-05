"""Runs whole checks against scripted bodies on a virtual clock, so a check takes milliseconds.

Works with `python3 -m pytest device/pi` and with `python3 -m unittest discover -s device/pi`.
"""

import asyncio
import hashlib
import hmac
import json
import math
import random
import unittest

import check
import signal_math as sm
from check import Check, Frame, parse_start, sign

KEY = "test-device-key"
NONCE = "522a0e982f4f7be7d6b91fb8187918c8"
CTX = "a" * 64
DEVICE = "pulse-pi-01"


class Clock:
    def __init__(self, t: float = check.PREWARM_MS):
        self.t = t

    def now(self) -> float:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.t += seconds * 1000


class ScriptedBody:
    """A face in front of the camera. `pulse` gives it a heartbeat; `reacts` makes it blink after each stimulus."""

    def __init__(self, clock, pulse: bool, reacts: bool, blink_at_ms=(), seed=1, contact=False):
        self.clock, self.pulse, self.reacts = clock, pulse, reacts
        self.fixed_blinks = list(blink_at_ms)  # a recording blinks when it blinked, whatever happens now
        self.contact = contact  # also wear a contact pulse sensor with a gyroscope
        self.stimuli: list[float] = []
        self.rand = random.Random(seed)
        self.last = 0.0
        self.last_contact = 0.0
        self.light = 1.0

    def _beat(self, t: float) -> float:
        if not self.pulse:
            return 0.0
        return math.sin(2 * math.pi * 1.2 * t / 1000 + 0.4 * math.sin(t / 1500))

    def frames(self) -> list[Frame]:
        out = []
        while self.last + 33.3 <= self.clock.t:
            self.last += 33.3
            t = self.last
            self.light += 0.004 * self.rand.gauss(0, 1) - 0.02 * (self.light - 1)
            beat = self._beat(t)
            blink_starts = [s + 200 for s in self.stimuli] if self.reacts else []
            blink_starts += self.fixed_blinks
            blinking = any(b <= t < b + 150 for b in blink_starts)
            out.append(
                Frame(
                    t=t,
                    found=True,
                    blink=0.9 if blinking else 0.05,
                    gaze_x=0.0,
                    red=self.light * 150 * (1 + 0.0010 * beat) + 0.05 * self.rand.gauss(0, 1),
                    green=self.light * 110 * (1 + 0.0023 * beat) + 0.05 * self.rand.gauss(0, 1),
                    blue=self.light * 90 * (1 + 0.0016 * beat) + 0.05 * self.rand.gauss(0, 1),
                )
            )
        return out

    def pulse_samples(self):
        out = []
        while self.contact and self.last_contact + 20 <= self.clock.t:
            self.last_contact += 20
            out.append((self.last_contact, 2000 + 300 * self._beat(self.last_contact), 0.02))
        return out

    def stimulus(self, index: int, side: str) -> None:
        self.stimuli.append(self.clock.t)


def run(body_factory, nonce=NONCE, ctx=CTX, **kwargs):
    clock = Clock()
    body = body_factory(clock)
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    c = Check(key=KEY, device_id=DEVICE, body=body, send=send, now_ms=clock.now, sleep=clock.sleep, **kwargs)
    verdict = asyncio.run(c.run(nonce, ctx))
    return verdict, sent, body


def living(clock):
    return ScriptedBody(clock, pulse=True, reacts=True)


class ScriptedSocket:
    """Stands in for a WebSocket: hands the device these messages and keeps what it sends back."""

    def __init__(self, *messages):
        self.incoming = [json.dumps(m) for m in messages]
        self.sent: list[dict] = []

    async def __aiter__(self):
        for raw in self.incoming:
            yield raw

    async def send(self, raw: str) -> None:
        self.sent.append(json.loads(raw))


def talk_to_fake(*messages) -> list[dict]:
    import fake_device  # imported here: it imports ScriptedBody from this file

    ws = ScriptedSocket(*messages)
    asyncio.run(fake_device.make_handler(KEY, dead=False, new_clock=Clock)(ws))
    return ws.sent


class CheckTests(unittest.TestCase):
    def test_a_living_person_passes_and_the_verdict_is_signed(self):
        verdict, sent, _ = run(living)
        self.assertTrue(verdict["pass"])
        self.assertEqual(verdict["reactions"], 3)
        self.assertTrue(67 <= verdict["bpm"] <= 77, verdict["bpm"])
        self.assertEqual((verdict["nonce"], verdict["ctx"], verdict["deviceId"]), (NONCE, CTX, DEVICE))
        self.assertEqual(
            verdict["axes"], {"cardio": "pass", "reflex": "pass", "physical": "na", "stimulusLocked": True}
        )
        self.assertEqual(verdict["score"], 80)
        self.assertEqual(verdict["sig"], sign(KEY, NONCE, CTX, DEVICE, True, 80))
        reactions = [m for m in sent if m["type"] == "react"]
        self.assertEqual(len(reactions), 3)
        self.assertTrue(all(150 <= m["ms"] <= 280 for m in reactions))

    def test_an_empty_ctx_is_signed_too(self):
        verdict, _, _ = run(living, ctx="")
        self.assertEqual(verdict["sig"], sign(KEY, NONCE, "", DEVICE, True, verdict["score"]))

    def test_a_face_with_no_pulse_fails_even_when_it_blinks_on_time(self):
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True))
        self.assertFalse(verdict["pass"])
        self.assertEqual((verdict["bpm"], verdict["axes"]["cardio"]), (0, "fail"))
        self.assertEqual(verdict["sig"], sign(KEY, NONCE, CTX, DEVICE, False, verdict["score"]))

    def test_a_flat_rhythm_is_a_warning_and_not_a_pass(self):
        # Only the mapping: at camera and serial sample rates, timing jitter alone can exceed MIN_RMSSD_MS.
        axes = Check._axes(sm.PulseReading(False, "Rhythm too perfect to be a heart", 72, rhythm="regular"), 3)
        self.assertEqual((axes["cardio"], axes["reflex"], axes["physical"]), ("warn", "pass", "na"))

    def test_a_replay_with_a_real_pulse_fails_unless_its_blinks_happen_to_match(self):
        start = check.PREWARM_MS + check.BASELINE_MS
        recorded = [start - 1500, start + 900, start + 1300]
        for seed in range(1, 6):
            verdict, _, body = run(
                lambda clock: ScriptedBody(clock, pulse=True, reacts=False, blink_at_ms=recorded, seed=seed)
            )
            on_time = [
                s for s in body.stimuli
                if any(sm.REACTION_MIN_MS <= b - s <= sm.REACTION_MAX_MS for b in recorded)
            ]
            self.assertEqual(verdict["reactions"], len(on_time))
            if len(on_time) < 2:
                self.assertFalse(verdict["pass"])
                self.assertFalse(verdict["axes"]["stimulusLocked"])

    def test_the_device_picks_the_moments_inside_the_agreed_ranges(self):
        self.assertEqual(
            (check.STIMULI, check.BASELINE_MS, check.GAP_MIN_MS, check.GAP_MAX_MS, check.TAIL_MS),
            (3, 5_000, 1_800, 2_800, 1_200),
        )
        _, sent, _ = run(living)
        stims = [m for m in sent if m["type"] == "stim"]
        self.assertEqual([m["i"] for m in stims], [0, 1, 2])
        self.assertGreaterEqual(stims[0]["t"], check.PREWARM_MS + check.BASELINE_MS)
        for a, b in zip(stims, stims[1:]):
            self.assertTrue(check.GAP_MIN_MS <= b["t"] - a["t"] <= check.GAP_MAX_MS + check.TICK_MS)
        self.assertTrue(all(m["side"] in "LR" for m in stims))

    def test_a_contact_sensor_is_read_and_its_pulse_and_motion_reach_the_screen(self):
        verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, contact=True))
        self.assertTrue(verdict["pass"])
        samples = [m for m in sent if m["type"] == "s"]
        self.assertTrue(samples and all(m["m"] == 0.02 and m["p"] > 1000 for m in samples))
        self.assertTrue(all(m["t"] > check.PREWARM_MS for m in samples))  # nothing from before "start"

    def test_pulse_can_be_made_optional_but_reactions_never_are(self):
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True), require_pulse=False)
        self.assertTrue(verdict["pass"])
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=False), require_pulse=False)
        self.assertFalse(verdict["pass"])


class ProtocolTests(unittest.TestCase):
    def test_a_browser_asking_for_no_stimuli_still_gets_three(self):
        for n in (0, 1, 99, "0", None):
            sent = talk_to_fake({"cmd": "start", "nonce": NONCE, "ctx": CTX, "n": n})
            self.assertEqual([m["i"] for m in sent if m["type"] == "stim"], [0, 1, 2])
            self.assertEqual(sent[-1]["type"], "verdict")

    def test_delimiter_injection_and_malformed_fields_are_never_signed(self):
        bad = [
            {"nonce": NONCE + "|x"},
            {"nonce": NONCE[:-2] + "|1"},
            {"nonce": NONCE.upper()},
            {"nonce": NONCE[:-1]},
            {"nonce": NONCE + "\n"},
            {"nonce": 5},
            {},
            {"nonce": NONCE, "ctx": CTX + "|pulse-pi-01|1|100"},
            {"nonce": NONCE, "ctx": "a" * 62 + "|1"},
            {"nonce": NONCE, "ctx": "a" * 63},
            {"nonce": NONCE, "ctx": None},
        ]
        for fields in bad:
            message = {"cmd": "start", **fields}
            self.assertIsNone(parse_start(message), fields)
            self.assertEqual(talk_to_fake(message), [], fields)
            with self.assertRaises(ValueError):
                run(living, nonce=message.get("nonce"), ctx=message.get("ctx", ""))
        self.assertEqual(parse_start({"nonce": NONCE}), (NONCE, ""))


class SignatureTests(unittest.TestCase):
    def test_pinned_vectors(self):
        # The same messages as web/server/core.test.ts; the same hex as esp32/test/test_hmac.cpp.
        self.assertEqual(
            sign(KEY, NONCE, "", "pulse-01", True, 92),
            "3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44",
        )
        self.assertEqual(
            sign(KEY, NONCE, CTX, "pulse-01", False, 0),
            "4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2",
        )

    def test_a_per_device_key_signs_as_the_server_expects(self):
        k_dev = hmac.new(b"test-master-key", DEVICE.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(sign(k_dev, NONCE, CTX, DEVICE, True, 92), "2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53")


class SignalTests(unittest.TestCase):
    def test_pure_noise_is_never_read_as_a_pulse(self):
        self.assertEqual(sm.MIN_SNR, 0.32)
        for seed in range(1, 21):
            rand = random.Random(seed)
            t = [i * 33.3 for i in range(360)]
            v = [100 + rand.gauss(0, 1) for _ in t]
            self.assertFalse(sm.analyse_pulse(t, v).present, seed)
            colours = [[100 + rand.gauss(0, 1) for _ in t] for _ in range(3)]
            self.assertFalse(sm.analyse_pulse(*sm.skin_pulse(t, *colours)).present, seed)


if __name__ == "__main__":
    unittest.main()
