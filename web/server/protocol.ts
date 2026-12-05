// Shared protocol types used by both the server (/api, /server) and browser (/src).
// Keep this file free of runtime Node/DOM imports so both tsconfigs can import it cleanly.

export type Level = 'fast' | 'quick' | 'strong'

export type AxisState = 'pass' | 'warn' | 'fail' | 'na'

export interface AxesSummary {
  cardio: AxisState
  reflex: Exclude<AxisState, 'warn'>
  physical: Exclude<AxisState, 'warn'>
  /** True when at least one passing response was locked to an unpredictable stimulus moment. */
  stimulusLocked: boolean
  /** Optional human-readable notes per axis for UI telemetry. */
  notes?: {
    cardio?: string
    reflex?: string
    physical?: string
  }
}

export interface Challenge {
  nonce: string
  iat: number
  exp: number
  siteKey: string
  ctx: string
  mac: string
}

/** Aggregate non-raw metrics submitted for Fast/Quick checks. Zero raw frames or waveforms. */
export interface Evidence {
  bpm: number | null
  pulsePresent: boolean
  rhythm?: 'variable' | 'regular' | 'none'
  hrDelta: number | null
  reactions: number
  stimulusCount: number
  axes: AxesSummary
}

export type VerifyRequest =
  | {
      challenge: Challenge
      level: 'fast' | 'quick'
      evidence: Evidence
    }
  | {
      challenge: Challenge
      level: 'strong'
      deviceId: string
      pass: boolean
      score: number
      sig: string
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

export interface SiteVerifyRequest {
  token: unknown
  expectedSiteKey?: string
  expectedCtx?: string
  siteSecret?: string
}

export type SiteVerifyResult =
  | ({ success: true; human: boolean } & Omit<TokenPayload, 'pass'>)
  | { success: false; error: string }
