// Shared by the three functions in /api. No database anywhere: every value the server needs
// later is signed and handed to the browser, then checked when it comes back.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type {
  AxesSummary,
  Challenge,
  Evidence,
  Level,
  SiteVerifyRequest,
  SiteVerifyResult,
  TokenPayload,
  VerifyRequest,
  VerifyResult,
} from './protocol.js'

export type {
  AxesSummary,
  Challenge,
  Evidence,
  Level,
  SiteVerifyRequest,
  SiteVerifyResult,
  TokenPayload,
  VerifyRequest,
  VerifyResult,
} from './protocol.js'

export const CHALLENGE_TTL_S = 90
export const TOKEN_TTL_S = 60

/** Minimum elapsed seconds between challenge issuance (iat) and verification. Kills instant scripts. */
export const MIN_DURATION_S: Record<Level, number> = {
  fast: 1,
  quick: 4,
  strong: 4,
}

const HEX32_RE = /^[0-9a-f]{32}$/
const HEX64_OR_EMPTY_RE = /^([0-9a-f]{64})?$/
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/

function envSecret(name: 'SERVER_SECRET'): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

function deviceMasterSecret(): string {
  const value = process.env.DEVICE_MASTER_KEY || process.env.DEVICE_KEY
  if (!value) throw new Error('DEVICE_MASTER_KEY (or DEVICE_KEY) is not set')
  return value
}

