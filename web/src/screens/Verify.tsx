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
import { lockExposure, unlockExposure } from '../sensors/exposure'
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
import { StrongFlow, initialStrongFlow, type StrongFlowSnapshot, type StrongMode, type StrongStepState } from '../session/strong-flow'
import { CONFIG, LEVEL_STIMULI } from '../signal/config'
import { analysePulse, roughBpm, type PulseReading } from '../signal/peaks'
import { TASK_NAME, TASK_TEXT, type TaskKind, type TaskResult } from '../signal/tasks'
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

const STRONG_MODE_KEY = 'pulse-strong-mode'
const EPILEPSY_ACK_KEY = 'pulse-epilepsy-ack'
const STRONG_MODES: { mode: StrongMode; name: string; note: string }[] = [
  { mode: 'both', name: 'Both steps', note: 'Step 1 (phone + camera), then Step 2 (ESP32 + Pi)' },
  { mode: 'step1', name: 'Step 1 only', note: 'Phone + camera' },
  { mode: 'step2', name: 'Step 2 only', note: 'ESP32 + Pi' },
]
const PHONE_HINT = 'Open the Pulse app on your Android phone and plug it in by USB.'
const HW_HINT = 'Connect the ESP32/Pi board (or use a simulated device in Demo controls).'

function isStrongMode(x: string | null | undefined): x is StrongMode {
  return x === 'step1' || x === 'step2' || x === 'both'
}

/** The first choice wins: the address (?steps=), then what was picked last time, then the full 2-step check. */
function initialStrongMode(wanted: string | null): StrongMode {
  if (isStrongMode(wanted)) return wanted
  try {
    const saved = localStorage.getItem(STRONG_MODE_KEY)
    if (isStrongMode(saved)) return saved
  } catch {
    // Storage blocked: the default stands.
  }
  return 'both'
}

/** The Strong check's screen state: the live step's check, with the flow's own verdict, errors and network audit laid over it. */
function strongView(held: Snapshot, flow: StrongFlowSnapshot, holding: boolean): Snapshot {
  let s = held
  if (flow.phase === 'step1' || flow.phase === 'step2') {
    // One half of a step can be done while the rest (the phone, the composite check) is still running:
    // no verdict, no ending, until the flow itself has the combined answer.
    if (s.phase === 'done') s = { ...s, phase: 'deciding', message: flow.message || 'Checking the answer', verdict: null, server: null }
  } else if (!holding && flow.phase === 'awaiting-step2') s = { ...s, axes: flow.step1?.axes ?? s.axes, verdict: null, server: null }
  else if (!holding && flow.phase === 'done') {
    s = { ...s, phase: 'done', axes: flow.combinedVerdict?.axes ?? s.axes, verdict: flow.combinedVerdict ?? s.verdict, server: flow.combinedServer ?? s.server }
  } else if (flow.phase === 'error') s = { ...s, phase: 'error', message: flow.error ?? flow.message }
  // What left this device, across both steps.
  return { ...s, net: flow.net, pipeline: flow.pipeline }
}

/** The Android phone app on the other end of the link (not the simulated one). */
function isPhoneLink(h: DeviceHello): boolean {
  return isAndroidEnclave(h) && !h.sim
}

const STEP_STATE_TEXT: Record<StrongStepState, string> = {
  idle: 'Ready',
  waiting: 'Waiting',
  running: 'Running',
  pass: 'Passed ✓',
  fail: 'Failed ✕',
  skipped: 'Skipped',
}

