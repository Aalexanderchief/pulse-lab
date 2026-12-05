import type { AxesSummary } from '../../server/protocol'
import type { Side } from '../signal/reactions'

export interface DeviceHello {
  id: string
  fw: string
  pulse: boolean
  gyro: boolean
  touch: boolean
  /** True when the device has its own camera and judges blinks and eye movements itself. */
  camera?: boolean
  /** True when an infrared camera / anti-screen sensor is attached. */
  ir?: boolean
  /** True when physical hardware stimulus LEDs / flash are attached. */
  leds?: boolean
  /** True when the device can tell whether a finger is on its pulse sensor (TCRT5000). */
  finger?: boolean
  /** True when the device is a stand-in with a scripted body (device/pi/fake_device.py or Virtual Enclave). */
  sim?: boolean
}

export interface DeviceVerdict {
  nonce: string
  ctx?: string
  deviceId: string
  pass: boolean
  score: number
  bpm: number
  reactions: number
  /** Heart rate from a second infrared pulse sensor (0 = none found); absent when none is attached. */
  bpm2?: number
  /** True when both pulse readings agree within 8 BPM. */
  agree?: boolean
  /** False when the finger left the pulse sensor during the check; absent with no finger detector. */
  finger?: boolean
  axes?: AxesSummary
  sig: string
}

export interface DeviceHandlers {
  /** `finger` is undefined when the device has no finger detector. */
  onSample?(deviceMs: number, pulse: number, motion: number, finger?: boolean): void
  onStimulus?(index: number, side: Side, deviceMs: number): void
  onReaction?(index: number, ms: number): void
  onAxes?(axes: AxesSummary): void
  onVerdict?(v: DeviceVerdict): void
  onLost?(): void
}

export interface PulseDevice {
  hello: DeviceHello
  /** True for any simulated stand-in device (must always be labelled as simulated in the UI). */
  simulated: boolean
  /** Replaced by each check with its own handlers. */
  handlers: DeviceHandlers
  /** The device's own picture, for showing on screen only. Set by the screen, kept across checks. */
  onPreview?: (jpegDataUrl: string) => void
  /** Starts one Strong check; the device hardcodes STIMULI=3 and signs nonce + ctx + deviceId. */
  start(nonce: string, ctx: string): void
  close(): Promise<void>
}

export type SimProfile = 'living' | 'augmented' | 'deepfake' | 'replay' | 'revoked'

export interface SimCaps {
  camera: boolean
  ir: boolean
  pulse: boolean
  gyro: boolean
  leds: boolean
}

export const DEFAULT_SIM_CAPS: SimCaps = {
  camera: true,
  ir: true,
  pulse: true,
  gyro: true,
  leds: true,
}

export interface SimulatedDeviceOptions {
  profile: SimProfile
  caps: SimCaps
}
