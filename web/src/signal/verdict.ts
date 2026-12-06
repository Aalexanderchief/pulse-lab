import { quickDecision, type AxesSummary, type AxisState, type Evidence, type Level } from '../../server/protocol'
import { CONFIG } from './config'
import type { PulseReading } from './peaks'
import type { PupilPhases } from './pupil'
import type { Side } from './reactions'
import { TASK_NAME, type TaskResult } from './tasks'

export type { AxesSummary, AxisState, Level } from '../../server/protocol'
export { quorum } from '../../server/protocol'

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
  /** Whether this laptop saw the face around the flash; false when only a device watched. */
  eyesWatched?: boolean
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
  level: Level
  pass: boolean
  score: number // 0 to 100
  reactions: number
  /** The three kinds of evidence, each with one line for the screen. */
  axes: AxesSummary
  reasons: string[]
}

export interface DecideOptions {
  level?: Level
  /** The device's own proof of a body (finger contact, a hand holding it); "na" with no device. */
  physical?: Exclude<AxisState, 'warn'>
  physicalNote?: string
  /** False when pulse was intentionally not measured (e.g. camera rPPG disabled). */
  pulseMeasured?: boolean
}

/**
 * The flash covers the whole screen, so the primary camera reaction is the pupil's light reflex
 * (smaller after the flash, then wider again). A startled blink only acts as a fallback when the
 * camera could not measure the pupil on that flash; if the pupil was measured and did not react,
 * a blink cannot override it. Hardware device reactions always count.
 */
export function reacted(s: StimulusEvidence): boolean {
  if (s.deviceMs !== null) return true
  if (pupilMeasured(s)) return pupilReacted(s)
  return s.blinkMs !== null
}

/** Short label for one flash's pupil reflex, used in evidence panels. */
export function pupilSummary(s: StimulusEvidence): string {
  if (!pupilMeasured(s)) return 'pupil not measured'
  const after = s.pupil!.after
  const pct = `${Math.round(Math.abs(after.drop!) * 100)}%`
  if (pupilReacted(s)) return `pupil −${pct}, recovered`
  if (after.drop! >= CONFIG.pupilPhaseMinDrop && after.recovered === false) return `pupil −${pct}, stayed small`
  return after.drop! > 0 ? `pupil −${pct} (too small)` : 'no pupil shrink'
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
export function quickEvidence(
  pulse: PulseReading,
  stimuli: readonly StimulusEvidence[],
  tasks: readonly TaskResult[] = [],
  pulseMeasured = true,
): Evidence {
  if (!pulseMeasured) {
    return {
      pulseMeasured: false,
      pulsePresent: false,
      bpm: null,
      rhythm: 'none',
      reactions: stimuli.filter(reacted).length,
      stimulusCount: stimuli.length,
      hrJumps: 0,
      tasksDone: tasks.filter((t) => t.done).length,
      taskCount: tasks.length,
    }
  }
  return {
    pulsePresent: pulse.present,
    // An even rhythm still has a rate: the server counts it as a warning, not as no pulse at all.
    bpm: pulse.present || pulse.rhythm === 'regular' ? Math.round(pulse.bpm) : null,
    rhythm: pulse.rhythm,
    reactions: stimuli.filter(reacted).length,
    stimulusCount: stimuli.length,
    hrJumps: stimuli.filter((s) => s.heartRateDelta !== null && s.heartRateDelta >= 2).length,
    tasksDone: tasks.filter((t) => t.done).length,
    taskCount: tasks.length,
  }
}

/**
 * The verdict. With face tasks, every task must be followed as well; without them (older callers,
 * the tests, the fast level) it is pulse plus reactions only. Pass, score and axes come from
 * quickDecision, as on the server: fast needs the reflex alone, quick and strong two passing axes
 * (or reflex + face tasks when camera pulse is disabled).
 */
export function decide(
  pulse: PulseReading,
  stimuli: readonly StimulusEvidence[],
  tasks: readonly TaskResult[] = [],
  options: DecideOptions = {},
): Verdict {
  const level = options.level ?? 'quick'
  const physical = options.physical ?? 'na'
  const pulseMeasured = options.pulseMeasured ?? true
  const evidence = quickEvidence(pulse, stimuli, tasks, pulseMeasured)
  const { pass, score, axes } = quickDecision(evidence, level, physical)
  const reasons: string[] = []
  const { reactions, hrJumps: jumps } = evidence
  const bpm = Math.round(pulse.bpm)

  if (axes.cardio === 'pass') reasons.push(`Pulse found: ${bpm} beats per minute`)
  else if (axes.cardio === 'warn') reasons.push(`Heartbeat too regular (${bpm} beats per minute): a pacemaker, or a generated signal`)
  else if (axes.cardio !== 'na') {
    if (pulse.present) reasons.push(`Pulse of ${bpm} beats per minute is outside a human range`)
    else reasons.push(`No pulse: ${pulse.reason.toLowerCase()}`)
  }

  const pupil = pupilReason(stimuli)
  if (pupil) reasons.push(pupil)
  if (reactions >= Math.min(CONFIG.minReactions, stimuli.length)) reasons.push(`Reacted to ${reactions} of ${stimuli.length} stimuli`)
  else reasons.push(`Reacted to only ${reactions} of ${stimuli.length} stimuli`)

  if (jumps > 0) reasons.push(`Heart rate rose after ${jumps} stimul${jumps > 1 ? 'i' : 'us'}`)

  if (tasks.length > 0) {
    const done = evidence.tasksDone
    if (done === tasks.length) reasons.push(`Followed ${done} of ${tasks.length} instructions`)
    else {
      const missed = tasks.filter((t) => !t.done).map((t) => `${TASK_NAME[t.kind].toLowerCase()} (${t.detail})`)
      reasons.push(`Missed ${missed.join(', ')}`)
    }
  }
  const physicalNote =
    options.physicalNote ??
    (physical === 'pass' ? 'The device felt a living body' : physical === 'fail' ? 'The device felt no living body' : 'No device attached')
  if (physical === 'pass') reasons.push(`Body confirmed: ${physicalNote}`)
  else if (physical === 'fail') reasons.push(`No body: ${physicalNote}`)

  const cardioNote =
    axes.cardio === 'na'
      ? 'Camera pulse disabled'
      : axes.cardio === 'pass'
        ? `${bpm} BPM, a living rhythm${jumps > 0 ? ', rose after a flash' : ''}`
        : axes.cardio === 'warn'
          ? `${bpm} BPM, too regular (pacemaker or generated)`
          : pulse.reason || 'No pulse'
  const pupilMeasuredCount = stimuli.filter(pupilMeasured).length
  const pupilSeenCount = stimuli.filter(pupilReacted).length
  const reflexNote =
    pupilMeasuredCount > 0
      ? `Pupil reflex on ${pupilSeenCount} of ${stimuli.length} flashes`
      : `${reactions} of ${stimuli.length} flashes got a reaction (blink fallback)`
  axes.notes = { cardio: cardioNote, reflex: reflexNote, physical: physicalNote }
  return { level, pass, score, reactions, axes, reasons }
}
