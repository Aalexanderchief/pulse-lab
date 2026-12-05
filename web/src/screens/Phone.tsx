import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Wave } from '../components/Wave'
import { startFinger, type FingerSensor } from '../sensors/finger'
import { joinLaptop, type PhoneClient } from '../sensors/phone-link'
import { Series } from '../sensors/series'
import { CONFIG } from '../signal/config'
import { analysePulse, type PulseReading } from '../signal/peaks'

/** The page a phone opens from the QR code: it turns the rear camera into a pulse sensor. */
export function Phone() {
  const [params] = useSearchParams()
  const peerId = params.get('peer')
  const video = useRef<HTMLVideoElement>(null)
  const sensor = useRef<FingerSensor | null>(null)
  const link = useRef<PhoneClient | null>(null)
  const left = useRef(false)
  const [on, setOn] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [torch, setTorch] = useState(true)
  const [covered, setCovered] = useState(false)
  const [linkState, setLinkState] = useState(peerId ? 'connecting' : 'alone')
  const [reading, setReading] = useState<PulseReading | null>(null)

  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
      sensor.current?.stop()
      link.current?.close()
    }
  }, [])

  const begin = async () => {
    if (!video.current) return
    setError('')
    setStarting(true)
    link.current?.close() // A second try must not leave the first pairing open.
    const series = new Series()
    let batch = { t: [] as number[], v: [] as number[] }
    let lastSend = 0
    let lastRead = 0
    try {
      if (peerId) link.current = joinLaptop(peerId, (state) => setLinkState(state))
      sensor.current = await startFinger(video.current, (sample) => {
        series.push(sample.t, sample.red)
        batch.t.push(sample.t)
        batch.v.push(sample.red)
        if (sample.t - lastSend > 200) {
          lastSend = sample.t
          link.current?.send({ ...batch, covered: sample.covered })
          batch = { t: [], v: [] }
          setCovered(sample.covered)
        }
        if (sample.t - lastRead > 500) {
          lastRead = sample.t
          const w = series.last(CONFIG.pulseWindowMs)
          setReading(analysePulse(w.t, w.v))
        }
      })
      // The page may have been left while the camera permission was still being asked.
      if (left.current) return sensor.current.stop()
      setTorch(sensor.current.torch)
      setOn(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="phone">
      <h1 className="logo">PULSE</h1>
      <span className="badge badge-good">Samples never reach a server</span>
      <video ref={video} className="finger-view" muted playsInline />
      {!on ? (
        <>
          <p>This turns the phone's rear camera into a pulse sensor.</p>
          <button className="primary" disabled={starting} onClick={() => void begin()}>
            {starting ? 'Starting the camera' : 'Start the sensor'}
          </button>
        </>
      ) : (
        <>
          <p className={covered ? 'ok' : 'notice'} role="status">
            {covered ? 'Finger found. Keep it still.' : 'Rest a fingertip over the rear camera and the flash.'}
          </p>
          <div className="heart">
            <span className={`bpm ${reading?.present ? 'bpm-on' : ''}`}>{reading?.present ? Math.round(reading.bpm) : '--'}</span>
            <span className="unit">beats per minute</span>
          </div>
          <Wave values={reading?.wave ?? []} alive={!!reading?.present} />
          {!torch && <p className="muted small">This phone did not let the page turn on the flash. Use a bright room or hold a light behind the finger.</p>}
        </>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <p className="muted small">
        {linkState === 'alone' && 'Not paired with a laptop: open this page from the QR code on the check screen to pair.'}
        {linkState === 'connecting' && 'Pairing with the laptop'}
        {linkState === 'connected' && 'Paired. Samples go straight to the laptop, not through the server.'}
        {linkState === 'lost' && 'The laptop disconnected.'}
        {linkState === 'error' && 'Could not reach the pairing service.'}
      </p>
    </div>
  )
}
