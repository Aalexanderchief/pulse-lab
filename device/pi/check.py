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
TASK_FIRST_MS = 7_500  # first instruction; six quiet seconds first, so the pulse has 20 s in all to be read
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


def score_of(
    pulse: bool, reactions: int, stimuli: int, tasks_done: int, tasks: int, jumps: int, vibration: bool = False
) -> int:
    """0 to 100. The same weights as decide() in web/src/signal/verdict.ts; the vibration test adds 10, as in the firmware."""
    reaction_share = reactions / stimuli if stimuli else 0.0
    extra = 10 if vibration else 0
    if tasks == 0:
        return min(100, round((50 if pulse else 0) + 40 * reaction_share + extra))
    bonus = 10 * jumps / stimuli if stimuli else 0.0  # heart rate rose after a stimulus; never required
    return min(100, round((40 if pulse else 0) + 35 * tasks_done / tasks + 20 * reaction_share + bonus / 2 + extra))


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
    # The device fires a lamp on one side (its own left or right lamp), and nothing else flashes.
    # Then the side means something: nobody can know it in advance, and living eyes turn toward it.
    side_lamps: bool = False
    # With side lamps: no pass unless the eyes turned toward the lit lamp more often than away
    # from it. Only once the eye direction (GAZE_SIGN) is confirmed on real faces.
    require_gaze: bool = False
    # The hand unit's vibration test, when it has a relay: buzzes it and gives the unit's average
    # shake in thousandths of g, or None when the unit did not answer.
    buzz: Callable[[], Awaitable[float | None]] | None = None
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
        looks = [self._look(at_ms, side) for at_ms, side in fired] if self.side_lamps else []
        looked, looked_away = looks.count("toward"), looks.count("away")
        gaze_ok = not (self.side_lamps and self.require_gaze) or looked > looked_away
        # With a gyroscope under the hand, a pulse only counts when a hand held the unit: no second
        # of the check was still. The same rule as the ESP32 firmware uses on its own.
        tremor = sm.stillest_second(self._motion_t, self._motion_v, start)
        held = tremor is None or tremor >= sm.HELD_MIN_DPS
        pulse_counts = pulse.present and held
        # The buzz comes last, when everything else has been read, so it cannot disturb the pulse.
        shake = await self.buzz() if self.buzz and tremor is not None else None
        vibration = shake is not None and held and shake >= sm.VIBRATION_HELD_MIN_MG
        tasks_done = sum(1 for r in results if r.done)
        passed = (
            (pulse_counts or not self.require_pulse) and reactions >= needed and tasks_done == len(kinds) and gaze_ok
        )
        jumps = sum(1 for at_ms, _ in fired if self._heart_rate_rose(beats, at_ms)) if pulse_counts else 0
        score = score_of(pulse_counts, reactions, len(fired), tasks_done, len(kinds), jumps, vibration)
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
                # The body's own proof is the tremor rule; with no gyroscope under the hand nothing measures it.
                "physical": "na" if tremor is None else ("pass" if held else "fail"),
                "stimulusLocked": reactions > 0,
            },
            "sig": sign(self.key, nonce, ctx, self.device_id, passed, score),
        }
        if tremor is not None:  # not signed: it explains the verdict, pass and score decide
            verdict["held"] = held
            verdict["tremor"] = round(tremor, 2)
        if shake is not None:  # not signed; its points are in the signed score
            verdict["buzz"] = round(shake)
            verdict["vibration"] = vibration
        if self.side_lamps:  # not signed either
            verdict["looked"] = looked
            verdict["lookedAway"] = looked_away
            verdict["gazeRequired"] = self.require_gaze
        return verdict

    @staticmethod
    def _recent_pulse(t: list[float], v: list[float]) -> sm.PulseReading:
        """The pulse in the latest 12 s of a contact sensor's samples, by the hand unit's own rule."""
        return sm.contact_pulse(t, v)

    async def _collect(self) -> None:
        # The hand unit first. When there is one, its sensor's wave is what the screen draws and
        # counts beats in: the face's colour at a few frames a second is no pulse for a screen
        # (it showed "159 beats a minute" from a face on a Pi camera giving 8 frames a second).
        for t, v in self.body.motion_samples():
            self._motion_t.append(t)
            self._motion_v.append(v)
        turning = round(self._motion_v[-1], 2) if self._motion_v else 0
        for t, v in self.body.pulse_samples():
            self._sensor_t.append(t)
            self._sensor_v.append(v)
            await self.send({"type": "s", "t": round(t), "p": round(v, 1), "m": turning})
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
            if not self._sensor_t:  # camera only: the face's colour is all there is to show
                await self.send({"type": "s", "t": round(f.t), "p": round(f.green, 3), "m": 0})

    async def _judge(self, index: int, kind: str, at_ms: float) -> sm.TaskResult:
        """Judges one instruction and tells the screen (display only: the verdict counts it again)."""
        r = sm.judge_task(kind, sm.PoseFrames(self._t, self._blink, self._yaw, self._pitch, self._roll), at_ms)
        await self.send({"type": "task_done", "i": index, "done": r.done, "ms": _ms(r.latency_ms), "detail": r.detail})
        return r

    def _reaction(self, at_ms: float, side: str) -> float | None:
        """Delay of a startled blink, a hand flinch or, with side lamps, the eyes turning toward the
        lit lamp; None when none came. When the screen flashes whole there is no side to look
        toward, and an eye movement proves nothing (web/src/signal/verdict.ts)."""
        blink = sm.latency_after(sm.blink_onsets(self._t, self._blink), at_ms)
        if blink is not None:
            return blink
        flinch = sm.flinch_latency(self._motion_t, self._motion_v, at_ms)
        if flinch is not None or not self.side_lamps:
            return flinch
        delay, toward = sm.gaze_shift(self._t, self._gaze, at_ms, side, self._blink)
        return delay if toward else None

    def _look(self, at_ms: float, side: str) -> str:
        """Where the eyes went after a lamp lit: "toward" it, "away" from it, or "none"."""
        delay, toward = sm.gaze_shift(self._t, self._gaze, at_ms, side, self._blink)
        return "none" if delay is None else "toward" if toward else "away"

    def _pulse(self, start_ms: float, first_stimulus_ms: float) -> tuple[sm.PulseReading, list[float]]:
        """The pulse the verdict rests on, and the beats used for heart-rate changes (none from the face)."""
        if self._sensor_t:
            # A contact sensor is not disturbed by the flash, so the latest 12 s are used.
            reading = self._recent_pulse(self._sensor_t, self._sensor_v)
            # Without a real pulse the "beats" are noise, so no heart-rate change is read.
            beats = sm.contact_beats(self._sensor_t, self._sensor_v) if reading.present else []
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
