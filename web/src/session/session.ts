// One run of the check, from "Start" to the server's answer. Knows nothing about React:
// the screen passes in its sensors and redraws whenever onChange fires.
import { API_BASE } from '../api'
import { CONFIG } from '../signal/config'
import { analysePulse, heartRateBetween, type PulseReading } from '../signal/peaks'
import { blinkOnsets, gazeShift, latencyAfter, type Side } from '../signal/reactions'
import { skinPulse } from '../signal/skin'
import { judgeTask, pickTasks, TASK_KINDS, type TaskKind, type TaskResult } from '../signal/tasks'
import { decide, type StimulusEvidence, type Verdict } from '../signal/verdict'
import type { DeviceVerdict, PulseDevice } from '../sensors/device'
import type { FaceTracker } from '../sensors/face'
import { ClockMap, Series } from '../sensors/series'

export type Level = 'quick' | 'strong'
export type Contestant = 'human' | 'fake' | 'replay'
export type PulseSourceKind = 'face' | 'phone' | 'device'
export type Phase = 'idle' | 'starting' | 'running' | 'deciding' | 'done' | 'error'

export interface NetEntry {
  direction: 'sent' | 'received'
  what: string
  body: string
  bytes: number
}

export interface ServerAnswer {
  ok: boolean
  error?: string
  token?: string
}

export interface Snapshot {
  phase: Phase
  message: string
  /** 0 to 1 through the run. */
  progress: number
  faceFound: boolean
  /** Whether a finger is on the device's pulse sensor; null when the device cannot tell. */
  fingerOn: boolean | null
  framesAnalysed: number
  pulse: PulseReading | null
  stimuli: StimulusEvidence[]
  /** The instruction on screen now, if any. */
  task: ActiveTask | null
  /** Instructions already judged, in order. */
  tasks: TaskResult[]
  /** How many instructions this run will give. */
  taskTotal: number
  flash: Side | null
  verdict: Verdict | null
  /** Strong level: what the device signed, before anything in the browser touched it. */
  deviceVerdict: DeviceVerdict | null
  server: ServerAnswer | null
  net: NetEntry[]
}

export interface ActiveTask {
  kind: TaskKind
  index: number
  atMs: number
  untilMs: number
}

/** A recorded run, replayed by the "replay" attacker. Times are ms from the start of that run. */
export interface ReplayData {
  durationMs: number
  source: PulseSourceKind
  frames: {
    t: number[]
    blink: number[]
    gazeX: number[]
    red: number[]
    green: number[]
    blue: number[]
    /** Head pose; missing in recordings made before face tasks existed. */
    yaw?: number[]
    pitch?: number[]
    roll?: number[]
  }
  pulse: { t: number[]; v: number[] }
}

export interface SessionOptions {
  level: Level
  contestant: Contestant
  pulseSource: PulseSourceKind
  video: HTMLVideoElement
  tracker: FaceTracker
  /** Filled by the phone link when pulseSource is 'phone'. */
  phoneSeries: Series | null
  device: PulseDevice | null
  /** Strong level demo: edit the device's verdict in the browser before sending it. */
  forge: boolean
  replay: ReplayData | null
  onChange(s: Snapshot): void
}

/** A strong check ends by itself when the device has not signed a verdict by then. */
const DEVICE_TIMEOUT_MS = 60_000
/** About how long the device takes to sign, for the progress ring only. */
const STRONG_EXPECTED_MS = 17_000

export const IDLE: Snapshot = {
  phase: 'idle',
  message: '',
  progress: 0,
  faceFound: false,
  fingerOn: null,
  framesAnalysed: 0,
  pulse: null,
  stimuli: [],
  task: null,
  tasks: [],
  taskTotal: 0,
  flash: null,
  verdict: null,
  deviceVerdict: null,
  server: null,
  net: [],
}

function randomBetween(min: number, max: number): number {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
  return min + r * (max - min)
}

export class CheckSession {
  private s: Snapshot = { ...IDLE, net: [], stimuli: [], tasks: [] }
  private frames = {
    t: [] as number[],
    blink: [] as number[],
    gazeX: [] as number[],
    red: [] as number[],
    green: [] as number[],
    blue: [] as number[],
    yaw: [] as number[],
    pitch: [] as number[],
    roll: [] as number[],
  }
  private taskPlan: { kind: TaskKind; offsetMs: number }[] = []
  private nextTask = 0
  private judged: TaskResult[] = []
  private deviceTaskKinds = new Map<number, TaskKind>()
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
  private fingerNow: boolean | null = null
  private deviceDeadline = Infinity
  private raf = 0
  private stopped = false
  private audio: AudioContext | null = null
  private challenge: { nonce: string; exp: number; mac: string } | null = null
  private readonly o: SessionOptions

