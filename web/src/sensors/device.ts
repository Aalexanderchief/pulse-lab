// The Pulse device: an ESP32 over USB, or a Raspberry Pi over the local network.
// One JSON object per line (or per WebSocket message) in both directions.
// The protocol is written down in device/PROTOCOL.md; change both together.
import { TASK_KINDS } from '../signal/tasks'
import type { DeviceHello, PulseDevice } from './device-types'

export type { DeviceHandlers, DeviceHello, DeviceTask, DeviceVerdict, PulseDevice } from './device-types'

export const serialSupported = typeof navigator !== 'undefined' && 'serial' in navigator

const HELLO_WAIT_MS = 6000
/** A port tried without being asked for gets less time: it may be some other board, and the next port is waiting. */
const AUTO_HELLO_WAIT_MS = 4000
/** Opening a USB port can reset an ESP32, which then misses everything sent while it boots. */
const HELLO_RETRY_MS = 700
const CONNECT_WAIT_MS = 5000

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
  else if (m.type === 'axes') device.handlers.onAxes?.(m.axes)
  // A device from before v0.2 names no signer: it is the one that said hello.
  else if (m.type === 'verdict') device.handlers.onVerdict?.({ ...m, deviceId: m.deviceId ?? device.hello.id })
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

/** Sends `hello` (again every `retryMs`, when given) until the device introduces itself. */
async function introduce(
  device: PulseDevice,
  helloSeen: Promise<DeviceHello>,
  what: string,
  sayHello: () => void,
  retryMs?: number,
  waitMs = HELLO_WAIT_MS,
): Promise<PulseDevice> {
  sayHello()
  const retry = retryMs ? setInterval(sayHello, retryMs) : undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  const hello = await Promise.race([
    helloSeen,
    new Promise<null>((resolve) => (timeout = setTimeout(() => resolve(null), waitMs))),
  ])
  clearInterval(retry)
  clearTimeout(timeout)
  if (!hello) {
    await device.close()
    throw new Error(`${what} opened but no Pulse device answered.`)
  }
  device.hello = hello
  device.simulated = !!hello.sim
  return device
}

function helloMessage(pairingToken?: string): object {
  const token = pairingToken?.trim()
  return token ? { cmd: 'hello', token } : { cmd: 'hello' }
}

/** Asks the user to pick the device's USB port, opens it, and waits for the device to introduce itself. */
export async function connectDevice(pairingToken?: string): Promise<PulseDevice> {
  return openSerialDevice(await navigator.serial.requestPort(), pairingToken)
}

/** Thrown when a port could not be opened at all: something else holds it, or it was just unplugged. */
export class PortBusyError extends Error {}

/**
 * Looks for a Pulse device on the USB ports this page was allowed to use before (the browser
 * remembers each port chosen once with `connectDevice`) and that are plugged in now. No question is
 * asked. Null when none of them is a Pulse device.
 *
 * A port that opens but stays silent goes into `skip` and is not tried again: opening a port
 * restarts an ESP32, so trying one over and over would keep some other board restarting. A port
 * that cannot be opened (a serial monitor holds it) is left out of `skip` and tried again next time.
 */
export async function connectGrantedDevice(
  options: { skip?: WeakSet<object>; pairingToken?: string; helloWaitMs?: number; onTrying?: () => void } = {},
): Promise<PulseDevice | null> {
  if (typeof navigator === 'undefined' || !('serial' in navigator)) return null
  for (const port of await navigator.serial.getPorts()) {
    if (options.skip?.has(port)) continue
    options.onTrying?.()
    try {
      return await openSerialDevice(port, options.pairingToken, options.helloWaitMs ?? AUTO_HELLO_WAIT_MS)
    } catch (e) {
      if (!(e instanceof PortBusyError)) options.skip?.add(port)
    }
  }
  return null
}

/** How many USB ports this page may open without asking and are plugged in now. */
export async function grantedPortCount(): Promise<number> {
  if (typeof navigator === 'undefined' || !('serial' in navigator)) return 0
  return (await navigator.serial.getPorts()).length
}

/** Opens one USB port and waits for the device on it to introduce itself. */
async function openSerialDevice(port: SerialPort, pairingToken?: string, helloWaitMs = HELLO_WAIT_MS): Promise<PulseDevice> {
  try {
    await port.open({ baudRate: 115200 })
  } catch (e) {
    throw new PortBusyError(`The port could not be opened: ${e instanceof Error ? e.message : String(e)}. Is a serial monitor still using it?`)
  }
  const writer = port.writable!.getWriter()
  const reader = port.readable!.getReader()
  const encoder = new TextEncoder()
  let closed = false
  const send = (obj: object) => void writer.write(encoder.encode(JSON.stringify(obj) + '\n')).catch(() => {})

  let resolveHello: (h: DeviceHello) => void = () => {}
  const helloSeen = new Promise<DeviceHello>((resolve) => (resolveHello = resolve))
  const device = blank(send, async () => {
    if (closed) return
    closed = true
    // A port only closes once both of its locks are gone. Each step may fail if the cable is already out.
    await reader.cancel().catch(() => {})
    for (const release of [() => reader.releaseLock(), () => writer.releaseLock()]) {
      try {
        release()
      } catch {
        // Already released.
      }
    }
    await port.close().catch(() => {})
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

  device.link = 'usb'
  return introduce(device, helloSeen, 'The port', () => send(helloMessage(pairingToken)), HELLO_RETRY_MS, helloWaitMs)
}

/**
 * Connects to a device on the local network, e.g. ws://raspberrypi.local:8765.
 * A page served over https may not open a plain ws:// link, so this needs the page on http://localhost.
 */
export async function connectDeviceOverNetwork(address: string, pairingToken?: string): Promise<PulseDevice> {
  const url = address.trim()
  if (location.protocol === 'https:' && url.startsWith('ws://')) {
    throw new Error('A page on https cannot reach a device on the local network. Open the app from http://localhost instead.')
  }
  const ws = new WebSocket(url)
  let closed = false
  await new Promise<void>((resolve, reject) => {
    const refuse = () => {
      clearTimeout(timeout)
      closed = true
      ws.close()
      reject(new Error(`Nothing answered at ${url}. Is the device service running and on the same network?`))
    }
    const timeout = setTimeout(refuse, CONNECT_WAIT_MS)
    ws.onopen = () => {
      clearTimeout(timeout)
      resolve()
    }
    ws.onerror = refuse
    ws.onclose = refuse
  })
  let resolveHello: (h: DeviceHello) => void = () => {}
  const helloSeen = new Promise<DeviceHello>((resolve) => (resolveHello = resolve))
  const send = (obj: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj))
  }
  const device = blank(send, async () => {
    closed = true
    ws.close()
  })
  ws.onerror = null
  ws.onmessage = (e) => receive(device, String(e.data), resolveHello)
  ws.onclose = () => {
    if (!closed) device.handlers.onLost?.()
  }
  return introduce(device, helloSeen, 'The link', () => send(helloMessage(pairingToken)))
}
