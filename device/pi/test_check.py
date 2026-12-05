"""Runs whole checks against scripted bodies on a virtual clock, so 15 s of check take milliseconds."""

import asyncio
import hashlib
import hmac
import math
import random
from types import SimpleNamespace

import check
import signal_math as sm
import pytest

from check import Check, Frame, parse_start, score_of, sign

KEY = "test-device-key"
NONCE = "522a0e982f4f7be7d6b91fb8187918c8"
CTX = "b" * 64  # a transaction, as a bank would bind one

REST_YAW, REST_PITCH, REST_ROLL = 0.02, 0.5, 1.0
FOLLOW_AFTER_MS = 600  # a person reads the instruction, then moves


class Clock:
    def __init__(self):
        self.t = 0.0

    def now(self) -> float:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.t += seconds * 1000


def move(start_ms: float, size: float, dur_ms: float = 300, hold_ms: float = 400):
    """A smooth move from 0 to `size` starting at `start_ms`, held for `hold_ms`, then back."""

    def at(t: float) -> float:
        if t < start_ms:
            return 0.0
        if t < start_ms + dur_ms:
            return size * (t - start_ms) / dur_ms
        if t < start_ms + dur_ms + hold_ms:
            return size
        if t < start_ms + 2 * dur_ms + hold_ms:
            return size * (1 - (t - start_ms - dur_ms - hold_ms) / dur_ms)
        return 0.0

    return at


