import type { AxesSummary, Challenge, DeviceSignature, Level } from '../../server/protocol'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import type { FaceTracker } from '../sensors/face'
import type { Series } from '../sensors/series'
import type { PulseReading } from '../signal/peaks'
import type { Side } from '../signal/reactions'
import type { TaskKind, TaskResult } from '../signal/tasks'
import type { StimulusEvidence, Verdict } from '../signal/verdict'

export type { AxesSummary, Challenge, DeviceSignature, Level } from '../../server/protocol'

/** 'photo' is a still picture of whoever sits at the camera: a face with no pulse that never blinks. */
export type Contestant = 'human' | 'fake' | 'replay' | 'photo'

/** What both devices signed in an earlier check: enough to try sending it again. */
export type SignedVerdict = DeviceSignature[]
export type PulseSourceKind = 'face' | 'phone' | 'device'
export type Phase = 'idle' | 'starting' | 'running' | 'deciding' | 'done' | 'error'

/** The five steps of a check, shown as they happen. */
export type PipelineStage = 'challenge' | 'sensors' | 'sign' | 'verify' | 'siteverify'

export interface PipelineStep {
  stage: PipelineStage
  label: string
  status: 'idle' | 'active' | 'done' | 'fail' | 'skipped'
  detail?: string
}

export interface NetEntry {
  direction: 'sent' | 'received'
  what: string
  url: string
  body: string
  bytes: number
  /** The fields worth pointing at in the data panel, when the message has them. */
  fields?: {
    siteKey?: string
    ctx?: string
    deviceId?: string
    sig?: string
  }
}

export interface ServerAnswer {
  ok: boolean
  error?: string
  token?: string
}

export interface ActiveTask {
  kind: TaskKind
  index: number
  atMs: number
  untilMs: number
}

export interface Snapshot {
  level: Level
  phase: Phase
  message: string
  /** 0 to 1 through the run. */
  progress: number
  faceFound: boolean
  framesAnalysed: number
  pulse: PulseReading | null
  /** The three kinds of evidence, live from an Android phone and final from every verdict. */
  axes: AxesSummary | null
  stimuli: StimulusEvidence[]
  /** The instruction on screen now, if any. */
  task: ActiveTask | null
  /** Instructions already judged, in order. */
  tasks: TaskResult[]
  /** How many instructions this run will give. */
  taskTotal: number
  flash: Side | null
  /** Before the check begins: 3, 2, 1, then null. */
  countdown: number | null
  /** Quick and fast levels, before a flash: look at the dot under the camera. */
  lookHere: boolean
  verdict: Verdict | null
  /** Strong level: the step running now (0 the phone, 1 the Pulse sensor), or null outside one. */
  strongStep: number | null
  /** Strong level: what each device signed so far, in the order of the steps, before anything in the browser touched it. */
  stepVerdicts: DeviceVerdict[]
  /** Strong level: what the Pulse sensor (the last step) signed. */
  deviceVerdict: DeviceVerdict | null
  challenge: Challenge | null
  server: ServerAnswer | null
  pipeline: PipelineStep[]
  net: NetEntry[]
  /** Always 0: raw frames and pulse samples never go to the server. */
  rawBytesSent: 0
}

/** A recorded run, replayed by the "replay" attacker. Times are ms from the start of that run. */
export interface ReplayData {
  durationMs: number
  source: PulseSourceKind
  frames: {
    t: number[]
    blink: number[]
    /** Each eye's closure; missing in older recordings. */
    blinkR?: number[]
    blinkL?: number[]
    gazeX: number[]
    red: number[]
    green: number[]
    blue: number[]
    /** Head pose; missing in recordings made before face tasks existed. */
    yaw?: number[]
    pitch?: number[]
    roll?: number[]
    /** Pupil size per frame, NaN when not measured; missing in older recordings. */
    pupil?: number[]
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
  /** Strong level: the devices of its steps, in order: the phone, then the Pulse sensor. Empty otherwise. */
  devices: PulseDevice[]
  /** Strong level demo: edit the devices' verdicts in the browser before sending them. */
  forge: boolean
  /**
   * Strong level demo: an attacker who recorded an earlier accepted check sends its verdicts again in
   * place of this one's. Their signatures were made over the earlier check's one-time code, so they cannot fit.
   */
  oldVerdict?: SignedVerdict | null
  replay: ReplayData | null
  /** Which site asked for the check; the server uses "pulse-demo" when absent. */
  siteKey?: string
  /** What the person is approving: empty, or the SHA-256 of it as 64 hex. The device signs it with its verdict. */
  ctx?: string
  onChange(s: Snapshot): void
}

export function initialPipeline(): PipelineStep[] {
  return [
    { stage: 'challenge', label: '1. Challenge', status: 'idle', detail: 'nonce, site, context' },
    { stage: 'sensors', label: '2. Sensors', status: 'idle', detail: 'measured here' },
    { stage: 'sign', label: '3. Device signs', status: 'idle', detail: 'each with its own key' },
    { stage: 'verify', label: '4. Server', status: 'idle', detail: 'challenge, timing, signature' },
    { stage: 'siteverify', label: '5. Site', status: 'idle', detail: 'token, site, context' },
  ]
}

export const IDLE: Snapshot = {
  level: 'quick',
  phase: 'idle',
  message: '',
  progress: 0,
  faceFound: false,
  framesAnalysed: 0,
  pulse: null,
  axes: null,
  stimuli: [],
  task: null,
  tasks: [],
  taskTotal: 0,
  flash: null,
  countdown: null,
  lookHere: false,
  verdict: null,
  strongStep: null,
  stepVerdicts: [],
  deviceVerdict: null,
  challenge: null,
  server: null,
  pipeline: initialPipeline(),
  net: [],
  rawBytesSent: 0,
}
