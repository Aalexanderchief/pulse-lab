// One run of the check, from "Start" to the server's answer. Knows nothing about React:
// the screen passes in its sensors and redraws whenever onChange fires.
import { API_BASE } from '../api'
import type { Challenge } from '../../server/protocol'
import { COFFEE_RAW, MERIDIAN_WIRE_RAW, sha256Hex, shortHash } from '../lib/ctx'
import { CONFIG, LEVELS } from '../signal/config'
import { analysePulse, heartRateBetween, type PulseReading } from '../signal/peaks'
import { blinkOnsets, gazeShift, latencyAfter, type Side } from '../signal/reactions'
import { skinPulse } from '../signal/skin'
import { decide, type AxesSummary, type StimulusEvidence } from '../signal/verdict'
import type { DeviceHello, DeviceVerdict } from '../sensors/device-types'
import type { FaceFrame } from '../sensors/face'
import { ClockMap, Series } from '../sensors/series'
import {
  IDLE,
  initialPipeline,
  type NetEntry,
  type PipelineStage,
  type PipelineStep,
  type ReplayData,
  type ServerAnswer,
  type SessionOptions,
  type Snapshot,
} from './types'

export { IDLE, initialPipeline } from './types'
export type {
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
  Snapshot,
} from './types'

/** A strong check ends by itself when the device has not signed a verdict by then. */
const DEVICE_TIMEOUT_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000
/** With less than this buffered before Start, the baseline is lengthened so the pulse can still be read. */
const WARM_ENOUGH_MS = 3_000
const COLD_BASELINE_MS = 7_000
/** A longer hole than this in the warm-up frames (face gone, tab hidden) starts the buffer again. */
const WARMUP_GAP_MS = 1_500

/** A recording format this browser can write, or undefined to let MediaRecorder choose. */
export function recorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return undefined
  return ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find((t) =>
    MediaRecorder.isTypeSupported(t),
  )
}

/** The Native Android OS-Enclave: a phone held in the hand, with no heart-rate sensor. */
export function isAndroidEnclave(hello: DeviceHello): boolean {
  return hello.fw?.startsWith('android-') === true
}

function randomBetween(min: number, max: number): number {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
  return min + r * (max - min)
}

export class CheckSession {
  private s: Snapshot = { ...IDLE, net: [], stimuli: [] }
  private frames = {
    t: [] as number[],
    blink: [] as number[],
    gazeX: [] as number[],
    red: [] as number[],
    green: [] as number[],
    blue: [] as number[],
  }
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
  private warmRaf = 0
  private started = false
  /** The check's own loop has taken over from the warm-up. */
  private measuring = false
  /** The loop and sensors are finished with. */
  private stopped = false
  /** The caller gave up on this run: nothing more is reported or sent. */
  private cancelled = false
  private stoppedAtMs: number | null = null
  private audio: AudioContext | null = null
  private challenge: Challenge | null = null
  private readonly o: SessionOptions

  constructor(options: SessionOptions) {
    this.o = options
    this.s = { ...IDLE, level: options.level, pipeline: initialPipeline(), net: [], stimuli: [] }
  }

  get snapshot(): Snapshot {
    return this.s
  }

  private set(patch: Partial<Snapshot>): void {
    if (this.cancelled) return
    this.s = { ...this.s, ...patch }
    this.o.onChange(this.s)
  }

  private step(stage: PipelineStage, status: PipelineStep['status'], detail?: string): void {
    this.set({
      pipeline: this.s.pipeline.map((p) => (p.stage === stage ? { ...p, status, detail: detail ?? p.detail } : p)),
    })
  }

  private get pulseSeries(): Series {
    // A replayed recording is always played into our own series, whatever sensor first recorded it.
    if (this.o.replay) return this.ownPulse
    return this.o.pulseSource === 'phone' && this.o.phoneSeries ? this.o.phoneSeries : this.ownPulse
  }

