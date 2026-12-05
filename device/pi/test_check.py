"""Runs whole checks against scripted bodies on a virtual clock, so 30 s of check take milliseconds."""

import asyncio
import hashlib
import hmac
import math
import random
import unittest

import check
import signal_math as sm
from check import Check, Frame, parse_start, sign

KEY = "test-device-key"
NONCE = "522a0e982f4f7be7d6b91fb8187918c8"
CTX = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
DEVICE = "pulse-pi-01"


class Clock:
    def __init__(self):
        self.t = 0.0

    def now(self) -> float:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.t += seconds * 1000


class ScriptedBody:
    """A face in front of the camera. `pulse` gives it a heartbeat; `reacts` makes it blink after each stimulus."""

    def __init__(self, clock: Clock, pulse: bool, reacts: bool, blink_at_ms=(), seed=1, hand=None, finger=None, sensors=None):
        self.sensors = sensors  # None = camera only; "agree", "ir-flat" or "ir-other" = two contact sensors
        self.last_sensor = 0.0
        self.pending_ir: list[tuple[float, float]] = []
        self.finger = finger  # None = no detector; "stays", "leaves" (at 8 s) or "never"
        self.last_finger = 0.0
        self.clock, self.pulse, self.reacts = clock, pulse, reacts
        self.hand = hand  # None = no gyroscope; "flinch", "still" or "shaking"
        self.last_motion = 0.0
        self.fixed_blinks = list(blink_at_ms)  # a recording blinks when it blinked, whatever happens now
        self.stimuli: list[float] = []
        self.rand = random.Random(seed)
        self.last = 0.0
        self.light = 1.0

    def frames(self) -> list[Frame]:
        out = []
        while self.last + 33.3 <= self.clock.t:
            self.last += 33.3
            t = self.last
            self.light += 0.004 * self.rand.gauss(0, 1) - 0.02 * (self.light - 1)
            beat = math.sin(2 * math.pi * 1.2 * t / 1000 + 0.4 * math.sin(t / 1500)) if self.pulse else 0.0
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
        """The green contact sensor; the infrared one is filled alongside, from the same heart or not."""
        out = []
        while self.sensors and self.last_sensor + 20 <= self.clock.t:
            self.last_sensor += 20
            t = self.last_sensor
            phase = 2 * math.pi * 1.2 * t / 1000 + 0.4 * math.sin(t / 1500)
            out.append((t, 2000 + 60 * math.sin(phase) + self.rand.gauss(0, 4)))
            if self.sensors == "agree":
                ir = -8 * math.sin(phase - 0.3)  # the same heart: weaker, upside down, slightly later
            elif self.sensors == "ir-other":
                ir = 8 * math.sin(2 * math.pi * 1.65 * t / 1000 + 0.4 * math.sin(t / 1300))  # some other rhythm
            else:
                ir = 0.0
            self.pending_ir.append((t, 3100 + ir + self.rand.gauss(0, 1.5)))
        return out

    def ir_samples(self):
        out, self.pending_ir = self.pending_ir, []
        return out

    def finger_samples(self):
        out = []
        while self.finger and self.last_finger + 20 <= self.clock.t:
            self.last_finger += 20
            t = self.last_finger
            on = self.finger == "stays" or (self.finger == "leaves" and not 8000 <= t < 9500)
            out.append((t, on))
        return out

    def motion_samples(self):
        out = []
        while self.hand and self.last_motion + 20 <= self.clock.t:
            self.last_motion += 20
            t = self.last_motion
            level = 12.0 if self.hand == "shaking" else 0.8
            turning = abs(self.rand.gauss(level, level / 4))
            if self.hand == "flinch" and any(s + 180 <= t < s + 320 for s in self.stimuli):
                turning += 40
            out.append((t, turning))
        return out

    def stimulus(self, index: int, side: str) -> None:
        self.stimuli.append(self.clock.t)


def run(body_factory, ctx="", **kwargs):
    clock = Clock()
    body = body_factory(clock)
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    c = Check(key=KEY, device_id=DEVICE, body=body, send=send, now_ms=clock.now, sleep=clock.sleep, **kwargs)
    verdict = asyncio.run(c.run(NONCE, ctx))
    return verdict, sent, body


def test_a_living_person_passes_and_the_verdict_is_signed():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True), ctx=CTX)
    assert verdict["pass"] is True
    assert verdict["reactions"] == 3
    assert 67 <= verdict["bpm"] <= 77
    assert verdict["nonce"] == NONCE
    assert verdict["ctx"] == CTX
    assert verdict["deviceId"] == DEVICE
    assert verdict["sig"] == sign(KEY, NONCE, CTX, DEVICE, True, verdict["score"])
    reactions = [m for m in sent if m["type"] == "react"]
    assert len(reactions) == 3 and all(150 <= m["ms"] <= 280 for m in reactions)


def test_a_face_with_no_pulse_fails_even_when_it_blinks_on_time():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True))
    assert verdict["pass"] is False
    assert verdict["bpm"] == 0
    assert verdict["sig"] == sign(KEY, NONCE, "", DEVICE, False, verdict["score"])


