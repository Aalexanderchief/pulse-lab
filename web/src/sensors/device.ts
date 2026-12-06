// The Pulse device: an ESP32 over USB, or a Raspberry Pi over the local network.
// One JSON object per line (or per WebSocket message) in both directions.
// The protocol is written down in device/PROTOCOL.md; change both together.
import type { Side } from '../signal/reactions'
import { TASK_KINDS, type TaskKind } from '../signal/tasks'

export interface DeviceHello {
  id: string
  fw: string
  pulse: boolean
  gyro: boolean
  touch: boolean
  /** True when the device has its own camera and judges blinks and eye movements itself. */
  camera?: boolean
  /** True when the device says it is a stand-in with a scripted body (device/pi/fake_device.py). */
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
  onVerdict?(v: DeviceVerdict): void
  onLost?(): void
}

export interface PulseDevice {
  hello: DeviceHello
  /** True for the in-browser stand-in used while developing without the board. */
  simulated: boolean
  /** Replaced by each check with its own handlers. */
  handlers: DeviceHandlers
  /** The device's own picture, for showing on screen only. Set by the screen, kept across checks. */
  onPreview?: (jpegDataUrl: string) => void
  start(nonce: string, stimuli: number): void
  close(): Promise<void>
}

export const serialSupported = typeof navigator !== 'undefined' && 'serial' in navigator

const HELLO_WAIT_MS = 6000

/** Shared by both links: turns one received line into a handler call. */
function receive(device: PulseDevice, line: string, onHello: (h: DeviceHello) => void): void {
  if (!line.startsWith('{')) return // boot messages from a board
  let m: any
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.type === 'hello') onHello(m)
  else if (m.type === 's') device.handlers.onSample?.(m.t, m.p, m.m ?? 0)
  else if (m.type === 'stim') device.handlers.onStimulus?.(m.i, m.side, m.t)
  else if (m.type === 'react') device.handlers.onReaction?.(m.i, m.ms)
  // A kind this browser does not know cannot be shown, so it is left out.
  else if (m.type === 'task' && TASK_KINDS.includes(m.kind)) device.handlers.onTask?.(m.i, m.kind, m.ms)
  else if (m.type === 'task_done') device.handlers.onTaskDone?.(m.i, !!m.done, m.ms ?? null, String(m.detail ?? ''))
  else if (m.type === 'verdict') device.handlers.onVerdict?.(m)
  else if (m.type === 'frame') device.onPreview?.(`data:image/jpeg;base64,${m.jpg}`)
}

function blank(send: (obj: object) => void, close: () => Promise<void>): PulseDevice {
  return {
    hello: { id: '', fw: '', pulse: false, gyro: false, touch: false },
    simulated: false,
    handlers: {},
    start: (nonce, stimuli) => send({ cmd: 'start', nonce, n: stimuli }),
    close,
  }
}

/**
 * Asks the device who it is, again every half second until it answers: opening a USB port can
 * restart an ESP32, and a question sent while it boots is lost.
 */
async function introduce(device: PulseDevice, sayHello: () => void, helloSeen: Promise<DeviceHello>, what: string): Promise<PulseDevice> {
  sayHello()
  const asking = setInterval(sayHello, 500)
  const hello = await Promise.race([helloSeen, new Promise<null>((resolve) => setTimeout(() => resolve(null), HELLO_WAIT_MS))])
  clearInterval(asking)
  if (!hello) {
    await device.close()
    throw new Error(`${what} opened but no Pulse device answered.`)
  }
  device.hello = hello
  device.simulated = !!hello.sim
  return device
}

/** Asks the user to pick the device's USB port, opens it, and waits for the device to introduce itself. */
export async function connectDevice(): Promise<PulseDevice> {
  const port = await navigator.serial.requestPort()
  await port.open({ baudRate: 115200 })
  const writer = port.writable!.getWriter()
  const reader = port.readable!.getReader()
  const encoder = new TextEncoder()
  let closed = false
  const send = (obj: object) => void writer.write(encoder.encode(JSON.stringify(obj) + '\n'))

  let resolveHello: (h: DeviceHello) => void = () => {}
  const helloSeen = new Promise<DeviceHello>((resolve) => (resolveHello = resolve))
  const device = blank(send, async () => {
    closed = true
    try {
      await reader.cancel()
      writer.releaseLock()
      await port.close()
    } catch {
      // The cable may already be out.
    }
  })

  const decoder = new TextDecoder()
  void (async () => {
    let pending = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        let nl: number
        while ((nl = pending.indexOf('\n')) >= 0) {
          receive(device, pending.slice(0, nl).trim(), resolveHello)
          pending = pending.slice(nl + 1)
        }
      }
    } catch {
      // Falls through to onLost.
    }
    if (!closed) device.handlers.onLost?.()
  })()

  return introduce(device, () => send({ cmd: 'hello' }), helloSeen, 'The port')
}

/**
 * Connects to a device on the local network, e.g. ws://raspberrypi.local:8765.
 * A page served over https may not open a plain ws:// link, so this needs the page on http://localhost.
 */
export async function connectDeviceOverNetwork(url: string): Promise<PulseDevice> {
  if (location.protocol === 'https:' && url.startsWith('ws://')) {
    throw new Error('A page on https cannot reach a device on the local network. Open the app from http://localhost instead.')
  }
  const ws = new WebSocket(url)
  let closed = false
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error(`Nothing answered at ${url}. Is the device service running and on the same network?`))
  })
  let resolveHello: (h: DeviceHello) => void = () => {}
  const helloSeen = new Promise<DeviceHello>((resolve) => (resolveHello = resolve))
  const device = blank(
    (obj) => ws.send(JSON.stringify(obj)),
    async () => {
      closed = true
      ws.close()
    },
  )
  ws.onmessage = (e) => receive(device, String(e.data), resolveHello)
  ws.onclose = () => {
    if (!closed) device.handlers.onLost?.()
  }
  return introduce(device, () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ cmd: 'hello' })), helloSeen, 'The link')
}
