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
import { CONFIG } from '../signal/config'
import { TASK_NAME, type TaskKind } from '../signal/tasks'
import type { PulseDevice } from '../sensors/device'
import { simulatedDevice } from '../sensors/device-sim'
import type { FaceFrame, FaceTracker } from '../sensors/face'
import { Series } from '../sensors/series'
import { CheckSession, type ActiveTask, type Level, type PulseSourceKind, type ReplayData, type Snapshot } from './session'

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

const CHALLENGE = { nonce: 'nonce-1234', exp: 1_900_000_000, mac: 'mac-abcd' }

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
  let startled = false
  return (s, now, face) => {
    if (s.task && !seen.has(s.task.index)) {
      seen.add(s.task.index)
      if (!opts.ignore?.includes(s.task.index)) face.do(s.task.kind, s.task.atMs + 400 + face.rand() * 400)
    }
    if (s.flash && !startled) {
      startled = true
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
  device?: PulseDevice | null
  forge?: boolean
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
  let runningAt = NaN
  let decidingAt = NaN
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
    device: o.device ?? null,
    forge: o.forge ?? false,
    replay: o.replay ?? null,
    onChange: (s) => {
      const now = performance.now()
      if (s.phase === 'running' && Number.isNaN(runningAt)) runningAt = now
      if (s.phase === 'deciding' && Number.isNaN(decidingAt)) decidingAt = now
      if (s.task && shown[shown.length - 1] !== s.task && !shown.some((t) => t.index === s.task!.index)) shown.push(s.task)
      behaviour(s, now, face)
    },
  })

  try {
    await session.start()
    const finished = () => session.snapshot.phase === 'done' || session.snapshot.phase === 'error'
    await runUntil(finished, o.maxMs ?? 25_000, o.realYield ?? false)
  } finally {
    stopPulse()
  }
  return { session, final: session.snapshot, shown, runningAt, decidingAt, posts: server.posts, gets: server.gets(), beeps, face }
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
  it('passes a living person who follows every instruction and blinks at the flash', async () => {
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
    expect(s.stimuli).toHaveLength(1)
    expect(r.beeps).toBe(1)
    expect(s.stimuli[0].blinkMs).toBeGreaterThanOrEqual(190)
    expect(s.stimuli[0].blinkMs).toBeLessThanOrEqual(230)
    expect(s.pulse?.present, s.pulse?.reason).toBe(true)
    expect(s.verdict?.pass, s.verdict?.reasons.join('; ')).toBe(true)
    expect(s.server).toEqual({ ok: true, token: 't' })

    // One challenge asked for, one verdict sent, and the verdict carries no raw data.
    expect(r.gets).toBe(1)
    expect(r.posts).toHaveLength(1)
    const { body, raw } = r.posts[0]
    expect(Object.keys(body).sort()).toEqual(['challenge', 'level', 'pass', 'score'])
    expect(body.challenge).toEqual(CHALLENGE)
    expect(body.level).toBe('quick')
    expect(body.pass).toBe(true)
    expect(Number.isInteger(body.score)).toBe(true)
    expect(body.score).toBeGreaterThanOrEqual(0)
    expect(body.score).toBeLessThanOrEqual(100)
    expect(body.score).toBe(s.verdict?.score)
    expect(raw.length).toBeLessThan(200)
    expect(raw).not.toMatch(/frames|blink|gaze|yaw|red|green|pulse|samples|\[/)
    // The data panel shows the same bytes that were sent.
    expect(s.net.filter((n) => n.direction === 'sent').map((n) => n.body)).toEqual([raw])
  })

  it('passes the same person on many draws of instructions', async () => {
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
      expect(r.posts[0].body.pass).toBe(false)
    }
  })

  it('fails a person who does not react to the flash', async () => {
    // Blinks 1.5 s later: outside the reaction window.
    const r = await runCheck({ seed: 3, behaviour: person({ flashBlinkMs: 1_500 }) })
    expect(r.final.tasks.every((t) => t.done)).toBe(true)
    expect(r.final.stimuli[0].blinkMs).toBeNull()
    expect(r.final.verdict?.pass).toBe(false)
  })

  it('fails a recording that moves at fixed times, in most draws', async () => {
    let failedTask = 0
    let passed = 0
    for (const seed of SEEDS) {
      const r = await runCheck({ seed, behaviour: fixedTimeRecording() })
      expect(r.final.phase).toBe('done')
      if (r.final.tasks.some((t) => !t.done)) failedTask++
      if (r.final.verdict?.pass) passed++
    }
    // It can only follow both by luck: when the draw is exactly "blink, then left" (1 in 20).
    expect(failedTask).toBeGreaterThanOrEqual(16)
    expect(passed).toBeLessThanOrEqual(4)
  })

  it('fails the replay attacker (a real recorded run played back) on the instructions, in most draws', async () => {
    const recorded = await runCheck({ seed: 101 })
    expect(recorded.final.verdict?.pass).toBe(true)
    const replay = recorded.session.exportReplay()
    expect(replay.frames.t.length).toBeGreaterThan(500)
    expect(replay.frames.yaw?.length).toBe(replay.frames.t.length)
    const recordedKinds = recorded.final.tasks.map((t) => t.kind).join(',')

    let failedTask = 0
    for (const seed of SEEDS) {
      // As the screen sets it up (Verify.tsx): pulse source from the recording, phone series always present.
      const r = await runCheck({ seed, replay, pulseSource: replay.source, phoneSeries: new Series() })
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

  it('gives two distinct instructions, never left and right, then one flash after the last window', async () => {
    const firstKinds = new Set<TaskKind>()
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

      // Each instruction appears at its planned moment (to within a frame or two).
      shown.forEach((t, i) => {
        const planned = CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs)
        expect(t.atMs - runningAt).toBeGreaterThanOrEqual(planned)
        expect(t.atMs - runningAt).toBeLessThanOrEqual(planned + 2 * FRAME_MS)
        expect(t.untilMs - t.atMs).toBe(CONFIG.taskWindowMs)
      })

      // The flash: after the last instruction's window has closed.
      expect(s.stimuli).toHaveLength(CONFIG.stimulusCount)
      const last = shown[shown.length - 1]
      const afterWindow = s.stimuli[0].atMs - last.untilMs
      expect(afterWindow).toBeGreaterThanOrEqual(CONFIG.flashAfterTasksMinMs - 2 * FRAME_MS)
      expect(afterWindow).toBeLessThanOrEqual(CONFIG.flashAfterTasksMaxMs + 2 * FRAME_MS)
      flashOffsets.push(s.stimuli[0].atMs - runningAt)
    }
    // Different draws give different instructions and different flash moments.
    expect(firstKinds.size).toBeGreaterThanOrEqual(3)
    expect(new Set(flashOffsets.map((x) => Math.round(x / 50))).size).toBeGreaterThanOrEqual(10)
    expect(Math.max(...flashOffsets) - Math.min(...flashOffsets)).toBeGreaterThan(600)
  })

  it('lasts about 12 to 13.5 s from the first frame to the decision', async () => {
    // From config.ts: last window ends at 1.5 + 4.4 + 3.8 = 9.7 s, the flash 0.3-1.8 s later, then a 2 s tail.
    const tasksEnd = CONFIG.taskFirstMs + (CONFIG.taskCount - 1) * (CONFIG.taskWindowMs + CONFIG.taskGapMs) + CONFIG.taskWindowMs
    const shortest = tasksEnd + CONFIG.flashAfterTasksMinMs + CONFIG.tailMs
    const longest = tasksEnd + CONFIG.flashAfterTasksMaxMs + CONFIG.tailMs
    const lengths: number[] = []
    for (const seed of SEEDS) {
      const r = await runCheck({ seed })
      const length = r.decidingAt - r.runningAt
      lengths.push(length)
      expect(length).toBeGreaterThanOrEqual(shortest)
      expect(length).toBeLessThanOrEqual(longest + 3 * FRAME_MS)
    }
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual(11_500)
    expect(Math.max(...lengths)).toBeLessThanOrEqual(16_000)
  })
})

