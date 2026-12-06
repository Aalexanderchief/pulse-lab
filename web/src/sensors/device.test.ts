// The USB link, against ports that behave as the browser's do: a stream each way, one JSON line per message.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectGrantedDevice, grantedPortCount } from './device'

const HELLO = { type: 'hello', id: 'pulse-esp-01', fw: 'esp-0.2', pulse: true, gyro: true, touch: true, camera: false }

/** A serial port. `answers`: a Pulse device is on it. `busy`: something else holds it, so it cannot be opened. */
function fakePort({ answers = false, busy = false } = {}) {
  let toPage!: ReadableStreamDefaultController<Uint8Array>
  const sent: string[] = []
  const port = {
    sent,
    open: vi.fn(async () => {
      if (busy) throw new Error('Failed to open serial port.')
    }),
    close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({ start: (c) => void (toPage = c) }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        const line = new TextDecoder().decode(chunk)
        sent.push(line.trim())
        if (answers && line.includes('"hello"')) toPage.enqueue(new TextEncoder().encode(`boot noise\n${JSON.stringify(HELLO)}\n`))
      },
    }),
  }
  return port
}

function plugIn(ports: object[]) {
  vi.stubGlobal('navigator', { serial: { getPorts: async () => ports } })
}

afterEach(() => vi.unstubAllGlobals())

describe('connectGrantedDevice', () => {
  it('finds the Pulse device among the ports the page may open, without asking', async () => {
    const other = fakePort()
    const board = fakePort({ answers: true })
    plugIn([other, board])
    const skip = new WeakSet<object>()

    const device = await connectGrantedDevice({ skip, helloWaitMs: 60 })

    expect(device?.hello.id).toBe('pulse-esp-01')
    expect(device?.link).toBe('usb')
    expect(board.sent[0]).toBe('{"cmd":"hello"}')
    // The silent port was closed again and is not tried a second time: opening it restarts whatever board is there.
    expect(other.close).toHaveBeenCalled()
    expect(skip.has(other)).toBe(true)
    expect(skip.has(board)).toBe(false)
    await device?.close()
    expect(board.close).toHaveBeenCalled()
  })

  it('leaves out a port that stayed silent before', async () => {
    const silent = fakePort()
    plugIn([silent])
    const skip = new WeakSet<object>()

    expect(await connectGrantedDevice({ skip, helloWaitMs: 30 })).toBeNull()
    expect(await connectGrantedDevice({ skip, helloWaitMs: 30 })).toBeNull()

    expect(silent.open).toHaveBeenCalledTimes(1)
  })

  it('tries a port that could not be opened again the next time (a serial monitor may have let go of it)', async () => {
    const held = fakePort({ busy: true })
    plugIn([held])
    const skip = new WeakSet<object>()

    expect(await connectGrantedDevice({ skip, helloWaitMs: 30 })).toBeNull()
    expect(await connectGrantedDevice({ skip, helloWaitMs: 30 })).toBeNull()

    expect(held.open).toHaveBeenCalledTimes(2)
    expect(skip.has(held)).toBe(false)
  })

  it('finds nothing in a browser without USB ports, or with no port allowed yet', async () => {
    vi.stubGlobal('navigator', {})
    expect(await connectGrantedDevice()).toBeNull()
    expect(await grantedPortCount()).toBe(0)
    plugIn([])
    expect(await connectGrantedDevice()).toBeNull()
    expect(await grantedPortCount()).toBe(0)
  })
})
