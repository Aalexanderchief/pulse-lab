import { createHash, createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHALLENGE_TTL_S, deriveDeviceKey, deviceMessage, newChallenge, siteVerify, TOKEN_TTL_S, verify, type Evidence } from './core.js'
import { quickDecision } from './protocol.js'

const T0 = 1_800_000_000 // seconds; every call gets its own clock
const LATER = T0 + 20 // a check takes about 20 s
const WIRE = createHash('sha256').update('meridian-bank|wire|EUR250000|Hartwell').digest('hex')
const COFFEE = createHash('sha256').update('meridian-bank|card|EUR5|Cafe').digest('hex')

const ALIVE: Evidence = { pulsePresent: true, bpm: 72, reactions: 2, stimulusCount: 2, hrJumps: 0, tasksDone: 2, taskCount: 2 }

beforeEach(() => {
  process.env.SERVER_SECRET = 'test-server-secret'
  process.env.DEVICE_MASTER_KEY = 'test-master-key'
  process.env.REVOKED_DEVICES = 'pulse-revoked-01'
  delete process.env.DEVICE_KEY
  delete process.env.SITE_SECRET
  delete process.env.REQUIRE_SITE_SECRET
})
afterEach(() => {
  delete process.env.DEVICE_MASTER_KEY
})

const sign = (nonce: string, ctx: string, deviceId: string, pass: boolean, score: number, key = deriveDeviceKey(deviceId)) =>
  createHmac('sha256', key).update(deviceMessage(nonce, ctx, deviceId, pass, score)).digest('hex')

function strong(o: { ctx?: string; deviceId?: string; pass?: boolean; score?: number; sig?: string; signedPass?: boolean; signedScore?: number } = {}) {
  const challenge = newChallenge({ siteKey: 'meridian-bank', ctx: o.ctx ?? WIRE }, T0)
  const deviceId = o.deviceId ?? 'pulse-esp-01'
  const pass = o.pass ?? true
  const score = o.score ?? 92
  const sig = o.sig ?? sign(challenge.nonce, challenge.ctx, deviceId, o.signedPass ?? pass, o.signedScore ?? score)
  return { challenge, level: 'strong' as const, deviceId, pass, score, sig }
}

