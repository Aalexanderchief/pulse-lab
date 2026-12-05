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

STIMULI = 3  # fixed on the device; a count sent by the browser is never read
BASELINE_MS = 5_000
GAP_MIN_MS = 1_800
GAP_MAX_MS = 2_800
TAIL_MS = 1_200
MIN_REACTIONS = 2
TICK_MS = 20
PREWARM_MS = 7_000  # how much from before "start" may help the pulse reading
PULSE_WINDOW_MS = 12_000

NONCE_RE = re.compile(r"[0-9a-f]{32}")
CTX_RE = re.compile(r"(?:[0-9a-f]{64})?")
DEVICE_ID_RE = re.compile(r"[a-zA-Z0-9._-]{1,64}")


def valid_start(nonce: object, ctx: object) -> bool:
    """Only the server's own shapes are ever signed, so no '|' can move a field boundary."""
    return (
        isinstance(nonce, str)
        and isinstance(ctx, str)
        and NONCE_RE.fullmatch(nonce) is not None
        and CTX_RE.fullmatch(ctx) is not None
    )


def parse_start(message: dict) -> tuple[str, str] | None:
    """(nonce, ctx) from a "start" command, or None. Every other field, "n" included, is ignored."""
    nonce, ctx = message.get("nonce"), message.get("ctx", "")
    return (nonce, ctx) if valid_start(nonce, ctx) else None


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

    def pulse_samples(self) -> list[tuple[float, float, float]]:
        """(time, pulse, gyro motion) from a contact sensor since the last call; empty when there is none."""
        ...

    def stimulus(self, index: int, side: str) -> None:
        """Fire the device's own lights and buzzer, when it has them."""
        ...


def sign(key: str, nonce: str, ctx: str, device_id: str, passed: bool, score: int) -> str:
    """HMAC-SHA256 over '<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>', as 64 hex characters.

    `key` is this device's own key, HMAC-SHA256(DEVICE_MASTER_KEY, deviceId) in hex, never the master key.
    """
    message = f"{nonce}|{ctx}|{device_id}|{1 if passed else 0}|{score}".encode()
    return hmac.new(key.encode(), message, hashlib.sha256).hexdigest()


