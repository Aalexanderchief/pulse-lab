import type { AxesSummary, Challenge } from '../../server/protocol'
import type { DeviceVerdict, PulseDevice } from '../sensors/device-types'
import type { FaceTracker } from '../sensors/face'
import type { Series } from '../sensors/series'
import type { Verdict } from '../signal/verdict'
import type { Contestant, NetEntry, PipelineStep, PulseSourceKind, ReplayData, ServerAnswer, SignedVerdict, Snapshot } from './types'

/** Which steps of the 2-step Strong Check are active. */
export type StrongMode = 'step1' | 'step2' | 'both'

export type StrongStepState = 'idle' | 'running' | 'pass' | 'fail' | 'skipped' | 'waiting'

/** Live status of the Android Phone OS-Enclave running alongside the laptop camera in Step 1. */
export interface PhoneEnclaveState {
  status: 'idle' | 'starting' | 'running' | 'verifying' | 'pass' | 'fail' | 'error'
  deviceId: string | null
  buzzIndex: number
  buzzTotal: number
  reactions: number
  axes: AxesSummary | null
  verdict: DeviceVerdict | null
  server: ServerAnswer | null
  challenge: Challenge | null
  message: string
}

/** Final result of Step 1 (Phone + Laptop Camera). */
export interface Step1Outcome {
  pass: boolean
  score: number
  cameraPass: boolean
  phonePass: boolean
  cameraVerdict: Verdict | null
  cameraServer: ServerAnswer | null
  phoneVerdict: DeviceVerdict | null
  phoneServer: ServerAnswer | null
  axes: AxesSummary
  reasons: string[]
}

/** Final result of Step 2 (ESP32 + Raspberry Pi hardware enclave). */
export interface Step2Outcome {
  pass: boolean
  score: number
  verdict: Verdict | null
  deviceVerdict: DeviceVerdict | null
  server: ServerAnswer | null
  axes: AxesSummary
  reasons: string[]
}

/** Unified snapshot emitted by StrongFlow to Verify.tsx. */
export interface StrongFlowSnapshot {
  mode: StrongMode
  /** Overall lifecycle of the Strong flow. */
  phase: 'idle' | 'step1' | 'awaiting-step2' | 'step2' | 'done' | 'error'
  step1State: StrongStepState
  step2State: StrongStepState
  /** The active CheckSession snapshot (Quick camera during Step 1, Strong hardware during Step 2). */
  session: Snapshot
  /** Live Android phone enclave state during Step 1. */
  phone: PhoneEnclaveState
  step1: Step1Outcome | null
  step2: Step2Outcome | null
  /** Combined final verdict once the selected mode completes (step1, step2, or both). */
  combinedVerdict: Verdict | null
  /** Combined server answer (ok iff every executed step's server verification succeeded). */
  combinedServer: ServerAnswer | null
  /** Combined network audit entries across both steps (still 0 bytes of raw frames/pulse). */
  net: NetEntry[]
  pipeline: PipelineStep[]
  message: string
  error: string | null
}

export interface StrongFlowOptions {
  mode: StrongMode
  contestant: Contestant
  pulseSource: PulseSourceKind
  video: HTMLVideoElement
  tracker: FaceTracker
  phoneSeries: Series | null
  /** Step 1 device: Native Android OS-Enclave phone (pulse-phone-01). */
  phoneDevice: PulseDevice | null
  /** Step 2 device: Dedicated ESP32 (USB) / Raspberry Pi (WS) / Simulated Pi hardware enclave. */
  hwDevice: PulseDevice | null
  forge: boolean
  /** Demo: an earlier accepted verdict of the Step 2 device, sent again in place of this check's. */
  oldVerdict?: SignedVerdict | null
  replay: ReplayData | null
  siteKey?: string
  ctx?: string
  onChange(s: StrongFlowSnapshot): void
}

export const IDLE_PHONE_STATE: PhoneEnclaveState = {
  status: 'idle',
  deviceId: null,
  buzzIndex: 0,
  buzzTotal: 3,
  reactions: 0,
  axes: null,
  verdict: null,
  server: null,
  challenge: null,
  message: '',
}
