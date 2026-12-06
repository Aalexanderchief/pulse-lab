// One run of the check, from "Start" to the server's answer. Knows nothing about React:
// the screen passes in its sensors and redraws whenever onChange fires.
import { mergeAxes, type AxesSummary, type Challenge, type DeviceSignature } from '../../server/protocol'
import { API_BASE } from '../api'
import { shortHash } from '../lib/ctx'
import { CONFIG, LEVEL_STIMULI } from '../signal/config'
import { analysePulse, heartRateBetween, type PulseReading } from '../signal/peaks'
import { flashStrength, framePupilSize, pupilPhases, REACTION_WINDOW_MS } from '../signal/pupil'
import { blinkOnsetsEyes, gazeShift, latencyAfter, outside, type Side } from '../signal/reactions'
import { skinPulse } from '../signal/skin'
import { judgeTask, pickTasks, TASK_KINDS, type TaskKind, type TaskResult } from '../signal/tasks'
import { decide, pupilMeasured, pupilReason, quickEvidence, reacted, type StimulusEvidence } from '../signal/verdict'
import type { DeviceHello, DeviceVerdict, PulseDevice } from '../sensors/device-types'
import { EYE_PATCH_PX } from '../sensors/face'
import { ClockMap, Series } from '../sensors/series'
import { IDLE, initialPipeline, type ActiveTask, type NetEntry, type PipelineStage, type PipelineStep, type ReplayData, type ServerAnswer, type SessionOptions, type Snapshot } from './types'

export { IDLE, initialPipeline } from './types'
export type {
  ActiveTask,
  AxesSummary,
  Challenge,
  Contestant,
  DeviceSignature,
  Level,
  NetEntry,
  Phase,
  PipelineStage,
  PipelineStep,
  PulseSourceKind,
  ReplayData,
  ServerAnswer,
  SessionOptions,
  SignedVerdict,
  Snapshot,
} from './types'

/** A strong check ends by itself when a step's device has not signed a verdict by then. */
const DEVICE_TIMEOUT_MS = 60_000
/** About how long one step's device takes to sign, for the progress ring only. */
const STRONG_EXPECTED_MS = 24_000

/** What the person is told for each step of a strong check, and what its reasons are headed with. */
const STEP_NAME = ['Phone', 'Pulse sensor']
const REQUEST_TIMEOUT_MS = 10_000

/** The Android phone app: a phone held in the hand, with no pulse sensor. */
export function isAndroidEnclave(hello: DeviceHello): boolean {
  return hello.fw?.startsWith('android-') === true
}

/** One step of a strong check once its device has signed: what it signed and what the screen made of it. */
interface StepResult {
  verdict: DeviceVerdict
  deviceId: string
  axes: AxesSummary
  stimuli: StimulusEvidence[]
  tasks: TaskResult[]
  reasons: string[]
}

function randomBetween(min: number, max: number): number {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
  return min + r * (max - min)
}

/** The frames eyesReady looks at: time, eye closure, head pose and pupil size, one entry per frame with a face. */
export interface ReadyFrames {
  t: readonly number[]
  blink: readonly number[]
  blinkR?: readonly number[]
  blinkL?: readonly number[]
  yaw: readonly number[]
  pitch: readonly number[]
  pupil: readonly number[]
}

/**
 * Whether a flash may fire now: over the last flashReadyMs the face was seen the whole time, the head
 * held still, no blink began, and (when this camera measures this person's pupils at all) the pupils were
 * measured in most frames. Then the stretch before the flash, its pupil size to compare with, is clean.
 */
export function eyesReady(f: ReadyFrames, now: number): boolean {
  const from = now - CONFIG.flashReadyMs
  let i = f.t.length
  while (i > 0 && f.t[i - 1] >= from) i--
  const n = f.t.length - i
  // Seen the whole stretch: enough frames, the first near its start and the last just now.
  if (n < 5 || f.t[i] - from > 150 || now - f.t[f.t.length - 1] > 150) return false
  const range = (x: readonly number[]): number => {
    let lo = Infinity
    let hi = -Infinity
    for (let k = i; k < x.length; k++) {
      if (!Number.isFinite(x[k])) continue
      lo = Math.min(lo, x[k])
      hi = Math.max(hi, x[k])
    }
    return hi >= lo ? hi - lo : 0
  }
  if (range(f.yaw) > CONFIG.flashStillYaw || range(f.pitch) > CONFIG.flashStillPitch) return false
  // A blink that began in this stretch (or just before it) leaves the eyelid over the pupil.
  let look = i
  while (look > 0 && f.t[look - 1] >= from - CONFIG.blinkBaselineMs - 600) look--
  const sl = <T,>(x: readonly T[] | undefined): T[] | undefined => x?.slice(look)
  const onsets = blinkOnsetsEyes(f.t.slice(look), f.blink.slice(look), sl(f.blinkR), sl(f.blinkL))
  if (onsets.some((at) => at >= from - 100)) return false
  if (f.pupil.some(Number.isFinite)) {
    let measured = 0
    for (let k = i; k < f.pupil.length; k++) if (Number.isFinite(f.pupil[k])) measured++
    if (measured < CONFIG.flashReadyPupilShare * n) return false
  }
  return true
}

/**
 * Quick level, once flash i is judged: why one more flash is needed, or null. "no pupil" when this flash
 * gave no pupil reading (eyes shut, face turned) while the camera does measure this person's pupils;
 * "no reaction" when the last planned flash is judged and none got a reaction. Never past quickFlashMax.
 */
