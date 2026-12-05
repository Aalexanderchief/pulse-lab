import type { AxesSummary, Challenge, Level } from '../../server/protocol'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import type { FaceTracker } from '../sensors/face'
import type { Series } from '../sensors/series'
import type { PulseReading } from '../signal/peaks'
import type { Side } from '../signal/reactions'
import type { StimulusEvidence, Verdict } from '../signal/verdict'

export type { AxesSummary, Challenge, Level } from '../../server/protocol'

export type Contestant = 'human' | 'fake' | 'replay'
export type PulseSourceKind = 'face' | 'phone' | 'device'
export type Phase = 'idle' | 'starting' | 'baseline' | 'stimuli' | 'deciding' | 'done' | 'error'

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

export interface Snapshot {
  level: Level
  phase: Phase
  message: string
  /** 0 to 1 through the run. */
  progress: number
  faceFound: boolean
  /** Whether a finger is on the device's pulse sensor (TCRT5000); null when the device cannot tell. */
  fingerOn: boolean | null
  framesAnalysed: number
  pulse: PulseReading | null
  axes: AxesSummary | null
  stimuli: StimulusEvidence[]
  flash: Side | null
  verdict: Verdict | null
  /** Strong level: what the device signed, before anything in the browser touched it. */
  deviceVerdict: DeviceVerdict | null
  challenge: Challenge | null
  server: ServerAnswer | null
  pipeline: PipelineStep[]
  net: NetEntry[]
  /** Always 0: invariant proving raw video frames and pulse waveforms never hit the server. */
  rawBytesSent: 0
}

/** A recorded run, replayed by the "replay" attacker. Times are ms from the start of that run. */
export interface ReplayData {
  durationMs: number
  source: PulseSourceKind
  frames: { t: number[]; blink: number[]; gazeX: number[]; red: number[]; green: number[]; blue: number[] }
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
  /** Relying party siteKey bound into challenge & token. */
  siteKey: string
  /** Optional 64-hex SHA-256 transaction context bound into challenge & device HMAC. */
  ctx: string
  /** Strong level demo: edit the device's verdict in the browser before sending it. */
  forge: boolean
  /** Strong/Bank demo: request challenge for EUR 5 coffee ctx instead of EUR 250k wire ctx. */
  wrongContext: boolean
  replay: ReplayData | null
  onChange(s: Snapshot): void
}

export function initialPipeline(): PipelineStep[] {
  return [
    { stage: 'challenge', label: '1. Challenge', status: 'idle', detail: 'nonce, iat, ctx' },
    { stage: 'sensors', label: '2. Local Sensors', status: 'idle', detail: '3-axis telemetry' },
    { stage: 'sign', label: '3. Enclave Sign', status: 'idle', detail: 'per-device HMAC' },
    { stage: 'verify', label: '4. Server Verify', status: 'idle', detail: 'MAC + timing' },
    { stage: 'siteverify', label: '5. Relying Party', status: 'idle', detail: 'ctx + nonce' },
  ]
}

export const IDLE: Snapshot = {
  level: 'quick',
  phase: 'idle',
  message: '',
  progress: 0,
  faceFound: false,
  fingerOn: null,
  framesAnalysed: 0,
  pulse: null,
  axes: null,
  stimuli: [],
  flash: null,
  verdict: null,
  deviceVerdict: null,
  challenge: null,
  server: null,
  pipeline: initialPipeline(),
  net: [],
  rawBytesSent: 0,
}