class ScriptedBody:
    """A face in front of the camera.

    `pulse` gives it a heartbeat; `reacts` makes it blink after each stimulus; `follows` (default:
    the same as `reacts`) makes it do what each instruction asks, except the instructions in `skip`.
    `blink_at_ms` and `moves` are a recording: it blinks and moves when it did, whatever is asked now.
    `hand`, `finger` and `sensors` add the contact sensors (see below).
    """

    def __init__(
        self, clock, pulse: bool, reacts: bool, blink_at_ms=(), seed=1, follows=None, skip=(), moves=(),
        hand=None, finger=None, sensors=None,
    ):
        self.sensors = sensors  # None = camera only; "agree", "ir-flat" or "ir-other" = two contact sensors
        self.last_sensor = 0.0
        self.pending_ir: list[tuple[float, float]] = []
        self.finger = finger  # None = no detector; "stays", "leaves" (at 8 s) or "never"
        self.last_finger = 0.0
        self.hand = hand  # None = no gyroscope; "flinch", "still" or "shaking"
        self.last_motion = 0.0
        self.clock, self.pulse, self.reacts = clock, pulse, reacts
        self.follows = reacts if follows is None else follows
        self.skip = set(skip)
        self.fixed_blinks = list(blink_at_ms)
        self.moves: list[tuple[float, str]] = list(moves)  # (start, kind)
        self.stimuli: list[float] = []
        self.instructions: list[tuple[float, str]] = []
        self.rand = random.Random(seed)
        self.last = 0.0
        self.light = 1.0

    def pose(self, t: float) -> tuple[float, float, float, bool]:
        """(yaw, pitch, roll, eyes shut) at time t."""
        yaw, pitch, roll = REST_YAW, REST_PITCH, REST_ROLL
        blink_starts = [s + 200 for s in self.stimuli] if self.reacts else []
        blink_starts += self.fixed_blinks
        for at, kind in self.moves:
            if kind == "left":
                yaw += move(at, 0.5)(t) * sm.HEAD_YAW_SIGN
            elif kind == "right":
                yaw -= move(at, 0.5)(t) * sm.HEAD_YAW_SIGN
            elif kind == "nod":
                pitch += move(at, 0.15)(t)
            elif kind == "tilt":
                roll += move(at, 18)(t)
            elif kind == "blink":
                blink_starts += [at, at + 500]
        return yaw, pitch, roll, any(b <= t < b + 150 for b in blink_starts)

    def frames(self) -> list[Frame]:
        out = []
        while self.last + 33.3 <= self.clock.t:
            self.last += 33.3
            t = self.last
            self.light += 0.004 * self.rand.gauss(0, 1) - 0.02 * (self.light - 1)
            beat = math.sin(2 * math.pi * 1.2 * t / 1000 + 0.4 * math.sin(t / 1500)) if self.pulse else 0.0
            yaw, pitch, roll, shut = self.pose(t)
            out.append(
                Frame(
                    t=t,
                    found=True,
                    blink=0.9 if shut else 0.05,
                    gaze_x=0.0,
                    yaw=yaw,
                    pitch=pitch,
                    roll=roll,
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

    def instruction(self, index: int, kind: str) -> None:
        self.instructions.append((self.clock.t, kind))
        if self.follows and index not in self.skip:
            self.moves.append((self.clock.t + FOLLOW_AFTER_MS, kind))


def run(body_factory, n=3, **kwargs):
    clock = Clock()
    body = body_factory(clock)
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    c = Check(key=KEY, body=body, send=send, now_ms=clock.now, sleep=clock.sleep, **kwargs)
    verdict = asyncio.run(c.run(NONCE, CTX, stimuli=n))
    return verdict, sent, body


def of_type(sent, kind):
    return [m for m in sent if m["type"] == kind]


TASKS_END_MS = check.TASK_FIRST_MS + (check.TASK_COUNT - 1) * (sm.TASK_WINDOW_MS + check.TASK_GAP_MS) + sm.TASK_WINDOW_MS


# ---- Whole checks -----------------------------------------------------------------------------


def test_a_living_person_passes_and_the_verdict_is_signed():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    assert verdict["pass"] is True
    assert verdict["reactions"] == 3
    assert 67 <= verdict["bpm"] <= 77
    assert verdict["score"] == 95  # 40 pulse + 35 tasks + 20 reactions; no heart-rate bonus from the face
    assert verdict["nonce"] == NONCE
    assert verdict["sig"] == sign(KEY, NONCE, CTX, "pulse-pi-01", True, verdict["score"])
    assert [t["done"] for t in verdict["tasks"]] == [True, True]
    assert all(FOLLOW_AFTER_MS <= t["ms"] <= FOLLOW_AFTER_MS + 400 for t in verdict["tasks"])
    done = of_type(sent, "task_done")
    assert [m["i"] for m in done] == [0, 1] and all(m["done"] for m in done)
    reactions = of_type(sent, "react")
    assert len(reactions) == 3 and all(150 <= m["ms"] <= 280 for m in reactions)


def test_a_living_person_passes_whatever_tasks_are_drawn():
    for seed in range(12):
        rand = random.Random(seed)
        verdict, sent, _ = run(
            lambda clock: ScriptedBody(clock, pulse=True, reacts=True), n=1, random_index=rand.randrange
        )
        assert verdict["pass"] is True, (seed, of_type(sent, "task_done"))


def test_a_face_with_no_pulse_fails_even_when_it_blinks_and_follows_on_time():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True))
    assert verdict["pass"] is False
    assert verdict["bpm"] == 0
    assert verdict["sig"] == sign(KEY, NONCE, CTX, "pulse-pi-01", False, verdict["score"])


def test_a_person_who_ignores_one_instruction_fails():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True, skip=(1,)))
    assert verdict["pass"] is False
    assert verdict["bpm"] > 0 and verdict["reactions"] == 3
    assert [t["done"] for t in verdict["tasks"]] == [True, False]
    assert verdict["tasks"][1]["ms"] is None
    assert verdict["score"] < 95
    assert verdict["sig"] == sign(KEY, NONCE, CTX, "pulse-pi-01", False, verdict["score"])
    missed = of_type(sent, "task_done")[1]
    assert missed["done"] is False and missed["detail"] in ("no blink", "head did not turn", "head did not nod", "head did not tilt")


