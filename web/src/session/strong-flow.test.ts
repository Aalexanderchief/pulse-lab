import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deviceMessage, type AxesSummary, type Challenge } from '../../server/protocol'
import { CONFIG } from '../signal/config'
import type { TaskKind } from '../signal/tasks'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import { simulatedDevice as simulated } from '../sensors/device-sim'
import { DEFAULT_SIM_CAPS } from '../sensors/device-types'
import type { FaceFrame, FaceTracker } from '../sensors/face'
import { Series } from '../sensors/series'
import { IDLE, initialPipeline, type Snapshot } from './types'
import {
  combineStep1,
  combineTwoSteps,
  IDLE_PHONE_STATE,
  StrongFlow,
  type Step1Outcome,
  type Step2Outcome,
  type StrongFlowSnapshot,
} from './strong-flow'

const FRAME_MS = 16
const realSetTimeout = globalThis.setTimeout

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

function seedRandomness(seed: number): void {
  const draw = rng(seed * 7919 + 13)
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: ArrayBufferView) => {
    const a = array as Uint32Array
    for (let i = 0; i < a.length; i++) a[i] = Math.floor(draw() * 2 ** 32)
    return array
  }) as typeof crypto.getRandomValues)
  vi.spyOn(Math, 'random').mockImplementation(rng(seed * 104729 + 7))
}

class FakeAudioContext {
  state: AudioContextState = 'running'
  currentTime = 0
  destination = {}
  createOscillator() {
    return { type: 'sine', frequency: { value: 0 }, connect: (node: unknown) => node, start() {}, stop() {} }
  }
  createGain() {
    return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (node: unknown) => node }
  }
  async close() {
    this.state = 'closed'
  }
}

type Act = TaskKind | 'flash'

function bump(d: number): number {
  const ramp = 300
  const hold = 400
  if (d < 0) return 0
  if (d < ramp) return d / ramp
  if (d < ramp + hold) return 1
  if (d < 2 * ramp + hold) return 1 - (d - ramp - hold) / ramp
  return 0
}

class ScriptedFace {
  readonly acts: { kind: Act; at: number; dir: number }[] = []
  readonly rand: () => number

  constructor(seed: number) {
    this.rand = rng(seed)
  }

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
        if (d < 120 || (d >= 450 && d < 570)) blink = 0.9
      } else if (a.kind === 'flash') {
        if (d < 120) blink = 0.9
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

function person(opts: { ignore?: number[]; flashBlinkMs?: number } = {}) {
  const seen = new Set<number>()
  let startled = 0
  return (s: Snapshot, now: number, face: ScriptedFace) => {
    if (s.task && !seen.has(s.task.index)) {
      seen.add(s.task.index)
      if (!opts.ignore?.includes(s.task.index)) face.do(s.task.kind, s.task.atMs + 400 + face.rand() * 400)
    }
    if (s.flash && s.stimuli.length > startled) {
      startled = s.stimuli.length
      face.do('flash', now + (opts.flashBlinkMs ?? 200))
    }
  }
}

function feedPhonePulse(series: Series, seed: number): () => void {
  const rand = rng(seed)
  const t0 = performance.now()
  const beats: number[] = []
  for (let b = t0 - 12_000, k = 0; b < t0 + 180_000; k++) {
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

interface RecordedPost {
  url: string
  body: Record<string, unknown>
}

function stubServer(opts: { rejectForge?: boolean; rejectComposite?: string; siteverify?: 'throw' | 'missing-site-secret' } = {}) {
  const challengeUrls: string[] = []
  const posts: RecordedPost[] = []
  const siteChecks: Record<string, unknown>[] = []
  /** token -> whether the server would call it human (a single-step token, or a composite). */
  const humans = new Map<string, boolean>()
  let challengeSeq = 0

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]
      let answer: unknown = { ok: false, error: 'unknown route' }
      if (path.endsWith('/api/challenge')) {
        challengeSeq++
        challengeUrls.push(url)
        const parsedUrl = new URL(url, 'http://localhost')
        const challenge: Challenge = {
          nonce: `nonce-${challengeSeq}`.padEnd(32, '0'),
          iat: 1_899_999_880,
          exp: 1_900_000_000,
          siteKey: parsedUrl.searchParams.get('siteKey') ?? 'pulse-demo',
          ctx: parsedUrl.searchParams.get('ctx') ?? '',
          mac: `mac-${challengeSeq}`,
        }
        answer = challenge
      } else if (path.endsWith('/api/verify')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        posts.push({ url, body })
        if (opts.rejectForge && body.level === 'strong' && body.score === 99 && body.sig !== 'forged-ok') {
          answer = { ok: false, error: 'bad-signature' }
        } else if (body.composite === true && opts.rejectComposite) {
          answer = { ok: false, error: opts.rejectComposite }
        } else {
          const token = `tok-${posts.length}`
          if (body.composite === true) {
            // Mirrors core.ts: the phone signed pass, the camera followed every task and got a reaction, and step 2 (if any) signed pass.
            const cam = (body.step1Camera as { evidence?: { reactions: number; tasksDone: number; taskCount: number } } | undefined)?.evidence
            const camOk = !!cam && cam.taskCount >= 2 && cam.tasksDone === cam.taskCount && cam.reactions >= 1
            const phone = body.step1Phone as { pass?: boolean } | undefined
            const hw = body.step2 as { pass?: boolean } | undefined
            humans.set(token, !!phone?.pass && camOk && (hw === undefined || !!hw.pass))
          } else if (body.level === 'strong') humans.set(token, body.pass === true)
          else {
            const ev = body.evidence as { reactions: number; tasksDone: number; taskCount: number }
            humans.set(token, ev.reactions >= 1 && ev.tasksDone === ev.taskCount)
          }
          answer = { ok: true, token }
        }
      } else if (path.endsWith('/api/siteverify')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        siteChecks.push(body)
        if (opts.siteverify === 'throw') throw new Error('network down')
        if (opts.siteverify === 'missing-site-secret') answer = { success: false, error: 'missing-site-secret' }
        else answer = humans.has(String(body.token)) ? { success: true, human: humans.get(String(body.token)) } : { success: false, error: 'bad-token' }
      }
      const text = JSON.stringify(answer)
      return { status: 200, text: async () => text } as unknown as Response
    }),
  )

  return { challengeUrls, posts, siteChecks }
}

