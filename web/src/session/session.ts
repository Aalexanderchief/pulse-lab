// One run of the check, from "Start" to the server's answer. Knows nothing about React:
// the screen passes in its sensors and redraws whenever onChange fires.
import type { AxesSummary, Challenge } from '../../server/protocol'
import { API_BASE } from '../api'
import { shortHash } from '../lib/ctx'
import { CONFIG, LEVEL_STIMULI } from '../signal/config'
import { analysePulse, heartRateBetween, type PulseReading } from '../signal/peaks'
import { eyePupilSize, flashStrength, pupilPhases, REACTION_WINDOW_MS } from '../signal/pupil'
import { median } from '../signal/filters'
import { blinkOnsetsEyes, gazeShift, latencyAfter, outside, type Side } from '../signal/reactions'
import { skinPulse } from '../signal/skin'
import { judgeTask, pickTasks, TASK_KINDS, type TaskKind, type TaskResult } from '../signal/tasks'
import { decide, pupilMeasured, pupilReason, quickEvidence, reacted, type StimulusEvidence } from '../signal/verdict'
import type { DeviceHello, DeviceVerdict } from '../sensors/device-types'
import { EYE_PATCH_PX } from '../sensors/face'
import { ClockMap, Series } from '../sensors/series'
import { IDLE, initialPipeline, type ActiveTask, type NetEntry, type PipelineStage, type PipelineStep, type ReplayData, type ServerAnswer, type SessionOptions, type Snapshot } from './types'

