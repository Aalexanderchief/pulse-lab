// Face tasks: an instruction appears ("Turn your head left") and the face must follow it in time.
// A recording cannot know which instructions will come, or when. Pure functions over the frames.
import { CONFIG } from './config'
import { median } from './filters'
import { blinkOnsetsEyes } from './reactions'

export type TaskKind = 'blink' | 'left' | 'right' | 'nod' | 'tilt'

export const TASK_KINDS: readonly TaskKind[] = ['blink', 'left', 'right', 'nod', 'tilt']

/** What the screen asks for. "Left" and "right" are the subject's own. */
export const TASK_TEXT: Record<TaskKind, string> = {
  blink: 'Blink twice',
  left: 'Turn your head left',
  right: 'Turn your head right',
  nod: 'Nod your head',
  tilt: 'Tilt your head to one side',
}

/** Short name, for result lists. */
export const TASK_NAME: Record<TaskKind, string> = {
  blink: 'Blink twice',
  left: 'Turn left',
  right: 'Turn right',
  nod: 'Nod',
  tilt: 'Tilt',
}

export interface PoseFrames {
  t: readonly number[]
  blink: readonly number[]
  /** Each eye's closure, when known (the subject's right, then left). */
  blinkR?: readonly number[]
  blinkL?: readonly number[]
  yaw: readonly number[]
  pitch: readonly number[]
  roll: readonly number[]
}

export interface TaskResult {
  kind: TaskKind
  /** When the instruction appeared. */
  atMs: number
  done: boolean
  /** From the instruction to the first sign of following it. */
  latencyMs: number | null
  /** One line for the evidence list. */
  detail: string
}

/** Two different tasks (or `count`), drawn from the hardware random source. */
export function pickTasks(count: number, random: () => number): TaskKind[] {
  const pool = [...TASK_KINDS]
  const picked: TaskKind[] = []
  while (picked.length < count && pool.length > 0) {
    const i = Math.floor(random() * pool.length)
    const [kind] = pool.splice(i, 1)
    picked.push(kind)
    // Left and right in one run would make the second one easy to guess.
    if (kind === 'left' || kind === 'right') {
      const other = pool.indexOf(kind === 'left' ? 'right' : 'left')
      if (other >= 0) pool.splice(other, 1)
    }
  }
  return picked
}

/** The subject's rest value just before the instruction; null when the face was not seen then. */
function restBefore(t: readonly number[], v: readonly number[], atMs: number): number | null {
  const before: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (t[i] >= atMs - CONFIG.taskBaselineMs && t[i] < atMs) before.push(v[i])
  }
  return before.length > 0 ? median(before) : null
}

/** Indexes of the frames inside the window in which the instruction may be followed. */
function windowFrames(t: readonly number[], atMs: number): number[] {
  const out: number[] = []
  for (let i = 0; i < t.length; i++) {
    const d = t[i] - atMs
    if (d >= CONFIG.taskMinMs && d <= CONFIG.taskWindowMs) out.push(i)
  }
  return out
}

const fail = (kind: TaskKind, atMs: number, detail: string): TaskResult => ({ kind, atMs, done: false, latencyMs: null, detail })
const pass = (kind: TaskKind, atMs: number, latencyMs: number, detail: string): TaskResult => ({
  kind,
  atMs,
  done: true,
  latencyMs,
  detail,
})

export function judgeTask(kind: TaskKind, f: PoseFrames, atMs: number): TaskResult {
  const frames = windowFrames(f.t, atMs)
  if (frames.length === 0) return fail(kind, atMs, 'no face seen')

  if (kind === 'blink') {
    const blinks = blinkOnsetsEyes(f.t, f.blink, f.blinkR, f.blinkL).filter((b) => b - atMs >= CONFIG.taskMinMs && b - atMs <= CONFIG.taskWindowMs)
    if (blinks.length >= CONFIG.taskBlinks) {
      return pass(kind, atMs, blinks[0] - atMs, `${blinks.length} blinks, first after ${Math.round(blinks[0] - atMs)} ms`)
    }
    return fail(kind, atMs, blinks.length === 1 ? 'only one blink' : 'no blink')
  }

  if (kind === 'left' || kind === 'right') {
    const rest = restBefore(f.t, f.yaw, atMs)
    if (rest === null) return fail(kind, atMs, 'no face before the instruction')
    // The first clear turn decides: a recording that happens to turn the wrong way fails.
    for (const i of frames) {
      const moved = (f.yaw[i] - rest) * CONFIG.headYawSign
      if (Math.abs(moved) < CONFIG.headTurnThreshold) continue
      const wentLeft = moved > 0
      const d = f.t[i] - atMs
      return wentLeft === (kind === 'left') ? pass(kind, atMs, d, `turned after ${Math.round(d)} ms`) : fail(kind, atMs, 'turned the wrong way')
    }
    return fail(kind, atMs, 'head did not turn')
  }

  if (kind === 'nod') {
    const rest = restBefore(f.t, f.pitch, atMs)
    if (rest === null) return fail(kind, atMs, 'no face before the instruction')
    // Down past the threshold, then back up most of the way.
    let downAt: number | null = null
    for (const i of frames) {
      const moved = f.pitch[i] - rest
      if (downAt === null) {
        if (moved >= CONFIG.nodThreshold) downAt = f.t[i]
      } else if (moved <= CONFIG.nodThreshold / 2) {
        const d = downAt - atMs
        return pass(kind, atMs, d, `nodded after ${Math.round(d)} ms`)
      }
    }
    return fail(kind, atMs, downAt === null ? 'head did not nod' : 'head went down but did not come back')
  }

  // tilt: either side
  const rest = restBefore(f.t, f.roll, atMs)
  if (rest === null) return fail(kind, atMs, 'no face before the instruction')
  for (const i of frames) {
    if (Math.abs(f.roll[i] - rest) >= CONFIG.tiltThresholdDeg) {
      const d = f.t[i] - atMs
      return pass(kind, atMs, d, `tilted after ${Math.round(d)} ms`)
    }
  }
  return fail(kind, atMs, 'head did not tilt')
}
