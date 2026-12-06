import { CONFIG } from './config'
import { mean, resample, std } from './filters'

/**
 * Turns the skin's mean red, green and blue over time into one pulse signal.
 *
 * Green alone also carries every change in lighting and every small head movement. Those
 * change all three colours together, while blood changes them in a known proportion, so
 * combining the colours cancels most of the first and keeps the second. This is the
 * "plane orthogonal to skin" method (Wang et al., 2017), applied over short overlapping
 * windows and added back together.
 */
export function skinPulse(
  t: readonly number[],
  r: readonly number[],
  g: readonly number[],
  b: readonly number[],
): { t: number[]; v: number[] } {
  const fs = CONFIG.sampleRateHz
  const R = resample(t, r, fs)
  const G = resample(t, g, fs)
  const B = resample(t, b, fs)
  const n = R.length
  const win = Math.round(fs * 1.6)
  const out = new Array<number>(n).fill(0)
  /** How many windows covered each sample: fewer at both ends. */
  const cover = new Array<number>(n).fill(0)
  if (n < win) return { t: [], v: [] }

  for (let start = 0; start + win <= n; start++) {
    const mr = mean(R.slice(start, start + win)) || 1
    const mg = mean(G.slice(start, start + win)) || 1
    const mb = mean(B.slice(start, start + win)) || 1
    const s1 = new Array<number>(win)
    const s2 = new Array<number>(win)
    for (let i = 0; i < win; i++) {
      const rn = R[start + i] / mr
      const gn = G[start + i] / mg
      const bn = B[start + i] / mb
      s1[i] = gn - bn
      s2[i] = gn + bn - 2 * rn
    }
    const sd2 = std(s2)
    const alpha = sd2 > 0 ? std(s1) / sd2 : 0
    const h = s1.map((v, i) => v + alpha * s2[i])
    const mh = mean(h)
    for (let i = 0; i < win; i++) {
      out[start + i] += h[i] - mh
      cover[start + i]++
    }
  }
  // Without this the first and last window would be quieter than the middle.
  for (let i = 0; i < n; i++) out[i] /= cover[i] || 1
  const times = out.map((_, i) => t[0] + (i * 1000) / fs)
  return { t: times, v: out }
}
