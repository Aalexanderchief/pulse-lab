// The protocol between the browser, the server and the devices (v0.2), shared by /api, /server and
// /src. No imports, so both TypeScript setups (the browser's and the functions') can use it as it is.
// The device half is written down in device/PROTOCOL.md; change both together.

/**
 * fast: one surprise flash, about 3 s, a reflex only. quick: the browser alone, instructions and
 * flashes with the pulse from the camera. strong: a device signs the verdict.
 */
export type Level = 'fast' | 'quick' | 'strong'

export type AxisState = 'pass' | 'warn' | 'fail' | 'na'

/**
 * The three independent kinds of evidence. "na" when nothing measured that kind: a browser has no
 * hardware to prove a body is physically there, and a phone has no pulse sensor.
 */
export interface AxesSummary {
  /** A pulse. "warn" when its rhythm is too regular to be sure (a device may report it). */
  cardio: AxisState
  /** Reactions to surprises nobody could predict. */
  reflex: Exclude<AxisState, 'warn'>
  /** The device's own proof of a body: finger contact, a hand holding it, a second pulse that agrees. */
  physical: Exclude<AxisState, 'warn'>
  /** True when at least one response came right after a stimulus at a moment nobody knew. */
  stimulusLocked: boolean
  /** One line per axis for the screen. Never sent to the server's decision. */
  notes?: { cardio?: string; reflex?: string; physical?: string }
}

/** Issued by the server, signed by it, and handed back unchanged with the result. */
export interface Challenge {
  nonce: string // 32 lowercase hex
  /** Issued at, seconds since 1970. */
  iat: number
  exp: number
  /** Which site asked for the check. */
  siteKey: string
  /** Empty, or the SHA-256 (64 lowercase hex) of what the person is approving, such as a bank transfer. */
  ctx: string
  mac: string
}

/**
 * Quick level: what the browser measured, as counts only. Never a frame or a pulse wave. The server
 * decides pass and score from these by the same rule the screen uses (quickDecision below).
 */
export interface Evidence {
  /**
   * False when pulse was not measured (for example, camera rPPG disabled): cardio is then 'na'
   * and excluded from the score. Omitted or true means a pulse source was evaluated.
   */
  pulseMeasured?: boolean
  pulsePresent: boolean
  /** Beats per minute; null when no pulse was found. */
  bpm: number | null
  /**
   * "regular" when the beats are too even for a heart (a synthetic signal, or a pacemaker): the
   * reading then counts as a warning, not a pulse. Optional for older callers.
   */
  rhythm?: 'variable' | 'regular' | 'none'
  /** Flashes that got a reaction (a pupil reflex or a blink). */
  reactions: number
  stimulusCount: number
  /** Flashes after which the heart rate rose. A bonus, never required. */
  hrJumps: number
  tasksDone: number
  taskCount: number
}

export interface StrongDeviceSubmission {
  challenge: Challenge
  deviceId: string
  pass: boolean
  score: number
  /** The device's signature over deviceMessage(). */
  sig: string
  /** As the device reported them. Not covered by the signature: they explain, pass and score decide. */
  axes?: AxesSummary
}

export type VerifyRequest =
  | { challenge: Challenge; level: 'fast' | 'quick'; evidence: Evidence }
  | ({ level: 'strong'; composite?: false } & StrongDeviceSubmission)
  | {
      challenge: Challenge
      level: 'strong'
      composite: true
      step1Phone?: StrongDeviceSubmission
      step1Camera?: { challenge: Challenge; evidence: Evidence }
      step2?: StrongDeviceSubmission
    }

export type VerifyResult = { ok: true; token: string } | { ok: false; error: string }

export interface TokenPayload {
  level: Level
  pass: boolean
  score: number
  nonce: string
  siteKey: string
  ctx: string
  deviceId: string | null
  axes: AxesSummary | null
  iat: number
  exp: number
}

/** What a site's own server sends to /api/siteverify. */
export interface SiteVerifyRequest {
  token: unknown
  /** Refuse a token issued for another site. */
  expectedSiteKey?: string
  /** Refuse a token issued for another transaction. */
  expectedCtx?: string
  siteSecret?: string
}

export type SiteVerifyResult = ({ success: true; human: boolean } & Omit<TokenPayload, 'pass'>) | { success: false; error: string }

/** The exact text a device signs. The ESP32, the Raspberry Pi, the Android app and the simulated device build the same one. */
export function deviceMessage(nonce: string, ctx: string, deviceId: string, pass: boolean, score: number): string {
  return `${nonce}|${ctx}|${deviceId}|${pass ? 1 : 0}|${score}`
}

