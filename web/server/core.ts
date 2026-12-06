// Shared by the three functions in /api. No database anywhere: every value the server needs
// later is signed and handed to the browser, then checked when it comes back.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  deviceMessage,
  mergeAxes,
  QUICK_MIN_STIMULI,
  QUICK_MIN_TASKS,
  quickDecision,
  STRONG_DEVICES,
  type AxesSummary,
  type Challenge,
  type DeviceSignature,
  type Evidence,
  type Level,
  type SiteVerifyRequest,
  type SiteVerifyResult,
  type TokenPayload,
  type VerifyRequest,
  type VerifyResult,
} from './protocol.js'

export { deviceMessage } from './protocol.js'
export type { AxesSummary, Challenge, DeviceSignature, Evidence, Level, SiteVerifyRequest, SiteVerifyResult, TokenPayload, VerifyRequest, VerifyResult } from './protocol.js'

// A strong check waits up to 60 s for each of its two devices, after the challenge and the countdown.
export const CHALLENGE_TTL_S = 120
export const TOKEN_TTL_S = 60
/** No real check is shorter than this (fast takes about 3 s, quick about 20 s, strong longer): a script answering at once is refused. */
export const MIN_DURATION_S: Record<Level, number> = { fast: 1, quick: 10, strong: 10 }

const HEX32 = /^[0-9a-f]{32}$/
const HEX64_OR_EMPTY = /^([0-9a-f]{64})?$/
const SAFE_ID = /^[a-zA-Z0-9._-]{1,64}$/

export const isHex32 = (s: unknown): s is string => typeof s === 'string' && HEX32.test(s)
export const isEmptyOrHex64 = (s: unknown): s is string => typeof s === 'string' && HEX64_OR_EMPTY.test(s)
export const isSafeId = (s: unknown): s is string => typeof s === 'string' && SAFE_ID.test(s)

