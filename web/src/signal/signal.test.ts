import { describe, expect, it } from 'vitest'
import { CONFIG } from './config'
import { resample } from './filters'
import { analysePulse, findPeaks, heartRateBetween, intervalStats, roughBpm, spectrum, winsorize } from './peaks'
import { blinkOnsets, blinkOnsetsEyes, gazeShift, latencyAfter, outside } from './reactions'
import { decide, type StimulusEvidence } from './verdict'

/** Small seeded random source so a failing test fails the same way every run. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(rand: () => number) {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand())
}

/** A camera-like recording: uneven frame times, a slow drift, noise, and a pulse made of real beats. */
function recording(opts: {
  seconds: number
  bpm: number
  jitterMs: number // beat-to-beat variation
  noise: number
  amplitude: number
  seed: number
}) {
  const rand = rng(opts.seed)
  const beats: number[] = []
  for (let b = 0; b < opts.seconds * 1000 + 2000; ) {
    beats.push(b)
    b += 60_000 / opts.bpm + gauss(rand) * opts.jitterMs
  }
  const t: number[] = []
  const v: number[] = []
  for (let time = 0; time < opts.seconds * 1000; time += 33.3 + (rand() - 0.5) * 6) {
    let k = 0
    while (k < beats.length - 2 && beats[k + 1] <= time) k++
    const phase = (time - beats[k]) / (beats[k + 1] - beats[k])
    const wave = Math.cos(2 * Math.PI * phase) + 0.3 * Math.cos(4 * Math.PI * phase)
    t.push(time)
    v.push(120 + 0.002 * time + opts.amplitude * wave + opts.noise * gauss(rand))
  }
  return { t, v }
}