def test_a_replay_fails_real_pulse_but_blinks_at_the_recorded_moments():
    # Blinks land 1.5 s before any stimulus could come, as in a recording of an earlier run.
    recorded = [check.BASELINE_MS - 1500, check.BASELINE_MS + 1900, check.BASELINE_MS + 2400]
    for seed in range(1, 6):
        verdict, _, body = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=False, blink_at_ms=recorded, seed=seed))
        on_time = [s for s in body.stimuli if any(sm.REACTION_MIN_MS <= b - s <= sm.REACTION_MAX_MS for b in recorded)]
        assert verdict["reactions"] == len(on_time)
        if len(on_time) < 2:
            assert verdict["pass"] is False


def test_the_device_picks_the_moments_inside_the_agreed_ranges():
    _, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    stims = [m for m in sent if m["type"] == "stim"]
    assert [m["i"] for m in stims] == [0, 1, 2]
    assert stims[0]["t"] >= check.BASELINE_MS
    for a, b in zip(stims, stims[1:]):
        assert check.GAP_MIN_MS <= b["t"] - a["t"] <= check.GAP_MAX_MS + check.TICK_MS
    assert all(m["side"] in "LR" for m in stims)


def test_pulse_can_be_made_optional_but_reactions_never_are():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True), require_pulse=False)
    assert verdict["pass"] is True
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=False), require_pulse=False)
    assert verdict["pass"] is False


def test_a_hand_flinch_counts_as_a_reaction_when_the_face_does_not_react():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=False, hand="flinch"))
    assert verdict["reactions"] == 3 and verdict["pass"] is True
    assert all(160 <= m["ms"] <= 240 for m in sent if m["type"] == "react")


def test_a_still_hand_and_a_hand_that_always_shakes_are_not_reactions():
    for hand in ("still", "shaking"):
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=False, hand=hand))
        assert verdict["reactions"] == 0, hand
        assert verdict["pass"] is False


def test_a_finger_that_stays_is_reported_and_the_check_passes():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, finger="stays"))
    assert verdict["pass"] is True and verdict["finger"] is True
    assert any(m.get("f") == 1 for m in sent if m["type"] == "s")


def test_a_finger_that_leaves_or_never_arrives_fails_the_check():
    for finger in ("leaves", "never"):
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, finger=finger))
        assert verdict["finger"] is False, finger
        assert verdict["pass"] is False and verdict["bpm"] == 0
        assert verdict["sig"] == sign(KEY, NONCE, "", DEVICE, False, verdict["score"])


def test_no_finger_detector_means_no_finger_field():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    assert "finger" not in verdict


def test_two_pulse_readings_from_the_same_heart_agree():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, sensors="agree"))
    assert verdict["pass"] is True and verdict["agree"] is True
    assert abs(verdict["bpm"] - verdict["bpm2"]) <= 3 and 67 <= verdict["bpm2"] <= 77


def test_a_missing_or_different_infrared_pulse_is_reported_and_can_be_made_to_fail():
    for sensors in ("ir-flat", "ir-other"):
        verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, sensors=sensors))
        assert verdict["agree"] is False, sensors
        assert verdict["pass"] is True  # reported only, by default
        strict, _, _ = run(
            lambda clock: ScriptedBody(clock, pulse=True, reacts=True, sensors=sensors), require_ir_agreement=True
        )
        assert strict["pass"] is False and strict["bpm"] == 0, sensors
    flat, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, sensors="ir-flat"))
    assert flat["bpm2"] == 0


def test_no_infrared_sensor_means_no_infrared_fields():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    assert "bpm2" not in verdict and "agree" not in verdict


def test_signature_matches_the_server():
    # Exact hex vectors pinned identically in web/server/core.test.ts and device/esp32/test/test_hmac.cpp.
    assert sign(KEY, NONCE, "", "pulse-01", True, 92) == "3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44"
    assert sign(KEY, NONCE, CTX, "pulse-01", False, 0) == "4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2"
    k_dev = hmac.new(b"test-master-key", DEVICE.encode(), hashlib.sha256).hexdigest()
    assert sign(k_dev, NONCE, CTX, DEVICE, True, 92) == "2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53"


def test_parse_start_blocks_injection_and_browser_n():
    assert parse_start({"nonce": NONCE, "n": 0}) == (NONCE, "")
    assert parse_start({"nonce": NONCE, "ctx": CTX}) == (NONCE, CTX)
    assert parse_start({"nonce": NONCE + "|inject", "ctx": ""}) is None
    assert parse_start({"nonce": NONCE, "ctx": "bad|ctx"}) is None


def test_pure_noise_is_never_read_as_a_pulse():
    for seed in range(1, 21):
        rand = random.Random(seed)
        t = [i * 33.3 for i in range(420)]
        v = [100 + rand.gauss(0, 1) for _ in t]
        assert sm.analyse_pulse(t, v).present is False


class UnittestRunner(unittest.TestCase):
    pass


for _name, _fn in list(globals().items()):
    if _name.startswith("test_") and callable(_fn):
        setattr(UnittestRunner, _name, staticmethod(_fn))
