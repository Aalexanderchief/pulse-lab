import { CONFIG } from './config'
import { median } from './filters'

export type Side = 'L' | 'R'

/** Times at which the eyes start to close: the score rises through `high` after being below `low`. */
export function blinkOnsets(t: readonly number[], score: readonly number[]): number[] {
  const onsets: number[] = []
  let open = true
  let reopenAt = 0
  let from = 0
  for (let i = 0; i < t.length; i++) {
    // The resting level: a low percentile of the stretch before, leaving out the last 100 ms.
    while (from < i && t[from] < t[i] - CONFIG.blinkBaselineMs) from++
    const before: number[] = []
    for (let j = from; j < i && t[j] < t[i] - 100; j++) before.push(score[j])
    // Until the resting level is known, only an unmistakable closure counts.
    let rest: number = CONFIG.blinkHigh
    if (before.length >= 5) {
      before.sort((a, b) => a - b)
      rest = before[Math.floor(CONFIG.blinkBaselineQuantile * (before.length - 1))]
    }
    const shut = Math.min(CONFIG.blinkHigh, Math.max(CONFIG.blinkMinPeak, rest + CONFIG.blinkRise))
    if (open && score[i] >= shut) {
      if (onsets.length === 0 || t[i] - onsets[onsets.length - 1] >= CONFIG.blinkRefractoryMs) onsets.push(t[i])
      open = false
      reopenAt = (rest + shut) / 2
    } else if (!open && score[i] <= reopenAt) {
      open = true
    }
  }
  return onsets
}

/**
 * Blinks from each eye's own score when the tracker gives them, merged: one eye's high resting level
 * cannot hide the other eye's closing (about 15% more blinks found in a #/pupil recording, every one
 * confirmed by both pupils vanishing). Falls back to the combined score for older recordings.
 */
export function blinkOnsetsEyes(
  t: readonly number[],
  combined: readonly number[],
  right?: readonly number[],
  left?: readonly number[],
): number[] {
  if (!right || !left || right.length !== t.length || left.length !== t.length) return blinkOnsets(t, combined)
  const all = [...blinkOnsets(t, right), ...blinkOnsets(t, left)].sort((a, b) => a - b)
  const merged: number[] = []
  for (const at of all) if (merged.length === 0 || at - merged[merged.length - 1] >= CONFIG.blinkRefractoryMs) merged.push(at)
  return merged
}

/**
 * The events outside the given [from, to] windows. Blinks made while "Blink twice" is on screen were
 * asked for: they say nothing about a flash, so they never count as a reaction to one.
 */
export function outside(eventsMs: readonly number[], windows: readonly (readonly [number, number])[]): number[] {
  return eventsMs.filter((e) => !windows.some(([from, to]) => e >= from && e <= to))
}

/** Delay from the stimulus to the first event inside the reaction window; null when none. */
export function latencyAfter(eventsMs: readonly number[], stimulusMs: number): number | null {
  for (const e of eventsMs) {
    const d = e - stimulusMs
    if (d >= CONFIG.reactionMinMs && d <= CONFIG.reactionMaxMs) return d
  }
  return null
}

export interface GazeShift {
  latencyMs: number | null
  /** True when the eyes moved toward the side the stimulus appeared on. */
  toward: boolean
}

/** A glance must hold this many camera frames in a row: one frame alone is tracker noise. */
const GAZE_FRAMES = 2

/**
 * Looks for the eyes darting away from where they rested just before the stimulus.
 * gazeX is positive when the subject looks to the right side of the screen.
 * With `blink` given, frames with closing eyes are ignored: the tracker's gaze is unreliable then.
 */
export function gazeShift(
  t: readonly number[],
  gazeX: readonly number[],
  stimulusMs: number,
  side: Side,
  blink?: readonly number[],
): GazeShift {
  const blinking = (i: number) => blink !== undefined && blink[i] >= CONFIG.blinkMinPeak
  const before: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (t[i] >= stimulusMs - CONFIG.gazeBaselineMs && t[i] < stimulusMs && !blinking(i)) before.push(gazeX[i])
  }
  if (before.length === 0) return { latencyMs: null, toward: false }
  const rest = median(before)
  let run = 0
  let direction = 0
  let startedMs = 0
  for (let i = 0; i < t.length; i++) {
    const d = t[i] - stimulusMs
    if (d < CONFIG.gazeMinMs) continue
    // A glance that began inside the window may be confirmed by the frame just after it.
    if (d > CONFIG.reactionMaxMs && (run === 0 || startedMs > CONFIG.reactionMaxMs)) break
    const moved = (gazeX[i] - rest) * CONFIG.gazeSign
    if (blinking(i) || Math.abs(moved) < CONFIG.gazeShiftThreshold) {
      run = 0
      continue
    }
    if (run === 0 || Math.sign(moved) !== direction) {
      run = 0
      direction = Math.sign(moved)
      startedMs = d
    }
    if (++run >= GAZE_FRAMES && startedMs <= CONFIG.reactionMaxMs) {
      return { latencyMs: startedMs, toward: side === 'R' ? direction > 0 : direction < 0 }
    }
  }
  return { latencyMs: null, toward: false }
}
