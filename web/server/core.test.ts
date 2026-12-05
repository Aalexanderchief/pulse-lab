import { createHmac, createHash } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  CHALLENGE_TTL_S,
  TOKEN_TTL_S,
  deriveDeviceKey,
  deviceMessage,
  newChallenge,
  siteVerify,
  verify,
  type AxesSummary,
  type Evidence,
} from './core.js'

const BANK_CTX = createHash('sha256').update('meridian-bank|wire|EUR250000|Hartwell').digest('hex')
const COFFEE_CTX = createHash('sha256').update('meridian-bank|card|EUR5|Cafe').digest('hex')

const PASS_AXES: AxesSummary = { cardio: 'pass', reflex: 'pass', physical: 'na', stimulusLocked: true }
const STRONG_AXES: AxesSummary = { cardio: 'pass', reflex: 'pass', physical: 'pass', stimulusLocked: true }

const QUICK_EVIDENCE: Evidence = {
  bpm: 72,
  pulsePresent: true,
  rhythm: 'variable',
  hrDelta: 3,
  reactions: 3,
  stimulusCount: 3,
  axes: PASS_AXES,
}

const FAST_EVIDENCE: Evidence = {
  bpm: null,
  pulsePresent: false,
  rhythm: 'none',
  hrDelta: null,
  reactions: 1,
  stimulusCount: 1,
  axes: { cardio: 'fail', reflex: 'pass', physical: 'na', stimulusLocked: true },
}

beforeAll(() => {
  process.env.SERVER_SECRET = 'test-server-secret'
  process.env.DEVICE_MASTER_KEY = 'test-master-key'
  process.env.BANK_SITE_SECRET = 'test-bank-secret'
})

beforeEach(() => {
  process.env.DEVICE_MASTER_KEY = 'test-master-key'
  process.env.REVOKED_DEVICES = 'pulse-revoked-01'
  delete process.env.REQUIRE_SITE_SECRET
})

function signStrong(nonce: string, ctx: string, deviceId: string, pass: boolean, score: number, overrideKey?: string): string {
  const key = overrideKey ?? deriveDeviceKey(deviceId)
  return createHmac('sha256', key).update(deviceMessage(nonce, ctx, deviceId, pass, score)).digest('hex')
}

