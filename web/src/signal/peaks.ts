import { CONFIG } from './config'
import { bandpass, mean, resample, std } from './filters'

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
}

export function intervalStats(beatTimesMs: readonly number[]): IntervalStats {
  const intervals: number[] = []
  for (let i = 1; i < beatTimesMs.length; i++) intervals.push(beatTimesMs[i] - beatTimesMs[i - 1])
  if (intervals.length === 0) return { beats: beatTimesMs.length, bpm: 0, rmssdMs: 0, cv: 0 }
  const m = mean(intervals)
  let sq = 0
  for (let i = 1; i < intervals.length; i++) sq += (intervals[i] - intervals[i - 1]) ** 2
  return {
    beats: beatTimesMs.length,
    bpm: m > 0 ? 60_000 / m : 0,
    rmssdMs: intervals.length > 1 ? Math.sqrt(sq / (intervals.length - 1)) : 0,
    cv: m > 0 ? std(intervals) / m : 0,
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
  const step = 0.02
  const freqs: number[] = []
  const power: number[] = []
  for (let hz = lowHz; hz <= highHz + 1e-9; hz += step) {
    freqs.push(hz)
    power.push(powerAt(x, fs, hz))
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
  const even = resample(t, v, fs)
  const wave = bandpass(even, fs, CONFIG.bandLowHz, CONFIG.bandHighHz)
  const startMs = t[0]
  const beatTimesMs = findPeaks(wave, fs).map((i) => startMs + (i * 1000) / fs)
  const stats = intervalStats(beatTimesMs)
  const spec = spectrum(wave, fs, CONFIG.bandLowHz, CONFIG.bandHighHz)
  const base = { bpm: stats.bpm, rmssdMs: stats.rmssdMs, cv: stats.cv, snr: spec.snr, beatTimesMs, wave, startMs }

  const fail = (reason: string): PulseReading => ({ ...base, present: false, reason })
  if (std(even) === 0) return fail('The signal is flat')
  if (spec.snr < CONFIG.minSnr) return fail('No steady rhythm in the signal')
  if (stats.beats < CONFIG.minBeats) return fail('Too few beats')
  if (stats.bpm < CONFIG.minBpm || stats.bpm > CONFIG.maxBpm) return fail('Rate outside the human range')
  if (Math.abs(stats.bpm - spec.peakHz * 60) > CONFIG.maxBpmDisagreement * stats.bpm) {
    return fail('Beats and rhythm disagree')
  }
  if (stats.cv > CONFIG.maxIntervalCv) return fail('Beat intervals too irregular')
  if (stats.rmssdMs < CONFIG.minRmssdMs) return fail('Rhythm too perfect to be a heart')
  return { ...base, present: true, reason: '' }
}

/**
 * A quick guess at the heart rate, for the display only: the strongest rhythm in the latest 8 s of an
 * already filtered wave. It asks far less than a pulse reading does (no count of beats, no test of how
 * even they are), so it appears within a few seconds and can be wrong. Never used in a verdict.
 * 0 when there is under 3 s of wave, when the wave is flat, or when no rhythm stands out at all.
 */
export function roughBpm(wave: readonly number[], fs: number = CONFIG.sampleRateHz): number {
  if (wave.length < 3 * fs) return 0
  const recent = wave.slice(-8 * fs)
  if (std(recent) === 0) return 0
  const spec = spectrum(recent, fs, 0.75, CONFIG.bandHighHz)
  return spec.snr >= ROUGH_MIN_SNR ? Math.round(spec.peakHz * 60) : 0
}

/** Half of what a pulse reading asks (CONFIG.minSnr). */
const ROUGH_MIN_SNR = 0.2

/** Mean heart rate from the beats that fall inside [fromMs, toMs]; null with fewer than 3 beats. */
export function heartRateBetween(beatTimesMs: readonly number[], fromMs: number, toMs: number): number | null {
  const inside = beatTimesMs.filter((b) => b >= fromMs && b <= toMs)
  if (inside.length < 3) return null
  return (60_000 * (inside.length - 1)) / (inside[inside.length - 1] - inside[0])
}