describe('analysePulse', () => {
  it('finds a 72 bpm pulse under noise and drift', () => {
    const { t, v } = recording({ seconds: 14, bpm: 72, jitterMs: 25, noise: 0.3, amplitude: 1, seed: 1 })
    const r = analysePulse(t, v)
    expect(r.reason).toBe('')
    expect(r.present).toBe(true)
    expect(r.bpm).toBeGreaterThan(68)
    expect(r.bpm).toBeLessThan(76)
  })

  it('finds slow and fast hearts', () => {
    for (const bpm of [52, 95, 130]) {
      const { t, v } = recording({ seconds: 14, bpm, jitterMs: 15, noise: 0.2, amplitude: 1, seed: bpm })
      const r = analysePulse(t, v)
      expect(r.present, `${bpm}: ${r.reason}`).toBe(true)
      expect(Math.abs(r.bpm - bpm)).toBeLessThan(4)
    }
  })

  it('rejects a flat line', () => {
    const t = Array.from({ length: 400 }, (_, i) => i * 33)
    const r = analysePulse(t, t.map(() => 100))
    expect(r.present).toBe(false)
  })

  it('rejects pure noise, whatever the seed', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { t, v } = recording({ seconds: 14, bpm: 72, jitterMs: 0, noise: 1, amplitude: 0, seed })
      const r = analysePulse(t, v)
      expect(r.present, `seed ${seed} read ${r.bpm.toFixed(0)} bpm, snr ${r.snr.toFixed(2)}`).toBe(false)
    }
  })

  it('rejects noise on the short windows a check actually analyses', () => {
    for (const seconds of [5.6, 7, 10]) {
      for (let seed = 1; seed <= 20; seed++) {
        const { t, v } = recording({ seconds, bpm: 72, jitterMs: 0, noise: 1, amplitude: 0, seed })
        const r = analysePulse(t, v)
        expect(r.present, `${seconds} s, seed ${seed}`).toBe(false)
        expect(r.rhythm).toBe('none')
      }
    }
  })

  it('labels the rhythm', () => {
    const live = recording({ seconds: 14, bpm: 72, jitterMs: 25, noise: 0.3, amplitude: 1, seed: 1 })
    expect(analysePulse(live.t, live.v).rhythm).toBe('variable')
    const t = Array.from({ length: 450 }, (_, i) => i * 33.3)
    const v = t.map((ms) => 100 + Math.sin((2 * Math.PI * 1.2 * ms) / 1000))
    expect(analysePulse(t, v).rhythm).toBe('regular')
  })

  it('reads a noisy 7 s recording of a live pulse', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { t, v } = recording({ seconds: 7, bpm: 72, jitterMs: 25, noise: 0.5, amplitude: 1, seed })
      const r = analysePulse(t, v)
      expect(r.present, `seed ${seed}: ${r.reason}`).toBe(true)
      expect(Math.abs(r.bpm - 72)).toBeLessThan(6)
    }
  })

  it('calls a paced beat regular wherever the recording happens to end', () => {
    for (let end = 9_800; end <= 12_000; end += 20) {
      const t = Array.from({ length: end / 20 + 1 }, (_, i) => i * 20)
      const v = t.map((ms) => Math.cos((2 * Math.PI * ms) / 900) + 0.3 * Math.cos((4 * Math.PI * ms) / 900))
      const r = analysePulse(t, v)
      expect(r.rhythm, `${end} ms: rmssd ${r.rmssdMs.toFixed(1)}`).toBe('regular')
    }
  })

  it('rejects a perfect sine: no heart is that regular', () => {
    const t = Array.from({ length: 450 }, (_, i) => i * 33.3)
    const v = t.map((ms) => 100 + Math.sin((2 * Math.PI * 1.2 * ms) / 1000))
    const r = analysePulse(t, v)
    expect(r.present).toBe(false)
    expect(r.reason).toMatch(/too perfect/i)
  })

  it('a perfect sine with a stretch drawn straight across stays too perfect, when the stretch is named', () => {
    const t = Array.from({ length: 450 }, (_, i) => i * 33.3)
    const v = t.map((ms) => 100 + Math.sin((2 * Math.PI * 1.2 * ms) / 1000))
    // A 1 s linear bridge, as pulseWindow draws across a head turn or a flash.
    const a = t.findIndex((x) => x >= 3_500) - 1
    const b = t.findIndex((x) => x > 4_500)
    for (let k = a + 1; k < b; k++) v[k] = v[a] + ((v[b] - v[a]) * (t[k] - t[a])) / (t[b] - t[a])
    // Unnamed, the filter's ringing at the bridge's ends shifts the beats beside it enough to look alive.
    expect(analysePulse(t, v).rhythm).toBe('variable')
    const r = analysePulse(t, v, [[t[a], t[b]]])
    expect(r.rhythm).toBe('regular')
    expect(r.present).toBe(false)
  })

  it('does not call a rhythm alive when too few beats lie away from the drawn stretches', () => {
    const { t, v } = recording({ seconds: 7, bpm: 72, jitterMs: 25, noise: 0.1, amplitude: 1, seed: 2 })
    const r = analysePulse(t, v, [[3_000, 4_000]])
    expect(r.rhythm).not.toBe('variable')
    expect(r.present).toBe(false)
  })

  it('still finds the pulse with one nod spike in the window', () => {
    const { t, v } = recording({ seconds: 10, bpm: 72, jitterMs: 25, noise: 0.3, amplitude: 1, seed: 1 })
    // A nod: half a second of the face lit 12 times more strongly than a beat moves it.
    const spiked = v.map((x, i) => (t[i] >= 4_000 && t[i] < 4_500 ? x + 12 * Math.sin((Math.PI * (t[i] - 4_000)) / 500) : x))
    const r = analysePulse(t, spiked)
    expect(r.present, r.reason).toBe(true)
    expect(r.bpm).toBeGreaterThan(66)
    expect(r.bpm).toBeLessThan(78)
  })

  it('waits for five seconds of signal', () => {
    const { t, v } = recording({ seconds: 3, bpm: 72, jitterMs: 20, noise: 0.1, amplitude: 1, seed: 3 })
    expect(analysePulse(t, v).present).toBe(false)
  })
})