interface FakePhoneOptions {
  deviceId?: string
  pass?: boolean
  score?: number
  reactions?: number
  held?: boolean
  axes?: AxesSummary
  verdictDelayMs?: number
  neverFinish?: boolean
}

function fakePhoneDevice(opts: FakePhoneOptions = {}): PulseDevice & { triggerVerdict: (v?: Partial<DeviceVerdict>) => void } {
  const deviceId = opts.deviceId ?? 'pulse-phone-01'
  const pass = opts.pass ?? true
  const score = opts.score ?? (pass ? 88 : 22)
  const reactions = opts.reactions ?? (pass ? 3 : 0)
  const held = opts.held ?? pass
  const axes: AxesSummary =
    opts.axes ??
    ({
      cardio: 'na',
      reflex: pass ? 'pass' : 'fail',
      physical: pass ? 'pass' : 'fail',
      stimulusLocked: pass,
      notes: {
        cardio: 'No PPG sensor on phone',
        reflex: pass ? '3 of 3 buzzes reacted' : 'No reaction to phone buzzes',
        physical: pass ? 'Hand tremor + magnetometer live' : 'Phone lay flat on table / fabric',
      },
    } satisfies AxesSummary)

  let lastNonce = ''
  let lastCtx = ''
  const timers: ReturnType<typeof setTimeout>[] = []

  const device: PulseDevice & { triggerVerdict: (v?: Partial<DeviceVerdict>) => void } = {
    hello: {
      id: deviceId,
      fw: 'android-0.2',
      pulse: false,
      gyro: true,
      touch: true,
    },
    simulated: false,
    handlers: {},
    start(nonce, ctx) {
      lastNonce = nonce
      lastCtx = ctx
      if (opts.neverFinish) return
      const total = opts.verdictDelayMs ?? 9_000
      const step = Math.floor(total / 4)
      for (let i = 0; i < 3; i++) {
        timers.push(
          setTimeout(() => {
            device.handlers.onStimulus?.(i, 'L', (i + 1) * step)
            if (i < reactions) device.handlers.onReaction?.(i, 210)
            device.handlers.onAxes?.(axes)
          }, (i + 1) * step),
        )
      }
      timers.push(
        setTimeout(() => {
          device.triggerVerdict()
        }, total),
      )
    },
    triggerVerdict(override = {}) {
      const verdict: DeviceVerdict = {
        nonce: lastNonce,
        ctx: lastCtx,
        deviceId,
        pass,
        score,
        bpm: 0,
        reactions,
        held,
        axes,
        sig: `sig-${deviceMessage(lastNonce, lastCtx, deviceId, pass, score)}`,
        ...override,
      }
      device.handlers.onVerdict?.(verdict)
    },
    async close() {
      for (const t of timers.splice(0)) clearTimeout(t)
    },
  }
  return device
}

const simulatedHwDevice = (alive: boolean) =>
  simulated({ profile: alive ? 'living' : 'deepfake', caps: { ...DEFAULT_SIM_CAPS, camera: false, ir: false }, tasks: false })

