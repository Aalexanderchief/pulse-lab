import { CONFIG } from './config'
import { median } from './filters'

export type Side = 'L' | 'R'

/** Times at which the eyes start to close: the score rises through `high` after being below `low`. */
export function blinkOnsets(t: readonly number[], score: readonly number[]): number[] {
  const onsets: number[] = []
  let open = true
  for (let i = 0; i < t.length; i++) {
    if (open && score[i] >= CONFIG.blinkHigh) {
      onsets.push(t[i])
      open = false
    } else if (!open && score[i] <= CONFIG.blinkLow) {
      open = true
    }
  }
  return onsets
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
  const blinking = (i: number) => blink !== undefined && blink[i] >= CONFIG.blinkLow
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
