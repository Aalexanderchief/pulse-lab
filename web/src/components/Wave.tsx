import { useEffect, useRef } from 'react'

/** Draws the filtered pulse wave. `values` is redrawn whenever it changes, and on resize. */
export function Wave({ values, alive }: { values: readonly number[]; alive: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return

    const draw = () => {
      const ratio = window.devicePixelRatio || 1
      const w = Math.round(canvas.clientWidth * ratio)
      const h = Math.round(canvas.clientHeight * ratio)
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      const ctx = canvas.getContext('2d')!
      ctx.clearRect(0, 0, w, h)
      ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue(alive ? '--pulse' : '--muted')
      ctx.lineWidth = 2.5 * ratio
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      if (values.length < 2) {
        ctx.moveTo(0, h / 2)
        ctx.lineTo(w, h / 2)
      } else {
        let peak = 1e-9
        for (const v of values) peak = Math.max(peak, Math.abs(v))
        for (let i = 0; i < values.length; i++) {
          const x = (i / (values.length - 1)) * w
          const y = h / 2 - (values[i] / peak) * (h * 0.42)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
      }
      ctx.stroke()
    }

    draw()
    window.addEventListener('resize', draw)
    return () => window.removeEventListener('resize', draw)
  }, [values, alive])

  return <canvas ref={ref} className="wave" role="img" aria-label="Pulse wave" />
}