async function runUntil(done: () => boolean, maxMs: number, realYield = true): Promise<void> {
  for (let t = 0; t < maxMs && !done(); t += 50) {
    await vi.advanceTimersByTimeAsync(50)
    if (realYield && !done()) await new Promise((resolve) => realSetTimeout(resolve, 0))
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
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
  vi.stubGlobal('window', globalThis)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------------------------
// Pure combiners
// ---------------------------------------------------------------------------------------------

describe('combineStep1 & combineTwoSteps', () => {
  const makeCamSnap = (pass: boolean, score: number, cardio: AxesSummary['cardio'] = pass ? 'pass' : 'fail', reflex: 'pass' | 'fail' = pass ? 'pass' : 'fail', serverOk = true): Snapshot => ({
    ...IDLE,
    level: 'quick',
    phase: 'done',
    pipeline: initialPipeline(),
    tasks: [
      { kind: 'nod', atMs: 1500, done: true, latencyMs: 1200, detail: 'nodded' },
      { kind: 'left', atMs: 5900, done: true, latencyMs: 1100, detail: 'turned' },
    ],
    verdict: {
      level: 'quick',
      pass,
      score,
      reactions: reflex === 'pass' ? 2 : 0,
      axes: {
        cardio,
        reflex,
        physical: 'na',
        stimulusLocked: reflex === 'pass',
        notes: { cardio: cardio === 'pass' ? '72 BPM' : 'No pulse' },
      },
      reasons: [pass ? 'Camera pulse & reflex ok' : 'Camera failed'],
    },
    server: { ok: serverOk, token: serverOk ? 'cam-tok' : undefined, error: serverOk ? undefined : 'cam-err' },
  })

  const makePhoneVerdict = (pass: boolean, score: number, physical: 'pass' | 'fail' | 'na' = pass ? 'pass' : 'fail', reflex: 'pass' | 'fail' = pass ? 'pass' : 'fail'): DeviceVerdict => ({
    nonce: 'n1',
    deviceId: 'pulse-phone-01',
    pass,
    score,
    bpm: 0,
    reactions: reflex === 'pass' ? 3 : 0,
    held: physical === 'pass',
    axes: {
      cardio: 'na',
      reflex,
      physical,
      stimulusLocked: reflex === 'pass',
      notes: { physical: physical === 'pass' ? 'Living tremor' : 'Static table' },
    },
    sig: 'sig-1',
  })

  it('combineStep1 passes only when both camera and phone pass and averages scores', () => {
    const out = combineStep1(makeCamSnap(true, 91), {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(true, 84),
      server: { ok: true, token: 'phone-tok' },
    })

    expect(out.pass).toBe(true)
    expect(out.cameraPass).toBe(true)
    expect(out.phonePass).toBe(true)
    expect(out.score).toBe(88)
    expect(out.axes).toMatchObject({
      cardio: 'pass',
      reflex: 'pass',
      physical: 'pass',
      stimulusLocked: true,
    })
    expect(out.reasons.some((r) => r.startsWith('Camera:'))).toBe(true)
    expect(out.reasons.some((r) => r.startsWith('Android phone:'))).toBe(true)
  })

  it('combineStep1 fails closed when phone fails physicality even if camera passes', () => {
    const out = combineStep1(makeCamSnap(true, 92), {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(false, 15, 'fail', 'pass'),
      server: { ok: true, token: 'phone-tok' },
    })

    expect(out.pass).toBe(false)
    expect(out.cameraPass).toBe(true)
    expect(out.phonePass).toBe(false)
    expect(out.score).toBe(15)
    expect(out.axes.physical).toBe('fail')
    expect(out.axes.reflex).toBe('pass')
  })

  it('combineStep1 fails closed when camera fails even if phone passes', () => {
    const out = combineStep1(makeCamSnap(false, 20, 'fail', 'fail'), {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(true, 90),
      server: { ok: true, token: 'phone-tok' },
    })

    expect(out.pass).toBe(false)
    expect(out.cameraPass).toBe(false)
    expect(out.phonePass).toBe(true)
    expect(out.score).toBe(20)
    expect(out.axes.cardio).toBe('fail')
    expect(out.axes.reflex).toBe('fail')
    expect(out.axes.physical).toBe('pass')
  })

  it('combineStep1 fails closed if phone server verification rejected', () => {
    const out = combineStep1(makeCamSnap(true, 90), {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(true, 88),
      server: { ok: false, error: 'bad-signature' },
    })
    expect(out.pass).toBe(false)
    expect(out.phonePass).toBe(false)
    expect(out.reasons.some((r) => r.includes('bad-signature'))).toBe(true)
  })

  it('combineStep1 passes on 2-of-3 quorum (pupil reflex + tasks + signed phone physicality) when webcam rPPG misses', () => {
    const cam = makeCamSnap(false, 55, 'fail', 'pass', true)
    cam.tasks = [
      { kind: 'nod', atMs: 1500, done: true, latencyMs: 1200, detail: 'nodded' },
      { kind: 'left', atMs: 5900, done: true, latencyMs: 1100, detail: 'turned' },
    ]
    const out = combineStep1(cam, {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(true, 100, 'pass', 'pass'),
      server: { ok: true, token: 'phone-tok' },
    })
    expect(out.pass).toBe(true)
    expect(out.cameraPass).toBe(true)
    expect(out.phonePass).toBe(true)
    expect(out.score).toBe(85)
    expect(out.axes).toMatchObject({
      cardio: 'fail',
      reflex: 'pass',
      physical: 'pass',
      stimulusLocked: true,
    })

    // Missing even one face task still fails closed!
    const missedTaskCam = makeCamSnap(false, 35, 'fail', 'pass', true)
    missedTaskCam.tasks = [
      { kind: 'nod', atMs: 1500, done: false, latencyMs: null, detail: 'did not nod' },
      { kind: 'left', atMs: 5900, done: true, latencyMs: 1100, detail: 'turned' },
    ]
    const failed = combineStep1(missedTaskCam, {
      ...IDLE_PHONE_STATE,
      verdict: makePhoneVerdict(true, 100, 'pass', 'pass'),
      server: { ok: true, token: 'phone-tok' },
    })
    expect(failed.pass).toBe(false)
    expect(failed.cameraPass).toBe(false)
  })

  it('combineStep1 never passes on zero or too few face instructions (no vacuous tasksDone === taskCount)', () => {
    const phone = { ...IDLE_PHONE_STATE, verdict: makePhoneVerdict(true, 90), server: { ok: true, token: 'phone-tok' } }
    const none = makeCamSnap(true, 91)
    none.tasks = []
    expect(combineStep1(none, phone).pass).toBe(false)
    expect(combineStep1(none, phone).cameraPass).toBe(false)
    const one = makeCamSnap(true, 91)
    one.tasks = one.tasks.slice(0, 1)
    expect(combineStep1(one, phone).pass).toBe(false)
    expect(combineStep1(makeCamSnap(true, 91), phone).pass).toBe(true)
  })

  it('combineTwoSteps merges pass+pass, pass+fail, and fail+pass fail-closed', () => {
    const step1Pass: Step1Outcome = {
      pass: true,
      score: 86,
      cameraPass: true,
      phonePass: true,
      cameraVerdict: null,
      cameraServer: { ok: true, token: 'cam-tok' },
      phoneVerdict: null,
      phoneServer: { ok: true, token: 'phone-tok' },
      axes: { cardio: 'warn', reflex: 'pass', physical: 'pass', stimulusLocked: true },
      reasons: ['Camera ok', 'Phone ok'],
    }
    const step2Pass: Step2Outcome = {
      pass: true,
      score: 95,
      verdict: null,
      deviceVerdict: null,
      server: { ok: true, token: 'hw-tok' },
      axes: { cardio: 'pass', reflex: 'pass', physical: 'pass', stimulusLocked: true },
      reasons: ['Pi ok'],
    }
    const bothPass = combineTwoSteps(step1Pass, step2Pass)
    expect(bothPass.verdict.pass).toBe(true)
    expect(bothPass.verdict.score).toBe(91)
    expect(bothPass.verdict.axes).toMatchObject({
      cardio: 'pass',
      reflex: 'pass',
      physical: 'pass',
      stimulusLocked: true,
    })
    expect(bothPass.server).toEqual({ ok: true, token: 'hw-tok', error: undefined })

    const step2Fail: Step2Outcome = {
      pass: false,
      score: 12,
      verdict: null,
      deviceVerdict: null,
      server: { ok: false, error: 'device-revoked' },
      axes: { cardio: 'fail', reflex: 'fail', physical: 'fail', stimulusLocked: false },
      reasons: ['Revoked'],
    }
    const pPlusF = combineTwoSteps(step1Pass, step2Fail)
    expect(pPlusF.verdict.pass).toBe(false)
    expect(pPlusF.verdict.score).toBe(12)
    expect(pPlusF.verdict.axes).toMatchObject({ cardio: 'warn', reflex: 'fail', physical: 'fail', stimulusLocked: false })
    expect(pPlusF.server).toEqual({ ok: false, error: 'device-revoked' })
    expect(pPlusF.server.token).toBeUndefined()

    const step1Fail: Step1Outcome = { ...step1Pass, pass: false, score: 30, axes: { cardio: 'fail', reflex: 'fail', physical: 'pass', stimulusLocked: false } }
    const fPlusP = combineTwoSteps(step1Fail, step2Pass)
    expect(fPlusP.verdict.pass).toBe(false)
    expect(fPlusP.verdict.score).toBe(30)
    expect(fPlusP.verdict.axes).toMatchObject({ cardio: 'pass', reflex: 'fail', physical: 'pass', stimulusLocked: false })
    // Neither step's own (possibly human) token may stand for a failed combination
    expect(fPlusP.server.token).toBeUndefined()
    expect(pPlusF.server.token).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------
// StrongFlow orchestration
// ---------------------------------------------------------------------------------------------

function makeTracker(seed: number, opts: { ignore?: number[]; flashBlinkMs?: number } = {}) {
  const face = new ScriptedFace(seed * 31 + 1)
  const act = person(opts)
  const tracker = {
    init: async () => {},
    read: (_video: HTMLVideoElement, now: number) => face.frame(now),
  } as unknown as FaceTracker
  return { face, act, tracker }
}

describe('StrongFlow, step1 mode', { timeout: 30_000 }, () => {
  it('passes when both camera and Android phone pass and keeps camera running after phone finishes early', async () => {
    seedRandomness(1)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(1)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 19)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90, verdictDelayMs: 9_000 })

    const snapshots: StrongFlowSnapshot[] = []
    let sawEarlyPhonePass = false

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      siteKey: 'bank-app',
      ctx: 'a'.repeat(64),
      onChange: (s) => {
        snapshots.push(s)
        act(s.session, performance.now(), face)
        if (s.phase === 'step1' && s.phone.status === 'pass' && s.session.phase === 'running') {
          sawEarlyPhonePass = true
        }
      },
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('pass')
    expect(s.step2State).toBe('skipped')
    expect(sawEarlyPhonePass).toBe(true)
    expect(s.phone.status).toBe('pass')
    expect(s.phone.buzzIndex).toBe(3)
    expect(s.phone.reactions).toBe(3)
    expect(s.step1?.pass).toBe(true)
    expect(s.combinedVerdict?.pass).toBe(true)
    expect(s.combinedServer?.ok).toBe(true)
    // Challenge URLs include siteKey & ctx
    expect(server.challengeUrls).toHaveLength(2)
    expect(server.challengeUrls.every((u) => u.includes('siteKey=bank-app') && u.includes(`ctx=${'a'.repeat(64)}`))).toBe(true)
    // Camera, phone and the ONE composite posted to /api/verify
    expect(server.posts).toHaveLength(3)
    expect(server.posts.filter((p) => p.body.composite === true)).toHaveLength(1)
    expect(snapshots.length).toBeGreaterThan(5)
    // No duplicate net entries
    expect(s.net.filter((n) => n.direction === 'sent' && n.what === '/api/verify')).toHaveLength(3)
    // The token shown is the composite's, and the site called it human
    const compositePostIndex = server.posts.findIndex((p) => p.body.composite === true)
    expect(s.combinedServer?.token).toBe(`tok-${compositePostIndex + 1}`)
  })

  it('fails closed when Android phone fails (e.g. fabric/table) even if camera passes', async () => {
    seedRandomness(2)
    stubServer()
    const { face, act, tracker } = makeTracker(2)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 23)
    const phoneDevice = fakePhoneDevice({ pass: false, score: 10, held: false, reactions: 0 })

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('fail')
    expect(s.step1?.cameraPass).toBe(true)
    expect(s.step1?.phonePass).toBe(false)
    expect(s.combinedVerdict?.pass).toBe(false)
    expect(s.combinedVerdict?.axes.physical).toBe('fail')
  })

  it('fails closed when camera fails even if Android phone passes', async () => {
    seedRandomness(3)
    stubServer()
    const { face, act, tracker } = makeTracker(3, { ignore: [0] })
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 31)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90 })

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('fail')
    expect(s.step1?.cameraPass).toBe(false)
    expect(s.step1?.phonePass).toBe(true)
    expect(s.combinedVerdict?.pass).toBe(false)
  })

  it('errors cleanly when phoneDevice is null', async () => {
    const { tracker } = makeTracker(1)
    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'face',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries: null,
      phoneDevice: null,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: () => {},
    })

    await flow.start()
    expect(flow.snapshot.phase).toBe('error')
    expect(flow.snapshot.error).toBe('Connect the Android phone first for Step 1.')
  })

  it('supports forge demo on Step 1 phone verdict while keeping original phone.verdict', async () => {
    seedRandomness(5)
    const server = stubServer({ rejectForge: true })
    const { face, act, tracker } = makeTracker(5)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 37)
    const phoneDevice = fakePhoneDevice({ pass: false, score: 12 })

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: true,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phone.verdict?.pass).toBe(false)
    expect(s.phone.verdict?.score).toBe(12)
    expect(s.phone.server).toEqual({ ok: false, error: 'bad-signature' })
    expect(s.phone.status).toBe('fail')
    expect(s.step1?.pass).toBe(false)
    // The server refused the phone's signature: step 4 failed (not skipped), and no token is shown
    expect(s.pipeline.find((p) => p.stage === 'verify')).toMatchObject({ status: 'fail', detail: 'bad-signature' })
    expect(s.combinedServer?.token).toBeUndefined()
    const strongPost = server.posts.find((p) => p.body.level === 'strong')
    expect(strongPost?.body).toMatchObject({ pass: true, score: 99 })
  })
})

