// The pupil light reflex: after a bright flash the pupil shrinks, starting 200 to 500 ms later and
// smallest after about a second. Nobody can do it on purpose, and a recording cannot time it to a
// flash it did not know about. Pure functions: one eye patch in, one size out; sizes over time in,
// one judgement out.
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
  // The disk leaves out its top: the upper lid and lashes reach down over it and are as dark as a pupil.
  const capPx = DISK_CAP * irisRadius
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dx = x - c
      const dy = y - c
      const r = Math.hypot(dx, dy) / irisRadius
      const v = red[y * side + x]
      if (inIrisRing(r, dy, irisRadius, 0.5)) iris.push(v)
      if (r < 0.45 && dy > -capPx) centre.push(v)
      // A pupil is never wider than about two thirds of the iris: further out is iris, lid or lashes.
      if (r < 0.66 && dy > -capPx) disk.push(v)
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
  const radiusPx = radiusFromCutArea(area, capPx)
  const size = radiusPx / irisRadius
  // Never zero (a later division) and never beyond what a pupil can be: something else was measured.
  if (!(size >= 0.12 && size <= 0.68)) return { size: null, radiusPx: 0, contrast, reason: 'the pupil size is not plausible' }
  return { size, radiusPx, contrast, reason: 'ok' }
}

/** How far above the iris centre the pupil disk is looked at, in iris radii. */
const DISK_CAP = 0.35

/**
 * Iris tissue for the reference level: the nasal and temporal arcs of a ring, leaving out the top
 * (upper lid and lashes), the bottom (lower lid) and the outer edge (sclera).
 */
function inIrisRing(r: number, dy: number, irisRadius: number, below: number): boolean {
  return r >= 0.58 && r <= 0.82 && dy > -0.28 * irisRadius && dy < below * irisRadius
}

