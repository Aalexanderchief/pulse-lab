import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveDeviceKey, newChallenge, siteVerify, verify } from '../../server/core'
import { analysePulse } from '../signal/peaks'
import { simulatedDevice } from './device-sim'
import { DEFAULT_SIM_CAPS, type DeviceVerdict, type SimCaps, type SimProfile } from './device-types'

const MASTER = 'test-device-master-key'
const CTX = 'ab'.repeat(32)
const NOW = 1_800_000_000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
  vi.stubEnv('VITE_DEV_DEVICE_MASTER_KEY', MASTER)
  vi.stubEnv('DEV', true)
  process.env.DEVICE_MASTER_KEY = MASTER
  process.env.SERVER_SECRET = 'test-server-secret'
  process.env.REVOKED_DEVICES = 'pulse-revoked-01'
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  delete process.env.DEVICE_MASTER_KEY
  delete process.env.SERVER_SECRET
  delete process.env.REVOKED_DEVICES
})

/** A verdict as the browser forwards it to the server. */
const signature = (v: DeviceVerdict) => ({ deviceId: v.deviceId, pass: v.pass, score: v.score, axes: v.axes, sig: v.sig })

/** The strong check's first step: a simulated phone held by a living hand, on the same challenge. */
async function phoneStep(challenge: { nonce: string; ctx: string }, profile: SimProfile = 'living'): Promise<DeviceVerdict> {
  const phone = simulatedDevice({ profile, caps: DEFAULT_SIM_CAPS, phone: true })
  let done: (v: DeviceVerdict) => void
  const signed = new Promise<DeviceVerdict>((resolve) => (done = resolve))
  phone.handlers = { onVerdict: (v) => done(v) }
  phone.start(challenge.nonce, challenge.ctx)
  await vi.advanceTimersByTimeAsync(40_000)
  return signed
}

async function check(profile: SimProfile, caps: Partial<SimCaps> = {}) {
  const device = simulatedDevice({ profile, caps: { ...DEFAULT_SIM_CAPS, ...caps } })
  const challenge = newChallenge({ siteKey: 'meridian-bank', ctx: CTX }, NOW)
  const phone = await phoneStep(challenge)
  const samples = { t: [] as number[], p: [] as number[], m: [] as number[] }
  const stimuli: number[] = []
  const reactions: number[] = []
  let done: (v: DeviceVerdict) => void
  const signed = new Promise<DeviceVerdict>((resolve) => (done = resolve))
  device.handlers = {
    onSample: (t, p, m) => {
      samples.t.push(t)
      samples.p.push(p)
      samples.m.push(m)
    },
    onStimulus: (_i, _side, ms) => stimuli.push(ms),
    onReaction: (i) => reactions.push(i),
    onVerdict: (v) => done(v),
  }
  device.start(challenge.nonce, challenge.ctx)
  await vi.advanceTimersByTimeAsync(40_000)
  const verdict = await signed
  const answer = verify({ challenge, level: 'strong', devices: [signature(phone), signature(verdict)] }, NOW + 11)
  expect(vi.getTimerCount()).toBe(0)
  return { device, challenge, phone, verdict, answer, samples, stimuli, reactions }
}

