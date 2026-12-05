import { quickDecision, type Evidence } from '../../server/protocol'
import { CONFIG } from './config'
import type { PulseReading } from './peaks'
import type { PupilPhases } from './pupil'
import type { Side } from './reactions'
import { TASK_NAME, type TaskResult } from './tasks'

export interface StimulusEvidence {
  atMs: number
  side: Side
  blinkMs: number | null
  gazeMs: number | null
  gazeToward: boolean
  /** Hand flinch seen by the device's gyroscope, or a touch on its pin. */
  deviceMs: number | null
  /** Heart rate after minus before, beats per minute; a bonus, never required. */
  heartRateDelta: number | null
  /** The pupil light reflex: smaller after the flash, then wider again. Null when no pupil was measured. */
  pupil?: PupilPhases | null
  /** The pupil's size around the flash, as a share of its size before: [ms from the flash, share]. */
  pupilCurve?: [number, number][]
  /** How much brighter the face got while the screen was white (0.2 = +20%); null when not measured. */
  flashStrength?: number | null
}

/** The typical flash strength over the flashes, or null when none was measured. */
export function typicalFlashStrength(stimuli: readonly StimulusEvidence[]): number | null {
  const x = stimuli.map((s) => s.flashStrength).filter((v): v is number => v != null && Number.isFinite(v)).sort((a, b) => a - b)
  return x.length ? x[Math.floor((x.length - 1) / 2)] : null
}

/** Smaller once the light went off, and wider again soon after: what only a living eye does. */
export function pupilReacted(s: StimulusEvidence): boolean {
  return !!s.pupil?.after.seen
}

/** Whether any pupil size was measured around this flash. */
export function pupilMeasured(s: StimulusEvidence): boolean {
  return s.pupil?.after.drop != null
}

export interface Verdict {
  pass: boolean
  score: number // 0 to 100
  reactions: number
  reasons: string[]
}

/**
 * The flash covers the whole screen, so the reaction is the pupil's light reflex, a startled blink,
 * or what the device measured. Eye movements are still recorded, but with no side to look toward
 * they prove nothing.
 */
export function reacted(s: StimulusEvidence): boolean {
  return pupilReacted(s) || s.blinkMs !== null || s.deviceMs !== null
}

/** The reason line for the pupil reflex; null when no pupil was measured at any flash. */
export function pupilReason(stimuli: readonly StimulusEvidence[]): string | null {
  const measured = stimuli.filter(pupilMeasured).length
  if (measured === 0) return null
  const seen = stimuli.filter(pupilReacted).length
  if (seen > 0) return `Pupils shrank and widened again after ${seen} of ${stimuli.length} flashes`
  const none = `No pupil reflex after ${stimuli.length === 1 ? 'the flash' : `any of ${stimuli.length} flashes`}`
  const strength = typicalFlashStrength(stimuli)
  if (strength !== null && strength < CONFIG.flashWeakBelow) {
    return `${none}: the flash made your face only ${Math.round(strength * 100)}% brighter, so the screen barely reached your eyes. Turn the screen brightness up, sit closer and keep bright lamps out of your face`
  }
  return none
}

/**
 * What the quick level sends the server: counts only, never a frame or a pulse wave. The server
 * decides from these by the same rule as decide() (quickDecision in server/protocol.ts).
 */
export function quickEvidence(pulse: PulseReading, stimuli: readonly StimulusEvidence[], tasks: readonly TaskResult[] = []): Evidence {
  return {
    pulsePresent: pulse.present,
    bpm: pulse.present ? Math.round(pulse.bpm) : null,
    reactions: stimuli.filter(reacted).length,
    stimulusCount: stimuli.length,
    hrJumps: stimuli.filter((s) => s.heartRateDelta !== null && s.heartRateDelta >= 2).length,
    tasksDone: tasks.filter((t) => t.done).length,
    taskCount: tasks.length,
  }
}

/**
 * The verdict. With face tasks, every task must be followed as well; without them (older callers,
 * the tests) it is pulse plus reactions only. Pass and score come from quickDecision, as on the server.
 */
export function decide(pulse: PulseReading, stimuli: readonly StimulusEvidence[], tasks: readonly TaskResult[] = []): Verdict {
  const evidence = quickEvidence(pulse, stimuli, tasks)
  const { pass, score } = quickDecision(evidence)
  const reasons: string[] = []
  const { reactions, hrJumps: jumps } = evidence

  if (pulse.present) reasons.push(`Pulse found: ${Math.round(pulse.bpm)} beats per minute`)
  else reasons.push(`No pulse: ${pulse.reason.toLowerCase()}`)

  if (reactions >= Math.min(CONFIG.minReactions, stimuli.length)) reasons.push(`Reacted to ${reactions} of ${stimuli.length} stimuli`)
  else reasons.push(`Reacted to only ${reactions} of ${stimuli.length} stimuli`)
  const pupil = pupilReason(stimuli)
  if (pupil) reasons.push(pupil)

  if (jumps > 0) reasons.push(`Heart rate rose after ${jumps} stimul${jumps > 1 ? 'i' : 'us'}`)

  if (tasks.length > 0) {
    const done = evidence.tasksDone
    if (done === tasks.length) reasons.push(`Followed ${done} of ${tasks.length} instructions`)
    else {
      const missed = tasks.filter((t) => !t.done).map((t) => `${TASK_NAME[t.kind].toLowerCase()} (${t.detail})`)
      reasons.push(`Missed ${missed.join(', ')}`)
    }
  }
  return { pass, score, reactions, reasons }
}