describe('beat helpers', () => {
  it('computes rate and variation from beat times', () => {
    const s = intervalStats([0, 800, 1620, 2400, 3230])
    expect(s.bpm).toBeGreaterThan(73)
    expect(s.bpm).toBeLessThan(75)
    expect(s.rmssdMs).toBeGreaterThan(20)
  })

  it('sets aside a missed beat and an invented one', () => {
    const steady = [0, 800, 1620, 2400, 3230, 4040, 4830, 5650, 6430, 7240]
    const missed = steady.filter((_, i) => i !== 4)
    const doubled = [...steady, 3635].sort((a, b) => a - b)
    for (const beats of [missed, doubled]) {
      const s = intervalStats(beats)
      expect(s.cv).toBeLessThan(CONFIG.maxIntervalCv)
      expect(s.rmssdMs).toBeLessThan(80)
      expect(s.bpm).toBeGreaterThan(71)
      expect(s.bpm).toBeLessThan(78)
      expect(s.outlierShare).toBeGreaterThan(0)
    }
    expect(heartRateBetween(missed, 0, 8000)).toBeCloseTo(heartRateBetween(steady, 0, 8000)!, 0)
  })

  it('leaves an evenly sampled series alone and keeps its last sample', () => {
    const t = Array.from({ length: 300 }, (_, i) => 1234.5 + (i * 1000) / 30)
    const v = t.map((_, i) => i)
    expect(resample(t, v, 30)).toHaveLength(300)
  })

  it('keeps most of the power of a short clean rhythm in one place', () => {
    const wave = Array.from({ length: 180 }, (_, i) => Math.sin((2 * Math.PI * 1.23 * i) / 30))
    const s = spectrum(wave, 30, CONFIG.bandLowHz, CONFIG.bandHighHz)
    expect(Math.abs(s.peakHz - 1.23)).toBeLessThan(0.03)
    expect(s.snr).toBeGreaterThan(0.85)
  })

  it('keeps the peak floor under the beats when one sample is wild', () => {
    const fs = 30
    const x = Array.from({ length: 300 }, (_, i) => Math.sin((2 * Math.PI * 1.2 * i) / fs))
    x[150] = 40
    // With 0.3·std the spike would lift the floor over every beat; the robust spread does not.
    expect(findPeaks(x, fs).length).toBeGreaterThanOrEqual(10)
    const w = winsorize(x)
    expect(Math.max(...w)).toBeLessThan(5)
    expect(w[10]).toBe(x[10])
  })

  it('reads the heart rate inside a window', () => {
    const beats = Array.from({ length: 20 }, (_, i) => i * 750) // 80 bpm
    expect(heartRateBetween(beats, 3000, 9000)).toBeCloseTo(80, 5)
    expect(heartRateBetween(beats, 0, 1000)).toBeNull()
  })
})

describe('reactions', () => {
  const frames = (fn: (ms: number) => number) => {
    const t = Array.from({ length: 150 }, (_, i) => i * 33)
    return { t, y: t.map(fn) }
  }

  it('does not take a blink that "Blink twice" asked for as a reaction to a flash', () => {
    // The instruction is on screen from 1000 to 4800 ms; its second blink lands 250 ms after a flash at 2000.
    const onsets = [1600, 2250, 5300]
    expect(latencyAfter(onsets, 2000)).toBe(250)
    expect(latencyAfter(outside(onsets, [[1000, 4800]]), 2000)).toBeNull()
    // A startled blink after the instruction is over still counts.
    expect(latencyAfter(outside(onsets, [[1000, 4800]]), 5000)).toBe(300)
  })

  it('times a blink after a stimulus', () => {
    const { t, y } = frames((ms) => (ms >= 2200 && ms < 2400 ? 0.8 : 0.1))
    const onsets = blinkOnsets(t, y)
    expect(onsets).toHaveLength(1)
    const latency = latencyAfter(onsets, 2000)
    expect(latency).toBeGreaterThanOrEqual(200)
    expect(latency).toBeLessThan(240)
  })

  it('ignores a blink that came before the stimulus or far too late', () => {
    expect(latencyAfter([1900], 2000)).toBeNull()
    expect(latencyAfter([2000 + CONFIG.reactionMaxMs + 50], 2000)).toBeNull()
  })

  it('sees a weak blink that peaks well under 0.5, as many real ones do', () => {
    // From a recording: resting near 0.1, blinks peaking at 0.35.
    const { t, y } = frames((ms) => (ms >= 2200 && ms < 2330 ? 0.35 : 0.1))
    expect(latencyAfter(blinkOnsets(t, y), 2000)).not.toBeNull()
  })

  it('does not take a face that rests high (0.3) and wobbles for blinks', () => {
    const { t, y } = frames((ms) => 0.3 + 0.05 * Math.sin(ms / 70))
    expect(blinkOnsets(t, y)).toHaveLength(0)
  })

  it('sees both blinks of a quick "blink twice"', () => {
    const { t, y } = frames((ms) => ((ms >= 2000 && ms < 2130) || (ms >= 2400 && ms < 2530) ? 0.45 : 0.1))
    expect(blinkOnsets(t, y)).toHaveLength(2)
  })

  it("sees a blink in one eye that the other eye's high resting level would hide", () => {
    // The right eye rests at 0.35 and barely moves; the left rests at 0.1 and closes to 0.4.
    const { t } = frames(() => 0)
    const right = t.map(() => 0.35)
    const left = t.map((ms) => (ms >= 2200 && ms < 2330 ? 0.4 : 0.1))
    const combined = t.map((_, i) => Math.max(right[i], left[i]))
    expect(blinkOnsets(t, combined)).toHaveLength(0)
    expect(blinkOnsetsEyes(t, combined, right, left)).toHaveLength(1)
  })

  it('counts a blink of both eyes once', () => {
    const { t, y } = frames((ms) => (ms >= 2200 && ms < 2330 ? 0.8 : 0.1))
    expect(blinkOnsetsEyes(t, y, y, y.map((v, i) => (i % 2 ? v : v * 0.98)))).toHaveLength(1)
  })

  it('counts one blink for one closure, however long the eyes stay shut', () => {
    const { t, y } = frames((ms) => (ms >= 1000 && ms < 3000 ? 0.9 : 0.05))
    expect(blinkOnsets(t, y)).toHaveLength(1)
  })

  it('sees the eyes move toward the stimulus side', () => {
    const { t, y } = frames((ms) => (ms >= 2250 ? 0.3 : 0.02))
    const right = gazeShift(t, y, 2000, 'R')
    expect(right.toward).toBe(true)
    expect(right.latencyMs).toBeGreaterThanOrEqual(240)
    expect(gazeShift(t, y, 2000, 'L').toward).toBe(false)
  })

  it('ignores a single noisy frame', () => {
    const { t, y } = frames((ms) => (ms >= 2250 && ms < 2280 ? 0.4 : 0.02))
    expect(gazeShift(t, y, 2000, 'R').latencyMs).toBeNull()
  })

  it('does not read the gaze while the eyes are closing', () => {
    // The tracker throws the gaze to the wrong side during a blink, then the eyes really move right.
    const { t, y } = frames((ms) => (ms >= 2150 && ms < 2300 ? -0.4 : ms >= 2400 ? 0.3 : 0.02))
    const blink = t.map((ms) => (ms >= 2150 && ms < 2300 ? 0.8 : 0.05))
    expect(gazeShift(t, y, 2000, 'R').toward).toBe(false)
    const masked = gazeShift(t, y, 2000, 'R', blink)
    expect(masked.toward).toBe(true)
    expect(masked.latencyMs).toBeGreaterThanOrEqual(400)
  })

  it('reports no shift when the eyes stay still', () => {
    const { t, y } = frames(() => 0.05)
    expect(gazeShift(t, y, 2000, 'R').latencyMs).toBeNull()
  })
})