const LEVELS: { level: Level; name: string; time: string }[] = [
  { level: 'fast', name: 'Fast', time: '5 s' },
  { level: 'quick', name: 'Quick', time: '20 s' },
  { level: 'strong', name: 'Strong', time: '2 steps' },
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
  'bad-signature': "The signature does not match this device's key: the verdict was changed after the device signed it.",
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
  // Two independent slots: Step 1's Android phone and Step 2's ESP32 / Raspberry Pi (or its simulation).
  const [phoneDevice, setPhoneDevice] = useState<PulseDevice | null>(null)
  const [hwDevice, setHwDevice] = useState<PulseDevice | null>(null)
  const [phoneError, setPhoneError] = useState('')
  const [hwError, setHwError] = useState('')
  const [strongMode, setStrongMode] = useState<StrongMode>(() => initialStrongMode(params.get('steps')))
  const [flow, setFlow] = useState<StrongFlowSnapshot>(() => initialStrongFlow(initialStrongMode(params.get('steps'))))
  const [deviceUrl, setDeviceUrl] = useState(() => localStorage.getItem('pulse-device-url') ?? 'ws://raspberrypi.local:8765')
  const [preview, setPreview] = useState('')
  const [replay, setReplay] = useState<ReplayData | null>(null)
  const [hasFake, setHasFake] = useState(false)
  const [hasReplayVideo, setHasReplayVideo] = useState(false)
  const [snap, setS] = useState<Snapshot>(IDLE)
  // Step 1's camera check (face instructions, pupil curves), kept for the evidence once Step 2's check replaces it on screen.
  const [step1Cam, setStep1Cam] = useState<Snapshot | null>(null)
  const [recording, setRecording] = useState<Blob | null>(null)
  const [face, setFace] = useState<{
    state: FaceState
    ready: boolean
    close: boolean
  }>({ state: 'none', ready: false, close: false })
  const [epilepsyAck, setEpilepsyAck] = useState(() => {
    try {
      return sessionStorage.getItem(EPILEPSY_ACK_KEY) === '1'
    } catch {
      return false
    }
  })
  const [pendingStart, setPendingStart] = useState<'start' | 'step2' | null>(null)

  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const session = useRef<CheckSession | null>(null)
  const flowRun = useRef<StrongFlow | null>(null)
  const phoneSeries = useRef(new Series())
  const phoneHost = useRef<PhoneHost | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const mounted = useRef(true)
  const exposureTrack = useRef<MediaStreamTrack | null>(null)
  // Each start (or continue) takes a number; one that finds a newer number after waiting for the lock gives way.
  const launchId = useRef(0)

  // A bright flash must not make the camera re-adjust its brightness (that can look like a smaller pupil):
  // hold its exposure while a check runs on this laptop's camera, and give it back when the check ends.
  const holdExposure = useCallback(async (launch: number) => {
    const track = stream.current?.getVideoTracks()[0]
    if (!track || track.readyState !== 'live') return
    const status = await lockExposure(track, video.current)
    if (status.state !== 'locked') return
    if (mounted.current && launch === launchId.current) {
      // Only a lock that took is remembered, so only that is ever given back.
      exposureTrack.current = track
    } else if (!exposureTrack.current && track.readyState === 'live') {
      // Superseded or left behind while the camera was being held, and nobody else holds it: let it go.
      void unlockExposure(track)
    }
  }, [])
  const releaseExposure = useCallback(() => {
    const track = exposureTrack.current
    exposureTrack.current = null
    if (track && track.readyState === 'live') void unlockExposure(track)
  }, [])

  // When a check ends, the screen stays as it was for a moment before the result (and, for a human,
  // the ending) takes it over, so the last flash is not cut short.
  // The Strong check is a flow of two steps: its screen shows whichever step's check is live.
  const strong = level === 'strong'
  const base = strong ? flow.session : snap
  const [released, setReleased] = useState<Snapshot['verdict']>(null)
  useEffect(() => {
    if (base.phase !== 'done' || !base.verdict) return
    const verdict = base.verdict
    const wait = window.setTimeout(() => setReleased(verdict), RESULT_HOLD_MS)
    return () => window.clearTimeout(wait)
  }, [base.phase, base.verdict])
  const holding = base.phase === 'done' && !!base.verdict && base.verdict !== released
  const held: Snapshot = holding ? { ...base, phase: 'deciding', message: 'Checking the answer', verdict: null, server: null } : base
  const s: Snapshot = strong ? strongView(held, flow, holding) : held

  const flowLive = strong && (flow.phase === 'step1' || flow.phase === 'step2')
  const running = flowLive || (s.phase !== 'idle' && s.phase !== 'done' && s.phase !== 'error')
  // Step 1 passed: the flow waits here until the ESP32 / Pi is ready for Step 2.
  const awaiting = strong && flow.phase === 'awaiting-step2' && !running
  // Which step's hardware the screen is about. Step 2 can use the board's own camera instead of this laptop's.
  const stage: 1 | 2 =
    strongMode === 'step2' || flow.phase === 'step2' || flow.phase === 'awaiting-step2' || (flow.phase === 'done' && strongMode === 'both' && !!flow.step2) ? 2 : 1
  const hwSeesFace = strong && stage === 2 && !!hwDevice?.hello.camera

  // Both steps done: Step 1's camera evidence (face instructions, pupil curves) stays beside Step 2's, not replaced by it.
  const step1Evidence = strong && strongMode === 'both' && stage === 2 && s.phase === 'done' ? step1Cam : null
  const evTasks: { task: TaskResult; from: 1 | 2 }[] = [
    ...(step1Evidence?.tasks ?? []).map((task) => ({ task, from: 1 as const })),
    ...s.tasks.map((task) => ({ task, from: stage })),
  ]
  const evStimuli: { e: StimulusEvidence; from: 1 | 2 }[] = [
    ...(step1Evidence?.stimuli ?? []).map((e) => ({ e, from: 1 as const })),
    ...s.stimuli.map((e) => ({ e, from: stage })),
  ]
  // How many flashes this stage gives: Step 1's camera runs the quick check's, not the Strong device's.
  const expectedStimuli = strong && stage === 1 ? CONFIG.quickFlashCount : LEVEL_STIMULI[level]
  // One ratio over the flashes that are listed: the camera's own reactions in Step 1 plus the device's in Step 2.
  const reactionTotals = step1Evidence
    ? {
        total: evStimuli.length,
        reacted: Math.min(evStimuli.length, step1Evidence.stimuli.filter(reacted).length + (s.deviceVerdict ? s.deviceVerdict.reactions : s.stimuli.filter(reacted).length)),
      }
    : undefined
  // The phone's signed verdict stands for Step 1; Step 2's device is the session's own.
  const signedVerdict = s.deviceVerdict ?? (strong && strongMode !== 'step2' ? flow.phone.verdict : null)

  // Between checks the device keeps streaming: show whether its pulse sensor reads a heartbeat right
  // now, so a check is not started while the finger's pulse has faded. A hint only; it blocks nothing.
  const [devicePulse, setDevicePulse] = useState<PulseReading | null>(null)
  useEffect(() => {
    if (!hwDevice || running || !hwDevice.hello.pulse || hwDevice.simulated) return
    const series = new Series()
    let lastRead = 0
    let watching = true
    const mine = {
      onSample: (_deviceMs: number, pulse: number) => {
        if (!watching) return
        const now = performance.now()
        series.push(now, pulse)
        if (now - lastRead < 250) return
        lastRead = now
        const w = series.last(CONFIG.pulseWindowMs)
        setDevicePulse(analysePulse(w.t, w.v))
      },
    }
    // The device object is a live link, not React state to copy: its handlers are swapped in place (a check does the same).
    // oxlint-disable-next-line react/immutability
    hwDevice.handlers = mine
    return () => {
      // The handlers stay where they are until a check puts its own there: the link wraps whatever it
      // is given (watchForLoss), so these cannot be recognised and taken out again. They only go quiet.
      watching = false
      setDevicePulse(null)
    }
  }, [hwDevice, running])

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
      // Give the exposure back while the track is still live; a stopped track cannot be changed.
      releaseExposure()
      for (const t of stream.current?.getTracks() ?? []) t.stop()
      stream.current = null
      exposureTrack.current = null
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
  }, [contestant, cameraId, hasReplayVideo, releaseExposure])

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

  // Leaving the screen ends the run and lets go of the device.
  const phoneRef = useRef<PulseDevice | null>(null)
  const hwRef = useRef<PulseDevice | null>(null)
  useEffect(() => {
    phoneRef.current = phoneDevice
  }, [phoneDevice])
  useEffect(() => {
    hwRef.current = hwDevice
  }, [hwDevice])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      session.current?.stop()
      flowRun.current?.stop()
      releaseExposure()
      void phoneRef.current?.close()
      void hwRef.current?.close()
    }
  }, [releaseExposure])

  // Before a check: the face must be in the oval, close enough to see the pupils, and stay there a moment.
  // The Step 1 camera is always this laptop's; Step 2 may use the board's own.
  const needsFace = contestant === 'human' && !hwSeesFace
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
    launchId.current++
    session.current?.stop()
    flowRun.current?.stop()
    releaseExposure()
    tracker.current ??= new FaceTracker()
    setRecording(null)
    setStep1Cam(null)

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
    const finished = (phase: string) => {
      if ((phase === 'done' || phase === 'error') && recorder.current?.state === 'recording') recorder.current.stop()
      // The camera adjusts itself again between checks (and while the flow waits for the Step 2 board).
      if (phase === 'done' || phase === 'error' || phase === 'awaiting-step2') releaseExposure()
    }

    // Lock exposure only after .lights-down has been active for ~1.8 s so the camera adjusts to the dark
    // screen first (locking on the bright white page makes the dark check pitch-black).
    const source: PulseSourceKind = contestant !== 'human' ? (contestant === 'replay' && replay ? replay.source : 'face') : pulseSource

    if (level === 'strong') {
      session.current = null
      const run = new StrongFlow({
        mode: strongMode,
        contestant,
        pulseSource: source,
        video: video.current,
        tracker: tracker.current,
        phoneSeries: phoneSeries.current,
        phoneDevice,
        hwDevice,
        forge,
        oldVerdict: resend && strongMode !== 'step1' ? signed : null,
        replay: contestant === 'replay' ? replay : null,
        siteKey,
        ctx,
        onChange: (snapshot) => {
          setFlow(snapshot)
          if (snapshot.step1) setStep1Cam(run.step1Camera)
          // An honest verdict of the Step 2 device that the server accepted: what an eavesdropper would have recorded.
          const dv = snapshot.session.deviceVerdict
          if (snapshot.phase === 'done' && snapshot.combinedServer?.ok && snapshot.step2 && dv && !forge && !resend) {
            setSigned({ pass: dv.pass, score: dv.score, sig: dv.sig })
          }
          finished(snapshot.phase)
        },
      })
      flowRun.current = run
      await run.start()
      return
    }

    flowRun.current = null
    const run = new CheckSession({
      level,
      contestant,
      pulseSource: source,
      video: video.current,
      tracker: tracker.current,
      phoneSeries: phoneSeries.current,
      device: null,
      forge,
      replay: contestant === 'replay' ? replay : null,
      siteKey,
      ctx,
      onChange: (snapshot) => {
        setS(snapshot)
        finished(snapshot.phase)
      },
    })
    session.current = run
    await run.start()
  }, [contestant, phoneDevice, hwDevice, forge, resend, signed, level, pulseSource, replay, siteKey, ctx, strongMode, releaseExposure])

  // Step 1 passed: carry on with the ESP32 / Pi.
  const continueToStep2 = () => {
    launchId.current++
    void flowRun.current?.continueToStep2(hwDevice)
  }

  // Always show a photosensitivity / epilepsy warning confirmation before the first flashing check in this session.
  const requestStart = (kind: 'start' | 'step2') => {
    if (!epilepsyAck) {
      setPendingStart(kind)
      return
    }
    if (kind === 'step2') continueToStep2()
    else void start()
  }

  const confirmEpilepsy = () => {
    const action = pendingStart
    setEpilepsyAck(true)
    setPendingStart(null)
    try {
      sessionStorage.setItem(EPILEPSY_ACK_KEY, '1')
    } catch {
      // Storage blocked: acceptance still holds for this page view.
    }
    if (action === 'step2') continueToStep2()
    else if (action === 'start') void start()
  }

  // Lock camera exposure once the dark check screen has settled (~1.8 s into countdown), and always unlock when idle.
  useEffect(() => {
    if (!running || contestant !== 'human' || hwSeesFace) {
      releaseExposure()
      return
    }
    const launch = launchId.current
    const timer = window.setTimeout(() => void holdExposure(launch), 1_800)
    return () => {
      window.clearTimeout(timer)
      releaseExposure()
    }
  }, [running, contestant, hwSeesFace, holdExposure, releaseExposure])

  // The mode is kept for next time, and picking one starts the flow over (the toggle is off while a check runs).
  const chooseMode = (mode: StrongMode) => {
    if (mode === strongMode) return
    flowRun.current?.stop()
    flowRun.current = null
    launchId.current++
    releaseExposure()
    setStep1Cam(null)
    if (recorder.current?.state === 'recording') recorder.current.stop()
    setStrongMode(mode)
    setFlow(initialStrongFlow(mode))
    try {
      localStorage.setItem(STRONG_MODE_KEY, mode)
    } catch {
      // Storage blocked: the choice still holds until the page closes.
    }
  }

  // Each slot drops on its own: losing the phone never drops the board, nor the other way round.
  const dropPhoneDevice = (gone: PulseDevice) => {
    setPhoneDevice((d) => (d === gone ? null : d))
    setPhoneError('The Android phone disconnected.')
    void gone.close()
  }

  const dropHwDevice = (gone: PulseDevice) => {
    setHwDevice((d) => (d === gone ? null : d))
    setPreview('')
    setHwError('The Pulse device disconnected.')
    void gone.close()
  }

  /** The phone belongs to Step 1, a board to Step 2: a link goes to the slot it fits, whichever button found it. */
  const attach = (found: PulseDevice) => {
    const phone = isPhoneLink(found.hello)
    const slot = phone ? phoneRef : hwRef
    // Two links can answer at about the same moment: the first one stays.
    if (slot.current && slot.current !== found) return void found.close()
    slot.current = found
    if (phone) {
      watchForLoss(found, () => dropPhoneDevice(found))
      setPhoneError('')
      setPhoneDevice(found)
    } else {
      watchForLoss(found, () => dropHwDevice(found))
      found.onPreview = setPreview
      setHwError('')
      setHwDevice(found)
    }
  }

  const plugIn = async (link: 'usb' | 'network' | 'android' = 'usb') => {
    const setError = link === 'android' ? setPhoneError : setHwError
    setError('')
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
      if (link === 'android' && !isPhoneLink(found.hello)) {
        void found.close()
        return setError(`${found.hello.id} answered, and it is not the Android phone.`)
      }
      if (link === 'network') localStorage.setItem('pulse-device-url', deviceUrl)
      attach(found)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(link === 'android' ? `${message} Open the Pulse app on the phone, plug it in by USB, then run: ${ANDROID_FORWARD}` : message)
    }
  }

  // Step 2 in a simulated body: a simulated ESP32 / Pi, labelled as simulated on screen.
  const useSimulated = () => {
    const sim = simulatedDevice({ profile: simProfile, caps: simCaps, tasks: simTasks })
    hwRef.current = sim
    setHwError('')
    setHwDevice(sim)
  }

  // Strong check: an Android phone plugged in by USB connects by itself. The dev server forwards its port
  // (vite.config.ts, androidLink) and says at /__android when one is there. Off once the phone is
  // disconnected by hand, until "Connect the Android phone" is pressed again.
  const [autoPhone, setAutoPhone] = useState(true)
  const attachRef = useRef(attach)
  useEffect(() => {
    attachRef.current = attach
  })
  useEffect(() => {
    if (!import.meta.env.DEV || level !== 'strong' || strongMode === 'step2' || phoneDevice || running || !autoPhone) return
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
  }, [level, strongMode, phoneDevice, running, autoPhone])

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
    if (!serialSupported || level !== 'strong' || strongMode === 'step1' || hwDevice || running) return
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
  }, [level, strongMode, hwDevice, running, autoUsb])
  // A board is plugged in but this page was never allowed to open a port: one press is needed, once.
  const usbNeedsAllowing = level === 'strong' && strongMode !== 'step1' && !hwDevice && usb.plugged.length > 0 && usb.allowed === 0

  const saveReplay = () => {
    const data = strong ? flowRun.current?.exportReplay() : session.current?.exportReplay()
    if (!data) return
    download(
      'replay.json',
      new Blob([JSON.stringify(data)], {
        type: 'application/json',
      }),
    )
    if (recording) download('replay.webm', recording)
  }

  // What a Strong check still lacks: Step 1 needs the phone, Step 2 the board. After Step 1 only the board.
  const missing: 'phone' | 'hw' | '' = !strong ? '' : awaiting || strongMode === 'step2' ? (hwDevice ? '' : 'hw') : phoneDevice ? '' : 'phone'
  const blocked =
    missing === 'phone'
      ? PHONE_HINT
      : missing === 'hw'
        ? usb.trying
          ? 'Connecting to the board on USB.'
          : usbNeedsAllowing
            ? `A board is plugged in on ${usb.plugged.join(', ')}: allow it once.`
            : HW_HINT
        : contestant === 'replay' && !replay
          ? 'No replay recorded yet'
          : contestant === 'human' && cameraError && !hwSeesFace
            ? cameraError
            : ''

  // Nothing else in the way: the face must be ready before the check can start.
  const faceHint = !blocked && !running && needsFace && !face.ready ? FACE_HINT[face.state] : ''

  const activePulseSource: PulseSourceKind =
    strong && stage === 2 && hwDevice?.hello.pulse
      ? 'device'
      : contestant === 'replay' && replay
        ? replay.source
        : contestant === 'human'
          ? pulseSource
          : 'face'
  const pulseDisabled = activePulseSource === 'face' && !CONFIG.cameraPulseEnabled
  const pulseUnmeasured = pulseDisabled || (!!s.deviceVerdict && s.deviceVerdict.axes?.cardio === 'na')
  // Once the device has decided, its own reading is the one that counts.
  const shownBpm = pulseUnmeasured ? 0 : s.deviceVerdict ? s.deviceVerdict.bpm : s.pulse?.present ? s.pulse.bpm : 0
  // Before a pulse is confirmed (and between checks, from the device's stream): the wave, and a quick
  // estimate of its rate, marked as an estimate. It decides nothing.
  const liveWave = running || s.phase === 'done' ? (s.pulse?.wave ?? []) : (devicePulse?.wave ?? s.pulse?.wave ?? [])
  const roughRate = shownBpm || pulseUnmeasured ? 0 : roughBpm(liveWave)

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
              resend && s.server?.error === 'bad-signature'
                ? 'That signature was made for an earlier check. Every check gets a new one-time code, so an old verdict is worth nothing.'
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
              sub: !strong
                ? 'A living body answered in real time.'
                : strongMode === 'both'
                  ? 'Phone + camera, then the ESP32 + Pi: a living body answered both, in real time.'
                  : 'A living body answered in real time.',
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
  useEffect(() => {
    if (!pendingStart) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPendingStart(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pendingStart])

  // The room goes dark while the check runs, so the white flash lands hard.
  const lightsDown = s.phase === 'starting' || s.phase === 'running' || s.phase === 'deciding'
  const step = STEP_OF[s.phase]
  // After a check the list of what was seen replaces the live chips and the pulse wave, so it all fits the window.
  const showEvidence = s.phase === 'done' && (evStimuli.length > 0 || evTasks.length > 0)
  const head = HEAD[s.phase]
  // Read the clock while drawing: a surprise is "watching" until its reaction window closes. The
  // session redraws several times a second while a check runs, so this stays current.
  // oxlint-disable-next-line react/purity
  const now = performance.now()
  const pulseLabel =
    strong && stage === 2 && hwDevice?.hello.pulse
      ? 'Pulse sensor'
      : pulseSource === 'phone' && contestant === 'human'
        ? 'Pulse · phone fingertip'
        : 'Pulse · from the camera'

  // Step 2's board, a click away wherever it is missing: no hunting in the drawer.
  const hwQuickConnect = (
    <span className="quick-connect">
      <button className="small-btn" disabled={!serialSupported || usb.trying} onClick={() => void plugIn('usb')}>
        {usb.trying ? 'Connecting over USB' : 'Connect ESP32 over USB'}
      </button>
      <button className="small-btn" onClick={() => void plugIn('network')}>
        Connect Pi
      </button>
      {import.meta.env.DEV && (
        <button className="small-btn" onClick={useSimulated}>
          Use simulated ESP32/Pi
        </button>
      )}
      {hwError && <span className="small warn">{hwError}</span>}
    </span>
  )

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
          {hwSeesFace && preview && <img className="device-view mirrored" src={preview} alt="What the device's camera sees" />}
          {/* What the reflex test is looking at: each eye, its iris and the pupil it measures. */}
          {!showEvidence && <EyeMarks video={video} tracker={tracker} mirrored={contestant === 'human'} />}
          <div className="cam-oval" aria-hidden="true">
            <div className="oval-ring" style={{ '--p': `${s.progress * 360}deg` } as CSSProperties} />
          </div>
          <div className="cam-tags">
            {/* The board's own camera does the looking in Step 2: then this laptop says nothing about the face. */}
            {hwSeesFace ? null : running || !needsFace ? (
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
            {strong && strongMode !== 'step2' && stage === 1 && <PhoneChip phone={flow.phone} device={phoneDevice} live={flow.phase === 'step1'} />}
            {strong && stage === 2 && hwDevice && (
              <span className={`chip ${hwDevice.simulated ? 'chip-warn' : 'chip-ok'}`}>
                {hwDevice.simulated
                  ? `Simulated device${hwDevice.hello.id === 'pulse-sim-pi-01' ? `: ${PROFILES.find((p) => p.id === simProfile)?.name.replace('Simulated attacker: ', '').replace('Simulated ', '')}` : ''}`
                  : `${hwDevice.hello.id} · ${sensorNames(hwDevice.hello)}`}
              </span>
            )}
            {strong && stage === 2 && !running && devicePulse && (
              <span className={`chip ${devicePulse.present ? 'chip-ok' : 'chip-warn'}`}>
                {devicePulse.present ? `Pulse sensor ready: ${Math.round(devicePulse.bpm)} beats per minute` : 'Pulse sensor: no steady pulse yet, wait'}
              </span>
            )}
            {hwSeesFace && <span className="chip chip-ok">Device camera</span>}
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
                {(!pulseDisabled || shownBpm > 0) && (
                  <li className={shownBpm ? 'hit' : pulseUnmeasured ? '' : 'miss'}>
                    <strong>Pulse</strong>
                    <span>
                      {shownBpm ? `${Math.round(shownBpm)} beats per minute` : pulseUnmeasured ? 'not read by this device' : (s.pulse?.reason ?? 'no pulse found')}
                    </span>
                  </li>
                )}
                {evTasks.map(({ task: t, from }, i) => (
                  <li key={`t${i}`} className={t.done ? 'hit' : 'miss'}>
                    <strong>{TASK_NAME[t.kind]}</strong>
                    <span>{t.detail}</span>
                    {strong && <span>{from === 2 && hwDevice?.hello.tasks ? 'judged by the device' : 'checked on this laptop'}</span>}
                    {step1Evidence && <span className="muted">Step {from}</span>}
                  </li>
                ))}
                {evStimuli.map(({ e, from }, i) => (
                  <li key={i} className={reacted(e) ? 'hit' : 'miss'}>
                    <strong>Surprise flash</strong>
                    {step1Evidence && <span className="muted">Step {from}</span>}
                    {e.eyesWatched === false && e.blinkMs === null ? (
                      <span>eyes not watched here</span>
                    ) : (
                      <>
                        <span>{pupilText(e)}</span>
                        <span className="muted">
                          {e.blinkMs !== null
                            ? `blink ${Math.round(e.blinkMs)} ms${pupilMeasured(e) ? ' (secondary)' : ' (fallback)'}`
                            : 'no blink'}
                        </span>
                      </>
                    )}
                    {e.flashStrength != null && (
                      <span title="How much brighter your face got while the screen was white. A lit room gives about +15% to +25%; much less and the pupils barely react.">
                        flash {e.flashStrength >= 0 ? '+' : ''}
                        {Math.round(e.flashStrength * 100)}%{e.flashStrength < CONFIG.flashWeakBelow ? ' (too weak)' : ''}
                      </span>
                    )}
                    {e.deviceMs !== null && (
                      <span>
                        {strong && from === 1 ? 'phone' : 'device'} {Math.round(e.deviceMs)} ms
                      </span>
                    )}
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
          {strong ? (
            <>
              <StrongModeToggle mode={strongMode} disabled={running} onChoose={chooseMode} />
              <StepStrip flow={flow} mode={strongMode} />
            </>
          ) : (
            <ol className="steps" aria-label="Progress">
              {STEPS.map((name, i) => (
                <li key={name} className={i < step ? 'done' : i === step ? 'on' : ''} aria-current={i === step ? 'step' : undefined}>
                  {name}
                </li>
              ))}
            </ol>
          )}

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
              {strong && <StrongBreakdown flow={flow} mode={strongMode} phoneId={flow.phone.deviceId ?? phoneDevice?.hello.id ?? null} hwId={hwDevice?.hello.id ?? null} />}
              {forge && level === 'strong' && signedVerdict && (
                <p className="forge-note">
                  The device signed "{signedVerdict.pass ? 'pass' : 'fail'}, score {signedVerdict.score}". The browser sent "pass, score 99" with that
                  signature.
                </p>
              )}
            </div>
          ) : awaiting && flow.step1 ? (
            <div className="step1-pass" role="status">
              <span className="verdict-icon" aria-hidden="true">
                <CheckIcon />
              </span>
              <div>
                <h1>Step 1 passed ✓</h1>
                <p>Camera + Android phone verified.</p>
                <p className="verdict-score">
                  Score {flow.step1.score} of 100 · signed by {flow.phone.deviceId ?? phoneDevice?.hello.id ?? 'the phone'}
                  {flow.phone.verdict?.sig ? ` · ${flow.phone.verdict.sig.slice(0, 12)}…` : ''}
                </p>
              </div>
            </div>
          ) : (
            <div className="headline">
              <h1>
                {s.task
                  ? TASK_TEXT[s.task.kind]
                  : s.lookHere
                    ? 'Look at the dot'
                    : s.phase === 'idle' && strong
                      ? 'Strong check'
                      : s.phase === 'idle' && level === 'fast'
                        ? 'Fast check'
                        : head.title}
              </h1>
              <p>
                {s.task
                  ? `Instruction ${s.task.index + 1} of ${s.taskTotal}. ${strong && stage === 2 && hwDevice?.hello.pulse ? 'Keep your finger on the sensor.' : 'Keep your face in the oval.'}`
                  : s.lookHere
                    ? "It's under the camera, at the top of the screen. Keep your eyes open and your head still."
                    : s.phase === 'error'
                    ? s.message
                    : s.phase === 'idle'
                      ? strong
                        ? STRONG_INTRO[strongMode]
                        : level === 'fast'
                          ? FAST_INTRO
                          : QUICK_INTRO
                      : strong && running && flow.message
                        ? flow.message
                        : s.phase === 'deciding' && pulseDisabled
                          ? 'Weighing your moves and your reflexes.'
                          : head.sub}
              </p>
            </div>
          )}

          {!pulseDisabled && (
            <div className={`pulse ${showEvidence ? 'pulse-compact' : ''}`}>
              <div className="pulse-head">
                <span className="label">{pulseLabel}</span>
                <span className={`pulse-state ${s.pulse?.present || shownBpm ? 'on' : ''}`}>
                  <span className="chip-dot" aria-hidden="true" />
                  {s.pulse?.present || shownBpm ? 'Reading' : running ? 'Waiting for a beat' : 'Ready'}
                </span>
              </div>
              <div className="bpm-row">
                <span className={`bpm ${shownBpm ? 'bpm-on' : ''}`} style={roughRate ? { opacity: 0.55 } : undefined}>
                  {shownBpm ? Math.round(shownBpm) : roughRate ? `~${roughRate}` : '--'}
                  {shownBpm > 0 && <span className="bpm-heart" style={{ animationDuration: `${60 / shownBpm}s` }} aria-hidden="true" />}
                </span>
                <span className="bpm-unit">
                  beats per
                  <br />
                  minute
                  {roughRate > 0 && (
                    <>
                      <br />
                      estimate
                    </>
                  )}
                </span>
              </div>
              {!showEvidence && <Wave values={liveWave} alive={!!s.pulse?.present || (!running && !!devicePulse?.present)} />}
              <p className="caption">
                {pulseUnmeasured
                  ? 'This device does not read a pulse'
                  : s.deviceVerdict
                  ? s.deviceVerdict.bpm
                    ? 'Pulse read and signed by the device'
                    : roughRate
                      ? "The device did not confirm a pulse. The number is the screen's own estimate and counted for nothing"
                      : 'The device found no pulse'
                  : s.pulse?.present
                    ? 'Pulse found'
                    : roughRate
                      ? 'Estimate from the wave so far, not confirmed yet'
                    : s.phase === 'idle'
                      ? 'Your pulse will appear here'
                      : (s.pulse?.reason ?? 'Reading')}
              </p>
            </div>
          )}

          {!showEvidence && (
            <ol className="checks" aria-label="Checks">
              {Array.from({ length: level === 'fast' ? s.taskTotal : s.taskTotal || CONFIG.taskCount }, (_, i) => {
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
                  length: Math.max(s.stimuli.length, expectedStimuli),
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
            {!running && (
              <div className="epilepsy-banner" role="note" aria-label="Photosensitivity and epilepsy warning">
                <WarningIcon />
                <p>
                  <strong>Photosensitivity &amp; epilepsy warning:</strong> This check darkens the screen and triggers sudden bright white flashes. Do not
                  continue if you have photosensitive epilepsy or sensitivity to flashing light.
                </p>
              </div>
            )}
            {running ? (
              <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(s.progress * 100)}>
                <span style={{ width: `${s.progress * 100}%` }} />
              </div>
            ) : awaiting ? (
              <>
                {hwDevice ? (
                  <button className="primary big" disabled={!!faceHint || (needsFace && !!cameraError)} onClick={() => requestStart('step2')}>
                    Continue to Step 2 (ESP32 + Pi)
                  </button>
                ) : (
                  <>
                    <p className="blocked">{blocked}</p>
                    {hwQuickConnect}
                  </>
                )}
              </>
            ) : (
              <button className="primary big" disabled={!!blocked || !!faceHint} onClick={() => requestStart('start')}>
                {s.phase === 'done' || s.phase === 'error' ? 'Run again' : strong ? STRONG_START[strongMode] : 'Start the check'}
              </button>
            )}
            {faceHint && <p className="blocked">{faceHint}</p>}
            {strong && strongMode === 'both' && !hwDevice && !running && !awaiting && flow.phase !== 'done' && (
              <p className="blocked">The ESP32 + Pi is not connected yet: you can plug it in after Step 1.</p>
            )}
            {blocked && !running && !awaiting && (
              <p className="blocked">
                {missing ? blocked : `${blocked}.`}{' '}
                {missing === 'phone' && (
                  <>
                    <button className="small-btn" onClick={() => void plugIn('android')}>
                      Connect Android phone
                    </button>
                    {phoneError && <span className="small warn"> {phoneError}</span>}
                  </>
                )}{' '}
                {missing === 'hw' && hwQuickConnect}{' '}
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
          axes={s.verdict?.axes ?? s.axes ?? null}
          pulse={s.pulse}
          stimuli={step1Evidence ? evStimuli.map((x) => x.e) : s.stimuli}
          deviceVerdict={s.deviceVerdict}
          expectedStimuli={expectedStimuli}
          reactionTotals={reactionTotals}
          pulseDisabled={pulseDisabled}
          physicalSensors={
            strong
              ? [
                  strongMode !== 'step1' && hwDevice?.hello.ir && 'infrared camera',
                  strongMode !== 'step1' && hwDevice?.hello.gyro && 'motion sensor',
                  strongMode !== 'step2' && phoneDevice && !phoneDevice.hello.sim && 'phone magnetometer',
                ].filter((x): x is string => !!x)
              : []
          }
        />
        <DataPanel s={s} deviceId={signedVerdict?.deviceId ?? (strong && strongMode !== 'step2' ? (flow.phone.deviceId ?? undefined) : undefined)} />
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
            <option value="face">{CONFIG.cameraPulseEnabled ? 'The face, through this camera' : 'The face, through this camera (disabled)'}</option>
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

        {strong && (
          <div className="field">
            Strong check steps
            <StrongModeToggle mode={strongMode} disabled={running} onChoose={chooseMode} />
          </div>
        )}

        {strong && (
          <div className="field">
            Step 1 · Android phone
            {phoneDevice ? (
              <div className="device-on">
                <span>
                  <strong>{phoneDevice.hello.id}</strong> connected
                  <span className="muted">
                    {' '}
                    ({sensorNames(phoneDevice.hello)})
                  </span>
                </span>
                <button
                  disabled={running}
                  onClick={() => {
                    // Disconnected by hand: the phone is not taken back on its own.
                    setAutoPhone(false)
                    void phoneDevice.close().then(() => setPhoneDevice(null))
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
              </div>
            )}
            {phoneError && <span className="small warn">{phoneError}</span>}
          </div>
        )}

        {strong && (
          <div className="field">
            Step 2 · ESP32 / Raspberry Pi
            {hwDevice ? (
              <div className="device-on">
                <span>
                  <strong>{hwDevice.hello.id}</strong> {hwDevice.simulated ? 'simulated' : 'connected'}
                  <span className="muted">
                    {' '}
                    ({sensorNames(hwDevice.hello)})
                  </span>
                </span>
                <button
                  disabled={running}
                  onClick={() => {
                    // Disconnected by hand: the board is not taken back on its own.
                    if (hwDevice.link === 'usb') setAutoUsb(false)
                    void hwDevice.close().then(() => {
                      setHwDevice(null)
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
                  <input className="address" value={deviceUrl} onChange={(e) => setDeviceUrl(e.target.value)} aria-label="Raspberry Pi address on the network" />
                  <button onClick={() => void plugIn('network')}>Connect</button>
                </div>
                {import.meta.env.DEV && (
                  <div className="sim-box">
                    <label className="field">
                      Simulated device
                      <select value={simProfile} onChange={(e) => setSimProfile(e.target.value as SimProfile)}>
                        {PROFILES.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="small muted">{PROFILES.find((p) => p.id === simProfile)?.note}</span>
                    <div className="caps" role="group" aria-label="Sensors of the simulated device">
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
                    <button onClick={useSimulated}>Use the simulated device</button>
                  </div>
                )}
              </div>
            )}
            {!serialSupported && <span className="small muted">USB devices need Chrome or Edge on a computer.</span>}
            {hwError && <span className="small warn">{hwError}</span>}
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
            Simulated attacker: change the device's verdict in the browser
          </label>
        )}

        {level === 'strong' && (
          <label className="check">
            <input
              type="checkbox"
              checked={resend && strongMode !== 'step1'}
              disabled={running || !signed || strongMode === 'step1'}
              onChange={(e) => {
                setResend(e.target.checked)
                if (e.target.checked) setForge(false)
              }}
            />
            Simulated attacker: send the last accepted verdict again
            {strongMode === 'step1' ? ' (needs Step 2: it is that device\'s verdict)' : signed ? '' : ' (pass one check with Step 2 first)'}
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

      {pendingStart && (
        <div className="modal-backdrop" onClick={() => setPendingStart(null)}>
          <div
            className="modal-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="epilepsy-modal-title"
            aria-describedby="epilepsy-modal-desc"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <span className="modal-icon" aria-hidden="true">
                <WarningIcon />
              </span>
              <h2 id="epilepsy-modal-title">Photosensitivity &amp; epilepsy warning</h2>
            </div>
            <p id="epilepsy-modal-desc">
              This check darkens the screen and triggers sudden, full-screen bright white flashes to measure involuntary eye reflexes. If you or anyone watching
              the screen has photosensitive epilepsy or a history of seizures triggered by flashing lights, please stop and do not run this test.
            </p>
            <div className="modal-actions">
              <button type="button" onClick={() => setPendingStart(null)}>
                Cancel
              </button>
              <button type="button" className="primary" onClick={confirmEpilepsy}>
                I understand, start the check
              </button>
            </div>
          </div>
        </div>
      )}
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
  'Face the camera in even light. Two quick instructions, then two surprise flashes while you look at a dot under the camera. About 20 seconds. Nothing you show the camera leaves this device.'
const STRONG_INTRO: Record<StrongMode, string> = {
  both: 'Two steps. First the camera and the Android phone in your hand, then the ESP32 + Pi. Each signs its own verdict; nothing you show the camera leaves this device.',
  step1:
    'Face the camera and hold the Android phone in your hand. It buzzes and listens to how your hand answers, then signs its verdict. Nothing it measures leaves the phone.',
  step2: 'Rest a fingertip on the Pulse sensor and face the camera. Follow two quick instructions. The ESP32 + Pi reads your pulse and signs its verdict.',
}
const STRONG_START: Record<StrongMode, string> = {
  both: 'Start 2-Step Strong check',
  step1: 'Start Step 1 (Phone + Camera)',
  step2: 'Start Step 2 (ESP32 + Pi)',
}

/** One tap to choose which steps of the Strong check run. */
function StrongModeToggle({ mode, disabled, onChoose }: { mode: StrongMode; disabled: boolean; onChoose(m: StrongMode): void }) {
  return (
    <div className="seg strong-modes" role="group" aria-label="Strong check steps">
      {STRONG_MODES.map((m) => (
        <button key={m.mode} className={mode === m.mode ? 'on' : ''} aria-pressed={mode === m.mode} disabled={disabled} title={m.note} onClick={() => onChoose(m.mode)}>
          {m.name}
        </button>
      ))}
    </div>
  )
}

/** The two steps as calm pills: what each is, and where it stands. */
function StepStrip({ flow, mode }: { flow: StrongFlowSnapshot; mode: StrongMode }) {
  const steps: { n: 1 | 2; name: string; state: StrongStepState; active: boolean; off: string }[] = [
    { n: 1, name: 'Step 1 · Phone + Camera', state: flow.step1State, active: flow.phase === 'step1' || (flow.phase === 'idle' && mode !== 'step2'), off: 'Skipped (Step 2 only)' },
    {
      n: 2,
      name: 'Step 2 · ESP32 + Pi',
      state: flow.phase === 'awaiting-step2' && flow.step2State === 'idle' ? 'waiting' : flow.step2State,
      active: flow.phase === 'step2' || flow.phase === 'awaiting-step2' || (flow.phase === 'idle' && mode === 'step2'),
      off: 'Skipped (Step 1 only)',
    },
  ]
  return (
    <ol className="strong-strip" aria-label="Strong check steps">
      {steps.map((st) => (
        <li key={st.n} className={`strong-step state-${st.state} ${st.active ? 'on' : ''}`} aria-current={st.active ? 'step' : undefined}>
          <strong>{st.name}</strong>
          <span>{st.state === 'skipped' ? st.off : STEP_STATE_TEXT[st.state]}</span>
        </li>
      ))}
    </ol>
  )
}

/** The phone's live line on the camera: connected, which of its pulses, then signed or failed. */
function PhoneChip({ phone, device, live }: { phone: StrongFlowSnapshot['phone']; device: PulseDevice | null; live: boolean }) {
  const id = phone.deviceId ?? device?.hello.id
  if (phone.status === 'pass') return <span className="chip chip-ok">Phone signed ✓</span>
  if (phone.status === 'fail' || phone.status === 'error') return <span className="chip chip-warn">Phone failed</span>
  if (live && phone.status === 'starting' && phone.buzzIndex === 0) return <span className="chip chip-ok">Phone · waiting for face tasks</span>
  if (live && (phone.status === 'running' || phone.status === 'starting' || phone.status === 'verifying')) {
    const n = Math.min(Math.max(phone.buzzIndex, 1), phone.buzzTotal)
    return <span className="chip chip-ok">{phone.status === 'verifying' ? 'Phone · verifying' : `Phone · pulse ${n}/${phone.buzzTotal}`}</span>
  }
  return device ? <span className="chip chip-ok">Android phone · {id}</span> : <span className="chip">Android phone · not connected</span>
}

/** Each step's result next to the combined one. */
function StrongBreakdown({ flow, mode, phoneId, hwId }: { flow: StrongFlowSnapshot; mode: StrongMode; phoneId: string | null; hwId: string | null }) {
  const rows = [
    { name: 'Step 1 · Phone + Camera', state: flow.step1State, outcome: flow.step1, device: phoneId, off: mode === 'step2' },
    { name: 'Step 2 · ESP32 + Pi', state: flow.step2State, outcome: flow.step2, device: hwId, off: mode === 'step1' },
  ]
  return (
    <dl className="breakdown" aria-label="2-step breakdown">
      {rows.map((r) => (
        <div key={r.name} className={`breakdown-row ${r.off || r.state === 'skipped' ? 'off' : r.outcome ? (r.outcome.pass ? 'pass' : 'fail') : ''}`}>
          <dt>{r.name}</dt>
          <dd>
            {r.off || !r.outcome ? (
              'Skipped'
            ) : (
              <>
                {r.outcome.pass ? 'Pass ✓' : 'Fail ✕'} · score {r.outcome.score}
                {r.device ? ` · ${r.device}` : ''}
              </>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}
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

/** A gap between two camera frames longer than this is a blink or a lost frame: the line breaks there instead of bridging it. */
const CURVE_GAP_MS = 160

/** The pupil's size around one flash: the white band is the flash, the line its size before. */
function PupilCurve({ evidence }: { evidence: StimulusEvidence }) {
  const W = 220
  const H = 44
  const from = -500
  const to = CONFIG.flashMs + CONFIG.pupilLateToMs
  const curve = evidence.pupilCurve ?? []
  const x = (d: number) => ((d - from) / (to - from)) * W
  // Scaled to what was measured (never less than 80% to 108%), so a spike or a deep drop is drawn, not clipped flat.
  const values = curve.map(([, v]) => v).filter(Number.isFinite)
  const lo = Math.min(0.8, ...values.map((v) => v - 0.03))
  const hi = Math.max(1.08, ...values.map((v) => v + 0.03))
  const y = (v: number) => ((hi - v) / (hi - lo)) * H
  // Frames with no gap over CURVE_GAP_MS between them are one stretch of line.
  const segments: [number, number][][] = []
  for (const point of curve) {
    const last = segments[segments.length - 1]
    if (last && point[0] - last[last.length - 1][0] <= CURVE_GAP_MS) last.push(point)
    else segments.push([point])
  }
  const lineClass = pupilReacted(evidence) ? 'pupil-curve-line hit' : 'pupil-curve-line'
  return (
    <svg className="pupil-curve" viewBox={`0 0 ${W} ${H}`} width={W} height={H} preserveAspectRatio="none" role="img" aria-label="Pupil size around the flash">
      <rect className="pupil-curve-flash" x={x(0)} y={0} width={x(CONFIG.flashMs) - x(0)} height={H} />
      <line className="pupil-curve-base" x1={0} x2={W} y1={y(1)} y2={y(1)} />
      {segments.map((seg, i) =>
        seg.length > 1 ? (
          <polyline key={i} className={lineClass} points={seg.map(([d, v]) => `${x(d).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} />
        ) : (
          <circle key={i} className={lineClass} cx={x(seg[0][0])} cy={y(seg[0][1])} r={1.2} />
        ),
      )}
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

function WarningIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  )
}
