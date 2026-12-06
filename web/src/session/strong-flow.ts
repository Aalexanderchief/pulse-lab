import { QUICK_MIN_TASKS, quorum, type AxesSummary, type Challenge, type Evidence, type StrongDeviceSubmission, type VerifyRequest } from '../../server/protocol'
import { API_BASE } from '../api'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import { CONFIG } from '../signal/config'
import { quickEvidence, type Verdict } from '../signal/verdict'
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
import { IDLE, initialPipeline, type NetEntry, type PipelineStage, type PipelineStep, type ReplayData, type ServerAnswer, type Snapshot } from './types'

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

/**
 * Combines the concurrent Step 1 Laptop Camera + Android Phone Enclave outcomes fail-closed.
 * Both halves must succeed: the signed Android phone must pass (`reflex` + `physical`), and the
 * laptop camera must verify with the server, pass its primary eye reflex (`pupil`), and pass every
 * face instruction. Together they satisfy protocol.ts's 2-of-3 quorum (`reflex` + `physical`),
 * even when webcam rPPG (`cardio`) is noisy under head-movement tasks (Step 2 supplies hardware PPG).
 */
export function combineStep1(camSnap: Snapshot, phone: PhoneCombineInput): Step1Outcome {
  const phonePass = !!phone.verdict?.pass && !!phone.server?.ok
  const phoneAxes = phone.verdict?.axes ?? phone.axes ?? null
  const cardio: AxesSummary['cardio'] = camSnap.verdict?.axes.cardio ?? (CONFIG.cameraPulseEnabled ? 'fail' : 'na')
  const camReflexPass = camSnap.verdict?.axes.reflex === 'pass'
  const phoneReflexPass = phoneAxes ? phoneAxes.reflex === 'pass' : (phone.verdict?.reactions ?? 0) >= 2
  const reflex: AxesSummary['reflex'] = camReflexPass && phoneReflexPass ? 'pass' : 'fail'
  const physical: AxesSummary['physical'] = phoneAxes?.physical === 'pass' ? 'pass' : 'fail'
  const stimulusLocked =
    (camSnap.verdict?.axes.stimulusLocked ?? false) &&
    (phoneAxes?.stimulusLocked ?? (phone.verdict?.reactions ?? 0) >= 1)

  const taskCount = camSnap.tasks.length
  const tasksDone = camSnap.tasks.filter((t) => t.done).length
  // Never vacuous: a camera that gave no (or too few) face instructions cannot pass, as on the server.
  const camTasksOk = taskCount >= QUICK_MIN_TASKS && tasksDone === taskCount
  const camServerOk = !!camSnap.server?.ok
  // Camera passes either on its own full Quick verdict OR (when paired with a passing physical phone)
  // via pupil/eye reflex + all face instructions followed, satisfying the protocol's 2-of-3 quorum.
  const cameraPass =
    camServerOk &&
    !!camSnap.verdict &&
    camTasksOk &&
    (camSnap.verdict.pass || (camReflexPass && physical === 'pass'))

  const axes: AxesSummary = {
    cardio,
    reflex,
    physical,
    stimulusLocked,
    notes: {
      cardio:
        camSnap.verdict?.axes.notes?.cardio ??
        (cardio === 'na'
          ? 'Camera pulse disabled (Step 2 hardware sensor measures heart)'
          : cardio === 'pass'
            ? 'Camera rPPG pulse confirmed'
            : 'No camera pulse confirmed'),
      reflex: `Camera ${camSnap.verdict?.axes.reflex ?? 'fail'}, Android phone ${phoneReflexPass ? 'pass' : 'fail'}`,
      physical:
        phoneAxes?.notes?.physical ??
        (physical === 'pass' ? 'Android phone held by a living hand' : 'Android phone physicality check failed'),
    },
  }

  const pass = cameraPass && phonePass && camTasksOk && quorum('strong', axes, tasksDone, taskCount)

  const rawCamScore = camSnap.verdict?.score ?? 0
  // When camera passed via pupil reflex + face tasks alongside physical phone (+15 physical points in protocol.ts),
  // credit the physical axis rather than leaving the rPPG-less quick score artificially low.
  const camScore =
    pass && !camSnap.verdict?.pass ? clampScore(rawCamScore + 15) : rawCamScore
  const phoneScore = phone.verdict?.score ?? 0
  const score = clampScore(pass ? (camScore + phoneScore) / 2 : Math.min(rawCamScore, phoneScore))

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

  // A token is only ever shown for a passing combination: a single step's token must never stand for the whole check.
  const server: ServerAnswer = {
    ok: !!step1.phoneServer?.ok && !!step1.cameraServer?.ok && !!step2.server?.ok,
    token: pass ? step2.server?.token : undefined,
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
  /** What the phone signed and sent in Step 1, kept so the server can verify it again inside the composite. */
  private phoneSubmission: StrongDeviceSubmission | null = null
  /** What the laptop camera measured in Step 1 (counts only), for the composite. */
  private camSubmission: { challenge: Challenge; evidence: Evidence } | null = null
  /** The finished Step 1 camera check, kept for the screen once Step 2's session replaces it. */
  private step1CameraSnap: Snapshot | null = null
  /** Steps 4 and 5 as the composite check sees them; they replace what the single camera session reports. */
  private stageOverrides: Partial<Record<PipelineStage, Pick<PipelineStep, 'status' | 'detail'>>> = {}

  constructor(options: StrongFlowOptions) {
    this.o = options
    this.s = initialStrongFlow(options.mode)
  }

  get snapshot(): StrongFlowSnapshot {
    return this.s
  }

  /** Step 1's camera snapshot (face instructions, pupil curves), still available while Step 2 runs. */
  get step1Camera(): Snapshot | null {
    return this.step1CameraSnap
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

  private withOverrides(pipeline: PipelineStep[]): PipelineStep[] {
    return pipeline.map((step) => {
      const o = this.stageOverrides[step.stage]
      return o ? { ...step, status: o.status, detail: o.detail ?? step.detail } : step
    })
  }

  private setStage(stage: PipelineStage, status: PipelineStep['status'], detail: string): void {
    this.stageOverrides = { ...this.stageOverrides, [stage]: { status, detail } }
    this.emit({ pipeline: this.withOverrides(this.s.pipeline) })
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
    // Steps 4 and 5 belong to the composite check, not to the camera's own single token: until the
    // composite runs they wait, so a camera token that is "not human" on its own never paints Step 5 red.
    const mapped = camPipeline.map((step): PipelineStep => {
      if (step.stage === 'sign') return { ...step, status: signStatus, detail: signDetail }
      if (step.stage === 'verify') return { ...step, status: 'idle', detail: 'composite: phone + camera' }
      if (step.stage === 'siteverify') return { ...step, status: 'idle', detail: 'waiting for the composite token' }
      return step
    })
    return this.withOverrides(mapped)
  }

  async start(): Promise<void> {
    this.stop()
    this.stopped = false
    const myRun = this.runId
    this.netLog = []
    this.phoneSubmission = null
    this.camSubmission = null
    this.step1CameraSnap = null
    this.stageOverrides = {}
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
        message: 'Waiting for face instructions to finish…',
      },
      message: 'Step 1: face instructions first, then the phone buzzes…',
      error: null,
    })

    let camSynced = 0
    let camDone = false
    let camSnap: Snapshot = { ...IDLE, level: 'quick', pipeline: initialPipeline(), net: [], stimuli: [] }

    // Opens (true) once the camera has finished its face instructions, or closes (false) if the camera
    // check ends first: the phone then never starts, so a check that went wrong cannot be buzzed through.
    let openGate: (go: boolean) => void = () => {}
    const gate = new Promise<boolean>((resolve) => {
      openGate = resolve
    })
    this.cancelWaiters.push(() => openGate(false))

    const camPromise = new Promise<Snapshot>((resolve) => {
      let resolved = false
      const finishCam = (snap: Snapshot) => {
        if (resolved) return
        resolved = true
        camDone = true
        openGate(false)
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
          if (snap.phase !== 'error' && (snap.tasks.length >= CONFIG.taskCount || snap.lookHere)) openGate(true)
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

    const phonePromise = (async () => {
      const go = await gate
      if (this.stopped || myRun !== this.runId) return
      if (!go) {
        const msg = 'The camera check ended before the face instructions finished'
        this.updatePhone({ status: 'error', server: { ok: false, error: msg }, message: msg })
        return
      }
      await this.runPhoneCheck(phoneDevice, myRun, () => camDone)
    })()

    await Promise.all([camPromise, phonePromise])
    if (this.stopped || myRun !== this.runId) return

    this.activeSession = null
    this.step1CameraSnap = camSnap
    const step1 = combineStep1(camSnap, this.s.phone)
    const step1Verdict: Verdict = {
      level: 'strong',
      pass: step1.pass,
      score: step1.score,
      reactions: (step1.cameraVerdict?.reactions ?? 0) + (step1.phoneVerdict?.reactions ?? 0),
      axes: step1.axes,
      reasons: step1.reasons,
    }

    // The server verifies every signature and the 2-of-3 quorum itself and mints ONE token for Step 1.
    let composite: ServerAnswer | null = null
    if (step1.pass) {
      const camChallenge = camSnap.challenge
      const camPulseMeasured = camSnap.verdict?.axes.cardio !== 'na'
      if (camChallenge && (camSnap.pulse || !camPulseMeasured) && this.phoneSubmission) {
        const pulseForEvidence = camSnap.pulse ?? {
          present: false,
          bpm: 0,
          snr: 0,
          cv: 0,
          rmssdMs: 0,
          rhythm: 'none' as const,
          wave: [],
          beatTimesMs: [],
          startMs: 0,
          reason: 'Camera pulse disabled',
        }
        this.camSubmission = {
          challenge: camChallenge,
          evidence: quickEvidence(pulseForEvidence, camSnap.stimuli, camSnap.tasks, camPulseMeasured),
        }
        composite = await this.runComposite(myRun, {
          challenge: this.phoneSubmission.challenge,
          step1Phone: this.phoneSubmission,
          step1Camera: this.camSubmission,
        })
        if (this.stopped || myRun !== this.runId) return
      } else {
        composite = { ok: false, error: 'Step 1 evidence is incomplete' }
        this.setStage('verify', 'fail', 'Step 1 evidence is incomplete')
        this.setStage('siteverify', 'skipped', 'no token')
      }
    } else {
      // A server that refused a device's signature or revoked it is a failed Step 4, not a skipped one.
      const refused = [step1.phoneServer, step1.cameraServer].find((r) => r && !r.ok)
      if (refused) this.setStage('verify', 'fail', refused.error ?? 'rejected')
      else this.setStage('verify', 'skipped', 'Step 1 did not pass: no composite sent')
      this.setStage('siteverify', 'skipped', 'no token')
    }

    // Fail closed: a pass needs the server's own composite verdict (human) as well.
    const verified = step1.pass && !!composite?.ok && !!composite.token
    const finalVerdict: Verdict = verified
      ? step1Verdict
      : { ...step1Verdict, pass: false, reasons: composite?.error && step1.pass ? [...step1.reasons, `Server: ${composite.error}`] : step1Verdict.reasons }
    const step1Final: Step1Outcome = verified ? step1 : { ...step1, pass: false }
    const failReason = composite?.error ?? step1.phoneServer?.error ?? step1.cameraServer?.error ?? step1.reasons[0] ?? 'Step 1 failed'
    // ok means "the server accepted what was sent": a verdict that simply failed is not a server rejection (and has no token).
    const serverOk = composite ? composite.ok : !!step1.cameraServer?.ok && !!step1.phoneServer?.ok
    const failedServer: ServerAnswer = serverOk ? { ok: true } : { ok: false, error: failReason }

    if (this.o.mode === 'step1') {
      const combinedServer: ServerAnswer = verified ? { ok: true, token: composite!.token } : failedServer
      this.emit({
        phase: 'done',
        step1State: verified ? 'pass' : 'fail',
        step2State: 'skipped',
        step1: step1Final,
        combinedVerdict: finalVerdict,
        combinedServer,
        net: this.netLog,
        pipeline: this.step1Pipeline(this.s.session.pipeline, this.s.phone),
        message: verified ? 'Step 1 passed (Phone + Camera).' : 'Step 1 failed.',
      })
      return
    }

    if (!verified) {
      this.emit({
        phase: 'done',
        step1State: 'fail',
        step2State: 'skipped',
        step1: step1Final,
        combinedVerdict: finalVerdict,
        combinedServer: failedServer,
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
      pipeline: this.step1Pipeline(this.s.session.pipeline, this.s.phone),
      message: this.o.hwDevice
        ? 'Step 1 passed. Place your finger on the ESP32/Pi sensor and continue to Step 2.'
        : 'Step 1 passed. Connect the ESP32 or Raspberry Pi to continue to Step 2.',
      error: null,
    })
  }

  /**
   * One composite /api/verify: the server checks every device signature, challenge, site, context and
   * the Step 1 quorum, and mints a single token. Then the site's own check (/api/siteverify) runs on it.
   * Steps 4 and 5 of the pipeline follow this result. The answer carries a token only for a human verdict.
   */
  private async runComposite(
    myRun: number,
    parts: {
      challenge: Challenge
      step1Phone?: StrongDeviceSubmission
      step1Camera?: { challenge: Challenge; evidence: Evidence }
      step2?: StrongDeviceSubmission
    },
  ): Promise<ServerAnswer> {
    this.setStage('verify', 'active', 'checking every signature, timing and the 2-of-3 quorum')
    this.setStage('siteverify', 'idle', 'waiting for the composite token')
    const body: VerifyRequest = { level: 'strong', composite: true, ...parts }
    let answer: ServerAnswer
    try {
      answer = (await this.callServer('POST', '/api/verify', myRun, body)) as ServerAnswer
    } catch (err) {
      if (this.stopped || myRun !== this.runId) return { ok: false, error: 'cancelled' }
      const msg = err instanceof Error ? err.message : String(err)
      this.setStage('verify', 'fail', msg)
      this.setStage('siteverify', 'skipped', 'no token')
      return { ok: false, error: msg }
    }
    if (this.stopped || myRun !== this.runId) return { ok: false, error: 'cancelled' }
    if (!answer?.ok || !answer.token) {
      const error = answer?.error ?? 'rejected'
      this.setStage('verify', 'fail', error)
      this.setStage('siteverify', 'skipped', 'no token')
      return { ok: false, error }
    }
    this.setStage('verify', 'done', 'one composite token issued')

    this.setStage('siteverify', 'active', 'checking token, site and context')
    let check: { success?: boolean; human?: boolean; error?: string }
    try {
      check = await this.callServer('POST', '/api/siteverify', myRun, {
        token: answer.token,
        expectedSiteKey: this.o.siteKey,
        expectedCtx: this.o.ctx,
      })
    } catch (err) {
      // Fail closed: a token nobody could check is not a verified human.
      if (this.stopped || myRun !== this.runId) return { ok: false, error: 'cancelled' }
      const msg = err instanceof Error ? err.message : String(err)
      this.setStage('siteverify', 'fail', msg)
      return { ok: false, error: msg }
    }
    if (this.stopped || myRun !== this.runId) return { ok: false, error: 'cancelled' }
    if (!check?.success) {
      const error = check?.error ?? 'rejected'
      if (error === 'missing-site-secret') {
        // The server only answers a site that proves itself with its secret: that check belongs on the site's own server.
        this.setStage('siteverify', 'skipped', 'site secret required — check on your server')
        return { ok: true, token: answer.token }
      }
      this.setStage('siteverify', 'fail', error)
      return { ok: false, error }
    }
    if (!check.human) {
      this.setStage('siteverify', 'fail', 'valid token, verdict: not human')
      return { ok: false, error: 'The server judged the combined evidence: not human' }
    }
    this.setStage('siteverify', 'done', 'valid token, verdict: human')
    return { ok: true, token: answer.token }
  }

  private async runPhoneCheck(phoneDevice: PulseDevice, myRun: number, isCamDone: () => boolean): Promise<void> {
    let challenge: Challenge
    // The challenge is fetched only now, so its issue time is fresh for the phone's own buzzes.
    this.updatePhone({ status: 'starting', message: 'Requesting challenge for Android phone…' })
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
    const parsed = await this.callServer('GET', url, myRun)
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
    const submission: StrongDeviceSubmission = {
      challenge,
      deviceId,
      pass: sentVerdict.pass,
      score: sentVerdict.score,
      sig: sentVerdict.sig,
      ...(sentVerdict.axes ? { axes: sentVerdict.axes } : {}),
    }
    this.phoneSubmission = submission
    const body: VerifyRequest = { level: 'strong', ...submission }

    let server: ServerAnswer
    try {
      const answer = await this.callServer('POST', '/api/verify', myRun, body)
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

  private async callServer(method: 'GET' | 'POST', url: string, myRun: number, body?: unknown): Promise<any> {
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
    // Step 2's own session reports its own pipeline; the Step 1 composite's steps 4-5 are shown again at the end.
    this.stageOverrides = {}
    this.emit({
      phase: 'step2',
      step2State: 'running',
      pipeline: initialPipeline(),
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
        oldVerdict: this.o.oldVerdict ?? null,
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
            pipeline: this.withOverrides(snap.pipeline),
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

    const step1 = this.s.step1!
    let combined = combineTwoSteps(step1, step2)
    let step2Final: Step2Outcome = step2

    // Fail closed: the server must verify ALL device signatures and mint ONE composite token, and the site must call it human.
    if (combined.verdict.pass) {
      const dv = finalSnap.deviceVerdict
      const challenge = finalSnap.challenge
      if (dv && challenge && this.phoneSubmission && this.camSubmission) {
        const deviceId = dv.deviceId || hwDevice.hello.id || 'unknown'
        // The forge switch rewrites the verdict in the browser; the device's signature cannot follow it.
        // A resent verdict carries the signature of an earlier check's one-time code.
        const old = this.o.oldVerdict
        const sent = old ? { pass: old.pass, score: old.score } : this.o.forge ? { pass: true, score: 99 } : { pass: dv.pass, score: dv.score }
        const answer = await this.runComposite(myRun, {
          challenge,
          step1Phone: this.phoneSubmission,
          step1Camera: this.camSubmission,
          step2: { challenge, deviceId, ...sent, sig: old ? old.sig : dv.sig, ...(dv.axes ? { axes: dv.axes } : {}) },
        })
        if (this.stopped || myRun !== this.runId) return
        if (!answer.ok) step2Final = { ...step2, pass: false }
        combined = answer.ok
          ? { verdict: combined.verdict, server: { ok: true, token: answer.token } }
          : {
              verdict: { ...combined.verdict, pass: false, reasons: [...combined.verdict.reasons, `Server: ${answer.error ?? 'rejected'}`] },
              server: { ok: false, error: answer.error },
            }
      } else {
        const error = 'Step 1 or Step 2 evidence is incomplete'
        this.setStage('verify', 'fail', error)
        this.setStage('siteverify', 'skipped', 'no token')
        step2Final = { ...step2, pass: false }
        combined = {
          verdict: { ...combined.verdict, pass: false, reasons: [...combined.verdict.reasons, `Server: ${error}`] },
          server: { ok: false, error },
        }
      }
    }

    this.emit({
      phase: errored ? 'error' : 'done',
      step2State: step2Final.pass ? 'pass' : 'fail',
      step2: step2Final,
      combinedVerdict: combined.verdict,
      combinedServer: combined.server,
      net: this.netLog,
      error: errored ? finalSnap.message : null,
      message: errored ? finalSnap.message : combined.verdict.pass ? '2-step Strong check passed.' : '2-step Strong check failed.',
    })
  }
}
