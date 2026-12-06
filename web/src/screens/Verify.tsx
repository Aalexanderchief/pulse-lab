import QRCode from 'qrcode'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { AxesSummary, AxisState } from '../../server/protocol'
import { AxesPanel } from '../components/AxesPanel'
import { DataPanel } from '../components/DataPanel'
import { EyeMarks } from '../components/EyeMarks'
import { Intro } from '../components/Intro'
import { Wave } from '../components/Wave'
import { Wordmark } from '../components/Wordmark'
import {
  connectDevice,
  connectDeviceOverNetwork,
  connectGrantedDevice,
  grantedPortCount,
  serialSupported,
  type DeviceHandlers,
  type PulseDevice,
} from '../sensors/device'
import { simulatedDevice } from '../sensors/device-sim'
import { DEFAULT_SIM_CAPS, type DeviceHello, type SimCaps, type SimProfile } from '../sensors/device-types'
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
  type SignedVerdict,
  type Snapshot,
} from '../session/session'
import { CONFIG, LEVEL_STIMULI } from '../signal/config'
import { analysePulse, type PulseReading } from '../signal/peaks'
import { TASK_NAME, TASK_TEXT, type TaskKind } from '../signal/tasks'
import { REACTION_WINDOW_MS } from '../signal/pupil'
import { pupilMeasured, pupilReacted, reacted, type StimulusEvidence } from '../signal/verdict'

const FAKE_VIDEO = '/attackers/fake.mp4'
const REPLAY_VIDEO = '/attackers/replay.webm'
const REPLAY_DATA = '/attackers/replay.json'
/** The Android app listens on the phone itself; adb forwards this laptop's port to it over USB. */
const ANDROID_URL = 'ws://localhost:8765'
/** How long the check screen stays after the check ends, before its result or the ending. */
const RESULT_HOLD_MS = 1_500
const ANDROID_FORWARD = 'adb forward tcp:8765 tcp:8765'

const LEVELS: { level: Level; name: string; time: string }[] = [
  { level: 'fast', name: 'Fast', time: '5 s' },
  { level: 'quick', name: 'Quick', time: '20 s' },
  { level: 'strong', name: 'Strong', time: '1 min' },
]

/** The simulated device's scripted bodies. Every one is labelled as simulated on screen. */
const PROFILES: { id: SimProfile; name: string; note: string }[] = [
  { id: 'living', name: 'Living person', note: 'Pulse, a faster heart after a flash and reflexes on time. Every axis passes.' },
  { id: 'augmented', name: 'Person with a pacemaker', note: 'A rhythm too even for a heart: the pulse only warns, reflex and body carry it.' },
  { id: 'deepfake', name: 'Simulated attacker: generated face', note: 'A screen showing a made-up face: no pulse, no reflex, no body.' },
  { id: 'replay', name: 'Simulated attacker: replay', note: 'A recording of a real person: a pulse, but reactions at the wrong moments.' },
  { id: 'revoked', name: 'Simulated stolen device', note: "A good check from a device on the server's revoked list: the server refuses it." },
]

const CAPS: { key: keyof SimCaps; name: string }[] = [
  { key: 'camera', name: 'Camera' },
  { key: 'ir', name: 'Infrared camera' },
  { key: 'pulse', name: 'Pulse sensor' },
  { key: 'gyro', name: 'Motion sensor' },
  { key: 'leds', name: 'Lamps' },
]

/** What the server's refusals mean, in plain words. */
const SERVER_ERRORS: Record<string, string> = {
  'device-revoked': "This device is on the server's list of lost or stolen devices.",
  'bad-signature': "A signature does not match its device's key: a verdict was changed after the device signed it.",
  'bad-devices': 'A strong check needs both devices to sign: the phone and the Pulse sensor.',
  'same-device-twice': 'Both verdicts came from the same device. A strong check needs the phone and the Pulse sensor.',
  'too-fast': 'The answer came back faster than any real check can.',
  'challenge-expired': 'The challenge expired before the verdict arrived.',
  'bad-evidence': 'The counts sent are not ones a real check can give.',
}

const AXIS_NAME: { key: 'cardio' | 'reflex' | 'physical'; name: string }[] = [
  { key: 'cardio', name: 'Heart' },
  { key: 'reflex', name: 'Reflex' },
  { key: 'physical', name: 'Body' },
]
const AXIS_TEXT: Record<AxisState, string> = { pass: 'pass', warn: 'warning', fail: 'fail', na: 'not measured' }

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

/** The sensors a device says it has. The Android phone's hello has no field for its magnetometer or vibrator; it always has both. */
function sensorNames(h: DeviceHello): string {
  if (isAndroidEnclave(h) && !h.sim) return [h.gyro && 'motion', h.touch && 'touch', 'magnetometer', 'vibration'].filter(Boolean).join(', ')
  return [h.camera && 'camera', h.ir && 'infrared', h.pulse && 'pulse', h.gyro && 'motion', h.touch && 'button', h.leds && 'lamps']
    .filter(Boolean)
    .join(', ')
}