describe('challenge', () => {
  it('binds the site and the transaction, and refuses shapes that could change what is signed', () => {
    const c = newChallenge({ siteKey: 'meridian-bank', ctx: WIRE.toUpperCase() }, T0)
    expect(c).toMatchObject({ siteKey: 'meridian-bank', ctx: WIRE, iat: T0, exp: T0 + CHALLENGE_TTL_S })
    expect(c.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(newChallenge({}, T0)).toMatchObject({ siteKey: 'pulse-demo', ctx: '' })
    expect(() => newChallenge({ siteKey: 'bank|evil' })).toThrow('bad-site-key')
    expect(() => newChallenge({ ctx: 'abc' })).toThrow('bad-ctx')
    expect(() => newChallenge({ ctx: `${WIRE.slice(1)}|` })).toThrow('bad-ctx')
  })

  it('refuses a challenge the server did not issue, one edited, an expired one and an answer that came too fast', () => {
    const body = strong()
    expect(verify({ ...body, challenge: { ...body.challenge, nonce: 'ab'.repeat(16) } }, LATER)).toEqual({ ok: false, error: 'bad-challenge' })
    expect(verify({ ...body, challenge: { ...body.challenge, ctx: COFFEE } }, LATER)).toEqual({ ok: false, error: 'bad-challenge' })
    expect(verify(body, T0 + CHALLENGE_TTL_S + 1)).toEqual({ ok: false, error: 'challenge-expired' })
    expect(verify(body, T0 + 2)).toEqual({ ok: false, error: 'too-fast' })
  })
})

describe('strong level', () => {
  it('accepts what the device signed, with its own key', () => {
    const r = verify(strong(), LATER)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(siteVerify({ token: r.token, expectedSiteKey: 'meridian-bank', expectedCtx: WIRE }, LATER)).toMatchObject({
      success: true,
      human: true,
      level: 'strong',
      score: 92,
      deviceId: 'pulse-esp-01',
      ctx: WIRE,
    })
  })

  it('refuses a verdict edited after signing, a key of another device, and a device on the revoked list', () => {
    expect(verify(strong({ signedPass: false, signedScore: 20 }), LATER)).toEqual({ ok: false, error: 'bad-signature' })
    // A key taken from one device cannot sign for another.
    const c = strong({ deviceId: 'pulse-pi-01' })
    const stolen = sign(c.challenge.nonce, c.challenge.ctx, 'pulse-pi-01', true, 92, deriveDeviceKey('pulse-esp-01'))
    expect(verify({ ...c, sig: stolen }, LATER)).toEqual({ ok: false, error: 'bad-signature' })
    expect(verify(strong({ sig: sign('ab'.repeat(16), WIRE, 'pulse-esp-01', true, 92) }), LATER)).toEqual({ ok: false, error: 'bad-signature' })
    expect(verify(strong({ deviceId: 'pulse-revoked-01' }), LATER)).toEqual({ ok: false, error: 'device-revoked' })
    expect(verify(strong({ deviceId: 'pulse|01' }), LATER)).toEqual({ ok: false, error: 'bad-device-id' })
  })

  it('without DEVICE_MASTER_KEY, every device shares DEVICE_KEY (the setup before v0.2)', () => {
    delete process.env.DEVICE_MASTER_KEY
    process.env.DEVICE_KEY = 'test-device-key'
    expect(deriveDeviceKey('pulse-esp-01')).toBe('test-device-key')
    expect(verify(strong(), LATER).ok).toBe(true)
  })

  it('a signature for a coffee does not approve a wire transfer', () => {
    const coffee = strong({ ctx: COFFEE })
    const wire = newChallenge({ siteKey: 'meridian-bank', ctx: WIRE }, T0)
    expect(verify({ ...coffee, challenge: wire }, LATER)).toEqual({ ok: false, error: 'bad-signature' })
    // And a token for the coffee is refused by a bank expecting the wire.
    const r = verify(coffee, LATER)
    if (!r.ok) throw new Error('setup')
    expect(siteVerify({ token: r.token, expectedCtx: WIRE }, LATER)).toEqual({ success: false, error: 'context-mismatch' })
    expect(siteVerify({ token: r.token, expectedSiteKey: 'other-site' }, LATER)).toEqual({ success: false, error: 'site-mismatch' })
  })
})

describe('quick level', () => {
  it('decides from the counts by the same rule as the screen, never from a pass the browser claims', () => {
    const challenge = newChallenge({}, T0)
    const r = verify({ challenge, level: 'quick', evidence: ALIVE }, LATER)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const site = siteVerify(r.token, LATER)
    expect(site).toMatchObject({ success: true, human: true, level: 'quick', deviceId: null })
    if (site.success) expect(site.score).toBe(quickDecision(ALIVE).score)
    expect(site).toMatchObject({ axes: { cardio: 'pass', reflex: 'pass', physical: 'na', stimulusLocked: true } })

    const missed = verify({ challenge, level: 'quick', evidence: { ...ALIVE, tasksDone: 1 } }, LATER)
    if (!missed.ok) throw new Error('setup')
    expect(siteVerify(missed.token, LATER)).toMatchObject({ success: true, human: false })
  })

  it('refuses counts no real check gives', () => {
    const challenge = newChallenge({}, T0)
    const bad = (evidence: unknown) => verify({ challenge, level: 'quick', evidence: evidence as Evidence }, LATER)
    expect(bad(undefined)).toEqual({ ok: false, error: 'bad-evidence' })
    expect(bad({ ...ALIVE, reactions: 3 })).toEqual({ ok: false, error: 'bad-evidence' }) // more reactions than flashes
    expect(bad({ ...ALIVE, stimulusCount: 1, reactions: 1 })).toEqual({ ok: false, error: 'bad-evidence' }) // fewer flashes than the check gives
    expect(bad({ ...ALIVE, taskCount: 0, tasksDone: 0 })).toEqual({ ok: false, error: 'bad-evidence' })
    expect(bad({ ...ALIVE, bpm: Number.NaN })).toEqual({ ok: false, error: 'bad-evidence' })
    expect(bad({ ...ALIVE, pass: true, score: 100, pulsePresent: 'yes' })).toEqual({ ok: false, error: 'bad-evidence' })
  })

  it('refuses a pulse outside a human range and an even rhythm, whatever the browser says', () => {
    const challenge = newChallenge({}, T0)
    const site = (evidence: Evidence) => {
      const r = verify({ challenge, level: 'quick', evidence }, LATER)
      if (!r.ok) throw new Error(r.error)
      return siteVerify(r.token, LATER)
    }
    expect(site({ ...ALIVE, bpm: 10 })).toMatchObject({ success: true, human: false, axes: { cardio: 'fail' } })
    // Beats too even for a heart: a warning, and the quick level needs a real pulse.
    expect(site({ ...ALIVE, pulsePresent: false, rhythm: 'regular' })).toMatchObject({ success: true, human: false, axes: { cardio: 'warn' } })
    expect(verify({ challenge, level: 'quick', evidence: { ...ALIVE, rhythm: 'flat' as never } }, LATER)).toEqual({ ok: false, error: 'bad-evidence' })
  })

  it('refuses malformed bodies without throwing', () => {
    expect(verify(undefined as never, LATER).ok).toBe(false)
    expect(verify({ challenge: newChallenge({}, T0), level: 'root' } as never, LATER).ok).toBe(false)
  })

  it('excludes pulse from quorum and score when pulseMeasured is false (camera pulse disabled)', () => {
    const challenge = newChallenge({}, T0)
    const camOnly: Evidence = {
      pulseMeasured: false,
      pulsePresent: false,
      bpm: null,
      rhythm: 'none',
      reactions: 2,
      stimulusCount: 2,
      hrJumps: 0,
      tasksDone: 2,
      taskCount: 2,
    }
    const r = verify({ challenge, level: 'quick', evidence: camOnly }, LATER)
    if (!r.ok) throw new Error(r.error)
    expect(siteVerify(r.token, LATER)).toMatchObject({
      success: true,
      human: true,
      score: 100,
      axes: { cardio: 'na', reflex: 'pass', physical: 'na', stimulusLocked: true },
    })

    // Still fails closed when reactions or tasks are missed
    const noReflex = verify({ challenge, level: 'quick', evidence: { ...camOnly, reactions: 0 } }, LATER)
    if (!noReflex.ok) throw new Error(noReflex.error)
    expect(siteVerify(noReflex.token, LATER)).toMatchObject({ success: true, human: false, score: 50 })

    // Fast level scores 100 without pulse penalty when pulseMeasured is false
    const fast = verify({ challenge, level: 'fast', evidence: { ...camOnly, reactions: 1, stimulusCount: 1, tasksDone: 0, taskCount: 0 } }, T0 + 3)
    if (!fast.ok) throw new Error(fast.error)
    expect(siteVerify(fast.token, T0 + 3)).toMatchObject({ success: true, human: true, score: 100, axes: { cardio: 'na', reflex: 'pass' } })

    // Invalid pulseMeasured type is refused
    expect(verify({ challenge, level: 'quick', evidence: { ...camOnly, pulseMeasured: 'no' as never } }, LATER)).toEqual({
      ok: false,
      error: 'bad-evidence',
    })
  })
})

describe('fast level', () => {
  it('passes on one reflex to one flash, a few seconds after the challenge', () => {
    const challenge = newChallenge({ siteKey: 'blog.example' }, T0)
    const evidence: Evidence = { pulsePresent: false, bpm: null, rhythm: 'none', reactions: 1, stimulusCount: 1, hrJumps: 0, tasksDone: 0, taskCount: 0 }
    expect(verify({ challenge, level: 'fast', evidence }, T0)).toEqual({ ok: false, error: 'too-fast' })
    const r = verify({ challenge, level: 'fast', evidence }, T0 + 3)
    if (!r.ok) throw new Error(r.error)
    expect(siteVerify({ token: r.token, expectedSiteKey: 'blog.example' }, T0 + 3)).toMatchObject({ success: true, human: true, level: 'fast', score: 65 })
    const none = verify({ challenge, level: 'fast', evidence: { ...evidence, reactions: 0 } }, T0 + 3)
    if (!none.ok) throw new Error(none.error)
    expect(siteVerify(none.token, T0 + 3)).toMatchObject({ success: true, human: false })
    expect(verify({ challenge, level: 'fast', evidence: { ...evidence, stimulusCount: 0, reactions: 0 } }, T0 + 3)).toEqual({ ok: false, error: 'bad-evidence' })
  })
})

describe('Android phone', () => {
  it("signs with its own key and passes on reflex and the phone's proof of a body, with no pulse sensor", () => {
    const deviceId = 'pulse-phone-01'
    const axes = { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true } as const
    const body = { ...strong({ deviceId, score: 88 }), axes }
    const r = verify(body, LATER)
    if (!r.ok) throw new Error(r.error)
    expect(siteVerify(r.token, LATER)).toMatchObject({ success: true, human: true, deviceId, axes })
    const other = sign(body.challenge.nonce, body.challenge.ctx, deviceId, true, 88, deriveDeviceKey('pulse-pi-01'))
    expect(verify({ ...body, sig: other }, LATER)).toEqual({ ok: false, error: 'bad-signature' })
  })
})

describe('composite strong verification', () => {
  it('mints one composite token for Step 1 (Phone + Camera) and fails closed if camera misses tasks or pupil reflex', () => {
    const phoneSub = strong({ deviceId: 'pulse-phone-01', score: 100 })
    const camChallenge = newChallenge({ siteKey: 'meridian-bank', ctx: WIRE }, T0)
    const camNoPulse: Evidence = { pulsePresent: false, bpm: null, rhythm: 'none', reactions: 2, stimulusCount: 2, hrJumps: 0, tasksDone: 2, taskCount: 2 }

    // Passes on 2-of-3 quorum (signed phone physical + reflex, camera pupil reflex + 2/2 tasks)
    const r = verify(
      {
        challenge: phoneSub.challenge,
        level: 'strong',
        composite: true,
        step1Phone: { ...phoneSub, axes: { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true } },
        step1Camera: { challenge: camChallenge, evidence: camNoPulse },
      },
      LATER,
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(siteVerify({ token: r.token, expectedSiteKey: 'meridian-bank', expectedCtx: WIRE }, LATER)).toMatchObject({
      success: true,
      human: true,
      level: 'strong',
      deviceId: 'pulse-phone-01',
    })

    // Fails closed if camera got 0 reactions (even though phone signed pass: true!)
    const failedCam = verify(
      {
        challenge: phoneSub.challenge,
        level: 'strong',
        composite: true,
        step1Phone: { ...phoneSub, axes: { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true } },
        step1Camera: { challenge: camChallenge, evidence: { ...camNoPulse, reactions: 0 } },
      },
      LATER,
    )
    expect(failedCam.ok).toBe(true)
    if (!failedCam.ok) return
    expect(siteVerify({ token: failedCam.token, expectedSiteKey: 'meridian-bank', expectedCtx: WIRE }, LATER)).toMatchObject({
      success: true,
      human: false,
    })

    // Rejects reusing the Step 1 phone as Step 2 hardware
    const dup = verify(
      {
        challenge: phoneSub.challenge,
        level: 'strong',
        composite: true,
        step1Phone: { ...phoneSub, axes: { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true } },
        step1Camera: { challenge: camChallenge, evidence: camNoPulse },
        step2: strong({ deviceId: 'pulse-phone-01', score: 95 }),
      },
      LATER,
    )
    expect(dup).toEqual({ ok: false, error: 'duplicate-device' })

    // With camera pulse disabled (pulseMeasured: false), Step 1 reports cardio: 'na' and full 100 score
    const noCamPulse = verify(
      {
        challenge: phoneSub.challenge,
        level: 'strong',
        composite: true,
        step1Phone: { ...phoneSub, axes: { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true } },
        step1Camera: { challenge: camChallenge, evidence: { ...camNoPulse, pulseMeasured: false } },
      },
      LATER,
    )
    expect(noCamPulse.ok).toBe(true)
    if (!noCamPulse.ok) return
    expect(siteVerify({ token: noCamPulse.token, expectedSiteKey: 'meridian-bank', expectedCtx: WIRE }, LATER)).toMatchObject({
      success: true,
      human: true,
      score: 100,
      axes: { cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true },
    })
  })
})

describe('device signature', () => {
  // Pinned in device/esp32/test/test_hmac.cpp, device/pi/test_check.py and the Android app's tests too.
  it('matches the vectors every device is tested against', () => {
    const nonce = '522a0e982f4f7be7d6b91fb8187918c8'
    const ctx = 'a'.repeat(64)
    expect(sign(nonce, '', 'pulse-01', true, 92, 'test-device-key')).toBe('3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44')
    expect(sign(nonce, ctx, 'pulse-01', false, 0, 'test-device-key')).toBe('4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2')
    expect(deriveDeviceKey('pulse-pi-01')).toBe(createHmac('sha256', 'test-master-key').update('pulse-pi-01').digest('hex'))
    expect(sign(nonce, ctx, 'pulse-pi-01', true, 92)).toBe('2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53')
  })
})

describe('siteVerify', () => {
  it('refuses an edited token, an expired one and anything else', () => {
    const r = verify(strong(), LATER)
    if (!r.ok) throw new Error('setup')
    const [payload, mac] = r.token.split('.')
    const forged = Buffer.from(JSON.stringify({ level: 'strong', pass: true, score: 100, exp: 9e9 })).toString('base64url')
    expect(siteVerify(`${forged}.${mac}`, LATER).success).toBe(false)
    expect(siteVerify(`${payload}.`, LATER).success).toBe(false)
    expect(siteVerify(`${r.token}.x`, LATER).success).toBe(false)
    expect(siteVerify(42, LATER).success).toBe(false)
    expect(siteVerify(r.token, LATER + TOKEN_TTL_S + 1)).toEqual({ success: false, error: 'token-expired' })
  })

  it("checks the site's own secret when it sends one, and can require it", () => {
    const r = verify(strong(), LATER)
    if (!r.ok) throw new Error('setup')
    process.env.SITE_SECRET = 'bank-secret'
    expect(siteVerify({ token: r.token, siteSecret: 'bank-secret' }, LATER).success).toBe(true)
    expect(siteVerify({ token: r.token, siteSecret: 'guess' }, LATER)).toEqual({ success: false, error: 'bad-site-secret' })
    process.env.REQUIRE_SITE_SECRET = '1'
    expect(siteVerify({ token: r.token }, LATER)).toEqual({ success: false, error: 'missing-site-secret' })
  })
})
