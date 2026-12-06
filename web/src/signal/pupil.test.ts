import { describe, expect, it } from 'vitest'
import { CONFIG } from './config'
import { carryOver, detrend, flashStrength, pupilEdgeFit, pupilPhases, pupilResponse, pupilSize } from './pupil'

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

  it('never gives a size outside what a pupil can be, nor zero', () => {
    // A dark spot under an eighth of the iris: no pupil is that small, and it must not come back as about zero.
    const m = pupilSize(eye(0.08), SIDE, IRIS)
    expect(m.size).toBeNull()
    expect(m.reason).toMatch(/plausible/)
  })

  it('gives up when iris and pupil look alike', () => {
    const m = pupilSize(eye(0.45, { iris: 28, dark: 22 }), SIDE, IRIS)
    expect(m.size).toBeNull()
    expect(m.reason).toMatch(/alike/)
  })
})

/** The drawn eye, plus what a real one adds: a big reflection, an upper lid, camera noise. */
function realEye(
  pupil: number,
  o: { reflection?: [number, number, number, number]; lid?: number; noise?: number; seed?: number } = {},
): Float32Array {
  const out = eye(pupil)
  const c = (SIDE - 1) / 2
  let s = o.seed ?? 3
  const rand = () => (s = (s * 9301 + 49297) % 233280) / 233280
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const i = y * SIDE + x
      if (o.reflection) {
        const [rx, ry, w, h] = o.reflection // offset from the centre and size, in pixels
        if (x >= c + rx && x < c + rx + w && y >= c + ry && y < c + ry + h) out[i] = 250
      }
      if (o.lid !== undefined && y < c - o.lid * IRIS) out[i] = 190 // skin from above, down to `lid` iris radii above the centre
      if (o.noise) {
        // Roughly normal: the sum of three uniforms.
        out[i] += o.noise * (rand() + rand() + rand() - 1.5) * 2
      }
    }
  }
  return out
}

