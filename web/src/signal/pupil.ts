// The pupil light reflex: after a bright flash the pupil shrinks, starting 200 to 500 ms later and
// smallest after about a second. Nobody can do it on purpose, and a recording cannot time it to a
// flash it did not know about. Pure functions: one eye patch in, one size out; sizes over time in,
// one judgement out. Experiment only: the verdict does not use it yet.
import { CONFIG } from './config'
import { median } from './filters'

export interface PupilSize {
  /** Pupil radius / iris radius, about 0.2 (bright light) to 0.6 (dark room); null when not measurable. */
  size: number | null
  /** Pupil radius in patch pixels, for drawing. */
  radiusPx: number
  /** Red-channel levels between iris and pupil. */
  contrast: number
  reason: string
}

function percentile(values: number[], q: number): number {
  if (values.length === 0) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]
}

/**
 * Measures the pupil in a square eye patch centred on the iris (`red`: row by row, `side` square).
 * Area-based and soft-edged, so a change smaller than one pixel still moves the number.
 */
export function pupilSize(red: ArrayLike<number>, side: number, irisRadius: number): PupilSize {
  const c = (side - 1) / 2
  const iris: number[] = []
  const centre: number[] = []
  const disk: number[] = []
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dx = x - c
      const dy = y - c
      const r = Math.hypot(dx, dy) / irisRadius
      const v = red[y * side + x]
      // Iris tissue: a ring, leaving out the top, where the upper lid and lashes often cover it.
      if (r >= 0.65 && r <= 0.9 && dy > -0.3 * irisRadius) iris.push(v)
      if (r < 0.45) centre.push(v)
      // A pupil is never wider than about two thirds of the iris: further out is iris, lid or lashes.
      if (r < 0.62) disk.push(v)
    }
  }
  const irisLevel = percentile(iris, 0.6)
  const darkLevel = percentile(centre, 0.05)
  const contrast = irisLevel - darkLevel
  if (!(contrast >= CONFIG.pupilMinContrast)) return { size: null, radiusPx: 0, contrast: contrast || 0, reason: 'iris and pupil look alike' }

  // Darker than three quarters of the way down counts fully, lighter than a quarter not at all.
  const hi = darkLevel + 0.75 * contrast
  const lo = darkLevel + 0.25 * contrast
  const glint = irisLevel + 0.5 * contrast // the reflection of the screen or a lamp on the cornea
  let dark = 0
  let seen = 0
  for (const v of disk) {
    if (v > glint) continue
    seen++
    dark += Math.min(1, Math.max(0, (hi - v) / (hi - lo)))
  }
  if (seen < disk.length / 2) return { size: null, radiusPx: 0, contrast, reason: 'a reflection covers the pupil' }
  // A reflection hides what is under it: assume it covers pupil and iris alike.
  const area = (dark * disk.length) / seen
  const radiusPx = Math.sqrt(area / Math.PI)
  return { size: radiusPx / irisRadius, radiusPx, contrast, reason: 'ok' }
}

export interface PupilResponse {
  seen: boolean
  /** Share the pupil shrank by, from before the flash to its smallest. */
  drop: number | null
  /** From the flash to the clear start of the shrinking. */
  onsetMs: number | null
  /** From the flash to the smallest size. */
  minAtMs: number | null
  /** The drop divided by the jitter before the flash. */
  snr: number | null
  /** Size before the flash. */
  base: number | null
  reason: string
}

const none = (reason: string, partial: Partial<PupilResponse> = {}): PupilResponse => ({
  seen: false,
  drop: null,
  onsetMs: null,
  minAtMs: null,
  snr: null,
  base: null,
  reason,
  ...partial,
})

/** Judges the reflex to a flash at `flashAt`. `size` holds NaN for frames that could not be measured (a blink). */
export function pupilResponse(t: readonly number[], size: readonly number[], flashAt: number): PupilResponse {
  const before: number[] = []
  const after: { t: number; v: number }[] = []
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(size[i])) continue
    const d = t[i] - flashAt
    if (d >= -CONFIG.pupilBaselineMs && d < 0) before.push(size[i])
    else if (d >= 100 && d <= CONFIG.pupilToMs) after.push({ t: t[i], v: size[i] })
  }
  if (before.length < 5) return none('eyes not measured before the flash')
  if (after.length < 5) return none('eyes not measured after the flash')

  const base = median(before)
  const noise = Math.max(1.4826 * median(before.map((v) => Math.abs(v - base))), 0.005)
  // A running median of three frames takes out single-frame spikes.
  const smooth = after.map((p, i) => ({ t: p.t, v: median(after.slice(Math.max(0, i - 1), i + 2).map((q) => q.v)) }))

  let min: { t: number; v: number } | null = null
  for (const p of smooth) if (p.t - flashAt >= CONFIG.pupilFromMs && (!min || p.v < min.v)) min = p
  if (!min) return none('eyes not measured after the flash')

  const drop = 1 - min.v / base
  const snr = (base - min.v) / noise
  const minAtMs = min.t - flashAt
  // The start: the first moment a third of the way down to the smallest size.
  const onset = base > min.v ? smooth.find((p) => p.v <= base - 0.3 * (base - min.v)) : undefined
  const onsetMs = onset ? onset.t - flashAt : null
  const partial = { drop, snr, minAtMs, onsetMs, base }

  if (drop < CONFIG.pupilMinDrop) return none(drop <= 0 ? 'the pupil did not shrink' : `shrank only ${Math.round(drop * 100)}%`, partial)
  if (snr < CONFIG.pupilMinSnr) return none('too much jitter to be sure', partial)
  if (onsetMs === null || onsetMs < CONFIG.pupilOnsetMinMs || onsetMs > CONFIG.pupilOnsetMaxMs) {
    return none(`started shrinking at the wrong moment (${onsetMs === null ? '?' : Math.round(onsetMs)} ms)`, partial)
  }
  return { seen: true, ...partial, reason: `shrank ${Math.round(drop * 100)}%, from ${Math.round(onsetMs)} ms` }
}
