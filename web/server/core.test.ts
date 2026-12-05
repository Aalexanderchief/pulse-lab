import { createHmac } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { deviceMessage, newChallenge, siteVerify, verify } from './core.js'

beforeAll(() => {
  process.env.SERVER_SECRET = 'test-server-secret'
  process.env.DEVICE_KEY = 'test-device-key'
})

const sign = (nonce: string, pass: boolean, score: number, key = 'test-device-key') =>
  createHmac('sha256', key).update(deviceMessage(nonce, pass, score)).digest('hex')

describe('verify', () => {
  it('gives a quick-level token that siteVerify accepts', () => {
    const r = verify({ challenge: newChallenge(), level: 'quick', pass: true, score: 90 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(siteVerify(r.token)).toEqual({ success: true, human: true, level: 'quick', score: 90 })
  })

  it('accepts a verdict the device signed', () => {
    const challenge = newChallenge()
    const r = verify({ challenge, level: 'strong', pass: true, score: 88, sig: sign(challenge.nonce, true, 88) })
    expect(r.ok).toBe(true)
  })

  it('rejects a strong verdict that was edited after signing', () => {
    const challenge = newChallenge()
    const sig = sign(challenge.nonce, false, 20)
    expect(verify({ challenge, level: 'strong', pass: true, score: 95, sig })).toEqual({
      ok: false,
      error: 'bad-signature',
    })
  })

  it('rejects a signature made for another challenge, a wrong key, or none', () => {
    const challenge = newChallenge()
    const other = newChallenge()
    const base = { challenge, level: 'strong' as const, pass: true, score: 88 }
    expect(verify({ ...base, sig: sign(other.nonce, true, 88) }).ok).toBe(false)
    expect(verify({ ...base, sig: sign(challenge.nonce, true, 88, 'guessed-key') }).ok).toBe(false)
    expect(verify(base).ok).toBe(false)
  })

  it('rejects a challenge the server did not issue, and an expired one', () => {
    const challenge = newChallenge()
    expect(verify({ challenge: { ...challenge, nonce: 'ab'.repeat(16) }, level: 'quick', pass: true, score: 1 })).toEqual({
      ok: false,
      error: 'bad-challenge',
    })
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 10 * 60_000)
    expect(verify({ challenge, level: 'quick', pass: true, score: 1 })).toEqual({ ok: false, error: 'challenge-expired' })
    vi.useRealTimers()
  })

  it('rejects malformed bodies without throwing', () => {
    expect(verify(undefined as never).ok).toBe(false)
    expect(verify({ challenge: newChallenge(), level: 'quick', pass: true, score: 150 }).ok).toBe(false)
    expect(verify({ challenge: newChallenge(), level: 'root' as never, pass: true, score: 5 }).ok).toBe(false)
  })
})

describe('device signature', () => {
  it('matches the vectors pinned in device/pi/test_check.py', () => {
    const nonce = '522a0e982f4f7be7d6b91fb8187918c8'
    expect(sign(nonce, true, 92)).toBe('07697cf0494f6559d7eeac5dd0cc39f0ce025022972f5f5f2e5f123aab16ad82')
    expect(sign(nonce, false, 0)).toBe('9cb1e3ea34953963e5b25604cde6074a83524cdfe464cfba1cc83909f661b74e')
  })
})

describe('siteVerify', () => {
  it('rejects an edited token and an expired one', () => {
    const r = verify({ challenge: newChallenge(), level: 'quick', pass: false, score: 10 })
    if (!r.ok) throw new Error('setup')
    const [payload, mac] = r.token.split('.')
    const forged = Buffer.from(JSON.stringify({ level: 'strong', pass: true, score: 100, exp: 9e9 })).toString('base64url')
    expect(siteVerify(`${forged}.${mac}`).success).toBe(false)
    expect(siteVerify(`${payload}.`).success).toBe(false)
    expect(siteVerify(42).success).toBe(false)
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 10 * 60_000)
    expect(siteVerify(r.token)).toEqual({ success: false, error: 'token-expired' })
    vi.useRealTimers()
  })

  it('reports a failed check as not human', () => {
    const r = verify({ challenge: newChallenge(), level: 'quick', pass: false, score: 10 })
    if (!r.ok) throw new Error('setup')
    expect(siteVerify(r.token)).toMatchObject({ success: true, human: false })
  })
})