def test_a_replay_that_turns_the_wrong_way_fails():
    # The recording turned right and nodded, as an earlier run asked; this run asks "left" then "nod".
    # It even blinks after every flash: the wrong turn alone fails it.
    recorded = [(check.TASK_FIRST_MS + FOLLOW_AFTER_MS, "right"), (TASKS_END_MS - 3000, "nod")]
    verdict, sent, body = run(
        lambda clock: ScriptedBody(clock, pulse=True, reacts=True, follows=False, moves=recorded),
        random_index=lambda n: 1,  # picks "left", then "nod"
    )
    assert [kind for _, kind in body.instructions] == ["left", "nod"]
    assert verdict["pass"] is False
    assert verdict["tasks"][0] == {"kind": "left", "done": False, "ms": None}
    assert verdict["tasks"][1]["done"] is True
    assert of_type(sent, "task_done")[0]["detail"] == "turned the wrong way"


def test_a_replay_fails_real_pulse_but_blinks_at_the_recorded_moments():
    # Without tasks (no camera tasks), blinks recorded from an earlier run land at its moments, not this one's.
    recorded = [9_500, 13_400, 17_900]
    for seed in range(1, 6):
        verdict, _, body = run(
            lambda clock: ScriptedBody(clock, pulse=True, reacts=False, blink_at_ms=recorded, seed=seed),
            face_tasks=False,
        )
        on_time = [s for s in body.stimuli if any(sm.REACTION_MIN_MS <= b - s <= sm.REACTION_MAX_MS for b in recorded)]
        assert verdict["reactions"] == len(on_time)
        if len(on_time) < 2:
            assert verdict["pass"] is False


def test_without_camera_tasks_the_old_check_and_score_remain():
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True), face_tasks=False)
    assert verdict["pass"] is True
    assert verdict["score"] == 90  # 50 pulse + 40 reactions
    assert verdict["tasks"] == []
    assert of_type(sent, "task") == [] and of_type(sent, "task_done") == []


def test_the_device_picks_the_tasks_and_moments_inside_the_agreed_ranges():
    _, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    tasks = of_type(sent, "task")
    assert [m["i"] for m in tasks] == [0, 1]
    assert [m["t"] for m in tasks] == [check.TASK_FIRST_MS, check.TASK_FIRST_MS + sm.TASK_WINDOW_MS + check.TASK_GAP_MS]
    assert all(m["ms"] == sm.TASK_WINDOW_MS and m["kind"] in sm.TASK_KINDS for m in tasks)
    assert tasks[0]["kind"] != tasks[1]["kind"]
    stims = of_type(sent, "stim")
    assert [m["i"] for m in stims] == [0, 1, 2]
    assert check.FLASH_AFTER_TASKS_MIN_MS <= stims[0]["t"] - TASKS_END_MS <= check.FLASH_AFTER_TASKS_MAX_MS + 1
    for a, b in zip(stims, stims[1:]):
        assert check.GAP_MIN_MS <= b["t"] - a["t"] <= check.GAP_MAX_MS + 1
    assert all(m["side"] in "LR" for m in stims)
    # Every instruction is judged before the surprise comes.
    order = [m["type"] for m in sent if m["type"] in ("task", "task_done", "stim")]
    assert order == ["task", "task_done", "task", "task_done", "stim", "stim", "stim"]


def test_the_first_stimulus_is_never_at_the_same_moment_twice():
    for face_tasks, lo, hi in (
        (True, TASKS_END_MS + check.FLASH_AFTER_TASKS_MIN_MS, TASKS_END_MS + check.FLASH_AFTER_TASKS_MAX_MS),
        (False, check.FIRST_STIMULUS_MIN_MS, check.FIRST_STIMULUS_MAX_MS),
    ):
        firsts = []
        for _ in range(50):
            _, _, body = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=False), n=1, face_tasks=face_tasks)
            firsts.append(body.stimuli[0])
        assert len(set(firsts)) == 50
        assert all(lo <= t <= hi + check.MIN_PAUSE_MS for t in firsts)
        assert max(firsts) - min(firsts) > (hi - lo) / 3  # spread over the range, not bunched


def test_pulse_can_be_made_optional_but_reactions_and_tasks_never_are():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True), require_pulse=False)
    assert verdict["pass"] is True
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=False), require_pulse=False)
    assert verdict["pass"] is False
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=False, reacts=True, follows=False), require_pulse=False)
    assert verdict["pass"] is False


