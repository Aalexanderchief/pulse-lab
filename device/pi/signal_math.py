"""The device's own copy of the maths in web/src/signal/.

The thresholds must stay in step with web/src/signal/config.ts: the browser and the device
have to agree on what a pulse, a reaction and a followed instruction are.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from scipy.signal import butter, filtfilt, find_peaks

FS = 30.0  # every series is resampled to this rate
BAND_LOW_HZ = 0.7
BAND_HIGH_HZ = 3.0
MIN_BPM = 45
MAX_BPM = 180
MIN_BEATS = 6
MIN_SNR = 0.32
MAX_INTERVAL_CV = 0.25
MIN_RMSSD_MS = 2.0
MAX_BPM_DISAGREEMENT = 0.15

BLINK_HIGH = 0.5
BLINK_LOW = 0.3
REACTION_MIN_MS = 60
REACTION_MAX_MS = 700
GAZE_SIGN = 1
GAZE_SHIFT_THRESHOLD = 0.12
GAZE_BASELINE_MS = 400
GAZE_MIN_MS = 120
HEART_RATE_WINDOW_MS = 6_000
HEART_RATE_JUMP_BPM = 2  # a rise this big after a stimulus earns a small bonus, never required

# Face tasks (web/src/signal/tasks.ts): an instruction appears and the face must follow it in time.
TASK_KINDS = ("blink", "left", "right", "nod", "tilt")
TASK_WINDOW_MS = 3_800  # time allowed to follow one instruction
TASK_MIN_MS = 250  # nobody reads and obeys faster than this: earlier movement was already under way
TASK_BASELINE_MS = 200  # rest pose = the last moment before the instruction
TASK_BLINKS = 2  # "Blink twice"
HEAD_YAW_SIGN = 1  # positive yaw = the subject turns to their own left. Confirm on a face.
HEAD_TURN_THRESHOLD = 0.25  # change in yaw (face widths, about -1 to 1)
NOD_THRESHOLD = 0.07  # change in pitch (share of the eyes-to-chin distance)
TILT_THRESHOLD_DEG = 10

# Landmark numbers in the 478-point face mesh used for the head pose (web/src/sensors/face.ts).
FACE_EDGE_A, FACE_EDGE_B, NOSE_TIP, CHIN = 234, 454, 1, 152
EYE_OUTER_A, EYE_OUTER_B = 33, 263  # the subject's right eye (left of the picture), then the left eye

# Hand flinch on the gyroscope, in degrees a second (the same numbers as the ESP32 firmware).
FLINCH_MIN_DPS = 6.0
FLINCH_FACTOR = 4.0
FLINCH_REST_MS = 1000

# Held by a hand (the same numbers as the ESP32 firmware). A hand is never still: measured on
# 2026-12-06 with one person, in one-second averages of the turning rate, the unit lying alone on
# a table never read above 0.15 degrees a second, and in a hand never below 0.94.
HELD_MIN_DPS = 0.4
# The vibration test: the hand unit's relay buzzes for half a second and its accelerometer says how
# hard the unit shook, in thousandths of g. In a hand it shook at 305 or more; the same number as
# VIBRATION_HELD_MIN_MG in the ESP32 firmware. Low-trust evidence: points, never needed to pass.
VIBRATION_HELD_MIN_MG = 305.0
HELD_GRACE_MS = 3000  # time to pick the unit up after the check starts
HELD_SECOND_MS = 1000
HELD_MIN_SAMPLES = 20  # a second with fewer readings than this is not judged


@dataclass
class PulseReading:
    present: bool
    reason: str
    bpm: float = 0.0
    rmssd_ms: float = 0.0
    cv: float = 0.0
    snr: float = 0.0
    beat_times_ms: list[float] = field(default_factory=list)
    rhythm: str = "none"  # "variable", "regular" (synthetic or pacemaker) or "none"


def resample(t_ms, v, fs: float = FS) -> np.ndarray:
    """Linear interpolation of an unevenly sampled series onto a fixed rate."""
    t = np.asarray(t_ms, dtype=float)
    if t.size < 2:
        return np.array([])
    grid = np.arange(t[0], t[-1], 1000.0 / fs)
    return np.interp(grid, t, np.asarray(v, dtype=float))


def bandpass(x: np.ndarray, fs: float = FS) -> np.ndarray:
    b, a = butter(2, [BAND_LOW_HZ, BAND_HIGH_HZ], btype="band", fs=fs)
    return filtfilt(b, a, x)


def _spectrum(x: np.ndarray, fs: float) -> tuple[float, float]:
    """The strongest frequency in the band, and the share of band power near it and its second harmonic."""
    freqs = np.arange(BAND_LOW_HZ, BAND_HIGH_HZ + 1e-9, 0.02)
    n = np.arange(x.size)
    # A Hann window keeps one strong rhythm from leaking across the whole band.
    power = np.abs(np.exp(-2j * np.pi * np.outer(freqs, n) / fs) @ (x * np.hanning(x.size))) ** 2
    peak = float(freqs[int(np.argmax(power))])
    near = (np.abs(freqs - peak) <= 0.15) | (np.abs(freqs - 2 * peak) <= 0.15)
    total = float(power.sum())
    return peak, (float(power[near].sum()) / total if total > 0 else 0.0)


def analyse_pulse(t_ms, v) -> PulseReading:
    """Reads a pulse from raw brightness samples (times in ms, any sampling rhythm)."""
    if len(t_ms) < 2 or t_ms[-1] - t_ms[0] < 5000:
        return PulseReading(False, "Not enough signal yet")
    even = resample(t_ms, v)
    if even.size < 32 or float(np.std(even)) == 0.0:
        return PulseReading(False, "The signal is flat")
    wave = bandpass(even)
    idx, _ = find_peaks(wave, height=0.3 * float(np.std(wave)), distance=max(1, int(0.33 * FS)))
    # Refine each peak with a parabola through its neighbours, as the browser does.
    refined = []
    for i in idx:
        if 0 < i < wave.size - 1:
            denom = wave[i - 1] - 2 * wave[i] + wave[i + 1]
            shift = 0.5 * (wave[i - 1] - wave[i + 1]) / denom if denom != 0 else 0.0
            refined.append(i + float(np.clip(shift, -0.5, 0.5)))
    beats = [float(t_ms[0]) + i * 1000.0 / FS for i in refined]
    intervals = np.diff(beats)
    peak_hz, snr = _spectrum(wave, FS)
    if intervals.size == 0:
        return PulseReading(False, "Too few beats", snr=snr, beat_times_ms=beats)
    mean_iv = float(np.mean(intervals))
    bpm = 60000.0 / mean_iv if mean_iv > 0 else 0.0
    rmssd = float(np.sqrt(np.mean(np.diff(intervals) ** 2))) if intervals.size > 1 else 0.0
    cv = float(np.std(intervals, ddof=1) / mean_iv) if intervals.size > 1 and mean_iv > 0 else 0.0
    r = PulseReading(False, "", bpm, rmssd, cv, snr, beats)

    if snr < MIN_SNR or snr - cv < 0.35:
        r.reason = "No steady rhythm in the signal"
    elif len(beats) < MIN_BEATS:
        r.reason = "Too few beats"
    elif not MIN_BPM <= bpm <= MAX_BPM:
        r.reason = "Rate outside the human range"
    elif abs(bpm - peak_hz * 60) > MAX_BPM_DISAGREEMENT * bpm:
        r.reason = "Beats and rhythm disagree"
    elif cv > MAX_INTERVAL_CV:
        r.reason = "Beat intervals too irregular"
    elif rmssd < MIN_RMSSD_MS:
        r.reason = "Rhythm too perfect to be a heart"
        r.rhythm = "regular"
    else:
        r.present = True
        r.rhythm = "variable"
    return r


# ---- Contact pulse sensor: the hand unit's own rule (the same numbers as esp32/src/main.cpp) ----
#
# analyse_pulse() above judges all the beats of a stretch together, so one jolt of the finger, which
# adds or drops a beat, spoils the whole reading. For the sensor on a fingertip the rule is the one
# the hand unit uses when it decides alone: a run of evenly spaced beats. Replayed over the thirteen
# recordings of 2026-12-06 it reads a pulse in every window of the six that have one and in none
# of the six that do not.
#
# Evenly spaced beats are not enough by themselves: a noisy sensor with no finger on it fires the
# detector as fast as it may, about every 0.36 s, which is evenly spaced too (seen on the Pi:
# "164 beats a minute" from noise). So the wave must also look like itself one beat later. Over
# the same recordings that likeness is 0.47 to 0.95 for a pulse and 0.14 for the noise.
#
# A dirty signal from a moving finger once held six even beats for three seconds, at a likeness of
# 0.47, in a recording with no steady rhythm otherwise. So a run of only six beats must reach a
# likeness of 0.6, and a longer one 0.4 (the pulses recorded gave runs of 7 to 19, at 0.47 or more).
# Six clean beats still count, which is what is left after a jolt in the middle of the 12 s.
# The hand unit's own firmware asks for six beats and has no likeness test yet.
# Was 12 s. With 20 s a pulse that comes and goes has more chances to show six even beats: measured on
# the recordings of 2026-12-06, strong pulses 71 of 71 windows (69 before), faint ones 14 of 102 (8 before),
# and still none from recordings without a pulse or from made-up noise. Looser evenness or likeness was
# tried too: no gain on real pulses, and noise on the Pi's power then passed as "104 beats a minute".
CONTACT_WINDOW_MS = 20_000
CONTACT_MIN_BEATS = 6
CONTACT_GAP_TOLERANCE = 0.25  # each gap within a quarter of the run's average gap so far
# Sensor counts. Was 4.0: this sensor's pulse wanders between about 3 and 10 counts on some fingers, and
# those were refused. Measured at 2.0 on 2026-12-06: no window accepted from made-up sensor noise of five
# sizes, nor from the nine recordings without a pulse; the evenness and repeat tests do that work.
CONTACT_MIN_WAVE = 2.0
CONTACT_STEP_MS = 10.0  # the firmware's detector takes a step every 10 ms
# How fast the sensor's resting level is followed, per step: in about a third of a second. At 0.01
# (a full second) a level that drifts, as it does for a while after the finger settles, left the
# wave riding above zero, the detector never re-armed, and beats were missed: on one strong, clean
# pulse it found 25 beats of 39. Over the 23 recordings of 2026-12-06, 0.03 reads a pulse in 144 of
# 148 windows that have one (125 before) and still in none of the 16 recordings that do not.
CONTACT_BASELINE = 0.03
CONTACT_MIN_REPEAT = 0.4  # how alike the wave must be to itself one beat later (1 = the same)
CONTACT_SHORT_RUN_REPEAT = 0.6  # a run of only six beats is little to go on, so it must be cleaner


def contact_beats(t_ms, v) -> list[float]:
    """Beat times in a contact sensor's samples, found the way the hand unit's firmware finds them."""
    return _contact_detect(t_ms, v)[0]


def _contact_detect(t_ms, v) -> tuple[list[float], list[float]]:
    """(beat times, the smoothed wave at each sample).

    The sensor's resting level is followed slowly and removed, the wave is smoothed, and a beat is
    the wave rising through 0.4 of its recent size. That size is forgotten within a few seconds,
    so a jolt does not hide the beats after it for long.
    """
    if len(t_ms) < 2:
        return [], []
    spacing = float(np.median(np.diff(np.asarray(t_ms, dtype=float))))
    steps = max(1, round(spacing / CONTACT_STEP_MS))  # the stream carries every other sample
    slow, smooth, size, above, last = 0.0, 0.0, 1.0, False, -1e12
    beats: list[float] = []
    wave: list[float] = []
    for t, raw in zip(t_ms, v):
        for _ in range(steps):
            if slow == 0.0:
                slow = raw
            slow += CONTACT_BASELINE * (raw - slow)
            smooth += 0.12 * ((raw - slow) - smooth)
            size = max(size * 0.995, abs(smooth))
            if not above and smooth > max(0.4 * size, CONTACT_MIN_WAVE) and t - last > 330:
                above, last = True, t
                beats.append(float(t))
            elif above and smooth < 0:
                above = False
        wave.append(smooth)
    return beats, wave


def _repeat(t_ms, wave, run) -> float:
    """How alike the wave is to itself one beat later, over the run of beats: 1 = the same, 0 = unrelated."""
    t = np.asarray(t_ms, dtype=float)
    spacing = float(np.median(np.diff(t)))
    lag = max(1, round((run[-1] - run[0]) / (len(run) - 1) / spacing))
    seg = np.asarray(wave, dtype=float)[(t >= run[0]) & (t <= run[-1])]
    if seg.size <= lag + 4:
        return 0.0
    a, b = seg[:-lag] - seg[:-lag].mean(), seg[lag:] - seg[lag:].mean()
    denom = float(np.sqrt((a * a).sum() * (b * b).sum()))
    return float((a * b).sum() / denom) if denom > 0 else 0.0


def contact_pulse(t_ms, v) -> PulseReading:
    """A pulse from a contact sensor: at least six evenly spaced beats in a row in the latest 12 s,
    at a human rate, the gaps varying a little (a heart, not a clock), and the wave repeating its
    shape from one beat to the next (noise does not)."""
    if len(t_ms) < 2 or t_ms[-1] - t_ms[0] < 5000:
        return PulseReading(False, "Not enough signal yet")
    beats, wave = _contact_detect(t_ms, v)
    recent = [b for b in beats if b >= t_ms[-1] - CONTACT_WINDOW_MS]
    if len(recent) < CONTACT_MIN_BEATS:
        return PulseReading(False, "Too few beats", beat_times_ms=recent)
    best_start, best_gaps = 0, 0
    i = 0
    while i < len(recent) - 1:
        total, gaps, j = recent[i + 1] - recent[i], 1, i + 1
        while j < len(recent) - 1:
            gap = recent[j + 1] - recent[j]
            if abs(gap - total / gaps) > CONTACT_GAP_TOLERANCE * total / gaps:
                break
            total, gaps, j = total + gap, gaps + 1, j + 1
        if gaps > best_gaps:
            best_start, best_gaps = i, gaps
        i = j if j > i + 1 else i + 1
    run = recent[best_start : best_start + best_gaps + 1]
    if len(run) < CONTACT_MIN_BEATS:
        return PulseReading(False, "No six evenly spaced beats in a row", beat_times_ms=recent)
    intervals = np.diff(run)
    mean_iv = float(np.mean(intervals))
    bpm = 60000.0 / mean_iv
    rmssd = float(np.sqrt(np.mean(np.diff(intervals) ** 2))) if intervals.size > 1 else 0.0
    cv = float(np.std(intervals, ddof=1) / mean_iv) if intervals.size > 1 else 0.0
    r = PulseReading(False, "", bpm, rmssd, cv, _repeat(t_ms, wave, run), run)  # snr carries the likeness
    if not MIN_BPM <= bpm <= MAX_BPM:
        r.reason = "Rate outside the human range"
    elif rmssd < MIN_RMSSD_MS:
        r.reason = "Rhythm too perfect to be a heart"
    elif r.snr < (CONTACT_SHORT_RUN_REPEAT if len(run) <= CONTACT_MIN_BEATS else CONTACT_MIN_REPEAT):
        r.reason = "The wave does not repeat from beat to beat"
    else:
        r.present = True
    return r


def skin_pulse(t_ms, r, g, b) -> tuple[list[float], list[float]]:
    """One pulse signal from the skin's mean red, green and blue (see web/src/signal/skin.ts)."""
    R, G, B = resample(t_ms, r), resample(t_ms, g), resample(t_ms, b)
    n = R.size
    win = int(round(FS * 1.6))
    if n < win:
        return [], []
    out = np.zeros(n)
    overlaps = np.zeros(n)
    for start in range(0, n - win + 1):
        seg = slice(start, start + win)
        rn = R[seg] / (R[seg].mean() or 1.0)
        gn = G[seg] / (G[seg].mean() or 1.0)
        bn = B[seg] / (B[seg].mean() or 1.0)
        s1 = gn - bn
        s2 = gn + bn - 2 * rn
        sd2 = float(np.std(s2, ddof=1))
        alpha = float(np.std(s1, ddof=1)) / sd2 if sd2 > 0 else 0.0
        h = s1 + alpha * s2
        out[seg] += h - h.mean()
        overlaps[seg] += 1
    out /= np.maximum(overlaps, 1)  # the ends are covered by fewer windows than the middle
    times = [float(t_ms[0]) + i * 1000.0 / FS for i in range(n)]
    return times, out.tolist()


