import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Wave } from '../components/Wave'
import { Wordmark } from '../components/Wordmark'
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

/** SVG dual-needle dial contrasting True Physical Heading (Gyroscope) vs Magnetic Compass (Magnetometer). */
function DualCompass({ gyroDeg, magDeg, signedDiv, anomaly }: { gyroDeg: number; magDeg: number; signedDiv: number; anomaly: boolean }) {
  const cx = 76
  const cy = 76
  const r = 56
  const pt = (deg: number, radius = r) => {
    const rad = ((deg - 90) * Math.PI) / 180
    return { x: cx + radius * Math.cos(rad), y: cy + radius * Math.sin(rad) }
  }
  const gEnd = pt(gyroDeg, r - 6)
  const mEnd = pt(magDeg, r - 2)
  const arcSpan = Math.min(179, Math.abs(signedDiv))
  let wedgePath = ''
  if (arcSpan >= 2) {
    const startPt = pt(gyroDeg, r - 10)
    const endPt = pt(gyroDeg + signedDiv, r - 10)
    const sweep = signedDiv >= 0 ? 1 : 0
    wedgePath = `M ${cx} ${cy} L ${startPt.x.toFixed(1)} ${startPt.y.toFixed(1)} A ${r - 10} ${r - 10} 0 0 ${sweep} ${endPt.x.toFixed(1)} ${endPt.y.toFixed(1)} Z`
  }

  return (
    <svg className="dual-compass" viewBox="0 0 152 152" width="152" height="152" role="img" aria-label="True physics gyro needle versus magnetic compass needle">
      <circle cx={cx} cy={cy} r={r} fill="#ffffff" stroke="#e4e2dc" strokeWidth="2" />
      <text x={cx} y="15" textAnchor="middle" fill="#8a8a90" fontSize="10" fontFamily="monospace">N</text>
      <text x="140" y={cy + 3} textAnchor="middle" fill="#8a8a90" fontSize="10" fontFamily="monospace">E</text>
      <text x={cx} y="146" textAnchor="middle" fill="#8a8a90" fontSize="10" fontFamily="monospace">S</text>
      <text x="12" y={cy + 3} textAnchor="middle" fill="#8a8a90" fontSize="10" fontFamily="monospace">W</text>
      {wedgePath && <path d={wedgePath} fill={anomaly ? 'rgba(255, 59, 78, 0.28)' : 'rgba(242, 184, 75, 0.2)'} />}
      <line x1={cx} y1={cy} x2={gEnd.x} y2={gEnd.y} stroke="#1f9d63" strokeWidth="3.5" strokeLinecap="round" />
      <line x1={cx} y1={cy} x2={mEnd.x} y2={mEnd.y} stroke={anomaly ? '#ff3b4e' : '#f2b84b'} strokeWidth="2.5" strokeDasharray="4 3" strokeLinecap="round" />
      <circle cx={cx} cy={cy} r="4.5" fill="#17181c" />
    </svg>
  )
}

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
  const [preferPureGyro, setPreferPureGyro] = useState(true)
  const [buzzMs, setBuzzMs] = useState<number>(1400)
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
    const ctrl = startMagnetometer(
      (r) => {
        magDeltaRef.current = r.active && r.baselineUt !== null ? r.deltaUt : null
        setMag(r)
      },
      { preferPureGyro },
    )
    magCtrl.current = ctrl
    return () => {
      ctrl.stop()
      magCtrl.current = null
    }
  }, [tab, preferPureGyro])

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
        buzzDurationMs: buzzMs,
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
      <header className="topbar">
        <Wordmark />
        <span className={`chip ${linkState === 'connected' ? 'chip-ok' : ''}`}>
          <span className="chip-dot" aria-hidden="true" />
          {LINK_TEXT[linkState]}
        </span>
      </header>

      <div className="seg phone-tabs" role="group" aria-label="What the phone measures">
        <button className={tab === 'finger' ? 'on' : ''} aria-pressed={tab === 'finger'} onClick={() => setTab('finger')}>
          Pulse sensor
        </button>
        <button className={tab === 'haptic' ? 'on' : ''} aria-pressed={tab === 'haptic'} onClick={() => setTab('haptic')}>
          Hand and metal lab
        </button>
      </div>

      {tab === 'haptic' ? (
        <main className="phone-lab">
          <section className="phone-card lab-card">
            <div className="phone-card-head">
              <h2>1. True Physics (Gyro) vs. Magnetic Field</h2>
              {mag?.active && (
                <div className="row">
                  <button className="small-btn" onClick={() => setPreferPureGyro((v) => !v)}>
                    {preferPureGyro ? 'Pure 3D Gyro' : 'Game Rot'}
                  </button>
                  <button className="small-btn" onClick={() => magCtrl.current?.recalibrate()}>
                    Align needles
                  </button>
                </div>
              )}
            </div>
            <p className="muted small">
              Standard mobile browsers block the raw µT magnetometer by default: Android's fused compass filters out mild steel, so only strong
              magnets pull it in-browser. Use the <strong>Native Android OS-Enclave APK</strong> for raw µT metal/servo detection.
            </p>
            {mag?.active ? (
              <>
                {mag.mode === 'compass-gyro' && mag.headingDeg !== null && mag.gyroHeadingDeg !== null ? (
                  <div className="compass-grid">
                    <DualCompass
                      gyroDeg={mag.gyroHeadingDeg}
                      magDeg={mag.headingDeg}
                      signedDiv={mag.signedDivergenceDeg}
                      anomaly={mag.anomaly}
                    />
                    <div className="compass-readout mono small">
                      <div className="compass-line">
                        <span className="dot dot-gyro" />
                        <span>True physics (Gyro):</span>
                        <strong>{mag.gyroHeadingDeg.toFixed(0)}°</strong>
                      </div>
                      <div className="compass-line">
                        <span className={`dot ${mag.anomaly ? 'dot-bad' : 'dot-mag'}`} />
                        <span>Magnetic (Compass):</span>
                        <strong>{mag.headingDeg.toFixed(0)}°</strong>
                      </div>
                      <div className="compass-line">
                        <span>Altered by field:</span>
                        <strong className={mag.anomaly ? 'txt-bad' : 'txt-ok'}>
                          {mag.signedDivergenceDeg >= 0 ? '+' : ''}
                          {mag.signedDivergenceDeg.toFixed(1)}°
                        </strong>
                      </div>
                      <div className="compass-line">
                        <span>Field change rate:</span>
                        <strong>{mag.divergenceRateDps.toFixed(1)} °/s</strong>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="phone-mag-row">
                    <span className={`bpm ${mag.anomaly ? 'bpm-warn' : 'bpm-on'}`}>{mag.magnitudeUt.toFixed(1)}</span>
                    <span className="unit">
                      µT total · Δ {mag.deltaUt.toFixed(1)} µT {mag.baselineUt !== null ? `(base ${mag.baselineUt.toFixed(1)})` : '(calibrating…)'}
                    </span>
                  </div>
                )}
                <p className={mag.anomaly ? 'notice' : 'ok'} role="status">
                  {mag.classification === 'dynamic-metal'
                    ? 'DYNAMIC MAGNETIC SHIFT: Field is moving while phone is still (moving magnet / active motor / servo signature).'
                    : mag.classification === 'static-metal'
                      ? 'STATIC METAL OFFSET: Steady magnetic pull (ring, watch, MagSafe, or passive steel — triggers step-up to Pulse + Reflex).'
                      : 'ALIGNED · TRUE PHYSICS: Gyro and Magnetometer agree. Turn your hand: both needles move together. Bring metal near: dashed needle pulls away.'}
                </p>
                <p className="muted small mono">
                  {mag.mode === 'raw'
                    ? `X ${mag.x.toFixed(1)} · Y ${mag.y.toFixed(1)} · Z ${mag.z.toFixed(1)} µT`
                    : `True Physics: ${mag.gyroSource === '3d-relative' ? '3D Game Rotation (gyro-only)' : '3D Gravity-Projected Gyro'} vs AKM09918 Compass · ${mag.samples} readings`}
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

          <section className="phone-card lab-card">
            <div className="phone-card-head">
              <h2>2. Haptic Body-Resonance Probe</h2>
              <div className="seg" role="group" aria-label="Buzz duration">
                <button className={`small-btn ${buzzMs === 1400 ? 'on' : ''}`} disabled={probing} onClick={() => setBuzzMs(1400)}>
                  1.4 s buzz
                </button>
                <button className={`small-btn ${buzzMs === 250 ? 'on' : ''}`} disabled={probing} onClick={() => setBuzzMs(250)}>
                  0.25 s buzz
                </button>
              </div>
            </div>
            <p className="muted small">
              Fires a random {(buzzMs / 1000).toFixed(2)} s buzz and reads your Bosch IMU (accelerometer + gyro) to separate a living hand/body from a rigid table.
            </p>
            <button className="primary" disabled={probing} onClick={() => void runProbe()}>
              {probing ? probePhase || 'Measuring…' : `Run ${(buzzMs / 1000 + 1.4).toFixed(1)}s Haptic Test`}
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
        </main>
      ) : (
        <main className="phone-card">
          <div className={`finger ${on && covered ? 'finger-on' : ''}`}>
            <video ref={video} className="finger-view" muted playsInline />
          </div>
          {!on ? (
            <>
              <h1>Phone pulse sensor</h1>
              <p className="muted">This turns the rear camera into a pulse sensor for the check on the laptop.</p>
              <button className="primary big" disabled={starting} onClick={() => void beginFinger()}>
                {starting ? 'Starting the camera' : 'Start the sensor'}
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
      )}

      <p className="small muted phone-foot">
        {tab === 'haptic'
          ? 'Everything here is measured and judged on this phone. Nothing is sent.'
          : linkState === 'connected'
            ? 'Samples go straight to the laptop, not through the server.'
            : linkState === 'alone'
              ? 'Open this page from the QR code on the check screen to pair it with a laptop.'
              : ''}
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
