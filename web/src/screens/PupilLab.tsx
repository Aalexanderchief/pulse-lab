// The pupil experiment: does this camera see the pupil shrink after a flash, well enough to count?
// Everything stays in this tab: the page makes no requests at all.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Wordmark } from '../components/Wordmark'
import { EYE_PATCH_PX, FaceTracker, type EyePatch } from '../sensors/face'
import { CONFIG } from '../signal/config'
import { lockExposure, unlockExposure, type ExposureStatus } from '../sensors/exposure'
import { flashStrength, pupilEdgeFit, pupilPhases, pupilResponse, pupilSize, type PupilFit, type PupilPhases, type PupilResponse, type PupilSize } from '../signal/pupil'

// A longer flash shrinks the pupil further and holds it smaller; the camera sees the eye well lit meanwhile.
const FLASH_CHOICES = [200, 500, 1_000]
const FLASH_DEFAULT_MS = 500
const KEEP_MS = 20_000 // the live chart and the judging look no further back than this
const LOG_MAX_FRAMES = 30 * 60 * 10 // ten minutes kept for "Save data"
const CHART_MS = 6_000
// A flash is judged this long after it ends: once the pupil has had time to widen again.
const AFTER_MS = Math.max(CONFIG.pupilToMs, CONFIG.pupilLateToMs) + 150
const SERIES_FLASHES = 5
const BLINK_SHUT = 0.35 // above this the lids cover too much of the pupil
const OVERLAY_TO_MS = 3_500 // the flash-curve chart runs from 0.5 s before to this long after
const SETTLE_MS = 2_500 // the camera finds its exposure for the dark room before it is held

/** What is in front of the camera: a live eye, or a stand-in that cannot react (the control). */
type Subject = 'me' | 'photo' | 'video'
const SUBJECT_NAME: Record<Subject, string> = { me: 'Me', photo: 'Photo on a phone', video: 'Video on a phone' }

interface EyeView {
  patch: EyePatch
  /** The area measure (what the check uses). */
  m: PupilSize
  /** The edge fit, measured beside it for comparison. */
  fit: PupilFit
}

interface Flash {
  at: number
  ms: number
}

/** Everything measured, one entry per camera frame, for "Save data". Numbers only: no pictures. */
interface LogFrame {
  t: number
  size: number | null
  /** The subject's right eye, then left. */
  eyes: [number | null, number | null]
  /** The same by the edge fit. */
  sizeFit: number | null
  eyesFit: [number | null, number | null]
  contrast: [number | null, number | null]
  irisCameraPx: number | null
  blink: number
  /** Each eye's closure score, the subject's right eye first. */
  blinkEyes: [number | null, number | null]
  /** Mean brightness of the forehead and cheeks (0-255): how much light the flash put on the face. */
  skin: number | null
  /** Head pose as the tracker gives it, before headYawSign: turn (face widths), nod (share of the eyes-to-chin distance), tilt (degrees). */
  yaw: number | null
  pitch: number | null
  roll: number | null
  face: boolean
  flashOn: boolean
}

interface Trial {
  at: number
  ms: number
  subject: Subject
  result: PupilResponse | null
  /** While lit and after the light went off, judged apart. */
  phases: PupilPhases | null
  /** The same judgement on the edge-fit sizes. */
  phasesFit: PupilPhases | null
  /** Frame-to-frame wobble in the half second before the flash, as a share of the size, by each measure. */
  jitter: number
  jitterFit: number
  /** How much brighter the face got while the screen was white, as a share: how strong the flash was. */
  strength: number
  /** Sizes from 0.5 s before to 2 s after, as a share of the size before (for the overlay chart). */
  curve: { d: number; v: number }[]
}

interface Live {
  face: boolean
  size: number | null
  contrast: number | null
  irisCameraPx: number | null
  reason: string
  /** Head turn as the check reads it (CONFIG.headYawSign applied): positive = to the subject's left. */
  yaw: number | null
}

/** Which way the check thinks the head is turned, so "Turn your head left/right" can be confirmed on a face. */
function headDirection(yaw: number | null): string {
  if (yaw == null) return '—'
  const n = yaw.toFixed(2)
  if (yaw > CONFIG.headTurnThreshold) return `${n} · turned to your left`
  if (yaw < -CONFIG.headTurnThreshold) return `${n} · turned to your right`
  return `${n} · facing the camera`
}

