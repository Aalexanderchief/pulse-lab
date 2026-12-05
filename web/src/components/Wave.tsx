import { useEffect, useRef } from 'react'

/** Draws the filtered pulse wave over a faint grid. `values` is redrawn whenever it changes. */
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
      const style = getComputedStyle(canvas)
      ctx.clearRect(0, 0, w, h)

      ctx.strokeStyle = style.getPropertyValue('--line')
      ctx.lineWidth = ratio
      ctx.beginPath()
      for (let x = 0; x <= w; x += 24 * ratio) {
        ctx.moveTo(x, 0)
        ctx.lineTo(x, h)
      }
      ctx.moveTo(0, h / 2)
      ctx.lineTo(w, h / 2)
      ctx.stroke()

      if (values.length < 2) return
      ctx.strokeStyle = style.getPropertyValue(alive ? '--pulse' : '--muted')
      ctx.lineWidth = 2 * ratio
      ctx.lineJoin = 'round'
      ctx.beginPath()
      let peak = 1e-9
      for (const v of values) peak = Math.max(peak, Math.abs(v))
      for (let i = 0; i < values.length; i++) {
        const x = (i / (values.length - 1)) * w
        const y = h / 2 - (values[i] / peak) * (h * 0.42)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }

    draw()
    window.addEventListener('resize', draw)
    return () => window.removeEventListener('resize', draw)
  }, [values, alive])

  return <canvas ref={ref} className="wave" role="img" aria-label="Pulse wave" />
}