def blink_onsets(t_ms, score) -> list[float]:
    """Times at which the eyes start to close."""
    onsets, is_open = [], True
    for t, s in zip(t_ms, score):
        if is_open and s >= BLINK_HIGH:
            onsets.append(t)
            is_open = False
        elif not is_open and s <= BLINK_LOW:
            is_open = True
    return onsets


def latency_after(events_ms, stimulus_ms: float) -> float | None:
    for e in events_ms:
        d = e - stimulus_ms
        if REACTION_MIN_MS <= d <= REACTION_MAX_MS:
            return d
    return None


def gaze_shift(t_ms, gaze_x, stimulus_ms: float, side: str, blink=None) -> tuple[float | None, bool]:
    """(delay, toward): the eyes darting away from where they rested just before the stimulus.

    With `blink` (the eyelid reading of each frame), frames with the eyes closing or closed are
    left out: the tracker cannot see where a shut eye points, and its guess jumps about.
    """
    open_eyes = [True] * len(t_ms) if blink is None else [b < BLINK_LOW for b in blink]
    before = [
        g for t, g, seen in zip(t_ms, gaze_x, open_eyes) if seen and stimulus_ms - GAZE_BASELINE_MS <= t < stimulus_ms
    ]
    if not before:
        return None, False
    rest = float(np.median(before))
    for t, g, seen in zip(t_ms, gaze_x, open_eyes):
        if not seen:
            continue
        d = t - stimulus_ms
        if d < GAZE_MIN_MS:
            continue
        if d > REACTION_MAX_MS:
            break
        moved = (g - rest) * GAZE_SIGN
        if abs(moved) >= GAZE_SHIFT_THRESHOLD:
            return d, (moved > 0 if side == "R" else moved < 0)
    return None, False


