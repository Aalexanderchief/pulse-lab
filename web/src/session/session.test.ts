// Session-level tests: one whole CheckSession run, from "Start" to the server's answer, on a
// virtual clock. Everything the browser would provide is faked here:
//   - time: vitest fake timers drive setTimeout/setInterval and performance.now; requestAnimationFrame
//     is a 16 ms timer on that same clock, so the session's loop runs at about 60 frames a second.
//   - the server: fetch answers /api/challenge and /api/verify, and keeps every body sent.
//   - sound: a do-nothing AudioContext that counts beeps.
//   - the face: a scripted face (ScriptedFace) read through a fake FaceTracker. A "behaviour" watches
//     every snapshot the session emits and schedules the face's moves, as a person in front of the
//     screen would (or, for the attacker, ignores the screen).
//   - the pulse: a phone-sensor Series fed with an irregular ~70 bpm pulse, so the verdict does not
//     depend on face colours.
// crypto.getRandomValues (the session's draws) and Math.random (the simulated device) are seeded, so
// every run is the same each time the suite runs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deviceMessage, quickDecision, type DeviceSignature, type Evidence } from '../../server/protocol'
import { CONFIG } from '../signal/config'
import { REACTION_WINDOW_MS } from '../signal/pupil'
import { TASK_NAME, type TaskKind } from '../signal/tasks'
import type { PulseDevice } from '../sensors/device'
import { simulatedDevice as simulated } from '../sensors/device-sim'
import { DEFAULT_SIM_CAPS } from '../sensors/device-types'
import type { FaceFrame, FaceTracker } from '../sensors/face'
import { Series } from '../sensors/series'
/** Like the ESP32 (no camera of its own), or with tasks like the Pi. Sensor empty: no body at all. */
const simulatedDevice = (alive: boolean, tasks = false) =>
  simulated({ profile: alive ? 'living' : 'deepfake', caps: { ...DEFAULT_SIM_CAPS, camera: false, ir: false }, tasks })
/** The phone of the strong check's first step, held in a hand (or lying on a table). */
const simulatedPhone = (held = true) => simulated({ profile: held ? 'living' : 'deepfake', caps: DEFAULT_SIM_CAPS, phone: true })

import { CheckSession, type ActiveTask, type Level, type PulseSourceKind, type ReplayData, type SignedVerdict, type Snapshot } from './session'

const FRAME_MS = 16
/** Captured before any test fakes the timers: used to let real asynchronous work (Web Crypto) finish. */
const realSetTimeout = globalThis.setTimeout

// ---------------------------------------------------------------------------------------------
// Randomness

/** Small seeded random source (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

/** Seeds the session's hardware random source and the simulated device's Math.random. */
function seedRandomness(seed: number): void {
  const draw = rng(seed * 7919 + 13)
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: ArrayBufferView) => {
    const a = array as Uint32Array
    for (let i = 0; i < a.length; i++) a[i] = Math.floor(draw() * 2 ** 32)
    return array
  }) as typeof crypto.getRandomValues)
  vi.spyOn(Math, 'random').mockImplementation(rng(seed * 104729 + 7))
}

// ---------------------------------------------------------------------------------------------
// Browser stand-ins

let beeps = 0

class FakeAudioContext {
  state: AudioContextState = 'running'
  currentTime = 0
  destination = {}
  createOscillator() {
    beeps++
    return { type: 'sine', frequency: { value: 0 }, connect: (node: unknown) => node, start() {}, stop() {} }
  }
  createGain() {
    return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (node: unknown) => node }
  }
  async close() {
    this.state = 'closed'
  }
}

interface Post {
  url: string
  raw: string
  body: Record<string, unknown>
}

const CHALLENGE = { nonce: 'nonce-1234', iat: 1_899_999_880, exp: 1_900_000_000, siteKey: 'pulse-demo', ctx: '', mac: 'mac-abcd' }

/** Answers the two server routes the session calls and records what it sends. */
function stubServer() {
  const posts: Post[] = []
  let gets = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      let answer: unknown = { ok: false, error: 'unknown route' }
      if (url.endsWith('/api/challenge')) {
        gets++
        answer = CHALLENGE
      } else if (url.endsWith('/api/verify')) {
        const raw = String(init?.body ?? '')
        posts.push({ url, raw, body: JSON.parse(raw) })
        answer = { ok: true, token: 't' }
      }
      const text = JSON.stringify(answer)
      return { status: 200, text: async () => text } as unknown as Response
    }),
  )
  return { posts, gets: () => gets }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
  // requestAnimationFrame on the fake clock. Looked up at call time, so it uses the faked setTimeout.
  const frames = new Map<number, ReturnType<typeof setTimeout>>()
  let nextId = 1
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextId++
    frames.set(
      id,
      setTimeout(() => {
        frames.delete(id)
        cb(performance.now())
      }, FRAME_MS),
    )
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    clearTimeout(frames.get(id))
    frames.delete(id)
  })
  vi.stubGlobal('AudioContext', FakeAudioContext)
  // device-sim.ts uses window.setTimeout / window.setInterval.
  vi.stubGlobal('window', globalThis)
  beeps = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------------------------
