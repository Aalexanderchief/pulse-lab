import QRCode from 'qrcode'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { TokenPayload } from '../../server/protocol'
import { AxesPanel } from '../components/AxesPanel'
import { DataPanel } from '../components/DataPanel'
import { PipelineView } from '../components/PipelineView'
import { Wave } from '../components/Wave'
import {
  COFFEE_RAW,
  COFFEE_SUMMARY,
  MERIDIAN_SITE_KEY,
  MERIDIAN_WIRE_RAW,
  MERIDIAN_WIRE_SUMMARY,
  sha256Hex,
  shortHash,
} from '../lib/ctx'
import { connectDevice, connectDeviceOverNetwork, serialSupported, type DeviceHandlers, type PulseDevice } from '../sensors/device'
import { DEFAULT_SIM_CAPS, type DeviceHello, type SimCaps, type SimProfile } from '../sensors/device-types'
import { simulatedDevice } from '../sensors/device-sim'
import { FaceTracker } from '../sensors/face'
import { hostPhone, type PhoneHost, type PhoneStatus } from '../sensors/phone-link'
import { Series } from '../sensors/series'
import {
  CheckSession,
  IDLE,
  isAndroidEnclave,
  type Contestant,
  type Level,
  type PulseSourceKind,
  type ReplayData,
  type Snapshot,
} from '../session/session'

const FAKE_VIDEO = '/attackers/fake.mp4'
const REPLAY_VIDEO = '/attackers/replay.webm'
const REPLAY_DATA = '/attackers/replay.json'
const NO_MEDIA = 'This browser gives pages no camera here (the page must be on https or localhost).'
/** The Android app listens on the phone's loopback; adb forwards this laptop's port to it. */
const ANDROID_URL = 'ws://localhost:8765'
const ANDROID_FORWARD = 'adb forward tcp:8765 tcp:8765'
const ANDROID_BADGE = 'Android OS-Enclave (live raw sensors)'

type Attack = 'none' | 'deepfake' | 'replay' | 'forge' | 'wrong-context'

const SPEEDS: { level: Level; name: string; time: string }[] = [
  { level: 'fast', name: 'Fast', time: '(2-3s)' },
  { level: 'quick', name: 'Quick', time: '(~12s)' },
  { level: 'strong', name: 'Strong Enclave', time: '(~12s)' },
]

const PROFILES: { id: SimProfile; name: string; note: string }[] = [
  { id: 'living', name: 'Living human', note: 'Pulse, startle and reflexes on time. All attached axes should pass.' },
  {
    id: 'augmented',
    name: 'Augmented human (pacemaker)',
    note: '2080: a flat heart rhythm marks cardio WARN. Reflex and physicality have to carry the quorum.',
  },
  { id: 'deepfake', name: 'Simulated AI deepfake', note: 'A screen showing a generated face: no pulse, no reflex, no body.' },
  { id: 'replay', name: 'Simulated replay', note: 'A recording of a real person: a pulse, but reactions at the wrong moments.' },
  {
    id: 'revoked',
    name: 'Revoked device',
    note: 'A good local check from a withdrawn device. The server should refuse it (REVOKED_DEVICES).',
  },
]

const CAPS: { key: keyof SimCaps; name: string }[] = [
  { key: 'camera', name: 'USB Cam' },
  { key: 'ir', name: 'IR Cam' },
  { key: 'pulse', name: 'Analog Pulse' },
  { key: 'gyro', name: 'Gyro' },
  { key: 'leds', name: 'GPIO LEDs' },
]

const ATTACKS: { id: Exclude<Attack, 'none'>; name: string; short: string; expect: string }[] = [
  { id: 'deepfake', name: 'AI deepfake', short: 'Generated face', expect: 'Expected: no live body is found.' },
  { id: 'replay', name: 'Human replay', short: 'Recorded person', expect: 'Expected: the recording cannot answer on time.' },
  { id: 'forge', name: 'Browser-forged verdict', short: 'Rewrite to "pass 99"', expect: 'Expected: the server rejects it, bad-signature.' },
  {
    id: 'wrong-context',
    name: 'Wrong-context swap',
    short: 'EUR 5 coffee → EUR 250k wire',
    expect: 'The screen shows the wire, the signature covers a coffee. Expected: the bank rejects it, context-mismatch.',
  },
]