describe('challenge & verify', () => {
  it('issues bound challenges and rejects invalid siteKey / ctx (blocks delimiter injection)', () => {
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: BANK_CTX }, 1000)
    expect(c.siteKey).toBe('meridian-bank')
    expect(c.ctx).toBe(BANK_CTX)
    expect(c.iat).toBe(1000)
    expect(c.exp).toBe(1000 + CHALLENGE_TTL_S)
    expect(() => newChallenge({ siteKey: 'bad|site' })).toThrow('bad-site-key')
    expect(() => newChallenge({ ctx: 'not-hex|inject' })).toThrow('bad-ctx')
  })

  it('rejects instant submissions via MIN_DURATION_S (too-fast)', () => {
    const c = newChallenge({}, 1000)
    expect(verify({ challenge: c, level: 'fast', evidence: FAST_EVIDENCE }, 1000)).toEqual({ ok: false, error: 'too-fast' })
    expect(verify({ challenge: c, level: 'quick', evidence: QUICK_EVIDENCE }, 1002)).toEqual({ ok: false, error: 'too-fast' })
    const sig = signStrong(c.nonce, c.ctx, 'pulse-pi-01', true, 92)
    expect(verify({ challenge: c, level: 'strong', deviceId: 'pulse-pi-01', pass: true, score: 92, sig }, 1002)).toEqual({
      ok: false,
      error: 'too-fast',
    })
  })

  it('evaluates fast (2-3s) and quick checks server-side from aggregate evidence', () => {
    const cFast = newChallenge({ siteKey: 'blog.example' }, 1000)
    const fast = verify({ challenge: cFast, level: 'fast', evidence: FAST_EVIDENCE }, 1002)
    expect(fast.ok).toBe(true)
    if (fast.ok) {
      expect(siteVerify({ token: fast.token, expectedSiteKey: 'blog.example' }, 1003)).toMatchObject({
        success: true,
        human: true,
        level: 'fast',
        siteKey: 'blog.example',
      })
    }

    const cQuick = newChallenge({ siteKey: 'pulse-demo' }, 1000)
    const quick = verify({ challenge: cQuick, level: 'quick', evidence: QUICK_EVIDENCE }, 1010)
    expect(quick.ok).toBe(true)
    if (quick.ok) {
      expect(siteVerify({ token: quick.token }, 1011)).toMatchObject({
        success: true,
        human: true,
        level: 'quick',
        score: 100,
      })
    }
  })

  it('recomputes failed verdict even if client claims axes pass with out-of-range BPM or zero reactions', () => {
    const c = newChallenge({}, 1000)
    const forgedEvidence: Evidence = {
      bpm: 10, // outside 45-180
      pulsePresent: true,
      rhythm: 'variable',
      hrDelta: 0,
      reactions: 0,
      stimulusCount: 3,
      axes: PASS_AXES,
    }
    const r = verify({ challenge: c, level: 'quick', evidence: forgedEvidence }, 1010)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(siteVerify(r.token, 1011)).toMatchObject({ success: true, human: false, score: 0 })
  })

  it('accepts strong verdict signed with per-device derived key and rejects tampering or wrong device', () => {
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: BANK_CTX }, 1000)
    const sig = signStrong(c.nonce, c.ctx, 'pulse-pi-01', true, 94)
    const ok = verify(
      { challenge: c, level: 'strong', deviceId: 'pulse-pi-01', pass: true, score: 94, sig, axes: STRONG_AXES },
      1012,
    )
    expect(ok.ok).toBe(true)

    // Tampered score/pass fails
    const badSig = signStrong(c.nonce, c.ctx, 'pulse-pi-01', false, 20)
    expect(
      verify({ challenge: c, level: 'strong', deviceId: 'pulse-pi-01', pass: true, score: 99, sig: badSig }, 1012),
    ).toEqual({ ok: false, error: 'bad-signature' })

    // Key from another deviceId fails (compromise isolation)
    const otherKey = deriveDeviceKey('pulse-esp-01')
    const crossSig = signStrong(c.nonce, c.ctx, 'pulse-pi-01', true, 94, otherKey)
    expect(
      verify({ challenge: c, level: 'strong', deviceId: 'pulse-pi-01', pass: true, score: 94, sig: crossSig }, 1012),
    ).toEqual({ ok: false, error: 'bad-signature' })
  })

  it('accepts the Android OS-Enclave (pulse-phone-01) on a 2-axis quorum with its own derived key', () => {
    const dev = 'pulse-phone-01'
    const key = deriveDeviceKey(dev)
    expect(key).toBe(createHmac('sha256', 'test-master-key').update(dev).digest('hex'))
    expect(key).not.toBe(deriveDeviceKey('pulse-pi-01'))

    const axes: AxesSummary = { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true }
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: BANK_CTX }, 1000)
    const request = { challenge: c, level: 'strong' as const, deviceId: dev, pass: true, score: 88, axes }

    // Another device's key cannot sign for the phone.
    const crossSig = signStrong(c.nonce, c.ctx, dev, true, 88, deriveDeviceKey('pulse-pi-01'))
    expect(verify({ ...request, sig: crossSig }, 1012)).toEqual({ ok: false, error: 'bad-signature' })

    const v = verify({ ...request, sig: signStrong(c.nonce, c.ctx, dev, true, 88, key) }, 1012)
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(
      siteVerify({ token: v.token, expectedSiteKey: 'meridian-bank', expectedCtx: BANK_CTX, siteSecret: 'test-bank-secret' }, 1013),
    ).toMatchObject({ success: true, human: true, level: 'strong', score: 88, deviceId: dev, axes })
  })

  it('rejects a revoked deviceId even with a valid signature', () => {
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: BANK_CTX }, 1000)
    const sig = signStrong(c.nonce, c.ctx, 'pulse-revoked-01', true, 90)
    expect(verify({ challenge: c, level: 'strong', deviceId: 'pulse-revoked-01', pass: true, score: 90, sig }, 1012)).toEqual({
      ok: false,
      error: 'device-revoked',
    })
  })

  it('rejects bad or expired challenges and malformed bodies', () => {
    const c = newChallenge({}, 1000)
    expect(verify({ challenge: { ...c, nonce: 'ab'.repeat(16) }, level: 'fast', evidence: FAST_EVIDENCE }, 1002)).toEqual({
      ok: false,
      error: 'bad-challenge',
    })
    expect(verify({ challenge: c, level: 'fast', evidence: FAST_EVIDENCE }, 1000 + CHALLENGE_TTL_S + 1)).toEqual({
      ok: false,
      error: 'challenge-expired',
    })
    expect(verify(undefined as never, 1010).ok).toBe(false)
    expect(verify({ challenge: c, level: 'root' as never, evidence: FAST_EVIDENCE } as never, 1010).ok).toBe(false)
  })
})