describe('decide', () => {
  const pulse = (() => {
    const { t, v } = recording({ seconds: 14, bpm: 70, jitterMs: 25, noise: 0.2, amplitude: 1, seed: 7 })
    return analysePulse(t, v)
  })()
  const noPulse = analysePulse(
    Array.from({ length: 400 }, (_, i) => i * 33),
    Array.from({ length: 400 }, () => 100),
  )
  const stim = (over: Partial<StimulusEvidence>): StimulusEvidence => ({
    atMs: 0,
    side: 'L',
    blinkMs: null,
    gazeMs: null,
    gazeToward: false,
    deviceMs: null,
    heartRateDelta: null,
    ...over,
  })

  it('passes a pulse with two reactions out of three', () => {
    const v = decide(pulse, [stim({ blinkMs: 180 }), stim({ deviceMs: 220 }), stim({})])
    expect(v.pass).toBe(true)
    expect(v.reactions).toBe(2)
  })

  it('fails a body with no pulse even when it reacts', () => {
    const v = decide(noPulse, [stim({ blinkMs: 180 }), stim({ blinkMs: 200 }), stim({ blinkMs: 190 })])
    expect(v.pass).toBe(false)
    expect(v.reasons[0]).toMatch(/no pulse/i)
  })

  it('fails a replay: real pulse, but no blink at the flash', () => {
    // An eye movement alone does not count: the flash fills the screen, so there is no side to look toward.
    const v = decide(pulse, [stim({}), stim({ gazeMs: 300, gazeToward: true }), stim({})])
    expect(v.pass).toBe(false)
    expect(v.reasons.join(' ')).toMatch(/only 0 of 3/)
  })

  const pupil = (drop: number, recovered: boolean): StimulusEvidence['pupil'] => ({
    base: 0.4,
    lit: { seen: false, drop: 0, ratio: 0 },
    after: { seen: drop >= 0.03 && recovered, drop, ratio: drop * 100, recovered, lateDrop: recovered ? 0 : drop },
  })

  it('takes a pupil that shrank and widened again as a reaction, without a blink', () => {
    const v = decide(pulse, [stim({ pupil: pupil(0.06, true) }), stim({ pupil: pupil(0.01, true) })])
    expect(v.pass, v.reasons.join('; ')).toBe(true)
    expect(v.reactions).toBe(1)
    expect(v.reasons.join(' ')).toContain('Pupils shrank and widened again after 1 of 2 flashes')
  })

  it('fails a screen held up to the camera: its pupil shrinks but never widens again', () => {
    const v = decide(pulse, [stim({ pupil: pupil(0.05, false) }), stim({ pupil: pupil(0.0, true) })])
    expect(v.pass).toBe(false)
    expect(v.reasons.join(' ')).toContain('No pupil reflex after any of 2 flashes')
  })

  it('gives pupil reflex priority over blink: a blink cannot override a measured non-reacting pupil', () => {
    const spoofBlink = decide(pulse, [
      stim({ pupil: pupil(0.01, true), blinkMs: 180 }),
      stim({ pupil: pupil(0.0, true), blinkMs: 210 }),
    ])
    expect(spoofBlink.pass).toBe(false)
    expect(spoofBlink.reactions).toBe(0)
    expect(spoofBlink.axes.notes?.reflex).toContain('Pupil reflex on 0 of 2 flashes')

    // Fallback still applies when the camera could not measure the pupil at all (pupil: null).
    const fallback = decide(pulse, [stim({ pupil: null, blinkMs: 180 }), stim({ pupil: null })])
    expect(fallback.pass).toBe(true)
    expect(fallback.reactions).toBe(1)
  })

  it('says when the flash barely reached the eyes, from how much it lit the face', () => {
    const bright = decide(pulse, [stim({ pupil: pupil(0.01, true), flashStrength: 0.05 }), stim({ pupil: pupil(0.0, true), flashStrength: 0.07 })])
    expect(bright.reasons.join(' ')).toContain('only 5% brighter, so the screen barely reached your eyes')
    const dim = decide(pulse, [stim({ pupil: pupil(0.01, true), flashStrength: 0.2 }), stim({ pupil: pupil(0.0, true), flashStrength: 0.24 })])
    expect(dim.reasons.join(' ')).not.toContain('barely reached')
    // A pupil that did react needs no advice.
    const seen = decide(pulse, [stim({ pupil: pupil(0.06, true), flashStrength: 0.05 }), stim({ flashStrength: 0.05 })])
    expect(seen.reasons.join(' ')).not.toContain('barely reached')
  })

  it('never requires a heart-rate jump', () => {
    const calm = decide(pulse, [stim({ blinkMs: 150 }), stim({ blinkMs: 160 }), stim({ blinkMs: 170 })])
    const jumpy = decide(pulse, [
      stim({ blinkMs: 150, heartRateDelta: 8 }),
      stim({ blinkMs: 160, heartRateDelta: 5 }),
      stim({ blinkMs: 170, heartRateDelta: 6 }),
    ])
    expect(calm.pass).toBe(true)
    expect(jumpy.score).toBeGreaterThan(calm.score)
  })

  it('excludes pulse from score and sets cardio to na when pulseMeasured is false', () => {
    const tasks = [
      { kind: 'nod' as const, atMs: 1_500, done: true, latencyMs: 800, detail: 'nodded' },
      { kind: 'left' as const, atMs: 5_900, done: true, latencyMs: 900, detail: 'turned' },
    ]
    const v = decide(noPulse, [stim({ pupil: pupil(0.06, true) }), stim({ pupil: pupil(0.05, true) })], tasks, { pulseMeasured: false })
    expect(v.pass).toBe(true)
    expect(v.score).toBe(100)
    expect(v.axes.cardio).toBe('na')
    expect(v.reasons.some((r) => /no pulse/i.test(r))).toBe(false)

    const miss = decide(noPulse, [stim({ pupil: pupil(0.0, true) }), stim({ pupil: pupil(0.0, true) })], tasks, { pulseMeasured: false })
    expect(miss.pass).toBe(false)
    expect(miss.score).toBe(50)
  })
})

