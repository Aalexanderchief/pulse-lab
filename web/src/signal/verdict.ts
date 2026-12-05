import { CONFIG } from './config'
import type { PulseReading } from './peaks'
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
}

export interface Verdict {
  pass: boolean
  score: number // 0 to 100
  reactions: number
  reasons: string[]
}

export function reacted(s: StimulusEvidence): boolean {
  return s.blinkMs !== null || (s.gazeMs !== null && s.gazeToward) || s.deviceMs !== null
}

/**
 * The verdict. With face tasks, every task must be followed as well; without them (older callers,
 * the tests) it is pulse plus reactions only.
 */
export function decide(pulse: PulseReading, stimuli: readonly StimulusEvidence[], tasks: readonly TaskResult[] = []): Verdict {
  const reasons: string[] = []
  const reactions = stimuli.filter(reacted).length
  const needed = Math.min(CONFIG.minReactions, stimuli.length)

  if (pulse.present) reasons.push(`Pulse found: ${Math.round(pulse.bpm)} beats per minute`)
  else reasons.push(`No pulse: ${pulse.reason.toLowerCase()}`)

  if (reactions >= needed) reasons.push(`Reacted to ${reactions} of ${stimuli.length} stimuli`)
  else reasons.push(`Reacted to only ${reactions} of ${stimuli.length} stimuli`)

  const wrongWay = stimuli.filter((s) => s.gazeMs !== null && !s.gazeToward).length
  if (wrongWay > 0) reasons.push(`Eyes moved the wrong way ${wrongWay} time${wrongWay > 1 ? 's' : ''}`)

  const jumps = stimuli.filter((s) => s.heartRateDelta !== null && s.heartRateDelta >= 2).length
  if (jumps > 0) reasons.push(`Heart rate rose after ${jumps} stimul${jumps > 1 ? 'i' : 'us'}`)

  const bonus = stimuli.length > 0 ? (10 * jumps) / stimuli.length : 0
  if (tasks.length === 0) {
    const pulsePoints = pulse.present ? 50 : 0
    const reactionPoints = stimuli.length > 0 ? (40 * reactions) / stimuli.length : 0
    return {
      pass: pulse.present && reactions >= needed,
      score: Math.round(pulsePoints + reactionPoints + bonus),
      reactions,
      reasons,
    }
  }

  const done = tasks.filter((t) => t.done).length
  if (done === tasks.length) reasons.push(`Followed ${done} of ${tasks.length} instructions`)
  else {
    const missed = tasks.filter((t) => !t.done).map((t) => `${TASK_NAME[t.kind].toLowerCase()} (${t.detail})`)
    reasons.push(`Missed ${missed.join(', ')}`)
  }
  const pulsePoints = pulse.present ? 40 : 0
  const taskPoints = (35 * done) / tasks.length
  const reactionPoints = stimuli.length > 0 ? (20 * reactions) / stimuli.length : 0
  return {
    pass: pulse.present && reactions >= needed && done === tasks.length,
    score: Math.min(100, Math.round(pulsePoints + taskPoints + reactionPoints + bonus / 2)),
    reactions,
    reasons,
  }
}