  constructor(options: SessionOptions) {
    this.o = options
  }

  get snapshot(): Snapshot {
    return this.s
  }

  private set(patch: Partial<Snapshot>): void {
    this.s = { ...this.s, ...patch }
    this.o.onChange(this.s)
  }

  private get pulseSeries(): Series {
    // A replay brings its own recorded pulse; a phone still paired with the screen must not lend it one.
    if (this.o.replay) return this.ownPulse
    return this.o.pulseSource === 'phone' && this.o.phoneSeries ? this.o.phoneSeries : this.ownPulse
  }

  /** Strong level with a device that gives and judges the face tasks itself (the Raspberry Pi). */
  private get deviceGivesTasks(): boolean {
    return this.o.level === 'strong' && !!this.o.device?.hello.tasks
  }

  /** Must be called from a click, so the browser lets the page make sound. */
  async start(): Promise<void> {
    try {
      this.audio = new AudioContext()
      this.set({ phase: 'starting', message: 'Asking the server for a challenge' })
      this.challenge = await this.call('GET', '/api/challenge')
      if (!this.challenge?.nonce) throw new Error('The server gave no challenge')
      this.set({ message: 'Loading the face tracker' })
      await this.o.tracker.init()
      if (this.stopped) return

      this.startMs = performance.now()
      // When the device gives the tasks, the browser plans none and only shows what the device sends.
      if (!this.deviceGivesTasks) this.planTasks()
      const taskTotal = this.deviceGivesTasks ? CONFIG.taskCount : this.taskPlan.length
      if (this.o.level === 'strong') this.startDevice()
      else this.planStimuli()
      this.set({ phase: 'running', message: 'Reading your pulse', taskTotal })
      this.raf = requestAnimationFrame(this.loop)
    } catch (e) {
      this.fail(e)
    }
  }

  stop(): void {
    this.stopped = true
    cancelAnimationFrame(this.raf)
    if (this.audio && this.audio.state !== 'closed') void this.audio.close().catch(() => {})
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
    this.set({ phase: 'error', message: e instanceof Error ? e.message : String(e), flash: null })
  }