describe('skinPulse', () => {
  /** Skin colour over time: a weak pulse in blood's colour proportions under strong lighting flicker. */
  function face(seed: number, withPulse: boolean, noise = 0.05, seconds = 14) {
    const rand = rng(seed)
    const t: number[] = []
    const r: number[] = []
    const g: number[] = []
    const b: number[] = []
    let light = 1
    for (let ms = 0; ms < seconds * 1000; ms += 33.3 + (rand() - 0.5) * 6) {
      light += 0.004 * gauss(rand) - 0.02 * (light - 1) // lighting and head movement wander together
      const beat = withPulse ? Math.sin((2 * Math.PI * 1.2 * ms) / 1000 + 0.4 * Math.sin(ms / 1500)) : 0
      t.push(ms)
      r.push(light * 150 * (1 + 0.0010 * beat) + noise * gauss(rand))
      g.push(light * 110 * (1 + 0.0023 * beat) + noise * gauss(rand))
      b.push(light * 90 * (1 + 0.0016 * beat) + noise * gauss(rand))
    }
    return { t, r, g, b }
  }

  it('finds a pulse that green alone loses under lighting flicker', async () => {
    const { skinPulse } = await import('./skin')
    let found = 0
    let greenFound = 0
    for (let seed = 1; seed <= 10; seed++) {
      const f = face(seed, true)
      const s = skinPulse(f.t, f.r, f.g, f.b)
      const reading = analysePulse(s.t, s.v)
      if (reading.present && Math.abs(reading.bpm - 72) < 5) found++
      if (analysePulse(f.t, f.g).present) greenFound++
    }
    expect(found).toBeGreaterThanOrEqual(9)
    expect(greenFound).toBeLessThan(found)
  })

  it('reads noisy 7 s faces near the limit of the detector', async () => {
    const { skinPulse } = await import('./skin')
    // Four times the usual sensor noise. Not every such recording is readable: these three are
    // ones a stricter noise gate (snr - spread >= 0.45) threw away.
    for (const seed of [13, 32, 37]) {
      const f = face(seed, true, 0.2, 7)
      const s = skinPulse(f.t, f.r, f.g, f.b)
      const reading = analysePulse(s.t, s.v)
      expect(reading.present, `seed ${seed}: ${reading.reason}, snr ${reading.snr.toFixed(2)}`).toBe(true)
      expect(Math.abs(reading.bpm - 72)).toBeLessThan(5)
    }
  })

  it('does not invent a pulse from flicker in short windows', async () => {
    const { skinPulse } = await import('./skin')
    for (const seconds of [5.6, 7, 10]) {
      for (let seed = 1; seed <= 20; seed++) {
        const f = face(seed, false, 0.05, seconds)
        const s = skinPulse(f.t, f.r, f.g, f.b)
        expect(analysePulse(s.t, s.v).present, `${seconds} s, seed ${seed}`).toBe(false)
      }
    }
  })

  it('does not invent a pulse from lighting flicker alone', async () => {
    const { skinPulse } = await import('./skin')
    let invented = 0
    for (let seed = 1; seed <= 20; seed++) {
      const f = face(seed, false)
      const s = skinPulse(f.t, f.r, f.g, f.b)
      if (analysePulse(s.t, s.v).present) invented++
    }
    expect(invented).toBe(0)
  })
})

