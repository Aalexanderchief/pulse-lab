// The protocol between the browser, the server and the devices (v0.2), shared by /api, /server and
// /src. No imports, so both TypeScript setups (the browser's and the functions') can use it as it is.
// The device half is written down in device/PROTOCOL.md; change both together.

export type Level = 'quick' | 'strong'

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
  pulsePresent: boolean
  /** Beats per minute; null when no pulse was found. */
  bpm: number | null
  /** Flashes that got a reaction (a pupil reflex or a blink). */
  reactions: number
  stimulusCount: number
  /** Flashes after which the heart rate rose. A bonus, never required. */
  hrJumps: number
  tasksDone: number
  taskCount: number
}

export type VerifyRequest =
  | { challenge: Challenge; level: 'quick'; evidence: Evidence }
  | {
      challenge: Challenge
      level: 'strong'
      deviceId: string
      pass: boolean
      score: number
      /** The device's signature over deviceMessage(). */
      sig: string
      /** As the device reported them. Not covered by the signature: they explain, pass and score decide. */
      axes?: AxesSummary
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

/**
 * Pass and score of a quick check, from its counts. The screen (src/signal/verdict.ts) and the server
 * (server/core.ts) both use this, so they always agree. With no tasks (older callers and the tests) it is
 * pulse plus reactions only.
 */
export function quickDecision(e: Evidence): { pass: boolean; score: number; axes: AxesSummary } {
  const needed = Math.min(QUICK_MIN_REACTIONS, e.stimulusCount)
  const reacted = e.reactions >= needed
  const bonus = e.stimulusCount > 0 ? (10 * e.hrJumps) / e.stimulusCount : 0
  const reactionShare = e.stimulusCount > 0 ? e.reactions / e.stimulusCount : 0
  const axes: AxesSummary = {
    cardio: e.pulsePresent ? 'pass' : 'fail',
    reflex: e.stimulusCount > 0 && reacted ? 'pass' : 'fail',
    physical: 'na', // a browser alone cannot prove a body is physically there
    stimulusLocked: e.reactions > 0 || e.hrJumps > 0,
  }
  if (e.taskCount === 0) {
    return {
      pass: e.pulsePresent && reacted,
      score: Math.round((e.pulsePresent ? 50 : 0) + 40 * reactionShare + bonus),
      axes,
    }
  }
  return {
    pass: e.pulsePresent && reacted && e.tasksDone === e.taskCount,
    score: Math.min(100, Math.round((e.pulsePresent ? 40 : 0) + (35 * e.tasksDone) / e.taskCount + 20 * reactionShare + bonus / 2)),
    axes,
  }
}
