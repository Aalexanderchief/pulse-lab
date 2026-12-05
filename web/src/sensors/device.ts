// The Pulse device (ESP32) over USB. One JSON object per line in both directions.
// The protocol is written down in firmware/PROTOCOL.md; change both together.
import type { Side } from '../signal/reactions'

export interface DeviceHello {
  id: string
  fw: string
  pulse: boolean
  gyro: boolean
  touch: boolean
}

export interface DeviceVerdict {
  nonce: string
  pass: boolean
  score: number
  bpm: number
  reactions: number
  sig: string
}

export interface DeviceHandlers {
  onSample?(deviceMs: number, pulse: number, motion: number): void
  onStimulus?(index: number, side: Side, deviceMs: number): void
  onReaction?(index: number, ms: number): void
  onVerdict?(v: DeviceVerdict): void
  onLost?(): void
}

export interface PulseDevice {
  hello: DeviceHello
  /** True for the in-browser stand-in used while developing without the board. */
  simulated: boolean
  handlers: DeviceHandlers
  start(nonce: string, stimuli: number): void
  close(): Promise<void>
}

export const serialSupported = typeof navigator !== 'undefined' && 'serial' in navigator

/** Asks the user to pick the device's USB port, opens it, and waits for the device to introduce itself. */
export async function connectDevice(): Promise<PulseDevice> {
  const port = await navigator.serial.requestPort()
  await port.open({ baudRate: 115200 })
  const writer = port.writable!.getWriter()
  const encoder = new TextEncoder()
  const send = (obj: object) => writer.write(encoder.encode(JSON.stringify(obj) + '\n'))

  let resolveHello: (h: DeviceHello) => void = () => {}
  const helloSeen = new Promise<DeviceHello>((resolve) => (resolveHello = resolve))
  const device: PulseDevice = {
    hello: { id: '', fw: '', pulse: false, gyro: false, touch: false },
    simulated: false,
    handlers: {},
    start: (nonce, stimuli) => void send({ cmd: 'start', nonce, n: stimuli }),
    async close() {
      closed = true
      try {
        await reader.cancel()
        writer.releaseLock()
        await port.close()
      } catch {
        // The cable may already be out.
      }
    },
  }

  let closed = false
  const reader = port.readable!.getReader()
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
          const line = pending.slice(0, nl).trim()
          pending = pending.slice(nl + 1)
          if (!line.startsWith('{')) continue // boot messages from the board
          let m: any
          try {
            m = JSON.parse(line)
          } catch {
            continue
          }
          if (m.type === 'hello') resolveHello(m)
          else if (m.type === 's') device.handlers.onSample?.(m.t, m.p, m.m ?? 0)
          else if (m.type === 'stim') device.handlers.onStimulus?.(m.i, m.side, m.t)
          else if (m.type === 'react') device.handlers.onReaction?.(m.i, m.ms)
          else if (m.type === 'verdict') device.handlers.onVerdict?.(m)
        }
      }
    } catch {
      // Falls through to onLost.
    }
    if (!closed) device.handlers.onLost?.()
  })()

  await send({ cmd: 'hello' })
  const hello = await Promise.race([
    helloSeen,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
  ])
  if (!hello) {
    await device.close()
    throw new Error('The port opened but no Pulse device answered. Is the firmware flashed?')
  }
  device.hello = hello
  return device
}
