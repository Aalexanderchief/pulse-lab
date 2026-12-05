import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Wave } from '../components/Wave'
import { startFinger, type FingerSensor } from '../sensors/finger'
import {
  magnetometerSupported,
  runHapticProbe,
  startMagnetometer,
  type HapticResult,
  type MagController,
  type MagReading,
} from '../sensors/haptic'
import { joinLaptop, type PhoneClient } from '../sensors/phone-link'
import { Series } from '../sensors/series'
import { CONFIG } from '../signal/config'
import { analysePulse, type PulseReading } from '../signal/peaks'

type PhoneTab = 'haptic' | 'finger'

/** Phone page: 2-second Haptic Grip + Magnetometer live test AND rear-camera fingertip pulse sensor. */
export function Phone() {
  const [params] = useSearchParams()
  const peerId = params.get('peer')
  const [tab, setTab] = useState<PhoneTab>(peerId ? 'finger' : 'haptic')

  // --- Fingertip camera pulse state ---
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

  // --- Haptic + Magnetometer lab state ---
  const magCtrl = useRef<MagController | null>(null)
  const magDeltaRef = useRef<number | null>(null)
  const [mag, setMag] = useState<MagReading | null>(null)
  const [probing, setProbing] = useState(false)
  const [probePhase, setProbePhase] = useState('')
  const [probeError, setProbeError] = useState('')
  const [result, setResult] = useState<HapticResult | null>(null)
  const [history, setHistory] = useState<{ at: string; r: HapticResult }[]>([])

  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
      sensor.current?.stop()
      link.current?.close()
      magCtrl.current?.stop()
    }
  }, [])

  // Start live Magnetometer automatically while on the haptic tab.
  useEffect(() => {
    if (tab !== 'haptic') {
      magCtrl.current?.stop()
      magCtrl.current = null
      return
    }
    const ctrl = startMagnetometer((r) => {
      magDeltaRef.current = r.active && r.baselineUt !== null ? r.deltaUt : null
      setMag(r)
    })
    magCtrl.current = ctrl
    return () => {
      ctrl.stop()
      magCtrl.current = null
    }
  }, [tab])

  const beginFinger = async () => {
    if (!video.current) return
    setError('')
    setStarting(true)
    link.current?.close()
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
      if (left.current) return sensor.current.stop()
      setTorch(sensor.current.torch)
      setOn(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(false)
    }
  }

  const runProbe = async () => {
    setProbeError('')
    setProbing(true)
    setProbePhase('Starting…')
    try {
      const r = await runHapticProbe({
        onPhase: setProbePhase,
        readMagDelta: () => magDeltaRef.current,
      })
      if (left.current) return
      setResult(r)
      setHistory((prev) => [{ at: new Date().toLocaleTimeString(), r }, ...prev].slice(0, 5))
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e))
    } finally {
      setProbing(false)
      setProbePhase('')
    }
  }

  return (
    <div className="phone">
      <div className="phone-head">
        <h1 className="logo">PULSE</h1>
        <span className="badge badge-good">Local sensors only · 0 B sent</span>
      </div>

      <div className="seg phone-tabs" role="group" aria-label="Phone sensor mode">
        <button className={tab === 'haptic' ? 'on' : ''} onClick={() => setTab('haptic')}>
          2s Haptic + Mag
        </button>
        <button className={tab === 'finger' ? 'on' : ''} onClick={() => setTab('finger')}>
          Finger Pulse
        </button>
      </div>

      {tab === 'haptic' ? (
        <>
          <section className="panel phone-card">
            <div className="phone-card-head">
              <h2>1. Live Magnetometer</h2>
              {mag?.active && (
                <button className="small-btn" onClick={() => magCtrl.current?.recalibrate()}>
                  Zero in hand
                </button>
              )}
            </div>
            <p className="muted small">
              Standard mobile browsers block the raw µT magnetometer by default: Android's fused compass filters out mild steel, so only strong
              magnets pull it in-browser. Use the <strong>Native Android OS-Enclave APK</strong> for raw µT metal/servo detection.
            </p>
            {mag?.active ? (
              <>
                <div className="phone-mag-row">
                  <span className={`bpm ${mag.anomaly ? 'bpm-warn' : 'bpm-on'}`}>
                    {mag.mode === 'raw' ? mag.magnitudeUt.toFixed(1) : `${mag.headingAnomalyDeg.toFixed(1)}°`}
                  </span>
                  <span className="unit">
                    {mag.mode === 'raw'
                      ? `µT total · Δ ${mag.deltaUt.toFixed(1)} µT ${mag.baselineUt !== null ? `(base ${mag.baselineUt.toFixed(1)})` : '(calibrating…)'}`
                      : `compass-vs-gyro drift · heading ${(mag.headingDeg ?? 0).toFixed(0)}° (AKM09918 vs BMI160)`}
                  </span>
                </div>
                <p className={mag.anomaly ? 'notice' : 'ok'} role="status">
                  {mag.anomaly
                    ? 'WARN: Ferromagnetic / actuator anomaly detected! (Magnetic field shifted without physical rotation)'
                    : `Clean field (human hand / Earth field). Tap "Zero in hand", hold still, then bring ${mag.mode === 'raw' ? 'metal/laptop/magnet' : 'a strong magnet'} near the back.`}
                </p>
                <p className="muted small mono">
                  {mag.mode === 'raw'
                    ? `X ${mag.x.toFixed(1)} · Y ${mag.y.toFixed(1)} · Z ${mag.z.toFixed(1)} µT`
                    : `Mode: Compass-vs-Gyro (zero-flag Chrome fallback) · ${mag.samples} readings`}
                </p>
              </>
            ) : (
              <>
                <p className="notice">
                  {mag?.error ||
                    (!magnetometerSupported()
                      ? 'This browser exposes no magnetic/compass sensor.'
                      : 'Starting magnetic sensor…')}
                </p>
              </>
            )}
          </section>

          <section className="panel phone-card">
            <h2>2. 2-Second Haptic Grip Probe</h2>
            <p className="muted small">
              Fires a random 220 ms buzz and reads your Bosch IMU (accelerometer + gyro) to separate a living hand from a rigid table.
            </p>
            <button className="primary" disabled={probing} onClick={() => void runProbe()}>
              {probing ? probePhase || 'Measuring…' : 'Run 2s Haptic Test'}
            </button>
            {probeError && (
              <p className="notice" role="alert">
                {probeError}
              </p>
            )}

            {result && (
              <div className="phone-result">
                <div
                  className={`verdict ${result.verdict === 'hand' ? (mag?.anomaly ? 'verdict-warn' : 'verdict-good') : 'verdict-bad'}`}
                  role="status"
                >
                  <strong>
                    {result.verdict === 'hand' && mag?.anomaly ? 'HAND + MAGNETIC WARN' : result.title}
                  </strong>
                  <span>{result.summary}</span>
                </div>

                <Wave values={result.wave} alive={result.verdict === 'hand'} />

                <dl className="phone-metrics mono small">
                  <dt>IMU rate</dt>
                  <dd>
                    {result.sampleRateHz.toFixed(0)} Hz ({result.sampleCount} samples)
                  </dd>
                  <dt>Rest gyro tremor</dt>
                  <dd>{result.restGyroRms.toFixed(2)} °/s</dd>
                  <dt>Rest accel tremor</dt>
                  <dd>{result.restAccelRms.toFixed(3)} m/s²</dd>
                  <dt>Buzz amplitude</dt>
                  <dd>{result.buzzRms.toFixed(3)} m/s²</dd>
                  <dt>Ring-down ratio</dt>
                  <dd>{result.dampingRatio.toFixed(2)}× ({result.ringDownRms.toFixed(3)} m/s²)</dd>
                  <dt>Grip flinch</dt>
                  <dd>{result.flinchMs !== null ? `${result.flinchMs} ms` : 'none'}</dd>
                  {result.magPeakDeltaUt !== null && (
                    <>
                      <dt>Peak mag Δ</dt>
                      <dd>{result.magPeakDeltaUt.toFixed(1)} µT</dd>
                    </>
                  )}
                </dl>
              </div>
            )}

            {history.length > 1 && (
              <div className="phone-history">
                <p className="muted small">Recent runs (compare Hand vs. Table):</p>
                <ul className="mono small">
                  {history.map((h, i) => (
                    <li key={i}>
                      {h.at} · <strong>{h.r.verdict.toUpperCase()}</strong> · gyro {h.r.restGyroRms.toFixed(2)}°/s · buzz {h.r.buzzRms.toFixed(2)} · damp{' '}
                      {h.r.dampingRatio.toFixed(2)}×
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </>
      ) : (
        <section className="panel phone-card">
          <video ref={video} className="finger-view" muted playsInline />
          {!on ? (
            <>
              <p>This turns the phone's rear camera into a pulse sensor.</p>
              <button className="primary" disabled={starting} onClick={() => void beginFinger()}>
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
              {!torch && (
                <p className="muted small">This phone did not let the page turn on the flash. Use a bright room or hold a light behind the finger.</p>
              )}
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
        </section>
      )}
    </div>
  )
}
