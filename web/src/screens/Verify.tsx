import QRCode from 'qrcode'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { DataPanel } from '../components/DataPanel'
import { Wave } from '../components/Wave'
import { connectDevice, connectDeviceOverNetwork, serialSupported, type PulseDevice } from '../sensors/device'
import { DEFAULT_SIM_CAPS } from '../sensors/device-types'
import { simulatedDevice } from '../sensors/device-sim'
import { FaceTracker } from '../sensors/face'
import { hostPhone, type PhoneHost, type PhoneStatus } from '../sensors/phone-link'
import { Series } from '../sensors/series'
import {
  CheckSession,
  IDLE,
  type Contestant,
  type Level,
  type PulseSourceKind,
  type ReplayData,
  type Snapshot,
} from '../session/session'
import { reacted } from '../signal/verdict'

const FAKE_VIDEO = '/attackers/fake.mp4'
const REPLAY_VIDEO = '/attackers/replay.webm'
const REPLAY_DATA = '/attackers/replay.json'

const PHONE_TEXT: Record<PhoneStatus, string> = {
  waiting: 'Scan the code with the phone',
  connected: 'Phone connected, finger on the camera',
  'finger-off': 'Phone connected: cover the rear camera and flash with a fingertip',
  lost: 'The phone disconnected',
  error: 'Could not reach the pairing service',
}

/** True when the address serves a real file of that kind (the dev server answers 200 for anything). */
async function exists(url: string, type: string): Promise<boolean> {
  try {
    const r = await fetch(url, { method: 'HEAD' })
    return r.ok && (r.headers.get('content-type') ?? '').startsWith(type)
  } catch {
    return false
  }
}