describe('skinPulse overlap-add', () => {
  it('is as strong at both ends as in the middle', async () => {
    const { skinPulse } = await import('./skin')
    const t = Array.from({ length: 300 }, (_, i) => (i * 1000) / 30)
    const beat = t.map((ms) => Math.sin((2 * Math.PI * 1.5 * ms) / 1000))
    const s = skinPulse(
      t,
      beat.map((b) => 150 * (1 + 0.001 * b)),
      beat.map((b) => 110 * (1 + 0.0023 * b)),
      beat.map((b) => 90 * (1 + 0.0016 * b)),
    )
    const size = (a: number, b: number) => Math.max(...s.v.slice(a, b).map(Math.abs))
    const middle = size(135, 165)
    expect(size(0, 30)).toBeGreaterThan(0.8 * middle)
    expect(size(270, 300)).toBeGreaterThan(0.8 * middle)
  })
})

describe('roughBpm (the display estimate)', () => {
  const wave = (bpm: number, seconds: number, fs = 30) =>
    Array.from({ length: seconds * fs }, (_, i) => Math.sin((2 * Math.PI * bpm * i) / (60 * fs)) + 0.2 * Math.sin(i * 1.7))

  it('gives the rate of a wave within a few seconds, long before a pulse reading would', () => {
    expect(Math.abs(roughBpm(wave(72, 4)) - 72)).toBeLessThanOrEqual(6)
    expect(Math.abs(roughBpm(wave(96, 8)) - 96)).toBeLessThanOrEqual(3)
  })

  it('gives nothing for too little wave or a flat one', () => {
    expect(roughBpm(wave(72, 2))).toBe(0)
    expect(roughBpm(Array.from({ length: 300 }, () => 0))).toBe(0)
  })
})
