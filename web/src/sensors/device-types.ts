import type { AxesSummary } from '../../server/protocol'
import type { Side } from '../signal/reactions'
import type { TaskKind } from '../signal/tasks'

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
  /** True when the device is a stand-in with a scripted body (device/pi/fake_device.py or the simulated device). */
  sim?: boolean
  /** True when the device gives and judges the face tasks itself (Raspberry Pi). */
  tasks?: boolean
  /** True when the device flashes its own lamp, on one side. Then the screen must not flash: it would drown the side. */
  lamps?: boolean
}

/** One face task as the device judged it, in its verdict. */
export interface DeviceTask {
  kind: TaskKind
  done: boolean
  ms: number | null
}

export interface DeviceVerdict {
  nonce: string
  /** The transaction the device signed for: empty, or 64 hex (v0.2). */
  ctx?: string
  /** Who signed (v0.2). The signature covers it, and the server checks it with this device's own key. */
  deviceId: string
  pass: boolean
  score: number
  bpm: number
  reactions: number
  /** Every face task the device gave, in order. Display only: pass and score already include them. */
  tasks?: DeviceTask[]
  /** With side lamps: on how many flashes the eyes turned toward the lit lamp, and away from it. */
  looked?: number
  lookedAway?: number
  /** True when the device was started so that a pass needs the eyes to turn toward the lamp more often than away. */
  gazeRequired?: boolean
  /** False when the hand unit lay still at some point of the check, as on a table: then its pulse was not counted. Absent with no gyroscope. */
  held?: boolean
  /** The stillest second of the check: the unit's average turning rate in it, degrees a second. */
  tremor?: number
  /** Vibration test: the unit's average shake while its relay buzzed, in thousandths of g; absent with no relay. */
  buzz?: number
  /** True when the unit was held and that shake was as large as it is in a hand. Low-trust evidence: 10 of the 100 points, never needed to pass. */
  vibration?: boolean
  /** The device's three kinds of evidence (v0.2). Not signed: they explain, pass and score decide. */
  axes?: AxesSummary
  sig: string
}

export interface DeviceHandlers {
  onSample?(deviceMs: number, pulse: number, motion: number): void
  onStimulus?(index: number, side: Side, deviceMs: number): void
  onReaction?(index: number, ms: number): void
  /** The device has just given face task `index`; the subject has `windowMs` to follow it. */
  onTask?(index: number, kind: TaskKind, windowMs: number): void
  /** The device judged face task `index`. Display only. */
  onTaskDone?(index: number, done: boolean, ms: number | null, detail: string): void
  /** The Android phone's live three-part evidence, before its verdict. */
  onAxes?(axes: AxesSummary): void
  onVerdict?(v: DeviceVerdict): void
  onLost?(): void
}

export interface PulseDevice {
  hello: DeviceHello
  /** True for any simulated stand-in device (must always be labelled as simulated in the UI). */
  simulated: boolean
  /** 'usb' when the device is on a USB serial port of this computer; absent for a network link or a stand-in. */
  link?: 'usb'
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
  /** Gives two face tasks itself, as the Raspberry Pi does. */
  tasks?: boolean
  /**
   * The phone of the strong check's first step, as the Android app: no pulse sensor and no camera; its
   * motion sensor feels the hand, its magnetometer finds metal near it, its vibrator shakes it.
   */
  phone?: boolean
}