def test_a_hand_flinch_counts_as_a_reaction_when_the_face_does_not_react():
    # It follows the face instructions, but its face does not react to the flash: the hand does.
    verdict, sent, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=False, follows=True, hand="flinch"))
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
        assert verdict["sig"] == sign(KEY, NONCE, CTX, "pulse-pi-01", False, verdict["score"])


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
    # The same vectors are pinned in web/server/core.test.ts and device/esp32/test/test_hmac.cpp.
    assert sign(KEY, NONCE, "", "pulse-01", True, 92) == "3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44"
    assert sign(KEY, NONCE, "a" * 64, "pulse-01", False, 0) == "4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2"
    own_key = hmac.new(b"test-master-key", b"pulse-pi-01", hashlib.sha256).hexdigest()
    assert sign(own_key, NONCE, "a" * 64, "pulse-pi-01", True, 92) == "2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53"


def test_never_signs_a_nonce_ctx_or_id_in_the_wrong_shape():
    for nonce, ctx, device_id in [(NONCE.upper(), "", "pulse-01"), (NONCE, "a" * 63, "pulse-01"), (NONCE, "", "pulse|01"), (NONCE + "|", "", "pulse-01")]:
        with pytest.raises(ValueError):
            sign(KEY, nonce, ctx, device_id, True, 92)
    assert parse_start({"cmd": "start", "nonce": NONCE, "ctx": CTX, "n": 1}) == (NONCE, CTX)
    assert parse_start({"cmd": "start", "nonce": NONCE}) == (NONCE, "")
    assert parse_start({"cmd": "start", "nonce": NONCE, "ctx": "x|y"}) is None
    assert parse_start({"cmd": "start", "nonce": 5}) is None


def test_the_verdict_names_the_device_its_transaction_and_its_evidence():
    verdict, _, _ = run(lambda clock: ScriptedBody(clock, pulse=True, reacts=True))
    assert verdict["ctx"] == CTX and verdict["deviceId"] == "pulse-pi-01"
    assert verdict["axes"] == {"cardio": "pass", "reflex": "pass", "physical": "na", "stimulusLocked": True}


def test_score_weights_match_the_browser():
    assert score_of(True, 3, 3, 0, 0, 0) == 90
    assert score_of(True, 3, 3, 2, 2, 0) == 95
    assert score_of(True, 1, 1, 2, 2, 1) == 100  # the heart-rate bonus is capped
    assert score_of(False, 0, 1, 0, 2, 0) == 0


def test_pure_noise_is_never_read_as_a_pulse():
    for seed in range(1, 21):
        rand = random.Random(seed)
        t = [i * 33.3 for i in range(420)]
        v = [100 + rand.gauss(0, 1) for _ in t]
        assert sm.analyse_pulse(t, v).present is False


# ---- Task rules, mirroring web/src/signal/tasks.test.ts ----------------------------------------

AT = 2_000  # the instruction appears here


def pose_frames(blink=None, yaw=None, pitch=None, roll=None) -> sm.PoseFrames:
    """30 frames a second from 0 to 6 s; each argument sets that pose value at a given time."""
    t = list(range(0, 6_001, 33))
    return sm.PoseFrames(
        t=t,
        blink=[blink(x) if blink else 0.05 for x in t],
        yaw=[yaw(x) if yaw else REST_YAW for x in t],
        pitch=[pitch(x) if pitch else REST_PITCH for x in t],
        roll=[roll(x) if roll else REST_ROLL for x in t],
    )


def blinks_at(*times):
    return lambda t: 0.9 if any(b <= t < b + 120 for b in times) else 0.05


def test_pick_tasks_draws_distinct_tasks_never_both_left_and_right():
    for seed in range(200):
        kinds = sm.pick_tasks(2, random.Random(seed).randrange)
        assert len(kinds) == 2 and len(set(kinds)) == 2
        assert not ("left" in kinds and "right" in kinds)


