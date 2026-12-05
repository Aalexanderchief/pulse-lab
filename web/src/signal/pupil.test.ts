import { describe, expect, it } from 'vitest'
import { pupilResponse, pupilSize } from './pupil'

const SIDE = 48
const IRIS = 18 // iris radius in patch pixels

/** A drawn eye: white around, iris of level `iris`, pupil of radius `pupil` (iris radii), soft edges. */
function eye(pupil: number, o: { iris?: number; dark?: number; glint?: boolean } = {}): Float32Array {
  const iris = o.iris ?? 120
  const dark = o.dark ?? 20
  const c = (SIDE - 1) / 2
  const out = new Float32Array(SIDE * SIDE)
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const r = Math.hypot(x - c, y - c)
      // Coverage of a one-pixel soft edge, so sub-pixel sizes shade the edge pixels.
      const inPupil = Math.min(1, Math.max(0, pupil * IRIS - r + 0.5))
      const inIris = Math.min(1, Math.max(0, IRIS - r + 0.5))
      let v = 210 * (1 - inIris) + iris * inIris
      v = v * (1 - inPupil) + dark * inPupil
      if (o.glint && Math.abs(x - c - 2) <= 1 && Math.abs(y - c + 2) <= 1) v = 255
      out[y * SIDE + x] = v
    }
  }
  return out
}

describe('pupilSize', () => {
  it('measures the pupil as a share of the iris', () => {
    for (const p of [0.25, 0.35, 0.45, 0.55]) {
      const m = pupilSize(eye(p), SIDE, IRIS)
      expect(m.size).not.toBeNull()
      expect(m.size!).toBeGreaterThan(p - 0.04)
      expect(m.size!).toBeLessThan(p + 0.04)
    }
  })

  it('moves with changes smaller than one pixel', () => {
    const a = pupilSize(eye(0.4), SIDE, IRIS).size!
    const b = pupilSize(eye(0.4 - 0.5 / IRIS), SIDE, IRIS).size! // half a pixel narrower
    expect(b).toBeLessThan(a)
  })

  it('copes with a small reflection on the cornea', () => {
    const m = pupilSize(eye(0.45, { glint: true }), SIDE, IRIS)
    expect(m.size!).toBeGreaterThan(0.4)
    expect(m.size!).toBeLessThan(0.5)
  })

  it('gives up when iris and pupil look alike', () => {
    const m = pupilSize(eye(0.45, { iris: 28, dark: 22 }), SIDE, IRIS)
    expect(m.size).toBeNull()
    expect(m.reason).toMatch(/alike/)
  })
})

describe('pupilResponse', () => {
  const FLASH = 3_000
  /** 30 frames a second from 0 to 5 s; sizes from `shape`, with seeded jitter, NaN while `shut`. */
  function run(shape: (d: number) => number, jitter = 0.004, shut?: [number, number]) {
    const t: number[] = []
    const v: number[] = []
    let s = 7
    for (let x = 0; x <= 5_000; x += 33) {
      s = (s * 9301 + 49297) % 233280
      t.push(x)
      const d = x - FLASH
      v.push(shut && d >= shut[0] && d < shut[1] ? NaN : shape(d) + jitter * (s / 233280 - 0.5) * 2)
    }
    return { t, v }
  }
  // A real reflex: starts at 280 ms, 22% smaller at about 800 ms, then slowly back.
  const reflex = (d: number) => {
    if (d < 280) return 0.5
    if (d < 800) return 0.5 - 0.11 * ((d - 280) / 520)
    return 0.39 + 0.11 * Math.min(1, (d - 800) / 3_000)
  }

  it('sees a real reflex, with its timing', () => {
    const { t, v } = run(reflex)
    const r = pupilResponse(t, v, FLASH)
    expect(r.seen, r.reason).toBe(true)
    expect(r.drop!).toBeGreaterThan(0.18)
    expect(r.onsetMs!).toBeGreaterThan(280)
    expect(r.onsetMs!).toBeLessThan(600)
    expect(r.minAtMs!).toBeGreaterThan(600)
  })

  it('still sees it through the startled blink right after the flash', () => {
    const { t, v } = run(reflex, 0.004, [60, 320])
    expect(pupilResponse(t, v, FLASH).seen).toBe(true)
  })

  it('does not see a pupil that holds still (a recording, a photo)', () => {
    const { t, v } = run(() => 0.5)
    const r = pupilResponse(t, v, FLASH)
    expect(r.seen).toBe(false)
  })

  it('does not take jitter for a reflex', () => {
    const { t, v } = run((d) => (d > 300 && d < 900 ? 0.47 : 0.5), 0.06)
    expect(pupilResponse(t, v, FLASH).seen).toBe(false)
  })

  it('does not count a shrinking that started before the flash', () => {
    const early = (d: number) => reflex(d + 600)
    const { t, v } = run(early)
    expect(pupilResponse(t, v, FLASH).seen).toBe(false)
  })

  it('needs the eyes measured before the flash', () => {
    const { t, v } = run(reflex, 0.004, [-600, 0])
    expect(pupilResponse(t, v, FLASH).reason).toMatch(/before the flash/)
  })
})
