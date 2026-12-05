// Shared by the three functions in /api. No database anywhere: every value the server needs
// later is signed and handed to the browser, then checked when it comes back.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const CHALLENGE_TTL_S = 180
const TOKEN_TTL_S = 120

function secret(name: 'SERVER_SECRET' | 'DEVICE_KEY'): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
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

const now = () => Math.floor(Date.now() / 1000)

export interface Challenge {
  nonce: string
  exp: number
  mac: string
}

export function newChallenge(): Challenge {
  const nonce = randomBytes(16).toString('hex')
  const exp = now() + CHALLENGE_TTL_S
  return { nonce, exp, mac: hmacHex(secret('SERVER_SECRET'), `challenge.${nonce}.${exp}`) }
}

function challengeProblem(c: Challenge | undefined): string | null {
  if (!c || typeof c.nonce !== 'string' || typeof c.exp !== 'number' || typeof c.mac !== 'string') {
    return 'bad-challenge'
  }
  if (!same(c.mac, hmacHex(secret('SERVER_SECRET'), `challenge.${c.nonce}.${c.exp}`))) return 'bad-challenge'
  if (c.exp < now()) return 'challenge-expired'
  return null
}

/** The exact string the device signs. The firmware builds the same one. */
export function deviceMessage(nonce: string, pass: boolean, score: number): string {
  return `${nonce}|${pass ? 1 : 0}|${score}`
}

export interface VerifyRequest {
  challenge: Challenge
  level: 'quick' | 'strong'
  pass: boolean
  score: number
  /** Strong level only: the device's HMAC over deviceMessage(). */
  sig?: string
}

export type VerifyResult = { ok: true; token: string } | { ok: false; error: string }

export function verify(body: VerifyRequest): VerifyResult {
  const problem = challengeProblem(body?.challenge)
  if (problem) return { ok: false, error: problem }
  if (body.level !== 'quick' && body.level !== 'strong') return { ok: false, error: 'bad-level' }
  if (typeof body.pass !== 'boolean' || !Number.isInteger(body.score) || body.score < 0 || body.score > 100) {
    return { ok: false, error: 'bad-verdict' }
  }
  if (body.level === 'strong') {
    const expected = hmacHex(secret('DEVICE_KEY'), deviceMessage(body.challenge.nonce, body.pass, body.score))
    if (typeof body.sig !== 'string' || !same(body.sig.toLowerCase(), expected)) {
      return { ok: false, error: 'bad-signature' }
    }
  }
  const payload = Buffer.from(
    JSON.stringify({
      level: body.level,
      pass: body.pass,
      score: body.score,
      nonce: body.challenge.nonce,
      exp: now() + TOKEN_TTL_S,
    }),
  ).toString('base64url')
  return { ok: true, token: `${payload}.${hmacHex(secret('SERVER_SECRET'), `token.${payload}`)}` }
}

export type SiteVerifyResult =
  | { success: true; human: boolean; level: 'quick' | 'strong'; score: number }
  | { success: false; error: string }

/** What a site's own server calls with the token its page received, as with reCAPTCHA. */
export function siteVerify(token: unknown): SiteVerifyResult {
  if (typeof token !== 'string') return { success: false, error: 'bad-token' }
  const [payload, mac] = token.split('.')
  if (!payload || !mac || !same(mac, hmacHex(secret('SERVER_SECRET'), `token.${payload}`))) {
    return { success: false, error: 'bad-token' }
  }
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString())
  if (data.exp < now()) return { success: false, error: 'token-expired' }
  return { success: true, human: data.pass, level: data.level, score: data.score }
}

// No cookies or accounts are involved, so any page may call these functions.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

/** The answer to a browser asking whether it may call from another address. */
export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS })
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS },
  })
}

export async function readJson(request: Request): Promise<any> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}
