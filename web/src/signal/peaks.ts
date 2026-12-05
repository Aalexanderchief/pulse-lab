import { CONFIG } from './config'
import { bandpass, isEvenlySampled, mean, median, resample, std } from './filters'

/** Peak positions as fractional sample indices (parabolic fit around each local maximum). */
export function findPeaks(x: readonly number[], fs: number, minDistanceS = 0.33): number[] {
  const floor = 0.3 * std(x)
  const minGap = minDistanceS * fs
  const kept: { at: number; height: number }[] = []
  for (let i = 1; i < x.length - 1; i++) {
    if (!(x[i] > x[i - 1] && x[i] >= x[i + 1] && x[i] > floor)) continue
    const denom = x[i - 1] - 2 * x[i] + x[i + 1]
    const shift = denom !== 0 ? (0.5 * (x[i - 1] - x[i + 1])) / denom : 0
    const peak = { at: i + Math.max(-0.5, Math.min(0.5, shift)), height: x[i] }
    const last = kept[kept.length - 1]
    if (last && peak.at - last.at < minGap) {
      if (peak.height > last.height) kept[kept.length - 1] = peak
    } else {
      kept.push(peak)
    }
  }
  return kept.map((p) => p.at)
}

export interface IntervalStats {
  beats: number
  bpm: number
  /** Root mean square of successive interval differences, in ms: how much the rhythm breathes. */
  rmssdMs: number
  /** Standard deviation of the intervals over their mean. */
  cv: number
  /** Share of intervals set aside as missed or doubled beats, 0 to 1. */
  outlierShare: number
}

/** An interval far from the median is a missed or an invented beat, not the heart's rhythm. */
const SHORTEST_OF_MEDIAN = 0.55
const LONGEST_OF_MEDIAN = 1.6
/** More set-aside intervals than this and the "beats" are noise. */
const MAX_OUTLIER_SHARE = 0.25
/**
 * With the Hann window, noise often clears CONFIG.minSnr on its own, but rarely with even beats
 * as well: the share of power in the rhythm minus the spread of the intervals separates the two.
 * A trade: higher loses noisy but real faces in short windows, lower reads a pulse into noise.
 * At 0.35 about 2 to 4% of 5.6 and 7 s noise and flicker recordings still pass.
 * Measured on synthetic recordings only; check against real faces when tuning.
 */
const MIN_SNR_OVER_SPREAD = 0.35

function beatIntervals(beatTimesMs: readonly number[]): { all: number[]; good: boolean[]; kept: number[] } {
  const all: number[] = []
  for (let i = 1; i < beatTimesMs.length; i++) all.push(beatTimesMs[i] - beatTimesMs[i - 1])
  const med = median(all)
  const good = all.map((x) => x >= SHORTEST_OF_MEDIAN * med && x <= LONGEST_OF_MEDIAN * med)
  return { all, good, kept: all.filter((_, i) => good[i]) }
}

export function intervalStats(beatTimesMs: readonly number[]): IntervalStats {
  const { all, good, kept } = beatIntervals(beatTimesMs)
  const beats = beatTimesMs.length
  if (kept.length === 0) return { beats, bpm: 0, rmssdMs: 0, cv: 0, outlierShare: all.length ? 1 : 0 }
  const m = mean(kept)
  let sq = 0
  let pairs = 0
  // Only neighbours are compared: never across an interval that was set aside.
  for (let i = 1; i < all.length; i++) {
    if (!good[i] || !good[i - 1]) continue
    sq += (all[i] - all[i - 1]) ** 2
    pairs++
  }
  return {
    beats,
    bpm: m > 0 ? 60_000 / m : 0,
    rmssdMs: pairs > 0 ? Math.sqrt(sq / pairs) : 0,
    cv: m > 0 ? std(kept) / m : 0,
    outlierShare: 1 - kept.length / all.length,
  }
}

/** Power of one frequency in the series (a single-bin Fourier transform). */
function powerAt(x: readonly number[], fs: number, hz: number): number {
  let re = 0
  let im = 0
  const w = (2 * Math.PI * hz) / fs
  for (let i = 0; i < x.length; i++) {
    re += x[i] * Math.cos(w * i)
    im -= x[i] * Math.sin(w * i)
  }
  return (re * re + im * im) / (x.length * x.length)
}

export interface Spectrum {
  peakHz: number
  /** Share of the band's power near the peak and its second harmonic, 0 to 1. */
  snr: number
}

