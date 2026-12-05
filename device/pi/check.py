"""One run of the check on the device: it picks the moments, watches the body, decides and signs.

This file has no camera, network or GPIO code, so it runs in tests with a scripted body.
The protocol is in device/PROTOCOL.md.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Protocol

import signal_math as sm

STIMULI = 3  # hardcoded on device; browser cannot override stimulus count
BASELINE_MS = 12_000
GAP_MIN_MS = 3_500
GAP_MAX_MS = 7_000
TAIL_MS = 2_000
MIN_REACTIONS = 2
FINGER_GRACE_MS = 3_000  # time to settle the finger after the check starts
FINGER_GAP_MS = 500  # a finger gone for longer than this has left
IR_AGREE_BPM = 8  # the two pulse readings agree when they are this close
TICK_MS = 20

_HEX32 = re.compile(r"^[0-9a-f]{32}$")
_HEX64_OR_EMPTY = re.compile(r"^([0-9a-f]{64})?$")
_SAFE_ID = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")


def parse_start(m: dict) -> tuple[str, str] | None:
    """Validate (nonce, ctx) from a start command; returns None on malformed/injection input."""
    nonce = m.get("nonce")
    ctx = m.get("ctx", "")
    if not isinstance(nonce, str) or not _HEX32.match(nonce):
        return None
    if not isinstance(ctx, str) or not _HEX64_OR_EMPTY.match(ctx):
        return None
    return nonce, ctx


@dataclass
class Frame:
    """What the camera saw at one moment (device clock, ms)."""

    t: float
    found: bool
    blink: float = 0.0
    gaze_x: float = 0.0
    red: float = 0.0
    green: float = 0.0
    blue: float = 0.0


class Body(Protocol):
    """Whatever is in front of the device's sensors."""

    def frames(self) -> list[Frame]:
        """Frames seen since the last call."""
        ...

    def pulse_samples(self) -> list[tuple[float, float]]:
        """(time, value) from a contact pulse sensor since the last call; empty when there is none."""
        ...

    def motion_samples(self) -> list[tuple[float, float]]:
        """(time, degrees a second) from a gyroscope under the hand since the last call; empty when there is none."""
        ...

    def ir_samples(self) -> list[tuple[float, float]]:
        """(time, value) from a second, infrared pulse sensor since the last call; empty when there is none."""
        ...

    def finger_samples(self) -> list[tuple[float, bool]]:
        """(time, finger on the sensor) from a finger detector since the last call; empty when there is none."""
        ...

    def stimulus(self, index: int, side: str) -> None:
        """Fire the device's own lights and buzzer, when it has them."""
        ...


def sign(key: str, nonce: str, ctx: str, device_id: str, passed: bool, score: int) -> str:
    """HMAC-SHA256 over '<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>', as 64 hex characters."""
    if not _HEX32.match(nonce) or not _HEX64_OR_EMPTY.match(ctx) or not _SAFE_ID.match(device_id):
        raise ValueError("Refusing to sign malformed nonce, ctx, or device_id")
    message = f"{nonce}|{ctx}|{device_id}|{1 if passed else 0}|{score}".encode()
    return hmac.new(key.encode(), message, hashlib.sha256).hexdigest()