const SERVER_ERRORS: Record<string, string> = {
  'device-revoked': "This device is on the server's revocation list.",
  'bad-signature': "The signature does not match this device's key.",
  'too-fast': 'The answer came back faster than any real check can.',
  'challenge-expired': 'The challenge expired before the verdict arrived.',
}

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

/** Reads the token's claims for display. Only the server can tell whether the token is genuine. */
function readClaims(token: string | undefined): TokenPayload | null {
  if (!token) return null
  try {
    return JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))) as TokenPayload
  } catch {
    return null
  }
}

/** Records the picture of a run where the browser can; null where it cannot. */
function startRecorder(stream: MediaStream, done: (video: Blob) => void): MediaRecorder | null {
  if (typeof MediaRecorder === 'undefined') return null
  const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t))
  if (!mimeType) return null
  try {
    const chunks: Blob[] = []
    const rec = new MediaRecorder(stream, { mimeType })
    rec.ondataavailable = (e) => chunks.push(e.data)
    rec.onstop = () => done(new Blob(chunks, { type: 'video/webm' }))
    rec.start()
    return rec
  } catch {
    return null
  }
}

/** Calls `lost` when the device drops, whether or not a check has its own handlers attached. */
function watchForLoss(device: PulseDevice, lost: () => void): void {
  const wrap = (h: DeviceHandlers): DeviceHandlers => ({
    ...h,
    onLost: () => {
      lost()
      h.onLost?.()
    },
  })
  let current = wrap(device.handlers)
  Object.defineProperty(device, 'handlers', {
    configurable: true,
    get: () => current,
    set: (h: DeviceHandlers) => {
      current = wrap(h)
    },
  })
}

/** The hello message has no field for the magnetometer or vibrator; every Android enclave uses both. */
function androidSensors(h: DeviceHello): string[] {
  return [h.gyro && 'gyro', h.touch && 'touch', 'raw µT magnetometer', 'haptic motor'].filter((x): x is string => !!x)
}

function sensorNames(h: DeviceHello): string {
  if (isAndroidEnclave(h) && !h.sim) return androidSensors(h).join(', ')
  return [h.camera && 'camera', h.ir && 'IR', h.pulse && 'pulse', h.gyro && 'motion', h.touch && 'button', h.leds && 'LEDs']
    .filter(Boolean)
    .join(', ')
}

