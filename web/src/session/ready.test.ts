import { describe, expect, it } from 'vitest'
import { CONFIG } from '../signal/config'
import type { PupilPhases } from '../signal/pupil'
import type { StimulusEvidence } from '../signal/verdict'
import { eyesReady, extraFlashReason, type ReadyFrames } from './session'

const NOW = 10_000
const FRAME_MS = 33

/** Three seconds of a still face, eyes open, pupils measured; `change` edits any frame. */
function frames(change: (f: { t: number; blink: number; yaw: number; pitch: number; pupil: number }) => void = () => {}): ReadyFrames {
  const f = { t: [] as number[], blink: [] as number[], yaw: [] as number[], pitch: [] as number[], pupil: [] as number[] }
  for (let t = NOW - 3_000; t <= NOW; t += FRAME_MS) {
    const x = { t, blink: 0.1, yaw: 0.02, pitch: 0.01, pupil: 0.4 }
    change(x)
    f.t.push(x.t)
    f.blink.push(x.blink)
    f.yaw.push(x.yaw)
    f.pitch.push(x.pitch)
    f.pupil.push(x.pupil)
  }
  return f
}

describe('eyesReady', () => {
  it('is ready for a still face with open eyes and measured pupils', () => {
    expect(eyesReady(frames(), NOW)).toBe(true)
  })

  it('waits while the head still moves', () => {
    expect(eyesReady(frames((x) => (x.yaw = 0.02 + (x.t - NOW) / 3_000)), NOW)).toBe(false)
    expect(eyesReady(frames((x) => (x.pitch = x.t > NOW - 300 ? 0.08 : 0.01)), NOW)).toBe(false)
  })

  it('waits after a blink that began in the last moment', () => {
    const blinkAt = NOW - CONFIG.flashReadyMs / 2
    expect(eyesReady(frames((x) => (x.blink = x.t >= blinkAt && x.t < blinkAt + 150 ? 0.8 : 0.1)), NOW)).toBe(false)
    // A blink well before the stretch does not hold it up.
    const early = NOW - 2_000
    expect(eyesReady(frames((x) => (x.blink = x.t >= early && x.t < early + 150 ? 0.8 : 0.1)), NOW)).toBe(true)
  })

  it('waits while the face is lost or the pupils are not measured', () => {
    // No frames in the last 300 ms: the face left the picture.
    const lost = frames()
    const keep = lost.t.findIndex((t) => t > NOW - 300)
    for (const k of ['t', 'blink', 'yaw', 'pitch', 'pupil'] as const) (lost[k] as number[]).length = keep
    expect(eyesReady(lost, NOW)).toBe(false)
    // Pupils measured earlier, but not now (eyes half shut, glare).
    expect(eyesReady(frames((x) => (x.pupil = x.t > NOW - CONFIG.flashReadyMs ? NaN : 0.4)), NOW)).toBe(false)
  })

  it('does not wait for pupils on a camera that never measures them', () => {
    expect(eyesReady(frames((x) => (x.pupil = NaN)), NOW)).toBe(true)
  })
})

describe('extraFlashReason', () => {
  const phases = (drop: number | null, seen: boolean): PupilPhases =>
    ({ base: 0.4, lit: { drop, seen }, after: { drop, seen } }) as unknown as PupilPhases
  const flash = (o: Partial<StimulusEvidence> = {}): StimulusEvidence => ({
    atMs: 0,
    side: 'L',
    blinkMs: null,
    gazeMs: null,
    gazeToward: false,
    deviceMs: null,
    heartRateDelta: null,
    pupil: phases(0.01, false),
    ...o,
  })

  it('adds one when a flash gave no pupil reading while this camera measures pupils', () => {
    expect(extraFlashReason(0, [flash({ pupil: null })], 2, true)).toBe('no pupil')
    // The camera never measured this person's pupils: nothing to replace.
    expect(extraFlashReason(0, [flash({ pupil: null })], 2, false)).toBeNull()
    // Pupil is primary: even if a blink covered the eyes on that flash, still ask for one clean open-eye pupil flash.
    expect(extraFlashReason(0, [flash({ pupil: null, blinkMs: 300 })], 2, true)).toBe('no pupil')
    // Hardware device reaction already counts without needing an extra screen flash.
    expect(extraFlashReason(0, [flash({ pupil: null, deviceMs: 220 })], 2, true)).toBeNull()
  })

  it('adds one when the last planned flash is judged and none got a reaction', () => {
    expect(extraFlashReason(1, [flash(), flash()], 2, true)).toBe('no reaction')
    expect(extraFlashReason(1, [flash({ pupil: phases(0.1, true) }), flash()], 2, true)).toBeNull()
    expect(extraFlashReason(0, [flash()], 2, true)).toBeNull() // not the last one yet
  })

  it('never goes past quickFlashMax', () => {
    const n = CONFIG.quickFlashMax
    expect(extraFlashReason(n - 1, Array.from({ length: n }, () => flash({ pupil: null })), n, true)).toBeNull()
  })
})
