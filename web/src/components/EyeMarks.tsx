import { useEffect, useRef, type RefObject } from 'react'
import { coverFit } from '../sensors/cover'
import type { FaceTracker } from '../sensors/face'

/** Weight of the newest pupil measurement in the ring drawn: one frame's noise would make it flicker. */
const PUPIL_SMOOTHING = 0.4

/**
 * Drawn over the camera picture: each eye's outline, its iris and the pupil as the reflex test
 * measures it, so the person sees what the check is looking at. It reads the tracker's last frame
 * and never asks it to look at one: with nothing reading the camera, nothing is drawn.
 */
export function EyeMarks({
  video,
  tracker,
  mirrored,
}: {
  video: RefObject<HTMLVideoElement | null>
  tracker: RefObject<FaceTracker | null>
  mirrored: boolean
}) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const colour = getComputedStyle(canvas).getPropertyValue('--pulse').trim() || '#ff5a6e'
    const pupil: (number | null)[] = [null, null]
    let raf = 0
    const draw = () => {
      raf = requestAnimationFrame(draw)
      const el = video.current
      const ratio = window.devicePixelRatio || 1
      const w = Math.round(canvas.clientWidth * ratio)
      const h = Math.round(canvas.clientHeight * ratio)
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      ctx.clearRect(0, 0, w, h)
      const fit = el ? coverFit(el.videoWidth, el.videoHeight, w, h) : null
      const marks = el && fit ? (tracker.current?.marks(el) ?? []) : []
      if (!fit || marks.length === 0) {
        pupil.fill(null)
        return
      }
      const px = (x: number) => x * fit.scale + fit.dx
      const py = (y: number) => y * fit.scale + fit.dy
      ctx.lineJoin = 'round'
      marks.forEach((m, eye) => {
        // The eye between its lids.
        ctx.strokeStyle = colour
        ctx.globalAlpha = 0.75
        ctx.lineWidth = 1.5 * ratio
        ctx.beginPath()
        m.outline.forEach((p, i) => (i === 0 ? ctx.moveTo(px(p.x), py(p.y)) : ctx.lineTo(px(p.x), py(p.y))))
        ctx.closePath()
        ctx.stroke()
        // The iris, faint: the pupil is measured against it.
        ctx.strokeStyle = '#ffffff'
        ctx.globalAlpha = 0.5
        ctx.lineWidth = ratio
        ctx.beginPath()
        ctx.arc(px(m.x), py(m.y), m.irisPx * fit.scale, 0, 2 * Math.PI)
        ctx.stroke()
        // The pupil, as measured in this frame.
        const before = pupil[eye]
        pupil[eye] = m.pupilPx === null ? null : before === null ? m.pupilPx : before + PUPIL_SMOOTHING * (m.pupilPx - before)
        const r = pupil[eye]
        if (r === null) return
        ctx.strokeStyle = colour
        ctx.globalAlpha = 1
        ctx.lineWidth = 2 * ratio
        ctx.beginPath()
        ctx.arc(px(m.x), py(m.y), Math.max(1.5 * ratio, r * fit.scale), 0, 2 * Math.PI)
        ctx.stroke()
      })
      ctx.globalAlpha = 1
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [video, tracker])

  return <canvas ref={ref} className={`eye-marks ${mirrored ? 'mirrored' : ''}`} aria-hidden="true" />
}