const PHONE_TEXT: Record<PhoneStatus, string> = {
  waiting: 'Scan the code with the phone',
  connected: 'Phone sensor: finger on',
  'finger-off': 'Phone sensor: cover the rear camera with a fingertip',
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
  const [params, setParams] = useSearchParams()
  const [level, setLevel] = useState<Level>(() => {
    const wanted = params.get('level')
    return wanted === 'fast' || wanted === 'strong' ? wanted : 'quick'
  })
  // A site that embeds the check names itself and what is being approved (64 hex), as with reCAPTCHA.
  const siteKey = params.get('siteKey') ?? undefined
  const ctx = params.get('ctx') ?? undefined
  const [simProfile, setSimProfile] = useState<SimProfile>('living')
  const [simCaps, setSimCaps] = useState<SimCaps>({ ...DEFAULT_SIM_CAPS, camera: false })
  const [simTasks, setSimTasks] = useState(false)
  const [simPhoneHeld, setSimPhoneHeld] = useState(true)
  const [contestant, setContestant] = useState<Contestant>('human')
  const [pulseSource, setPulseSource] = useState<PulseSourceKind>('face')
  const [forge, setForge] = useState(false)
  // Demo: the last verdict a device signed and the server accepted, and whether to send it again as an attacker would.
  const [signed, setSigned] = useState<SignedVerdict | null>(null)
  const [resend, setResend] = useState(false)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [cameraId, setCameraId] = useState('')
  const [cameraError, setCameraError] = useState('')
  const [phoneStatus, setPhoneStatus] = useState<PhoneStatus | null>(null)
  const [phoneQr, setPhoneQr] = useState('')
  const [phoneUrl, setPhoneUrl] = useState('')
  // The strong check's two devices: step 1 the phone, step 2 the Pulse sensor (the ESP32 or the Pi).
  const [phone, setPhone] = useState<PulseDevice | null>(null)
  const [sensor, setSensor] = useState<PulseDevice | null>(null)
  const [deviceError, setDeviceError] = useState('')
  const [deviceUrl, setDeviceUrl] = useState(() => localStorage.getItem('pulse-device-url') ?? 'ws://raspberrypi.local:8765')
  const [preview, setPreview] = useState('')
  const [replay, setReplay] = useState<ReplayData | null>(null)
  const [hasFake, setHasFake] = useState(false)
  const [hasReplayVideo, setHasReplayVideo] = useState(false)
  const [snap, setS] = useState<Snapshot>(IDLE)
  const [recording, setRecording] = useState<Blob | null>(null)
  const [face, setFace] = useState<{
    state: FaceState
    ready: boolean
    close: boolean
  }>({ state: 'none', ready: false, close: false })

  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const session = useRef<CheckSession | null>(null)
  const phoneSeries = useRef(new Series())
  const phoneHost = useRef<PhoneHost | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const mounted = useRef(true)

  // When a check ends, the screen stays as it was for a moment before the result (and, for a human,
  // the ending) takes it over, so the last flash is not cut short.
  const [released, setReleased] = useState<Snapshot['verdict']>(null)
  useEffect(() => {
    if (snap.phase !== 'done' || !snap.verdict) return
    const verdict = snap.verdict
    const wait = window.setTimeout(() => setReleased(verdict), RESULT_HOLD_MS)
    return () => window.clearTimeout(wait)
  }, [snap.phase, snap.verdict])
  const holding = snap.phase === 'done' && !!snap.verdict && snap.verdict !== released
  const s: Snapshot = holding ? { ...snap, phase: 'deciding', message: 'Checking the answer', verdict: null, server: null } : snap

  const running = s.phase !== 'idle' && s.phase !== 'done' && s.phase !== 'error'
  // The device the screen speaks of: the phone while its step runs, the Pulse sensor otherwise.
  const device = level !== 'strong' ? null : running && s.strongStep === 0 ? phone : sensor

  // Between checks the device keeps streaming: show whether its pulse sensor reads a heartbeat right
  // now, so a check is not started while the finger's pulse has faded. A hint only; it blocks nothing.
  const [devicePulse, setDevicePulse] = useState<PulseReading | null>(null)
  useEffect(() => {
    if (!sensor || running || !sensor.hello.pulse || sensor.simulated) return
    const series = new Series()
    let lastRead = 0
    let watching = true
    const mine = {
      onSample: (_deviceMs: number, pulse: number) => {
        if (!watching) return
        const now = performance.now()
        series.push(now, pulse)
        if (now - lastRead < 500) return
        lastRead = now
        const w = series.last(CONFIG.pulseWindowMs)
        setDevicePulse(analysePulse(w.t, w.v))
      },
    }
    // The device object is a live link, not React state to copy: its handlers are swapped in place (a check does the same).
    // oxlint-disable-next-line react/immutability
    sensor.handlers = mine
    return () => {
      // The handlers stay where they are until a check puts its own there: the link wraps whatever it
      // is given (watchForLoss), so these cannot be recognised and taken out again. They only go quiet.
      watching = false
      setDevicePulse(null)
    }
  }, [sensor, running])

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
    // A still photo: one frame of the live camera, held. The face is there; nothing in it is alive.
    let stopPhoto = () => {}
    const freeze = async (media: MediaStream) => {
      await new Promise((done) => setTimeout(done, 1_200)) // let the camera settle on the face
      if (cancelled || !el.videoWidth) return
      const canvas = document.createElement('canvas')
      canvas.width = el.videoWidth
      canvas.height = el.videoHeight
      const still = document.createElement('canvas')
      still.width = canvas.width
      still.height = canvas.height
      still.getContext('2d')?.drawImage(el, 0, 0)
      const ctx = canvas.getContext('2d')
      let raf = 0
      const paint = () => {
        ctx?.drawImage(still, 0, 0) // painted again every frame, so the stream keeps giving frames
        raf = requestAnimationFrame(paint)
      }
      paint()
      const held = canvas.captureStream(30)
      media.getTracks().forEach((t) => t.stop())
      stream.current = null
      el.srcObject = held
      await el.play().catch(() => {})
      stopPhoto = () => {
        cancelAnimationFrame(raf)
        held.getTracks().forEach((t) => t.stop())
      }
    }
    if (contestant === 'human' || contestant === 'photo') {
      setCameraError('')
      navigator.mediaDevices
        ?.getUserMedia({
          audio: false,
          video: {
            deviceId: cameraId ? { exact: cameraId } : undefined,
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 30 },
          },
        })
        .then(async (media) => {
          if (cancelled) return media.getTracks().forEach((t) => t.stop())
          stream.current = media
          el.removeAttribute('src')
          el.srcObject = media
          await el.play().catch(() => {})
          const all = await navigator.mediaDevices.enumerateDevices()
          setCameras(all.filter((d) => d.kind === 'videoinput'))
          if (contestant === 'photo') await freeze(media)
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
      stopPhoto()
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

  // Leaving the screen ends the run and lets go of the devices.
  const phoneRef = useRef<PulseDevice | null>(null)
  const sensorRef = useRef<PulseDevice | null>(null)
  useEffect(() => {
    phoneRef.current = phone
    sensorRef.current = sensor
  }, [phone, sensor])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      session.current?.stop()
      void phoneRef.current?.close()
      void sensorRef.current?.close()
    }
  }, [])

  // The phone's step happens in the hand: the face is optional then.
  const onPhone = level === 'strong' && !!device && isAndroidEnclave(device.hello)
  // Then this laptop's camera does not look for the face: the device does, or no face is needed.
  const deviceSeesFace = level === 'strong' && !!device && (onPhone || !!device.hello.camera)

  // Before a check: the face must be in the oval, close enough to see the pupils, and stay there a moment.
  // A strong check needs it for the Pulse sensor's step, unless that device has a camera of its own.
  const needsFace = contestant === 'human' && !(level === 'strong' && sensor?.hello.camera)
  useEffect(() => {
    const el = video.current
    if (!needsFace || running || cameraError || !el) return
    const t = (tracker.current ??= new FaceTracker())
    let raf = 0
    let stopped = false
    let goodSince = 0
    let last = ''
    const tick = () => {
      if (stopped) return
      const now = performance.now()
      const frame = t.read(el, now)
      if (frame) {
        const p = frame.found ? t.presence(el) : null
        const state: FaceState = !p
          ? 'none'
          : p.irisRadiusPx < CONFIG.faceMinIrisPx
            ? 'far'
            : Math.abs(p.centreX - 0.5) > CONFIG.faceMaxOffCentre || Math.abs(p.centreY - 0.5) > CONFIG.faceMaxOffCentre
              ? 'off'
              : 'ok'
        if (state !== 'ok') goodSince = 0
        else if (goodSince === 0) goodSince = now
        const ready = state === 'ok' && now - goodSince >= CONFIG.faceSteadyMs
        // Enough to start, but more pixels per pupil show its reflex better: say so, without blocking.
        const close = !!p && p.irisRadiusPx >= CONFIG.faceGoodIrisPx
        if (`${state}${ready}${close}` !== last) {
          last = `${state}${ready}${close}`
          setFace({ state, ready, close })
        }
      }
      raf = requestAnimationFrame(tick)
    }
    t.init()
      .then(() => {
        if (!stopped) raf = requestAnimationFrame(tick)
      })
      .catch(() => {})
    return () => {
      stopped = true
      cancelAnimationFrame(raf)
    }
  }, [needsFace, running, cameraError])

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
      pulseSource: level === 'strong' && sensor?.hello.pulse ? 'device' : source,
      video: video.current,
      tracker: tracker.current,
      phoneSeries: phoneSeries.current,
      devices: level === 'strong' && phone && sensor ? [phone, sensor] : [],
      forge,
      oldVerdict: resend ? signed : null,
      replay: contestant === 'replay' ? replay : null,
      siteKey,
      ctx,
      onChange: (snapshot) => {
        setS(snapshot)
        // Honest verdicts the server accepted: what an eavesdropper would have recorded.
        if (snapshot.phase === 'done' && snapshot.server?.ok && snapshot.stepVerdicts.length > 0 && !forge && !resend) {
          setSigned(snapshot.stepVerdicts.map((v) => ({ deviceId: v.deviceId, pass: v.pass, score: v.score, sig: v.sig, ...(v.axes ? { axes: v.axes } : {}) })))
        }
        if ((snapshot.phase === 'done' || snapshot.phase === 'error') && recorder.current?.state === 'recording') {
          recorder.current.stop()
        }
      },
    })
    session.current = run
    await run.start()
  }, [contestant, phone, sensor, forge, level, pulseSource, replay, siteKey, ctx, resend, signed])

  const dropDevice = (gone: PulseDevice) => {
    const isPhone = isAndroidEnclave(gone.hello)
    if (isPhone) setPhone((d) => (d === gone ? null : d))
    else {
      setSensor((d) => (d === gone ? null : d))
      setPreview('')
    }
    setDeviceError(isPhone ? 'The phone disconnected.' : 'The Pulse sensor disconnected.')
    void gone.close()
  }

  /** A device that answered goes to its step's place: the phone to step 1, any other to step 2. */
  const attach = (found: PulseDevice) => {
    const isPhone = isAndroidEnclave(found.hello)
    const slot = isPhone ? phoneRef : sensorRef
    // Two links can answer for the same place at about the same moment: the first one stays.
    if (slot.current && slot.current !== found) return void found.close()
    slot.current = found
    watchForLoss(found, () => dropDevice(found))
    if (!isPhone) found.onPreview = setPreview
    setDeviceError('')
    if (isPhone) setPhone(found)
    else setSensor(found)
  }

  const plugIn = async (link: 'usb' | 'network' | 'android' = 'usb') => {
    setDeviceError('')
    if (link === 'android') setAutoPhone(true)
    if (link === 'usb') {
      // Asked for by hand: a port that stayed silent before is tried again, and found by itself from now on.
      silentPorts.current = new WeakSet()
      setAutoUsb(true)
    }
    try {
      const found =
        link === 'android' ? await connectDeviceOverNetwork(ANDROID_URL) : link === 'network' ? await connectDeviceOverNetwork(deviceUrl) : await connectDevice()
      if (!mounted.current) return void found.close()
      if (link === 'network') localStorage.setItem('pulse-device-url', deviceUrl)
      attach(found)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setDeviceError(link === 'android' ? `${message} Open the Pulse app on the phone, plug it in by USB, then run: ${ANDROID_FORWARD}` : message)
    }
  }

  const useSimulated = () => setSensor(simulatedDevice({ profile: simProfile, caps: simCaps, tasks: simTasks }))
  const useSimulatedPhone = () => setPhone(simulatedDevice({ profile: simPhoneHeld ? 'living' : 'deepfake', caps: DEFAULT_SIM_CAPS, phone: true }))

  // Strong check: an Android phone plugged in by USB connects by itself. The dev server forwards its port
  // (vite.config.ts, androidLink) and says at /__android when one is there. Off once the phone is
  // disconnected by hand, until "Connect the Android phone" is pressed again.
  const [autoPhone, setAutoPhone] = useState(true)
  const attachRef = useRef(attach)
  useEffect(() => {
    attachRef.current = attach
  })
  useEffect(() => {
    if (!import.meta.env.DEV || level !== 'strong' || phone || running || !autoPhone) return
    let stopped = false
    let trying = false
    const look = async () => {
      if (trying || stopped) return
      trying = true
      try {
        const link = await fetch('/__android', { cache: 'no-store' })
        if (!link.ok || !(await link.json()).forwarded || stopped) return
        const found = await connectDeviceOverNetwork(ANDROID_URL)
        if (stopped || !mounted.current) return void found.close()
        attachRef.current(found)
      } catch {
        // No phone app answering yet: look again shortly.
      } finally {
        trying = false
      }
    }
    void look()
    const timer = window.setInterval(() => void look(), 2_500)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [level, phone, running, autoPhone])

  // Strong check: a board on a USB port connects by itself, as the phone does. A page may open only
  // the ports its user chose once ("Connect over USB"); the browser remembers them, and tells the page
  // when one is plugged in. Off once the board is disconnected by hand, until that button is pressed again.
  const [autoUsb, setAutoUsb] = useState(true)
  const [usb, setUsb] = useState<{ plugged: string[]; allowed: number; trying: boolean; silent: boolean }>({
    plugged: [],
    allowed: 0,
    trying: false,
    silent: false,
  })
  const silentPorts = useRef(new WeakSet<object>())
  useEffect(() => {
    if (!serialSupported || level !== 'strong' || sensor || running) return
    let stopped = false
    let trying = false
    const look = async () => {
      if (trying || stopped) return
      trying = true
      try {
        // Which ports the computer has (the dev server sees them all) and which of them this page may open.
        const plugged: string[] = import.meta.env.DEV
          ? await fetch('/__serial', { cache: 'no-store' })
              .then((r) => r.json())
              .then((d) => (Array.isArray(d?.ports) ? d.ports : []))
              .catch(() => [])
          : []
        const allowed = await grantedPortCount()
        if (stopped) return
        setUsb((u) => (u.plugged.join() === plugged.join() && u.allowed === allowed ? u : { ...u, plugged, allowed }))
        if (!autoUsb) return
        const found = await connectGrantedDevice({ skip: silentPorts.current, onTrying: () => !stopped && setUsb((u) => ({ ...u, trying: true })) })
        if (!found) {
          // Allowed ports are there, and none of them answered as a Pulse device.
          if (!stopped) setUsb((u) => (u.silent === allowed > 0 ? u : { ...u, silent: allowed > 0 }))
          return
        }
        if (stopped || !mounted.current) return void found.close()
        attachRef.current(found)
      } catch {
        // No board answering yet: look again shortly.
      } finally {
        trying = false
        if (!stopped) setUsb((u) => (u.trying ? { ...u, trying: false } : u))
      }
    }
    // A board plugged in again is a new chance, even for a port that stayed silent before.
    const plugged = () => {
      silentPorts.current = new WeakSet()
      void look()
    }
    navigator.serial.addEventListener('connect', plugged)
    void look()
    const timer = window.setInterval(() => void look(), 3_000)
    return () => {
      stopped = true
      navigator.serial.removeEventListener('connect', plugged)
      window.clearInterval(timer)
    }
  }, [level, sensor, running, autoUsb])
  // A board is plugged in but this page was never allowed to open a port: one press is needed, once.
  const usbNeedsAllowing = level === 'strong' && !sensor && usb.plugged.length > 0 && usb.allowed === 0

  const saveReplay = () => {
    if (!session.current) return
    download(
      'replay.json',
      new Blob([JSON.stringify(session.current.exportReplay())], {
        type: 'application/json',
      }),
    )
    if (recording) download('replay.webm', recording)
  }

  // A strong check is two steps and needs both devices: the phone, then the Pulse sensor.
  const blocked =
    level === 'strong' && !sensor
      ? usb.trying
        ? 'Connecting to the board on USB'
        : usbNeedsAllowing
          ? `A board is plugged in on ${usb.plugged.join(', ')}: allow it once`
          : phone
            ? 'Phone connected. Connect the Pulse sensor too'
            : 'Connect the phone and the Pulse sensor first'
      : level === 'strong' && !phone
        ? 'Pulse sensor connected. Connect the phone too: plug it in by USB with the Pulse app open'
        : contestant === 'replay' && !replay
          ? 'No replay recorded yet'
          : contestant === 'human' && cameraError && !(level === 'strong' && sensor?.hello.camera)
            ? cameraError
            : ''

  // Nothing else in the way: the face must be ready before the check can start.
  const faceHint = !blocked && !running && needsFace && !face.ready ? FACE_HINT[face.state] : ''

  // A device with no pulse sensor (the phone) must not borrow this camera's reading.
  const pulseUnmeasured = s.deviceVerdict ? s.deviceVerdict.axes?.cardio === 'na' : onPhone && !device?.hello.pulse
  // Once the device has decided, its own reading is the one that counts.
  const shownBpm = pulseUnmeasured ? 0 : s.deviceVerdict ? s.deviceVerdict.bpm : s.pulse?.present ? s.pulse.bpm : 0

  const rejected = s.phase === 'done' && s.server !== null && !s.server.ok
  const siteStep = s.pipeline.find((p) => p.stage === 'siteverify')
  const siteRefused = s.phase === 'done' && !rejected && siteStep?.status === 'fail' && /mismatch/.test(siteStep.detail ?? '')
  const banner =
    s.phase !== 'done' || !s.verdict
      ? null
      : rejected
        ? {
            tone: 'bad',
            title: 'Rejected by the server',
            sub:
              s.server?.error === 'bad-signature' && resend
                ? 'Those signatures were made for an earlier check. Every check gets a new one-time code, so an old verdict is worth nothing.'
                : (SERVER_ERRORS[s.server?.error ?? ''] ?? `The server said: ${s.server?.error}`),
          }
        : siteRefused
          ? {
              tone: 'bad',
              title: 'Refused by the site',
              sub:
                siteStep?.detail === 'context-mismatch'
                  ? 'The signature is real, but it was for a different action than the one being approved.'
                  : 'The token was issued for a different site.',
            }
          : s.verdict.pass
          ? {
              tone: 'good',
              title: level === 'strong' ? "You're human. Signed." : "You're human.",
              sub: 'A living body answered in real time.',
            }
          : {
              tone: 'bad',
              title: 'No body detected',
              sub: 'Nothing here reacted the way a body does.',
            }

  // A check that found a human ends the way the site opened: the mark comes at you, with its own line.
  // It plays once per verdict: the one it last played for is kept.
  // It plays as soon as the hold above ends, and the result shows as it fades.
  const [celebrated, setCelebrated] = useState<Snapshot['verdict']>(null)
  const verdict = s.verdict
  const celebrate = banner?.tone === 'good' && verdict !== celebrated
  // To see it without a check (no camera or no sensor at hand): Demo controls, or #/verify?outro.
  const outro = params.has('outro')
  const endCelebrate = useCallback(() => {
    setCelebrated(verdict)
    setParams(
      (p) => {
        p.delete('outro')
        return p
      },
      { replace: true },
    )
  }, [verdict, setParams])

  const [drawer, setDrawer] = useState(false)
  useEffect(() => {
    if (!drawer) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer])

  // The room goes dark while the check runs, so the white flash lands hard.
  const lightsDown = s.phase === 'starting' || s.phase === 'running' || s.phase === 'deciding'
  const step = STEP_OF[s.phase]
  // After a check the list of what was seen replaces the live chips and the pulse wave, so it all fits the window.
  const showEvidence = s.phase === 'done' && (s.stimuli.length > 0 || s.tasks.length > 0)
  const head = HEAD[s.phase]
  // Read the clock while drawing: a surprise is "watching" until its reaction window closes. The
  // session redraws several times a second while a check runs, so this stays current.
  // oxlint-disable-next-line react/purity
  const now = performance.now()
  const pulseLabel =
    level === 'strong' && device?.hello.pulse
      ? 'Pulse sensor'
      : pulseSource === 'phone' && contestant === 'human'
        ? 'Pulse · phone fingertip'
        : 'Pulse · from the camera'

  return (
    <div className={`verify phase-${s.phase} ${lightsDown ? 'lights-down' : ''} ${showEvidence ? 'results' : ''} ${s.lookHere ? 'look-here' : ''}`}>
      {s.flash && <div className="flash" />}
      {s.lookHere && <div className="look-dot" role="img" aria-label="Look at this dot, just under the camera" />}
      {(celebrate || outro) && <Intro text="So you really are human." showMs={2_000} className="intro-human" onDone={endCelebrate} />}

      <header className="topbar">
        <Link to="/" className="brand" aria-label="Pulse home">
          <Wordmark />
        </Link>
        <div className="seg" role="group" aria-label="Check level">
          {LEVELS.map((l) => (
            <button key={l.level} className={level === l.level ? 'on' : ''} aria-pressed={level === l.level} disabled={running} onClick={() => setLevel(l.level)}>
              {l.name}
              <small> {l.time}</small>
            </button>
          ))}
        </div>
        <button className="ghost demo-toggle" onClick={() => setDrawer(true)} aria-expanded={drawer} aria-controls="demo-drawer" aria-label="Demo controls">
          <SlidersIcon />
          <span>Demo controls</span>
        </button>
      </header>

      <main className="stage">
        <section className="cam" aria-label="Camera">
          <video ref={video} className={contestant === 'human' ? 'mirrored' : ''} muted playsInline />
          {level === 'strong' && device?.hello.camera && preview && <img className="device-view mirrored" src={preview} alt="What the device's camera sees" />}
          {/* What the reflex test is looking at: each eye, its iris and the pupil it measures. */}
          {!showEvidence && <EyeMarks video={video} tracker={tracker} mirrored={contestant === 'human'} />}
          <div className="cam-oval" aria-hidden="true">
            <div className="oval-ring" style={{ '--p': `${s.progress * 360}deg` } as CSSProperties} />
          </div>
          <div className="cam-tags">
            {/* With the phone the face is optional: only say so once it is seen. */}
            {deviceSeesFace && !(onPhone && s.faceFound) ? null : running || !needsFace ? (
              <span className={`chip ${s.faceFound ? 'chip-ok' : ''}`}>
                <span className="chip-dot" aria-hidden="true" />
                {s.faceFound ? 'Face found' : 'Looking for a face'}
              </span>
            ) : (
              <span className={`chip ${face.ready ? 'chip-ok' : face.state === 'none' ? '' : 'chip-warn'}`} role="status">
                <span className="chip-dot" aria-hidden="true" />
                {face.ready ? (face.close ? 'Face found' : 'Face found · closer helps the pupil test') : FACE_CHIP[face.state]}
              </span>
            )}
            {contestant !== 'human' && <span className="chip chip-warn">Simulated attacker</span>}
            {level === 'strong' && phone && (
              <span className={`chip ${phone.simulated ? 'chip-warn' : 'chip-ok'}`}>
                1 · {phone.simulated ? `Simulated phone${simPhoneHeld ? '' : ': on a table'}` : `Android phone · ${sensorNames(phone.hello)}`}
              </span>
            )}
            {level === 'strong' && sensor && (
              <span className={`chip ${sensor.simulated ? 'chip-warn' : 'chip-ok'}`}>
                2 ·{' '}
                {sensor.simulated
                  ? `Simulated Pulse sensor${sensor.hello.id === 'pulse-sim-pi-01' ? `: ${PROFILES.find((p) => p.id === simProfile)?.name.replace('Simulated attacker: ', '').replace('Simulated ', '')}` : ''}`
                  : `Pulse sensor · ${sensor.hello.id}`}
              </span>
            )}
            {level === 'strong' && !running && devicePulse && (
              <span className={`chip ${devicePulse.present ? 'chip-ok' : 'chip-warn'}`}>
                {devicePulse.present ? `Pulse sensor ready: ${Math.round(devicePulse.bpm)} beats per minute` : 'Pulse sensor: no steady pulse yet, wait'}
              </span>
            )}
            {level === 'strong' && device?.hello.camera && <span className="chip chip-ok">Device camera</span>}
            {pulseSource === 'phone' && contestant === 'human' && phoneStatus && <span className="chip">{PHONE_TEXT[phoneStatus]}</span>}
          </div>
          {s.countdown !== null && (
            <div className="cam-countdown" key={s.countdown} role="status" aria-label={`Starting in ${s.countdown}`}>
              {s.countdown}
            </div>
          )}
          {s.task && (
            <div className="cam-prompt" key={s.task.index} role="status">
              <span className="cam-prompt-icon" aria-hidden="true">
                <TaskIcon kind={s.task.kind} />
              </span>
              <span>{TASK_TEXT[s.task.kind]}</span>
              <span className="cam-prompt-time" style={{ animationDuration: `${CONFIG.taskWindowMs}ms` }} aria-hidden="true" />
            </div>
          )}
          {s.lookHere && !s.task && (
            <div className="cam-prompt look-prompt" role="status">
              <span className="cam-prompt-icon" aria-hidden="true">
                ↑
              </span>
              <span>Look at the dot</span>
            </div>
          )}
          {contestant === 'human' && cameraError && <p className="cam-note">{cameraError}</p>}
          {contestant === 'replay' && !hasReplayVideo && <p className="cam-note">Replaying recorded sensor data (no video saved).</p>}
          {showEvidence && (
            <div className="cam-evidence">
              <h2>What the check saw</h2>
              <ol className="evidence">
                <li className={shownBpm ? 'hit' : pulseUnmeasured ? '' : 'miss'}>
                  <strong>Pulse</strong>
                  <span>
                    {shownBpm ? `${Math.round(shownBpm)} beats per minute` : pulseUnmeasured ? 'not read by this device' : (s.pulse?.reason ?? 'no pulse found')}
                  </span>
                </li>
                {s.tasks.map((t, i) => (
                  <li key={`t${i}`} className={t.done ? 'hit' : 'miss'}>
                    <strong>{TASK_NAME[t.kind]}</strong>
                    <span>{t.detail}</span>
                    {level === 'strong' && <span>{device?.hello.tasks ? 'judged by the device' : 'checked on this laptop'}</span>}
                  </li>
                ))}
                {s.stimuli.map((e, i) => (
                  <li key={i} className={reacted(e) ? 'hit' : 'miss'}>
                    <strong>{onPhone ? 'Surprise' : 'Surprise flash'}</strong>
                    {e.eyesWatched === false && e.blinkMs === null ? (
                      <span>eyes not watched here</span>
                    ) : (
                      <>
                        <span>{pupilText(e)}</span>
                        <span>{e.blinkMs !== null ? `blink ${Math.round(e.blinkMs)} ms` : 'no blink'}</span>
                      </>
                    )}
                    {e.flashStrength != null && (
                      <span title="How much brighter your face got while the screen was white. A lit room gives about +15% to +25%; much less and the pupils barely react.">
                        flash {e.flashStrength >= 0 ? '+' : ''}
                        {Math.round(e.flashStrength * 100)}%{e.flashStrength < CONFIG.flashWeakBelow ? ' (too weak)' : ''}
                      </span>
                    )}
                    {e.pupil?.lit.seen && <span title="The white screen reflected in the curved surface of a living eye">eye reflected the light</span>}
                    {e.deviceMs !== null && <span>{onPhone ? 'hand' : 'device'} {Math.round(e.deviceMs)} ms</span>}
                    {e.heartRateDelta !== null && (
                      <span>
                        heart {e.heartRateDelta >= 0 ? '+' : ''}
                        {e.heartRateDelta.toFixed(1)}
                      </span>
                    )}
                    {(e.pupilCurve?.length ?? 0) > 5 && <PupilCurve evidence={e} />}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </section>

        <section className="panel" aria-live="polite">
          <ol className="steps" aria-label="Progress">
            {STEPS.map((name, i) => (
              <li key={name} className={i < step ? 'done' : i === step ? 'on' : ''} aria-current={i === step ? 'step' : undefined}>
                {name}
              </li>
            ))}
          </ol>

          {banner ? (
            <div className={`verdict verdict-${banner.tone}`} role="status">
              <span className="verdict-icon" aria-hidden="true">
                {banner.tone === 'good' ? <CheckIcon /> : <CrossIcon />}
              </span>
              <div>
                <h1>{banner.title}</h1>
                <p>{banner.sub}</p>
                <p className="verdict-score">Score {s.verdict!.score} of 100</p>
              </div>
              <AxesChips axes={s.verdict!.axes} />
              <ul>
                {s.verdict!.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {forge && level === 'strong' && s.stepVerdicts.length > 0 && (
                <p className="forge-note">
                  The devices signed {s.stepVerdicts.map((v) => `"${v.pass ? 'pass' : 'fail'}, score ${v.score}"`).join(' and ')}. The browser sent "pass, score
                  99" for each, with those signatures.
                </p>
              )}
            </div>
          ) : (
            <div className="headline">
              {level === 'strong' && running && s.strongStep !== null && (
                <span className="label step-label">
                  Step {s.strongStep + 1} of 2 · {s.strongStep === 0 ? 'the phone' : 'the Pulse sensor'}
                </span>
              )}
              <h1>
                {s.task
                  ? TASK_TEXT[s.task.kind]
                  : s.lookHere
                    ? 'Look at the dot'
                    : s.phase === 'idle' && level === 'strong'
                      ? 'Strong check, in two steps'
                      : s.phase === 'idle' && level === 'fast'
                        ? 'Fast check'
                        : onPhone && running
                          ? 'Hold the phone'
                          : head.title}
              </h1>
              <p>
                {s.task
                  ? `Instruction ${s.task.index + 1} of ${s.taskTotal}. ${level === 'strong' ? 'Keep your finger on the sensor.' : 'Keep your face in the oval.'}`
                  : s.lookHere
                    ? "It's under the camera, at the top of the screen. Keep your eyes open and your head still."
                    : s.phase === 'error'
                    ? s.message
                    : s.phase === 'idle'
                      ? level === 'strong'
                        ? STRONG_INTRO
                        : level === 'fast'
                          ? FAST_INTRO
                          : QUICK_INTRO
                      : level === 'strong' && running && s.message
                        ? s.message
                        : head.sub}
              </p>
            </div>
          )}

          <div className={`pulse ${showEvidence ? 'pulse-compact' : ''}`}>
            <div className="pulse-head">
              <span className="label">{pulseLabel}</span>
              <span className={`pulse-state ${s.pulse?.present || shownBpm ? 'on' : ''}`}>
                <span className="chip-dot" aria-hidden="true" />
                {s.pulse?.present || shownBpm ? 'Reading' : running ? 'Waiting for a beat' : 'Ready'}
              </span>
            </div>
            <div className="bpm-row">
              <span className={`bpm ${shownBpm ? 'bpm-on' : ''}`}>
                {shownBpm ? Math.round(shownBpm) : '--'}
                {shownBpm > 0 && <span className="bpm-heart" style={{ animationDuration: `${60 / shownBpm}s` }} aria-hidden="true" />}
              </span>
              <span className="bpm-unit">
                beats per
                <br />
                minute
              </span>
            </div>
            {!showEvidence && <Wave values={s.pulse?.wave ?? []} alive={!!s.pulse?.present} />}
            <p className="caption">
              {pulseUnmeasured
                ? 'This device does not read a pulse'
                : s.deviceVerdict
                ? s.deviceVerdict.bpm
                  ? 'Pulse read and signed by the device'
                  : 'The device found no pulse'
                : s.pulse?.present
                  ? 'Pulse found'
                  : s.phase === 'idle'
                    ? 'Your pulse will appear here'
                    : (s.pulse?.reason ?? 'Reading')}
            </p>
          </div>

          {!showEvidence && (
            <ol className="checks" aria-label="Checks">
              {Array.from({ length: level === 'fast' || onPhone ? s.taskTotal : s.taskTotal || CONFIG.taskCount }, (_, i) => {
                const done = s.tasks[i]
                const live = s.task?.index === i
                const state = done ? (done.done ? 'hit' : 'miss') : live ? 'live' : 'wait'
                const name = done ? TASK_NAME[done.kind] : live && s.task ? TASK_NAME[s.task.kind] : `Instruction ${i + 1}`
                return (
                  <li key={`t${i}`} className={`check-item check-${state}`} aria-label={`${name}: ${MARKER_LABEL[state]}`}>
                    <span className="marker-dot" aria-hidden="true">
                      {state === 'hit' ? <CheckIcon /> : state === 'miss' ? <CrossIcon /> : i + 1}
                    </span>
                    {name}
                  </li>
                )
              })}
              {Array.from(
                {
                  length: Math.max(s.stimuli.length, LEVEL_STIMULI[level]),
                },
                (_, i) => {
                  const e = s.stimuli[i]
                  const state = !e ? 'wait' : reacted(e) ? 'hit' : now - e.atMs < REACTION_WINDOW_MS + 150 && s.phase === 'running' ? 'live' : 'miss'
                  return (
                    <li key={`s${i}`} className={`check-item check-${state}`} aria-label={`Surprise: ${MARKER_LABEL[state]}`}>
                      <span className="marker-dot" aria-hidden="true">
                        {state === 'hit' ? <CheckIcon /> : state === 'miss' ? <CrossIcon /> : <BoltIcon />}
                      </span>
                      Surprise
                    </li>
                  )
                },
              )}
            </ol>
          )}

          <div className="actions">
            {running ? (
              <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(s.progress * 100)}>
                <span style={{ width: `${s.progress * 100}%` }} />
              </div>
            ) : (
              <button className="primary big" disabled={!!blocked || !!faceHint} onClick={() => void start()}>
                {s.phase === 'done' || s.phase === 'error' ? 'Run again' : 'Start the check'}
              </button>
            )}
            {faceHint && <p className="blocked">{faceHint}</p>}
            {blocked && !running && (
              <p className="blocked">
                {blocked}.{' '}
                <button className="link" onClick={() => setDrawer(true)}>
                  Open demo controls
                </button>
              </p>
            )}
          </div>
        </section>
      </main>

      <div className="foot-panels">
        <AxesPanel
          level={level}
          axes={s.axes ?? s.verdict?.axes ?? null}
          pulse={s.pulse}
          stimuli={s.stimuli}
          deviceVerdict={s.deviceVerdict}
          physicalSensors={
            level === 'strong'
              ? [
                  ...new Set(
                    [
                      sensor?.hello.ir && 'infrared camera',
                      (sensor?.hello.gyro || phone?.hello.gyro) && 'motion sensor',
                      phone && 'magnetometer',
                      phone && 'vibration',
                    ].filter((x): x is string => !!x),
                  ),
                ]
              : []
          }
        />
        <DataPanel s={s} />
      </div>

      <div className={`scrim ${drawer ? 'open' : ''}`} onClick={() => setDrawer(false)} aria-hidden="true" />
      <aside id="demo-drawer" className={`drawer ${drawer ? 'open' : ''}`} aria-label="Demo controls" inert={!drawer}>
        <div className="drawer-head">
          <h2>Demo controls</h2>
          <button className="ghost icon" onClick={() => setDrawer(false)} aria-label="Close demo controls">
            <CrossIcon />
          </button>
        </div>

        <label className="field">
          Who is in front of the camera
          <select value={contestant} disabled={running} onChange={(e) => setContestant(e.target.value as Contestant)}>
            <option value="human">A person (live camera)</option>
            <option value="photo">Simulated attacker: a still photo of you</option>
            <option value="fake" disabled={!hasFake}>
              Simulated attacker: generated face
              {hasFake ? '' : ' (no video yet)'}
            </option>
            <option value="replay" disabled={!replay}>
              Simulated attacker: replay of a real person
              {replay ? '' : ' (not recorded yet)'}
            </option>
          </select>
        </label>

        <label className="field">
          Camera
          <select value={cameraId} disabled={running || (contestant !== 'human' && contestant !== 'photo')} onChange={(e) => setCameraId(e.target.value)}>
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

        {pulseSource === 'phone' && contestant === 'human' && (
          <div className="phone-pair">
            {phoneQr ? (
              <img src={phoneQr} alt="QR code that opens the phone sensor page" width={180} height={180} />
            ) : (
              <div className="qr-wait">Getting a pairing code</div>
            )}
            <div>
              <p>{phoneStatus ? PHONE_TEXT[phoneStatus] : ''}</p>
              <p className="small muted">{phoneUrl}</p>
              <p className="small muted">Samples go straight from the phone to this page, not through the server.</p>
            </div>
          </div>
        )}

        {level === 'strong' && (
          <div className="field">
            Step 1 · the phone
            {phone ? (
              <div className="device-on">
                <span>
                  <strong>{phone.hello.id}</strong> connected
                  <span className="muted">
                    {' '}
                    ({phone.simulated ? 'simulated' : sensorNames(phone.hello)})
                  </span>
                </span>
                <button
                  disabled={running}
                  onClick={() => {
                    // Disconnected by hand: the phone is not taken back on its own.
                    if (!phone.simulated) setAutoPhone(false)
                    void phone.close().then(() => setPhone(null))
                  }}
                >
                  Disconnect
                </button>
              </div>
            ) : (
              <div className="device-connect">
                <button onClick={() => void plugIn('android')}>Connect the Android phone</button>
                <span className="small muted">
                  {import.meta.env.DEV ? (
                    <>Plug the phone in by USB and open the Pulse app: on the Strong check it connects by itself.</>
                  ) : (
                    <>
                      Open the Pulse app on the phone, plug it in by USB and run <code>{ANDROID_FORWARD}</code> on this laptop.
                    </>
                  )}
                </span>
                {import.meta.env.DEV && (
                  <div className="sim-box">
                    <label className="check">
                      <input type="checkbox" checked={simPhoneHeld} onChange={(e) => setSimPhoneHeld(e.target.checked)} />
                      Held in a hand (untick: lying on a table)
                    </label>
                    <button onClick={useSimulatedPhone}>Use a simulated phone</button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {level === 'strong' && (
          <div className="field">
            Step 2 · the Pulse sensor
            {sensor ? (
              <div className="device-on">
                <span>
                  <strong>{sensor.hello.id}</strong> connected
                  <span className="muted">
                    {' '}
                    ({sensorNames(sensor.hello)})
                  </span>
                </span>
                <button
                  disabled={running}
                  onClick={() => {
                    // Disconnected by hand: the board is not taken back on its own.
                    if (sensor.link === 'usb') setAutoUsb(false)
                    void sensor.close().then(() => {
                      setSensor(null)
                      setPreview('')
                    })
                  }}
                >
                  Disconnect
                </button>
              </div>
            ) : (
              <div className="device-connect">
                <button disabled={!serialSupported || usb.trying} onClick={() => void plugIn('usb')}>
                  {usb.trying ? 'Connecting over USB' : 'Connect over USB'}
                </button>
                {serialSupported && (
                  <span className={`small ${usbNeedsAllowing ? 'warn' : 'muted'}`} role="status">
                    {usb.trying
                      ? 'A board is on a USB port: asking it who it is.'
                      : usbNeedsAllowing
                        ? `A board is plugged in on ${usb.plugged.join(', ')}. Press "Connect over USB" and choose it, once: after that it connects by itself.`
                        : !autoUsb
                          ? 'Disconnected by hand: press "Connect over USB" to take the board back.'
                          : usb.silent
                            ? 'The board on USB did not answer as a Pulse device. Is a serial monitor still open on its port?'
                            : 'Plug the board in and choose its port here once: from then on it connects by itself.'}
                  </span>
                )}
                <div className="row">
                  <input className="address" value={deviceUrl} onChange={(e) => setDeviceUrl(e.target.value)} aria-label="Device address on the network" />
                  <button onClick={() => void plugIn('network')}>Connect</button>
                </div>
                {import.meta.env.DEV && (
                  <div className="sim-box">
                    <label className="field">
                      Simulated Pulse sensor
                      <select value={simProfile} onChange={(e) => setSimProfile(e.target.value as SimProfile)}>
                        {PROFILES.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="small muted">{PROFILES.find((p) => p.id === simProfile)?.note}</span>
                    <div className="caps" role="group" aria-label="Sensors of the simulated Pulse sensor">
                      {CAPS.map((c) => (
                        <label key={c.key} className="check">
                          <input type="checkbox" checked={simCaps[c.key]} onChange={() => setSimCaps((x) => ({ ...x, [c.key]: !x[c.key] }))} />
                          {c.name}
                        </label>
                      ))}
                      <label className="check">
                        <input type="checkbox" checked={simTasks} onChange={(e) => setSimTasks(e.target.checked)} />
                        Gives the instructions itself, as the Pi
                      </label>
                    </div>
                    <button onClick={useSimulated}>Use the simulated Pulse sensor</button>
                  </div>
                )}
              </div>
            )}
            {!serialSupported && <span className="small muted">USB devices need Chrome or Edge on a computer.</span>}
            {deviceError && <span className="small warn">{deviceError}</span>}
          </div>
        )}

        {level === 'strong' && (
          <label className="check">
            <input
              type="checkbox"
              checked={forge}
              disabled={running}
              onChange={(e) => {
                setForge(e.target.checked)
                if (e.target.checked) setResend(false)
              }}
            />
            Simulated attacker: change the devices' verdicts in the browser
          </label>
        )}

        {level === 'strong' && (
          <label className="check">
            <input
              type="checkbox"
              checked={resend}
              disabled={running || !signed}
              onChange={(e) => {
                setResend(e.target.checked)
                if (e.target.checked) setForge(false)
              }}
            />
            Simulated attacker: send the last accepted verdicts again
            {signed ? '' : ' (pass one check first)'}
          </label>
        )}

        {s.phase === 'done' && contestant === 'human' && (
          <div className="field">
            Replay attacker
            <button onClick={saveReplay}>Save this run as the replay attacker</button>
            <span className="small muted">Put the two downloaded files in web/public/attackers/.</span>
          </div>
        )}
        <div className="field">
          Experiments
          <Link to="/pupil" className="button lab-link">
            Pupil reflex experiment
          </Link>
          <button
            onClick={() => {
              setDrawer(false)
              setParams(
                (p) => {
                  p.set('outro', '')
                  return p
                },
                { replace: true },
              )
            }}
          >
            Play the ending of a passed check
          </button>
        </div>
      </aside>
    </div>
  )
}

const STEPS = ['Ready', 'Follow the prompts', 'Verdict']
const STEP_OF: Record<Snapshot['phase'], number> = {
  idle: 0,
  starting: 0,
  running: 1,
  deciding: 2,
  done: 2,
  error: 0,
}
const HEAD: Record<Snapshot['phase'], { title: string; sub: string }> = {
  idle: { title: "Let's check you're alive", sub: '' },
  starting: {
    title: 'Getting ready',
    sub: 'Lights down. Finger on the sensor, eyes on the screen.',
  },
  running: {
    title: 'Keep looking at the screen',
    sub: 'Keep your finger on the sensor. Instructions appear over the camera.',
  },
  deciding: {
    title: 'Deciding',
    sub: 'Weighing your pulse, your moves and your reflexes.',
  },
  done: { title: '', sub: '' },
  error: { title: 'Something went wrong', sub: '' },
}
const FAST_INTRO =
  'Face the camera and look at the dot under it. One surprise flash, a few seconds in, and only your reflex is judged. About 5 seconds. For low-risk pages.'
const QUICK_INTRO =
  'Face the camera in even light and turn the sound on. Two quick instructions, then two surprise flashes while you look at a dot under the camera. About 20 seconds. Nothing you show the camera leaves this device.'
const STRONG_INTRO =
  'About a minute. First hold the Android phone: it buzzes, feels how your hand answers and checks for metal near it. Then rest a fingertip on the Pulse sensor and face the camera: it reads your pulse and feels the tremor of your hand. Each device signs its own verdict with its own key.'
/** The three kinds of evidence, each with its state and, on hover, its line. */
function AxesChips({ axes }: { axes: AxesSummary }) {
  return (
    <ul className="axes-chips" aria-label="Evidence">
      {AXIS_NAME.map(({ key, name }) => (
        <li key={key} className={`axis-chip axis-${axes[key]}`} title={axes.notes?.[key]}>
          <strong>{name}</strong> {AXIS_TEXT[axes[key]]}
        </li>
      ))}
    </ul>
  )
}

function pct(share: number): string {
  return `${Math.abs(Math.round(share * 100))}%`
}

/** One flash's pupil reflex in words. */
function pupilText(e: StimulusEvidence): string {
  if (!pupilMeasured(e)) return 'pupil not measured'
  const after = e.pupil!.after
  if (pupilReacted(e)) return `pupil ${pct(after.drop!)} smaller, then wider again`
  if (after.drop! >= CONFIG.pupilPhaseMinDrop && after.recovered === false) return `pupil ${pct(after.drop!)} smaller, but it stayed so`
  return after.drop! > 0 ? `pupil only ${pct(after.drop!)} smaller` : 'pupil did not shrink'
}

/** The pupil's size around one flash: the white band is the flash, the line its size before. */
function PupilCurve({ evidence }: { evidence: StimulusEvidence }) {
  const W = 220
  const H = 44
  const from = -500
  const to = CONFIG.flashMs + CONFIG.pupilLateToMs
  const x = (d: number) => ((d - from) / (to - from)) * W
  const y = (v: number) => Math.min(H, Math.max(0, ((1.08 - v) / 0.28) * H)) // 108% at the top, 80% at the bottom
  const points = (evidence.pupilCurve ?? []).map(([d, v]) => `${x(d).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  return (
    <svg className="pupil-curve" viewBox={`0 0 ${W} ${H}`} width={W} height={H} preserveAspectRatio="none" role="img" aria-label="Pupil size around the flash">
      <rect className="pupil-curve-flash" x={x(0)} y={0} width={x(CONFIG.flashMs) - x(0)} height={H} />
      <line className="pupil-curve-base" x1={0} x2={W} y1={y(1)} y2={y(1)} />
      <polyline className={pupilReacted(evidence) ? 'pupil-curve-line hit' : 'pupil-curve-line'} points={points} />
    </svg>
  )
}

type FaceState = 'none' | 'far' | 'off' | 'ok'
const FACE_CHIP: Record<FaceState, string> = {
  none: 'Looking for a face',
  far: 'Move closer',
  off: 'Centre your face',
  ok: 'Hold still',
}
const FACE_HINT: Record<FaceState, string> = {
  none: 'Show your face to the camera to start',
  far: 'Move closer to the camera, about 25 cm away, so it can see your pupils',
  off: 'Centre your face in the oval',
  ok: 'Hold still for a moment',
}

const MARKER_LABEL = {
  wait: 'not yet',
  live: 'watching',
  hit: 'your body reacted',
  miss: 'no reaction',
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  )
}

function CrossIcon() {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </svg>
  )
}

/** One simple line icon per instruction. Left and right are the subject's own, as on a mirror. */
function TaskIcon({ kind }: { kind: TaskKind }) {
  const paths: Record<TaskKind, string> = {
    blink: 'M3 12c2.5-4 5.5-6 9-6s6.5 2 9 6M3 12c2.5 4 5.5 6 9 6s6.5-2 9-6M12 10v4',
    left: 'M19 12H5M11 6l-6 6 6 6',
    right: 'M5 12h14M13 6l6 6-6 6',
    nod: 'M12 4v16M7 15l5 5 5-5M7 9l5-5 5 5',
    tilt: 'M7 5a8 8 0 0 0 0 14M17 5a8 8 0 0 1 0 14M9 16l8-8',
  }
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[kind]} />
    </svg>
  )
}

function BoltIcon() {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round">
      <path d="M13 3L5 14h6l-1 7 8-11h-6l1-7z" />
    </svg>
  )
}

function SlidersIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  )
}