function hmacHex(key: string, message: string): string {
  return createHmac('sha256', key).update(message).digest('hex')
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

const defaultNow = () => Math.floor(Date.now() / 1000)

export function isHex32(s: unknown): s is string {
  return typeof s === 'string' && HEX32_RE.test(s)
}

export function isEmptyOrHex64(s: unknown): s is string {
  return typeof s === 'string' && HEX64_OR_EMPTY_RE.test(s)
}

export function isSafeId(s: unknown): s is string {
  return typeof s === 'string' && SAFE_ID_RE.test(s)
}

/**
 * Per-device derived key (zero-DB key isolation): compromising one device cannot forge verdicts
 * for any other deviceId. When DEVICE_MASTER_KEY is set, K_dev = HMAC-SHA256(master, deviceId).
 * Falls back to legacy DEVICE_KEY only when DEVICE_MASTER_KEY is unset.
 */
export function deriveDeviceKey(deviceId: string): string {
  if (process.env.DEVICE_MASTER_KEY) {
    return hmacHex(process.env.DEVICE_MASTER_KEY, deviceId)
  }
  return deviceMasterSecret()
}

export function isDeviceRevoked(deviceId: string): boolean {
  const raw = process.env.REVOKED_DEVICES ?? ''
  if (!raw.trim()) return false
  const revoked = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return revoked.includes(deviceId)
}

function challengeMessage(nonce: string, iat: number, exp: number, siteKey: string, ctx: string): string {
  return `challenge|${nonce}|${iat}|${exp}|${siteKey}|${ctx}`
}

export interface ChallengeInput {
  siteKey?: unknown
  ctx?: unknown
}

export function newChallenge(input: ChallengeInput = {}, nowS = defaultNow()): Challenge {
  const siteKey = input.siteKey === undefined || input.siteKey === '' ? 'pulse-demo' : String(input.siteKey)
  const ctx = input.ctx === undefined ? '' : String(input.ctx).toLowerCase()
  if (!isSafeId(siteKey)) throw new Error('bad-site-key')
  if (!isEmptyOrHex64(ctx)) throw new Error('bad-ctx')
  const nonce = randomBytes(16).toString('hex')
  const iat = nowS
  const exp = iat + CHALLENGE_TTL_S
  return {
    nonce,
    iat,
    exp,
    siteKey,
    ctx,
    mac: hmacHex(envSecret('SERVER_SECRET'), challengeMessage(nonce, iat, exp, siteKey, ctx)),
  }
}

function challengeProblem(c: Challenge | undefined, nowS: number): string | null {
  if (
    !c ||
    !isHex32(c.nonce) ||
    typeof c.iat !== 'number' ||
    !Number.isInteger(c.iat) ||
    typeof c.exp !== 'number' ||
    !Number.isInteger(c.exp) ||
    !isSafeId(c.siteKey) ||
    !isEmptyOrHex64(c.ctx) ||
    typeof c.mac !== 'string'
  ) {
    return 'bad-challenge'
  }
  const expected = hmacHex(envSecret('SERVER_SECRET'), challengeMessage(c.nonce, c.iat, c.exp, c.siteKey, c.ctx))
  if (!same(c.mac, expected)) return 'bad-challenge'
  if (c.exp < nowS) return 'challenge-expired'
  return null
}

/** The exact string the device signs. Pi, ESP32, and dev sim build the same one. */
export function deviceMessage(nonce: string, ctx: string, deviceId: string, pass: boolean, score: number): string {
  return `${nonce}|${ctx}|${deviceId}|${pass ? 1 : 0}|${score}`
}

function validAxisState(v: unknown, allowWarn: boolean): boolean {
  return v === 'pass' || v === 'fail' || v === 'na' || (allowWarn && v === 'warn')
}

function validAxes(a: unknown): a is AxesSummary {
  if (!a || typeof a !== 'object') return false
  const x = a as Record<string, unknown>
  return (
    validAxisState(x.cardio, true) &&
    validAxisState(x.reflex, false) &&
    validAxisState(x.physical, false) &&
    typeof x.stimulusLocked === 'boolean'
  )
}

/** Server-side recomputation of Fast/Quick verdict from non-raw aggregate metrics. */
function evaluateClientEvidence(level: 'fast' | 'quick', ev: Evidence | undefined): { pass: boolean; score: number; axes: AxesSummary } | null {
  if (!ev || typeof ev !== 'object' || !validAxes(ev.axes)) return null
  if (typeof ev.pulsePresent !== 'boolean') return null
  if (ev.bpm !== null && (typeof ev.bpm !== 'number' || !Number.isFinite(ev.bpm) || ev.bpm < 0 || ev.bpm > 260)) return null
  if (ev.hrDelta !== null && (typeof ev.hrDelta !== 'number' || !Number.isFinite(ev.hrDelta) || Math.abs(ev.hrDelta) > 100)) return null
  if (!Number.isInteger(ev.reactions) || !Number.isInteger(ev.stimulusCount) || ev.stimulusCount < 1 || ev.stimulusCount > 10) return null
  if (ev.reactions < 0 || ev.reactions > ev.stimulusCount) return null

  // Recompute physiological axes server-side instead of trusting client booleans blindly.
  const validBpm = ev.pulsePresent && ev.bpm !== null && ev.bpm >= 45 && ev.bpm <= 180
  const cardio: AxesSummary['cardio'] = validBpm
    ? ev.rhythm === 'regular'
      ? 'warn'
      : 'pass'
    : 'fail'

  const neededReactions = level === 'fast' ? 1 : Math.min(2, ev.stimulusCount)
  const reflex: AxesSummary['reflex'] = ev.reactions >= neededReactions ? 'pass' : 'fail'
  // Browser-only Fast/Quick checks have no trusted hardware physicality sensor.
  const physical: AxesSummary['physical'] = 'na'
  const hrStartle = ev.hrDelta !== null && ev.hrDelta >= 2
  const stimulusLocked = reflex === 'pass' || hrStartle

  const axes: AxesSummary = { cardio, reflex, physical, stimulusLocked }

  if (level === 'fast') {
    const pass = reflex === 'pass'
    const score = Math.min(100, (pass ? 65 : 0) + (cardio === 'pass' ? 25 : cardio === 'warn' ? 10 : 0))
    return { pass, score, axes }
  }

  // Quick mode: requires >=2 corroborating axes (cardio + reflex) AND stimulus-locked response.
  const passedCount = (cardio === 'pass' ? 1 : 0) + (reflex === 'pass' ? 1 : 0)
  const pass = passedCount >= 2 && stimulusLocked
  const pulsePts = cardio === 'pass' ? 50 : cardio === 'warn' ? 20 : 0
  const reactPts = (40 * ev.reactions) / ev.stimulusCount
  const bonus = hrStartle ? 10 : 0
  const score = Math.round(Math.min(100, pulsePts + reactPts + bonus))
  return { pass, score, axes }
}

export function verify(body: VerifyRequest, nowS = defaultNow()): VerifyResult {
  const problem = challengeProblem(body?.challenge, nowS)
  if (problem) return { ok: false, error: problem }

  const level = body.level
  if (level !== 'fast' && level !== 'quick' && level !== 'strong') {
    return { ok: false, error: 'bad-level' }
  }

  if (nowS - body.challenge.iat < MIN_DURATION_S[level]) {
    return { ok: false, error: 'too-fast' }
  }

  let pass: boolean
  let score: number
  let deviceId: string | null = null
  let axes: AxesSummary | null = null

  if (level === 'strong') {
    if (!isSafeId(body.deviceId)) return { ok: false, error: 'bad-device-id' }
    if (isDeviceRevoked(body.deviceId)) return { ok: false, error: 'device-revoked' }
    if (typeof body.pass !== 'boolean' || !Number.isInteger(body.score) || body.score < 0 || body.score > 100) {
      return { ok: false, error: 'bad-verdict' }
    }
    if (body.axes !== undefined && !validAxes(body.axes)) {
      return { ok: false, error: 'bad-axes' }
    }
    const deviceKey = deriveDeviceKey(body.deviceId)
    const msg = deviceMessage(body.challenge.nonce, body.challenge.ctx, body.deviceId, body.pass, body.score)
    const expected = hmacHex(deviceKey, msg)
    if (typeof body.sig !== 'string' || !same(body.sig.toLowerCase(), expected)) {
      return { ok: false, error: 'bad-signature' }
    }
    pass = body.pass
    score = body.score
    deviceId = body.deviceId
    axes = body.axes ?? null
  } else {
    const computed = evaluateClientEvidence(level, body.evidence)
    if (!computed) return { ok: false, error: 'bad-evidence' }
    pass = computed.pass
    score = computed.score
    axes = computed.axes
  }

  const tokenPayload: TokenPayload = {
    level,
    pass,
    score,
    nonce: body.challenge.nonce,
    siteKey: body.challenge.siteKey,
    ctx: body.challenge.ctx,
    deviceId,
    axes,
    iat: nowS,
    exp: nowS + TOKEN_TTL_S,
  }
  const encoded = Buffer.from(JSON.stringify(tokenPayload)).toString('base64url')
  const mac = hmacHex(envSecret('SERVER_SECRET'), `token.${encoded}`)
  return { ok: true, token: `${encoded}.${mac}` }
}

/** What a relying party's backend calls with the token its page received, as with Turnstile / reCAPTCHA. */
export function siteVerify(input: SiteVerifyRequest | string | unknown, nowS = defaultNow()): SiteVerifyResult {
  const req: SiteVerifyRequest =
    typeof input === 'object' && input !== null && 'token' in input ? (input as SiteVerifyRequest) : { token: input }

  if (typeof req.token !== 'string') return { success: false, error: 'bad-token' }
  const parts = req.token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { success: false, error: 'bad-token' }
  const [payload, mac] = parts
  if (!same(mac, hmacHex(envSecret('SERVER_SECRET'), `token.${payload}`))) {
    return { success: false, error: 'bad-token' }
  }

  if (req.siteSecret !== undefined) {
    const configured = process.env.BANK_SITE_SECRET || process.env.SITE_SECRET
    if (!configured || typeof req.siteSecret !== 'string' || !same(req.siteSecret, configured)) {
      return { success: false, error: 'bad-site-secret' }
    }
  } else if (process.env.REQUIRE_SITE_SECRET === '1') {
    return { success: false, error: 'missing-site-secret' }
  }

  let data: TokenPayload
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString()) as TokenPayload
  } catch {
    return { success: false, error: 'bad-token' }
  }
  if (typeof data.exp !== 'number' || data.exp < nowS) return { success: false, error: 'token-expired' }
  if (req.expectedSiteKey !== undefined && req.expectedSiteKey !== '' && data.siteKey !== req.expectedSiteKey) {
    return { success: false, error: 'site-mismatch' }
  }
  if (req.expectedCtx !== undefined && req.expectedCtx !== '' && data.ctx !== req.expectedCtx.toLowerCase()) {
    return { success: false, error: 'context-mismatch' }
  }

  return {
    success: true,
    human: data.pass,
    level: data.level,
    score: data.score,
    nonce: data.nonce,
    siteKey: data.siteKey,
    ctx: data.ctx,
    deviceId: data.deviceId,
    axes: data.axes,
    iat: data.iat,
    exp: data.exp,
  }
}

// No cookies or accounts are involved, so any page may call these functions.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

/** The answer to a browser asking whether it may call from another address. */
export function preflight(): Response {
  return new Response(null, { status: 204, headers: { ...CORS, ...SECURITY_HEADERS } })
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...SECURITY_HEADERS, ...CORS },
  })
}

export async function readJson(request: Request): Promise<any> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}