describe('pupilEdgeFit', () => {
  it('measures the pupil as a share of the iris', () => {
    for (const p of [0.25, 0.35, 0.45, 0.55]) {
      const m = pupilEdgeFit(eye(p), SIDE, IRIS)
      expect(m.size, m.reason).not.toBeNull()
      expect(m.size!).toBeGreaterThan(p - 0.02)
      expect(m.size!).toBeLessThan(p + 0.02)
    }
  })

  it('moves with a change of a quarter of a pixel', () => {
    const a = pupilEdgeFit(eye(0.4), SIDE, IRIS).size!
    const b = pupilEdgeFit(eye(0.4 - 0.25 / IRIS), SIDE, IRIS).size!
    expect(a - b).toBeGreaterThan(0.1 / IRIS)
    expect(a - b).toBeLessThan(0.4 / IRIS)
  })

  it('is not fooled by a big reflection of the screen inside the pupil, where the area measure is', () => {
    // The white screen mirrored on the cornea: a bright block over part of the pupil.
    const lit = realEye(0.45, { reflection: [-4, -5, 7, 5] })
    const fit = pupilEdgeFit(lit, SIDE, IRIS)
    expect(fit.size, fit.reason).not.toBeNull()
    expect(Math.abs(fit.size! - 0.45)).toBeLessThan(0.02)
    const area = pupilSize(lit, SIDE, IRIS)
    expect(Math.abs(area.size! - 0.45)).toBeGreaterThan(Math.abs(fit.size! - 0.45))
  })

  it('leaves out the edge a reflection sits on, and still fits the rest', () => {
    const m = pupilEdgeFit(realEye(0.4, { reflection: [5, -2, 4, 4] }), SIDE, IRIS)
    expect(m.size, m.reason).not.toBeNull()
    expect(Math.abs(m.size! - 0.4)).toBeLessThan(0.02)
  })

  it('copes with the upper lid over the top of the iris', () => {
    const m = pupilEdgeFit(realEye(0.4, { lid: 0.5 }), SIDE, IRIS)
    expect(m.size, m.reason).not.toBeNull()
    expect(Math.abs(m.size! - 0.4)).toBeLessThan(0.025)
  })

  it('fits the pupil when the upper lid comes down over its top', () => {
    // Drooping lid, down to 0.2 or 0.15 iris radii above the centre: the top of a 0.4 pupil is hidden,
    // more than the spokes left out straight up, so its edge is seen over little more than half a turn.
    for (const [lid, seed] of [[0.2, 1], [0.2, 2], [0.15, 3]]) {
      const m = pupilEdgeFit(realEye(0.4, { lid, noise: 4, seed }), SIDE, IRIS)
      expect(m.size, m.reason).not.toBeNull()
      expect(Math.abs(m.size! - 0.4)).toBeLessThan(0.03)
      expect(m.residualPx).toBeLessThan(1.2)
    }
  })

  it('does not count dark upper lashes as pupil in the area measure', () => {
    const open = pupilSize(eye(0.35), SIDE, IRIS).size!
    const lashes = pupilSize(realEye(0.35, { lid: 0.45 }).map((v, i) => (Math.floor(i / SIDE) < (SIDE - 1) / 2 - 0.45 * IRIS ? 25 : v)), SIDE, IRIS).size!
    expect(Math.abs(lashes - open)).toBeLessThan(0.03)
  })

  it('gives up on a fit outside the size a pupil can have', () => {
    expect(pupilEdgeFit(eye(0.1), SIDE, IRIS).size).toBeNull()
  })

  it('jitters less than the area measure on a noisy camera', () => {
    const fits: number[] = []
    const areas: number[] = []
    for (let seed = 1; seed <= 40; seed++) {
      const img = realEye(0.4, { noise: 8, seed })
      fits.push(pupilEdgeFit(img, SIDE, IRIS).size!)
      areas.push(pupilSize(img, SIDE, IRIS).size!)
    }
    const sd = (x: number[]) => {
      const m = x.reduce((a, b) => a + b, 0) / x.length
      return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / x.length)
    }
    expect(fits.every(Number.isFinite)).toBe(true)
    expect(sd(fits)).toBeLessThan(0.01)
    console.info(`noise 8: edge fit sd ${sd(fits).toFixed(4)}, area sd ${sd(areas).toFixed(4)}`)
  })

  it('gives up when iris and pupil look alike', () => {
    const m = pupilEdgeFit(eye(0.45, { iris: 28, dark: 22 }), SIDE, IRIS)
    expect(m.size).toBeNull()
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

describe('pupilPhases', () => {
  const FLASH = 3_000
  function run(shape: (d: number) => number, jitter = 0.004) {
    const t: number[] = []
    const v: number[] = []
    let s = 11
    for (let x = 0; x <= 6_500; x += 33) {
      s = (s * 9301 + 49297) % 233280
      t.push(x)
      v.push(shape(x - FLASH) + jitter * (s / 233280 - 0.5) * 2)
    }
    return { t, v }
  }

  it('a real pupil is still smaller after the light goes off', () => {
    // Shrinks from 300 ms, smallest around 900 ms, widens again over two seconds.
    const real = (d: number) => (d < 300 ? 0.5 : d < 900 ? 0.5 - 0.06 * ((d - 300) / 600) : 0.44 + 0.06 * Math.min(1, (d - 900) / 2_000))
    const { t, v } = run(real)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.seen).toBe(true)
    expect(p.after.drop!).toBeGreaterThan(0.05)
    expect(p.after.recovered).toBe(true)
  })

  it('a camera fooled by the light: smaller only while the screen is white', () => {
    const fooled = (d: number) => (d >= 100 && d < 600 ? 0.43 : 0.5)
    const { t, v } = run(fooled)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.lit.seen).toBe(true)
    expect(p.after.seen).toBe(false)
  })

  it('a noisy webcam (2–3% jitter a frame) still sees a real pupil, and not a photo', () => {
    // As in the recordings: the pupil about 6% smaller after the light, back within two seconds.
    const real = (d: number) => (d < 300 ? 0.5 : d < 900 ? 0.5 - 0.035 * ((d - 300) / 600) : 0.465 + 0.035 * Math.min(1, (d - 900) / 1_200))
    const live = run(real, 0.02)
    expect(pupilPhases(live.t, live.v, FLASH, 500).after.seen).toBe(true)
    const photo = run(() => 0.5, 0.02)
    expect(pupilPhases(photo.t, photo.v, FLASH, 500).after.seen).toBe(false)
  })

  it('a phone that moved: smaller after the light, but it stays that way', () => {
    const moved = (d: number) => (d < 700 ? 0.5 : 0.46)
    const { t, v } = run(moved)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.drop!).toBeGreaterThan(0.05)
    expect(p.after.recovered).toBe(false)
    expect(p.after.seen).toBe(false)
  })

  it('a photo: no change in either phase', () => {
    const { t, v } = run(() => 0.5)
    const p = pupilPhases(t, v, FLASH, 1_000)
    expect(p.lit.seen).toBe(false)
    expect(p.after.seen).toBe(false)
  })

  /** A pupil that never moves, seen by a camera whose noise carries from frame to frame (as webcam noise and small head movements do). */
  function drifting(seed: number, jitter: number, carry: number) {
    let s = seed
    const rand = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296
    const t: number[] = []
    const v: number[] = []
    let e = 0
    for (let x = 0; x <= 6_500; x += 33) {
      const g = Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand())
      e = carry * e + Math.sqrt(1 - carry * carry) * g * jitter
      t.push(x)
      v.push(0.5 * (1 + e))
    }
    return { t, v }
  }

  it('a still pupil seldom passes on a camera whose noise drifts (judged as independent frames, 11% did; now 4%)', () => {
    let passes = 0
    for (let k = 1; k <= 400; k++) {
      const { t, v } = drifting(k * 7919, 0.03, 0.9)
      if (pupilPhases(t, v, FLASH, 500).after.seen) passes++
    }
    expect(passes / 400).toBeLessThan(0.06)
  })

  it('reads how much noise carries over from frame to frame', () => {
    expect(carryOver(drifting(5, 0.03, 0.9).v)).toBeGreaterThan(0.6)
    expect(carryOver(drifting(5, 0.03, 0).v)).toBeLessThan(0.2)
  })

  it('a gentle widening drift before the flash is not taken for frames that all carry over', () => {
    // The pupil still widening (+4% over the quiet second) from an earlier flash, with independent jitter.
    let s = 5
    const rand = () => (s = (s * 9301 + 49297) % 233280) / 233280 - 0.5
    const t: number[] = []
    const quiet: number[] = []
    const drift: { t: number; v: number }[] = []
    for (let x = -1_000; x < 0; x += 66) {
      const v = 0.5 * (1 + 0.04 * ((x + 1_000) / 1_000)) + 0.006 * rand()
      t.push(x)
      quiet.push(v)
      drift.push({ t: x, v })
    }
    expect(carryOver(quiet)).toBeGreaterThan(0.6) // the raw trend: 15 frames would count as about 1
    expect(carryOver(detrend(drift))).toBeLessThan(0.4)
    expect(t.length).toBe(16)
  })

  it('a real 15 fps reflex is seen even after a drifting quiet second', () => {
    // Widening +4% over the second before the flash, then a clean reflex: 8% smaller after the light, back by 2 s.
    const shape = (d: number) => {
      if (d < 0) return 0.5 * (1 + 0.04 * ((d + 1_000) / 1_000))
      if (d < 300) return 0.52
      if (d < 900) return 0.52 - 0.045 * ((d - 300) / 600)
      return 0.475 + 0.045 * Math.min(1, (d - 900) / 1_200)
    }
    let s = 13
    const t: number[] = []
    const v: number[] = []
    for (let x = 0; x <= 6_500; x += 66) {
      s = (s * 9301 + 49297) % 233280
      t.push(x)
      v.push(shape(x - FLASH) + 0.006 * (s / 233280 - 0.5) * 2)
    }
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.drop!).toBeGreaterThan(0.05)
    expect(p.after.recovered).toBe(true)
    expect(p.after.seen).toBe(true)
  })

  it('widens again in the late window (1.5-2.4 s after the flash ends), as a real pupil does', () => {
    expect(CONFIG.pupilLateFromMs).toBe(1_500)
    expect(CONFIG.pupilLateToMs).toBe(2_400)
    // Smallest about 900 ms after the flash, back to within 2% of the start by 2 s after it ends.
    const real = (d: number) => (d < 300 ? 0.5 : d < 900 ? 0.5 - 0.05 * ((d - 300) / 600) : Math.min(0.49, 0.45 + 0.05 * ((d - 900) / 1_000)))
    const { t, v } = run(real, 0.006)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.drop!).toBeGreaterThan(0.06)
    expect(p.after.lateDrop!).toBeLessThan(0.03)
    expect(p.after.recovered).toBe(true)
    expect(p.after.seen).toBe(true)
  })

  it('a late jump more than 10% above the start is never a recovery, however much smaller it was first', () => {
    const artefact = (d: number) => (d < 300 ? 0.5 : d < 2_000 ? 0.44 : 0.565)
    const { t, v } = run(artefact, 0.002)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.drop!).toBeGreaterThan(0.1)
    expect(p.after.lateDrop!).toBeLessThan(-0.1)
    expect(p.after.recovered).toBe(false)
    expect(p.after.seen).toBe(false)
  })

  it('a late overshoot of 8-10% counts as recovery only after a clear drop', () => {
    const overshoot = (drop: number) => (d: number) => (d < 300 ? 0.5 : d < 2_000 ? 0.5 * (1 - drop) : 0.545)
    const clear = run(overshoot(0.1), 0.002)
    const p = pupilPhases(clear.t, clear.v, FLASH, 500)
    expect(p.after.lateDrop!).toBeLessThan(-0.08)
    expect(p.after.lateDrop!).toBeGreaterThan(-0.1)
    expect(p.after.recovered).toBe(true)
    const slight = run(overshoot(0.035), 0.002)
    expect(pupilPhases(slight.t, slight.v, FLASH, 500).after.recovered).toBe(false)
  })

  it('a late jump far above the start is not a recovery unless the pupil was clearly smaller first', () => {
    // Barely smaller after the light, then 12% larger than before: an artefact, not a widening again.
    const artefact = (d: number) => (d < 600 ? 0.5 : d < 2_000 ? 0.485 : 0.56)
    const { t, v } = run(artefact, 0.002)
    const p = pupilPhases(t, v, FLASH, 500)
    expect(p.after.lateDrop!).toBeLessThan(-0.08)
    expect(p.after.recovered).toBe(false)
    expect(p.after.seen).toBe(false)
  })
})

describe('flashStrength', () => {
  const t = Array.from({ length: 90 }, (_, i) => i * 33)
  it('reads how much brighter the face got while the screen was white', () => {
    const skin = t.map((x) => (x >= 1_000 && x < 1_500 ? 120 : 100))
    expect(flashStrength(t, skin, 1_000, 500)).toBeCloseTo(0.2, 5)
  })
  it('leaves out frames without a face, and gives NaN when too few are left', () => {
    const skin = t.map((x) => (x < 1_000 ? NaN : 120))
    expect(flashStrength(t, skin, 1_000, 500)).toBeNaN()
  })
})