def heart_rate_between(beat_times_ms, from_ms: float, to_ms: float) -> float | None:
    """Beats a minute between two moments; None with fewer than 3 beats inside."""
    inside = [b for b in beat_times_ms if from_ms <= b <= to_ms]
    if len(inside) < 3:
        return None
    return 60_000.0 * (len(inside) - 1) / (inside[-1] - inside[0])


# ---- Head pose and face tasks ----------------------------------------------------------------


def head_pose(points, width: float, height: float) -> tuple[float, float, float]:
    """(yaw, pitch, roll) from face-mesh landmarks (objects with .x and .y from 0 to 1), as the browser does.

    yaw: positive when the subject turns toward their own left, about -1 to 1.
    pitch: grows when the subject looks down (nose toward chin), about 0.3 to 0.8.
    roll: degrees, the angle of the line between the outer eye corners.
    """
    edge_a, edge_b, nose = points[FACE_EDGE_A], points[FACE_EDGE_B], points[NOSE_TIP]
    eye_a, eye_b = points[EYE_OUTER_A], points[EYE_OUTER_B]
    eye_y = (eye_a.y + eye_b.y) / 2
    # A subject turning to their own left moves the nose toward the picture's right edge.
    yaw = ((nose.x - edge_a.x) / ((edge_b.x - edge_a.x) or 1e-6) - 0.5) * 2
    pitch = (nose.y - eye_y) / ((points[CHIN].y - eye_y) or 1e-6)
    roll = math.degrees(math.atan2((eye_b.y - eye_a.y) * height, (eye_b.x - eye_a.x) * width))
    return yaw, pitch, roll