/** The radius of a circle whose part below a line `capPx` above its centre has this area. */
function radiusFromCutArea(area: number, capPx: number): number {
  const full = Math.sqrt(area / Math.PI)
  if (full <= capPx) return full
  const cutArea = (rho: number) => (rho <= capPx ? Math.PI * rho * rho : Math.PI * rho * rho - (rho * rho * Math.acos(capPx / rho) - capPx * Math.sqrt(rho * rho - capPx * capPx)))
  let lo = full
  let hi = 2 * full
  while (cutArea(hi) < area) hi *= 2
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2
    if (cutArea(mid) < area) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export interface PupilFit extends PupilSize {
  /** Edge points the circle rests on, after outliers were dropped. */
  points: number
  /** How far the points sit from the circle, in patch pixels (root mean square). */
  residualPx: number
  /** Circle centre in patch pixels, for drawing. */
  cx: number
  cy: number
}

const FIT_SPOKES = 48
const FIT_STEP = 0.25 // patch pixels between samples along a spoke

/** Bilinear sample of a square patch; NaN outside it. */
function sampleAt(red: ArrayLike<number>, side: number, x: number, y: number): number {
  if (x < 0 || y < 0 || x > side - 1 || y > side - 1) return NaN
  const x0 = Math.min(side - 2, Math.floor(x))
  const y0 = Math.min(side - 2, Math.floor(y))
  const fx = x - x0
  const fy = y - y0
  const i = y0 * side + x0
  return (red[i] * (1 - fx) + red[i + 1] * fx) * (1 - fy) + (red[i + side] * (1 - fx) + red[i + side + 1] * fx) * fy
}

/** Least-squares circle through points (Kåsa): centre and radius, or null when they are degenerate. */
function fitCircle(xs: number[], ys: number[]): { cx: number; cy: number; r: number } | null {
  const n = xs.length
  if (n < 3) return null
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0
  for (let i = 0; i < n; i++) {
    const x = xs[i]
    const y = ys[i]
    const z = x * x + y * y
    sx += x
    sy += y
    sxx += x * x
    syy += y * y
    sxy += x * y
    sz += z
    sxz += x * z
    syz += y * z
  }
  // Solve [sxx sxy sx; sxy syy sy; sx sy n] [D E F] = -[sxz syz sz] for x² + y² + Dx + Ey + F = 0.
  const a = [
    [sxx, sxy, sx, -sxz],
    [sxy, syy, sy, -syz],
    [sx, sy, n, -sz],
  ]
  for (let col = 0; col < 3; col++) {
    let pivot = col
    for (let row = col + 1; row < 3; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row
    if (Math.abs(a[pivot][col]) < 1e-9) return null
    ;[a[col], a[pivot]] = [a[pivot], a[col]]
    for (let row = 0; row < 3; row++) {
      if (row === col) continue
      const f = a[row][col] / a[col][col]
      for (let k = col; k < 4; k++) a[row][k] -= f * a[col][k]
    }
  }
  const D = a[0][3] / a[0][0]
  const E = a[1][3] / a[1][1]
  const F = a[2][3] / a[2][2]
  const cx = -D / 2
  const cy = -E / 2
  const r2 = cx * cx + cy * cy - F
  return r2 > 0 ? { cx, cy, r: Math.sqrt(r2) } : null
}

/**
 * Measures the pupil by its edge instead of its area: along spokes from the iris centre it finds
 * where dark pupil turns to iris (to a fraction of a pixel), leaves out spokes that meet a
 * reflection near the edge or point up into the lid and lashes, and fits a circle whose centre
 * may move. A reflection in the middle of the pupil (the white screen, in a flash) then changes
 * nothing, where the area measure counts it as smaller.
 */
export function pupilEdgeFit(red: ArrayLike<number>, side: number, irisRadius: number): PupilFit {
  const fail = (reason: string, contrast = 0): PupilFit => ({ size: null, radiusPx: 0, contrast, reason, points: 0, residualPx: 0, cx: 0, cy: 0 })
  const c = (side - 1) / 2
  const iris: number[] = []
  const centre: number[] = []
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dx = x - c
      const dy = y - c
      const r = Math.hypot(dx, dy) / irisRadius
      const v = red[y * side + x]
      if (inIrisRing(r, dy, irisRadius, 0.45)) iris.push(v)
      if (r < 0.45) centre.push(v)
    }
  }
  const irisLevel = percentile(iris, 0.6)
  const darkLevel = percentile(centre, 0.05)
  const contrast = irisLevel - darkLevel
  if (!(contrast >= CONFIG.pupilMinContrast)) return fail('iris and pupil look alike', contrast || 0)
  const mid = darkLevel + 0.5 * contrast
  const glint = irisLevel + 0.5 * contrast

  const xs: number[] = []
  const ys: number[] = []
  const angles: number[] = []
  const from = 0.1 * irisRadius
  const to = 0.68 * irisRadius
  for (let k = 0; k < FIT_SPOKES; k++) {
    const angle = (2 * Math.PI * k) / FIT_SPOKES
    const ux = Math.cos(angle)
    const uy = Math.sin(angle)
    if (uy < -0.75) continue // straight up: the upper lid and lashes
    const r: number[] = []
    const v: number[] = []
    for (let d = from; d <= to; d += FIT_STEP) {
      r.push(d)
      v.push(sampleAt(red, side, c + d * ux, c + d * uy))
    }
    // The first sustained step from dark to light, after some dark, with no reflection near it.
    let sawDark = false
    let edge = NaN
    for (let i = 1; i < v.length - 2; i++) {
      if (!Number.isFinite(v[i])) break
      if (v[i - 1] < mid && v[i - 1] <= glint) sawDark = true
      const rising = v[i - 1] < mid && v[i] >= mid && v[i] <= glint && v[i + 1] >= mid && v[i + 2] >= mid
      if (sawDark && rising) {
        // Nothing brighter than iris within a pixel and a half: a reflection would move the step.
        const near = Math.round(1.5 / FIT_STEP)
        let clean = true
        for (let j = Math.max(0, i - near); j <= Math.min(v.length - 1, i + near); j++) if (v[j] > glint) clean = false
        if (clean) edge = r[i - 1] + ((mid - v[i - 1]) / (v[i] - v[i - 1])) * FIT_STEP
        break
      }
    }
    if (Number.isFinite(edge)) {
      xs.push(c + edge * ux)
      ys.push(c + edge * uy)
      angles.push(angle)
    }
  }
  if (xs.length < 12) return fail('too little of the pupil edge is visible', contrast)

  // Fit, drop the points that sit far off the circle, fit again.
  let keep = xs.map((_, i) => i)
  let circle = fitCircle(xs, ys)
  for (let round = 0; round < 3 && circle; round++) {
    const fit = circle
    const res = keep.map((i) => Math.abs(Math.hypot(xs[i] - fit.cx, ys[i] - fit.cy) - fit.r))
    const spread = 1.4826 * median(res)
    const limit = Math.max(0.75, 3 * spread)
    const next = keep.filter((_, j) => res[j] <= limit)
    if (next.length === keep.length) break
    keep = next
    if (keep.length < 12) return fail('the pupil edge is not round', contrast)
    circle = fitCircle(
      keep.map((i) => xs[i]),
      keep.map((i) => ys[i]),
    )
  }
  if (!circle) return fail('the pupil edge is not round', contrast)
  // The edge must be seen all round, not only on one side. The spokes into the upper lid are never
  // looked at (about 90°), and the lid often hides a little more either side of them.
  const kept = keep.map((i) => angles[i]).sort((a, b) => a - b)
  let gap = 2 * Math.PI - kept[kept.length - 1] + kept[0]
  for (let i = 1; i < kept.length; i++) gap = Math.max(gap, kept[i] - kept[i - 1])
  if (gap > 1.05 * Math.PI) return fail('the pupil edge is seen on one side only', contrast)
  if (Math.hypot(circle.cx - c, circle.cy - c) > 0.25 * irisRadius) return fail('the pupil is off the iris centre', contrast)
  const fit = circle
  const residualPx = Math.sqrt(keep.reduce((sum, i) => sum + (Math.hypot(xs[i] - fit.cx, ys[i] - fit.cy) - fit.r) ** 2, 0) / keep.length)
  const size = fit.r / irisRadius
  // A pupil is between about a sixth and two thirds of the iris; outside that the fit found something else.
  if (size < 0.16 || size > 0.65) return fail('the pupil size is not plausible', contrast)
  return { size, radiusPx: fit.r, contrast, reason: 'ok', points: keep.length, residualPx, cx: fit.cx, cy: fit.cy }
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

export interface PupilPhase {
  seen: boolean
  /** After the light only: surely larger again a second or two later. Null when not measured. */
  recovered?: boolean | null
  /** After the light only: share still smaller a second or two later. */
  lateDrop?: number | null
  /** Share smaller than before the flash (median over the phase); null without enough frames. */
  drop: number | null
  /** How sure the difference is: it divided by its uncertainty (from the jitter before the flash and the frame counts). */
  ratio: number | null
}

export interface PupilPhases {
  /** The size before the flash; null without enough frames. */
  base: number | null
  /** While the screen is white (from 250 ms, when a pupil can first respond, to the end of the flash). */
  lit: PupilPhase
  /** After the screen went dark again: only a real pupil is still smaller then, and widens again soon after. */
  after: PupilPhase
}

/** Judges the two phases of a flash of `flashMs` at `flashAt` apart, by the same rule. */
export function pupilPhases(t: readonly number[], size: readonly number[], flashAt: number, flashMs: number): PupilPhases {
  const spanAt = (from: number, to: number) => {
    const out: { t: number; v: number }[] = []
    for (let i = 0; i < t.length; i++) {
      const d = t[i] - flashAt
      if (d >= from && d < to && Number.isFinite(size[i])) out.push({ t: t[i], v: size[i] })
    }
    return out
  }
  const span = (from: number, to: number) => spanAt(from, to).map((p) => p.v)
  const before = span(-CONFIG.pupilBaselineMs, 0)
  const empty: PupilPhase = { seen: false, drop: null, ratio: null }
  if (before.length < 5) return { base: null, lit: empty, after: empty }
  const base = median(before)
  // Jitter and how much it carries from frame to frame, over a longer stretch than the base. A slow
  // drift (the pupil still widening from the last flash) reads as frames that all carry over, so a
  // dozen frames would count as one: the carry-over is read with the straight-line trend taken out.
  // The jitter keeps the drift in: the base, a median of a drifting stretch, really is that unsure
  // (taken out too, a still pupil on a camera whose noise drifts passed twice as often).
  const quietAt = spanAt(-Math.max(CONFIG.pupilNoiseMs, CONFIG.pupilBaselineMs), 0)
  const quiet = quietAt.map((p) => p.v)
  const level = median(quiet)
  const noise = Math.max(1.4826 * median(quiet.map((v) => Math.abs(v - level))), 0.005)
  const carry = Math.min(MAX_CARRY, carryOver(detrend(quietAt)))
  // A median of n frames wobbles by about 1.25·jitter/√n for independent frames; frames that carry over
  // count as fewer: n·(1 − ρ)/(1 + ρ).
  const frames = (n: number) => Math.max(1, (n * (1 - carry)) / (1 + carry))
  const uncertainty = (n1: number, n2: number) => 1.2533 * noise * Math.sqrt(1 / frames(n1) + 1 / frames(n2))
  const judge = (values: number[]): PupilPhase => {
    if (values.length < 3) return empty
    const m = median(values)
    const drop = 1 - m / base
    const ratio = (base - m) / uncertainty(before.length, values.length)
    return { seen: drop >= CONFIG.pupilPhaseMinDrop && ratio >= CONFIG.pupilPhaseMinRatio, drop, ratio }
  }
  const afterValues = span(flashMs + CONFIG.pupilAfterFromMs, flashMs + CONFIG.pupilAfterToMs)
  const after = judge(afterValues)
  const late = span(flashMs + CONFIG.pupilLateFromMs, flashMs + CONFIG.pupilLateToMs)
  const lateDrop = late.length >= 3 ? 1 - median(late) / base : null
  let recovered: boolean | null = null
  if (lateDrop !== null && after.drop !== null) {
    recovered = ((after.drop - lateDrop) * base) / uncertainty(afterValues.length, late.length) >= CONFIG.pupilRecoverMinRatio
    // Far above the size before the flash is not widening again but something else (a blink's edge,
    // the camera's exposure swinging back): never a recovery. A little above counts only when the
    // pupil was clearly smaller after the light.
    if (lateDrop < -LATE_ARTEFACT) recovered = false
    else if (lateDrop < -LATE_OVERSHOOT && !(after.drop >= 0.05 && lateDrop <= 0.45 * after.drop)) recovered = false
  }
  return {
    base,
    lit: judge(span(CONFIG.pupilFromMs, Math.max(CONFIG.pupilFromMs + 100, flashMs + 100))),
    after: { ...after, seen: after.seen && recovered === true, recovered, lateDrop },
  }
}

/** Noise that carries over more than this is taken as this: beyond it one drift decides the count. */
const MAX_CARRY = 0.75
/** Late sizes this share above the size before the flash count as recovery only after a clear drop. */
const LATE_OVERSHOOT = 0.08
/** Late sizes this share above it are an artefact whatever came before. */
const LATE_ARTEFACT = 0.1

/** The values minus their straight-line trend over time. */
export function detrend(points: readonly { t: number; v: number }[]): number[] {
  const n = points.length
  if (n < 3) return points.map((p) => p.v)
  let mt = 0
  let mv = 0
  for (const p of points) {
    mt += p.t / n
    mv += p.v / n
  }
  let num = 0
  let den = 0
  for (const p of points) {
    num += (p.t - mt) * (p.v - mv)
    den += (p.t - mt) ** 2
  }
  const slope = den > 0 ? num / den : 0
  // Keeps the level: only the slope is taken out.
  return points.map((p) => p.v - slope * (p.t - mt))
}

/** How much each value carries over to the next (lag-1 autocorrelation), from 0 to 0.9. */
export function carryOver(values: readonly number[]): number {
  if (values.length < 6) return 0
  const m = values.reduce((a, b) => a + b, 0) / values.length
  let num = 0
  let den = 0
  for (let i = 0; i < values.length; i++) {
    const d = values[i] - m
    den += d * d
    if (i > 0) num += d * (values[i - 1] - m)
  }
  return den > 0 ? Math.min(0.9, Math.max(0, num / den)) : 0
}

/**
 * An eye more closed than this has its lid over the pupil: not measured. Hooded eyes rest at 0.3-0.4,
 * so the cap is high; a squint above an eye's own resting level is caught by the caller (session eyeClosing).
 */
const PUPIL_BLINK_MAX = 0.5

/** One eye's pupil size: the edge fit when it holds, else the area measure; NaN when neither can. */
export function eyePupilSize(patch: { red: ArrayLike<number>; irisRadius: number } | null, side: number, blink = 0): number {
  if (!patch || blink >= PUPIL_BLINK_MAX) return NaN
  const fit = pupilEdgeFit(patch.red, side, patch.irisRadius)
  if (fit.size !== null && fit.residualPx <= 1.2) return fit.size
  const area = pupilSize(patch.red, side, patch.irisRadius).size
  return area ?? NaN
}

/**
 * One frame's pupil size: the mean of the eyes that could be measured, NaN when neither could.
 * `blinkEyes` holds each eye's closure (same order as `patches`); a closing eye is left out.
 */
export function framePupilSize(
  patches: readonly ({ red: ArrayLike<number>; irisRadius: number } | null)[],
  side: number,
  blinkEyes?: readonly [number, number],
): number {
  let sum = 0
  let n = 0
  patches.forEach((p, i) => {
    const size = eyePupilSize(p, side, blinkEyes?.[i] ?? 0)
    if (Number.isFinite(size)) {
      sum += size
      n++
    }
  })
  return n > 0 ? sum / n : NaN
}

/** How long after a flash its reactions can still change: the pupil's widening again is the last. */
export const REACTION_WINDOW_MS = Math.max(CONFIG.reactionMaxMs, CONFIG.flashMs + CONFIG.pupilLateToMs)

/**
 * How much brighter the face got while the screen was white: the median skin brightness from 150 ms
 * after the flash began (the camera's own delay) to its end, against the half second before. A weak
 * flash (a dim screen, eyes turned away, a lamp nearby) gives a weak reflex. With the camera on
 * automatic exposure it also turns its own brightness down, so this reads low; held still, it is exact.
 */
export function flashStrength(t: readonly number[], skin: readonly number[], at: number, ms: number): number {
  const before: number[] = []
  const lit: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(skin[i])) continue
    const d = t[i] - at
    if (d >= -CONFIG.pupilBaselineMs && d < 0) before.push(skin[i])
    else if (d >= 150 && d < ms) lit.push(skin[i])
  }
  if (before.length < 5 || lit.length < 3) return NaN
  return median(lit) / median(before) - 1
}
