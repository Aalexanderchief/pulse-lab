"""One run of the check on the device: it picks the tasks and the moments, watches the body, decides and signs.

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

# Face tasks (the judging thresholds are in signal_math.py, next to the other face rules).
TASK_COUNT = 2
TASK_FIRST_MS = 1_500  # first instruction, after the subject settles
TASK_GAP_MS = 600  # between one instruction's window and the next instruction
TASK_SETTLE_MS = 150  # frames reach the check a little late, so a window is judged this long after it closes

# Stimuli. With face tasks the first one lands at a random moment this long after the last task window.
FLASH_AFTER_TASKS_MIN_MS = 300
FLASH_AFTER_TASKS_MAX_MS = 1_800
# Without face tasks the first one lands at a random moment this long after start.
FIRST_STIMULUS_MIN_MS = 9_000
FIRST_STIMULUS_MAX_MS = 12_000
GAP_MIN_MS = 3_500
GAP_MAX_MS = 7_000
TAIL_MS = 2_000
MIN_REACTIONS = 2
# Every check fires this many, whatever the browser asks: a browser could otherwise ask for one and need
# a single lucky reaction.
STIMULI = 3
FINGER_GRACE_MS = 3_000  # time to settle the finger after the check starts
FINGER_GAP_MS = 500  # a finger gone for longer than this has left
IR_AGREE_BPM = 8  # the two pulse readings agree when they are this close
TICK_MS = 20  # longest pause between two looks at the body
MIN_PAUSE_MS = 1

_RANDOM = secrets.SystemRandom()  # the operating system's hardware-seeded random source


@dataclass
class Frame:
    """What the camera saw at one moment (device clock, ms)."""

    t: float
    found: bool
    blink: float = 0.0
    gaze_x: float = 0.0
    yaw: float = 0.0  # head turn, positive toward the subject's own left (signal_math.head_pose)
    pitch: float = 0.0  # grows when the subject looks down
    roll: float = 0.0  # head tilt in degrees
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

    def instruction(self, index: int, kind: str) -> None:
        """An instruction has just been given (the screen shows it); a device display could show it too."""
        ...


# The shapes the server issues (lowercase only), so no "|" can ever reach the signed text.
_HEX32 = re.compile(r"^[0-9a-f]{32}$")
_HEX64_OR_EMPTY = re.compile(r"^([0-9a-f]{64})?$")
_SAFE_ID = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")


def parse_start(m: dict) -> tuple[str, str] | None:
    """(nonce, ctx) from a start command, or None when either is not in the server's shape. Any "n" is ignored."""
    nonce, ctx = m.get("nonce"), m.get("ctx", "")
    if not isinstance(nonce, str) or not _HEX32.match(nonce):
        return None
    if not isinstance(ctx, str) or not _HEX64_OR_EMPTY.match(ctx):
        return None
    return nonce, ctx


def sign(key: str, nonce: str, ctx: str, device_id: str, passed: bool, score: int) -> str:
    """HMAC-SHA256 over '<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>', as 64 hex characters.

    `key` is this device's own key (device/README.md says where it comes from).
    """
    if not _HEX32.match(nonce) or not _HEX64_OR_EMPTY.match(ctx) or not _SAFE_ID.match(device_id):
        raise ValueError("refusing to sign a nonce, ctx or device id in the wrong shape")
    message = f"{nonce}|{ctx}|{device_id}|{1 if passed else 0}|{score}".encode()
    return hmac.new(key.encode(), message, hashlib.sha256).hexdigest()


def score_of(pulse: bool, reactions: int, stimuli: int, tasks_done: int, tasks: int, jumps: int) -> int:
    """0 to 100. The same weights as decide() in web/src/signal/verdict.ts."""
    reaction_share = reactions / stimuli if stimuli else 0.0
    if tasks == 0:
        return round((50 if pulse else 0) + 40 * reaction_share)
    bonus = 10 * jumps / stimuli if stimuli else 0.0  # heart rate rose after a stimulus; never required
    return min(100, round((40 if pulse else 0) + 35 * tasks_done / tasks + 20 * reaction_share + bonus / 2))


