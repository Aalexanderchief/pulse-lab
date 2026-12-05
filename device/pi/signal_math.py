"""The device's own copy of the maths in web/src/signal/.

The thresholds must stay in step with web/src/signal/config.ts: the browser and the device
have to agree on what a pulse and a reaction are.
"""

from __future__ import annotations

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

# Hand flinch on the gyroscope, in degrees a second (the same numbers as the ESP32 firmware).
FLINCH_MIN_DPS = 6.0
FLINCH_FACTOR = 4.0
FLINCH_REST_MS = 1000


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


def gaze_shift(t_ms, gaze_x, stimulus_ms: float, side: str) -> tuple[float | None, bool]:
    """(delay, toward): the eyes darting away from where they rested just before the stimulus."""
    before = [g for t, g in zip(t_ms, gaze_x) if stimulus_ms - GAZE_BASELINE_MS <= t < stimulus_ms]
    if not before:
        return None, False
    rest = float(np.median(before))
    for t, g in zip(t_ms, gaze_x):
        d = t - stimulus_ms
        if d < GAZE_MIN_MS:
            continue
        if d > REACTION_MAX_MS:
            break
        moved = (g - rest) * GAZE_SIGN
        if abs(moved) >= GAZE_SHIFT_THRESHOLD:
            return d, (moved > 0 if side == "R" else moved < 0)
    return None, False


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