function download(name: string, blob: Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

export function Verify() {
  const [params] = useSearchParams()
  const returnTo = params.get('return')
  const [level, setLevel] = useState<Level>(params.get('level') === 'strong' ? 'strong' : 'quick')
  const [contestant, setContestant] = useState<Contestant>('human')
  const [pulseSource, setPulseSource] = useState<PulseSourceKind>('face')
  const [forge, setForge] = useState(false)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [cameraId, setCameraId] = useState('')
  const [cameraError, setCameraError] = useState('')
  const [phoneStatus, setPhoneStatus] = useState<PhoneStatus | null>(null)
  const [phoneQr, setPhoneQr] = useState('')
  const [phoneUrl, setPhoneUrl] = useState('')
  const [device, setDevice] = useState<PulseDevice | null>(null)
  const [deviceError, setDeviceError] = useState('')
  const [deviceUrl, setDeviceUrl] = useState(() => localStorage.getItem('pulse-device-url') ?? 'ws://raspberrypi.local:8765')
  const [preview, setPreview] = useState('')
  const [replay, setReplay] = useState<ReplayData | null>(null)
  const [hasFake, setHasFake] = useState(false)
  const [hasReplayVideo, setHasReplayVideo] = useState(false)
  const [s, setS] = useState<Snapshot>(IDLE)
  const [recording, setRecording] = useState<Blob | null>(null)

  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const session = useRef<CheckSession | null>(null)
  const phoneSeries = useRef(new Series())
  const phoneHost = useRef<PhoneHost | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)

  const running = s.phase !== 'idle' && s.phase !== 'done' && s.phase !== 'error'

  // Which attacker recordings has the team put in public/attackers?
  useEffect(() => {
    void exists(FAKE_VIDEO, 'video/').then(setHasFake)
    void exists(REPLAY_VIDEO, 'video/').then(setHasReplayVideo)
    fetch(REPLAY_DATA)
      .then((r) => r.json())
      .then((d: ReplayData) => setReplay(d?.frames?.t?.length ? d : null))
      .catch(() => setReplay(null))
  }, [])

  // The picture in the panel follows the contestant.
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false
    const stopCamera = () => {
      for (const t of stream.current?.getTracks() ?? []) t.stop()
      stream.current = null
    }
    if (contestant === 'human') {
      setCameraError('')
      navigator.mediaDevices
        ?.getUserMedia({
          audio: false,
          video: { deviceId: cameraId ? { exact: cameraId } : undefined, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        })
        .then(async (media) => {
          if (cancelled) return media.getTracks().forEach((t) => t.stop())
          stream.current = media
          el.removeAttribute('src')
          el.srcObject = media
          await el.play().catch(() => {})
          const all = await navigator.mediaDevices.enumerateDevices()
          setCameras(all.filter((d) => d.kind === 'videoinput'))
        })
        .catch((e: Error) => setCameraError(`No camera: ${e.message}`))
      if (!navigator.mediaDevices) setCameraError('This browser gives pages no camera here (the page must be on https or localhost).')
    } else {
      stopCamera()
      el.srcObject = null
      const src = contestant === 'fake' ? FAKE_VIDEO : hasReplayVideo ? REPLAY_VIDEO : ''
      if (src) {
        el.src = src
        el.loop = true
        void el.play().catch(() => {})
      } else {
        el.removeAttribute('src')
        el.load()
      }
    }
    return () => {
      cancelled = true
      stopCamera()
    }
  }, [contestant, cameraId, hasReplayVideo])

  // Pair a phone when it is chosen as the pulse sensor.
  useEffect(() => {
    if (pulseSource !== 'phone') return
    phoneSeries.current.clear()
    const host = hostPhone(phoneSeries.current, (status) => setPhoneStatus(status))
    phoneHost.current = host
    host.url
      .then(async (url) => {
        setPhoneUrl(url)
        setPhoneQr(await QRCode.toDataURL(url, { margin: 1, width: 220 }))
      })
      .catch(() => {})
    return () => {
      host.close()
      setPhoneQr('')
      setPhoneStatus(null)
    }
  }, [pulseSource])

  useEffect(() => () => session.current?.stop(), [])

  const start = useCallback(async () => {
    if (!video.current) return
    session.current?.stop()
    tracker.current ??= new FaceTracker()
    setRecording(null)

    // Keep the picture of a human run, so it can become the replay attacker.
    recorder.current = null
    if (contestant === 'human' && stream.current && typeof MediaRecorder !== 'undefined') {
      const chunks: Blob[] = []
      const rec = new MediaRecorder(stream.current, { mimeType: 'video/webm' })
      rec.ondataavailable = (e) => chunks.push(e.data)
      rec.onstop = () => setRecording(new Blob(chunks, { type: 'video/webm' }))
      rec.start()
      recorder.current = rec
    }

    const source: PulseSourceKind = contestant !== 'human' ? (contestant === 'replay' && replay ? replay.source : 'face') : pulseSource
    const run = new CheckSession({
      level,
      contestant,
      pulseSource: level === 'strong' && device?.hello.pulse ? 'device' : source,
      video: video.current,
      tracker: tracker.current,
      phoneSeries: phoneSeries.current,
      device,
      siteKey: params.get('siteKey') ?? 'pulse-demo',
      ctx: params.get('ctx') ?? '',
      forge,
      wrongContext: false,
      replay: contestant === 'replay' ? replay : null,
      onChange: (snapshot) => {
        setS(snapshot)
        if ((snapshot.phase === 'done' || snapshot.phase === 'error') && recorder.current?.state === 'recording') {
          recorder.current.stop()
        }
        if (snapshot.phase === 'done' && snapshot.server?.token) sessionStorage.setItem('pulse-token', snapshot.server.token)
      },
    })
    session.current = run
    sessionStorage.removeItem('pulse-token')
    await run.start()
  }, [contestant, device, forge, level, params, pulseSource, replay])

  const plugIn = async (overNetwork = false) => {
    setDeviceError('')
    try {
      const found = overNetwork ? await connectDeviceOverNetwork(deviceUrl) : await connectDevice()
      if (overNetwork) localStorage.setItem('pulse-device-url', deviceUrl)
      found.onPreview = setPreview
      setDevice(found)
    } catch (e) {
      setDeviceError(e instanceof Error ? e.message : String(e))
    }
  }

  const saveReplay = () => {
    if (!session.current) return
    download('replay.json', new Blob([JSON.stringify(session.current.exportReplay())], { type: 'application/json' }))
    if (recording) download('replay.webm', recording)
  }

  const blocked =
    level === 'strong' && !device
      ? 'Connect the Pulse device first'
      : contestant === 'replay' && !replay
        ? 'No replay recorded yet'
        : contestant === 'human' && cameraError && !device?.hello.camera
          ? cameraError
          : ''

  // Once the device has decided, its own reading is the one that counts.
  const shownBpm = s.deviceVerdict ? s.deviceVerdict.bpm : s.pulse?.present ? s.pulse.bpm : 0

  const rejected = s.phase === 'done' && s.server !== null && !s.server.ok
  const banner =
    s.phase !== 'done' || !s.verdict
      ? null
      : rejected
        ? { tone: 'bad', title: 'REJECTED BY THE SERVER', sub: s.server?.error === 'bad-signature' ? 'The verdict was changed after the device signed it.' : `Server said: ${s.server?.error}` }
        : s.verdict.pass
          ? { tone: 'good', title: level === 'strong' ? 'HUMAN · SIGNED' : 'HUMAN', sub: 'A living body answered in real time.' }
          : { tone: 'bad', title: 'NO BODY DETECTED', sub: 'Nothing here reacted the way a body does.' }

  return (
    <div className="verify">
      {s.flash && <div className={`flash flash-${s.flash}`} />}

      <header className="bar">
        <Link to="/" className="logo">
          PULSE
        </Link>
        <div className="seg" role="group" aria-label="Check level">
          <button className={level === 'quick' ? 'on' : ''} disabled={running} onClick={() => setLevel('quick')}>
            Quick check
          </button>
          <button className={level === 'strong' ? 'on' : ''} disabled={running} onClick={() => setLevel('strong')}>
            Strong check
          </button>
        </div>
        <label className="field">
          Contestant
          <select value={contestant} disabled={running} onChange={(e) => setContestant(e.target.value as Contestant)}>
            <option value="human">Human (live camera)</option>
            <option value="fake" disabled={!hasFake}>
              Simulated attacker: generated face{hasFake ? '' : ' (no video yet)'}
            </option>
            <option value="replay" disabled={!replay}>
              Simulated attacker: replay of a real person{replay ? '' : ' (not recorded yet)'}
            </option>
          </select>
        </label>
      </header>

      <main className="stage">
        <section className="panel picture">
          <video ref={video} className={contestant === 'human' ? 'mirrored' : ''} muted playsInline />
          {level === 'strong' && device?.hello.camera && preview && <img className="device-view mirrored" src={preview} alt="What the device's camera sees" />}
          <div className="picture-tags">
            <span className={`tag ${s.faceFound ? 'tag-ok' : ''}`}>{s.faceFound ? 'Face found' : 'No face'}</span>
            {contestant !== 'human' && <span className="tag tag-warn">Simulated attacker</span>}
            {device?.simulated && <span className="tag tag-warn">Simulated device</span>}
            {level === 'strong' && device?.hello.camera && <span className="tag tag-ok">Device camera</span>}
          </div>
          {contestant === 'human' && cameraError && <p className="notice">{cameraError}</p>}
          {contestant === 'replay' && !hasReplayVideo && <p className="notice">Replaying recorded sensor data (no video saved).</p>}
        </section>

        <section className="panel readout">
          <div className="heart">
            <span className={`bpm ${shownBpm ? 'bpm-on' : ''}`}>{shownBpm ? Math.round(shownBpm) : '--'}</span>
            <span className="unit">beats per minute</span>
          </div>
          <Wave values={s.pulse?.wave ?? []} alive={!!s.pulse?.present} />
          <p className="muted small">
            {s.deviceVerdict ? (s.deviceVerdict.bpm ? 'Pulse read and signed by the device' : 'The device found no pulse') : s.pulse?.present ? 'Pulse found' : (s.pulse?.reason ?? 'Waiting to start')}
          </p>

          <ol className="evidence">
            {s.stimuli.length === 0 && <li className="muted">Three stimuli will come at moments nobody can predict.</li>}
            {s.stimuli.map((e, i) => (
              <li key={i} className={reacted(e) ? 'hit' : 'miss'}>
                <span className="ev-name">
                  Stimulus {i + 1} · {e.side === 'L' ? 'left' : 'right'}
                </span>
                <span>{e.blinkMs !== null ? `blink ${Math.round(e.blinkMs)} ms` : 'no blink'}</span>
                <span>
                  {e.gazeMs !== null ? `eyes ${Math.round(e.gazeMs)} ms ${e.gazeToward ? 'toward it' : 'the wrong way'}` : 'eyes still'}
                </span>
                {e.deviceMs !== null && <span>device {Math.round(e.deviceMs)} ms</span>}
                {e.heartRateDelta !== null && (
                  <span>
                    heart {e.heartRateDelta >= 0 ? '+' : ''}
                    {e.heartRateDelta.toFixed(1)}
                  </span>
                )}
              </li>
            ))}
          </ol>

          {banner && (
            <div className={`verdict verdict-${banner.tone}`} role="status">
              <strong>{banner.title}</strong>
              <span>{banner.sub}</span>
              <ul>
                {s.verdict!.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {forge && level === 'strong' && s.deviceVerdict && (
                <p className="small">
                  The device signed "{s.deviceVerdict.pass ? 'pass' : 'fail'}, score {s.deviceVerdict.score}". The browser sent "pass, score 99"
                  with that signature.
                </p>
              )}
            </div>
          )}
          {s.phase === 'error' && <p className="notice">{s.message}</p>}

          <div className="actions">
            <button className="primary" disabled={running || !!blocked} onClick={() => void start()}>
              {s.phase === 'done' || s.phase === 'error' ? 'Run again' : running ? s.message || 'Running' : 'Start the check'}
            </button>
            {blocked && !running && <span className="muted small">{blocked}</span>}
            {running && <progress value={s.progress} max={1} />}
            {s.phase === 'done' && returnTo === 'bank' && s.server?.ok && (
              <Link className="button" to="/bank">
                Return to the bank
              </Link>
            )}
          </div>
        </section>
      </main>

      <section className="panel setup">
        <h2>Sensors</h2>
        <div className="setup-grid">
          <label className="field">
            Camera
            <select value={cameraId} disabled={running || contestant !== 'human'} onChange={(e) => setCameraId(e.target.value)}>
              <option value="">Default camera</option>
              {cameras.map((c) => (
                <option key={c.deviceId} value={c.deviceId}>
                  {c.label || 'Camera'}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Pulse from
            <select value={pulseSource} disabled={running || contestant !== 'human'} onChange={(e) => setPulseSource(e.target.value as PulseSourceKind)}>
              <option value="face">The face, through this camera</option>
              <option value="phone">A fingertip on a phone camera</option>
            </select>
          </label>
          {level === 'strong' && (
            <div className="field">
              Pulse device
              {device ? (
                <span>
                  {device.hello.id} connected ({[device.hello.camera && 'camera', device.hello.pulse && 'pulse', device.hello.gyro && 'motion', device.hello.touch && 'button'].filter(Boolean).join(', ')})
                </span>
              ) : (
                <span className="row">
                  <button disabled={!serialSupported} onClick={() => void plugIn()}>
                    Connect over USB
                  </button>
                  <input className="address" value={deviceUrl} onChange={(e) => setDeviceUrl(e.target.value)} aria-label="Device address on the network" />
                  <button onClick={() => void plugIn(true)}>Connect over the network</button>
                  {import.meta.env.DEV && (
                    <>
                      <button onClick={() => setDevice(simulatedDevice({ profile: 'living', caps: DEFAULT_SIM_CAPS }))}>Simulated device</button>
                      <button onClick={() => setDevice(simulatedDevice({ profile: 'deepfake', caps: DEFAULT_SIM_CAPS }))}>Simulated, sensor empty</button>
                    </>
                  )}
                </span>
              )}
              {!serialSupported && <span className="muted small">USB devices need Chrome or Edge on a computer.</span>}
              {deviceError && <span className="notice">{deviceError}</span>}
              {device && (
                <button disabled={running} onClick={() => void device.close().then(() => {
                  setDevice(null)
                  setPreview('')
                })}>
                  Disconnect
                </button>
              )}
            </div>
          )}
          {level === 'strong' && (
            <label className="check">
              <input type="checkbox" checked={forge} disabled={running} onChange={(e) => setForge(e.target.checked)} />
              Simulated attacker: change the device's verdict in the browser
            </label>
          )}
        </div>
        {pulseSource === 'phone' && contestant === 'human' && (
          <div className="phone-pair">
            {phoneQr ? <img src={phoneQr} alt="QR code that opens the phone sensor page" width={220} height={220} /> : <div className="qr-wait">Getting a pairing code</div>}
            <div>
              <p>{phoneStatus ? PHONE_TEXT[phoneStatus] : ''}</p>
              <p className="muted small">{phoneUrl}</p>
              <p className="muted small">Samples go straight from the phone to this page, not through the server.</p>
            </div>
          </div>
        )}
        {s.phase === 'done' && contestant === 'human' && (
          <p>
            <button onClick={saveReplay}>Save this run as the replay attacker</button>{' '}
            <span className="muted small">Put the two downloaded files in web/public/attackers/.</span>
          </p>
        )}
      </section>

      <DataPanel s={s} />
    </div>
  )
}