  private get source() {
    return this.o.replay?.source ?? this.o.pulseSource
  }

  /** A device with its own camera or an Android OS-Enclave runs self-contained, so the browser's face tracker stays off. */
  private get usesTracker(): boolean {
    return !(this.o.level === 'strong' && (this.o.device?.hello.camera || this.onPhoneEnclave))
  }

  /** True when the check happens on a phone in the hand, so the prompts speak about the phone. */
  private get onPhoneEnclave(): boolean {
    return this.o.level === 'strong' && !!this.o.device && isAndroidEnclave(this.o.device.hello)
  }

  /**
   * Optional, before start(): watches the camera so a pulse is already buffered when the check
   * begins. start() and stop() end it.
   */
  async warmup(): Promise<void> {
    if (this.measuring || this.stopped || this.warmRaf || this.o.replay || !this.usesTracker) return
    await this.o.tracker.init()
    if (this.measuring || this.stopped || this.warmRaf) return
    let lastAt = 0
    const tick = () => {
      const now = performance.now()
      const frame = this.o.tracker.read(this.o.video, now)
      if (frame) {
        this.pushWarmupFrame(frame)
        if (frame.found !== this.s.faceFound) this.set({ faceFound: frame.found })
      }
      if (now - lastAt > 400) {
        lastAt = now
        const w = this.pulseWindow(now - CONFIG.pulseWindowMs, now)
        this.set({ pulse: analysePulse(w.t, w.v) })
      }
      this.warmRaf = requestAnimationFrame(tick)
    }
    this.warmRaf = requestAnimationFrame(tick)
  }

  /** Adds one face frame to the rolling buffer; ignored once the check's own loop is running. */
  pushWarmupFrame(frame: FaceFrame): void {
    if (this.measuring || this.stopped || !frame.found) return
    const f = this.frames
    if (f.t.length > 0 && frame.t - f.t[f.t.length - 1] > WARMUP_GAP_MS) this.dropFrames(f.t.length)
    this.addFrame(frame)
    let old = 0
    while (old < f.t.length && f.t[old] < frame.t - CONFIG.pulseWindowMs) old++
    if (old > 0) this.dropFrames(old)
  }

  private addFrame(frame: Omit<FaceFrame, 'found'>): void {
    this.frames.t.push(frame.t)
    this.frames.blink.push(frame.blink)
    this.frames.gazeX.push(frame.gazeX)
    this.frames.red.push(frame.red)
    this.frames.green.push(frame.green)
    this.frames.blue.push(frame.blue)
  }

  private dropFrames(count: number): void {
    for (const column of Object.values(this.frames)) column.splice(0, count)
  }

  /** Must be called from a click, so the browser lets the page make sound. */
  async start(): Promise<void> {
    if (this.started || this.cancelled) return
    this.started = true
    try {
      this.audio = new AudioContext()
      void this.audio.resume().catch(() => {})
      this.set({ phase: 'starting', message: 'Asking the server for a challenge' })
      await this.requestChallenge()
      if (this.usesTracker) {
        this.set({ message: 'Loading the face tracker' })
        try {
          await this.o.tracker.init()
        } catch (e) {
          // In a strong check the device judges; the browser's own view is only extra.
          if (this.o.level !== 'strong') throw e
        }
      }
      if (this.stopped) return

      this.startMs = performance.now()
      this.step('sensors', 'active', this.o.level === 'strong' ? 'device is measuring' : 'camera and pulse, analysed here')
      if (this.o.level === 'strong') this.startDevice()
      else {
        this.step('sign', 'skipped', 'no enclave: aggregate evidence only')
        this.planStimuli()
      }
      this.set({
        phase: 'baseline',
        message:
          this.o.level === 'fast' ? 'Watch the screen' : this.onPhoneEnclave ? 'Hold the phone still in your hand.' : 'Hold still. Reading your pulse.',
      })
      // Only now: the warm-up keeps filling the buffer while the challenge and tracker load.
      cancelAnimationFrame(this.warmRaf)
      this.measuring = true
      this.raf = requestAnimationFrame(this.loop)
    } catch (e) {
      this.fail(e)
    }
  }