describe('Virtual Hardware Enclave', () => {
  it('is always marked as simulated', () => {
    const device = simulatedDevice({ profile: 'living', caps: DEFAULT_SIM_CAPS })
    expect(device.simulated).toBe(true)
    expect(device.hello.sim).toBe(true)
  })

  it('living: passes all three axes and the server accepts its signature', async () => {
    const r = await check('living')
    expect(r.verdict.axes).toMatchObject({ cardio: 'pass', reflex: 'pass', physical: 'pass', stimulusLocked: true })
    expect(r.verdict.pass).toBe(true)
    expect(r.verdict.score).toBeGreaterThanOrEqual(90)
    expect(r.stimuli).toHaveLength(3)
    expect(r.reactions).toEqual([0, 1, 2])
    expect(r.answer.ok).toBe(true)
    if (!r.answer.ok) return
    const site = siteVerify({ token: r.answer.token, expectedSiteKey: 'meridian-bank', expectedCtx: CTX }, NOW + 12)
    expect(site).toMatchObject({ success: true, human: true, devices: ['pulse-sim-phone-01', 'pulse-sim-pi-01'] })
  })

  it('living: streams a readable pulse, a faster heart after the first stimulus and a flinch', async () => {
    const r = await check('living')
    const reading = analysePulse(r.samples.t, r.samples.p)
    expect(reading.reason).toBe('')
    expect(reading.rhythm).toBe('variable')
    const at = r.stimuli[0]
    const rate = (from: number, to: number) => {
      const beats = reading.beatTimesMs.filter((b) => b >= from && b <= to)
      return (60_000 * (beats.length - 1)) / (beats[beats.length - 1] - beats[0])
    }
    expect(rate(at + 500, at + 5500) - rate(at - 5000, at)).toBeGreaterThanOrEqual(2)
    expect(Math.max(...r.samples.m)).toBeGreaterThan(0.3)
  })

  it('augmented: flat paced rhythm only warns, reflex and physicality carry it', async () => {
    const r = await check('augmented')
    expect(r.verdict.axes).toMatchObject({ cardio: 'warn', reflex: 'pass', physical: 'pass' })
    expect(r.verdict.pass).toBe(true)
    expect(r.verdict.bpm).toBe(67)
    expect(r.answer.ok).toBe(true)
    expect(analysePulse(r.samples.t, r.samples.p).rhythm).toBe('regular')
  })

  it('deepfake: fails every axis', async () => {
    const r = await check('deepfake')
    expect(r.verdict.axes).toMatchObject({ cardio: 'fail', reflex: 'fail', physical: 'fail', stimulusLocked: false })
    expect(r.verdict).toMatchObject({ pass: false, score: 0, bpm: 0, reactions: 0 })
    expect(analysePulse(r.samples.t, r.samples.p).present).toBe(false)
    // The signature is genuine: the server passes the failure on to the site.
    expect(r.answer.ok).toBe(true)
  })

  it('replay: a real pulse, but nothing locked to the stimuli', async () => {
    const r = await check('replay')
    expect(r.verdict.axes).toMatchObject({ cardio: 'pass', reflex: 'fail', physical: 'fail', stimulusLocked: false })
    expect(r.verdict.pass).toBe(false)
    expect(r.reactions).toEqual([])
    expect(analysePulse(r.samples.t, r.samples.p).present).toBe(true)
  })

  it('revoked: passes on the device and is refused by the server', async () => {
    const r = await check('revoked')
    expect(r.verdict).toMatchObject({ deviceId: 'pulse-revoked-01', pass: true })
    expect(r.answer).toEqual({ ok: false, error: 'device-revoked' })
  })

  it('signs with the per-device key exactly as the server derives it', async () => {
    const { verdict, challenge } = await check('living')
    const { createHmac } = await import('node:crypto')
    const message = `${challenge.nonce}|${CTX}|${verdict.deviceId}|1|${verdict.score}`
    expect(verdict.sig).toBe(createHmac('sha256', deriveDeviceKey(verdict.deviceId)).update(message).digest('hex'))
    expect(verdict.sig).not.toBe(createHmac('sha256', MASTER).update(message).digest('hex'))
  })

  it('cannot be turned into a pass in the browser', async () => {
    const { phone, verdict, challenge } = await check('deepfake')
    const forged = verify({ challenge, level: 'strong', devices: [signature(phone), { ...signature(verdict), pass: true, score: 99 }] }, NOW + 11)
    expect(forged).toEqual({ ok: false, error: 'bad-signature' })
  })

  it('has no usable signature outside development', async () => {
    vi.stubEnv('DEV', false)
    const r = await check('living')
    expect(r.answer).toEqual({ ok: false, error: 'bad-signature' })
  })

  it('reports missing sensors as na and lets the quorum judge what is left', async () => {
    const noBody = await check('augmented', { ir: false, gyro: false })
    expect(noBody.verdict.axes?.physical).toBe('na')
    expect(noBody.verdict.pass).toBe(false)

    const noPulse = await check('living', { pulse: false })
    expect(noPulse.verdict.axes).toMatchObject({ cardio: 'na', reflex: 'pass', physical: 'pass' })
    expect(noPulse.verdict.bpm).toBe(0)
    expect(noPulse.samples.p.every((p) => p === 0)).toBe(true)

    const blind = await check('living', { camera: false, ir: false, gyro: false })
    expect(blind.verdict.axes).toMatchObject({ reflex: 'na', physical: 'na' })
    expect(blind.verdict.pass).toBe(false)
    expect(blind.device.hello).toMatchObject({ camera: false, ir: false, gyro: false, pulse: true, leds: true })
  })

  it('with tasks, as the Pi: a living body follows both instructions, a replay none', async () => {
    const run = async (profile: SimProfile) => {
      const device = simulatedDevice({ profile, caps: DEFAULT_SIM_CAPS, tasks: true })
      expect(device.hello.tasks).toBe(true)
      const given: string[] = []
      const signed = new Promise<DeviceVerdict>((resolve) => {
        device.handlers = { onTask: (_i, kind) => given.push(kind), onVerdict: resolve }
      })
      device.start('ab'.repeat(16), CTX)
      await vi.advanceTimersByTimeAsync(40_000)
      expect(given).toHaveLength(2)
      return signed
    }
    const living = await run('living')
    expect(living.pass).toBe(true)
    expect(living.tasks?.every((t) => t.done)).toBe(true)
    const replay = await run('replay')
    expect(replay.pass).toBe(false)
    expect(replay.tasks?.some((t) => t.done)).toBe(false)
  })

  it('as the phone of step 1: no pulse sensor, passes on the hand reflex and the body in the hand; on a table it fails', async () => {
    const phone = simulatedDevice({ profile: 'living', caps: DEFAULT_SIM_CAPS, phone: true })
    expect(phone.hello).toMatchObject({ id: 'pulse-sim-phone-01', pulse: false, camera: false, gyro: true, sim: true })
    expect(phone.hello.fw.startsWith('android-')).toBe(true)
    const challenge = newChallenge({ siteKey: 'meridian-bank', ctx: CTX }, NOW)
    const held = await phoneStep(challenge)
    expect(held).toMatchObject({ deviceId: 'pulse-sim-phone-01', pass: true, bpm: 0 })
    expect(held.axes).toMatchObject({ cardio: 'na', reflex: 'pass', physical: 'pass' })
    const onTable = await phoneStep(challenge, 'deepfake')
    expect(onTable.pass).toBe(false)
    expect(onTable.axes?.physical).toBe('fail')
  })

  it('close() stops every timer and sends nothing more', async () => {
    const device = simulatedDevice({ profile: 'living', caps: DEFAULT_SIM_CAPS })
    let calls = 0
    device.handlers = { onSample: () => calls++, onStimulus: () => calls++, onVerdict: () => calls++ }
    device.start('0'.repeat(32), '')
    await vi.advanceTimersByTimeAsync(6_000)
    await device.close()
    expect(vi.getTimerCount()).toBe(0)
    const before = calls
    await vi.advanceTimersByTimeAsync(40_000)
    expect(calls).toBe(before)
  })
})