// The scripted face

type Act = TaskKind | 'flash'

/** 0 -> 1 over 300 ms, holds 400 ms, back to 0 over 300 ms. */
function bump(d: number): number {
  const ramp = 300
  const hold = 400
  if (d < 0) return 0
  if (d < ramp) return d / ramp
  if (d < ramp + hold) return 1
  if (d < 2 * ramp + hold) return 1 - (d - ramp - hold) / ramp
  return 0
}

/** A face at rest with a little sensor noise, plus whatever moves were scheduled on it. */
class ScriptedFace {
  readonly acts: { kind: Act; at: number; dir: number }[] = []
  readonly rand: () => number
  /** From this moment (page clock, ms) the face is out of the picture. */
  awayFrom = Infinity

  constructor(seed: number) {
    this.rand = rng(seed)
  }

  /** Schedules a move that starts at `at` (page clock, ms). */
  do(kind: Act, at: number): void {
    this.acts.push({ kind, at, dir: this.rand() < 0.5 ? -1 : 1 })
  }

  frame(now: number): FaceFrame {
    let blink = 0.05
    let yaw = 0.02
    let pitch = 0.5
    let roll = 1
    for (const a of this.acts) {
      const d = now - a.at
      if (d < 0) continue
      if (a.kind === 'blink') {
        if (d < 120 || (d >= 450 && d < 570)) blink = 0.9 // twice
      } else if (a.kind === 'flash') {
        if (d < 120) blink = 0.9 // once, startled
      } else if (a.kind === 'left') yaw += 0.5 * CONFIG.headYawSign * bump(d)
      else if (a.kind === 'right') yaw -= 0.5 * CONFIG.headYawSign * bump(d)
      else if (a.kind === 'nod') pitch += 0.15 * bump(d)
      else roll += 18 * a.dir * bump(d)
    }
    const n = () => (this.rand() - 0.5) * 0.006
    if (now >= this.awayFrom) return { t: now, found: false, blink: 0, gazeX: 0, yaw: 0, pitch: 0, roll: 0, red: 0, green: 0, blue: 0 }
    return {
      t: now,
      found: true,
      blink: blink + n(),
      gazeX: n(),
      yaw: yaw + n(),
      pitch: pitch + n(),
      roll: roll + 20 * n(),
      red: 150 + n(),
      green: 110 + n(),
      blue: 90 + n(),
    }
  }
}

/** Reacts to what the session shows. Called with every snapshot, at the moment it is emitted. */
type Behaviour = (s: Snapshot, now: number, face: ScriptedFace) => void

/** A living person: follows each instruction after 400-800 ms and blinks when the flash fires. */
function person(opts: { ignore?: number[]; flashBlinkMs?: number } = {}): Behaviour {
  const seen = new Set<number>()
  let startled = 0
  return (s, now, face) => {
    if (s.task && !seen.has(s.task.index)) {
      seen.add(s.task.index)
      if (!opts.ignore?.includes(s.task.index)) face.do(s.task.kind, s.task.atMs + 400 + face.rand() * 400)
    }
    // Startled once by each flash.
    if (s.flash && s.stimuli.length > startled) {
      startled = s.stimuli.length
      face.do('flash', now + (opts.flashBlinkMs ?? 200))
    }
  }
}

/**
 * A recording of a person who once got "blink twice" then "turn left": it moves at the same moments
 * after the start, whatever the screen shows, and blinks where that run's flash happened to be.
 */
function fixedTimeRecording(): Behaviour {
  let started = false
  return (s, now, face) => {
    if (s.phase !== 'running' || started) return
    started = true
    face.do('blink', now + CONFIG.taskFirstMs + 620)
    face.do('left', now + CONFIG.taskFirstMs + CONFIG.taskWindowMs + CONFIG.taskGapMs + 540)
    face.do('flash', now + 10_900)
  }
}

// ---------------------------------------------------------------------------------------------
// The pulse