@dataclass
class Check:
    key: str
    body: Body
    send: Callable[[dict], Awaitable[None]]
    now_ms: Callable[[], float]
    sleep: Callable[[float], Awaitable[None]]
    device_id: str = "pulse-pi-01"
    require_pulse: bool = True
    require_ir_agreement: bool = False
    random_ms: Callable[[int, int], int] = lambda lo, hi: lo + secrets.randbelow(hi - lo + 1)
    random_side: Callable[[], str] = lambda: secrets.choice("LR")

    _t: list[float] = field(default_factory=list)
    _blink: list[float] = field(default_factory=list)
    _gaze: list[float] = field(default_factory=list)
    _rgb: tuple[list[float], list[float], list[float]] = field(default_factory=lambda: ([], [], []))
    _sensor_t: list[float] = field(default_factory=list)
    _sensor_v: list[float] = field(default_factory=list)
    _motion_t: list[float] = field(default_factory=list)
    _motion_v: list[float] = field(default_factory=list)
    _finger: list[tuple[float, bool]] = field(default_factory=list)
    _ir_t: list[float] = field(default_factory=list)
    _ir_v: list[float] = field(default_factory=list)

    async def run(self, nonce: str, ctx: str = "") -> dict:
        if not _HEX32.match(nonce) or not _HEX64_OR_EMPTY.match(ctx) or not _SAFE_ID.match(self.device_id):
            raise ValueError("Invalid nonce, ctx, or device_id")
        start = self.now_ms()
        # The moments, sides, and count (STIMULI=3) are chosen here, on the device, and nowhere else.
        at = start + BASELINE_MS
        plan: list[tuple[float, str]] = []
        for _ in range(STIMULI):
            plan.append((at, self.random_side()))
            at += self.random_ms(GAP_MIN_MS, GAP_MAX_MS)
        end = plan[-1][0] + sm.REACTION_MAX_MS + TAIL_MS if plan else start + BASELINE_MS

        fired: list[tuple[float, str]] = []
        reported = 0
        while self.now_ms() < end:
            await self._collect()
            now = self.now_ms()
            if len(fired) < len(plan) and now >= plan[len(fired)][0]:
                index, side = len(fired), plan[len(fired)][1]
                self.body.stimulus(index, side)
                fired.append((now, side))
                await self.send({"type": "stim", "i": index, "side": side, "t": round(now)})
            # Tell the screen about each reaction once its window has closed.
            while reported < len(fired) and now > fired[reported][0] + sm.REACTION_MAX_MS + 100:
                ms = self._reaction(*fired[reported])
                if ms is not None:
                    await self.send({"type": "react", "i": reported, "ms": round(ms)})
                reported += 1
            await self.sleep(TICK_MS / 1000)
        await self._collect()

        first_stimulus = fired[0][0] if fired else self.now_ms()
        pulse = self._pulse(start, first_stimulus)
        reactions = sum(1 for at_ms, side in fired if self._reaction(at_ms, side) is not None)
        needed = min(MIN_REACTIONS, len(fired))
        # A pulse only counts when the finger stayed on the sensor for the whole check.
        finger_stayed = self._finger_stayed(start)
        pulse_counts = pulse.present and finger_stayed is not False
        # A second pulse reading in infrared, on another finger, should show the same heart.
        infrared = self._recent_pulse(self._ir_t, self._ir_v) if self._ir_t else None
        agree = bool(
            infrared and pulse.present and infrared.present and abs(pulse.bpm - infrared.bpm) <= IR_AGREE_BPM
        )
        if self.require_ir_agreement and not agree:
            pulse_counts = False
        passed = (pulse_counts or not self.require_pulse) and reactions >= needed
        score = round((50 if pulse_counts else 0) + (40 * reactions / len(fired) if fired else 0))
        axes = {
            "cardio": "pass" if pulse_counts else "fail",
            "reflex": "pass" if reactions >= needed else "fail",
            "physical": "pass" if (finger_stayed is True or agree) else ("fail" if finger_stayed is False else "na"),
            "stimulusLocked": reactions >= needed,
        }
        verdict = {
            "type": "verdict",
            "nonce": nonce,
            "ctx": ctx,
            "deviceId": self.device_id,
            "pass": passed,
            "score": score,
            "bpm": round(pulse.bpm) if pulse_counts else 0,
            "reactions": reactions,
            "axes": axes,
            "sig": sign(self.key, nonce, ctx, self.device_id, passed, score),
        }
        if finger_stayed is not None:
            verdict["finger"] = finger_stayed
        if infrared is not None:
            verdict["bpm2"] = round(infrared.bpm) if infrared.present else 0
            verdict["agree"] = agree
        return verdict

    @staticmethod
    def _recent_pulse(t: list[float], v: list[float]) -> sm.PulseReading:
        """The pulse in the latest 12 s of a contact sensor's samples."""
        keep = [i for i, at in enumerate(t) if at >= t[-1] - 12_000]
        return sm.analyse_pulse([t[i] for i in keep], [v[i] for i in keep])

    def _finger_stayed(self, start_ms: float) -> bool | None:
        """True when the finger was on the sensor throughout; None when there is no finger detector."""
        if not self._finger:
            return None
        off_since: float | None = None
        for t, on in self._finger:
            if on:
                off_since = None
                continue
            if off_since is None:
                off_since = t
            if t - start_ms > FINGER_GRACE_MS and t - off_since > FINGER_GAP_MS:
                return False
        return True

    async def _collect(self) -> None:
        for f in self.body.frames():
            if not f.found:
                continue
            self._t.append(f.t)
            self._blink.append(f.blink)
            self._gaze.append(f.gaze_x)
            self._rgb[0].append(f.red)
            self._rgb[1].append(f.green)
            self._rgb[2].append(f.blue)
            sample = {"type": "s", "t": round(f.t), "p": round(f.green, 3), "m": 0}
            if self._finger:
                sample["f"] = 1 if self._finger[-1][1] else 0
            await self.send(sample)
        for t, v in self.body.pulse_samples():
            self._sensor_t.append(t)
            self._sensor_v.append(v)
        for t, v in self.body.motion_samples():
            self._motion_t.append(t)
            self._motion_v.append(v)
        self._finger.extend(self.body.finger_samples())
        for t, v in self.body.ir_samples():
            self._ir_t.append(t)
            self._ir_v.append(v)

    def _reaction(self, at_ms: float, side: str) -> float | None:
        """Delay of a blink, an eye movement toward the stimulus side, or a hand flinch; None when none came."""
        blink = sm.latency_after(sm.blink_onsets(self._t, self._blink), at_ms)
        if blink is not None:
            return blink
        delay, toward = sm.gaze_shift(self._t, self._gaze, at_ms, side)
        if toward:
            return delay
        return sm.flinch_latency(self._motion_t, self._motion_v, at_ms)

    def _pulse(self, start_ms: float, first_stimulus_ms: float) -> sm.PulseReading:
        if self._sensor_t:
            # A contact sensor is not disturbed by the flash, so the latest 12 s are used.
            return self._recent_pulse(self._sensor_t, self._sensor_v)
        # The face's colour is disturbed by the flash, so only the calm stretch before it counts.
        calm = [i for i, t in enumerate(self._t) if start_ms <= t <= first_stimulus_ms]
        if len(calm) < 2:
            return sm.PulseReading(False, "No face seen")
        t, v = sm.skin_pulse(
            [self._t[i] for i in calm],
            [self._rgb[0][i] for i in calm],
            [self._rgb[1][i] for i in calm],
            [self._rgb[2][i] for i in calm],
        )
        return sm.analyse_pulse(t, v)
