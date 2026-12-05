// The pupil experiment: does this camera see the pupil shrink after a flash, well enough to count?
// Everything stays in this tab: the page makes no requests at all.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Wordmark } from '../components/Wordmark'
import { EYE_PATCH_PX, FaceTracker, type EyePatch } from '../sensors/face'
import { CONFIG } from '../signal/config'
import { pupilResponse, pupilSize, type PupilResponse, type PupilSize } from '../signal/pupil'

// A longer flash shrinks the pupil further and holds it smaller; the camera sees the eye well lit meanwhile.
const FLASH_CHOICES = [200, 500, 1_000]
const FLASH_DEFAULT_MS = 500
const KEEP_MS = 20_000 // the live chart and the judging look no further back than this
const LOG_MAX_FRAMES = 30 * 60 * 10 // ten minutes kept for "Save data"
const CHART_MS = 6_000
const AFTER_MS = CONFIG.pupilToMs + 150 // a flash is judged this long after it
const SERIES_FLASHES = 5
const BLINK_SHUT = 0.35 // above this the lids cover too much of the pupil

interface EyeView {
  patch: EyePatch
  m: PupilSize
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
  contrast: [number | null, number | null]
  irisCameraPx: number | null
  blink: number
  face: boolean
  flashOn: boolean
}

interface Trial {
  at: number
  ms: number
  result: PupilResponse | null
  /** Sizes from 0.5 s before to 1.5 s after, as a share of the size before (for the overlay chart). */
  curve: { d: number; v: number }[]
}

interface Live {
  face: boolean
  size: number | null
  contrast: number | null
  irisCameraPx: number | null
  reason: string
}

