import { IDLE_PHONE_STATE, type StrongFlowOptions, type StrongFlowSnapshot, type StrongMode } from './strong-types'
import { IDLE, initialPipeline, type ReplayData } from './types'
import type { PulseDevice } from '../sensors/device-types'

export * from './strong-types'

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

  constructor(options: StrongFlowOptions) {
    this.o = options
    this.s = initialStrongFlow(options.mode)
  }

  get snapshot(): StrongFlowSnapshot {
    return this.s
  }

  async start(): Promise<void> {
    this.o.onChange(this.s)
  }

  /** Called when in 'awaiting-step2' (after Step 1 passed) once the ESP32/Pi hardware device is ready. */
  async continueToStep2(_hwDevice?: PulseDevice | null): Promise<void> {
    this.o.onChange(this.s)
  }

  stop(): void {
    // implemented in strong-flow lane
  }

  exportReplay(): ReplayData | null {
    return null
  }
}
