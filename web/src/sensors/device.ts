// The Pulse device: an ESP32 over USB, or a Raspberry Pi over the local network.
// One JSON object per line (or per WebSocket message) in both directions.
// The protocol is written down in device/PROTOCOL.md; change both together.
import type { AxesSummary } from '../../server/protocol'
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
  /** True when the device can tell whether a finger is on its pulse sensor. */
  finger?: boolean
  /** True when the device says it is a stand-in with a scripted body (device/pi/fake_device.py). */
  sim?: boolean
  /** True when the device gives and judges the face tasks itself (Raspberry Pi). */
  tasks?: boolean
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
  deviceId?: string
  /** The device's three kinds of evidence (v0.2). Not signed: they explain, pass and score decide. */
  axes?: AxesSummary
  pass: boolean
  score: number
  bpm: number
  reactions: number
  /** Every face task the device gave, in order. Display only: pass and score already include them. */
  tasks?: DeviceTask[]
  /** Heart rate from the second, infrared pulse sensor (0 = none found); absent when there is no such sensor. */
  bpm2?: number
  /** True when both pulse readings show the same heart rate. */
  agree?: boolean
  /** Knock test: how hard the plate shook at the tap, in thousandths of g (0 = no knock measured); absent with no relay. */
  knock?: number
  /** Knock test: the shaking left 15 to 80 ms after the tap, as a percentage of the peak. */
  ring?: number
  /** False when the finger left the pulse sensor during the check; absent with no finger detector. */
  finger?: boolean
  sig: string
}

export interface DeviceHandlers {
  /** `finger` is undefined when the device has no finger detector. */
  onSample?(deviceMs: number, pulse: number, motion: number, finger?: boolean): void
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
  /** The device picks the number of stimuli, their moments and sides itself; the browser cannot. */
  start(nonce: string, ctx: string): void
  close(): Promise<void>
}

export const serialSupported = typeof navigator !== 'undefined' && 'serial' in navigator

const HELLO_WAIT_MS = 4000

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
  else if (m.type === 's') device.handlers.onSample?.(m.t, m.p, m.m ?? 0, m.f === undefined ? undefined : !!m.f)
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
    start: (nonce, ctx) => send({ cmd: 'start', nonce, ctx }),
    close,
  }
}

async function introduce(device: PulseDevice, helloSeen: Promise<DeviceHello>, what: string): Promise<PulseDevice> {
  const hello = await Promise.race([helloSeen, new Promise<null>((resolve) => setTimeout(() => resolve(null), HELLO_WAIT_MS))])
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

  send({ cmd: 'hello' })
  return introduce(device, helloSeen, 'The port')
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
  ws.send(JSON.stringify({ cmd: 'hello' }))
  return introduce(device, helloSeen, 'The link')
}