export function extraFlashReason(
  i: number,
  stimuli: readonly StimulusEvidence[],
  planned: number,
  pupilsSeen: boolean,
): 'no pupil' | 'no reaction' | null {
  if (planned >= CONFIG.quickFlashMax) return null
  const s = stimuli[i]
  if (pupilsSeen && s && !pupilMeasured(s) && !reacted(s)) return 'no pupil'
  if (i === planned - 1 && !stimuli.some(reacted)) return 'no reaction'
  return null
}

export class CheckSession {
  private s: Snapshot = { ...IDLE, net: [], stimuli: [], tasks: [], pipeline: initialPipeline() }
  private frames = {
    t: [] as number[],
    blink: [] as number[],
    blinkR: [] as number[],
    blinkL: [] as number[],
    gazeX: [] as number[],
    red: [] as number[],
    green: [] as number[],
    blue: [] as number[],
    yaw: [] as number[],
    pitch: [] as number[],
    roll: [] as number[],
    pupil: [] as number[],
  }
  private taskPlan: { kind: TaskKind; offsetMs: number }[] = []
  private nextTask = 0
  private judged: TaskResult[] = []
  private deviceTaskKinds = new Map<number, TaskKind>()
  /** When each "Blink twice" was on screen: blinks then were asked for, not startled. */
  private blinkTaskWindows: [number, number][] = []
  private ownPulse = new Series()
  private deviceClock = new ClockMap()
  private deviceReactions = new Map<number, number>()
  private stimulusTimes: { atMs: number; side: Side; settled: boolean }[] = []
  private plan: { offsetMs: number; side: Side }[] = []
  private nextPlanned = 0
  private startMs = 0
  private endMs = Infinity
  private flashUntil = 0
  private lastPulseAt = 0
  private replayIndex = 0
  private replayPulseIndex = 0
  private replayLoops = 0
  private frameCount = 0
  private lastFaceAt = 0
  private deviceDeadline = Infinity
  /** Strong level: which device's step runs now, and what the finished steps signed. */
  private stepIndex = 0
  private steps: StepResult[] = []
  private raf = 0
  private stopped = false
  private audio: AudioContext | null = null
  private challenge: Challenge | null = null
  private readonly o: SessionOptions

  constructor(options: SessionOptions) {
    this.o = options
    this.s = { ...this.s, level: options.level }
  }

  get snapshot(): Snapshot {
    return this.s
  }

  private set(patch: Partial<Snapshot>): void {
    this.s = { ...this.s, ...patch }
    this.o.onChange(this.s)
  }

  private step(stage: PipelineStage, status: PipelineStep['status'], detail?: string): void {
    this.set({ pipeline: this.s.pipeline.map((p) => (p.stage === stage ? { ...p, status, detail: detail ?? p.detail } : p)) })
  }

  private get pulseSeries(): Series {
    // A replay brings its own recorded pulse; a phone still paired with the screen must not lend it one.
    if (this.o.replay) return this.ownPulse
    return this.o.pulseSource === 'phone' && this.o.phoneSeries ? this.o.phoneSeries : this.ownPulse
  }

  /** Strong level: the device of the step running now. */
  private get device(): PulseDevice | undefined {
    return this.o.level === 'strong' ? this.o.devices[this.stepIndex] : undefined
  }

  /** Strong level with a device that gives and judges the face tasks itself (the Raspberry Pi). */
  private get deviceGivesTasks(): boolean {
    return !!this.device?.hello.tasks
  }

  /** Strong level with a device that has its own camera: the laptop's camera is not the one that counts. */
  private get deviceSeesFace(): boolean {
    return !!this.device?.hello.camera
  }

  /** Strong level on the Android phone: the check happens in the hand, and the prompts speak about the phone. */
  private get onPhone(): boolean {
    return !!this.device && isAndroidEnclave(this.device.hello)
  }

  /**
   * The laptop's face tracker runs unless the device sees the face itself. With the phone it is extra:
   * the screen still flashes, so it reads blinks and pupils (shown, not signed), and never stops the check.
   */
  private get usesTracker(): boolean {
    return !this.deviceSeesFace
  }

  /** Must be called from a click, so the browser lets the page make sound. */
  async start(): Promise<void> {
    try {
      this.audio = new AudioContext()
      this.set({ phase: 'starting', message: 'Asking the server for a challenge' })
      await this.requestChallenge()
      if (this.o.level === 'strong' && this.o.devices.length === 0) throw new Error('No Pulse device is connected')
      // In a strong check the camera may be needed by a later step only.
      if (this.usesTracker || (this.o.level === 'strong' && this.o.devices.some((d) => !d.hello.camera))) {
        this.set({ message: 'Loading the face tracker' })
        try {
          await this.o.tracker.init()
        } catch (e) {
          // In a strong check the device judges; the laptop's own view is only extra.
          if (this.o.level !== 'strong') throw e
        }
      }
      if (this.stopped) return
      // A moment to settle and look at the screen. The flashes still come at moments nobody knows.
      // The fast level is a few seconds in all, so it has none.
      for (let n = this.o.level === 'fast' ? 0 : CONFIG.countdownS; n > 0; n--) {
        this.set({ countdown: n, message: `Starting in ${n}` })
        await new Promise((done) => setTimeout(done, 1_000))
        if (this.stopped) return
      }
      this.set({ countdown: null })
      if (this.o.level === 'strong') return this.beginStep(0)

      this.startMs = performance.now()
      this.lastFaceAt = this.startMs
      // The fast level is one flash and nothing else.
      if (this.o.level !== 'fast') this.planTasks()
      this.step('sensors', 'active', 'camera and pulse, analysed here')
      this.step('sign', 'skipped', 'no device: counts only')
      this.planStimuli()
      const message = this.o.level === 'fast' ? 'Look at the dot' : 'Reading your pulse'
      this.set({ phase: 'running', message, taskTotal: this.taskPlan.length, lookHere: this.o.level === 'fast' })
      this.raf = requestAnimationFrame(this.loop)
    } catch (e) {
      this.fail(e)
    }
  }

