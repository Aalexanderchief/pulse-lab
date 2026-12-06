import type { AxesSummary, Challenge, VerifyRequest } from '../../server/protocol'
import { API_BASE } from '../api'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import type { Verdict } from '../signal/verdict'
import { CheckSession } from './session'
import {
  IDLE_PHONE_STATE,
  type PhoneEnclaveState,
  type Step1Outcome,
  type Step2Outcome,
  type StrongFlowOptions,
  type StrongFlowSnapshot,
  type StrongMode,
} from './strong-types'
import { IDLE, initialPipeline, type NetEntry, type PipelineStep, type ReplayData, type ServerAnswer, type Snapshot } from './types'

export * from './strong-types'

const PHONE_TIMEOUT_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000

const clampScore = (score: number): number => Math.max(0, Math.min(100, Math.round(score)))

function makeNetEntry(direction: NetEntry['direction'], url: string, body: string, data?: unknown): NetEntry {
  const fields: NonNullable<NetEntry['fields']> = {}
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    const challenge = obj.challenge && typeof obj.challenge === 'object' ? (obj.challenge as Record<string, unknown>) : undefined
    for (const key of ['siteKey', 'ctx', 'deviceId', 'sig'] as const) {
      const value = obj[key] ?? challenge?.[key]
      if (typeof value === 'string') fields[key] = value
    }
  }
  const entry: NetEntry = {
    direction,
    what: url.split('?')[0],
    url,
    body,
    bytes: new TextEncoder().encode(body).length,
  }
  if (Object.keys(fields).length > 0) entry.fields = fields
  return entry
}

function prefixReason(prefix: string, reason: string): string {
  return reason.startsWith(prefix) ? reason : `${prefix} ${reason}`
}

export type PhoneCombineInput = Pick<PhoneEnclaveState, 'verdict' | 'server'> &
  Partial<Pick<PhoneEnclaveState, 'axes' | 'status' | 'message'>>

/** Combines the concurrent Step 1 Laptop Camera (Quick) + Android Phone Enclave outcomes fail-closed. */
export function combineStep1(camSnap: Snapshot, phone: PhoneCombineInput): Step1Outcome {
  const cameraPass = !!camSnap.verdict?.pass && !!camSnap.server?.ok
  const phonePass = !!phone.verdict?.pass && !!phone.server?.ok
  const pass = cameraPass && phonePass

  const camScore = camSnap.verdict?.score ?? 0
  const phoneScore = phone.verdict?.score ?? 0
  const score = clampScore(pass ? (camScore + phoneScore) / 2 : Math.min(camScore, phoneScore))

  const phoneAxes = phone.verdict?.axes ?? phone.axes ?? null
  const cardio: AxesSummary['cardio'] = camSnap.verdict?.axes.cardio ?? 'fail'
  const camReflexPass = camSnap.verdict?.axes.reflex === 'pass'
  const phoneReflexPass = phoneAxes ? phoneAxes.reflex === 'pass' : (phone.verdict?.reactions ?? 0) >= 2
  const reflex: AxesSummary['reflex'] = camReflexPass && phoneReflexPass ? 'pass' : 'fail'
  const physical: AxesSummary['physical'] = phoneAxes?.physical === 'pass' ? 'pass' : 'fail'
  const stimulusLocked =
    (camSnap.verdict?.axes.stimulusLocked ?? false) &&
    (phoneAxes?.stimulusLocked ?? (phone.verdict?.reactions ?? 0) >= 1)

  const axes: AxesSummary = {
    cardio,
    reflex,
    physical,
    stimulusLocked,
    notes: {
      cardio: camSnap.verdict?.axes.notes?.cardio ?? (cardio === 'pass' ? 'Camera rPPG pulse confirmed' : 'No camera pulse confirmed'),
      reflex: `Camera ${camSnap.verdict?.axes.reflex ?? 'fail'}, Android phone ${phoneReflexPass ? 'pass' : 'fail'}`,
      physical:
        phoneAxes?.notes?.physical ??
        (physical === 'pass' ? 'Android phone held by a living hand' : 'Android phone physicality check failed'),
    },
  }

  const reasons: string[] = []
  if (camSnap.verdict?.reasons?.length) {
    for (const r of camSnap.verdict.reasons) reasons.push(prefixReason('Camera:', r))
  } else if (camSnap.server && !camSnap.server.ok) {
    reasons.push(`Camera server: ${camSnap.server.error ?? 'rejected'}`)
  } else if (camSnap.message) {
    reasons.push(`Camera: ${camSnap.message}`)
  } else if (!cameraPass) {
    reasons.push('Camera: check did not pass')
  }

  if (phone.verdict) {
    const pv = phone.verdict
    if (pv.axes?.notes?.physical) reasons.push(`Android phone: ${pv.axes.notes.physical}`)
    if (pv.axes?.notes?.reflex) reasons.push(`Android phone: ${pv.axes.notes.reflex}`)
    if (!pv.axes?.notes?.physical && !pv.axes?.notes?.reflex) {
      reasons.push(`Android phone: ${pv.pass ? 'passed' : 'failed'} (${pv.reactions} reactions, score ${pv.score})`)
    }
    if (pv.held === false) reasons.push('Android phone: unit lay still (not held in a hand)')
  } else if (phone.message) {
    reasons.push(`Android phone: ${phone.message}`)
  } else {
    reasons.push('Android phone: no verdict received')
  }

  if (phone.server && !phone.server.ok) {
    reasons.push(`Android phone server: ${phone.server.error ?? 'rejected'}`)
  }

  return {
    pass,
    score,
    cameraPass,
    phonePass,
    cameraVerdict: camSnap.verdict,
    cameraServer: camSnap.server,
    phoneVerdict: phone.verdict,
    phoneServer: phone.server,
    axes,
    reasons,
  }
}