/** Feeds `series` with an irregular ~70 bpm finger pulse: 10 s of history, then live every 33 ms. */
function feedPhonePulse(series: Series, seed: number): () => void {
  const rand = rng(seed)
  const t0 = performance.now()
  const beats: number[] = []
  for (let b = t0 - 12_000, k = 0; b < t0 + 120_000; k++) {
    beats.push(b)
    b += 857 + 35 * Math.sin(k * 1.7) + (rand() - 0.5) * 40
  }
  let k = 0
  const value = (t: number) => {
    while (beats[k + 1] <= t) k++
    const phase = (t - beats[k]) / (beats[k + 1] - beats[k])
    return 50_000 + 400 * (Math.cos(2 * Math.PI * phase) + 0.3 * Math.cos(4 * Math.PI * phase)) + (rand() - 0.5) * 20
  }
  for (let t = t0 - 10_000; t < t0; t += 33) series.push(t, value(t))
  const id = setInterval(() => {
    const now = performance.now()
    series.push(now, value(now))
  }, 33)
  return () => clearInterval(id)
}

// ---------------------------------------------------------------------------------------------
// One run

interface RunOptions {
  seed: number
  level?: Level
  behaviour?: Behaviour
  pulseSource?: PulseSourceKind
  /** Default: a fresh Series fed with a live pulse when pulseSource is 'phone'. */
  phoneSeries?: Series | null
  /** Strong level: the Pulse sensor of step 2. Step 1's phone is a simulated one held in a hand unless `phone` is given. */
  device?: PulseDevice | null
  phone?: PulseDevice
  forge?: boolean
  oldVerdict?: SignedVerdict | null
  replay?: ReplayData | null
  /** Let real time pass between steps (needed when the device signs with Web Crypto). */
  realYield?: boolean
  maxMs?: number
}

interface RunResult {
  session: CheckSession
  final: Snapshot
  /** Each instruction as it first appeared on screen. */
  shown: ActiveTask[]
  runningAt: number
  decidingAt: number
  /** Strong level: when each step began running. */
  stepAt: number[]
  /** When the "look at the dot" first showed. */
  lookHereAt: number
  /** How many times the screen flashed white. */
  flashes: number
  posts: Post[]
  gets: number
  beeps: number
  face: ScriptedFace
}

async function runUntil(done: () => boolean, maxMs: number, realYield: boolean): Promise<void> {
  for (let t = 0; t < maxMs && !done(); t += 50) {
    await vi.advanceTimersByTimeAsync(50)
    if (realYield && !done()) await new Promise((resolve) => realSetTimeout(resolve, 0))
  }
}

async function runCheck(o: RunOptions): Promise<RunResult> {
  seedRandomness(o.seed)
  const server = stubServer()
  const face = new ScriptedFace(o.seed * 31 + 1)
  const behaviour = o.behaviour ?? person()
  const pulseSource = o.pulseSource ?? 'phone'
  let phoneSeries = o.phoneSeries
  let stopPulse = () => {}
  if (phoneSeries === undefined) {
    phoneSeries = null
    if (pulseSource === 'phone') {
      phoneSeries = new Series()
      stopPulse = feedPhonePulse(phoneSeries, o.seed * 17 + 3)
    }
  }

  const shown: ActiveTask[] = []
  const stepAt: number[] = []
  const phone = o.device && (o.level ?? 'quick') === 'strong' ? (o.phone ?? simulatedPhone()) : null
  let runningAt = NaN
  let decidingAt = NaN
  let lookHereAt = NaN
  let flashes = 0
  let flashing = false
  const tracker = {
    init: async () => {},
    read: (_video: HTMLVideoElement, now: number) => face.frame(now),
  } as unknown as FaceTracker

  const session = new CheckSession({
    level: o.level ?? 'quick',
    contestant: o.replay ? 'replay' : 'human',
    pulseSource,
    video: {} as HTMLVideoElement,
    tracker,
    phoneSeries,
    devices: phone && o.device ? [phone, o.device] : [],
    forge: o.forge ?? false,
    oldVerdict: o.oldVerdict ?? null,
    replay: o.replay ?? null,
    onChange: (s) => {
      const now = performance.now()
      if (s.phase === 'running' && Number.isNaN(runningAt)) runningAt = now
      if (s.phase === 'running' && s.strongStep !== null && stepAt[s.strongStep] === undefined) stepAt[s.strongStep] = now
      if (s.phase === 'deciding' && Number.isNaN(decidingAt)) decidingAt = now
      if (s.lookHere && Number.isNaN(lookHereAt)) lookHereAt = now
      if (s.flash && !flashing) flashes++
      flashing = !!s.flash
      if (s.task && shown[shown.length - 1] !== s.task && !shown.some((t) => t.index === s.task!.index)) shown.push(s.task)
      behaviour(s, now, face)
    },
  })

  try {
    // start() waits through the "3, 2, 1" on the fake clock, so the clock runs while it does.
    const started = session.start()
    const finished = () => session.snapshot.phase === 'done' || session.snapshot.phase === 'error'
    await runUntil(finished, (o.maxMs ?? 25_000) + CONFIG.countdownS * 1_000, o.realYield ?? false)
    await started
  } finally {
    stopPulse()
    await phone?.close()
  }
  return { session, final: session.snapshot, shown, runningAt, decidingAt, stepAt, lookHereAt, flashes, posts: server.posts, gets: server.gets(), beeps, face }
}

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1)