  /**
   * Strong level: starts step i on its device, with nothing carried over from the step before but the
   * challenge (both devices sign the same one) and the camera's frames.
   */
  private beginStep(i: number): void {
    this.stepIndex = i
    this.startMs = performance.now()
    this.lastFaceAt = this.startMs
    this.taskPlan = []
    this.nextTask = 0
    this.judged = []
    this.deviceTaskKinds = new Map()
    this.ownPulse = new Series()
    this.deviceClock = new ClockMap()
    this.deviceReactions = new Map()
    this.stimulusTimes = []
    this.flashUntil = 0
    // When the device gives the tasks, the browser plans none and only shows what the device sends.
    // The phone gives its own prompts. A device that sees the face but gives no tasks leaves the laptop
    // nothing to judge them with.
    if (!this.deviceGivesTasks && this.usesTracker && !this.onPhone) this.planTasks()
    const taskTotal = this.deviceGivesTasks ? CONFIG.taskCount : this.taskPlan.length
    const total = this.o.devices.length
    this.step('sensors', 'active', `step ${i + 1} of ${total}: the ${STEP_NAME[i]?.toLowerCase() ?? 'device'} is measuring`)
    this.startDevice()
    const message = this.onPhone ? 'Hold the phone still in your hand' : 'Rest a fingertip on the Pulse sensor'
    this.set({
      phase: 'running',
      message,
      strongStep: i,
      taskTotal,
      task: null,
      tasks: [],
      stimuli: [],
      axes: null,
      pulse: null,
      flash: null,
      lookHere: false,
    })
    this.raf = requestAnimationFrame(this.loop)
  }

  private async requestChallenge(): Promise<void> {
    this.step('challenge', 'active', 'requesting')
    const query = new URLSearchParams()
    if (this.o.siteKey) query.set('siteKey', this.o.siteKey)
    if (this.o.ctx) query.set('ctx', this.o.ctx)
    const body = await this.call('GET', `/api/challenge${query.size ? `?${query}` : ''}`)
    if (!body?.nonce) {
      this.step('challenge', 'fail', body?.error ?? 'no challenge')
      throw new Error('The server gave no challenge')
    }
    this.challenge = body as Challenge
    this.set({ challenge: this.challenge })
    this.step('challenge', 'done', `nonce ${shortHash(this.challenge.nonce, 8)}, ctx ${shortHash(this.challenge.ctx, 8)}`)
  }

  stop(): void {
    this.stopped = true
    cancelAnimationFrame(this.raf)
    if (this.audio && this.audio.state !== 'closed') void this.audio.close().catch(() => {})
    for (const d of this.o.devices) d.handlers = {}
  }

  /** The run as a file the replay attacker can play back. */
  exportReplay(): ReplayData {
    const rel = (t: number[]) => t.map((x) => Math.round(x - this.startMs))
    const pulse = this.pulseSeries.between(this.startMs, Infinity)
    return {
      durationMs: Math.round(performance.now() - this.startMs),
      source: this.o.pulseSource,
      frames: { ...this.frames, t: rel(this.frames.t) },
      pulse: { t: rel(pulse.t), v: pulse.v },
    }
  }

  private fail(e: unknown): void {
    this.stop()
    const message = e instanceof Error ? e.message : String(e)
    this.set({
      phase: 'error',
      message,
      flash: null,
      lookHere: false,
      pipeline: this.s.pipeline.map((p) => (p.status === 'active' ? { ...p, status: 'fail', detail: message } : p)),
    })
  }