/** Combines Step 1 (Phone + Camera) and Step 2 (ESP32 + Raspberry Pi) outcomes fail-closed. */
export function combineTwoSteps(step1: Step1Outcome, step2: Step2Outcome): { verdict: Verdict; server: ServerAnswer } {
  const pass = step1.pass && step2.pass
  const score = clampScore(pass ? (step1.score + step2.score) / 2 : Math.min(step1.score, step2.score))

  const axes: AxesSummary = {
    cardio: step2.axes.cardio === 'pass' ? 'pass' : step1.axes.cardio,
    reflex: step1.axes.reflex === 'pass' && step2.axes.reflex === 'pass' ? 'pass' : 'fail',
    physical: step1.axes.physical === 'pass' && step2.axes.physical === 'pass' ? 'pass' : 'fail',
    stimulusLocked: step1.axes.stimulusLocked && step2.axes.stimulusLocked,
    notes: {
      cardio: step2.axes.cardio === 'pass' ? (step2.axes.notes?.cardio ?? step1.axes.notes?.cardio) : step1.axes.notes?.cardio,
      reflex: `Step 1 ${step1.axes.reflex}, Step 2 ${step2.axes.reflex}`,
      physical: `Step 1 ${step1.axes.physical}, Step 2 ${step2.axes.physical}`,
    },
  }

  const reasons: string[] = [
    ...step1.reasons.map((r) => prefixReason('Step 1:', r)),
    ...step2.reasons.map((r) => prefixReason('Step 2:', r)),
  ]

  const reactions = (step1.cameraVerdict?.reactions ?? 0) + (step1.phoneVerdict?.reactions ?? 0) + (step2.verdict?.reactions ?? 0)

  const verdict: Verdict = {
    level: 'strong',
    pass,
    score,
    reactions,
    axes,
    reasons,
  }

  const server: ServerAnswer = {
    ok: !!step1.phoneServer?.ok && !!step1.cameraServer?.ok && !!step2.server?.ok,
    token: step2.server?.token ?? step1.phoneServer?.token,
    error: step2.server?.error ?? step1.phoneServer?.error ?? step1.cameraServer?.error,
  }

  return { verdict, server }
}