function serverSecret(): string {
  const value = process.env.SERVER_SECRET
  if (!value) throw new Error('SERVER_SECRET is not set')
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

const nowSeconds = () => Math.floor(Date.now() / 1000)

/**
 * The key one device signs with. With DEVICE_MASTER_KEY set, every device has its own:
 * HMAC-SHA256(master, deviceId) as 64 hex characters, so a key taken from one device cannot sign
 * for another. Without it, every device shares DEVICE_KEY (the setup before v0.2).
 */
export function deriveDeviceKey(deviceId: string): string {
  const master = process.env.DEVICE_MASTER_KEY
  if (master) return hmacHex(master, deviceId)
  const shared = process.env.DEVICE_KEY
  if (!shared) throw new Error('DEVICE_MASTER_KEY (or DEVICE_KEY) is not set')
  return shared
}

/** REVOKED_DEVICES: device ids, separated by commas, whose signatures are refused (a lost or stolen device). */
export function isDeviceRevoked(deviceId: string): boolean {
  return (process.env.REVOKED_DEVICES ?? '')
    .split(',')
    .map((s) => s.trim())
    .includes(deviceId)
}

function challengeMessage(c: Omit<Challenge, 'mac'>): string {
  return `challenge|${c.nonce}|${c.iat}|${c.exp}|${c.siteKey}|${c.ctx}`
}

/** Throws "bad-site-key" or "bad-ctx" for a value in the wrong shape (a "|" could otherwise change what is signed). */
export function newChallenge(input: { siteKey?: unknown; ctx?: unknown } = {}, now = nowSeconds()): Challenge {
  const siteKey = input.siteKey === undefined || input.siteKey === null || input.siteKey === '' ? 'pulse-demo' : String(input.siteKey)
  const ctx = input.ctx === undefined || input.ctx === null ? '' : String(input.ctx).toLowerCase()
  if (!isSafeId(siteKey)) throw new Error('bad-site-key')
  if (!isEmptyOrHex64(ctx)) throw new Error('bad-ctx')
  const c = { nonce: randomBytes(16).toString('hex'), iat: now, exp: now + CHALLENGE_TTL_S, siteKey, ctx }
  return { ...c, mac: hmacHex(serverSecret(), challengeMessage(c)) }
}

function challengeProblem(c: Challenge | undefined, now: number): string | null {
  if (
    !c ||
    !isHex32(c.nonce) ||
    !Number.isInteger(c.iat) ||
    !Number.isInteger(c.exp) ||
    !isSafeId(c.siteKey) ||
    !isEmptyOrHex64(c.ctx) ||
    typeof c.mac !== 'string'
  ) {
    return 'bad-challenge'
  }
  if (!same(c.mac, hmacHex(serverSecret(), challengeMessage(c)))) return 'bad-challenge'
  if (c.exp < now) return 'challenge-expired'
  return null
}

function validAxes(a: unknown): a is AxesSummary {
  if (!a || typeof a !== 'object') return false
  const x = a as Record<string, unknown>
  const state = (v: unknown, warn: boolean) => v === 'pass' || v === 'fail' || v === 'na' || (warn && v === 'warn')
  return state(x.cardio, true) && state(x.reflex, false) && state(x.physical, false) && typeof x.stimulusLocked === 'boolean'
}

const count = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max

/** A browser check's counts, in shapes a real check at that level can give; null when not. */
function validEvidence(e: unknown, level: 'fast' | 'quick'): Evidence | null {
  if (!e || typeof e !== 'object') return null
  const x = e as Record<string, unknown>
  if (typeof x.pulsePresent !== 'boolean') return null
  if (x.bpm !== null && (typeof x.bpm !== 'number' || !Number.isFinite(x.bpm) || x.bpm < 0 || x.bpm > 260)) return null
  if (!count(x.stimulusCount, 10) || !count(x.reactions, x.stimulusCount) || !count(x.hrJumps, x.stimulusCount)) return null
  if (!count(x.taskCount, 10) || !count(x.tasksDone, x.taskCount)) return null
  if (x.rhythm !== undefined && x.rhythm !== 'variable' && x.rhythm !== 'regular' && x.rhythm !== 'none') return null
  // A fast check is one flash and nothing else; a quick one always gives at least these.
  if (level === 'fast' ? x.stimulusCount < 1 : x.stimulusCount < QUICK_MIN_STIMULI || x.taskCount < QUICK_MIN_TASKS) return null
  return {
    pulsePresent: x.pulsePresent,
    bpm: x.bpm as number | null,
    ...(x.rhythm !== undefined ? { rhythm: x.rhythm } : {}),
    reactions: x.reactions,
    stimulusCount: x.stimulusCount,
    hrJumps: x.hrJumps,
    tasksDone: x.tasksDone,
    taskCount: x.taskCount,
  }
}

/** What is wrong with one device's signed verdict for this challenge, or null. */
function deviceProblem(d: DeviceSignature, c: Challenge): string | null {
  if (!d || typeof d !== 'object' || !isSafeId(d.deviceId)) return 'bad-device-id'
  if (isDeviceRevoked(d.deviceId)) return 'device-revoked'
  if (typeof d.pass !== 'boolean' || !Number.isInteger(d.score) || d.score < 0 || d.score > 100) return 'bad-verdict'
  if (d.axes !== undefined && !validAxes(d.axes)) return 'bad-axes'
  const expected = hmacHex(deriveDeviceKey(d.deviceId), deviceMessage(c.nonce, c.ctx, d.deviceId, d.pass, d.score))
  if (typeof d.sig !== 'string' || !same(d.sig.toLowerCase(), expected)) return 'bad-signature'
  return null
}

export function verify(body: VerifyRequest, now = nowSeconds()): VerifyResult {
  const problem = challengeProblem(body?.challenge, now)
  if (problem) return { ok: false, error: problem }
  const level = body.level
  if (level !== 'fast' && level !== 'quick' && level !== 'strong') return { ok: false, error: 'bad-level' }
  if (now - body.challenge.iat < MIN_DURATION_S[level]) return { ok: false, error: 'too-fast' }

  let pass: boolean
  let score: number
  let devices: string[] | null = null
  let axes: AxesSummary | null = null

  if (body.level === 'strong') {
    // Two steps, two devices, one challenge: the phone, then the Pulse sensor. Both must sign it.
    const list: unknown = (body as { devices?: unknown }).devices
    if (!Array.isArray(list) || list.length !== STRONG_DEVICES) return { ok: false, error: 'bad-devices' }
    const ids = new Set<string>()
    for (const d of list as DeviceSignature[]) {
      const problem = deviceProblem(d, body.challenge)
      if (problem) return { ok: false, error: problem }
      if (ids.has(d.deviceId)) return { ok: false, error: 'same-device-twice' }
      ids.add(d.deviceId)
    }
    const signed = list as DeviceSignature[]
    pass = signed.every((d) => d.pass)
    // The weaker step is what the check is worth.
    score = Math.min(...signed.map((d) => d.score))
    devices = signed.map((d) => d.deviceId)
    const reported = signed.map((d) => d.axes).filter((a): a is AxesSummary => !!a)
    axes = reported.length ? mergeAxes(reported) : null
  } else {
    const evidence = validEvidence(body.evidence, body.level)
    if (!evidence) return { ok: false, error: 'bad-evidence' }
    // Whatever the browser claims about pass, score or axes is ignored: they are worked out here.
    ;({ pass, score, axes } = quickDecision(evidence, body.level))
  }

  const payload: TokenPayload = {
    level,
    pass,
    score,
    nonce: body.challenge.nonce,
    siteKey: body.challenge.siteKey,
    ctx: body.challenge.ctx,
    devices,
    axes,
    iat: now,
    exp: now + TOKEN_TTL_S,
  }
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return { ok: true, token: `${encoded}.${hmacHex(serverSecret(), `token.${encoded}`)}` }
}

/**
 * What a site's own server calls with the token its page received, as with reCAPTCHA. Accepts the
 * token alone, or a SiteVerifyRequest that also names the site and the transaction it expects.
 */
export function siteVerify(input: unknown, now = nowSeconds()): SiteVerifyResult {
  const req: SiteVerifyRequest = typeof input === 'object' && input !== null && 'token' in input ? (input as SiteVerifyRequest) : { token: input }
  if (typeof req.token !== 'string') return { success: false, error: 'bad-token' }
  const [payload, mac, extra] = req.token.split('.')
  if (!payload || !mac || extra !== undefined || !same(mac, hmacHex(serverSecret(), `token.${payload}`))) {
    return { success: false, error: 'bad-token' }
  }
  // A site may prove it is itself with a secret only its server knows (SITE_SECRET); REQUIRE_SITE_SECRET=1 makes that compulsory.
  if (req.siteSecret !== undefined) {
    const configured = process.env.SITE_SECRET
    if (!configured || typeof req.siteSecret !== 'string' || !same(req.siteSecret, configured)) return { success: false, error: 'bad-site-secret' }
  } else if (process.env.REQUIRE_SITE_SECRET === '1') {
    return { success: false, error: 'missing-site-secret' }
  }
  let data: TokenPayload
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString())
  } catch {
    return { success: false, error: 'bad-token' }
  }
  if (typeof data.exp !== 'number' || data.exp < now) return { success: false, error: 'token-expired' }
  if (req.expectedSiteKey && data.siteKey !== req.expectedSiteKey) return { success: false, error: 'site-mismatch' }
  if (req.expectedCtx && data.ctx !== req.expectedCtx.toLowerCase()) return { success: false, error: 'context-mismatch' }
  const { pass, ...rest } = data
  return { success: true, human: pass, ...rest }
}

// No cookies or accounts are involved, so any page may call these functions.
const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

/** The answer to a browser asking whether it may call from another address. */
export function preflight(): Response {
  return new Response(null, { status: 204, headers: HEADERS })
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...HEADERS } })
}

export async function readJson(request: Request): Promise<any> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}
