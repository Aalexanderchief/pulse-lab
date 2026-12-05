// Pairs the laptop with a phone. Samples travel peer to peer between the user's own two
// devices; the pairing service only introduces them and never sees the samples.
import { Peer, type DataConnection } from 'peerjs'
import { ClockMap, type Series } from './series'

interface Batch {
  t: number[]
  v: number[]
  covered: boolean
}

/** Longer than any check, so the rolling buffer is warm before Start and never grows without end. */
const KEEP_MS = 120_000

export interface PhoneHost {
  /** The address the phone must open, once the pairing service has given this page an id. */
  url: Promise<string>
  close(): void
}

export type PhoneStatus = 'waiting' | 'connected' | 'finger-off' | 'lost' | 'error'

/** Laptop side: fills `into` with the phone's pulse samples, on the laptop's clock. */
export function hostPhone(into: Series, onStatus: (s: PhoneStatus, detail?: string) => void): PhoneHost {
  const peer = new Peer()
  const clock = new ClockMap()
  const url = new Promise<string>((resolve, reject) => {
    peer.on('open', (id) => {
      const base = import.meta.env.VITE_PUBLIC_URL || location.origin
      resolve(`${base}/#/phone?peer=${id}`)
    })
    peer.on('error', (e) => {
      onStatus('error', e.message)
      reject(e)
    })
  })
  onStatus('waiting')
  peer.on('connection', (conn) => {
    conn.on('open', () => onStatus('connected'))
    conn.on('data', (data) => {
      const batch = data as Batch
      // The other end is a different machine: ignore anything that is not a batch of samples.
      if (!Array.isArray(batch?.t) || !Array.isArray(batch.v) || batch.t.length === 0 || batch.t.length !== batch.v.length) return
      const now = performance.now()
      const newest = batch.t[batch.t.length - 1]
      for (let i = 0; i < batch.t.length; i++) into.push(clock.toLocal(batch.t[i], now, newest), batch.v[i])
      into.trim(now - KEEP_MS)
      onStatus(batch.covered ? 'connected' : 'finger-off')
    })
    conn.on('close', () => onStatus('lost'))
  })
  return { url, close: () => peer.destroy() }
}

export interface PhoneClient {
  send(batch: Batch): void
  close(): void
}

/** Phone side: connects to the laptop whose id was in the QR code. */
export function joinLaptop(peerId: string, onStatus: (s: 'connecting' | 'connected' | 'lost' | 'error', detail?: string) => void): PhoneClient {
  const peer = new Peer()
  let conn: DataConnection | null = null
  let open = false
  onStatus('connecting')
  peer.on('open', () => {
    conn = peer.connect(peerId, { reliable: true, serialization: 'json' })
    conn.on('open', () => {
      open = true
      onStatus('connected')
    })
    conn.on('close', () => {
      open = false
      onStatus('lost')
    })
    conn.on('error', (e) => onStatus('error', e.message))
  })
  peer.on('error', (e) => onStatus('error', e.message))
  return {
    send(batch) {
      if (open && conn) conn.send(batch)
    },
    close: () => peer.destroy(),
  }
}