  private async requestChallenge(): Promise<void> {
    this.step('challenge', 'active', 'requesting')
    // The wrong-context attacker gets a challenge for a EUR 5 coffee and presents it for the wire.
    const ctx = this.o.wrongContext ? await sha256Hex(COFFEE_RAW) : this.o.ctx
    const { body } = await this.call('/api/challenge', { siteKey: this.o.siteKey, ctx })
    if (!body?.nonce) {
      this.step('challenge', 'fail', body?.error ?? 'no challenge')
      throw new Error('The server gave no challenge')
    }
    this.challenge = body as Challenge
    this.set({ challenge: this.challenge })
    this.step(
      'challenge',
      'done',
      `nonce ${shortHash(this.challenge.nonce, 8)}, iat ${this.challenge.iat}, ctx ${shortHash(this.challenge.ctx, 8)}`,
    )
  }

  stop(): void {
    this.cancelled = true
    this.halt()
  }

  private halt(): void {
    if (this.started) this.stoppedAtMs ??= performance.now()
    this.stopped = true
    cancelAnimationFrame(this.raf)
    cancelAnimationFrame(this.warmRaf)
    if (this.audio && this.audio.state !== 'closed') void this.audio.close().catch(() => {})
    if (this.o.device) this.o.device.handlers = {}
  }

  /** The run as a file the replay attacker can play back. Warm-up samples have negative times. */
  exportReplay(): ReplayData {
    const endMs = this.stoppedAtMs ?? performance.now()
    const rel = (t: number[]) => t.map((x) => Math.round(x - this.startMs))
    const pulse = this.pulseSeries.between(this.startMs - CONFIG.pulseWindowMs, endMs)
    const f = this.frames
    return {
      durationMs: Math.round(endMs - this.startMs),
      source: this.source,
      frames: {
        t: rel(f.t),
        blink: [...f.blink],
        gazeX: [...f.gazeX],
        red: [...f.red],
        green: [...f.green],
        blue: [...f.blue],
      },
      pulse: { t: rel(pulse.t), v: pulse.v },
    }
  }

  private fail(e: unknown): void {
    this.halt()
    const message = e instanceof Error ? e.message : String(e)
    this.set({
      phase: 'error',
      message,
      flash: null,
      pipeline: this.s.pipeline.map((p) => (p.status === 'active' ? { ...p, status: 'fail', detail: message } : p)),
    })
  }

  /** How much pulse signal was already buffered when the check began. */
  private warmSpanMs(): number {
    const t = this.source === 'face' ? this.frames.t : this.pulseSeries.t
    const recent = t.filter((x) => x <= this.startMs && x >= this.startMs - CONFIG.pulseWindowMs)
    if (recent.length < 2 || this.startMs - recent[recent.length - 1] > WARMUP_GAP_MS) return 0
    return recent[recent.length - 1] - recent[0]
  }

  private planStimuli(): void {
    const timing = LEVELS[this.o.level]
    let at =
      timing.baselineMs === 0
        ? randomBetween(...timing.firstStimulusMs)
        : this.warmSpanMs() >= WARM_ENOUGH_MS
          ? timing.baselineMs
          : COLD_BASELINE_MS
    for (let i = 0; i < timing.stimulusCount; i++) {
      this.plan.push({ offsetMs: at, side: randomBetween(0, 1) < 0.5 ? 'L' : 'R' })
      if (i < timing.stimulusCount - 1) at += randomBetween(...timing.gapMs)
    }
    this.endMs = this.startMs + at + this.afterLastStimulusMs()
  }