def pick_tasks(count: int, random_below) -> list[str]:
    """`count` different tasks, never both left and right; random_below(n) gives 0 to n-1."""
    pool = list(TASK_KINDS)
    picked: list[str] = []
    while len(picked) < count and pool:
        kind = pool.pop(random_below(len(pool)))
        picked.append(kind)
        # Left and right in one run would make the second one easy to guess.
        if kind in ("left", "right"):
            other = "right" if kind == "left" else "left"
            if other in pool:
                pool.remove(other)
    return picked


@dataclass
class PoseFrames:
    """The face as seen, one entry per frame (times in ms)."""

    t: list[float]
    blink: list[float]
    yaw: list[float]
    pitch: list[float]
    roll: list[float]


@dataclass
class TaskResult:
    kind: str
    at_ms: float  # when the instruction appeared
    done: bool
    latency_ms: float | None  # from the instruction to the first sign of following it
    detail: str  # one line for the evidence list


def _rest_before(t, v, at_ms: float) -> float | None:
    """The subject's rest value just before the instruction; None when the face was not seen then."""
    before = [x for tt, x in zip(t, v) if at_ms - TASK_BASELINE_MS <= tt < at_ms]
    return float(np.median(before)) if before else None


def _window_frames(t, at_ms: float) -> list[int]:
    """Indexes of the frames inside the window in which the instruction may be followed."""
    return [i for i, tt in enumerate(t) if TASK_MIN_MS <= tt - at_ms <= TASK_WINDOW_MS]