@dataclass
class Check:
    key: str
    body: Body
    send: Callable[[dict], Awaitable[None]]
    now_ms: Callable[[], float]
    sleep: Callable[[float], Awaitable[None]]
    device_id: str = "pulse-pi-01"  # signed with every verdict; the server checks it with this device's own key
    require_pulse: bool = True
    face_tasks: bool = True  # the device has a camera, so it gives and judges face tasks
    require_ir_agreement: bool = False
    random_ms: Callable[[float, float], float] = lambda lo, hi: _RANDOM.uniform(lo, hi)
    random_side: Callable[[], str] = lambda: secrets.choice("LR")
    random_index: Callable[[int], int] = lambda n: secrets.randbelow(n)

    _t: list[float] = field(default_factory=list)
    _blink: list[float] = field(default_factory=list)
    _gaze: list[float] = field(default_factory=list)
    _yaw: list[float] = field(default_factory=list)
    _pitch: list[float] = field(default_factory=list)
    _roll: list[float] = field(default_factory=list)
    _rgb: tuple[list[float], list[float], list[float]] = field(default_factory=lambda: ([], [], []))
    _sensor_t: list[float] = field(default_factory=list)
    _sensor_v: list[float] = field(default_factory=list)
    _motion_t: list[float] = field(default_factory=list)
    _motion_v: list[float] = field(default_factory=list)
    _finger: list[tuple[float, bool]] = field(default_factory=list)
    _ir_t: list[float] = field(default_factory=list)
    _ir_v: list[float] = field(default_factory=list)

    async def run(self, nonce: str, ctx: str = "", *, stimuli: int = STIMULI) -> dict:
        """One check for this nonce and ctx. `stimuli` is for the tests only: the protocol never sets it."""
        if not _HEX32.match(nonce) or not _HEX64_OR_EMPTY.match(ctx):
            raise ValueError("nonce or ctx in the wrong shape")
        start = self.now_ms()
        # The tasks, the moments and the sides are chosen here, on the device, and nowhere else.
        kinds = sm.pick_tasks(TASK_COUNT, self.random_index) if self.face_tasks else []
        task_at = [start + TASK_FIRST_MS + i * (sm.TASK_WINDOW_MS + TASK_GAP_MS) for i in range(len(kinds))]
        if task_at:
            at = task_at[-1] + sm.TASK_WINDOW_MS + self.random_ms(FLASH_AFTER_TASKS_MIN_MS, FLASH_AFTER_TASKS_MAX_MS)
        else:
            at = start + self.random_ms(FIRST_STIMULUS_MIN_MS, FIRST_STIMULUS_MAX_MS)
        plan: list[tuple[float, str]] = []
        for _ in range(stimuli):
            plan.append((at, self.random_side()))
            at += self.random_ms(GAP_MIN_MS, GAP_MAX_MS)
        end = plan[-1][0] + sm.REACTION_MAX_MS + TAIL_MS if plan else at
        if task_at:
            end = max(end, task_at[-1] + sm.TASK_WINDOW_MS + TASK_SETTLE_MS)

        shown: list[float] = []  # when each instruction actually appeared
        results: list[sm.TaskResult] = []
        fired: list[tuple[float, str]] = []
        reported = 0
        while self.now_ms() < end:
            await self._collect()
            now = self.now_ms()
            # Judge each instruction once its window has closed, then give the next one when it is due.
            while len(results) < len(shown) and now >= shown[len(results)] + sm.TASK_WINDOW_MS + TASK_SETTLE_MS:
                results.append(await self._judge(len(results), kinds[len(results)], shown[len(results)]))
            if len(shown) < len(kinds) and now >= task_at[len(shown)]:
                index = len(shown)
                self.body.instruction(index, kinds[index])
                shown.append(now)
                await self.send({"type": "task", "i": index, "kind": kinds[index], "t": round(now), "ms": sm.TASK_WINDOW_MS})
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
            # Wake up exactly when the next thing is due, so the moments are as random as they were drawn.
            due = [end]
            if len(results) < len(shown):
                due.append(shown[len(results)] + sm.TASK_WINDOW_MS + TASK_SETTLE_MS)
            if len(shown) < len(kinds):
                due.append(task_at[len(shown)])
            if len(fired) < len(plan):
                due.append(plan[len(fired)][0])
            await self.sleep(min(TICK_MS, max(MIN_PAUSE_MS, min(due) - now)) / 1000)
        await self._collect()
        while len(results) < len(shown):  # every instruction given is judged
            results.append(await self._judge(len(results), kinds[len(results)], shown[len(results)]))

        first_stimulus = fired[0][0] if fired else self.now_ms()
        pulse, beats = self._pulse(start, first_stimulus)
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
        tasks_done = sum(1 for r in results if r.done)
        passed = (pulse_counts or not self.require_pulse) and reactions >= needed and tasks_done == len(kinds)
        jumps = sum(1 for at_ms, _ in fired if self._heart_rate_rose(beats, at_ms)) if pulse_counts else 0
        score = score_of(pulse_counts, reactions, len(fired), tasks_done, len(kinds), jumps)
        verdict = {
            "type": "verdict",
            "nonce": nonce,
            "ctx": ctx,
            "deviceId": self.device_id,
            "pass": passed,
            "score": score,
            "bpm": round(pulse.bpm) if pulse_counts else 0,
            "reactions": reactions,
            "tasks": [{"kind": r.kind, "done": r.done, "ms": _ms(r.latency_ms)} for r in results],
            # The three kinds of evidence, for the screen and the site (not signed: pass and score decide).
            "axes": {
                "cardio": "pass" if pulse_counts else "fail",
                "reflex": "pass" if reactions >= needed else "fail",
                "physical": "pass" if (finger_stayed is True or agree) else ("fail" if finger_stayed is False else "na"),
                "stimulusLocked": reactions > 0,
            },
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
            self._yaw.append(f.yaw)
            self._pitch.append(f.pitch)
            self._roll.append(f.roll)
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

    async def _judge(self, index: int, kind: str, at_ms: float) -> sm.TaskResult:
        """Judges one instruction and tells the screen (display only: the verdict counts it again)."""
        r = sm.judge_task(kind, sm.PoseFrames(self._t, self._blink, self._yaw, self._pitch, self._roll), at_ms)
        await self.send({"type": "task_done", "i": index, "done": r.done, "ms": _ms(r.latency_ms), "detail": r.detail})
        return r

    def _reaction(self, at_ms: float, side: str) -> float | None:
        """Delay of a startled blink or a hand flinch; None when neither came. The screen flashes
        whole, so `side` no longer says where to look, and an eye movement proves nothing
        (web/src/signal/verdict.ts)."""
        blink = sm.latency_after(sm.blink_onsets(self._t, self._blink), at_ms)
        if blink is not None:
            return blink
        return sm.flinch_latency(self._motion_t, self._motion_v, at_ms)

    def _pulse(self, start_ms: float, first_stimulus_ms: float) -> tuple[sm.PulseReading, list[float]]:
        """The pulse the verdict rests on, and the beats used for heart-rate changes (none from the face)."""
        if self._sensor_t:
            # A contact sensor is not disturbed by the flash, so the latest 12 s are used.
            reading = self._recent_pulse(self._sensor_t, self._sensor_v)
            # Without a real pulse the "beats" are noise, so no heart-rate change is read.
            beats = sm.analyse_pulse(self._sensor_t, self._sensor_v).beat_times_ms if reading.present else []
            return reading, beats
        # The face's colour is disturbed by the flash, so only the calm stretch before it counts.
        calm = [i for i, t in enumerate(self._t) if start_ms <= t <= first_stimulus_ms]
        if len(calm) < 2:
            return sm.PulseReading(False, "No face seen"), []
        t, v = sm.skin_pulse(
            [self._t[i] for i in calm],
            [self._rgb[0][i] for i in calm],
            [self._rgb[1][i] for i in calm],
            [self._rgb[2][i] for i in calm],
        )
        return sm.analyse_pulse(t, v), []

    @staticmethod
    def _heart_rate_rose(beats: list[float], at_ms: float) -> bool:
        before = sm.heart_rate_between(beats, at_ms - sm.HEART_RATE_WINDOW_MS, at_ms)
        after = sm.heart_rate_between(beats, at_ms + 500, at_ms + 500 + sm.HEART_RATE_WINDOW_MS)
        return before is not None and after is not None and after - before >= sm.HEART_RATE_JUMP_BPM


def _ms(latency: float | None) -> int | None:
    return round(latency) if latency is not None else None