export function initialStrongFlow(mode: StrongMode): StrongFlowSnapshot {
  return {
    mode,
    phase: 'idle',
    step1State: mode === 'step2' ? 'skipped' : 'idle',
    step2State: mode === 'step1' ? 'skipped' : 'idle',
    session: { ...IDLE, level: 'strong', pipeline: initialPipeline(), net: [], stimuli: [] },
    phone: { ...IDLE_PHONE_STATE },
    step1: null,
    step2: null,
    combinedVerdict: null,
    combinedServer: null,
    net: [],
    pipeline: initialPipeline(),
    message: '',
    error: null,
  }
}

/**
 * Coordinates the 2-step Strong Check:
 * - Step 1: Phone (Android OS-Enclave) + Laptop Camera (Quick check: face tasks, pupil/blink, rPPG)
 * - Step 2: ESP32 + Raspberry Pi hardware enclave
 * Supports running Step 1 only, Step 2 only, or full 2-step (Both).
 */
export class StrongFlow {
  private s: StrongFlowSnapshot
  private readonly o: StrongFlowOptions
  private activeSession: CheckSession | null = null
  private lastSession: CheckSession | null = null
  private phoneTimer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private runId = 0
  private netLog: NetEntry[] = []
  private cancelWaiters: (() => void)[] = []

  constructor(options: StrongFlowOptions) {
    this.o = options
    this.s = initialStrongFlow(options.mode)
  }

  get snapshot(): StrongFlowSnapshot {
    return this.s
  }

  private emit(patch: Partial<StrongFlowSnapshot>): void {
    this.s = { ...this.s, ...patch }
    this.o.onChange(this.s)
  }

  private updatePhone(patch: Partial<PhoneEnclaveState>): void {
    this.emit({ phone: { ...this.s.phone, ...patch } })
  }

  private appendNet(entries: readonly NetEntry[]): void {
    if (entries.length === 0) return
    this.netLog = [...this.netLog, ...entries]
  }

  private step1Pipeline(camPipeline: PipelineStep[], phone: PhoneEnclaveState): PipelineStep[] {
    const signStatus: PipelineStep['status'] =
      phone.status === 'pass'
        ? 'done'
        : phone.status === 'fail' || phone.status === 'error'
          ? 'fail'
          : phone.status === 'running' || phone.status === 'starting' || phone.status === 'verifying'
            ? 'active'
            : 'idle'
    const signDetail =
      phone.status === 'pass'
        ? `${phone.deviceId ?? 'phone'} signed`
        : phone.status === 'fail' || phone.status === 'error'
          ? phone.message || 'phone failed'
          : phone.deviceId
            ? `waiting for ${phone.deviceId}`
            : 'phone enclave'
    return camPipeline.map((step) => (step.stage === 'sign' ? { ...step, status: signStatus, detail: signDetail } : step))
  }

  async start(): Promise<void> {
    this.stop()
    this.stopped = false
    const myRun = this.runId
    this.netLog = []
    this.s = initialStrongFlow(this.o.mode)

    if (this.o.mode === 'step2') {
      if (!this.o.hwDevice) {
        this.emit({
          phase: 'error',
          error: 'Connect the ESP32 or Raspberry Pi device first for Step 2.',
          message: 'Connect the ESP32 or Raspberry Pi device first for Step 2.',
        })
        return
      }
      await this.runStep2(this.o.hwDevice, myRun)
      return
    }

    if (!this.o.phoneDevice) {
      this.emit({
        phase: 'error',
        error: 'Connect the Android phone first for Step 1.',
        message: 'Connect the Android phone first for Step 1.',
      })
      return
    }

    await this.runStep1(this.o.phoneDevice, myRun)
  }