  /** The instructions and their moments, in any order. Both levels give them; the screen shows each in turn. */
  private planTasks(): void {
    const kinds = pickTasks(CONFIG.taskCount, () => randomBetween(0, 1))
    this.taskPlan = kinds.map((kind, i) => ({ kind, offsetMs: CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs) }))
  }

  /**
   * Quick level: the moments the flashes become due. The first comes a random moment after the last
   * instruction ends, the next a few seconds after that. A due flash still waits for the eyes to be
   * ready (see eyesReady), and the ones after it move back by as long as it waited.
   */
  private planStimuli(): void {
    if (this.o.level === 'fast') {
      // One flash at a moment nobody knows, a second or so in; then only the reflex is judged.
      this.plan.push({ offsetMs: randomBetween(CONFIG.fastFirstFlashMinMs, CONFIG.fastFirstFlashMaxMs), side: 'L' })
      this.endMs = this.startMs + this.plan[0].offsetMs + CONFIG.fastTailMs
      return
    }
    const last = this.taskPlan[this.taskPlan.length - 1]
    let at = last
      ? last.offsetMs + CONFIG.taskWindowMs + randomBetween(CONFIG.flashAfterTasksQuickMinMs, CONFIG.flashAfterTasksQuickMaxMs)
      : CONFIG.baselineMs
    for (let i = 0; i < CONFIG.quickFlashCount; i++) {
      this.plan.push({ offsetMs: at, side: randomBetween(0, 1) < 0.5 ? 'L' : 'R' })
      at += randomBetween(CONFIG.stimulusGapMinMs, CONFIG.stimulusGapMaxMs)
    }
    this.endMs = this.startMs + this.plan[this.plan.length - 1].offsetMs + CONFIG.tailMs
  }

  private startDevice(): void {
    const device = this.device
    if (!device) throw new Error('No Pulse device is connected')
    device.handlers = {
      onSample: (deviceMs, pulse) => {
        if (this.o.pulseSource === 'device') this.ownPulse.push(this.deviceClock.toLocal(deviceMs, performance.now()), pulse)
      },
      // The device picks the moment and the side; the screen only obeys.
      onStimulus: (_i, side) => this.fire(side),
      onReaction: (i, ms) => this.deviceReactions.set(i, ms),
      onAxes: (axes) => this.set({ axes }),
      onTask: (i, kind, windowMs) => {
        const now = performance.now()
        const total = Math.max(this.s.taskTotal, i + 1)
        this.deviceTaskKinds.set(i, kind)
        if (kind === 'blink') this.blinkTaskWindows.push([now, now + windowMs])
        this.set({ task: { kind, index: i, atMs: now, untilMs: now + windowMs }, taskTotal: total, message: 'Follow the instruction' })
      },
      onTaskDone: (i, done, ms, detail) => {
        const kind = this.s.task?.index === i ? this.s.task.kind : this.deviceTaskKinds.get(i)
        if (!kind) return
        const atMs = this.s.task?.index === i ? this.s.task.atMs : 0
        this.judged[i] = { kind, atMs, done, latencyMs: ms, detail: detail || (done ? 'followed' : 'not followed') }
        this.set({ task: this.s.task?.index === i ? null : this.s.task, tasks: this.judged.filter(Boolean) })
      },
      onVerdict: (v) => {
        // A late verdict from an earlier check carries an earlier nonce.
        if (v.nonce === this.challenge!.nonce) void this.stepDone(v)
      },
      onLost: () => this.fail(new Error(`The ${STEP_NAME[this.stepIndex]?.toLowerCase() ?? 'Pulse device'} was unplugged`)),
    }
    this.step('sign', 'active', `waiting for ${device.hello.id} (${this.stepIndex + 1} of ${this.o.devices.length})`)
    device.start(this.challenge!.nonce, this.challenge!.ctx)
    this.deviceDeadline = this.startMs + DEVICE_TIMEOUT_MS
  }

  private fire(side: Side): void {
    const now = performance.now()
    this.stimulusTimes.push({ atMs: now, side, settled: false })
    this.flashUntil = now + CONFIG.flashMs
    this.beep()
    const count = this.stimulusTimes.length
    this.step('sensors', 'active', `flash ${count} of ${Math.max(count, this.o.level === 'strong' ? LEVEL_STIMULI.strong : this.plan.length)}`)
    // A device with its own side lamps is the flash. A white screen on top would light both sides
    // at once and leave nothing for the eyes to turn toward.
    const ownLamps = !!this.device?.hello.lamps
    this.set({
      flash: ownLamps ? null : side,
      message: this.onPhone ? 'Keep holding the phone' : ownLamps ? 'Keep looking at the camera' : 'Keep looking at the dot',
      stimuli: [...this.s.stimuli, this.emptyEvidence(now, side)],
    })
  }

  /** Quick level: one more flash when a judged flash calls for it (see extraFlashReason). */
  private maybeAddFlash(i: number, stimuli: StimulusEvidence[], elapsed: number): void {
    if (this.o.level !== 'quick') return
    const reason = extraFlashReason(i, stimuli, this.plan.length, this.frames.pupil.some(Number.isFinite))
    if (!reason) return
    // The same 4-6 s gap as between the others, and never before this moment.
    const last = this.plan[this.plan.length - 1].offsetMs
    const offsetMs = Math.max(elapsed + 300, last + randomBetween(CONFIG.stimulusGapMinMs, CONFIG.stimulusGapMaxMs))
    this.plan.push({ offsetMs, side: randomBetween(0, 1) < 0.5 ? 'L' : 'R' })
    this.endMs = this.startMs + offsetMs + CONFIG.tailMs
    this.set({ message: reason === 'no pupil' ? 'One more flash: the last one could not see your pupils' : 'One more flash: keep your eyes open' })
  }

  private beep(): void {
    const ctx = this.audio
    if (!ctx) return
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'square'
    osc.frequency.value = 1400
    gain.gain.setValueAtTime(0.9, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.16)
  }

  private emptyEvidence(atMs: number, side: Side): StimulusEvidence {
    return { atMs, side, blinkMs: null, gazeMs: null, gazeToward: false, deviceMs: null, heartRateDelta: null, pupil: null }
  }

  private loop = (): void => {
    if (this.stopped) return
    const now = performance.now()
    const elapsed = now - this.startMs

    if (this.o.replay) this.feedReplay(elapsed)
    else if (this.usesTracker) {
      const frame = this.o.tracker.read(this.o.video, now)
      if (frame) {
        if (frame.found) {
          this.frames.t.push(frame.t)
          this.frames.blink.push(frame.blink)
          this.frames.blinkR.push(frame.blinkEyes?.[0] ?? frame.blink)
          this.frames.blinkL.push(frame.blinkEyes?.[1] ?? frame.blink)
          this.frames.gazeX.push(frame.gazeX)
          this.frames.red.push(frame.red)
          this.frames.green.push(frame.green)
          this.frames.blue.push(frame.blue)
          this.frames.yaw.push(frame.yaw)
          this.frames.pitch.push(frame.pitch)
          this.frames.roll.push(frame.roll)
          // Both eyes, cut from this same frame at full resolution: the pupil reflex.
          const eyes = this.o.tracker.eyes?.(this.o.video) ?? []
          this.frames.pupil.push(framePupilSize(eyes, EYE_PATCH_PX))
        }
        this.frameCount++
        if (frame.found !== this.s.faceFound) this.set({ faceFound: frame.found })
        // The check needs the face the whole time: a face that leaves for long stops it.
        if (frame.found) this.lastFaceAt = now
        else if (now - this.lastFaceAt > CONFIG.faceLostMaxMs && !this.deviceSeesFace && !this.onPhone) {
          this.fail(new Error('Your face left the camera, so the check stopped. Keep your face in the oval and run again.'))
          return
        }
      }
    }

    this.runTasks(now, elapsed)

    if (this.o.level !== 'strong' && this.nextPlanned < this.plan.length) {
      const due = this.plan[this.nextPlanned].offsetMs
      // Due, and the eyes are ready (or it has waited long enough): fire, and move the rest back by the wait.
      if (elapsed >= due && (elapsed - due >= CONFIG.flashReadyMaxWaitMs || eyesReady(this.frames, now))) {
        const waited = elapsed - due
        for (let k = this.nextPlanned + 1; k < this.plan.length; k++) this.plan[k].offsetMs += waited
        this.endMs = this.startMs + this.plan[this.plan.length - 1].offsetMs + CONFIG.tailMs
        this.fire(this.plan[this.nextPlanned++].side)
      }
    }
    if (this.s.flash && now >= this.flashUntil) this.set({ flash: null })

    // Settle each stimulus once its reaction window has closed.
    for (let i = 0; i < this.stimulusTimes.length; i++) {
      const st = this.stimulusTimes[i]
      if (!st.settled && now > st.atMs + REACTION_WINDOW_MS + 150) {
        st.settled = true
        const stimuli = [...this.s.stimuli]
        stimuli[i] = this.evidenceFor(i, null)
        this.set({ stimuli })
        this.maybeAddFlash(i, stimuli, elapsed)
      }
    }

    if (now - this.lastPulseAt > 400) {
      this.lastPulseAt = now
      const w = this.pulseWindow(now - CONFIG.pulseWindowMs, now)
      const progress =
        this.o.level !== 'strong'
          ? Math.min(1, elapsed / (this.endMs - this.startMs))
          : (this.stepIndex + Math.min(1, elapsed / STRONG_EXPECTED_MS)) / Math.max(1, this.o.devices.length)
      this.set({ pulse: analysePulse(w.t, w.v), progress, framesAnalysed: this.frameCount })
    }

    if (this.o.level !== 'strong' && now >= this.endMs) {
      void this.finishLocal()
      return
    }
    if (now > this.deviceDeadline) {
      this.fail(new Error(`The ${STEP_NAME[this.stepIndex]?.toLowerCase() ?? 'device'} did not send a verdict`))
      return
    }
    this.raf = requestAnimationFrame(this.loop)
  }

  private feedReplay(elapsed: number): void {
    const r = this.o.replay!
    const loops = Math.floor(elapsed / r.durationMs)
    if (loops !== this.replayLoops) {
      this.replayLoops = loops
      this.replayIndex = 0
      this.replayPulseIndex = 0
    }
    const at = elapsed - loops * r.durationMs
    const base = this.startMs + loops * r.durationMs
    for (; this.replayIndex < r.frames.t.length && r.frames.t[this.replayIndex] <= at; this.replayIndex++) {
      const i = this.replayIndex
      this.frames.t.push(base + r.frames.t[i])
      this.frames.blink.push(r.frames.blink[i])
      this.frames.blinkR.push(r.frames.blinkR?.[i] ?? r.frames.blink[i])
      this.frames.blinkL.push(r.frames.blinkL?.[i] ?? r.frames.blink[i])
      this.frames.gazeX.push(r.frames.gazeX[i])
      this.frames.red.push(r.frames.red[i])
      this.frames.green.push(r.frames.green[i])
      this.frames.blue.push(r.frames.blue[i])
      this.frames.yaw.push(r.frames.yaw?.[i] ?? 0)
      this.frames.pitch.push(r.frames.pitch?.[i] ?? 0)
      this.frames.roll.push(r.frames.roll?.[i] ?? 0)
      this.frames.pupil.push(r.frames.pupil?.[i] ?? NaN)
      this.frameCount++
    }
    for (; this.replayPulseIndex < r.pulse.t.length && r.pulse.t[this.replayPulseIndex] <= at; this.replayPulseIndex++) {
      this.ownPulse.push(base + r.pulse.t[this.replayPulseIndex], r.pulse.v[this.replayPulseIndex])
    }
    if (!this.s.faceFound) this.set({ faceFound: true })
  }

  /** Shows each instruction at its moment and judges it once its window has closed. */
  private runTasks(now: number, elapsed: number): void {
    const active = this.s.task
    if (this.deviceGivesTasks) {
      // The device judges; the browser only hides an instruction whose window has passed.
      if (active && now > active.untilMs + 1_000) this.set({ task: null })
      return
    }
    if (active && now > active.untilMs + 150) {
      this.judged.push(judgeTask(active.kind, this.frames, active.atMs))
      this.set({ task: null, tasks: [...this.judged] })
      // Quick level: the instructions are over and the flashes come next, with the eyes on the dot.
      if (this.o.level === 'quick' && this.judged.length === this.taskPlan.length) this.set({ lookHere: true, message: 'Look at the dot' })
    }
    if (!this.s.task && this.nextTask < this.taskPlan.length && elapsed >= this.taskPlan[this.nextTask].offsetMs) {
      const { kind } = this.taskPlan[this.nextTask]
      const task: ActiveTask = { kind, index: this.nextTask, atMs: now, untilMs: now + CONFIG.taskWindowMs }
      if (kind === 'blink') this.blinkTaskWindows.push([task.atMs, task.untilMs])
      this.nextTask++
      this.set({ task, message: 'Follow the instruction' })
    }
  }

  /** Judges an instruction still open when the run ends, so every one counts. */
  private settleTasks(): TaskResult[] {
    if (this.deviceGivesTasks) return this.judged.filter(Boolean)
    if (this.s.task) {
      this.judged.push(judgeTask(this.s.task.kind, this.frames, this.s.task.atMs))
      this.set({ task: null })
    }
    return [...this.judged]
  }

  /** The pulse signal between two moments: the face's colours combined, or the sensor's samples. */
  private pulseWindow(fromMs: number, toMs: number): { t: number[]; v: number[] } {
    const source = this.o.replay?.source ?? this.o.pulseSource
    if (source !== 'face') return this.pulseSeries.between(fromMs, toMs)
    const f = this.frames
    let a = 0
    while (a < f.t.length && f.t[a] < fromMs) a++
    let b = a
    while (b < f.t.length && f.t[b] <= toMs) b++
    return skinPulse(f.t.slice(a, b), f.red.slice(a, b), f.green.slice(a, b), f.blue.slice(a, b))
  }

  private evidenceFor(i: number, beats: number[] | null): StimulusEvidence {
    const st = this.stimulusTimes[i]
    const gaze = gazeShift(this.frames.t, this.frames.gazeX, st.atMs, st.side, this.frames.blink)
    let heartRateDelta: number | null = null
    if (beats) {
      const before = heartRateBetween(beats, st.atMs - CONFIG.heartRateWindowMs, st.atMs)
      const after = heartRateBetween(beats, st.atMs + 500, st.atMs + 500 + CONFIG.heartRateWindowMs)
      if (before !== null && after !== null) heartRateDelta = after - before
    }
    const pupil = pupilPhases(this.frames.t, this.frames.pupil, st.atMs, CONFIG.flashMs)
    // The face's brightness; frames without a face count as unknown.
    const f = this.frames
    const skin = f.t.map((_, k) => (f.red[k] > 0 ? (f.red[k] + f.green[k] + f.blue[k]) / 3 : NaN))
    const strength = flashStrength(f.t, skin, st.atMs, CONFIG.flashMs)
    return {
      atMs: st.atMs,
      side: st.side,
      // A blink counts only when no instruction asked for it.
      blinkMs: latencyAfter(outside(blinkOnsetsEyes(this.frames.t, this.frames.blink, this.frames.blinkR, this.frames.blinkL), this.blinkTaskWindows), st.atMs),
      gazeMs: gaze.latencyMs,
      gazeToward: gaze.toward,
      deviceMs: this.deviceReactions.get(i) ?? null,
      heartRateDelta,
      pupil: pupil.base === null ? null : pupil,
      pupilCurve: pupil.base === null ? [] : this.pupilCurve(st.atMs, pupil.base),
      flashStrength: Number.isFinite(strength) ? strength : null,
      eyesWatched: f.t.some((t) => t >= st.atMs - 300 && t <= st.atMs + CONFIG.reactionMaxMs),
    }
  }

  /** The pupil's size from half a second before a flash until it should have widened again, for the screen. */
  private pupilCurve(atMs: number, base: number): [number, number][] {
    const { t, pupil } = this.frames
    const out: [number, number][] = []
    for (let i = 0; i < t.length; i++) {
      const d = t[i] - atMs
      if (d >= -500 && d <= CONFIG.flashMs + CONFIG.pupilLateToMs && Number.isFinite(pupil[i])) {
        out.push([Math.round(d), Math.round((pupil[i] / base) * 1000) / 1000])
      }
    }
    return out
  }

  /** The pulse the verdict rests on, and the beats used for heart-rate changes. */
  private finalPulse(): { reading: PulseReading; beats: number[] | null } {
    const series = this.pulseSeries
    const source = this.o.replay?.source ?? this.o.pulseSource
    if (source === 'face') {
      // The screen flash lights the face and disturbs this signal, so only the calm
      // stretch before the first stimulus counts, and heart-rate changes are not read.
      const firstStimulus = this.stimulusTimes[0]?.atMs ?? performance.now()
      const calm = this.pulseWindow(this.startMs, firstStimulus)
      return { reading: analysePulse(calm.t, calm.v), beats: null }
    }
    const recent = series.last(CONFIG.pulseWindowMs)
    const whole = series.between(this.startMs, Infinity)
    const reading = analysePulse(recent.t, recent.v)
    // Without a real pulse the "beats" are noise, so no heart-rate change is reported.
    return { reading, beats: reading.present ? analysePulse(whole.t, whole.v).beatTimesMs : null }
  }

  /** Fast and quick levels: the browser measures, the server decides from the counts. */
  private async finishLocal(): Promise<void> {
    try {
      cancelAnimationFrame(this.raf)
      this.set({ phase: 'deciding', message: 'Deciding', flash: null, lookHere: false, progress: 1 })
      const level = this.o.level === 'fast' ? 'fast' : 'quick'
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const tasks = this.settleTasks()
      const verdict = decide(reading, stimuli, tasks, { level })
      this.set({ pulse: reading, stimuli, tasks, verdict, axes: verdict.axes })
      this.step('sensors', 'done', `heart ${verdict.axes.cardio}, reflex ${verdict.axes.reflex} (${verdict.reactions} of ${stimuli.length})`)
      // Counts only: the server decides pass and score from them by the same rule as decide().
      const answer = await this.submit({ challenge: this.challenge, level, evidence: quickEvidence(reading, stimuli, tasks) })
      this.finish(answer)
    } catch (e) {
      this.fail(e)
    }
  }

  /**
   * Strong level: the device of this step has signed. Its evidence is put aside, then the next step
   * begins after a short "3, 2, 1" to change hands; after the last one both verdicts go to the server.
   */
  private async stepDone(v: DeviceVerdict): Promise<void> {
    const i = this.stepIndex
    if (this.stopped || this.steps[i]) return
    try {
      cancelAnimationFrame(this.raf)
      this.deviceDeadline = Infinity
      const device = this.device
      if (device) device.handlers = {}
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, k) => this.evidenceFor(k, beats))
      const tasks = this.deviceTasks(v)
      // A device before v0.2 sends no id in its verdict; its hello names it.
      const deviceId = v.deviceId || device?.hello.id || 'unknown'
      // A device before v0.2 reports no axes: they are read off its verdict.
      const axes: AxesSummary = v.axes ?? {
        cardio: v.bpm > 0 ? 'pass' : 'fail',
        reflex: v.reactions >= 2 ? 'pass' : 'fail',
        physical: v.held === true ? 'pass' : v.held === false ? 'fail' : 'na',
        stimulusLocked: v.reactions > 0,
      }
      this.steps[i] = { verdict: v, deviceId, axes, stimuli, tasks, reasons: this.stepReasons(v, deviceId, stimuli, tasks) }
      const total = this.o.devices.length
      const name = STEP_NAME[i] ?? 'Device'
      this.step('sign', i + 1 < total ? 'active' : 'done', this.steps.map((st) => `${st.deviceId} signed ${st.verdict.pass ? 'pass' : 'fail'} ${st.verdict.score}, sig ${shortHash(st.verdict.sig, 8)}`).join('; '))
      this.set({ pulse: reading, stimuli, tasks, axes, stepVerdicts: this.steps.map((st) => st.verdict), flash: null, task: null })
      if (i + 1 < total) {
        // Time to put the phone down and rest a fingertip on the Pulse sensor.
        this.set({ message: `${name} signed. Next: rest a fingertip on the Pulse sensor` })
        for (let n = CONFIG.countdownS; n > 0; n--) {
          this.set({ countdown: n })
          await new Promise((done) => setTimeout(done, 1_000))
          if (this.stopped) return
        }
        this.set({ countdown: null })
        this.beginStep(i + 1)
        return
      }
      await this.finishStrong()
    } catch (e) {
      this.fail(e)
    }
  }

  /** One step's lines for the result, headed with its device ("Phone: ...", "Pulse sensor: ..."). */
  private stepReasons(v: DeviceVerdict, deviceId: string, stimuli: StimulusEvidence[], tasks: TaskResult[]): string[] {
    const done = tasks.filter((t) => t.done).length
    // "na" is not "no pulse": the phone never looks for a heartbeat.
    const withoutPulse = v.pass && v.axes?.reflex === 'pass' && v.axes.physical === 'pass'
    const reasons = [
      v.axes?.cardio === 'na'
        ? `Pulse: not measured by this device${withoutPulse ? ' (passed on reflex and the body in the hand)' : ''}`
        : v.bpm > 0
          ? `Device read a pulse: ${Math.round(v.bpm)} beats per minute`
          : 'Device found no pulse',
      `Device saw ${v.reactions} of ${stimuli.length} reactions`,
      `Signed ${v.pass ? 'pass' : 'fail'}, score ${v.score}, by ${deviceId}`,
    ]
    if (v.axes?.physical === 'pass' && v.axes.notes?.physical) reasons.splice(2, 0, `Body: ${v.axes.notes.physical}`)
    else if (v.axes?.physical === 'fail' && v.axes.notes?.physical) reasons.splice(2, 0, `No body: ${v.axes.notes.physical}`)
    if (this.deviceGivesTasks) {
      // The device judged them, and its signed pass and score include them.
      if (tasks.length > 0) reasons.splice(2, 0, `Device saw ${done} of ${tasks.length} instructions followed`)
    } else if (tasks.length > 0) {
      // A device without a camera gives no tasks: they are checked here and are not part of the signature.
      reasons.push(`Followed ${done} of ${tasks.length} instructions (checked on this laptop, not signed)`)
    }
    if (v.held === false) {
      reasons.unshift(
        `The hand unit lay still (${v.tremor ?? 0} degrees a second in its stillest second), as on a table: no hand held it, so the pulse does not count`,
      )
    } else if (v.held === true) {
      reasons.push(`A hand held the unit: it was never still (${v.tremor} degrees a second in its stillest second)`)
    }
    if (v.looked !== undefined) {
      reasons.push(
        `Eyes turned toward the lit lamp on ${v.looked} flash${v.looked === 1 ? '' : 'es'} and away from it on ${v.lookedAway ?? 0} ` +
          (v.gazeRequired ? '(required for a pass)' : '(reported; the eye direction is not required yet)'),
      )
    }
    if (v.buzz !== undefined) {
      reasons.push(
        v.vibration
          ? `Vibration test: the held unit shook at ${v.buzz} mg, as it does in a hand (low-trust evidence, 10 of the 100 points)`
          : v.held === false
            ? `Vibration test: ${v.buzz} mg, not counted because no hand held the unit`
            : `Vibration test: the unit shook at only ${v.buzz} mg, less than it does in a hand (low-trust evidence, no points)`,
      )
    }
    // The pupil is read by this laptop's camera, so it is shown but is not part of the device's signature.
    const pupil = pupilReason(stimuli)
    if (pupil) reasons.push(`${pupil} (checked on this laptop, not signed)`)
    const name = STEP_NAME[this.stepIndex]
    return name && this.o.devices.length > 1 ? reasons.map((r) => `${name}: ${r}`) : reasons
  }

  /** Strong level: every step signed. Both verdicts go to the server together; it accepts only if both pass. */
  private async finishStrong(): Promise<void> {
    const steps = this.steps
    const last = steps[steps.length - 1]
    const pass = steps.every((st) => st.verdict.pass)
    // The weaker step is what the check is worth, as the server counts it.
    const score = Math.min(...steps.map((st) => st.verdict.score))
    const axes = mergeAxes(steps.map((st) => st.axes))
    const failed = steps.flatMap((st, k) => (st.verdict.pass ? [] : [STEP_NAME[k] ?? `Step ${k + 1}`]))
    const headline =
      steps.length > 1
        ? failed.length
          ? `Not passed: ${failed.join(' and ').toLowerCase()} step${failed.length > 1 ? 's' : ''} signed "fail"`
          : `Both steps passed: ${steps.map((st) => st.deviceId).join(' and ')} each signed with its own key`
        : null
    this.set({
      phase: 'deciding',
      message: steps.length > 1 ? 'Both devices have signed' : 'The device has signed its verdict',
      flash: null,
      progress: 1,
      strongStep: null,
      stimuli: steps.flatMap((st) => st.stimuli),
      tasks: steps.flatMap((st) => st.tasks),
      axes,
      deviceVerdict: last.verdict,
      verdict: {
        level: 'strong',
        pass,
        score,
        reactions: steps.reduce((n, st) => n + st.verdict.reactions, 0),
        axes,
        reasons: [...(headline ? [headline] : []), ...steps.flatMap((st) => st.reasons)],
      },
    })
    this.step('sensors', 'done', `heart ${axes.cardio}, reflex ${axes.reflex}, body ${axes.physical}`)
    // The forge switch plays an attacker who controls the browser: it rewrites the verdicts but cannot
    // produce the devices' signatures for the new ones. The resend switch sends an earlier check's.
    const fresh: DeviceSignature[] = steps.map((st) => ({
      deviceId: st.deviceId,
      ...(this.o.forge ? { pass: true, score: 99 } : { pass: st.verdict.pass, score: st.verdict.score }),
      sig: st.verdict.sig,
      ...(st.verdict.axes ? { axes: st.verdict.axes } : {}),
    }))
    const answer = await this.submit({ challenge: this.challenge, level: 'strong', devices: this.o.oldVerdict ?? fresh })
    this.finish(answer)
  }

  /** Strong level: the instructions as the device judged them, or as this browser judged them. */
  private deviceTasks(v: DeviceVerdict): TaskResult[] {
    if (!this.deviceGivesTasks) return this.settleTasks()
    const listed = (v.tasks ?? []).filter((t) => TASK_KINDS.includes(t.kind))
    if (listed.length === 0) return this.judged.filter(Boolean)
    // The verdict lists every task the device gave; it fills in any task_done message that never arrived.
    return listed.map(
      (t, i): TaskResult =>
        this.judged[i] ?? { kind: t.kind, atMs: 0, done: t.done, latencyMs: t.ms, detail: t.done ? 'followed' : 'not followed' },
    )
  }

  /** Sends the result to the server, then asks what a site would make of the token. */
  private async submit(body: unknown): Promise<ServerAnswer> {
    if (this.stopped) return { ok: false, error: 'cancelled' }
    this.step('verify', 'active', 'checking challenge, timing and signature')
    const answer: ServerAnswer = await this.call('POST', '/api/verify', body)
    if (!answer?.ok || !answer.token) {
      this.step('verify', 'fail', answer?.error ?? 'rejected')
      this.step('siteverify', 'skipped', 'no token')
      return answer
    }
    this.step('verify', 'done', 'token issued')
    await this.siteCheck(answer.token)
    return answer
  }

  /** What the site's own server does with the token (here from the browser, to show it). */
  private async siteCheck(token: string): Promise<void> {
    if (this.stopped) return
    this.step('siteverify', 'active', 'checking token, site and context')
    try {
      const body = await this.call('POST', '/api/siteverify', { token, expectedSiteKey: this.o.siteKey, expectedCtx: this.o.ctx })
      if (!body?.success) this.step('siteverify', 'fail', body?.error ?? 'rejected')
      else if (!body.human) this.step('siteverify', 'fail', 'valid token, verdict: not human')
      else this.step('siteverify', 'done', 'human, site and context match')
    } catch {
      // The check itself is over; the site asks again with its own request.
      this.step('siteverify', 'skipped', 'not reached')
    }
  }

  private finish(answer: ServerAnswer): void {
    this.stop()
    this.set({ phase: 'done', message: '', server: answer, framesAnalysed: this.frameCount })
  }

  /** Every request the check makes goes through here, so the data panel shows all of them. */
  private async call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<any> {
    const text = body === undefined ? '' : JSON.stringify(body)
    if (method === 'POST') this.log('sent', url, text, body)
    const response = await fetch(API_BASE + url, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' ? text : undefined,
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
    })
    const answer = await response.text()
    let parsed: any
    try {
      parsed = JSON.parse(answer)
    } catch {
      this.log('received', url, answer)
      throw new Error(`The server at ${url} did not answer (${response.status})`)
    }
    this.log('received', url, answer, parsed)
    return parsed
  }

  private log(direction: NetEntry['direction'], url: string, body: string, data?: any): void {
    const fields: NonNullable<NetEntry['fields']> = {}
    for (const key of ['siteKey', 'ctx', 'deviceId', 'sig'] as const) {
      const devices: { deviceId?: unknown; sig?: unknown }[] = Array.isArray(data?.devices) ? data.devices : []
      const value = data?.[key] ?? data?.challenge?.[key] ?? (key === 'deviceId' || key === 'sig' ? devices.map((d) => d[key]).filter((x) => typeof x === 'string').join(', ') || undefined : undefined)
      if (typeof value === 'string') fields[key] = value
    }
    const entry: NetEntry = { direction, what: url.split('?')[0], url, body, bytes: new TextEncoder().encode(body).length }
    if (Object.keys(fields).length > 0) entry.fields = fields
    this.set({ net: [...this.s.net, entry] })
  }
}