def judge_task(kind: str, f: PoseFrames, at_ms: float) -> TaskResult:
    """Did the face follow the instruction `kind` shown at `at_ms`? Same rules as judgeTask in the browser."""

    def fail(detail: str) -> TaskResult:
        return TaskResult(kind, at_ms, False, None, detail)

    def done(i: int, verb: str) -> TaskResult:
        d = f.t[i] - at_ms
        return TaskResult(kind, at_ms, True, d, f"{verb} after {round(d)} ms")

    frames = _window_frames(f.t, at_ms)
    if not frames:
        return fail("no face seen")

    if kind == "blink":
        blinks = [b for b in blink_onsets(f.t, f.blink) if TASK_MIN_MS <= b - at_ms <= TASK_WINDOW_MS]
        if len(blinks) >= TASK_BLINKS:
            d = blinks[0] - at_ms
            return TaskResult(kind, at_ms, True, d, f"{len(blinks)} blinks, first after {round(d)} ms")
        return fail("only one blink" if len(blinks) == 1 else "no blink")

    if kind in ("left", "right"):
        rest = _rest_before(f.t, f.yaw, at_ms)
        if rest is None:
            return fail("no face before the instruction")
        # The first clear turn decides: a recording that happens to turn the wrong way fails.
        for i in frames:
            moved = (f.yaw[i] - rest) * HEAD_YAW_SIGN
            if abs(moved) < HEAD_TURN_THRESHOLD:
                continue
            went_left = moved > 0
            return done(i, "turned") if went_left == (kind == "left") else fail("turned the wrong way")
        return fail("head did not turn")

    if kind == "nod":
        rest = _rest_before(f.t, f.pitch, at_ms)
        if rest is None:
            return fail("no face before the instruction")
        # Down past the threshold, then back up most of the way.
        down = None
        for i in frames:
            moved = f.pitch[i] - rest
            if down is None:
                if moved >= NOD_THRESHOLD:
                    down = i
            elif moved <= NOD_THRESHOLD / 2:
                return done(down, "nodded")
        return fail("head did not nod" if down is None else "head went down but did not come back")

    # tilt: either side
    rest = _rest_before(f.t, f.roll, at_ms)
    if rest is None:
        return fail("no face before the instruction")
    for i in frames:
        if abs(f.roll[i] - rest) >= TILT_THRESHOLD_DEG:
            return done(i, "tilted")
    return fail("head did not tilt")