  /** The instructions and their moments. Both levels give them; the screen shows each in turn. */
  private planTasks(): void {
    const kinds = pickTasks(CONFIG.taskCount, () => randomBetween(0, 1))
    this.taskPlan = kinds.map((kind, i) => ({ kind, offsetMs: CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs) }))
  }

  /** Quick level: the surprise lands at a random moment after the last instruction. */
  private planStimuli(): void {
    const last = this.taskPlan[this.taskPlan.length - 1]
    const tasksEnd = last ? last.offsetMs + CONFIG.taskWindowMs : CONFIG.baselineMs
    let at = tasksEnd + randomBetween(CONFIG.flashAfterTasksMinMs, CONFIG.flashAfterTasksMaxMs)
    for (let i = 0; i < CONFIG.stimulusCount; i++) {
      this.plan.push({ offsetMs: at, side: randomBetween(0, 1) < 0.5 ? 'L' : 'R' })
      at += randomBetween(CONFIG.stimulusGapMinMs, CONFIG.stimulusGapMaxMs)
    }
    this.endMs = this.startMs + this.plan[this.plan.length - 1].offsetMs + CONFIG.tailMs
  }

  private startDevice(): void {
    const device = this.o.device
    if (!device) throw new Error('No Pulse device is connected')
    device.handlers = {
      onSample: (deviceMs, pulse, _motion, finger) => {
        if (this.o.pulseSource === 'device') this.ownPulse.push(this.deviceClock.toLocal(deviceMs, performance.now()), pulse)
        if (finger !== undefined) this.fingerNow = finger
      },
      // The device picks the moment and the side; the screen only obeys.
      onStimulus: (_i, side) => this.fire(side),
      onReaction: (i, ms) => this.deviceReactions.set(i, ms),
      onTask: (i, kind, windowMs) => {
        const now = performance.now()
        const total = Math.max(this.s.taskTotal, i + 1)
        this.deviceTaskKinds.set(i, kind)
        this.set({ task: { kind, index: i, atMs: now, untilMs: now + windowMs }, taskTotal: total, message: 'Follow the instruction' })
      },
      onTaskDone: (i, done, ms, detail) => {
        const kind = this.s.task?.index === i ? this.s.task.kind : this.deviceTaskKinds.get(i)
        if (!kind) return
        const atMs = this.s.task?.index === i ? this.s.task.atMs : 0
        this.judged[i] = { kind, atMs, done, latencyMs: ms, detail: detail || (done ? 'followed' : 'not followed') }
        this.set({ task: this.s.task?.index === i ? null : this.s.task, tasks: this.judged.filter(Boolean) })
      },
      onVerdict: (v) => void this.finishStrong(v),
      onLost: () => this.fail(new Error('The Pulse device was unplugged')),
    }
    device.start(this.challenge!.nonce, CONFIG.stimulusCount)
    this.deviceDeadline = this.startMs + DEVICE_TIMEOUT_MS
  }

  private fire(side: Side): void {
    const now = performance.now()
    this.stimulusTimes.push({ atMs: now, side, settled: false })
    this.flashUntil = now + CONFIG.flashMs
    this.beep()
    this.set({
      flash: side,
      message: 'Keep looking at the screen',
      stimuli: [...this.s.stimuli, this.emptyEvidence(now, side)],
    })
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
    return { atMs, side, blinkMs: null, gazeMs: null, gazeToward: false, deviceMs: null, heartRateDelta: null }
  }

  private loop = (): void => {
    if (this.stopped) return
    const now = performance.now()
    const elapsed = now - this.startMs

    if (this.o.replay) this.feedReplay(elapsed)
    else {
      const frame = this.o.tracker.read(this.o.video, now)
      if (frame) {
        if (frame.found) {
          this.frames.t.push(frame.t)
          this.frames.blink.push(frame.blink)
          this.frames.gazeX.push(frame.gazeX)
          this.frames.red.push(frame.red)
          this.frames.green.push(frame.green)
          this.frames.blue.push(frame.blue)
          this.frames.yaw.push(frame.yaw)
          this.frames.pitch.push(frame.pitch)
          this.frames.roll.push(frame.roll)
        }
        this.frameCount++
        if (frame.found !== this.s.faceFound) this.set({ faceFound: frame.found })
      }
    }

    this.runTasks(now, elapsed)

    if (this.o.level === 'quick' && this.nextPlanned < this.plan.length && elapsed >= this.plan[this.nextPlanned].offsetMs) {
      this.fire(this.plan[this.nextPlanned++].side)
    }
    if (this.s.flash && now >= this.flashUntil) this.set({ flash: null })

    // Settle each stimulus once its reaction window has closed.
    for (let i = 0; i < this.stimulusTimes.length; i++) {
      const st = this.stimulusTimes[i]
      if (!st.settled && now > st.atMs + CONFIG.reactionMaxMs + 150) {
        st.settled = true
        const stimuli = [...this.s.stimuli]
        stimuli[i] = this.evidenceFor(i, null)
        this.set({ stimuli })
      }
    }

    if (now - this.lastPulseAt > 400) {
      this.lastPulseAt = now
      const w = this.pulseWindow(now - CONFIG.pulseWindowMs, now)
      const total = this.o.level === 'quick' ? this.endMs - this.startMs : STRONG_EXPECTED_MS
      this.set({ pulse: analysePulse(w.t, w.v), progress: Math.min(1, elapsed / total), framesAnalysed: this.frameCount, fingerOn: this.fingerNow })
    }

    if (this.o.level === 'quick' && now >= this.endMs) {
      void this.finishQuick()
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
      this.frames.gazeX.push(r.frames.gazeX[i])
      this.frames.red.push(r.frames.red[i])
      this.frames.green.push(r.frames.green[i])
      this.frames.blue.push(r.frames.blue[i])
      this.frames.yaw.push(r.frames.yaw?.[i] ?? 0)
      this.frames.pitch.push(r.frames.pitch?.[i] ?? 0)
      this.frames.roll.push(r.frames.roll?.[i] ?? 0)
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
    }
    if (!this.s.task && this.nextTask < this.taskPlan.length && elapsed >= this.taskPlan[this.nextTask].offsetMs) {
      const { kind } = this.taskPlan[this.nextTask]
      const task: ActiveTask = { kind, index: this.nextTask, atMs: now, untilMs: now + CONFIG.taskWindowMs }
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
    const gaze = gazeShift(this.frames.t, this.frames.gazeX, st.atMs, st.side)
    let heartRateDelta: number | null = null
    if (beats) {
      const before = heartRateBetween(beats, st.atMs - CONFIG.heartRateWindowMs, st.atMs)
      const after = heartRateBetween(beats, st.atMs + 500, st.atMs + 500 + CONFIG.heartRateWindowMs)
      if (before !== null && after !== null) heartRateDelta = after - before
    }
    return {
      atMs: st.atMs,
      side: st.side,
      blinkMs: latencyAfter(blinkOnsets(this.frames.t, this.frames.blink), st.atMs),
      gazeMs: gaze.latencyMs,
      gazeToward: gaze.toward,
      deviceMs: this.deviceReactions.get(i) ?? null,
      heartRateDelta,
    }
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

  private async finishQuick(): Promise<void> {
    try {
      this.set({ phase: 'deciding', message: 'Deciding', flash: null, progress: 1 })
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const tasks = this.settleTasks()
      const verdict = decide(reading, stimuli, tasks)
      this.set({ pulse: reading, stimuli, tasks, verdict })
      const answer: ServerAnswer = await this.call('POST', '/api/verify', {
        challenge: this.challenge,
        level: 'quick',
        pass: verdict.pass,
        score: verdict.score,
      })
      this.finish(answer)
    } catch (e) {
      this.fail(e)
    }
  }

  private async finishStrong(v: DeviceVerdict): Promise<void> {
    try {
      cancelAnimationFrame(this.raf)
      this.set({ phase: 'deciding', message: 'The device has signed its verdict', flash: null, progress: 1 })
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const tasks = this.deviceTasks(v)
      const done = tasks.filter((t) => t.done).length
      const reasons = [
        v.bpm > 0 ? `Device read a pulse: ${Math.round(v.bpm)} beats per minute` : 'Device found no pulse',
        `Device saw ${v.reactions} of ${stimuli.length} reactions`,
        `Signed by ${this.o.device?.hello.id ?? 'the device'}`,
      ]
      if (this.deviceGivesTasks) {
        // The device judged them, and its signed pass and score include them.
        if (tasks.length > 0) reasons.splice(2, 0, `Device saw ${done} of ${tasks.length} instructions followed`)
      } else if (tasks.length > 0) {
        // A device without a camera gives no tasks: they are checked here and are not part of the signature.
        reasons.push(`Followed ${done} of ${tasks.length} instructions (checked on this laptop, not signed)`)
      }
      if (v.bpm2 !== undefined) {
        reasons.splice(
          1,
          0,
          v.bpm2 > 0
            ? `Infrared pulse on a second finger: ${v.bpm2} beats per minute, ${v.agree ? 'the same heart' : 'which does not match'}`
            : 'No infrared pulse found on the second sensor',
        )
      }
      if (v.knock !== undefined) {
        reasons.push(
          v.knock > 0
            ? `Knock test: the plate shook at ${v.knock} mg and ${v.ring}% of that was left shortly after (measured, not judged yet)`
            : 'Knock test: no knock was measured',
        )
      }
      if (v.finger === false) reasons.unshift('The finger left the sensor during the check, so the pulse does not count')
      this.set({
        pulse: reading,
        stimuli,
        tasks,
        deviceVerdict: v,
        verdict: { pass: v.pass, score: v.score, reactions: v.reactions, reasons },
      })
      // The forge switch plays an attacker who controls the browser: it rewrites the verdict
      // but cannot produce the device's signature for the new one.
      const sent = this.o.forge ? { pass: true, score: 99 } : { pass: v.pass, score: v.score }
      const answer: ServerAnswer = await this.call('POST', '/api/verify', {
        challenge: this.challenge,
        level: 'strong',
        ...sent,
        sig: v.sig,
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

  private finish(answer: ServerAnswer): void {
    this.stop()
    this.set({ phase: 'done', message: '', server: answer, framesAnalysed: this.frameCount })
  }

  /** Every request the check makes goes through here, so the data panel shows all of them. */
  private async call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<any> {
    const text = body === undefined ? '' : JSON.stringify(body)
    if (method === 'POST') this.log('sent', url, text)
    const response = await fetch(API_BASE + url, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' ? text : undefined,
    })
    const answer = await response.text()
    this.log('received', url, answer)
    try {
      return JSON.parse(answer)
    } catch {
      throw new Error(`The server at ${url} did not answer (${response.status})`)
    }
  }

  private log(direction: NetEntry['direction'], what: string, body: string): void {
    this.set({ net: [...this.s.net, { direction, what, body, bytes: new TextEncoder().encode(body).length }] })
  }
}