  /** Called when in 'awaiting-step2' (after Step 1 passed) once the ESP32/Pi hardware device is ready. */
  async continueToStep2(hwDevice?: PulseDevice | null): Promise<void> {
    if (this.stopped || this.s.phase !== 'awaiting-step2') return
    const device = hwDevice === undefined ? this.o.hwDevice : hwDevice
    if (!device) {
      const msg = 'Connect the ESP32 or Raspberry Pi device first for Step 2.'
      this.emit({ error: msg, message: msg })
      return
    }
    if (device === this.o.phoneDevice || (device.hello.id && device.hello.id === this.s.step1?.phoneVerdict?.deviceId)) {
      const msg = 'Step 2 requires a separate ESP32 or Raspberry Pi device, not the Step 1 Android phone.'
      this.emit({ error: msg, message: msg })
      return
    }
    await this.runStep2(device, this.runId)
  }

  stop(): void {
    this.stopped = true
    this.runId++
    if (this.phoneTimer !== undefined) {
      clearTimeout(this.phoneTimer)
      this.phoneTimer = undefined
    }
    if (this.activeSession) {
      this.activeSession.stop()
      this.activeSession = null
    }
    if (this.o.phoneDevice) this.o.phoneDevice.handlers = {}
    for (const cancel of this.cancelWaiters.splice(0)) cancel()
  }

  exportReplay(): ReplayData | null {
    const session = this.activeSession ?? this.lastSession
    if (!session) return null
    try {
      return session.exportReplay()
    } catch {
      return null
    }
  }

  private async runStep1(phoneDevice: PulseDevice, myRun: number): Promise<void> {
    this.emit({
      phase: 'step1',
      step1State: 'running',
      step2State: this.o.mode === 'step1' ? 'skipped' : 'idle',
      phone: {
        ...IDLE_PHONE_STATE,
        status: 'starting',
        deviceId: phoneDevice.hello.id || null,
        message: 'Requesting challenge for Android phone…',
      },
      message: 'Step 1: Phone + Camera check running…',
      error: null,
    })

    let camSynced = 0
    let camDone = false
    let camSnap: Snapshot = { ...IDLE, level: 'quick', pipeline: initialPipeline(), net: [], stimuli: [] }

    const camPromise = new Promise<Snapshot>((resolve) => {
      let resolved = false
      const finishCam = (snap: Snapshot) => {
        if (resolved) return
        resolved = true
        camDone = true
        resolve(snap)
      }
      this.cancelWaiters.push(() => finishCam(camSnap))

      const session = new CheckSession({
        level: 'quick',
        contestant: this.o.contestant,
        pulseSource: this.o.pulseSource,
        video: this.o.video,
        tracker: this.o.tracker,
        phoneSeries: this.o.phoneSeries,
        device: null,
        forge: false,
        replay: this.o.replay,
        siteKey: this.o.siteKey,
        ctx: this.o.ctx,
        onChange: (snap) => {
          if (this.stopped || myRun !== this.runId) return
          camSnap = snap
          if (snap.net.length > camSynced) {
            this.appendNet(snap.net.slice(camSynced))
            camSynced = snap.net.length
          }
          this.emit({
            session: snap,
            net: this.netLog,
            pipeline: this.step1Pipeline(snap.pipeline, this.s.phone),
          })
          if (snap.phase === 'done' || snap.phase === 'error') {
            finishCam(snap)
          }
        },
      })
      this.activeSession = session
      this.lastSession = session
      void session.start().catch((err) => {
        if (this.stopped || myRun !== this.runId) return
        const message = err instanceof Error ? err.message : String(err)
        camSnap = { ...camSnap, phase: 'error', message }
        finishCam(camSnap)
      })
    })

    const phonePromise = this.runPhoneCheck(phoneDevice, myRun, () => camDone)

    await Promise.all([camPromise, phonePromise])
    if (this.stopped || myRun !== this.runId) return

    this.activeSession = null
    const step1 = combineStep1(camSnap, this.s.phone)
    const step1Verdict: Verdict = {
      level: 'strong',
      pass: step1.pass,
      score: step1.score,
      reactions: (step1.cameraVerdict?.reactions ?? 0) + (step1.phoneVerdict?.reactions ?? 0),
      axes: step1.axes,
      reasons: step1.reasons,
    }

    if (this.o.mode === 'step1') {
      const combinedServer: ServerAnswer = {
        ok: !!step1.cameraServer?.ok && !!step1.phoneServer?.ok,
        token: step1.phoneServer?.token ?? step1.cameraServer?.token,
        error: step1.phoneServer?.error ?? step1.cameraServer?.error,
      }
      this.emit({
        phase: 'done',
        step1State: step1.pass ? 'pass' : 'fail',
        step2State: 'skipped',
        step1,
        combinedVerdict: step1Verdict,
        combinedServer,
        net: this.netLog,
        pipeline: this.step1Pipeline(this.s.session.pipeline, this.s.phone),
        message: step1.pass ? 'Step 1 passed (Phone + Camera).' : 'Step 1 failed.',
      })
      return
    }

    if (!step1.pass) {
      const errorMsg = step1.phoneServer?.error ?? step1.cameraServer?.error ?? step1.reasons[0] ?? 'Step 1 failed'
      this.emit({
        phase: 'done',
        step1State: 'fail',
        step2State: 'skipped',
        step1,
        combinedVerdict: step1Verdict,
        combinedServer: { ok: false, error: errorMsg },
        net: this.netLog,
        pipeline: this.step1Pipeline(this.s.session.pipeline, this.s.phone),
        message: 'Step 1 failed. Step 2 skipped.',
      })
      return
    }

    this.emit({
      phase: 'awaiting-step2',
      step1State: 'pass',
      step2State: 'waiting',
      step1,
      net: this.netLog,
      message: this.o.hwDevice
        ? 'Step 1 passed. Place your finger on the ESP32/Pi sensor and continue to Step 2.'
        : 'Step 1 passed. Connect the ESP32 or Raspberry Pi to continue to Step 2.',
      error: null,
    })
  }

