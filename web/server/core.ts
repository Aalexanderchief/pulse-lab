// Shared by the three functions in /api. No database anywhere: every value the server needs
// later is signed and handed to the browser, then checked when it comes back.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  deviceMessage,
  QUICK_MIN_STIMULI,
  QUICK_MIN_TASKS,
  quickDecision,
  quorum,
  type AxesSummary,
  type Challenge,
  type Evidence,
  type Level,
  type SiteVerifyRequest,
  type SiteVerifyResult,
  type StrongDeviceSubmission,
  type TokenPayload,
  type VerifyRequest,
  type VerifyResult,
} from './protocol.js'

export { deviceMessage } from './protocol.js'
export type {
  AxesSummary,
  Challenge,
  Evidence,
  Level,
  SiteVerifyRequest,
  SiteVerifyResult,
  StrongDeviceSubmission,
  TokenPayload,
  VerifyRequest,
  VerifyResult,
} from './protocol.js'

// A strong check waits up to 60 s for the device, after the challenge and the countdown.
export const CHALLENGE_TTL_S = 120
export const TOKEN_TTL_S = 60
/** No real check is shorter than this (fast ~3 s, quick ~20 s, strong phone ~9-11 s): a script answering at once is refused. */
export const MIN_DURATION_S: Record<Level, number> = { fast: 1, quick: 10, strong: 8 }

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
  if (x.pulseMeasured !== undefined && typeof x.pulseMeasured !== 'boolean') return null
  if (typeof x.pulsePresent !== 'boolean') return null
  if (x.bpm !== null && (typeof x.bpm !== 'number' || !Number.isFinite(x.bpm) || x.bpm < 0 || x.bpm > 260)) return null
  if (!count(x.stimulusCount, 10) || !count(x.reactions, x.stimulusCount) || !count(x.hrJumps, x.stimulusCount)) return null
  if (!count(x.taskCount, 10) || !count(x.tasksDone, x.taskCount)) return null
  if (x.rhythm !== undefined && x.rhythm !== 'variable' && x.rhythm !== 'regular' && x.rhythm !== 'none') return null
  // A fast check is one flash and nothing else; a quick one always gives at least these.
  if (level === 'fast' ? x.stimulusCount < 1 : x.stimulusCount < QUICK_MIN_STIMULI || x.taskCount < QUICK_MIN_TASKS) return null
  return {
    ...(x.pulseMeasured !== undefined ? { pulseMeasured: x.pulseMeasured } : {}),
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

function verifyDeviceSubmission(
  sub: StrongDeviceSubmission | undefined,
  now: number,
  expectedSiteKey?: string,
  expectedCtx?: string,
): { ok: true; deviceId: string; pass: boolean; score: number; axes: AxesSummary | null } | { ok: false; error: string } {
  const problem = challengeProblem(sub?.challenge, now)
  if (problem) return { ok: false, error: problem }
  if (!sub) return { ok: false, error: 'bad-challenge' }
  if (expectedSiteKey !== undefined && sub.challenge.siteKey !== expectedSiteKey) return { ok: false, error: 'site-mismatch' }
  if (expectedCtx !== undefined && sub.challenge.ctx !== expectedCtx) return { ok: false, error: 'context-mismatch' }
  if (now - sub.challenge.iat < MIN_DURATION_S.strong) return { ok: false, error: 'too-fast' }
  if (!isSafeId(sub.deviceId)) return { ok: false, error: 'bad-device-id' }
  if (isDeviceRevoked(sub.deviceId)) return { ok: false, error: 'device-revoked' }
  if (typeof sub.pass !== 'boolean' || !Number.isInteger(sub.score) || sub.score < 0 || sub.score > 100) {
    return { ok: false, error: 'bad-verdict' }
  }
  if (sub.axes !== undefined && !validAxes(sub.axes)) return { ok: false, error: 'bad-axes' }
  const expected = hmacHex(deriveDeviceKey(sub.deviceId), deviceMessage(sub.challenge.nonce, sub.challenge.ctx, sub.deviceId, sub.pass, sub.score))
  if (typeof sub.sig !== 'string' || !same(sub.sig.toLowerCase(), expected)) return { ok: false, error: 'bad-signature' }
  return { ok: true, deviceId: sub.deviceId, pass: sub.pass, score: sub.score, axes: sub.axes ?? null }
}

export function verify(body: VerifyRequest, now = nowSeconds()): VerifyResult {
  const problem = challengeProblem(body?.challenge, now)
  if (problem) return { ok: false, error: problem }
  const level = body.level
  if (level !== 'fast' && level !== 'quick' && level !== 'strong') return { ok: false, error: 'bad-level' }
  if (now - body.challenge.iat < MIN_DURATION_S[level]) return { ok: false, error: 'too-fast' }

  let pass: boolean
  let score: number
  let deviceId: string | null = null
  let axes: AxesSummary | null = null

  if (body.level === 'strong' && body.composite === true) {
    const hasStep1 = !!body.step1Phone || !!body.step1Camera
    const hasStep2 = !!body.step2
    if (!hasStep1 && !hasStep2) return { ok: false, error: 'bad-verdict' }
    if (hasStep1 && (!body.step1Phone || !body.step1Camera)) return { ok: false, error: 'bad-verdict' }

    let step1Pass = true
    let step1Score = 100
    let step1Axes: AxesSummary | null = null
    let phoneDeviceId: string | null = null

    if (hasStep1 && body.step1Phone && body.step1Camera) {
      const phoneRes = verifyDeviceSubmission(body.step1Phone, now, body.challenge.siteKey, body.challenge.ctx)
      if (!phoneRes.ok) return phoneRes
      const camProblem = challengeProblem(body.step1Camera.challenge, now)
      if (camProblem) return { ok: false, error: camProblem }
      if (body.step1Camera.challenge.siteKey !== body.challenge.siteKey) return { ok: false, error: 'site-mismatch' }
      if (body.step1Camera.challenge.ctx !== body.challenge.ctx) return { ok: false, error: 'context-mismatch' }
      if (now - body.step1Camera.challenge.iat < MIN_DURATION_S.quick) return { ok: false, error: 'too-fast' }
      const camEv = validEvidence(body.step1Camera.evidence, 'quick')
      if (!camEv) return { ok: false, error: 'bad-evidence' }

      const camDec = quickDecision(camEv, 'quick')
      const physical: AxesSummary['physical'] = phoneRes.pass && phoneRes.axes?.physical !== 'fail' ? 'pass' : 'fail'
      const phoneReflex: AxesSummary['reflex'] = phoneRes.pass && phoneRes.axes?.reflex !== 'fail' ? 'pass' : 'fail'
      const reflex: AxesSummary['reflex'] = camDec.axes.reflex === 'pass' && phoneReflex === 'pass' ? 'pass' : 'fail'
      const stimulusLocked = camDec.axes.stimulusLocked && (phoneRes.axes?.stimulusLocked ?? phoneRes.pass)
      step1Axes = { cardio: camDec.axes.cardio, reflex, physical, stimulusLocked }
      const tasksOk = camEv.taskCount >= QUICK_MIN_TASKS && camEv.tasksDone === camEv.taskCount
      const camOk = camDec.pass || (camDec.axes.reflex === 'pass' && tasksOk && physical === 'pass')
      step1Pass = phoneRes.pass && camOk && quorum('strong', step1Axes, camEv.tasksDone, camEv.taskCount)
      const camScore = step1Pass && !camDec.pass ? Math.min(100, camDec.score + 15) : camDec.score
      step1Score = Math.max(0, Math.min(100, Math.round(step1Pass ? (camScore + phoneRes.score) / 2 : Math.min(camDec.score, phoneRes.score))))
      phoneDeviceId = phoneRes.deviceId
    }

    if (hasStep2 && body.step2) {
      const hwRes = verifyDeviceSubmission(body.step2, now, body.challenge.siteKey, body.challenge.ctx)
      if (!hwRes.ok) return hwRes
      if (phoneDeviceId && hwRes.deviceId === phoneDeviceId) return { ok: false, error: 'duplicate-device' }
      const hwAxes: AxesSummary = hwRes.axes ?? {
        cardio: hwRes.pass ? 'pass' : 'fail',
        reflex: hwRes.pass ? 'pass' : 'fail',
        physical: hwRes.pass ? 'pass' : 'fail',
        stimulusLocked: hwRes.pass,
      }
      if (hasStep1 && step1Axes) {
        pass = step1Pass && hwRes.pass
        score = Math.max(0, Math.min(100, Math.round(pass ? (step1Score + hwRes.score) / 2 : Math.min(step1Score, hwRes.score))))
        axes = {
          cardio: hwAxes.cardio === 'pass' ? 'pass' : step1Axes.cardio,
          reflex: step1Axes.reflex === 'pass' && hwAxes.reflex === 'pass' ? 'pass' : 'fail',
          physical: step1Axes.physical === 'pass' && hwAxes.physical === 'pass' ? 'pass' : 'fail',
          stimulusLocked: step1Axes.stimulusLocked && hwAxes.stimulusLocked,
        }
        deviceId = hwRes.deviceId
      } else {
        pass = hwRes.pass
        score = hwRes.score
        axes = hwAxes
        deviceId = hwRes.deviceId
      }
    } else {
      pass = step1Pass
      score = step1Score
      axes = step1Axes
      deviceId = phoneDeviceId
    }
  } else if (body.level === 'strong') {
    const dev = verifyDeviceSubmission(body, now)
    if (!dev.ok) return dev
    pass = dev.pass
    score = dev.score
    deviceId = dev.deviceId
    axes = dev.axes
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
    deviceId,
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