export function spectrum(x: readonly number[], fs: number, lowHz: number, highHz: number): Spectrum {
  // Hann window: without it a strong rhythm leaks across the band and hides how steady it is.
  const m = mean(x)
  const windowed = x.map((v, i) => (v - m) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, x.length - 1))))
  const step = 0.02
  const freqs: number[] = []
  const power: number[] = []
  for (let hz = lowHz; hz <= highHz + 1e-9; hz += step) {
    freqs.push(hz)
    power.push(powerAt(windowed, fs, hz))
  }
  let best = 0
  for (let i = 1; i < power.length; i++) if (power[i] > power[best]) best = i
  const peakHz = freqs[best]
  let near = 0
  let total = 0
  for (let i = 0; i < power.length; i++) {
    total += power[i]
    const hz = freqs[i]
    if (Math.abs(hz - peakHz) <= 0.15 || Math.abs(hz - 2 * peakHz) <= 0.15) near += power[i]
  }
  return { peakHz, snr: total > 0 ? near / total : 0 }
}

export interface PulseReading {
  present: boolean
  /** Why it is not present, in plain words; empty when present. */
  reason: string
  /** Distinguishes natural variable HRV from flat synthetic/pacemaker rhythm. */
  rhythm: 'variable' | 'regular' | 'none'
  bpm: number
  rmssdMs: number
  cv: number
  snr: number
  /** Beat times in the same clock as the input times (ms). */
  beatTimesMs: number[]
  /** The filtered wave, one value per 1000/sampleRateHz ms from startMs, for drawing. */
  wave: number[]
  startMs: number
}

const EMPTY: PulseReading = {
  present: false,
  reason: 'Not enough signal yet',
  rhythm: 'none',
  bpm: 0,
  rmssdMs: 0,
  cv: 0,
  snr: 0,
  beatTimesMs: [],
  wave: [],
  startMs: 0,
}

/** Reads a pulse from raw brightness samples (times in ms, any sampling rhythm). */
export function analysePulse(t: readonly number[], v: readonly number[]): PulseReading {
  const fs = CONFIG.sampleRateHz
  if (t.length < 2 || t[t.length - 1] - t[0] < 5_000) return EMPTY
  const even = isEvenlySampled(t, fs) ? [...v] : resample(t, v, fs)
  const wave = bandpass(even, fs, CONFIG.bandLowHz, CONFIG.bandHighHz)
  const startMs = t[0]
  const beatTimesMs = findPeaks(wave, fs).map((i) => startMs + (i * 1000) / fs)
  const stats = intervalStats(beatTimesMs)
  // The filter bends the first and last beat, enough to make a perfectly paced rhythm look alive.
  const rmssdMs = intervalStats(beatTimesMs.slice(1, -1)).rmssdMs
  const spec = spectrum(wave, fs, CONFIG.bandLowHz, CONFIG.bandHighHz)
  const base = { bpm: stats.bpm, rmssdMs, cv: stats.cv, snr: spec.snr, beatTimesMs, wave, startMs }

  const fail = (reason: string, rhythm: PulseReading['rhythm'] = 'none'): PulseReading => ({
    ...base,
    present: false,
    reason,
    rhythm,
  })
  if (std(even) === 0) return fail('The signal is flat')
  if (spec.snr < CONFIG.minSnr) return fail('No steady rhythm in the signal')
  if (stats.beats < CONFIG.minBeats) return fail('Too few beats')
  if (stats.bpm < CONFIG.minBpm || stats.bpm > CONFIG.maxBpm) return fail('Rate outside the human range')
  if (Math.abs(stats.bpm - spec.peakHz * 60) > CONFIG.maxBpmDisagreement * stats.bpm) {
    return fail('Beats and rhythm disagree')
  }
  if (stats.outlierShare > MAX_OUTLIER_SHARE || stats.cv > CONFIG.maxIntervalCv) {
    return fail('Beat intervals too irregular')
  }
  if (spec.snr - stats.cv < MIN_SNR_OVER_SPREAD) return fail('No steady rhythm in the signal')
  if (rmssdMs < CONFIG.minRmssdMs) return fail('Rhythm too perfect to be a heart', 'regular')
  return { ...base, present: true, reason: '', rhythm: 'variable' }
}

/** Mean heart rate from the beats that fall inside [fromMs, toMs]; null with fewer than 3 beats. */
export function heartRateBetween(beatTimesMs: readonly number[], fromMs: number, toMs: number): number | null {
  const inside = beatTimesMs.filter((b) => b >= fromMs && b <= toMs)
  if (inside.length < 3) return null
  const { kept } = beatIntervals(inside)
  return kept.length >= 2 ? 60_000 / mean(kept) : null
}
