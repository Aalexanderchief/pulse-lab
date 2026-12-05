import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Wave } from '../components/Wave'
import { Wordmark } from '../components/Wordmark'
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
  const [on, setOn] = useState(false)
  const [error, setError] = useState('')
  const [torch, setTorch] = useState(true)
  const [covered, setCovered] = useState(false)
  const [linkState, setLinkState] = useState(peerId ? 'connecting' : 'alone')
  const [reading, setReading] = useState<PulseReading | null>(null)

  useEffect(
    () => () => {
      sensor.current?.stop()
      link.current?.close()
    },
    [],
  )

  const begin = async () => {
    if (!video.current) return
    setError('')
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
      setTorch(sensor.current.torch)
      setOn(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="phone">
      <header className="topbar">
        <Wordmark />
        <span className={`chip ${linkState === 'connected' ? 'chip-ok' : ''}`}>
          <span className="chip-dot" aria-hidden="true" />
          {LINK_TEXT[linkState]}
        </span>
      </header>

      <main className="phone-card">
        <div className={`finger ${on && covered ? 'finger-on' : ''}`}>
          <video ref={video} className="finger-view" muted playsInline />
        </div>
        {!on ? (
          <>
            <h1>Phone pulse sensor</h1>
            <p className="muted">This turns the rear camera into a pulse sensor for the check on the laptop.</p>
            <button className="primary big" onClick={() => void begin()}>
              Start the sensor
            </button>
          </>
        ) : (
          <>
            <h1>{covered ? 'Finger found. Keep it still.' : 'Cover the rear camera'}</h1>
            <p className="muted">{covered ? 'Light pressure, no movement.' : 'Rest a fingertip over the rear camera and the flash.'}</p>
            <div className="bpm-row">
              <span className={`bpm ${reading?.present ? 'bpm-on' : ''}`}>{reading?.present ? Math.round(reading.bpm) : '--'}</span>
              <span className="bpm-unit">
                beats per
                <br />
                minute
              </span>
            </div>
            <Wave values={reading?.wave ?? []} alive={!!reading?.present} />
            {!torch && <p className="small muted">This phone did not let the page turn on the flash. Use a bright room or hold a light behind the finger.</p>}
          </>
        )}
        {error && <p className="small warn">{error}</p>}
      </main>

      <p className="small muted phone-foot">
        {linkState === 'alone' && 'Open this page from the QR code on the check screen to pair it with a laptop.'}
        {linkState === 'connected' && 'Samples go straight to the laptop, not through the server.'}
      </p>
    </div>
  )
}

const LINK_TEXT: Record<string, string> = {
  alone: 'Not paired',
  connecting: 'Pairing',
  connected: 'Paired with the laptop',
  lost: 'The laptop disconnected',
  error: 'Pairing service unreachable',
}