describe('CheckSession, strong level with the simulated device', () => {
  const key = () => import.meta.env.VITE_DEV_DEVICE_KEY || 'no-key'

  it("forwards the device's signed verdict unchanged", async () => {
    const device = simulatedDevice(true)
    const r = await runCheck({ seed: 4, level: 'strong', device, pulseSource: 'device', realYield: true, maxMs: 30_000 })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(s.deviceVerdict).not.toBeNull()
    expect(s.stimuli).toHaveLength(CONFIG.stimulusCount)
    expect(r.beeps).toBe(CONFIG.stimulusCount)
    expect(s.tasks).toHaveLength(CONFIG.taskCount)
    expect(s.tasks.every((t) => t.done)).toBe(true)
    expect(s.verdict?.pass).toBe(true)
    expect(s.verdict?.score).toBe(92)

    expect(r.posts).toHaveLength(1)
    const { body } = r.posts[0]
    expect(Object.keys(body).sort()).toEqual(['challenge', 'level', 'pass', 'score', 'sig'])
    expect(body).toMatchObject({ challenge: CHALLENGE, level: 'strong', pass: true, score: 92, sig: s.deviceVerdict!.sig })
    expect(body.sig).toBe(await hmacHex(key(), `${CHALLENGE.nonce}|1|92`))
    // The check ended when the device signed: baseline + tail after the start.
    expect(r.decidingAt - r.runningAt).toBeGreaterThanOrEqual(CONFIG.baselineMs + CONFIG.tailMs)
    expect(device.handlers).toEqual({})
    await device.close()
  })

  it('with forge on, sends pass true and score 99 under the signature of what the device really signed', async () => {
    const device = simulatedDevice(false) // sensor empty: the device signs a failed verdict
    const r = await runCheck({
      seed: 6,
      level: 'strong',
      device,
      pulseSource: 'device',
      forge: true,
      realYield: true,
      maxMs: 30_000,
    })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(s.deviceVerdict).toMatchObject({ nonce: CHALLENGE.nonce, pass: false, score: 0 })
    // The screen still shows what the device decided ...
    expect(s.verdict?.pass).toBe(false)
    // ... while the browser sends the forged one with the device's real signature.
    const { body } = r.posts[0]
    expect(body).toMatchObject({ challenge: CHALLENGE, level: 'strong', pass: true, score: 99, sig: s.deviceVerdict!.sig })
    expect(body.sig).toBe(await hmacHex(key(), `${CHALLENGE.nonce}|0|0`))
    expect(body.sig).not.toBe(await hmacHex(key(), `${CHALLENGE.nonce}|1|99`))
    await device.close()
  })

  it('ignores instructions for the verdict: the device decides alone (tasks are not signed)', async () => {
    const device = simulatedDevice(true)
    const r = await runCheck({
      seed: 8,
      level: 'strong',
      device,
      pulseSource: 'device',
      behaviour: person({ ignore: [0, 1] }),
      realYield: true,
      maxMs: 30_000,
    })
    expect(r.final.tasks.every((t) => !t.done)).toBe(true)
    expect(r.final.verdict?.pass).toBe(true)
    expect(r.final.verdict?.reasons.join(' ')).toContain('Followed 0 of 2 instructions (checked on this laptop, not signed)')
    expect(r.posts[0].body.pass).toBe(true)
    await device.close()
  })

  it('with a device that gives the tasks (the Pi), shows its tasks and judges none here', async () => {
    const device = simulatedDevice(true, true)
    const r = await runCheck({
      seed: 9,
      level: 'strong',
      device,
      pulseSource: 'device',
      behaviour: person({ ignore: [0, 1] }), // the device judges, so what this face does not matter
      realYield: true,
      maxMs: 30_000,
    })
    const s = r.final
    expect(s.phase, s.message).toBe('done')
    expect(r.shown).toHaveLength(CONFIG.taskCount)
    expect(s.tasks).toHaveLength(CONFIG.taskCount)
    expect(s.tasks.map((t) => t.kind)).toEqual(r.shown.map((t) => t.kind))
    expect(s.tasks.every((t) => t.done)).toBe(true)
    expect(s.verdict?.reasons.join(' ')).toContain('Device saw 2 of 2 instructions followed')
    expect(s.verdict?.reasons.join(' ')).not.toContain('checked on this laptop')
    expect(s.stimuli).toHaveLength(CONFIG.stimulusCount)
    // The surprise came after the last task window, as on the Pi.
    const lastTaskEnd = CONFIG.taskFirstMs + CONFIG.taskCount * (CONFIG.taskWindowMs + CONFIG.taskGapMs) - CONFIG.taskGapMs
    expect(s.stimuli[0].atMs - r.runningAt).toBeGreaterThanOrEqual(lastTaskEnd + CONFIG.flashAfterTasksMinMs - 50)
    expect(Object.keys(r.posts[0].body).sort()).toEqual(['challenge', 'level', 'pass', 'score', 'sig'])
    await device.close()
  })
})