DESPIKE_WIDTH = 7  # samples: 140 ms at 50 a second


class Despiker:
    """The median of the latest DESPIKE_WIDTH readings of the contact pulse sensor.

    On the Pi's USB power the sensor's value dips for one or two readings about eight times a
    second (the Pi's own load, once per camera frame). Every third dip tripped the beat detector,
    which read an even "168 beats a minute" with nobody's pulse in it: 7 of 28 windows in
    fixtures/pi-power-spikes.csv. A median this wide ignores a dip of up to three readings and
    leaves a pulse as it was (83 of 85 windows of real pulses, the same as without it).
    """

    def __init__(self, width: int = DESPIKE_WIDTH):
        self.width = width
        self.recent: list[float] = []

    def add(self, value: float) -> float:
        self.recent.append(value)
        if len(self.recent) > self.width:
            self.recent.pop(0)
        ordered = sorted(self.recent)
        return ordered[len(ordered) // 2]


def stillest_second(t_ms, motion, start_ms: float) -> float | None:
    """The lowest one-second average of the hand unit's turning rate, in degrees a second.

    Seconds are counted from HELD_GRACE_MS after the check starts. None when there is no gyroscope
    or no second held enough readings to judge.
    """
    sums: dict[int, list[float]] = {}
    first = start_ms + HELD_GRACE_MS
    for t, m in zip(t_ms, motion):
        if t < first:
            continue
        second = sums.setdefault(int((t - first) // HELD_SECOND_MS), [0.0, 0.0])
        second[0] += m
        second[1] += 1
    means = [total / count for total, count in sums.values() if count >= HELD_MIN_SAMPLES]
    return min(means) if means else None


def flinch_latency(t_ms, motion, stimulus_ms: float) -> float | None:
    """Delay of a sudden hand movement after the stimulus; None when the hand stayed as it was.

    The movement must be several times larger than the hand's own movement in the second
    before, so a hand that shakes all the time does not count as reacting.
    """
    before = [m for t, m in zip(t_ms, motion) if stimulus_ms - FLINCH_REST_MS <= t < stimulus_ms]
    if not before:
        return None
    threshold = max(FLINCH_MIN_DPS, FLINCH_FACTOR * float(np.mean(before)))
    for t, m in zip(t_ms, motion):
        d = t - stimulus_ms
        if d < REACTION_MIN_MS:
            continue
        if d > REACTION_MAX_MS:
            break
        if m > threshold:
            return d
    return None