def test_blink_task_counts_two_blinks_after_the_instruction_only():
    r = sm.judge_task("blink", pose_frames(blink=blinks_at(AT + 600, AT + 1100)), AT)
    assert r.done and r.latency_ms > 500
    assert sm.judge_task("blink", pose_frames(blink=blinks_at(AT + 600)), AT).detail == "only one blink"
    assert not sm.judge_task("blink", pose_frames(blink=blinks_at(AT - 900, AT - 400)), AT).done
    assert not sm.judge_task("blink", pose_frames(blink=blinks_at(AT + 100, AT + 600)), AT).done  # first was too soon


def test_turn_tasks_see_left_and_right_and_fail_the_wrong_way():
    left = lambda t: REST_YAW + move(AT + 500, 0.5)(t) * sm.HEAD_YAW_SIGN  # noqa: E731
    right = lambda t: REST_YAW - move(AT + 500, 0.5)(t) * sm.HEAD_YAW_SIGN  # noqa: E731
    assert sm.judge_task("left", pose_frames(yaw=left), AT).done
    assert sm.judge_task("right", pose_frames(yaw=right), AT).done
    wrong_then_right = lambda t: REST_YAW + (move(AT + 400, 0.5)(t) - move(AT + 1800, 0.5)(t)) * sm.HEAD_YAW_SIGN  # noqa: E731
    r = sm.judge_task("right", pose_frames(yaw=wrong_then_right), AT)
    assert not r.done and r.detail == "turned the wrong way"


def test_a_turn_already_under_way_does_not_count():
    early = lambda t: REST_YAW + move(AT - 300, 0.5, 300, 3_000)(t) * sm.HEAD_YAW_SIGN  # noqa: E731
    assert not sm.judge_task("left", pose_frames(yaw=early), AT).done


def test_nod_must_go_down_and_come_back_and_tilt_counts_either_side():
    assert sm.judge_task("nod", pose_frames(pitch=lambda t: REST_PITCH + move(AT + 500, 0.15)(t)), AT).done
    down_only = sm.judge_task("nod", pose_frames(pitch=lambda t: REST_PITCH + move(AT + 500, 0.15, 300, 10_000)(t)), AT)
    assert down_only.detail == "head went down but did not come back"
    assert sm.judge_task("tilt", pose_frames(roll=lambda t: REST_ROLL + move(AT + 500, 18)(t)), AT).done
    assert sm.judge_task("tilt", pose_frames(roll=lambda t: REST_ROLL - move(AT + 500, 18)(t)), AT).done


def test_every_task_fails_on_a_still_face_or_no_face():
    for kind in sm.TASK_KINDS:
        assert not sm.judge_task(kind, pose_frames(), AT).done
    assert sm.judge_task("left", sm.PoseFrames([], [], [], [], []), AT).detail == "no face seen"


def test_head_pose_from_landmarks():
    points = [SimpleNamespace(x=0.5, y=0.5) for _ in range(478)]

    def put(index, x, y):
        points[index] = SimpleNamespace(x=x, y=y)

    put(sm.FACE_EDGE_A, 0.3, 0.5)
    put(sm.FACE_EDGE_B, 0.7, 0.5)
    put(sm.EYE_OUTER_A, 0.4, 0.4)
    put(sm.EYE_OUTER_B, 0.6, 0.4)
    put(sm.CHIN, 0.5, 0.8)
    put(sm.NOSE_TIP, 0.5, 0.6)
    yaw, pitch, roll = sm.head_pose(points, 640, 480)
    assert abs(yaw) < 1e-9 and abs(pitch - 0.5) < 1e-9 and abs(roll) < 1e-9
    put(sm.NOSE_TIP, 0.6, 0.6)  # nose toward the picture's right edge: the subject turns to their own left
    assert abs(sm.head_pose(points, 640, 480)[0] - 0.5) < 1e-9
    put(sm.EYE_OUTER_B, 0.6, 0.4 + 0.2 * 640 / 480)  # 45 degrees, once the picture's shape is counted
    assert abs(sm.head_pose(points, 640, 480)[2] - 45) < 1e-6