export function PupilLab() {
  const video = useRef<HTMLVideoElement>(null)
  const eyeCanvases = [useRef<HTMLCanvasElement>(null), useRef<HTMLCanvasElement>(null)]
  const chart = useRef<HTMLCanvasElement>(null)
  const overlay = useRef<HTMLCanvasElement>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const data = useRef({ t: [] as number[], v: [] as number[], fit: [] as number[], skin: [] as number[] })
  const flashes = useRef<Flash[]>([])
  const timers = useRef<number[]>([])
  const log = useRef<LogFrame[]>([])
  const flashMsRef = useRef(FLASH_DEFAULT_MS)
  const subjectRef = useRef<Subject>('me')
  const track = useRef<MediaStreamTrack | null>(null)

  const [cameraError, setCameraError] = useState('')
  const [ready, setReady] = useState(false)
  const [resolution, setResolution] = useState('')
  const [live, setLive] = useState<Live>({ face: false, size: null, contrast: null, irisCameraPx: null, reason: '', yaw: null })
  const [flash, setFlash] = useState(false)
  const [trials, setTrials] = useState<Trial[]>([])
  const [seriesLeft, setSeriesLeft] = useState(0)
  const [countdown, setCountdown] = useState<number | null>(null)
  const [flashMs, setFlashMs] = useState(FLASH_DEFAULT_MS)
  const [subject, setSubject] = useState<Subject>('me')
  const [exposure, setExposure] = useState<ExposureStatus>({ state: 'automatic', detail: 'Waiting for the camera.' })
  const [fps, setFps] = useState<number | null>(null)

  // Camera at the highest resolution it offers up to 1920 × 1080: the pupil is only a few pixels wide.
  useEffect(() => {
    let stream: MediaStream | null = null
    let cancelled = false
    const el = video.current
    if (!navigator.mediaDevices) {
      queueMicrotask(() => setCameraError('This browser gives pages no camera here (the page must be on https or localhost).'))
      return
    }
    navigator.mediaDevices
      .getUserMedia({ audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } })
      .then(async (media) => {
        if (cancelled) return media.getTracks().forEach((t) => t.stop())
        stream = media
        track.current = media.getVideoTracks()[0] ?? null
        if (!el) return
        el.srcObject = media
        await el.play().catch(() => {})
        setResolution(`${el.videoWidth} × ${el.videoHeight}`)
        tracker.current ??= new FaceTracker()
        await tracker.current.init()
        if (!cancelled) setReady(true)
        // Let the camera settle on the dark room, then hold its exposure.
        await new Promise((r) => setTimeout(r, SETTLE_MS))
        if (!cancelled && track.current) setExposure(await lockExposure(track.current))
      })
      .catch((e: Error) => setCameraError(`No camera: ${e.message}`))
    return () => {
      cancelled = true
      for (const t of stream?.getTracks() ?? []) t.stop()
    }
  }, [])

  // Measure every frame; redraw the numbers about ten times a second.
  useEffect(() => {
    if (!ready) return
    let raf = 0
    let lastUi = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const el = video.current
      const tr = tracker.current
      if (!el || !tr) return
      const now = performance.now()
      const frame = tr.read(el, now)
      if (!frame) return
      let views: (EyeView | null)[] = [null, null]
      let size = NaN
      let sizeFit = NaN
      let reason = frame.found ? '' : 'no face'
      if (frame.found && frame.blink < BLINK_SHUT) {
        views = tr.eyes(el).map((patch) =>
          patch
            ? { patch, m: pupilSize(patch.red, EYE_PATCH_PX, patch.irisRadius), fit: pupilEdgeFit(patch.red, EYE_PATCH_PX, patch.irisRadius) }
            : null,
        )
        const sizes = views.flatMap((e) => (e?.m.size != null ? [e.m.size] : []))
        if (sizes.length > 0) size = sizes.reduce((a, b) => a + b, 0) / sizes.length
        else reason = views.find((e) => e)?.m.reason ?? 'eyes out of the picture'
        const fits = views.flatMap((e) => (e?.fit.size != null ? [e.fit.size] : []))
        if (fits.length > 0) sizeFit = fits.reduce((a, b) => a + b, 0) / fits.length
      } else if (frame.found) reason = 'eyes shut'

      const d = data.current
      d.t.push(now)
      d.v.push(size)
      d.fit.push(sizeFit)
      d.skin.push(frame.found ? (frame.red + frame.green + frame.blue) / 3 : NaN)
      while (d.t.length > 0 && d.t[0] < now - KEEP_MS) {
        d.t.shift()
        d.v.shift()
        d.fit.shift()
        d.skin.shift()
      }
      views.forEach((e, i) => drawEye(eyeCanvases[i].current, e))

      const last = flashes.current[flashes.current.length - 1]
      const r3 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000)
      log.current.push({
        t: Math.round(now),
        size: r3(size),
        eyes: [r3(views[0]?.m.size), r3(views[1]?.m.size)],
        sizeFit: r3(sizeFit),
        eyesFit: [r3(views[0]?.fit.size), r3(views[1]?.fit.size)],
        contrast: [r3(views[0]?.m.contrast), r3(views[1]?.m.contrast)],
        irisCameraPx: r3(views.find((e) => e)?.patch.irisRadiusCameraPx),
        blink: r3(frame.blink) ?? 0,
        blinkEyes: [r3(frame.blinkEyes?.[0]), r3(frame.blinkEyes?.[1])],
        skin: frame.found ? Math.round(((frame.red + frame.green + frame.blue) / 3) * 10) / 10 : null,
        yaw: frame.found ? r3(frame.yaw) : null,
        pitch: frame.found ? r3(frame.pitch) : null,
        roll: frame.found ? r3(frame.roll) : null,
        face: frame.found,
        flashOn: !!last && now >= last.at && now < last.at + last.ms,
      })
      if (log.current.length > LOG_MAX_FRAMES) log.current.shift()

      if (now - lastUi > 100) {
        lastUi = now
        drawChart(chart.current, d.t, d.v, flashes.current, now)
        const recent = log.current.slice(-31)
        if (recent.length > 10) setFps(Math.round((1000 * (recent.length - 1)) / (recent[recent.length - 1].t - recent[0].t)))
        const valid = views.filter((e): e is EyeView => !!e)
        setLive({
          face: frame.found,
          size: Number.isFinite(size) ? size : null,
          contrast: valid.length ? Math.min(...valid.map((e) => e.m.contrast)) : null,
          irisCameraPx: valid.length ? valid[0].patch.irisRadiusCameraPx : null,
          reason,
          yaw: frame.found ? frame.yaw * CONFIG.headYawSign : null,
        })
      }
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
    // The canvas refs are stable for the page's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])

  useEffect(() => drawOverlay(overlay.current, trials), [trials])
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])

  const fire = useCallback(() => {
    const at = performance.now()
    const ms = flashMsRef.current
    flashes.current.push({ at, ms })
    setFlash(true)
    timers.current.push(window.setTimeout(() => setFlash(false), ms))
    const who = subjectRef.current
    setTrials((all) => [...all, { at, ms, subject: who, result: null, phases: null, phasesFit: null, jitter: NaN, jitterFit: NaN, strength: NaN, curve: [] }])
    timers.current.push(
      window.setTimeout(() => {
        const { t, v, fit, skin } = data.current
        const result = pupilResponse(t, v, at)
        const phases = pupilPhases(t, v, at, ms)
        const phasesFit = pupilPhases(t, fit, at, ms)
        const jitter = jitterBefore(t, v, at)
        const jitterFit = jitterBefore(t, fit, at)
        const strength = flashStrength(t, skin, at, ms)
        const curve: Trial['curve'] = []
        if (result.base) {
          for (let i = 0; i < t.length; i++) {
            const dt = t[i] - at
            if (dt >= -500 && dt <= OVERLAY_TO_MS && Number.isFinite(v[i])) curve.push({ d: dt, v: v[i] / result.base })
          }
        }
        setTrials((all) => all.map((x) => (x.at === at ? { ...x, result, phases, phasesFit, jitter, jitterFit, strength, curve } : x)))
      }, AFTER_MS + ms),
    )
  }, [])

  /** Downloads every measurement as a JSON file: numbers only, no pictures. Nothing is uploaded. */
  const saveData = () => {
    const frames = log.current
    const t0 = frames[0]?.t ?? 0
    const file = {
      what: 'Pulse pupil experiment: pupil radius / iris radius per camera frame (size: area measure; sizeFit: edge fit)',
      savedAt: new Date().toISOString(),
      camera: resolution,
      frameRate: fps,
      exposure,
      thresholds: {
        pupilMinContrast: CONFIG.pupilMinContrast,
        pupilBaselineMs: CONFIG.pupilBaselineMs,
        pupilFromMs: CONFIG.pupilFromMs,
        pupilToMs: CONFIG.pupilToMs,
        pupilMinDrop: CONFIG.pupilMinDrop,
        pupilOnsetMinMs: CONFIG.pupilOnsetMinMs,
        pupilOnsetMaxMs: CONFIG.pupilOnsetMaxMs,
        pupilMinSnr: CONFIG.pupilMinSnr,
        pupilAfterFromMs: CONFIG.pupilAfterFromMs,
        pupilAfterToMs: CONFIG.pupilAfterToMs,
        pupilPhaseMinDrop: CONFIG.pupilPhaseMinDrop,
        pupilPhaseMinRatio: CONFIG.pupilPhaseMinRatio,
        pupilLateFromMs: CONFIG.pupilLateFromMs,
        pupilLateToMs: CONFIG.pupilLateToMs,
        pupilRecoverMinRatio: CONFIG.pupilRecoverMinRatio,
        // The quick check's wait before a flash: these limits are what this recording helps tune.
        headYawSign: CONFIG.headYawSign,
        flashReadyMs: CONFIG.flashReadyMs,
        flashStillYaw: CONFIG.flashStillYaw,
        flashStillPitch: CONFIG.flashStillPitch,
        flashReadyPupilShare: CONFIG.flashReadyPupilShare,
      },
      flashes: trials.map((x) => ({
        atMs: Math.round(x.at - t0),
        flashMs: x.ms,
        subject: x.subject,
        result: x.result,
        phases: x.phases,
        phasesFit: x.phasesFit,
        jitter: x.jitter,
        jitterFit: x.jitterFit,
        flashStrength: x.strength,
      })),
      frames: frames.map((f) => ({ ...f, t: f.t - t0 })),
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `pupil-lab-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1_000)
  }

  const runSeries = () => {
    // "3, 2, 1" first, to settle and look at the dot; then the first flash at a moment nobody knows.
    for (let n = CONFIG.countdownS; n > 0; n--) {
      timers.current.push(window.setTimeout(() => setCountdown(n), (CONFIG.countdownS - n) * 1_000))
    }
    timers.current.push(window.setTimeout(() => setCountdown(null), CONFIG.countdownS * 1_000))
    // Random gaps, so the eyes cannot get ready for the next one; long enough for the pupil to recover.
    // At least 2 s after the countdown, so its digits have long left the screen before the size is taken.
    let when = CONFIG.countdownS * 1_000 + 2_000 + Math.random() * 1_500
    for (let i = 0; i < SERIES_FLASHES; i++) {
      const left = SERIES_FLASHES - i - 1
      timers.current.push(
        window.setTimeout(() => {
          fire()
          setSeriesLeft(left)
        }, when),
      )
      when += 5_000 + Math.random() * 2_500 + flashMsRef.current
    }
    setSeriesLeft(SERIES_FLASHES)
  }

  const judged = trials.filter((t) => t.phases)
  // Per subject: how often each phase saw a shrink. A photo or video should show none after the light.
  const bySubject = (Object.keys(SUBJECT_NAME) as Subject[]).flatMap((who) => {
    const mine = judged.filter((t) => t.subject === who)
    if (mine.length === 0) return []
    const afterDrops = mine.flatMap((t) => (t.phases!.after.drop != null ? [t.phases!.after.drop] : []))
    return [
      {
        who,
        n: mine.length,
        lit: mine.filter((t) => t.phases!.lit.seen).length,
        after: mine.filter((t) => t.phases!.after.seen).length,
        afterMedian: afterDrops.length ? median(afterDrops) : null,
        afterFit: mine.filter((t) => t.phasesFit?.after.seen).length,
        jitter: median(mine.flatMap((t) => (Number.isFinite(t.jitter) ? [t.jitter] : []))),
        jitterFit: median(mine.flatMap((t) => (Number.isFinite(t.jitterFit) ? [t.jitterFit] : []))),
        strength: median(mine.flatMap((t) => (Number.isFinite(t.strength) ? [t.strength] : []))),
      },
    ]
  })
  const toggleExposure = async () => {
    if (!track.current) return
    setExposure(exposure.state === 'locked' ? await unlockExposure(track.current) : await lockExposure(track.current))
  }
  const detail = live.irisCameraPx
  const detailNote =
    detail == null ? '' : detail < CONFIG.faceMinIrisPx ? 'too far: move closer' : detail < 15 ? 'enough, closer is better' : 'good'

  return (
    <div className="lab lights-down">
      {flash && <div className="flash" />}
      <header className="topbar">
        <Link to="/" className="brand" aria-label="Pulse home">
          <Wordmark />
        </Link>
        <span className="chip chip-warn">Experiment</span>
        <Link to="/verify" className="button">
          Back to the check
        </Link>
      </header>

      <div className="lab-fixation" aria-hidden="true" />
      {countdown !== null && (
        <div className="lab-countdown" key={countdown} role="status" aria-label={`Starting in ${countdown}`}>
          {countdown}
        </div>
      )}

      <main className="lab-grid">
        <section className="lab-card">
          <h1>Pupil reflex</h1>
          <p className="muted">
            Dim the room, sit about 25 cm from the screen and look at the dot under the camera. Keep your eyes open: each
            flash should make your pupils shrink for a second.
          </p>
          <div className="lab-eyes">
            {/* As in a mirror: your left eye on the left. */}
            {[1, 0].map((i) => (
              <figure key={i}>
                <canvas ref={eyeCanvases[i]} width={EYE_PATCH_PX * 4} height={EYE_PATCH_PX * 4} />
                <figcaption>{i === 0 ? 'Your right eye' : 'Your left eye'}</figcaption>
              </figure>
            ))}
          </div>
          <dl className="lab-stats">
            <div>
              <dt>Camera</dt>
              <dd>{cameraError || (resolution ? `${resolution}${fps ? ` · ${fps} fps` : ''}` : 'starting')}</dd>
            </div>
            <div>
              <dt>Exposure</dt>
              <dd title={exposure.detail}>
                {exposure.state === 'locked' ? 'held still' : exposure.state === 'automatic' ? 'automatic' : `automatic · ${exposure.state}`}
              </dd>
            </div>
            <div>
              <dt>Iris on camera</dt>
              <dd>{detail == null ? '—' : `${detail.toFixed(1)} px radius · ${detailNote}`}</dd>
            </div>
            <div>
              <dt>Pupil / iris</dt>
              <dd>{live.size == null ? live.reason || '—' : live.size.toFixed(3)}</dd>
            </div>
            <div>
              <dt>Head turn</dt>
              <dd title="Turn your head to your own left: this should say left. If it says right, flip headYawSign in config.ts.">
                {headDirection(live.yaw)}
              </dd>
            </div>
            <div>
              <dt>Contrast</dt>
              <dd>{live.contrast == null ? '—' : `${Math.round(live.contrast)}${live.contrast < CONFIG.pupilMinContrast ? ' · too low' : ''}`}</dd>
            </div>
          </dl>
          <p className="muted small">{exposure.detail}</p>
          {(exposure.state === 'locked' || exposure.state === 'automatic') && ready && (
            <button className="lab-link" disabled={seriesLeft > 0} onClick={() => void toggleExposure()}>
              {exposure.state === 'locked' ? 'Let the camera adjust again' : 'Hold the exposure now'}
            </button>
          )}
          <video ref={video} className="lab-video mirrored" playsInline muted />
        </section>

        <section className="lab-card">
          <h2>Pupil size, last 6 seconds</h2>
          <canvas ref={chart} className="lab-chart" width={640} height={200} />
          <div className="lab-actions">
            <div className="seg" role="group" aria-label="What is in front of the camera">
              {(Object.keys(SUBJECT_NAME) as Subject[]).map((who) => (
                <button
                  key={who}
                  className={subject === who ? 'on' : ''}
                  aria-pressed={subject === who}
                  disabled={seriesLeft > 0}
                  onClick={() => {
                    subjectRef.current = who
                    setSubject(who)
                  }}
                >
                  {SUBJECT_NAME[who]}
                </button>
              ))}
            </div>
          </div>
          <div className="lab-actions">
            <div className="seg" role="group" aria-label="Flash length">
              {FLASH_CHOICES.map((ms) => (
                <button
                  key={ms}
                  className={flashMs === ms ? 'on' : ''}
                  aria-pressed={flashMs === ms}
                  disabled={seriesLeft > 0}
                  onClick={() => {
                    flashMsRef.current = ms
                    setFlashMs(ms)
                  }}
                >
                  {ms < 1_000 ? `${ms} ms` : `${ms / 1_000} s`}
                </button>
              ))}
            </div>
          </div>
          <div className="lab-actions">
            <button className="primary" disabled={!ready || seriesLeft > 0} onClick={fire}>
              Flash now
            </button>
            <button disabled={!ready || seriesLeft > 0} onClick={runSeries}>
              {seriesLeft > 0 ? `${seriesLeft} flash${seriesLeft === 1 ? '' : 'es'} to go` : `Run ${SERIES_FLASHES} flashes`}
            </button>
            {trials.length > 0 && seriesLeft === 0 && (
              <>
                <button onClick={saveData}>Save data</button>
                <button className="ghost" onClick={() => setTrials([])}>
                  Clear
                </button>
              </>
            )}
          </div>

          <h2>After each flash</h2>
          <p className="muted small">
            Size as a share of the size before the flash. The newest flash is in coral. White band: the flash. Green band:
            after the light went off, where only a real pupil is still smaller. Blue band: a second or two later, where a
            real pupil has widened again (a phone that moved stays smaller).
          </p>
          <canvas ref={overlay} className="lab-chart" width={640} height={200} />
          {bySubject.length > 0 && (
            <table className="lab-table">
              <thead>
                <tr>
                  <th>In front</th>
                  <th>Flashes</th>
                  <th>Smaller while lit</th>
                  <th>Smaller after the light</th>
                  <th>Edge fit, after the light</th>
                  <th>Flash strength</th>
                </tr>
              </thead>
              <tbody>
                {bySubject.map((r) => (
                  <tr key={r.who}>
                    <td>{SUBJECT_NAME[r.who]}</td>
                    <td>{r.n}</td>
                    <td>
                      {r.lit} of {r.n}
                    </td>
                    <td>
                      <strong>
                        {r.after} of {r.n}
                      </strong>
                      {r.afterMedian != null && <span className="muted"> · median {pct(r.afterMedian)}</span>}
                    </td>
                    <td>
                      <strong>
                        {r.afterFit} of {r.n}
                      </strong>
                      <span className="muted">
                        {' '}
                        · jitter {jitterText(r.jitterFit)} vs {jitterText(r.jitter)}
                      </span>
                    </td>
                    <td>
                      <span title="How much brighter the face got while the screen was white (median)">
                        {strengthText(r.strength)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ol className="lab-trials">
            {trials.map((t, i) => (
              <li key={t.at} className={t.phases ? (t.phases.after.seen ? 'hit' : 'miss') : ''}>
                <strong>
                  Flash {i + 1} · {SUBJECT_NAME[t.subject]} · {t.ms} ms
                </strong>
                {t.phases ? (
                  <>
                    <span>while lit {phaseText(t.phases.lit)}</span>
                    <span>after the light {phaseText(t.phases.after)}</span>
                    {t.phasesFit && <span>edge fit: after the light {phaseText(t.phasesFit.after)}</span>}
                    <span className="muted">
                      jitter {jitterText(t.jitter)} · edge fit {jitterText(t.jitterFit)} · flash lit the face {strengthText(t.strength)}
                    </span>
                    {t.result?.onsetMs != null && <span className="muted">started at {Math.round(t.result.onsetMs)} ms</span>}
                  </>
                ) : (
                  <span>measuring</span>
                )}
              </li>
            ))}
          </ol>
          <p className="muted small">
            Nothing on this page leaves your browser: it makes no requests. "Save data" downloads the measured numbers (no
            pictures) to this computer.
          </p>
        </section>
      </main>
    </div>
  )
}

function pct(drop: number): string {
  return `${drop >= 0 ? '' : '+'}${Math.abs(Math.round(drop * 100))}%`
}

/**
 * The wobble of the size over the half second before a flash (robust spread / median), as a share:
 * the lower, the smaller a reflex that can be told from noise. What the edge fit should lower.
 */
function jitterBefore(t: number[], v: number[], at: number): number {
  const before: number[] = []
  for (let i = 0; i < t.length; i++) if (t[i] >= at - CONFIG.pupilBaselineMs && t[i] < at && Number.isFinite(v[i])) before.push(v[i])
  if (before.length < 5) return NaN
  const m = median(before)
  return (1.4826 * median(before.map((x) => Math.abs(x - m)))) / m
}

function strengthText(x: number): string {
  return Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%` : '—'
}

function jitterText(x: number): string {
  return Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '—'
}

function phaseText(p: PupilPhases['lit']): string {
  if (p.drop == null) return 'not measured'
  const size = p.drop >= 0 ? `${pct(p.drop)} smaller` : `${pct(p.drop)} larger`
  const back =
    p.recovered == null
      ? ''
      : p.recovered
        ? `, widened again (${pct(p.lateDrop ?? 0)} later)`
        : `, stayed ${pct(p.lateDrop ?? 0)} smaller`
  return `${size} (${(p.ratio ?? 0).toFixed(1)}× its uncertainty)${back} ${p.seen ? '✓' : '✗'}`
}

function median(x: number[]): number {
  const s = [...x].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

const patchCanvas = document.createElement('canvas')
patchCanvas.width = EYE_PATCH_PX
patchCanvas.height = EYE_PATCH_PX

/** The eye, four times bigger, with the iris (white) and the measured pupil (coral) drawn over it. */
function drawEye(canvas: HTMLCanvasElement | null, e: EyeView | null) {
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  const k = canvas.width / EYE_PATCH_PX
  if (!e) {
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return
  }
  patchCanvas.getContext('2d')!.putImageData(e.patch.image, 0, 0)
  ctx.imageSmoothingEnabled = false
  // Mirrored, like the camera picture people expect.
  ctx.save()
  ctx.translate(canvas.width, 0)
  ctx.scale(-1, 1)
  ctx.drawImage(patchCanvas, 0, 0, canvas.width, canvas.height)
  ctx.restore()
  const c = canvas.width / 2
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgb(255 255 255 / 55%)'
  ctx.beginPath()
  ctx.arc(c, c, e.patch.irisRadius * k, 0, 2 * Math.PI)
  ctx.stroke()
  if (e.m.size != null) {
    ctx.strokeStyle = '#ff5a6e'
    ctx.beginPath()
    ctx.arc(c, c, e.m.radiusPx * k, 0, 2 * Math.PI)
    ctx.stroke()
  }
  // The edge fit, dashed, at its own centre (mirrored like the picture).
  if (e.fit.size != null) {
    ctx.strokeStyle = '#4fd897'
    ctx.setLineDash([4, 3])
    ctx.beginPath()
    ctx.arc(canvas.width - (e.fit.cx + 0.5) * k, (e.fit.cy + 0.5) * k, e.fit.radiusPx * k, 0, 2 * Math.PI)
    ctx.stroke()
    ctx.setLineDash([])
  }
}

function drawChart(canvas: HTMLCanvasElement | null, t: number[], v: number[], flashes: Flash[], now: number) {
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  const { width: w, height: h } = canvas
  ctx.clearRect(0, 0, w, h)
  const from = now - CHART_MS
  const pts: [number, number][] = []
  for (let i = 0; i < t.length; i++) if (t[i] >= from && Number.isFinite(v[i])) pts.push([t[i], v[i]])
  const x = (ms: number) => ((ms - from) / CHART_MS) * w
  ctx.strokeStyle = 'rgb(255 255 255 / 70%)'
  ctx.lineWidth = 2
  for (const f of flashes) {
    if (f.at + f.ms < from) continue
    ctx.fillStyle = 'rgb(255 255 255 / 12%)'
    ctx.fillRect(x(f.at), 0, Math.max(2, (f.ms / CHART_MS) * w), h)
  }
  if (pts.length < 2) return
  const vals = pts.map((p) => p[1])
  const lo = Math.min(...vals) - 0.02
  const hi = Math.max(...vals) + 0.02
  const y = (s: number) => h - 8 - ((s - lo) / (hi - lo)) * (h - 16)
  ctx.strokeStyle = '#ff5a6e'
  ctx.lineWidth = 2.5
  ctx.lineJoin = 'round'
  ctx.beginPath()
  let gap = true
  for (let i = 0; i < pts.length; i++) {
    // Leave gaps where frames were missing (a blink), rather than drawing a straight line across.
    if (i > 0 && pts[i][0] - pts[i - 1][0] > 150) gap = true
    if (gap) ctx.moveTo(x(pts[i][0]), y(pts[i][1]))
    else ctx.lineTo(x(pts[i][0]), y(pts[i][1]))
    gap = false
  }
  ctx.stroke()
}

/** Every flash's curve over each other, from 0.5 s before to 2 s after, 100% = the size before. */
function drawOverlay(canvas: HTMLCanvasElement | null, trials: Trial[]) {
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  const { width: w, height: h } = canvas
  ctx.clearRect(0, 0, w, h)
  const x = (d: number) => ((d + 500) / (OVERLAY_TO_MS + 500)) * w
  const y = (r: number) => ((1.1 - r) / 0.45) * h // 110% at the top, 65% at the bottom
  const lastMs = trials[trials.length - 1]?.ms ?? FLASH_DEFAULT_MS
  ctx.fillStyle = 'rgb(255 255 255 / 12%)'
  ctx.fillRect(x(0), 0, x(Math.min(lastMs, OVERLAY_TO_MS)) - x(0), h)
  // After the light: where a real pupil is still smaller.
  ctx.fillStyle = 'rgb(79 216 151 / 10%)'
  const afterFrom = lastMs + CONFIG.pupilAfterFromMs
  ctx.fillRect(x(afterFrom), 0, x(lastMs + CONFIG.pupilAfterToMs) - x(afterFrom), h)
  // Later still: where it must have widened at least halfway again.
  ctx.fillStyle = 'rgb(120 170 255 / 8%)'
  const lateFrom = lastMs + CONFIG.pupilLateFromMs
  ctx.fillRect(x(lateFrom), 0, x(lastMs + CONFIG.pupilLateToMs) - x(lateFrom), h)
  ctx.strokeStyle = 'rgb(255 255 255 / 18%)'
  ctx.lineWidth = 1
  for (const r of [1, 1 - CONFIG.pupilMinDrop]) {
    ctx.setLineDash(r === 1 ? [] : [4, 4])
    ctx.beginPath()
    ctx.moveTo(0, y(r))
    ctx.lineTo(w, y(r))
    ctx.stroke()
  }
  ctx.setLineDash([])
  ctx.fillStyle = 'rgb(255 255 255 / 45%)'
  ctx.font = '12px system-ui'
  ctx.fillText('100%', 6, y(1) - 4)
  ctx.fillText(`${Math.round((1 - CONFIG.pupilMinDrop) * 100)}%: needed`, 6, y(1 - CONFIG.pupilMinDrop) + 14)
  const done = trials.filter((t) => t.curve.length > 1)
  done.forEach((t, i) => {
    const latest = i === done.length - 1
    ctx.strokeStyle = latest ? '#ff5a6e' : 'rgb(255 255 255 / 30%)'
    ctx.lineWidth = latest ? 2.5 : 1.5
    ctx.beginPath()
    t.curve.forEach((p, j) => (j === 0 || p.d - t.curve[j - 1].d > 150 ? ctx.moveTo(x(p.d), y(p.v)) : ctx.lineTo(x(p.d), y(p.v))))
    ctx.stroke()
  })
}