// ---------------------------------------------------------------------------------------------
// Tests

describe('CheckSession, quick level', () => {
  it('passes a living person who follows every instruction and blinks at the flashes', async () => {
    const r = await runCheck({ seed: 1 })
    const s = r.final

    expect(s.phase).toBe('done')
    expect(s.taskTotal).toBe(CONFIG.taskCount)
    expect(s.tasks).toHaveLength(CONFIG.taskCount)
    expect(s.tasks.map((t) => t.done)).toEqual(Array(CONFIG.taskCount).fill(true))
    for (const t of s.tasks) {
      expect(t.latencyMs).toBeGreaterThanOrEqual(400)
      expect(t.latencyMs).toBeLessThanOrEqual(1_000)
    }
    // Both flashes got a reaction, so no third one.
    expect(s.stimuli).toHaveLength(CONFIG.quickFlashCount)
    expect(r.beeps).toBe(CONFIG.quickFlashCount)
    for (const e of s.stimuli) {
      expect(e.blinkMs).toBeGreaterThanOrEqual(190)
      expect(e.blinkMs).toBeLessThanOrEqual(230)
      expect(e.pupil).toBeNull() // the scripted face has no eyes to measure
    }
    expect(s.pulse?.present, s.pulse?.reason).toBe(true)
    expect(s.verdict?.pass, s.verdict?.reasons.join('; ')).toBe(true)
    expect(s.server).toEqual({ ok: true, token: 't' })

    // One challenge asked for, one verdict sent, and the verdict carries no raw data.
    expect(r.gets).toBe(1)
    expect(r.posts).toHaveLength(1)
    const { body, raw } = r.posts[0]
    // Counts only, and the server's rule on them gives exactly what the screen shows.
    expect(Object.keys(body).sort()).toEqual(['challenge', 'evidence', 'level'])
    expect(body.challenge).toEqual(CHALLENGE)
    expect(body.level).toBe('quick')
    expect(Object.keys(body.evidence as Evidence).sort()).toEqual(['bpm', 'hrJumps', 'pulsePresent', 'reactions', 'rhythm', 'stimulusCount', 'taskCount', 'tasksDone'])
    expect(quickDecision(body.evidence as Evidence)).toMatchObject({ pass: true, score: s.verdict?.score })
    expect(raw.length).toBeLessThan(400)
    expect(raw).not.toMatch(/frames|blink|gaze|yaw|red|green|samples|\[/)
    // The data panel shows the same bytes that were sent.
    expect(s.net.filter((n) => n.direction === 'sent' && n.what === '/api/verify').map((n) => n.body)).toEqual([raw])
  })

  it('passes the same person on many draws of instructions', { timeout: 20_000 }, async () => {
    const failures: string[] = []
    for (const seed of SEEDS) {
      const r = await runCheck({ seed })
      if (!r.final.verdict?.pass) failures.push(`seed ${seed}: ${r.final.verdict?.reasons.join('; ')}`)
    }
    expect(failures).toEqual([])
  })

  it('fails a person who ignores one instruction, and names it', async () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const ignored = seed % 2
      const r = await runCheck({ seed, behaviour: person({ ignore: [ignored] }) })
      const s = r.final
      expect(s.phase).toBe('done')
      expect(s.tasks).toHaveLength(CONFIG.taskCount)
      expect(s.tasks[ignored].done).toBe(false)
      expect(s.tasks[1 - ignored].done).toBe(true)
      expect(s.verdict?.pass).toBe(false)
      const missed = TASK_NAME[s.tasks[ignored].kind].toLowerCase()
      expect(s.verdict?.reasons.some((reason) => reason.startsWith('Missed') && reason.includes(missed))).toBe(true)
      expect(quickDecision(r.posts[0].body.evidence as Evidence).pass).toBe(false)
    }
  })

  it('stops when the face leaves the camera for too long, and says why', async () => {
    const walk = person()
    const r = await runCheck({
      seed: 5,
      behaviour: (s, now, face) => {
        walk(s, now, face)
        if (s.task && face.awayFrom === Infinity) face.awayFrom = now + 300
      },
    })
    expect(r.final.phase).toBe('error')
    expect(r.final.message).toMatch(/face left the camera/i)
    expect(r.posts).toHaveLength(0) // nothing was sent: no verdict
  })

  it('fails a person who does not react to the flash', async () => {
    // Blinks 1.5 s later: outside the reaction window.
    const r = await runCheck({ seed: 3, behaviour: person({ flashBlinkMs: 1_500 }) })
    expect(r.final.tasks.every((t) => t.done)).toBe(true)
    expect(r.final.stimuli[0].blinkMs).toBeNull()
    expect(r.final.verdict?.pass).toBe(false)
    // No reaction to either flash: one more chance, never more.
    expect(r.final.stimuli).toHaveLength(CONFIG.quickFlashMax)
    expect(r.beeps).toBe(CONFIG.quickFlashMax)
    const extra = r.final.stimuli[2].atMs - r.final.stimuli[1].atMs
    expect(extra).toBeGreaterThanOrEqual(Math.max(CONFIG.stimulusGapMinMs, REACTION_WINDOW_MS) - 2 * FRAME_MS)
    expect(extra).toBeLessThanOrEqual(CONFIG.stimulusGapMaxMs + 2 * FRAME_MS)
  })

  it('fails a recording that moves at fixed times, in most draws', { timeout: 30_000 }, async () => {
    let failedTask = 0
    let passed = 0
    for (const seed of SEEDS) {
      // A face that keeps moving makes each flash wait its longest (flashReadyMaxWaitMs), so give it time.
      const r = await runCheck({ seed, behaviour: fixedTimeRecording(), maxMs: 40_000 })
      expect(r.final.phase).toBe('done')
      if (r.final.tasks.some((t) => !t.done)) failedTask++
      if (r.final.verdict?.pass) passed++
    }
    // It can only follow both by luck: when the draw is exactly "blink, then left" (1 in 20).
    expect(failedTask).toBeGreaterThanOrEqual(16)
    expect(passed).toBeLessThanOrEqual(4)
  })

  it('fails the replay attacker (a real recorded run played back) on the instructions, in most draws', { timeout: 30_000 }, async () => {
    const recorded = await runCheck({ seed: 101 })
    expect(recorded.final.verdict?.pass).toBe(true)
    const replay = recorded.session.exportReplay()
    expect(replay.frames.t.length).toBeGreaterThan(500)
    expect(replay.frames.yaw?.length).toBe(replay.frames.t.length)
    const recordedKinds = recorded.final.tasks.map((t) => t.kind).join(',')

    let failedTask = 0
    for (const seed of SEEDS) {
      // As the screen sets it up (Verify.tsx): pulse source from the recording, phone series always present.
      // Once the recording runs out no face is seen, so the flashes wait their longest: give it time.
      const r = await runCheck({ seed, replay, pulseSource: replay.source, phoneSeries: new Series(), maxMs: 40_000 })
      expect(r.final.phase).toBe('done')
      const kinds = r.final.tasks.map((t) => t.kind).join(',')
      if (r.final.tasks.some((t) => !t.done)) failedTask++
      else expect(kinds).toBe(recordedKinds) // only an identical draw can be followed
    }
    expect(failedTask).toBeGreaterThanOrEqual(16)
  })

  it('reads the replayed pulse when the replay is not paired with a phone series (control)', async () => {
    const recorded = await runCheck({ seed: 101 })
    const replay = recorded.session.exportReplay()
    expect(replay.source).toBe('phone')
    expect(replay.pulse.t.length).toBeGreaterThan(300)
    const r = await runCheck({ seed: 5, replay, pulseSource: 'face', phoneSeries: null })
    expect(r.final.pulse?.present, r.final.pulse?.reason).toBe(true)
  })

  // Was a bug: with the screen's phone series passed in, the replayed pulse was never read
  // (and a phone still streaming into that series would have lent the attacker its pulse).
  it('reads the replayed pulse when the screen passes its phone series (as Verify.tsx does)', async () => {
    const recorded = await runCheck({ seed: 101 })
    const replay = recorded.session.exportReplay()
    const r = await runCheck({ seed: 5, replay, pulseSource: replay.source, phoneSeries: new Series() })
    expect(r.final.pulse?.present, r.final.pulse?.reason).toBe(true)
  })

  it('gives two distinct instructions in any order, never left and right; flashes only after them, with the dot shown', async () => {
    const firstKinds = new Set<TaskKind>()
    const lastKinds = new Set<TaskKind>()
    const flashOffsets: number[] = []
    for (const seed of SEEDS) {
      const r = await runCheck({ seed })
      const { shown, runningAt } = r
      const s = r.final
      expect(shown).toHaveLength(CONFIG.taskCount)
      const kinds = shown.map((t) => t.kind)
      expect(new Set(kinds).size).toBe(kinds.length)
      expect(kinds.includes('left') && kinds.includes('right')).toBe(false)
      expect(s.tasks.map((t) => t.kind)).toEqual(kinds)
      firstKinds.add(kinds[0])
      lastKinds.add(kinds[kinds.length - 1])

      // Each instruction appears at its planned moment (to within a frame or two).
      shown.forEach((t, i) => {
        const planned = CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs)
        expect(t.atMs - runningAt).toBeGreaterThanOrEqual(planned)
        expect(t.atMs - runningAt).toBeLessThanOrEqual(planned + 2 * FRAME_MS)
        expect(t.untilMs - t.atMs).toBe(CONFIG.taskWindowMs)
      })

      // The flashes: the first a moment after the last instruction ends (this face is still and its eyes
      // open, so none waits), the next far enough on for the pupil to have widened again.
      expect(s.stimuli).toHaveLength(CONFIG.quickFlashCount)
      const last = shown[shown.length - 1]
      const afterLast = s.stimuli[0].atMs - last.untilMs
      expect(afterLast).toBeGreaterThanOrEqual(CONFIG.flashAfterTasksQuickMinMs - 2 * FRAME_MS)
      expect(afterLast).toBeLessThanOrEqual(CONFIG.flashAfterTasksQuickMaxMs + 2 * FRAME_MS)
      const gap = s.stimuli[1].atMs - s.stimuli[0].atMs
      expect(gap).toBeGreaterThanOrEqual(CONFIG.stimulusGapMinMs - 2 * FRAME_MS)
      expect(gap).toBeLessThanOrEqual(CONFIG.stimulusGapMaxMs + 2 * FRAME_MS)
      // No flash while any instruction is on screen, and the dot is up before the first.
      for (const e of s.stimuli) expect(shown.some((t) => e.atMs >= t.atMs && e.atMs <= t.untilMs + 150)).toBe(false)
      expect(r.lookHereAt).toBeGreaterThan(last.untilMs)
      expect(r.lookHereAt).toBeLessThan(s.stimuli[0].atMs)
      expect(s.lookHere).toBe(false)
      flashOffsets.push(s.stimuli[0].atMs - runningAt)
    }
    // Different draws give different instructions, in any order, and different flash moments.
    expect(firstKinds.size).toBeGreaterThanOrEqual(3)
    expect(lastKinds.size).toBeGreaterThanOrEqual(3)
    expect(new Set(flashOffsets.map((x) => Math.round(x / 50))).size).toBeGreaterThanOrEqual(10)
    expect(Math.max(...flashOffsets) - Math.min(...flashOffsets)).toBeGreaterThan(600)
  })

  it('lasts about 17.5 to 21 s from the first frame to the decision', async () => {
    // From config.ts: the last instruction ends at 1.5 + 4.4 + 3.8 = 9.7 s; the first flash 0.8-2.2 s
    // later; the second 4-6 s after that, then a 3.2 s tail for the pupil to widen again.
    const lastEnd = CONFIG.taskFirstMs + (CONFIG.taskCount - 1) * (CONFIG.taskWindowMs + CONFIG.taskGapMs) + CONFIG.taskWindowMs
    const gaps = CONFIG.quickFlashCount - 1
    const lengths: number[] = []
    for (const seed of SEEDS) {
      const r = await runCheck({ seed })
      const length = r.decidingAt - r.runningAt
      lengths.push(length)
      expect(length).toBeGreaterThanOrEqual(lastEnd + CONFIG.flashAfterTasksQuickMinMs + gaps * CONFIG.stimulusGapMinMs + CONFIG.tailMs)
      expect(length).toBeLessThanOrEqual(lastEnd + CONFIG.flashAfterTasksQuickMaxMs + gaps * CONFIG.stimulusGapMaxMs + CONFIG.tailMs + 3 * FRAME_MS)
    }
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual(17_500)
    expect(Math.max(...lengths)).toBeLessThanOrEqual(21_200)
  })
})