export function Verify() {
  const [params, setParams] = useSearchParams()
  const returnTo = params.get('return')
  const siteKey = params.get('siteKey') ?? 'pulse-demo'
  const ctxParam = params.get('ctx') ?? ''
  const summaryParam = params.get('summary') ?? ''

  const [level, setLevel] = useState<Level>(() => {
    const wanted = params.get('level')
    return wanted === 'fast' || wanted === 'strong' ? wanted : 'quick'
  })
  const [attack, setAttack] = useState<Attack>(() => (params.get('attack') === 'wrong-context' ? 'wrong-context' : 'none'))
  const [profile, setProfile] = useState<SimProfile>('living')
  const [caps, setCaps] = useState<SimCaps>(DEFAULT_SIM_CAPS)
  const [pulseSource, setPulseSource] = useState<PulseSourceKind>('face')
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [cameraId, setCameraId] = useState('')
  const [cameraFailure, setCameraFailure] = useState<{ key: string; message: string } | null>(null)
  const [phoneStatus, setPhoneStatus] = useState<PhoneStatus | null>(null)
  const [phoneQr, setPhoneQr] = useState('')
  const [phoneUrl, setPhoneUrl] = useState('')
  const [realDevice, setRealDevice] = useState<PulseDevice | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [deviceError, setDeviceError] = useState('')
  const [deviceUrl, setDeviceUrl] = useState(() => localStorage.getItem('pulse-device-url') ?? 'ws://raspberrypi.local:8765')
  const [pairingToken, setPairingToken] = useState('')
  const [preview, setPreview] = useState('')
  const [replay, setReplay] = useState<ReplayData | null>(null)
  const [hasFake, setHasFake] = useState(false)
  const [hasReplayVideo, setHasReplayVideo] = useState(false)
  const [hashes, setHashes] = useState<{ wire: string; coffee: string } | null>(null)
  const [s, setS] = useState<Snapshot>(IDLE)
  const [recording, setRecording] = useState<Blob | null>(null)

  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const session = useRef<CheckSession | null>(null)
  const phoneSeries = useRef(new Series())
  const phoneHost = useRef<PhoneHost | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const simRun = useRef<PulseDevice | null>(null)
  const attached = useRef<PulseDevice | null>(null)
  const mounted = useRef(true)

  const running = s.phase !== 'idle' && s.phase !== 'done' && s.phase !== 'error'
  const strong = level === 'strong'

  // Without real hardware, a Strong check runs on the virtual enclave; an attack picks its body.
  const simProfile: SimProfile = attack === 'deepfake' || attack === 'forge' ? 'deepfake' : attack === 'replay' ? 'replay' : profile
  const virtualHello = useMemo(() => simulatedDevice({ profile: simProfile, caps }).hello, [simProfile, caps])
  const hello = realDevice?.hello ?? virtualHello
  const usingVirtual = strong && !realDevice
  const deviceJudgesEyes = strong && !!hello.camera
  const androidLive = !!realDevice && !realDevice.simulated && isAndroidEnclave(realDevice.hello)
  const androidOwnsCheck = strong && androidLive
  // Browser-only attackers are videos on this page. In Strong the device is the judge instead.
  const contestant: Contestant = strong ? 'human' : attack === 'deepfake' ? 'fake' : attack === 'replay' ? 'replay' : 'human'

  const cameraKey = `${contestant}|${cameraId}`
  const cameraError =
    contestant !== 'human' ? '' : !navigator.mediaDevices ? NO_MEDIA : cameraFailure?.key === cameraKey ? cameraFailure.message : ''

  // Which attacker recordings has the team put in public/attackers?
  useEffect(() => {
    void exists(FAKE_VIDEO, 'video/').then(setHasFake)
    void exists(REPLAY_VIDEO, 'video/').then(setHasReplayVideo)
    fetch(REPLAY_DATA)
      .then((r) => r.json())
      .then((d: ReplayData) => setReplay(d?.frames?.t?.length ? d : null))
      .catch(() => setReplay(null))
    Promise.all([sha256Hex(MERIDIAN_WIRE_RAW), sha256Hex(COFFEE_RAW)])
      .then(([wire, coffee]) => setHashes({ wire, coffee }))
      .catch(() => setHashes(null)) // No WebCrypto outside https and localhost.
  }, [])

  // The picture in the panel follows the contestant.
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false
    const key = `${contestant}|${cameraId}`
    const stopCamera = () => {
      for (const t of stream.current?.getTracks() ?? []) t.stop()
      stream.current = null
    }
    if (contestant === 'human') {
      navigator.mediaDevices
        ?.getUserMedia({
          audio: false,
          video: { deviceId: cameraId ? { exact: cameraId } : undefined, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        })
        .then(async (media) => {
          if (cancelled) return media.getTracks().forEach((t) => t.stop())
          setCameraFailure(null)
          stream.current = media
          el.removeAttribute('src')
          el.srcObject = media
          await el.play().catch(() => {})
          const all = await navigator.mediaDevices.enumerateDevices()
          setCameras(all.filter((d) => d.kind === 'videoinput'))
        })
        .catch((e: Error) => {
          if (!cancelled) setCameraFailure({ key, message: `No camera: ${e.message}` })
        })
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
      setPhoneUrl('')
      setPhoneStatus(null)
    }
  }, [pulseSource])

  // Leaving the screen ends the run and releases every device.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      session.current?.stop()
      session.current = null
      if (recorder.current?.state === 'recording') recorder.current.stop()
      void simRun.current?.close()
      void attached.current?.close()
      attached.current = null
    }
  }, [])

  const dropRecorder = () => {
    const rec = recorder.current
    recorder.current = null
    if (!rec) return
    rec.onstop = null
    if (rec.state === 'recording') rec.stop()
  }

  /** Clears the last result, so a banner never describes settings it did not come from. */
  const resetRun = () => {
    session.current?.stop()
    session.current = null
    dropRecorder()
    void simRun.current?.close()
    simRun.current = null
    setRecording(null)
    setS(IDLE)
  }

  const start = async () => {
    if (!video.current) return
    resetRun()
    tracker.current ??= new FaceTracker()
    sessionStorage.removeItem('pulse-token')

    // Keep the picture of a human run, so it can become the replay attacker.
    if (contestant === 'human' && stream.current) recorder.current = startRecorder(stream.current, setRecording)

    let device: PulseDevice | null = null
    if (strong) {
      device = realDevice
      if (!device) device = simRun.current = simulatedDevice({ profile: simProfile, caps })
    }
    const source: PulseSourceKind = contestant === 'replay' && replay ? replay.source : contestant === 'fake' ? 'face' : pulseSource
    const run: CheckSession = new CheckSession({
      level,
      contestant,
      pulseSource: device?.hello.pulse ? 'device' : source,
      video: video.current,
      tracker: tracker.current,
      phoneSeries: phoneSeries.current,
      device,
      siteKey,
      ctx: ctxParam,
      forge: strong && attack === 'forge',
      wrongContext: attack === 'wrong-context',
      replay: contestant === 'replay' ? replay : null,
      onChange: (snapshot) => {
        if (session.current !== run) return
        setS(snapshot)
        if (snapshot.phase !== 'done' && snapshot.phase !== 'error') return
        if (recorder.current?.state === 'recording') recorder.current.stop()
        void simRun.current?.close()
        if (snapshot.phase === 'done' && snapshot.server?.token) sessionStorage.setItem('pulse-token', snapshot.server.token)
      },
    })
    session.current = run
    await run.start()
  }

  const chooseLevel = (next: Level) => {
    resetRun()
    setLevel(next)
    setAttack('none')
  }

  const chooseProfile = (next: SimProfile) => {
    resetRun()
    setProfile(next)
    setAttack((a) => (a === 'wrong-context' ? a : 'none'))
  }

  const toggleCap = (key: keyof SimCaps) => {
    resetRun()
    setCaps((c) => ({ ...c, [key]: !c[key] }))
  }

  const hasRecording = (id: Attack) => (id === 'deepfake' ? hasFake : id === 'replay' ? !!replay : false)

  const attackBlocked = (id: Attack): string => {
    if ((id === 'deepfake' || id === 'replay') && realDevice && (strong || !hasRecording(id))) {
      return 'Disconnect the real device to run a simulated body'
    }
    if (id === 'wrong-context' && !hashes) return 'Needs https or localhost'
    return ''
  }

  const toggleAttack = (id: Exclude<Attack, 'none'>) => {
    resetRun()
    if (attack === id) return setAttack('none')
    if (id === 'forge') setLevel('strong')
    // With no recording on this laptop, the virtual enclave plays the attacker.
    if ((id === 'deepfake' || id === 'replay') && !hasRecording(id)) setLevel('strong')
    if (id === 'wrong-context' && hashes) {
      setLevel('strong')
      if (!ctxParam) {
        setParams(
          { level: 'strong', return: 'bank', siteKey: MERIDIAN_SITE_KEY, ctx: hashes.wire, summary: MERIDIAN_WIRE_SUMMARY },
          { replace: true },
        )
      }
    }
    setAttack(id)
  }

  const dropDevice = (device: PulseDevice, message: string) => {
    if (attached.current !== device) return
    attached.current = null
    // A finished result belongs to the device that left. A run still going reports the loss itself.
    const phase = session.current?.snapshot.phase
    if (!phase || phase === 'done' || phase === 'error') resetRun()
    setRealDevice(null)
    setPreview('')
    setDeviceError(message)
    void device.close()
  }

  const plugIn = async (link: 'usb' | 'network' | 'android' = 'usb') => {
    setDeviceError('')
    setConnecting(true)
    try {
      // The Android link gets no Pi token, and leaves the saved Pi address alone.
      const found =
        link === 'android'
          ? await connectDeviceOverNetwork(ANDROID_URL)
          : link === 'network'
            ? await connectDeviceOverNetwork(deviceUrl.trim(), pairingToken.trim() || undefined)
            : await connectDevice()
      if (!mounted.current) return void found.close()
      if (link === 'network') localStorage.setItem('pulse-device-url', deviceUrl.trim())
      watchForLoss(found, () => dropDevice(found, 'The Pulse device disconnected. Back on the virtual enclave.'))
      found.onPreview = setPreview
      resetRun()
      attached.current = found
      setRealDevice(found)
      setLevel('strong')
      setAttack((a) => (a === 'deepfake' || a === 'replay' ? 'none' : a))
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setDeviceError(link === 'android' ? `${message} Open the Pulse OS-Enclave app on the phone, then run: ${ANDROID_FORWARD}` : message)
    } finally {
      setConnecting(false)
    }
  }

  const saveReplay = () => {
    if (!session.current) return
    download('replay.json', new Blob([JSON.stringify(session.current.exportReplay())], { type: 'application/json' }))
    if (recording) download('replay.webm', recording)
  }

  const blocked = strong ? '' : contestant === 'replay' && !replay ? 'No replay recorded yet' : cameraError

  // An enclave that does not measure a pulse must not borrow the webcam's reading.
  const pulseUnmeasured = s.deviceVerdict ? s.deviceVerdict.axes?.cardio === 'na' : androidOwnsCheck && !hello.pulse

  // Once the device has decided, its own reading is the one that counts.
  const shownBpm = pulseUnmeasured
    ? 0
    : s.deviceVerdict
      ? s.deviceVerdict.bpm
      : s.pulse && (s.pulse.present || s.pulse.rhythm === 'regular')
        ? s.pulse.bpm
        : 0

  // The server's token is the authority; the browser's own verdict is only a fallback.
  const claims = readClaims(s.server?.token)
  const banner = (() => {
    if (s.phase !== 'done' || !s.verdict) return null
    if (s.server && !s.server.ok) {
      const error = s.server.error ?? 'unknown'
      return {
        tone: 'bad',
        title: 'REJECTED BY THE SERVER',
        sub:
          error === 'bad-signature' && attack === 'forge'
            ? 'The verdict was changed after the device signed it.'
            : (SERVER_ERRORS[error] ?? 'The server refused this answer.'),
        code: error,
      }
    }
    const rpStep = s.pipeline.find((p) => p.stage === 'siteverify')
    if (rpStep?.status === 'fail') {
      const code = rpStep.detail ?? 'context-mismatch'
      return {
        tone: 'bad',
        title: 'REJECTED BY THE RELYING PARTY',
        sub:
          code === 'context-mismatch'
            ? 'The signature is valid, but it was bound to a different transaction (€5 coffee ≠ €250,000 wire).'
            : code === 'site-mismatch'
              ? 'The signature was issued for a different site.'
              : 'The relying party rejected this token.',
        code,
      }
    }
    return (claims?.pass ?? s.verdict.pass)
      ? { tone: 'good', title: strong ? 'HUMAN · SIGNED' : 'HUMAN', sub: 'A living body answered in real time.', code: '' }
      : { tone: 'bad', title: 'NO LIVE BODY DETECTED', sub: 'Nothing here answered the way a living body does.', code: '' }
  })()

  const knownSummary = !hashes ? '' : ctxParam === hashes.wire ? MERIDIAN_WIRE_SUMMARY : ctxParam === hashes.coffee ? COFFEE_SUMMARY : ''
  const runCtx = s.challenge?.ctx ?? claims?.ctx
  const nextCtx = attack === 'wrong-context' ? (hashes?.coffee ?? '') : ctxParam
  const armed = ATTACKS.find((a) => a.id === attack)

  return (
    <div className="verify">
      {s.flash && <div className={`flash flash-${s.flash}`} />}

      <header className="bar">
        <Link to="/" className="logo">
          PULSE
        </Link>
        <div className="seg" role="group" aria-label="Check speed">
          {SPEEDS.map((v) => (
            <button key={v.level} className={level === v.level ? 'on' : ''} aria-pressed={level === v.level} disabled={running} onClick={() => chooseLevel(v.level)}>
              <span>{v.name}</span> <small>{v.time}</small>
            </button>
          ))}
        </div>
        <Link to="/bank" className="button">
          Meridian Bank demo
        </Link>
      </header>

      {(ctxParam || summaryParam) && (
        <section className={`txn ${attack === 'wrong-context' ? 'txn-attack' : ''}`} aria-label="Transaction being approved">
          <div>
            <span className="txn-who">{siteKey === MERIDIAN_SITE_KEY ? 'Meridian Bank' : siteKey} · you are approving</span>
            <strong>{knownSummary || summaryParam || 'An unnamed transaction'}</strong>
          </div>
          <div className="txn-ctx">
            <code title={ctxParam || undefined}>ctx {shortHash(ctxParam)}</code>
            <span className={knownSummary ? 'ok' : 'notice'}>{knownSummary ? 'text matches ctx hash' : 'text not verified against ctx'}</span>
          </div>
          {attack === 'wrong-context' && (
            <p className="notice">
              Simulated attack: this screen still shows the line above, but the challenge asks for “{COFFEE_SUMMARY}”.
            </p>
          )}
        </section>
      )}

      <PipelineView
        steps={s.pipeline}
        ctx={runCtx ?? nextCtx}
        ctxRequested={runCtx === undefined}
        siteKey={claims?.siteKey ?? s.challenge?.siteKey ?? siteKey}
        deviceId={strong ? (s.deviceVerdict?.deviceId ?? hello.id) : ''}
        rawBytesSent={s.rawBytesSent}
      />

      <main className="stage">
        <section className="panel picture">
          <video ref={video} className={contestant === 'human' ? 'mirrored' : ''} muted playsInline />
          {strong && realDevice?.hello.camera && preview && <img className="device-view mirrored" src={preview} alt="What the device's camera sees" />}
          <div className="picture-tags">
            {androidOwnsCheck && <span className="tag tag-ok">{ANDROID_BADGE}</span>}
            {deviceJudgesEyes ? (
              <span className="tag tag-ok">{usingVirtual ? 'Virtual device camera' : 'Device camera'}</span>
            ) : androidOwnsCheck ? null : (
              s.phase !== 'idle' && <span className={`tag ${s.faceFound ? 'tag-ok' : ''}`}>{s.faceFound ? 'Face found' : 'No face'}</span>
            )}
            {strong && s.fingerOn !== null && (
              <span className={`tag ${s.fingerOn ? 'tag-ok' : 'tag-warn'}`}>{s.fingerOn ? 'Finger on the sensor' : 'Place a finger on the sensor'}</span>
            )}
            {attack !== 'none' && <span className="tag tag-warn">Simulated attack</span>}
            {usingVirtual && <span className="tag tag-warn">Simulated hardware enclave</span>}
            {strong && realDevice?.simulated && <span className="tag tag-warn">Simulated device</span>}
          </div>
          <div className="picture-notes">
            {usingVirtual && <p className="muted">Preview only. The simulated enclave never reads this video.</p>}
            {androidOwnsCheck && !hello.camera && <p className="muted">Preview only. The phone decides without this video.</p>}
            {cameraError && <p className="notice">{cameraError}</p>}
            {contestant === 'replay' && !hasReplayVideo && <p className="notice">Replaying recorded sensor data (no video saved).</p>}
          </div>
        </section>

        <section className="panel readout">
          <div className="actions">
            <button className="primary start" disabled={running || !!blocked} onClick={() => void start()}>
              {running ? s.message || 'Running' : s.phase === 'done' || s.phase === 'error' ? 'Run again' : attack !== 'none' ? 'Run the simulated attack' : 'Start the check'}
            </button>
            {running && <progress value={s.progress} max={1} aria-label="Check progress" />}
            {s.phase === 'done' && returnTo === 'bank' && s.server?.ok && (
              <Link className="button" to="/bank">
                Return to the bank
              </Link>
            )}
          </div>
          {blocked && !running && <p className="notice small">{blocked}</p>}

          <div className="heart">
            <span className={`bpm ${shownBpm ? 'bpm-on' : ''}`}>{shownBpm ? Math.round(shownBpm) : '--'}</span>
            <span className="unit">beats per minute</span>
          </div>
          <Wave values={pulseUnmeasured ? [] : (s.pulse?.wave ?? [])} alive={!pulseUnmeasured && !!s.pulse?.present} />
          <p className="muted small">
            {pulseUnmeasured
              ? 'Pulse not measured by this enclave'
              : s.deviceVerdict
                ? s.deviceVerdict.bpm
                  ? 'Pulse read and signed by the device'
                  : 'The device found no pulse'
                : s.pulse?.present
                  ? 'Pulse found'
                  : (s.pulse?.reason ?? 'Waiting to start')}
          </p>

          {banner && (
            <div className={`verdict verdict-${banner.tone}`} role="status">
              <strong>{banner.title}</strong>
              <span>{banner.sub}</span>
              {strong && (usingVirtual || realDevice?.simulated) && <span className="small">Signed by a simulated device.</span>}
              {banner.code && <code>{banner.code}</code>}
              <ul>
                {s.verdict!.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {attack === 'forge' && s.deviceVerdict && (
                <p className="small">
                  The device signed "{s.deviceVerdict.pass ? 'pass' : 'fail'}, score {s.deviceVerdict.score}". The browser sent "pass, score 99"
                  with that signature.
                </p>
              )}
            </div>
          )}
          {claims && ctxParam && claims.ctx !== ctxParam && (
            <p className="callout callout-warn">
              The token is genuine but bound to ctx <code>{shortHash(claims.ctx)}</code>, not the transaction on screen (
              <code>{shortHash(ctxParam)}</code>). A relying party that checks ctx must refuse it.
            </p>
          )}
          {usingVirtual && simProfile === 'revoked' && s.phase === 'done' && s.server?.ok && (
            <p className="callout callout-warn">
              The server accepted a device meant to be revoked. Add <code>{hello.id}</code> to REVOKED_DEVICES on the server.
            </p>
          )}
          {s.phase === 'error' && (
            <p className="notice" role="alert">
              {s.message}
            </p>
          )}
        </section>

        <div className="controls">
          {strong && (
            <section
              className={`panel enclave ${androidLive ? 'enclave-live' : ''}`}
              aria-label={realDevice ? 'Hardware enclave' : 'Virtual Hardware Enclave'}
            >
              <div className="panel-head">
                <h2>{realDevice ? 'Hardware enclave' : 'Virtual Hardware Enclave'}</h2>
                {(!realDevice || realDevice.simulated) && <span className="badge badge-warn">Simulated hardware enclave</span>}
                {androidLive && <span className="badge badge-good">{ANDROID_BADGE}</span>}
              </div>
              {realDevice ? (
                <>
                  <p>
                    <strong>{realDevice.hello.id}</strong> is attached{androidLive ? '' : ` (${sensorNames(realDevice.hello)})`}. The virtual
                    enclave is idle; disconnect in the setup drawer below to use it.
                  </p>
                  {androidLive && (
                    <>
                      <ul className="device-caps" aria-label="Hardware capabilities">
                        {androidSensors(realDevice.hello).map((name) => (
                          <li key={name} className="tag tag-ok">
                            {name}
                          </li>
                        ))}
                      </ul>
                      {!realDevice.hello.pulse && (
                        <p className="muted small">No heart-rate sensor: a pass has to come from Reflex + Physicality.</p>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  <button className="android-connect" title={ANDROID_FORWARD} disabled={running || connecting} onClick={() => void plugIn('android')}>
                    Connect Android OS-Enclave
                  </button>
                  <p className="muted small">
                    Phone on USB, then: <code>{ANDROID_FORWARD}</code>
                  </p>
                  <div className="choice choice-profiles" role="group" aria-label="Simulated body">
                    {PROFILES.map((p) => (
                      <button key={p.id} aria-pressed={simProfile === p.id} disabled={running} onClick={() => chooseProfile(p.id)}>
                        {p.name}
                      </button>
                    ))}
                  </div>
                  <p className="muted small">{PROFILES.find((p) => p.id === simProfile)?.note}</p>
                  <div className="choice" role="group" aria-label="Attached sensors">
                    {CAPS.map((c) => (
                      <button key={c.key} className="cap" aria-pressed={caps[c.key]} disabled={running} onClick={() => toggleCap(c.key)}>
                        {c.name}
                      </button>
                    ))}
                  </div>
                  <div className="board">
                    <span className={`led ${caps.leds && s.flash === 'L' ? 'led-on' : ''}`} aria-hidden="true" />
                    <code>
                      {virtualHello.id} · fw {virtualHello.fw}
                    </code>
                    <span className={`led ${caps.leds && s.flash === 'R' ? 'led-on' : ''}`} aria-hidden="true" />
                  </div>
                  {!import.meta.env.DEV && (
                    <p className="muted small">Outside local development the virtual enclave has no signing key, so expect bad-signature.</p>
                  )}
                </>
              )}
              {deviceError && (
                <p className="notice small" role="alert">
                  {deviceError}
                </p>
              )}
            </section>
          )}

          <section className="panel attacks" aria-label="Simulated attacks">
            <div className="panel-head">
              <h2>Simulated attacks</h2>
            </div>
            <div className="attack-grid">
              {ATTACKS.map((a) => (
                <button
                  key={a.id}
                  aria-pressed={attack === a.id}
                  disabled={running || !!attackBlocked(a.id)}
                  title={attackBlocked(a.id) || a.expect}
                  onClick={() => toggleAttack(a.id)}
                >
                  <strong>{a.name}</strong>
                  <small>{a.short}</small>
                </button>
              ))}
            </div>
            <p className="muted small">{armed ? armed.expect : 'Honest run. Pick an attack to see how it is caught.'}</p>
          </section>
        </div>
      </main>

      <AxesPanel
        level={level}
        axes={s.axes}
        pulse={s.pulse}
        stimuli={s.stimuli}
        deviceVerdict={s.deviceVerdict}
        physicalSensors={
          strong
            ? [hello.ir && 'IR camera', hello.gyro && 'gyroscope', androidLive && 'raw µT magnetometer'].filter((x): x is string => !!x)
            : []
        }
      />

      <details className="panel drawer">
        <summary>Hardware, Camera &amp; Debug Setup</summary>
        <div className="setup-grid">
          <div className="field">
            Real Pulse device (Strong Enclave)
            {realDevice ? (
              <>
                <span>
                  {realDevice.hello.id} connected ({sensorNames(realDevice.hello)})
                </span>
                <button disabled={running} onClick={() => dropDevice(realDevice, '')}>
                  Disconnect
                </button>
              </>
            ) : (
              <>
                {strong && (
                  <>
                    <button title={ANDROID_FORWARD} disabled={running || connecting} onClick={() => void plugIn('android')}>
                      Connect Android OS-Enclave
                    </button>
                    <span className="small">
                      Phone on USB, then: <code>{ANDROID_FORWARD}</code>
                    </span>
                  </>
                )}
                <button disabled={!serialSupported || running || connecting} onClick={() => void plugIn()}>
                  Connect over USB
                </button>
                <input value={deviceUrl} onChange={(e) => setDeviceUrl(e.target.value)} aria-label="Device address on the network" />
                <input
                  type="password"
                  autoComplete="off"
                  value={pairingToken}
                  onChange={(e) => setPairingToken(e.target.value)}
                  placeholder="Pi pairing token (optional)"
                  aria-label="Pi pairing token (optional)"
                />
                <button disabled={running || connecting} onClick={() => void plugIn('network')}>
                  Connect over the network
                </button>
              </>
            )}
            {!serialSupported && <span className="small">USB devices need Chrome or Edge on a computer.</span>}
            {deviceError && <span className="notice">{deviceError}</span>}
          </div>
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
            {strong && hello.pulse && <span className="small">Strong check: the device's own pulse sensor is used instead.</span>}
            {androidOwnsCheck && !hello.pulse && <span className="small">Strong check: this enclave does not measure a pulse.</span>}
          </label>
        </div>
        {pulseSource === 'phone' && contestant === 'human' && (
          <div className="phone-pair">
            {phoneQr ? <img src={phoneQr} alt="QR code that opens the phone sensor page" width={220} height={220} /> : <div className="qr-wait">Getting a pairing code</div>}
            <div>
              <p>{phoneStatus ? PHONE_TEXT[phoneStatus] : ''}</p>
              <p className="muted small url">{phoneUrl}</p>
              <p className="muted small">Samples go straight from the phone to this page, not through the server.</p>
            </div>
          </div>
        )}
        <div className="replay-export">
          <button disabled={s.phase !== 'done' || strong || contestant !== 'human' || attack !== 'none'} onClick={saveReplay}>
            Save this run as the replay attacker
          </button>
          <span className="muted small">After an honest run. Put the downloaded files in web/public/attackers/.</span>
        </div>
      </details>

      <DataPanel s={s} claims={claims} />
    </div>
  )
}