export function PupilLab() {
  const video = useRef<HTMLVideoElement>(null)
  const eyeCanvases = [useRef<HTMLCanvasElement>(null), useRef<HTMLCanvasElement>(null)]
  const chart = useRef<HTMLCanvasElement>(null)
  const overlay = useRef<HTMLCanvasElement>(null)
  const tracker = useRef<FaceTracker | null>(null)
  const data = useRef({ t: [] as number[], v: [] as number[] })
  const flashes = useRef<Flash[]>([])
  const timers = useRef<number[]>([])
  const log = useRef<LogFrame[]>([])
  const flashMsRef = useRef(FLASH_DEFAULT_MS)

  const [cameraError, setCameraError] = useState('')
  const [ready, setReady] = useState(false)
  const [resolution, setResolution] = useState('')
  const [live, setLive] = useState<Live>({ face: false, size: null, contrast: null, irisCameraPx: null, reason: '' })
  const [flash, setFlash] = useState(false)
  const [trials, setTrials] = useState<Trial[]>([])
  const [seriesLeft, setSeriesLeft] = useState(0)
  const [flashMs, setFlashMs] = useState(FLASH_DEFAULT_MS)

  // Camera at the highest resolution it offers up to 1280 × 720: the pupil is only a few pixels wide.
  useEffect(() => {
    let stream: MediaStream | null = null
    let cancelled = false
    const el = video.current
    if (!navigator.mediaDevices) {
      queueMicrotask(() => setCameraError('This browser gives pages no camera here (the page must be on https or localhost).'))
      return
    }
    navigator.mediaDevices
      .getUserMedia({ audio: false, video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } })
      .then(async (media) => {
        if (cancelled) return media.getTracks().forEach((t) => t.stop())
        stream = media
        if (!el) return
        el.srcObject = media
        await el.play().catch(() => {})
        setResolution(`${el.videoWidth} × ${el.videoHeight}`)
        tracker.current ??= new FaceTracker()
        await tracker.current.init()
        if (!cancelled) setReady(true)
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
      let reason = frame.found ? '' : 'no face'
      if (frame.found && frame.blink < BLINK_SHUT) {
        views = tr.eyes(el).map((patch) => (patch ? { patch, m: pupilSize(patch.red, EYE_PATCH_PX, patch.irisRadius) } : null))
        const sizes = views.flatMap((e) => (e?.m.size != null ? [e.m.size] : []))
        if (sizes.length > 0) size = sizes.reduce((a, b) => a + b, 0) / sizes.length
        else reason = views.find((e) => e)?.m.reason ?? 'eyes out of the picture'
      } else if (frame.found) reason = 'eyes shut'

      const d = data.current
      d.t.push(now)
      d.v.push(size)
      while (d.t.length > 0 && d.t[0] < now - KEEP_MS) {
        d.t.shift()
        d.v.shift()
      }
      views.forEach((e, i) => drawEye(eyeCanvases[i].current, e))

      const last = flashes.current[flashes.current.length - 1]
      const r3 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000)
      log.current.push({
        t: Math.round(now),
        size: r3(size),
        eyes: [r3(views[0]?.m.size), r3(views[1]?.m.size)],
        contrast: [r3(views[0]?.m.contrast), r3(views[1]?.m.contrast)],
        irisCameraPx: r3(views.find((e) => e)?.patch.irisRadiusCameraPx),
        blink: r3(frame.blink) ?? 0,
        face: frame.found,
        flashOn: !!last && now >= last.at && now < last.at + last.ms,
      })
      if (log.current.length > LOG_MAX_FRAMES) log.current.shift()

      if (now - lastUi > 100) {
        lastUi = now
        drawChart(chart.current, d.t, d.v, flashes.current, now)
        const valid = views.filter((e): e is EyeView => !!e)
        setLive({
          face: frame.found,
          size: Number.isFinite(size) ? size : null,
          contrast: valid.length ? Math.min(...valid.map((e) => e.m.contrast)) : null,
          irisCameraPx: valid.length ? valid[0].patch.irisRadiusCameraPx : null,
          reason,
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
    setTrials((all) => [...all, { at, ms, result: null, curve: [] }])
    timers.current.push(
      window.setTimeout(() => {
        const { t, v } = data.current
        const result = pupilResponse(t, v, at)
        const curve: Trial['curve'] = []
        if (result.base) {
          for (let i = 0; i < t.length; i++) {
            const dt = t[i] - at
            if (dt >= -500 && dt <= 1_500 && Number.isFinite(v[i])) curve.push({ d: dt, v: v[i] / result.base })
          }
        }
        setTrials((all) => all.map((x) => (x.at === at ? { ...x, result, curve } : x)))
      }, AFTER_MS + ms),
    )
  }, [])

  /** Downloads every measurement as a JSON file: numbers only, no pictures. Nothing is uploaded. */
  const saveData = () => {
    const frames = log.current
    const t0 = frames[0]?.t ?? 0
    const file = {
      what: 'Pulse pupil experiment: pupil radius / iris radius per camera frame',
      savedAt: new Date().toISOString(),
      camera: resolution,
      thresholds: {
        pupilMinContrast: CONFIG.pupilMinContrast,
        pupilBaselineMs: CONFIG.pupilBaselineMs,
        pupilFromMs: CONFIG.pupilFromMs,
        pupilToMs: CONFIG.pupilToMs,
        pupilMinDrop: CONFIG.pupilMinDrop,
        pupilOnsetMinMs: CONFIG.pupilOnsetMinMs,
        pupilOnsetMaxMs: CONFIG.pupilOnsetMaxMs,
        pupilMinSnr: CONFIG.pupilMinSnr,
      },
      flashes: trials.map((x) => ({ atMs: Math.round(x.at - t0), flashMs: x.ms, result: x.result })),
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
    // Random gaps, so the eyes cannot get ready for the next one; long enough for the pupil to recover.
    let when = 1_500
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

  const judged = trials.filter((t) => t.result)
  const seen = judged.filter((t) => t.result!.seen).length
  const drops = judged.flatMap((t) => (t.result!.drop != null ? [t.result!.drop] : []))
  const detail = live.irisCameraPx
  const detailNote =
    detail == null ? '' : detail < 8 ? 'low: move closer' : detail < 14 ? 'enough, closer is better' : 'good'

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

      <main className="lab-grid">
        <section className="lab-card">
          <h1>Pupil reflex</h1>
          <p className="muted">
            Dim the room, sit about 40 cm from the screen and look at the dot under the camera. Keep your eyes open: each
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
              <dd>{cameraError || resolution || 'starting'}</dd>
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
              <dt>Contrast</dt>
              <dd>{live.contrast == null ? '—' : `${Math.round(live.contrast)}${live.contrast < CONFIG.pupilMinContrast ? ' · too low' : ''}`}</dd>
            </div>
          </dl>
          <video ref={video} className="lab-video mirrored" playsInline muted />
        </section>

        <section className="lab-card">
          <h2>Pupil size, last 6 seconds</h2>
          <canvas ref={chart} className="lab-chart" width={640} height={200} />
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
          <p className="muted small">Size as a share of the size before the flash. The newest flash is in coral.</p>
          <canvas ref={overlay} className="lab-chart" width={640} height={200} />
          {judged.length > 0 && (
            <p className="lab-summary">
              Reflex seen in <strong>{seen}</strong> of {judged.length} flashes
              {drops.length > 0 && <> · median shrink {Math.round(median(drops) * 100)}%</>}
            </p>
          )}
          <ol className="lab-trials">
            {trials.map((t, i) => (
              <li key={t.at} className={t.result ? (t.result.seen ? 'hit' : 'miss') : ''}>
                <strong>Flash {i + 1}</strong>
                <span>{t.result ? t.result.reason : 'measuring'}</span>
                {t.result?.snr != null && <span className="muted">clarity {t.result.snr.toFixed(1)}</span>}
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

/** Every flash's curve over each other, from 0.5 s before to 1.5 s after, 100% = the size before. */
function drawOverlay(canvas: HTMLCanvasElement | null, trials: Trial[]) {
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return
  const { width: w, height: h } = canvas
  ctx.clearRect(0, 0, w, h)
  const x = (d: number) => ((d + 500) / 2_000) * w
  const y = (r: number) => ((1.1 - r) / 0.45) * h // 110% at the top, 65% at the bottom
  const lastMs = trials[trials.length - 1]?.ms ?? FLASH_DEFAULT_MS
  ctx.fillStyle = 'rgb(255 255 255 / 12%)'
  ctx.fillRect(x(0), 0, Math.max(2, (Math.min(lastMs, 1_500) / 2_000) * w), h)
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