describe('StrongFlow, Step 1 sequencing, composite token and siteverify', { timeout: 60_000 }, () => {
  const opts = (tracker: FaceTracker, phoneDevice: PulseDevice, phoneSeries: Series, onChange: (s: StrongFlowSnapshot) => void, mode: 'step1' | 'both' = 'step1') => ({
    mode,
    contestant: 'human' as const,
    pulseSource: 'phone' as const,
    video: {} as HTMLVideoElement,
    tracker,
    phoneSeries,
    phoneDevice,
    hwDevice: null,
    forge: false,
    replay: null,
    siteKey: 'bank-app',
    ctx: 'b'.repeat(64),
    onChange,
  })

  it('(a) waits for the camera to finish both face instructions before the phone gets a challenge and buzzes', async () => {
    seedRandomness(11)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(11)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 59)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90, verdictDelayMs: 9_000 })

    const atPhoneStart: { tasks: number; lookHere: boolean; challenges: number }[] = []
    const realStart = phoneDevice.start.bind(phoneDevice)
    phoneDevice.start = (nonce, ctx) => {
      const sess = flow.snapshot.session
      atPhoneStart.push({ tasks: sess.tasks.length, lookHere: sess.lookHere, challenges: server.challengeUrls.length })
      realStart(nonce, ctx)
    }
    const waiting: { challenges: number; tasks: number; message: string }[] = []

    const flow: StrongFlow = new StrongFlow(
      opts(tracker, phoneDevice, phoneSeries, (s) => {
        act(s.session, performance.now(), face)
        if (s.phase === 'step1' && s.phone.status === 'starting' && s.phone.message.startsWith('Waiting')) {
          waiting.push({ challenges: server.challengeUrls.length, tasks: s.session.tasks.length, message: s.phone.message })
        }
      }),
    )

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 50_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    // The phone was told to start exactly once, only after the camera's 2 instructions (or "look at the dot") were over
    expect(atPhoneStart).toHaveLength(1)
    expect(atPhoneStart[0].tasks >= CONFIG.taskCount || atPhoneStart[0].lookHere).toBe(true)
    // While the face instructions ran, the phone showed a clear status and had NOT asked for a challenge (at most the camera's)
    expect(waiting.length).toBeGreaterThan(0)
    expect(waiting.every((w) => w.challenges <= 1 && w.message === 'Waiting for face instructions to finish…')).toBe(true)
    expect(waiting.some((w) => w.tasks < CONFIG.taskCount)).toBe(true)
    // The phone's challenge was fetched right when it started, so it is the second one
    expect(atPhoneStart[0].challenges).toBe(2)
    // Combination still waited for BOTH halves
    expect(flow.snapshot.step1State).toBe('pass')
    expect(flow.snapshot.phone.status).toBe('pass')
    expect(flow.snapshot.session.phase).toBe('done')
  })

  it('(a) fails closed: if the camera ends before its face instructions finish, the phone is never started', async () => {
    seedRandomness(12)
    const server = stubServer()
    const { tracker } = makeTracker(12)
    ;(tracker as unknown as { init: () => Promise<void> }).init = async () => {
      throw new Error('face tracker unavailable')
    }
    const phoneSeries = new Series()
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90 })
    let started = 0
    phoneDevice.start = () => {
      started++
    }

    const flow = new StrongFlow(opts(tracker, phoneDevice, phoneSeries, () => {}))
    const p = flow.start()
    await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 20_000)
    await p

    const s = flow.snapshot
    expect(started).toBe(0)
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('fail')
    expect(s.phone.status).toBe('error')
    expect(s.combinedVerdict?.pass).toBe(false)
    expect(s.combinedServer?.ok).toBe(false)
    expect(s.combinedServer?.token).toBeUndefined()
    // Only the camera ever asked for a challenge, and no composite was sent
    expect(server.challengeUrls).toHaveLength(1)
    expect(server.posts.some((p) => p.body.composite === true)).toBe(false)
  })

  it('(b) a failed Step 1 never leaks a human token: camera misses a task while the phone signed a human token', async () => {
    seedRandomness(13)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(13, { ignore: [0] })
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 61)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 95 })

    const flow = new StrongFlow(opts(tracker, phoneDevice, phoneSeries, (s) => act(s.session, performance.now(), face)))
    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 50_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.step1State).toBe('fail')
    // The phone's own single-step token is "human" and its server answer is ok ...
    expect(s.phone.server?.ok).toBe(true)
    expect(s.phone.server?.token).toBeTruthy()
    // ... but it is never exposed as the combined result
    expect(s.combinedVerdict?.pass).toBe(false)
    expect(s.combinedServer?.token).toBeUndefined()
    expect(server.posts.some((p) => p.body.composite === true)).toBe(false)
    // Step 5 is not shown as a green "human"
    expect(s.pipeline.find((p) => p.stage === 'siteverify')?.status).not.toBe('done')
  })

  it('(b) a composite the server refuses leaves no token and fails the step', async () => {
    seedRandomness(14)
    stubServer({ rejectComposite: 'bad-signature' })
    const { face, act, tracker } = makeTracker(14)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 67)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90 })

    const flow = new StrongFlow(opts(tracker, phoneDevice, phoneSeries, (s) => act(s.session, performance.now(), face)))
    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 50_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.step1State).toBe('fail')
    expect(s.step1?.pass).toBe(false)
    expect(s.combinedVerdict?.pass).toBe(false)
    expect(s.combinedServer).toEqual({ ok: false, error: 'bad-signature' })
    expect(s.pipeline.find((p) => p.stage === 'verify')).toMatchObject({ status: 'fail', detail: 'bad-signature' })
    expect(s.pipeline.find((p) => p.stage === 'siteverify')?.status).toBe('skipped')
  })

  it('(c) pipeline step 5 (siteverify) turns done on a Step 1 pass, even when the camera token alone is not human', async () => {
    seedRandomness(15)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(15)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 71)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90 })

    const flow = new StrongFlow(opts(tracker, phoneDevice, phoneSeries, (s) => act(s.session, performance.now(), face)))
    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 50_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.step1State).toBe('pass')
    const site = s.pipeline.find((p) => p.stage === 'siteverify')
    expect(site).toMatchObject({ status: 'done', detail: 'valid token, verdict: human' })
    expect(s.pipeline.find((p) => p.stage === 'verify')?.status).toBe('done')
    // The composite carried every signed part, and siteverify was asked about THAT token with the site and context
    const composite = server.posts.find((p) => p.body.composite === true)
    expect(composite?.body).toMatchObject({ level: 'strong', composite: true })
    expect(composite?.body.step1Phone).toMatchObject({ deviceId: 'pulse-phone-01' })
    expect(composite?.body.step1Camera).toMatchObject({ evidence: { taskCount: 2, tasksDone: 2 } })
    expect(server.siteChecks.at(-1)).toMatchObject({ token: s.combinedServer?.token, expectedSiteKey: 'bank-app', expectedCtx: 'b'.repeat(64) })
  })

  const runStep1Only = async (seed: number, siteverify: 'throw' | 'missing-site-secret') => {
    seedRandomness(seed)
    stubServer({ siteverify })
    const { face, act, tracker } = makeTracker(seed)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, seed * 3)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90 })
    const flow = new StrongFlow(opts(tracker, phoneDevice, phoneSeries, (s) => act(s.session, performance.now(), face)))
    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 50_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }
    return flow.snapshot
  }

  it('fails closed when /api/siteverify cannot be reached: no token, step 5 fail', async () => {
    const s = await runStep1Only(16, 'throw')
    expect(s.step1State).toBe('fail')
    expect(s.combinedVerdict?.pass).toBe(false)
    expect(s.combinedServer?.ok).toBe(false)
    expect(s.combinedServer?.token).toBeUndefined()
    expect(s.pipeline.find((p) => p.stage === 'siteverify')).toMatchObject({ status: 'fail', detail: 'network down' })
  })

  it('keeps the verified token when /api/siteverify wants the site secret: step 5 skipped', async () => {
    const s = await runStep1Only(17, 'missing-site-secret')
    expect(s.step1State).toBe('pass')
    expect(s.combinedVerdict?.pass).toBe(true)
    expect(s.combinedServer?.ok).toBe(true)
    expect(s.combinedServer?.token).toBeTruthy()
    expect(s.pipeline.find((p) => p.stage === 'siteverify')).toMatchObject({
      status: 'skipped',
      detail: 'site secret required — check on your server',
    })
  })
})