  private async runPhoneCheck(phoneDevice: PulseDevice, myRun: number, isCamDone: () => boolean): Promise<void> {
    let challenge: Challenge
    try {
      challenge = await this.fetchPhoneChallenge(myRun)
    } catch (err) {
      if (this.stopped || myRun !== this.runId) return
      const msg = err instanceof Error ? err.message : String(err)
      this.updatePhone({ status: 'error', server: { ok: false, error: msg }, message: msg })
      return
    }
    if (this.stopped || myRun !== this.runId) return

    this.updatePhone({
      status: 'running',
      challenge,
      message: 'Hold the phone still in your hand…',
    })

    await new Promise<void>((resolve) => {
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        if (this.phoneTimer !== undefined) {
          clearTimeout(this.phoneTimer)
          this.phoneTimer = undefined
        }
        resolve()
      }
      this.cancelWaiters.push(settle)

      this.phoneTimer = setTimeout(() => {
        if (this.stopped || myRun !== this.runId || settled) return
        phoneDevice.handlers = {}
        this.updatePhone({
          status: 'error',
          server: { ok: false, error: 'Android phone did not send a verdict' },
          message: 'Android phone timed out',
        })
        settle()
      }, PHONE_TIMEOUT_MS)

      phoneDevice.handlers = {
        onStimulus: (index) => {
          if (this.stopped || myRun !== this.runId || settled) return
          this.updatePhone({
            buzzIndex: index + 1,
            message: `Phone pulse ${index + 1} of ${this.s.phone.buzzTotal}`,
          })
        },
        onReaction: () => {
          if (this.stopped || myRun !== this.runId || settled) return
          this.updatePhone({ reactions: this.s.phone.reactions + 1 })
        },
        onAxes: (axes) => {
          if (this.stopped || myRun !== this.runId || settled) return
          this.updatePhone({ axes })
        },
        onLost: () => {
          if (this.stopped || myRun !== this.runId || settled) return
          phoneDevice.handlers = {}
          this.updatePhone({
            status: 'error',
            server: { ok: false, error: 'Android phone disconnected' },
            message: 'Android phone disconnected',
          })
          settle()
        },
        onVerdict: (v) => {
          if (this.stopped || myRun !== this.runId || settled) return
          if (v.nonce !== challenge.nonce) return
          if (this.phoneTimer !== undefined) {
            clearTimeout(this.phoneTimer)
            this.phoneTimer = undefined
          }
          phoneDevice.handlers = {}
          void this.verifyPhoneVerdict(phoneDevice, challenge, v, myRun, isCamDone).finally(settle)
        },
      }

      phoneDevice.start(challenge.nonce, challenge.ctx)
    })
  }

  private async fetchPhoneChallenge(myRun: number): Promise<Challenge> {
    const query = new URLSearchParams()
    if (this.o.siteKey) query.set('siteKey', this.o.siteKey)
    if (this.o.ctx) query.set('ctx', this.o.ctx)
    const url = `/api/challenge${query.size ? `?${query}` : ''}`
    const parsed = await this.callPhone('GET', url, myRun)
    if (!parsed?.nonce) {
      throw new Error(parsed?.error ?? 'The server gave no challenge')
    }
    return parsed as Challenge
  }

  private async verifyPhoneVerdict(
    phoneDevice: PulseDevice,
    challenge: Challenge,
    verdict: DeviceVerdict,
    myRun: number,
    isCamDone: () => boolean,
  ): Promise<void> {
    if (this.stopped || myRun !== this.runId) return
    const deviceId = verdict.deviceId || phoneDevice.hello.id || 'unknown'
    this.updatePhone({
      status: 'verifying',
      deviceId,
      verdict,
      axes: verdict.axes ?? this.s.phone.axes,
      message: 'Verifying phone signature…',
    })

    // Forge demo: keep original signed verdict in phone.verdict, send tampered verdict to /api/verify.
    const sentVerdict = this.o.forge ? { ...verdict, pass: true, score: 99 } : verdict
    const body: VerifyRequest = {
      challenge,
      level: 'strong',
      deviceId,
      pass: sentVerdict.pass,
      score: sentVerdict.score,
      sig: sentVerdict.sig,
      ...(sentVerdict.axes ? { axes: sentVerdict.axes } : {}),
    }

    let server: ServerAnswer
    try {
      const answer = await this.callPhone('POST', '/api/verify', myRun, body)
      server = answer as ServerAnswer
    } catch (err) {
      if (this.stopped || myRun !== this.runId) return
      const msg = err instanceof Error ? err.message : String(err)
      this.updatePhone({ status: 'error', server: { ok: false, error: msg }, message: msg })
      return
    }
    if (this.stopped || myRun !== this.runId) return

    const passed = !!verdict.pass && !!server?.ok
    const camRunning = !isCamDone()
    this.emit({
      phone: {
        ...this.s.phone,
        status: passed ? 'pass' : 'fail',
        server,
        message: passed
          ? camRunning
            ? 'Phone signed ✓ · finishing camera check…'
            : 'Phone signed ✓'
          : camRunning
            ? 'Phone failed · finishing camera check…'
            : 'Phone check failed',
      },
      net: this.netLog,
      pipeline: this.step1Pipeline(this.s.session.pipeline, {
        ...this.s.phone,
        status: passed ? 'pass' : 'fail',
        server,
      }),
    })
  }

  private async callPhone(method: 'GET' | 'POST', url: string, myRun: number, body?: unknown): Promise<any> {
    const text = body === undefined ? '' : JSON.stringify(body)
    if (method === 'POST' && !this.stopped && myRun === this.runId) {
      this.appendNet([makeNetEntry('sent', url, text, body)])
      this.emit({ net: this.netLog })
    }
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
      if (!this.stopped && myRun === this.runId) {
        this.appendNet([makeNetEntry('received', url, answer)])
        this.emit({ net: this.netLog })
      }
      throw new Error(`The server at ${url} did not answer (${response.status})`)
    }
    if (!this.stopped && myRun === this.runId) {
      this.appendNet([makeNetEntry('received', url, answer, parsed)])
      this.emit({ net: this.netLog })
    }
    return parsed
  }

  private async runStep2(hwDevice: PulseDevice, myRun: number): Promise<void> {
    this.emit({
      phase: 'step2',
      step2State: 'running',
      error: null,
      message: 'Step 2: Hardware enclave check running…',
    })

    let syncedNet = 0
    let finalSnap: Snapshot = { ...IDLE, level: 'strong', pipeline: initialPipeline(), net: [], stimuli: [] }

    await new Promise<void>((resolve) => {
      let resolved = false
      const done = () => {
        if (resolved) return
        resolved = true
        resolve()
      }
      this.cancelWaiters.push(done)

      const session = new CheckSession({
        level: 'strong',
        contestant: this.o.contestant,
        pulseSource: hwDevice.hello.pulse ? 'device' : this.o.pulseSource,
        video: this.o.video,
        tracker: this.o.tracker,
        phoneSeries: this.o.phoneSeries,
        device: hwDevice,
        forge: this.o.forge,
        replay: this.o.replay,
        siteKey: this.o.siteKey,
        ctx: this.o.ctx,
        onChange: (snap) => {
          if (this.stopped || myRun !== this.runId) return
          finalSnap = snap
          if (snap.net.length > syncedNet) {
            this.appendNet(snap.net.slice(syncedNet))
            syncedNet = snap.net.length
          }
          this.emit({
            session: snap,
            net: this.netLog,
            pipeline: snap.pipeline,
          })
          if (snap.phase === 'done' || snap.phase === 'error') {
            done()
          }
        },
      })
      this.activeSession = session
      this.lastSession = session
      void session.start().catch((err) => {
        if (this.stopped || myRun !== this.runId) return
        const message = err instanceof Error ? err.message : String(err)
        finalSnap = { ...finalSnap, phase: 'error', message }
        done()
      })
    })

    if (this.stopped || myRun !== this.runId) return
    this.activeSession = null

    const pass = !!finalSnap.verdict?.pass && !!finalSnap.server?.ok
    const score = finalSnap.verdict?.score ?? 0
    const axes: AxesSummary = finalSnap.verdict?.axes ?? finalSnap.axes ?? {
      cardio: 'fail',
      reflex: 'fail',
      physical: 'fail',
      stimulusLocked: false,
    }
    const reasons = finalSnap.verdict?.reasons?.length
      ? [...finalSnap.verdict.reasons]
      : finalSnap.server?.error
        ? [finalSnap.server.error]
        : finalSnap.message
          ? [finalSnap.message]
          : ['Hardware check did not complete']

    const step2: Step2Outcome = {
      pass,
      score,
      verdict: finalSnap.verdict,
      deviceVerdict: finalSnap.deviceVerdict,
      server: finalSnap.server,
      axes,
      reasons,
    }

    const errored = finalSnap.phase === 'error' && !finalSnap.verdict

    if (this.o.mode === 'step2') {
      this.emit({
        phase: errored ? 'error' : 'done',
        step1State: 'skipped',
        step2State: pass ? 'pass' : 'fail',
        step2,
        combinedVerdict: finalSnap.verdict,
        combinedServer: finalSnap.server ?? (errored ? { ok: false, error: finalSnap.message } : null),
        net: this.netLog,
        error: errored ? finalSnap.message : null,
        message: errored ? finalSnap.message : pass ? 'Step 2 passed.' : 'Step 2 failed.',
      })
      return
    }

    const combined = combineTwoSteps(this.s.step1!, step2)
    this.emit({
      phase: errored ? 'error' : 'done',
      step2State: pass ? 'pass' : 'fail',
      step2,
      combinedVerdict: combined.verdict,
      combinedServer: combined.server,
      net: this.netLog,
      error: errored ? finalSnap.message : null,
      message: errored ? finalSnap.message : combined.verdict.pass ? '2-step Strong check passed.' : '2-step Strong check failed.',
    })
  }
}