  /** The tail, lengthened when needed so the last reaction window is never cut short. */
  private afterLastStimulusMs(): number {
    const { tailMs, reactionMaxMs } = LEVELS[this.o.level]
    return tailMs >= reactionMaxMs + 150 ? tailMs : reactionMaxMs + tailMs
  }

  private startDevice(): void {
    const device = this.o.device
    if (!device) throw new Error('No Pulse device is connected')
    device.handlers = {
      onSample: (deviceMs, pulse, _motion, finger) => {
        if (this.o.pulseSource === 'device' && !this.o.replay) {
          this.ownPulse.push(this.deviceClock.toLocal(deviceMs, performance.now()), pulse)
        }
        if (finger !== undefined) this.fingerNow = finger
      },
      // The device picks the moment and the side; the screen only obeys.
      onStimulus: (_i, side) => this.fire(side),
      onReaction: (i, ms) => this.deviceReactions.set(i, ms),
      onAxes: (axes) => this.set({ axes }),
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

  private fire(side: Side): void {
    const now = performance.now()
    this.stimulusTimes.push({ atMs: now, side, settled: false })
    this.flashUntil = now + CONFIG.flashMs
    this.beep()
    const count = this.stimulusTimes.length
    this.step('sensors', 'active', `stimulus ${count} of ${LEVELS[this.o.level].stimulusCount}`)
    this.set({
      phase: 'stimuli',
      flash: side,
      message: this.onPhoneEnclave ? 'Keep holding the phone' : 'Keep looking at the screen',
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
    else if (this.usesTracker) {
      const frame = this.o.tracker.read(this.o.video, now)
      if (frame) {
        if (frame.found) this.addFrame(frame)
        this.frameCount++
        if (frame.found !== this.s.faceFound) this.set({ faceFound: frame.found })
      }
    }

    if (this.o.level !== 'strong' && this.nextPlanned < this.plan.length && elapsed >= this.plan[this.nextPlanned].offsetMs) {
      this.fire(this.plan[this.nextPlanned++].side)
      // A stimulus fired late (busy or hidden tab) still gets its whole reaction window.
      if (this.nextPlanned === this.plan.length) this.endMs = Math.max(this.endMs, now + this.afterLastStimulusMs())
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
      const total = this.o.level === 'strong' ? 11_000 : this.endMs - this.startMs
      this.set({ pulse: analysePulse(w.t, w.v), progress: Math.min(1, elapsed / total), framesAnalysed: this.frameCount, fingerOn: this.fingerNow })
    }

    if (this.o.level !== 'strong' && this.nextPlanned === this.plan.length && now >= this.endMs) {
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
      // The recording's warm-up (negative times) is played once; again it would overlap the last loop.
      this.replayIndex = Math.max(0, r.frames.t.findIndex((t) => t >= 0))
      this.replayPulseIndex = Math.max(0, r.pulse.t.findIndex((t) => t >= 0))
    }
    const at = elapsed - loops * r.durationMs
    const base = this.startMs + loops * r.durationMs
    for (; this.replayIndex < r.frames.t.length && r.frames.t[this.replayIndex] <= at; this.replayIndex++) {
      const i = this.replayIndex
      const { blink, gazeX, red, green, blue } = r.frames
      this.addFrame({ t: base + r.frames.t[i], blink: blink[i], gazeX: gazeX[i], red: red[i], green: green[i], blue: blue[i] })
      this.frameCount++
    }
    for (; this.replayPulseIndex < r.pulse.t.length && r.pulse.t[this.replayPulseIndex] <= at; this.replayPulseIndex++) {
      this.ownPulse.push(base + r.pulse.t[this.replayPulseIndex], r.pulse.v[this.replayPulseIndex])
    }
    if (!this.s.faceFound) this.set({ faceFound: true })
  }

  /** The pulse signal between two moments: the face's colours combined, or the sensor's samples. */
  private pulseWindow(fromMs: number, toMs: number): { t: number[]; v: number[] } {
    if (this.source !== 'face') return this.pulseSeries.between(fromMs, toMs)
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
    if (this.source === 'face') {
      // The screen flash lights the face and disturbs this signal, so only the calm
      // stretch before the first stimulus counts, and heart-rate changes are not read.
      const firstStimulus = this.stimulusTimes[0]?.atMs ?? performance.now()
      const calm = this.pulseWindow(firstStimulus - CONFIG.pulseWindowMs, firstStimulus)
      return { reading: analysePulse(calm.t, calm.v), beats: null }
    }
    const recent = series.last(CONFIG.pulseWindowMs)
    const whole = series.between(this.startMs - CONFIG.heartRateWindowMs, Infinity)
    const reading = analysePulse(recent.t, recent.v)
    // Without a real pulse the "beats" are noise, so no heart-rate change is reported.
    return { reading, beats: reading.present ? analysePulse(whole.t, whole.v).beatTimesMs : null }
  }

  /** Fast and quick checks: the browser measures, the server recomputes the verdict. */
  private async finishLocal(): Promise<void> {
    try {
      cancelAnimationFrame(this.raf)
      this.set({ phase: 'deciding', message: 'Deciding', flash: null, progress: 1 })
      const { reading, beats } = this.finalPulse()
      const stimuli = this.stimulusTimes.map((_, i) => this.evidenceFor(i, beats))
      const level = this.o.level === 'fast' ? 'fast' : 'quick'
      const verdict = decide(reading, stimuli, { level })
      this.set({ pulse: reading, stimuli, verdict, axes: verdict.axes })
      this.step('sensors', 'done', `cardio ${verdict.axes.cardio}, reflex ${verdict.axes.reflex} (${verdict.reactions}/${stimuli.length})`)
      const beating =
        reading.present ||
        (reading.rhythm === 'regular' && reading.bpm >= CONFIG.minBpm && reading.bpm <= CONFIG.maxBpm)
      const deltas = stimuli.flatMap((st) => (st.heartRateDelta === null ? [] : [st.heartRateDelta]))
      const answer = await this.submit({
        challenge: this.challenge,
        level,
        evidence: {
          bpm: beating ? reading.bpm : null,
          pulsePresent: beating,
          rhythm: reading.rhythm,
          hrDelta: deltas.length ? Math.max(-100, Math.min(100, Math.max(...deltas))) : null,
          reactions: verdict.reactions,
          stimulusCount: stimuli.length,
          axes: verdict.axes,
        },
      })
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
      const deviceId = v.deviceId || this.o.device?.hello.id || 'unknown'
      // "na" is not "no pulse": the enclave never claimed to look for a heartbeat.
      const passedWithoutCardio = v.pass && v.axes?.reflex === 'pass' && v.axes.physical === 'pass'
      const cardioReason =
        v.axes?.cardio === 'na'
          ? `Cardiovascular: not measured by this enclave${passedWithoutCardio ? ' (passed via Reflex + Physicality quorum)' : ''}`
          : v.bpm > 0
            ? `Device read a pulse: ${Math.round(v.bpm)} beats per minute`
            : 'Device found no pulse'
      const reasons = [
        cardioReason,
        `Device saw ${v.reactions} of ${stimuli.length} reactions`,
        `Signed by ${deviceId}`,
      ]
      if (v.bpm2 !== undefined) {
        reasons.splice(
          1,
          0,
          v.bpm2 > 0
            ? `Infrared pulse on a second finger: ${v.bpm2} beats per minute, ${v.agree ? 'the same heart' : 'which does not match'}`
            : 'No infrared pulse found on the second sensor',
        )
      }
      if (v.finger === false) reasons.unshift('The finger left the sensor during the check, so the pulse does not count')
      const axes: AxesSummary = v.axes ?? {
        cardio: v.bpm > 0 ? 'pass' : 'fail',
        reflex: v.reactions >= CONFIG.minReactions ? 'pass' : 'fail',
        physical: 'na',
        stimulusLocked: v.reactions >= CONFIG.minReactions,
      }
      this.set({
        pulse: reading,
        stimuli,
        axes,
        deviceVerdict: v,
        verdict: { level: 'strong', pass: v.pass, score: v.score, reactions: v.reactions, axes, reasons },
      })
      this.step('sensors', 'done', `cardio ${axes.cardio}, reflex ${axes.reflex}, physical ${axes.physical}`)
      this.step('sign', 'done', `${deviceId} signed ${v.pass ? 'pass' : 'fail'} ${v.score}, sig ${shortHash(v.sig, 8)}`)
      // The forge switch plays an attacker who controls the browser: it rewrites the verdict
      // but cannot produce the device's signature for the new one.
      const sent = this.o.forge ? { pass: true, score: 99 } : { pass: v.pass, score: v.score }
      const answer = await this.submit({
        challenge: this.challenge,
        level: 'strong',
        deviceId,
        ...sent,
        axes,
        sig: v.sig,
      })
      this.finish(answer)
    } catch (e) {
      this.fail(e)
    }
  }

  /** Sends the result to the server, then shows what a relying party would make of the token. */
  private async submit(body: unknown): Promise<ServerAnswer> {
    if (this.cancelled) return { ok: false, error: 'cancelled' }
    this.step('verify', 'active', 'checking challenge, timing and signature')
    const answer = (await this.call('/api/verify', body)).body as ServerAnswer
    if (!answer?.ok || !answer.token) {
      this.step('verify', 'fail', answer?.error ?? 'rejected')
      this.step('siteverify', 'skipped', 'no token')
      return answer
    }
    this.step('verify', 'done', 'token issued')
    await this.relyingParty(answer.token)
    return answer
  }

  private async relyingParty(token: string): Promise<void> {
    if (this.cancelled) return
    this.step('siteverify', 'active', 'checking token, site and context')
    try {
      // The action the site is about to approve, which is not what a swapped challenge was bound to.
      const expectedCtx = this.o.ctx || (this.o.wrongContext ? await sha256Hex(MERIDIAN_WIRE_RAW) : '')
      const { body } = await this.call('/api/siteverify', {
        token,
        expectedSiteKey: this.o.siteKey,
        expectedCtx,
      })
      if (!body?.success) this.step('siteverify', 'fail', body?.error ?? 'rejected')
      else if (!body.human) this.step('siteverify', 'fail', 'valid token, verdict: not human')
      else this.step('siteverify', 'done', 'human, site and context match')
    } catch {
      // The check itself is over; the site will ask again with its own request.
      this.step('siteverify', 'skipped', 'not reached')
    }
  }

  private finish(answer: ServerAnswer): void {
    this.halt()
    this.set({ phase: 'done', message: '', server: answer, framesAnalysed: this.frameCount })
  }

  /** Every request the check makes goes through here, so the data panel shows all of them. */
  private async call(url: string, body: unknown): Promise<{ body: any }> {
    const text = JSON.stringify(body)
    this.log('sent', url, text, body)
    const response = await fetch(API_BASE + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const answer = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(answer)
    } catch {
      this.log('received', url, answer)
      throw new Error(`The server at ${url} did not answer (${response.status})`)
    }
    this.log('received', url, answer, parsed)
    return { body: parsed }
  }

  private log(direction: NetEntry['direction'], url: string, body: string, data?: any): void {
    const fields: NonNullable<NetEntry['fields']> = {}
    for (const key of ['siteKey', 'ctx', 'deviceId', 'sig'] as const) {
      const value = data?.[key] ?? data?.challenge?.[key]
      if (typeof value === 'string') fields[key] = value
    }
    const entry: NetEntry = { direction, what: url, url, body, bytes: new TextEncoder().encode(body).length }
    if (Object.keys(fields).length > 0) entry.fields = fields
    this.set({ net: [...this.s.net, entry] })
  }
}