/** Flashes that must get a reaction at the quick level. */
export const QUICK_MIN_REACTIONS = 1
/** What a quick check always gives, so a body claiming fewer is refused (src/signal/config.ts runs these). */
export const QUICK_MIN_STIMULI = 2
export const QUICK_MIN_TASKS = 2
/** A heart rate outside this is not a resting human's, whatever the browser says (src/signal/config.ts uses the same). */
export const MIN_BPM = 45
export const MAX_BPM = 180

type Physical = AxesSummary['physical']

const inRange = (bpm: number | null): boolean => bpm !== null && bpm >= MIN_BPM && bpm <= MAX_BPM

/**
 * The three axes from the counts. A pulse whose beats are too even is a warning, not a pass: it
 * may be a pacemaker, or a synthetic signal.
 */
export function axesFrom(level: Level, e: Evidence, physical: Physical = 'na'): AxesSummary {
  const needed = level === 'fast' ? Math.min(1, e.stimulusCount) : Math.min(QUICK_MIN_REACTIONS, e.stimulusCount)
  const cardio: AxisState =
    e.pulseMeasured === false ? 'na' : !inRange(e.bpm) ? 'fail' : e.pulsePresent ? 'pass' : e.rhythm === 'regular' ? 'warn' : 'fail'
  return {
    cardio,
    reflex: e.stimulusCount > 0 && e.reactions >= needed ? 'pass' : 'fail',
    physical, // a browser alone cannot prove a body is physically there
    stimulusLocked: e.reactions > 0 || e.hrJumps > 0,
  }
}

/**
 * The quorum: fast needs the reflex only; quick and strong need two passing axes, one response
 * locked to a surprise, and every instruction followed. A person with a pacemaker (cardio "warn")
 * still passes a strong check on reflex and the device's proof of a body. When browser-only quick
 * runs with camera pulse disabled (cardio "na" and physical "na"), reflex + face instructions decide.
 */
export function quorum(level: Level, axes: AxesSummary, tasksDone = 0, taskCount = 0): boolean {
  if (level === 'fast') return axes.reflex === 'pass'
  if (level === 'quick' && axes.cardio === 'na' && axes.physical === 'na') {
    return axes.reflex === 'pass' && axes.stimulusLocked && tasksDone === taskCount
  }
  const passed = [axes.cardio, axes.reflex, axes.physical].filter((a) => a === 'pass').length
  return passed >= 2 && axes.stimulusLocked && tasksDone === taskCount
}

/**
 * Pass and score of a browser check from its counts. The screen (src/signal/verdict.ts) and the
 * server (server/core.ts) both use this, so they always agree. With no tasks (older callers and the
 * tests) it is pulse plus reactions only. When cardio is 'na' (camera pulse disabled), pulse is
 * excluded from the score and tasks + reactions carry the full 0-100 scale.
 */
export function quickDecision(e: Evidence, level: Level = 'quick', physical: Physical = 'na'): { pass: boolean; score: number; axes: AxesSummary } {
  const axes = axesFrom(level, e, physical)
  const pass = quorum(level, axes, e.tasksDone, e.taskCount)
  const share = e.stimulusCount > 0 ? e.reactions / e.stimulusCount : 0
  const bonus = e.stimulusCount > 0 ? (10 * e.hrJumps) / e.stimulusCount : 0
  const cardioPoints = (full: number, warn: number) => (axes.cardio === 'pass' ? full : axes.cardio === 'warn' ? warn : 0)
  const physicalPoints = physical === 'pass' ? 15 : 0
  let score: number
  if (axes.cardio === 'na') {
    if (level === 'fast') score = axes.reflex === 'pass' ? 100 : 0
    else if (e.taskCount === 0) score = 100 * share + physicalPoints
    else score = (50 * e.tasksDone) / e.taskCount + 50 * share + physicalPoints
  } else {
    if (level === 'fast') score = (axes.reflex === 'pass' ? 65 : 0) + cardioPoints(25, 10)
    else if (e.taskCount === 0) score = cardioPoints(50, 15) + 40 * share + bonus + physicalPoints
    else score = cardioPoints(40, 15) + (35 * e.tasksDone) / e.taskCount + 20 * share + bonus / 2 + physicalPoints
  }
  return { pass, score: Math.min(100, Math.round(score)), axes }
}