@dataclass
class Check:
    """One check. Make a new one for each "start"."""

    key: str
    device_id: str
    body: Body
    send: Callable[[dict], Awaitable[None]]
    now_ms: Callable[[], float]
    sleep: Callable[[float], Awaitable[None]]
    require_pulse: bool = True
    random_ms: Callable[[int, int], int] = lambda lo, hi: lo + secrets.randbelow(hi - lo + 1)
    random_side: Callable[[], str] = lambda: secrets.choice("LR")

    _t: list[float] = field(default_factory=list)
    _blink: list[float] = field(default_factory=list)
    _gaze: list[float] = field(default_factory=list)
    _rgb: tuple[list[float], list[float], list[float]] = field(default_factory=lambda: ([], [], []))
    _sensor_t: list[float] = field(default_factory=list)
    _sensor_v: list[float] = field(default_factory=list)

    async def run(self, nonce: str, ctx: str = "") -> dict:
        if not valid_start(nonce, ctx):
            raise ValueError("nonce or ctx has the wrong shape")
        if not DEVICE_ID_RE.fullmatch(self.device_id):
            raise ValueError("device id has the wrong shape")
        start = self.now_ms()
        # What the sensors saw just before "start" helps the pulse reading only; it is not sent on.
        await self._collect(since=start - PREWARM_MS, forward=False)
        # The moments and the sides are chosen here, on the device, and nowhere else.
        at = start + BASELINE_MS
        plan: list[tuple[float, str]] = []
        for _ in range(STIMULI):
            plan.append((at, self.random_side()))
            at += self.random_ms(GAP_MIN_MS, GAP_MAX_MS)
        end = plan[-1][0] + sm.REACTION_MAX_MS + TAIL_MS

        fired: list[tuple[float, str]] = []
        reported = 0
        while self.now_ms() < end:
            await self._collect(since=start - PREWARM_MS)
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
        await self._collect(since=start - PREWARM_MS)

        pulse = self._pulse(fired[0][0] if fired else self.now_ms())
        reactions = sum(1 for at_ms, side in fired if self._reaction(at_ms, side) is not None)
        axes = self._axes(pulse, reactions)
        passed_axes = sum(1 for name in ("cardio", "reflex", "physical") if axes[name] == "pass")
        passed = passed_axes >= 2 and axes["stimulusLocked"]
        if not self.require_pulse:
            passed = axes["reflex"] == "pass"
        # The same points as web/src/signal/verdict.ts, without its heart-rate-jump bonus.
        score = round(
            {"pass": 45, "warn": 15}.get(axes["cardio"], 0)
            + 35 * reactions / STIMULI
            + (15 if axes["physical"] == "pass" else 0)
        )
        return {
            "type": "verdict",
            "nonce": nonce,
            "ctx": ctx,
            "deviceId": self.device_id,
            "pass": passed,
            "score": score,
            "bpm": round(pulse.bpm) if axes["cardio"] != "fail" else 0,
            "reactions": reactions,
            "axes": axes,
            "sig": sign(self.key, nonce, ctx, self.device_id, passed, score),
        }

    @staticmethod
    def _axes(pulse: sm.PulseReading, reactions: int) -> dict:
        cardio = "pass" if pulse.present else "warn" if pulse.rhythm == "regular" else "fail"
        reflex = "pass" if reactions >= MIN_REACTIONS else "fail"
        # "physical" stays "na": there is no IR or calibrated gyroscope check yet, and the pulse
        # sensor's signal already counts under "cardio". Only a reaction locks to a stimulus.
        return {"cardio": cardio, "reflex": reflex, "physical": "na", "stimulusLocked": reflex == "pass"}

    async def _collect(self, since: float, forward: bool = True) -> None:
        samples = [x for x in self.body.pulse_samples() if x[0] >= since]
        for t, v, motion in samples:
            self._sensor_t.append(t)
            self._sensor_v.append(v)
            if forward:
                await self.send({"type": "s", "t": round(t), "p": round(v, 3), "m": round(motion, 4)})
        for f in self.body.frames():
            if not f.found or f.t < since:
                continue
            self._t.append(f.t)
            self._blink.append(f.blink)
            self._gaze.append(f.gaze_x)
            self._rgb[0].append(f.red)
            self._rgb[1].append(f.green)
            self._rgb[2].append(f.blue)
            # One trace on the screen: the face's colour only when no contact sensor is talking.
            if forward and not self._sensor_t:
                await self.send({"type": "s", "t": round(f.t), "p": round(f.green, 3), "m": 0})

    def _reaction(self, at_ms: float, side: str) -> float | None:
        """Delay of a blink, or of an eye movement toward the stimulus side; None when neither came."""
        blink = sm.latency_after(sm.blink_onsets(self._t, self._blink), at_ms)
        if blink is not None:
            return blink
        delay, toward = sm.gaze_shift(self._t, self._gaze, at_ms, side)
        return delay if toward else None

    def _pulse(self, first_stimulus_ms: float) -> sm.PulseReading:
        if self._sensor_t:
            # A contact sensor is not disturbed by the flash, so the latest 12 s are used.
            keep = [i for i, t in enumerate(self._sensor_t) if t >= self._sensor_t[-1] - PULSE_WINDOW_MS]
            return sm.analyse_pulse([self._sensor_t[i] for i in keep], [self._sensor_v[i] for i in keep])
        # The face's colour is disturbed by the flash, so only the calm stretch before it counts.
        calm = [i for i, t in enumerate(self._t) if first_stimulus_ms - PULSE_WINDOW_MS <= t <= first_stimulus_ms]
        if len(calm) < 2:
            return sm.PulseReading(False, "No face seen")
        t, v = sm.skin_pulse(
            [self._t[i] for i in calm],
            [self._rgb[0][i] for i in calm],
            [self._rgb[1][i] for i in calm],
            [self._rgb[2][i] for i in calm],
        )
        return sm.analyse_pulse(t, v)
