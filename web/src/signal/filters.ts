export function mean(x: readonly number[]): number {
  if (x.length === 0) return 0
  let s = 0
  for (const v of x) s += v
  return s / x.length
}

export function std(x: readonly number[]): number {
  if (x.length < 2) return 0
  const m = mean(x)
  let s = 0
  for (const v of x) s += (v - m) * (v - m)
  return Math.sqrt(s / (x.length - 1))
}

export function median(x: readonly number[]): number {
  if (x.length === 0) return 0
  const s = [...x].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** True when the samples already sit on the fixed-rate grid, so resampling would only blur them. */
export function isEvenlySampled(t: readonly number[], fs: number): boolean {
  const stepMs = 1000 / fs
  for (let i = 1; i < t.length; i++) if (Math.abs(t[i] - t[0] - i * stepMs) > 0.01) return false
  return true
}

/** Linear interpolation of an unevenly sampled series (times in ms) onto a fixed rate. */
export function resample(t: readonly number[], v: readonly number[], fs: number): number[] {
  if (t.length < 2) return []
  const stepMs = 1000 / fs
  // Counted, not accumulated, so rounding never drops the last sample.
  const n = Math.floor((t[t.length - 1] - t[0]) / stepMs + 1e-6) + 1
  const out: number[] = []
  let j = 0
  for (let k = 0; k < n; k++) {
    const time = t[0] + k * stepMs
    while (j < t.length - 2 && t[j + 1] < time) j++
    const span = t[j + 1] - t[j]
    const w = span > 0 ? (time - t[j]) / span : 0
    out.push(v[j] + (v[j + 1] - v[j]) * Math.min(1, Math.max(0, w)))
  }
  return out
}

interface Biquad {
  b0: number
  b1: number
  b2: number
  a1: number
  a2: number
}

function biquad(kind: 'low' | 'high', cutoffHz: number, fs: number): Biquad {
  const w0 = (2 * Math.PI * cutoffHz) / fs
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2 // Q = 1/sqrt(2): Butterworth
  const a0 = 1 + alpha
  const edge = kind === 'low' ? 1 - cos : 1 + cos
  return {
    b0: edge / 2 / a0,
    b1: (kind === 'low' ? edge : -edge) / a0,
    b2: edge / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  }
}

function run(x: readonly number[], c: Biquad): number[] {
  const y = new Array<number>(x.length)
  let x1 = x[0] ?? 0
  let x2 = x1
  // Start in steady state for a constant input so the edges do not ring.
  const gain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2)
  let y1 = x1 * gain
  let y2 = y1
  for (let i = 0; i < x.length; i++) {
    const out = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2
    x2 = x1
    x1 = x[i]
    y2 = y1
    y1 = out
    y[i] = out
  }
  return y
}

function forwardBackward(x: readonly number[], c: Biquad): number[] {
  return run(run(x, c).reverse(), c).reverse()
}

/** Zero-phase band-pass: keeps rhythms between lowHz and highHz. */
export function bandpass(x: readonly number[], fs: number, lowHz: number, highHz: number): number[] {
  if (x.length < 8) return [...x]
  const pad = Math.min(x.length - 1, Math.round(fs * 2))
  // Reflect both ends so the filter has something to settle on.
  const head: number[] = []
  const tail: number[] = []
  for (let i = pad; i >= 1; i--) head.push(2 * x[0] - x[i])
  for (let i = 1; i <= pad; i++) tail.push(2 * x[x.length - 1] - x[x.length - 1 - i])
  const padded = [...head, ...x, ...tail]
  const high = forwardBackward(padded, biquad('high', lowHz, fs))
  const band = forwardBackward(high, biquad('low', highHz, fs))
  return band.slice(pad, pad + x.length)
}
