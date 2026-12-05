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

/**
 * Looks for the eyes darting away from where they rested just before the stimulus.
 * gazeX is positive when the subject looks to the right side of the screen.
 */
export function gazeShift(
  t: readonly number[],
  gazeX: readonly number[],
  stimulusMs: number,
  side: Side,
): GazeShift {
  const before: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (t[i] >= stimulusMs - CONFIG.gazeBaselineMs && t[i] < stimulusMs) before.push(gazeX[i])
  }
  if (before.length === 0) return { latencyMs: null, toward: false }
  const rest = median(before)
  for (let i = 0; i < t.length; i++) {
    const d = t[i] - stimulusMs
    if (d < CONFIG.gazeMinMs) continue
    if (d > CONFIG.reactionMaxMs) break
    const moved = (gazeX[i] - rest) * CONFIG.gazeSign
    if (Math.abs(moved) >= CONFIG.gazeShiftThreshold) {
      return { latencyMs: d, toward: side === 'R' ? moved > 0 : moved < 0 }
    }
  }
  return { latencyMs: null, toward: false }
}