// Real time passes too (the devices sign with Web Crypto), and each step has its "3, 2, 1".
describe('CheckSession, strong level: the simulated phone, then the simulated Pulse sensor', { timeout: 90_000 }, () => {
  // Each simulated device's own key, as the server derives it (server/core.ts deriveDeviceKey).
  const key = async (id: string) =>
    import.meta.env.VITE_DEV_DEVICE_MASTER_KEY ? hmacHex(import.meta.env.VITE_DEV_DEVICE_MASTER_KEY, id) : import.meta.env.VITE_DEV_DEVICE_KEY || 'no-key'
  const signed = async (id: string, pass: boolean, score: number) => hmacHex(await key(id), deviceMessage(CHALLENGE.nonce, CHALLENGE.ctx, id, pass, score))
  const STRONG_MS = 75_000
  /** The devices' signed verdicts in a strong check's request, as it was sent. */
  const sent = (r: RunResult): DeviceSignature[] => r.posts[0].body.devices as DeviceSignature[]
  const KEYS = ['axes', 'deviceId', 'pass', 'score', 'sig']

  it("runs the phone, then the Pulse sensor, and forwards both devices' signed verdicts unchanged", async () => {
    const device = simulatedDevice(true)
    const r = await runCheck({ seed: 4, level: 'strong', device, pulseSource: 'device', realYield: true, maxMs: STRONG_MS })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(s.stepVerdicts.map((v) => v.deviceId)).toEqual(['pulse-sim-phone-01', 'pulse-sim-pi-01'])
    expect(s.deviceVerdict).toBe(s.stepVerdicts[1])
    // Three surprises in each step; the instructions in the Pulse sensor's step only (the phone gives its own prompts).
    expect(s.stimuli).toHaveLength(2 * CONFIG.stimulusCount)
    expect(r.beeps).toBe(2 * CONFIG.stimulusCount)
    expect(s.tasks).toHaveLength(CONFIG.taskCount)
    expect(s.tasks.every((t) => t.done)).toBe(true)
    expect(s.verdict?.pass).toBe(true)
    expect(s.verdict?.score).toBe(Math.min(...s.stepVerdicts.map((v) => v.score)))
    // The heart from the Pulse sensor, though the phone has none.
    expect(s.verdict?.axes).toMatchObject({ cardio: 'pass', reflex: 'pass', physical: 'pass' })
    const reasons = s.verdict!.reasons.join(' | ')
    expect(reasons).toContain('Both steps passed')
    expect(reasons).toContain('Phone: Pulse: not measured by this device')
    expect(reasons).toContain('Pulse sensor: Device read a pulse')

    // The sensor's step began after the phone signed, and after its own "3, 2, 1".
    expect(r.stepAt[1] - r.stepAt[0]).toBeGreaterThanOrEqual(CONFIG.baselineMs + CONFIG.tailMs + CONFIG.countdownS * 1_000)

    expect(r.posts).toHaveLength(1)
    const { body } = r.posts[0]
    expect(Object.keys(body).sort()).toEqual(['challenge', 'devices', 'level'])
    expect(body).toMatchObject({ challenge: CHALLENGE, level: 'strong' })
    expect(sent(r)).toHaveLength(2)
    for (const [i, v] of s.stepVerdicts.entries()) {
      expect(Object.keys(sent(r)[i]).sort()).toEqual(KEYS)
      expect(sent(r)[i]).toMatchObject({ deviceId: v.deviceId, pass: v.pass, score: v.score, sig: v.sig })
      expect(sent(r)[i].sig).toBe(await signed(v.deviceId, v.pass, v.score))
    }
    expect(device.handlers).toEqual({})
    await device.close()
  })

  it('is not human when the phone lay on a table, though the Pulse sensor passed', async () => {
    const device = simulatedDevice(true)
    const r = await runCheck({ seed: 5, level: 'strong', device, phone: simulatedPhone(false), pulseSource: 'device', realYield: true, maxMs: STRONG_MS })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(s.stepVerdicts.map((v) => v.pass)).toEqual([false, true])
    expect(s.verdict?.pass).toBe(false)
    expect(s.verdict?.reasons[0]).toContain('phone step')
    expect(sent(r).map((d) => d.pass)).toEqual([false, true])
    await device.close()
  })

  it('with forge on, sends pass true and score 99 for both under the signatures of what they really signed', async () => {
    const device = simulatedDevice(false) // sensor empty: the device signs a failed verdict
    const r = await runCheck({ seed: 6, level: 'strong', device, pulseSource: 'device', forge: true, realYield: true, maxMs: STRONG_MS })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(s.deviceVerdict).toMatchObject({ nonce: CHALLENGE.nonce, pass: false, score: 0 })
    // The screen still shows what the devices decided ...
    expect(s.verdict?.pass).toBe(false)
    // ... while the browser sends the forged ones with the devices' real signatures.
    const sensor = sent(r)[1]
    expect(sensor).toMatchObject({ deviceId: 'pulse-sim-pi-01', pass: true, score: 99, sig: s.deviceVerdict!.sig })
    expect(sensor.sig).toBe(await signed('pulse-sim-pi-01', false, 0))
    expect(sensor.sig).not.toBe(await signed('pulse-sim-pi-01', true, 99))
    expect(sent(r)[0]).toMatchObject({ pass: true, score: 99 })
    await device.close()
  })

  it('ignores instructions for the verdict: the devices decide alone (tasks are not signed)', async () => {
    const device = simulatedDevice(true)
    const r = await runCheck({ seed: 8, level: 'strong', device, pulseSource: 'device', behaviour: person({ ignore: [0, 1] }), realYield: true, maxMs: STRONG_MS })
    expect(r.final.tasks.every((t) => !t.done)).toBe(true)
    expect(r.final.verdict?.pass).toBe(true)
    expect(r.final.verdict?.reasons.join(' ')).toContain('Followed 0 of 2 instructions (checked on this laptop, not signed)')
    expect(sent(r).every((d) => d.pass)).toBe(true)
    await device.close()
  })

  it("with an old check's verdicts to send again, posts those under this check's challenge (the server refuses them: core.test.ts)", async () => {
    const device = simulatedDevice(true)
    const old: SignedVerdict = [
      { deviceId: 'pulse-sim-phone-01', pass: true, score: 95, sig: 'cd'.repeat(32) },
      { deviceId: 'pulse-sim-pi-01', pass: true, score: 97, sig: 'ab'.repeat(32) },
    ] // signed for some earlier check's code
    const r = await runCheck({ seed: 12, level: 'strong', device, pulseSource: 'device', oldVerdict: old, realYield: true, maxMs: STRONG_MS })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    const { body } = r.posts[0]
    expect(body).toMatchObject({ challenge: CHALLENGE, level: 'strong', devices: old })
    expect(sent(r)[1].sig).not.toBe(s.deviceVerdict!.sig)
    await device.close()
  })

  it('with a Pulse sensor that has its own side lamps, never flashes the screen in its step but still records and beeps', async () => {
    const device = simulatedDevice(true, true)
    device.hello.lamps = true
    const r = await runCheck({ seed: 11, level: 'strong', device, pulseSource: 'device', behaviour: person(), realYield: true, maxMs: STRONG_MS })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    // The phone has no lamps: the screen is the flash in its step only.
    expect(r.flashes).toBe(CONFIG.stimulusCount)
    expect(s.stimuli).toHaveLength(2 * CONFIG.stimulusCount)
    expect(r.beeps).toBeGreaterThanOrEqual(2 * CONFIG.stimulusCount)
    await device.close()
  })

  it('with a Pulse sensor that gives the tasks (the Pi), shows its tasks and judges none here', async () => {
    const device = simulatedDevice(true, true)
    const r = await runCheck({
      seed: 9,
      level: 'strong',
      device,
      pulseSource: 'device',
      behaviour: person({ ignore: [0, 1] }), // the device judges, so what this face does not matter
      realYield: true,
      maxMs: STRONG_MS,
    })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(r.shown).toHaveLength(CONFIG.taskCount)
    expect(s.tasks).toHaveLength(CONFIG.taskCount)
    expect(s.tasks.map((t) => t.kind)).toEqual(r.shown.map((t) => t.kind))
    expect(s.tasks.every((t) => t.done)).toBe(true)
    expect(s.verdict?.reasons.join(' ')).toContain('Device saw 2 of 2 instructions followed')
    expect(s.verdict?.reasons.join(' ')).not.toContain('checked on this laptop')
    expect(s.stimuli).toHaveLength(2 * CONFIG.stimulusCount)
    expect(r.flashes).toBe(2 * CONFIG.stimulusCount) // no lamps of its own, so the screen is the flash
    // The sensor's first surprise came after its last task window, as on the Pi.
    const lastTaskEnd = CONFIG.taskFirstMs + CONFIG.taskCount * (CONFIG.taskWindowMs + CONFIG.taskGapMs) - CONFIG.taskGapMs
    expect(s.stimuli[CONFIG.stimulusCount].atMs - r.stepAt[1]).toBeGreaterThanOrEqual(lastTaskEnd + CONFIG.flashAfterTasksMinMs - 50)
    await device.close()
  })
})