describe('StrongFlow, step2 mode', { timeout: 40_000 }, () => {
  it('passes with living hwDevice (simulated Pi)', async () => {
    seedRandomness(4)
    stubServer()
    const { face, act, tracker } = makeTracker(4)
    const hwDevice = simulatedHwDevice(true)

    const flow = new StrongFlow({
      mode: 'step2',
      contestant: 'human',
      pulseSource: 'device',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries: null,
      phoneDevice: null,
      hwDevice,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 45_000)
      await p
    } finally {
      await hwDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('skipped')
    expect(s.step2State).toBe('pass')
    expect(s.step2?.pass).toBe(true)
    expect(s.combinedVerdict?.pass).toBe(true)
    expect(s.combinedServer?.ok).toBe(true)
  })

  it('fails when hwDevice fails (deepfake)', async () => {
    seedRandomness(6)
    stubServer()
    const { face, act, tracker } = makeTracker(6)
    const hwDevice = simulatedHwDevice(false)

    const flow = new StrongFlow({
      mode: 'step2',
      contestant: 'human',
      pulseSource: 'device',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries: null,
      phoneDevice: null,
      hwDevice,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 45_000)
      await p
    } finally {
      await hwDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('skipped')
    expect(s.step2State).toBe('fail')
    expect(s.combinedVerdict?.pass).toBe(false)
  })

  it('errors cleanly when hwDevice is null', async () => {
    const { tracker } = makeTracker(1)
    const flow = new StrongFlow({
      mode: 'step2',
      contestant: 'human',
      pulseSource: 'device',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries: null,
      phoneDevice: null,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: () => {},
    })

    await flow.start()
    expect(flow.snapshot.phase).toBe('error')
    expect(flow.snapshot.error).toBe('Connect the ESP32 or Raspberry Pi device first for Step 2.')
  })
})

describe('StrongFlow, both mode & cancellation', { timeout: 120_000 }, () => {
  it('runs Step 1 -> awaiting-step2 -> continueToStep2(hwDevice) -> combined PASS with merged net entries', async () => {
    seedRandomness(7)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(7)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 41)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 88, verdictDelayMs: 9_000 })
    const hwDevice = simulatedHwDevice(true)

    const flow = new StrongFlow({
      mode: 'both',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p1 = flow.start()
      await runUntil(() => flow.snapshot.phase === 'awaiting-step2' || flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p1

      expect(flow.snapshot.phase).toBe('awaiting-step2')
      expect(flow.snapshot.step1State).toBe('pass')
      expect(flow.snapshot.step2State).toBe('waiting')
      expect(flow.snapshot.message).toContain('Connect the ESP32 or Raspberry Pi')

      // Missing hwDevice stays in awaiting-step2 with error so user can connect & retry
      await flow.continueToStep2(null)
      expect(flow.snapshot.phase).toBe('awaiting-step2')
      expect(flow.snapshot.error).toBe('Connect the ESP32 or Raspberry Pi device first for Step 2.')

      // Connect hwDevice and continue to Step 2
      const p2 = flow.continueToStep2(hwDevice)
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 45_000)
      await p2
    } finally {
      stopPulse()
      await phoneDevice.close()
      await hwDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('pass')
    expect(s.step2State).toBe('pass')
    expect(s.step1?.pass).toBe(true)
    expect(s.step2?.pass).toBe(true)
    expect(s.combinedVerdict?.pass).toBe(true)
    expect(s.combinedServer?.ok).toBe(true)
    expect(s.error).toBeNull()
    // 3 challenges + 5 verifies (Step 1 camera + phone + composite, Step 2 hardware, final composite)
    expect(server.challengeUrls).toHaveLength(3)
    expect(server.posts).toHaveLength(5)
    const composites = server.posts.filter((p) => p.body.composite === true)
    expect(composites).toHaveLength(2)
    expect(composites[0].body.step2).toBeUndefined()
    expect(composites[1].body).toMatchObject({ level: 'strong', composite: true })
    expect(composites[1].body.step1Phone).toBeDefined()
    expect(composites[1].body.step1Camera).toBeDefined()
    expect(composites[1].body.step2).toBeDefined()
    expect(s.combinedServer?.token).toBe(`tok-${server.posts.lastIndexOf(composites[1]) + 1}`)
    expect(s.pipeline.find((p) => p.stage === 'siteverify')).toMatchObject({ status: 'done', detail: 'valid token, verdict: human' })
    expect(s.net.filter((n) => n.direction === 'sent' && n.what === '/api/verify')).toHaveLength(5)
    expect(s.net.filter((n) => n.direction === 'received' && n.what === '/api/challenge')).toHaveLength(3)
  })

  it('stops fail-closed immediately when Step 1 fails in both mode with step2State skipped', async () => {
    seedRandomness(8)
    stubServer()
    const { face, act, tracker } = makeTracker(8)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 43)
    const phoneDevice = fakePhoneDevice({ pass: false, score: 15 })
    const hwDevice = simulatedHwDevice(true)

    const flow = new StrongFlow({
      mode: 'both',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
      await hwDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('fail')
    expect(s.step2State).toBe('skipped')
    expect(s.step2).toBeNull()
    expect(s.combinedVerdict?.pass).toBe(false)
    // The servers accepted what was sent ("No body detected", not "Rejected by the server"), and no token is shown
    expect(s.combinedServer?.ok).toBe(true)
    expect(s.combinedServer?.token).toBeUndefined()
  })

  it('stop() cancels cleanly mid-run without lingering timers or late callbacks', async () => {
    seedRandomness(9)
    stubServer()
    const { face, act, tracker } = makeTracker(9)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 47)
    const phoneDevice = fakePhoneDevice({ neverFinish: true })

    let changesAfterStop = 0
    let stoppedAt = false

    const flow = new StrongFlow({
      mode: 'both',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => {
        if (stoppedAt) {
          changesAfterStop++
          return
        }
        act(s.session, performance.now(), face)
      },
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phone.status === 'running' && flow.snapshot.session.phase === 'running', 30_000)
      flow.stop()
      stoppedAt = true
      await p

      expect(phoneDevice.handlers).toEqual({})
      // Late phone verdict and advancing past 60s timeout must all be ignored
      phoneDevice.triggerVerdict({ pass: true, score: 95 })
      await vi.advanceTimersByTimeAsync(70_000)
      expect(changesAfterStop).toBe(0)
    } finally {
      stopPulse()
      await phoneDevice.close()
    }
  })

  it('times out phone check cleanly after 60s if Android phone never sends verdict', async () => {
    seedRandomness(10)
    stubServer()
    const { face, act, tracker } = makeTracker(10)
    const phoneSeries = new Series()
    const stopPulse = feedPhonePulse(phoneSeries, 53)
    const phoneDevice = fakePhoneDevice({ neverFinish: true })

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'phone',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 100_000)
      await p
    } finally {
      stopPulse()
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('fail')
    expect(s.phone.status).toBe('error')
    expect(s.phone.server?.error).toContain('did not send a verdict')
    expect(s.combinedVerdict?.pass).toBe(false)
  })

  it('passes Step 1 with camera pulse disabled (pulseSource: face), reporting cardio: na and unpenalized score', async () => {
    seedRandomness(12)
    const server = stubServer()
    const { face, act, tracker } = makeTracker(12)
    const phoneDevice = fakePhoneDevice({ pass: true, score: 90, verdictDelayMs: 6_000 })

    const flow = new StrongFlow({
      mode: 'step1',
      contestant: 'human',
      pulseSource: 'face',
      video: {} as HTMLVideoElement,
      tracker,
      phoneSeries: null,
      phoneDevice,
      hwDevice: null,
      forge: false,
      replay: null,
      onChange: (s) => act(s.session, performance.now(), face),
    })

    try {
      const p = flow.start()
      await runUntil(() => flow.snapshot.phase === 'done' || flow.snapshot.phase === 'error', 30_000)
      await p
    } finally {
      await phoneDevice.close()
    }

    const s = flow.snapshot
    expect(s.phase).toBe('done')
    expect(s.step1State).toBe('pass')
    expect(s.session.pulse).toBeNull()
    expect(s.combinedVerdict?.pass).toBe(true)
    expect(s.combinedVerdict?.score).toBe(95) // avg of camera 100 and phone 90
    expect(s.combinedVerdict?.axes).toMatchObject({ cardio: 'na', reflex: 'pass', physical: 'pass', stimulusLocked: true })
    const compositePost = server.posts.find((p) => p.body.composite === true)
    expect((compositePost?.body.step1Camera as { evidence?: { pulseMeasured?: boolean } })?.evidence?.pulseMeasured).toBe(false)
  })
})
