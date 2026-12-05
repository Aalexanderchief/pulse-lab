import type { AxesSummary, AxisState, Level } from '../../server/protocol'
import { CONFIG } from './config'
import type { PulseReading } from './peaks'
import type { Side } from './reactions'

export type { AxesSummary, AxisState, Level } from '../../server/protocol'

export interface StimulusEvidence {
  atMs: number
  side: Side
  blinkMs: number | null
  gazeMs: number | null
  gazeToward: boolean
  /** Hand flinch seen by the device's gyroscope, IR pupil response, or a touch on its pin. */
  deviceMs: number | null
  /** Heart rate after minus before, beats per minute; contributes to stimulus-locked coupling. */
  heartRateDelta: number | null
}

export interface Verdict {
  level: Level
  pass: boolean
  score: number // 0 to 100
  reactions: number
  axes: AxesSummary
  reasons: string[]
}

export interface DecideOptions {
  level?: Level
  /** Physicality axis result from hardware (IR anti-screen / live micro-motion); 'na' in browser-only modes. */
  physical?: Exclude<AxisState, 'warn'>
  physicalNote?: string
}

export function reacted(s: StimulusEvidence): boolean {
  return s.blinkMs !== null || (s.gazeMs !== null && s.gazeToward) || s.deviceMs !== null
}

/**
 * Multi-axis quorum rule:
 * - fast:   reflex axis passes (1/1 unpredictable stimulus response in 2-3 s)
 * - quick / strong: >=2 independent passing axes AND at least 1 stimulus-locked response
 *   (accommodates 2080 augmented humans e.g. pacemaker with flat HRV via Reflex + Physicality,
 *   while preventing pre-recorded replays from passing without reacting to unpredictable stimuli).
 */
export function quorum(level: Level, axes: AxesSummary): boolean {
  if (level === 'fast') return axes.reflex === 'pass'
  const passedAxes =
    (axes.cardio === 'pass' ? 1 : 0) +
    (axes.reflex === 'pass' ? 1 : 0) +
    (axes.physical === 'pass' ? 1 : 0)
  return passedAxes >= 2 && axes.stimulusLocked
}

export function decide(
  pulse: PulseReading,
  stimuli: readonly StimulusEvidence[],
  options: DecideOptions = {},
): Verdict {
  const level: Level = options.level ?? 'quick'
  const physical: Exclude<AxisState, 'warn'> = options.physical ?? 'na'
  const reasons: string[] = []
  const reactions = stimuli.filter(reacted).length
  const needed = level === 'fast' ? Math.min(1, stimuli.length) : Math.min(CONFIG.minReactions, stimuli.length)
  const jumps = stimuli.filter((s) => s.heartRateDelta !== null && s.heartRateDelta >= 2).length

  let cardio: AxisState = 'fail'
  let cardioNote = pulse.reason || 'No pulse'
  if (pulse.present) {
    cardio = 'pass'
    cardioNote = `${Math.round(pulse.bpm)} BPM, variable HRV${jumps > 0 ? `, +HR startle` : ''}`
    reasons.push(`Pulse found: ${Math.round(pulse.bpm)} beats per minute`)
  } else if (pulse.rhythm === 'regular' && pulse.bpm >= CONFIG.minBpm && pulse.bpm <= CONFIG.maxBpm) {
    cardio = 'warn'
    cardioNote = `${Math.round(pulse.bpm)} BPM (regular rhythm — synthetic or pacemaker)`
    reasons.push(`Regular heartbeat (${Math.round(pulse.bpm)} BPM): flat HRV (pacemaker or synthetic)`)
  } else {
    reasons.push(`No pulse: ${pulse.reason.toLowerCase()}`)
  }

  const reflex: Exclude<AxisState, 'warn'> = stimuli.length > 0 && reactions >= needed ? 'pass' : 'fail'
  const reflexNote = `${reactions} of ${stimuli.length} stimuli reacted`
  if (reflex === 'pass') reasons.push(`Reacted to ${reactions} of ${stimuli.length} stimuli`)
  else reasons.push(`Reacted to only ${reactions} of ${stimuli.length} stimuli`)

  const wrongWay = stimuli.filter((s) => s.gazeMs !== null && !s.gazeToward).length
  if (wrongWay > 0) reasons.push(`Eyes moved the wrong way ${wrongWay} time${wrongWay > 1 ? 's' : ''}`)

  if (jumps > 0) reasons.push(`Heart rate rose after ${jumps} stimul${jumps > 1 ? 'i' : 'us'}`)

  const physicalNote =
    options.physicalNote ??
    (physical === 'pass'
      ? 'Hardware IR / micro-motion verified'
      : physical === 'fail'
        ? 'Flat screen or inert sensor detected'
        : 'Hardware enclave not attached')
  if (physical === 'pass') reasons.push(`Physicality confirmed: ${physicalNote}`)
  else if (physical === 'fail') reasons.push(`Physicality failed: ${physicalNote}`)

  const axes: AxesSummary = {
    cardio,
    reflex,
    physical,
    stimulusLocked: reflex === 'pass' || jumps > 0,
    notes: { cardio: cardioNote, reflex: reflexNote, physical: physicalNote },
  }

  const pass = quorum(level, axes)

  let score: number
  if (level === 'fast') {
    score = Math.min(100, (reflex === 'pass' ? 65 : 0) + (cardio === 'pass' ? 25 : cardio === 'warn' ? 10 : 0))
  } else {
    const pulsePoints = cardio === 'pass' ? 45 : cardio === 'warn' ? 15 : 0
    const reactionPoints = stimuli.length > 0 ? (35 * reactions) / stimuli.length : 0
    const physicalPoints = physical === 'pass' ? 15 : 0
    const bonus = stimuli.length > 0 ? (10 * jumps) / stimuli.length : 0
    score = Math.round(Math.min(100, pulsePoints + reactionPoints + physicalPoints + bonus))
  }

  return {
    level,
    pass,
    score,
    reactions,
    axes,
    reasons,
  }
}