export { IDLE, initialPipeline } from './types'
export type {
  ActiveTask,
  AxesSummary,
  Challenge,
  Contestant,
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

/** A strong check ends by itself when the device has not signed a verdict by then. */
const DEVICE_TIMEOUT_MS = 60_000
/** About how long the device takes to sign, for the progress ring only. */
const STRONG_EXPECTED_MS = 24_000
const REQUEST_TIMEOUT_MS = 10_000

/** The Android phone app: a phone held in the hand, with no pulse sensor. */
export function isAndroidEnclave(hello: DeviceHello): boolean {
  return hello.fw?.startsWith('android-') === true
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
  /** Head tilt in degrees; without it the tilt is not checked. */
  roll?: readonly number[]
  pupil: readonly number[]
}

/** Head tilt, in degrees, the head may move by in the stretch before a flash. */
const FLASH_STILL_ROLL_DEG = 3.5
/** After a flash the camera's automatic exposure can overshoot dark: frames whose skin is this much darker than before do not count. */
const AE_DARK_SHARE = 0.12

/** An eye's resting closure: this low percentile of its last frames (most frames are open eyes). */
const BLINK_REST_FRAMES = 60
const BLINK_REST_MIN_FRAMES = 10
/** An eye this much more closed than it rests at is squinting or blinking: its lid is over the pupil. */
const BLINK_ABOVE_REST = 0.18
const BLINK_CLOSED = 0.5

/**
 * Whether the newest closure in `blinks` (one eye's, oldest first) covers the pupil: at least half
 * closed, or clearly more closed than that eye's own resting level over the frames before it.
 */
export function eyeClosing(blinks: readonly number[]): boolean {
  const blink = blinks[blinks.length - 1]
  if (!Number.isFinite(blink)) return false
  const history = blinks.slice(Math.max(0, blinks.length - 1 - BLINK_REST_FRAMES), blinks.length - 1).filter(Number.isFinite)
  if (history.length < BLINK_REST_MIN_FRAMES) return blink >= BLINK_CLOSED
  const sorted = [...history].sort((a, b) => a - b)
  const rest = sorted[Math.floor(0.25 * (sorted.length - 1))]
  return blink >= Math.min(BLINK_CLOSED, rest + BLINK_ABOVE_REST)
}

/** Real head movement over ~250 ms (far above MediaPipe's ~0.01 per-frame resting jitter). */
const MOTION_LOOKBACK_MS = 250
const MOTION_YAW_STEP = 0.1
const MOTION_PITCH_STEP = 0.045
const MOTION_ROLL_DEG_STEP = 5.5
/** Two movements closer than this are one (the stop at the far end of a turn and back). */
const MOTION_JOIN_MS = 400
/** The face patches are smoothed: their colour settles this long after the head stops. */
const MOTION_SETTLE_MS = 250
/** Longest stretch the pulse signal is drawn straight across. */
const MOTION_BRIDGE_MS = 2_200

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
  if (f.roll && range(f.roll) > FLASH_STILL_ROLL_DEG) return false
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
  // Pupil is the primary flash signal: if this camera measures pupils and a blink covered them, take one more flash.
  if (pupilsSeen && s && !pupilMeasured(s) && s.deviceMs === null) return 'no pupil'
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
    /** Both eyes together (the mean of those measured): for eyesReady, the replay and older readers. */
    pupil: [] as number[],
    /** Each eye's own pupil size, NaN when not measured: the subject's right eye, then the left. */
    pupilR: [] as number[],
    pupilL: [] as number[],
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
  private raf = 0
  private stopped = false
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

  /** Whether this session actually measures pulse (camera rPPG is disabled via CONFIG.cameraPulseEnabled). */
  private get pulseEnabled(): boolean {
    const source = this.o.replay?.source ?? this.o.pulseSource
    return source !== 'face' || CONFIG.cameraPulseEnabled
  }

  /** Strong level with a device that gives and judges the face tasks itself (the Raspberry Pi). */
  private get deviceGivesTasks(): boolean {
    return this.o.level === 'strong' && !!this.o.device?.hello.tasks
  }

  /** Strong level with a device that has its own camera: the laptop's camera is not the one that counts. */
  private get deviceSeesFace(): boolean {
    return this.o.level === 'strong' && !!this.o.device?.hello.camera
  }

  /** Strong level on the Android phone: the check happens in the hand, and the prompts speak about the phone. */
  private get onPhone(): boolean {
    return this.o.level === 'strong' && !!this.o.device && isAndroidEnclave(this.o.device.hello)
  }

  /**
   * The laptop's face tracker runs unless the device sees the face itself. With the phone it is extra:
   * the screen still flashes, so it reads blinks and pupils (shown, not signed), and never stops the check.
   */
  private get usesTracker(): boolean {
    return !this.deviceSeesFace
  }

  /** Starts the check: asks for a challenge, loads the tracker, counts down and runs. */
  async start(): Promise<void> {
    try {
      this.set({ phase: 'starting', message: 'Asking the server for a challenge' })
      await this.requestChallenge()
      if (this.usesTracker) {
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

      this.startMs = performance.now()
      this.lastFaceAt = this.startMs
      // When the device gives the tasks, the browser plans none and only shows what the device sends.
      // The fast level is one flash and nothing else; the phone gives its own prompts.
      // A device that sees the face but gives no tasks leaves the laptop nothing to judge them with.
      if (!this.deviceGivesTasks && this.o.level !== 'fast' && this.usesTracker && !this.onPhone) this.planTasks()
      const taskTotal = this.deviceGivesTasks ? CONFIG.taskCount : this.taskPlan.length
      this.step(
        'sensors',
        'active',
        this.o.level === 'strong' ? 'the device is measuring' : this.pulseEnabled ? 'camera and pulse, analysed here' : 'camera, analysed here',
      )
      if (this.o.level === 'strong') this.startDevice()
      else {
        this.step('sign', 'skipped', 'no device: counts only')
        this.planStimuli()
      }
      const message =
        this.o.level === 'fast'
          ? 'Look at the dot'
          : this.onPhone
            ? 'Hold the phone still in your hand'
            : this.pulseEnabled
              ? 'Reading your pulse'
              : 'Follow the instructions'
      this.set({ phase: 'running', message, taskTotal, lookHere: this.o.level === 'fast' })
      this.raf = requestAnimationFrame(this.loop)
    } catch (e) {
      this.fail(e)
    }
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
    if (this.o.device) this.o.device.handlers = {}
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
    const device = this.o.device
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
        if (v.nonce === this.challenge!.nonce) void this.finishStrong(v)
      },
      onLost: () => this.fail(new Error('The Pulse device was unplugged')),
    }
    this.step('sign', 'active', `waiting for ${device.hello.id}`)
    device.start(this.challenge!.nonce, this.challenge!.ctx)
    this.deviceDeadline = this.startMs + DEVICE_TIMEOUT_MS
  }

  /** One frame's pupils: each eye, and both together. */
  private pushPupils(right: number, left: number): void {
    const seen = [right, left].filter(Number.isFinite)
    this.frames.pupilR.push(right)
    this.frames.pupilL.push(left)
    this.frames.pupil.push(seen.length > 0 ? seen.reduce((a, b) => a + b, 0) / seen.length : NaN)
  }

  private fire(side: Side): void {
    const now = performance.now()
    this.stimulusTimes.push({ atMs: now, side, settled: false })
    this.flashUntil = now + CONFIG.flashMs
    // The flash is silent: a sound would startle a blink of its own and give the moment away.
    const count = this.stimulusTimes.length
    this.step('sensors', 'active', `flash ${count} of ${Math.max(count, this.o.level === 'strong' ? LEVEL_STIMULI.strong : this.plan.length)}`)
    // A device with its own side lamps is the flash. A white screen on top would light both sides
    // at once and leave nothing for the eyes to turn toward.
    const ownLamps = !!this.o.device?.hello.lamps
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
          // An eye that is closing (more than half, or clearly more than it rests at) has its lid over the
          // pupil and is left out. Hooded eyes rest well above zero and still show their pupils.
          const eyes = this.o.tracker.eyes?.(this.o.video) ?? []
          const measure = (eye: 0 | 1, blinks: number[]) => {
            const blink = blinks[blinks.length - 1]
            return eyeClosing(blinks) ? NaN : eyePupilSize(eyes[eye] ?? null, EYE_PATCH_PX, blink)
          }
          this.pushPupils(measure(0, this.frames.blinkR), measure(1, this.frames.blinkL))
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
      // Due, and the eyes are ready (or it has waited long enough): fire, and move this and the rest back by the wait.
      if (elapsed >= due && (elapsed - due >= CONFIG.flashReadyMaxWaitMs || eyesReady(this.frames, now))) {
        const waited = elapsed - due
        for (let k = this.nextPlanned; k < this.plan.length; k++) this.plan[k].offsetMs += waited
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
      const total = this.o.level !== 'strong' ? this.endMs - this.startMs : STRONG_EXPECTED_MS
      const pulse = this.pulseEnabled
        ? (() => {
            const w = this.pulseWindow(now - CONFIG.pulseWindowMs, now)
            return analysePulse(w.t, w.v, w.masked)
          })()
        : null
      this.set({ pulse, progress: Math.min(1, elapsed / total), framesAnalysed: this.frameCount })
    }

    if (this.o.level !== 'strong' && now >= this.endMs) {
      void this.finishLocal()
      return
    }
    if (now > this.deviceDeadline) {
      this.fail(new Error('The Pulse device did not send a verdict'))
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
      // Recordings from before each eye was kept hold only both together: they count as one eye.
      const eyes = r.frames as { pupilR?: number[]; pupilL?: number[] }
      if (eyes.pupilR && eyes.pupilL) this.pushPupils(eyes.pupilR[i] ?? NaN, eyes.pupilL[i] ?? NaN)
      else {
        const both = r.frames.pupil?.[i] ?? NaN
        this.frames.pupil.push(both)
        this.frames.pupilR.push(both)
        this.frames.pupilL.push(NaN)
      }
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

  /**
   * The pulse signal between two moments: the face's colours combined, or the sensor's samples.
   * `masks` are further stretches (the flashes) whose face colours are drawn straight across.
   * Pass `bridgeMotion = false` to read raw skin colours without motion bridging.
   */
  private pulseWindow(
    fromMs: number,
    toMs: number,
    masks: readonly [number, number][] = [],
    bridgeMotion = true,
  ): { t: number[]; v: number[]; masked: [number, number][] } {
    const source = this.o.replay?.source ?? this.o.pulseSource
    if (source !== 'face') return { ...this.pulseSeries.between(fromMs, toMs), masked: [] }
    const f = this.frames
    let a = 0
    while (a < f.t.length && f.t[a] < fromMs) a++
    let b = a
    while (b < f.t.length && f.t[b] <= toMs) b++
    const t = f.t.slice(a, b)
    const r = f.red.slice(a, b)
    const g = f.green.slice(a, b)
    const bl = f.blue.slice(a, b)
    if (!bridgeMotion && masks.length === 0) return { ...skinPulse(t, r, g, bl), masked: [] }

    // Head-tilt/turn/nod tasks swing facial lighting far harder than blood flow, injecting false beats into rPPG.
    // Measure net displacement over ~250 ms (immune to single-frame MediaPipe jitter) and linearly bridge R/G/B.
    const spans: [number, number][] = []
    if (bridgeMotion) {
      const yaw = f.yaw.slice(a, b)
      const pitch = f.pitch.slice(a, b)
      const roll = f.roll.slice(a, b)
      let j = 0
      for (let i = 1; i < t.length; i++) {
        while (j + 1 < i && t[i] - t[j + 1] >= MOTION_LOOKBACK_MS) j++
        const dt = t[i] - t[j]
        if (dt < 120 || dt > 600) continue
        // Wrap-safe roll difference for mirrored camera streams near ±180°.
        let dRoll = Math.abs(roll[i] - roll[j])
        if (dRoll > 180) dRoll = 360 - dRoll
        if (
          Math.abs(yaw[i] - yaw[j]) > MOTION_YAW_STEP ||
          Math.abs(pitch[i] - pitch[j]) > MOTION_PITCH_STEP ||
          dRoll > MOTION_ROLL_DEG_STEP
        ) {
          const last = spans[spans.length - 1]
          if (last && t[j] - last[1] < MOTION_JOIN_MS) last[1] = t[i]
          else spans.push([t[j], t[i]])
        }
      }
      // The tracker's smoothed face patches still slide for a moment after the head stops.
      for (const span of spans) span[1] += MOTION_SETTLE_MS
    }
    for (const mask of masks) spans.push([mask[0], mask[1]])
    if (spans.length === 0) return { ...skinPulse(t, r, g, bl), masked: [] }

    const moving = t.map((x) => spans.some(([s0, s1]) => x >= s0 && x <= s1))
    // The stretches drawn straight across: analysePulse leaves the beats beside them out of the rhythm's variation.
    const masked: [number, number][] = []
    let i = 0
    while (i < t.length) {
      if (!moving[i]) {
        i++
        continue
      }
      const start = i
      while (i < t.length && moving[i]) i++
      const prev = start - 1
      const next = i
      if (prev >= 0 && next < t.length && t[next] - t[prev] <= MOTION_BRIDGE_MS) {
        const span = t[next] - t[prev] || 1
        masked.push([t[prev], t[next]])
        for (let k = start; k < next; k++) {
          const u = (t[k] - t[prev]) / span
          r[k] = r[prev] + (r[next] - r[prev]) * u
          g[k] = g[prev] + (g[next] - g[prev]) * u
          bl[k] = bl[prev] + (bl[next] - bl[prev]) * u
        }
      }
    }
    return { ...skinPulse(t, r, g, bl), masked }
  }

  /**
   * The pupil sizes a flash is judged on. Each eye is measured against its own size before the flash
   * and the two are then averaged, so an eye that drops out for a few frames (a squint, a reflection)
   * does not make the mean jump to the other eye's size. After the light, frames where the camera's
   * exposure overshot dark are left out: an underexposed eye reads the pupil wrong.
   */
  private pupilSeriesFor(atMs: number, skin: readonly number[]): number[] {
    const f = this.frames
    const n = f.t.length
    const inBaseline = (k: number) => f.t[k] - atMs >= -CONFIG.pupilBaselineMs && f.t[k] < atMs
    const baseOf = (x: readonly number[]): number | null => {
      const before: number[] = []
      for (let k = 0; k < n; k++) if (inBaseline(k) && Number.isFinite(x[k])) before.push(x[k])
      return before.length >= 5 ? median(before) : null
    }
    const eyes = f.pupilR.length === n && f.pupilL.length === n ? [f.pupilR, f.pupilL] : [f.pupil]
    const based = eyes.map((x) => ({ x, base: baseOf(x) })).filter((e): e is { x: number[]; base: number } => e.base !== null && e.base > 0)
    const skinBase = baseOf(skin)
    const scale = based.length > 0 ? based.reduce((sum, e) => sum + e.base, 0) / based.length : 1
    const out: number[] = []
    for (let k = 0; k < n; k++) {
      const d = f.t[k] - atMs
      if (skinBase !== null && d >= CONFIG.flashMs && Number.isFinite(skin[k]) && skin[k] < (1 - AE_DARK_SHARE) * skinBase) {
        out.push(NaN)
        continue
      }
      if (based.length === 0) {
        out.push(f.pupil[k])
        continue
      }
      let sum = 0
      let seen = 0
      for (const e of based) {
        if (!Number.isFinite(e.x[k])) continue
        sum += e.x[k] / e.base
        seen++
      }
      out.push(seen > 0 ? (sum / seen) * scale : NaN)
    }
    return out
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
    // The face's brightness; frames without a face count as unknown.
    const f = this.frames
    const skin = f.t.map((_, k) => (f.red[k] > 0 ? (f.red[k] + f.green[k] + f.blue[k]) / 3 : NaN))
    const sizes = this.pupilSeriesFor(st.atMs, skin)
    const pupil = pupilPhases(f.t, sizes, st.atMs, CONFIG.flashMs)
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
      pupilCurve: pupil.base === null ? [] : this.pupilCurve(st.atMs, pupil.base, sizes),
      flashStrength: Number.isFinite(strength) ? strength : null,
      eyesWatched: f.t.some((t) => t >= st.atMs - 300 && t <= st.atMs + CONFIG.reactionMaxMs),
    }
  }

  /** The pupil's size from half a second before a flash until it should have widened again, for the screen. */
  private pupilCurve(atMs: number, base: number, pupil: readonly number[]): [number, number][] {
    const { t } = this.frames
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
      if (!CONFIG.cameraPulseEnabled) {
        return {
          reading: {
            present: false,
            bpm: 0,
            snr: 0,
            cv: 0,
            rmssdMs: 0,
            rhythm: 'none',
            wave: [],
            beatTimesMs: [],
            startMs: 0,
            reason: 'Camera pulse disabled',
          },
          beats: null,
        }
      }
      // Try unbridged pre-flash skin pulse first (MAD + Winsorized spectrum already resist minor motion).
      // Only bridge head movements / flashes if the clean pre-flash stretch missed (never overriding 'regular').
      const firstStimulus = this.stimulusTimes[0]?.atMs ?? performance.now()
      const raw = this.pulseWindow(this.startMs, firstStimulus, [], false)
      const rawReading = analysePulse(raw.t, raw.v)
      if (rawReading.present || rawReading.rhythm === 'regular') return { reading: rawReading, beats: null }

      const calm = this.pulseWindow(this.startMs, firstStimulus)
      const reading = analysePulse(calm.t, calm.v, calm.masked)
      if (reading.present || reading.rhythm === 'regular') return { reading, beats: null }

      if (this.stimulusTimes.length > 0) {
        const masks = this.stimulusTimes.map((st): [number, number] => [st.atMs - 50, st.atMs + CONFIG.flashMs + 450])
        const whole = this.pulseWindow(this.startMs, performance.now(), masks)
        const all = analysePulse(whole.t, whole.v, whole.masked)
        if (all.present) return { reading: all, beats: null }
      }
      return { reading: rawReading.snr >= reading.snr ? rawReading : reading, beats: null }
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
      const pulseMeasured = this.pulseEnabled
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const tasks = this.settleTasks()
      const verdict = decide(reading, stimuli, tasks, { level, pulseMeasured })
      this.set({ pulse: pulseMeasured ? reading : null, stimuli, tasks, verdict, axes: verdict.axes })
      this.step(
        'sensors',
        'done',
        pulseMeasured
          ? `heart ${verdict.axes.cardio}, reflex ${verdict.axes.reflex} (${verdict.reactions} of ${stimuli.length})`
          : `reflex ${verdict.axes.reflex} (${verdict.reactions} of ${stimuli.length}), tasks ${tasks.filter((t) => t.done).length}/${tasks.length}`,
      )
      // Counts only: the server decides pass and score from them by the same rule as decide().
      const answer = await this.submit({ challenge: this.challenge, level, evidence: quickEvidence(reading, stimuli, tasks, pulseMeasured) })
      this.finish(answer)
    } catch (e) {
      this.fail(e)
    }
  }

  private async finishStrong(v: DeviceVerdict): Promise<void> {
    if (this.stopped || this.s.deviceVerdict) return
    try {
      cancelAnimationFrame(this.raf)
      if (this.o.device) this.o.device.handlers = {}
      this.set({ phase: 'deciding', message: 'The device has signed its verdict', flash: null, progress: 1 })
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const tasks = this.deviceTasks(v)
      const done = tasks.filter((t) => t.done).length
      // A device before v0.2 sends no id in its verdict; its hello names it.
      const deviceId = v.deviceId || this.o.device?.hello.id || 'unknown'
      // "na" is not "no pulse": the phone never looks for a heartbeat.
      const withoutPulse = v.pass && v.axes?.reflex === 'pass' && v.axes.physical === 'pass'
      const reasons = [
        v.axes?.cardio === 'na'
          ? `Pulse: not measured by this device${withoutPulse ? ' (passed on reflex and the body in the hand)' : ''}`
          : v.bpm > 0
            ? `Device read a pulse: ${Math.round(v.bpm)} beats per minute`
            : 'Device found no pulse',
        `Device saw ${v.reactions} of ${stimuli.length} reactions`,
        `Signed by ${deviceId}`,
      ]
      if (v.axes?.physical === 'pass' && v.axes.notes?.physical) reasons.splice(2, 0, `Body: ${v.axes.notes.physical}`)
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
      // A device before v0.2 reports no axes: they are read off its verdict.
      const axes: AxesSummary = v.axes ?? {
        cardio: v.bpm > 0 ? 'pass' : 'fail',
        reflex: v.reactions >= 2 ? 'pass' : 'fail',
        physical: v.held === true ? 'pass' : v.held === false ? 'fail' : 'na',
        stimulusLocked: v.reactions > 0,
      }
      this.set({
        pulse: this.pulseEnabled ? reading : null,
        stimuli,
        tasks,
        axes,
        deviceVerdict: v,
        verdict: { level: 'strong', pass: v.pass, score: v.score, reactions: v.reactions, axes, reasons },
      })
      this.step('sensors', 'done', `heart ${axes.cardio}, reflex ${axes.reflex}, body ${axes.physical}`)
      this.step('sign', 'done', `${deviceId} signed ${v.pass ? 'pass' : 'fail'} ${v.score}, sig ${shortHash(v.sig, 8)}`)
      // The forge switch plays an attacker who controls the browser: it rewrites the verdict
      // but cannot produce the device's signature for the new one.
      // The resend switch plays one who recorded an earlier accepted verdict: its signature was made
      // over that check's one-time code, so it cannot fit this one.
      const old = this.o.oldVerdict
      const sent = old ? { pass: old.pass, score: old.score } : this.o.forge ? { pass: true, score: 99 } : { pass: v.pass, score: v.score }
      const answer = await this.submit({
        challenge: this.challenge,
        level: 'strong',
        deviceId,
        ...sent,
        sig: old ? old.sig : v.sig,
        ...(v.axes ? { axes: v.axes } : {}),
      })
      this.finish(answer)
    } catch (e) {
      this.fail(e)
    }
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
      const value = data?.[key] ?? data?.challenge?.[key]
      if (typeof value === 'string') fields[key] = value
    }
    const entry: NetEntry = { direction, what: url.split('?')[0], url, body, bytes: new TextEncoder().encode(body).length }
    if (Object.keys(fields).length > 0) entry.fields = fields
    this.set({ net: [...this.s.net, entry] })
  }
}