describe('pinned device signature vectors', () => {
  it('produces stable canonical message and deterministic per-device HMAC vectors', () => {
    const nonce = '522a0e982f4f7be7d6b91fb8187918c8'
    const ctx = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const dev = 'pulse-pi-01'
    expect(deviceMessage(nonce, ctx, dev, true, 92)).toBe(`${nonce}|${ctx}|${dev}|1|92`)
    expect(deriveDeviceKey(dev)).toBe(createHmac('sha256', 'test-master-key').update(dev).digest('hex'))
    // Exact hex vectors pinned identically in device/pi/test_check.py and device/esp32/test/test_hmac.cpp
    const directPass = createHmac('sha256', 'test-device-key').update(deviceMessage(nonce, '', 'pulse-01', true, 92)).digest('hex')
    const directFail = createHmac('sha256', 'test-device-key').update(deviceMessage(nonce, ctx, 'pulse-01', false, 0)).digest('hex')
    const derivedPass = createHmac('sha256', deriveDeviceKey(dev)).update(deviceMessage(nonce, ctx, dev, true, 92)).digest('hex')
    expect(directPass).toBe('3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44')
    expect(directFail).toBe('4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2')
    expect(derivedPass).toBe('2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53')
  })
})

describe('siteVerify', () => {
  it('enforces expectedSiteKey, expectedCtx (blocks EUR5 -> EUR250k swap), siteSecret, and expiry', () => {
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: COFFEE_CTX }, 1000)
    const sig = signStrong(c.nonce, c.ctx, 'pulse-pi-01', true, 95)
    const v = verify({ challenge: c, level: 'strong', deviceId: 'pulse-pi-01', pass: true, score: 95, sig, axes: STRONG_AXES }, 1010)
    if (!v.ok) throw new Error('setup failed')

    // Valid for coffee context
    expect(
      siteVerify(
        { token: v.token, expectedSiteKey: 'meridian-bank', expectedCtx: COFFEE_CTX, siteSecret: 'test-bank-secret' },
        1012,
      ),
    ).toMatchObject({ success: true, human: true, level: 'strong', deviceId: 'pulse-pi-01', nonce: c.nonce })

    // Swapped to EUR 250k wire context -> rejected!
    expect(siteVerify({ token: v.token, expectedSiteKey: 'meridian-bank', expectedCtx: BANK_CTX }, 1012)).toEqual({
      success: false,
      error: 'context-mismatch',
    })

    // Wrong site -> rejected!
    expect(siteVerify({ token: v.token, expectedSiteKey: 'other-bank' }, 1012)).toEqual({
      success: false,
      error: 'site-mismatch',
    })

    // Wrong siteSecret -> rejected!
    expect(siteVerify({ token: v.token, siteSecret: 'wrong-secret' }, 1012)).toEqual({
      success: false,
      error: 'bad-site-secret',
    })

    // Extra segment / tampering / expiry
    expect(siteVerify(`${v.token}.extra`, 1012)).toEqual({ success: false, error: 'bad-token' })
    expect(siteVerify(v.token, 1010 + TOKEN_TTL_S + 1)).toEqual({ success: false, error: 'token-expired' })
  })
})
