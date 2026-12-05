/** A growing list of timed samples (times in ms on this page's clock). */
export class Series {
  t: number[] = []
  v: number[] = []

  push(t: number, v: number): void {
    this.t.push(t)
    this.v.push(v)
  }

  /** Samples with fromMs <= time <= toMs. */
  between(fromMs: number, toMs: number): { t: number[]; v: number[] } {
    const t: number[] = []
    const v: number[] = []
    for (let i = 0; i < this.t.length; i++) {
      if (this.t[i] >= fromMs && this.t[i] <= toMs) {
        t.push(this.t[i])
        v.push(this.v[i])
      }
    }
    return { t, v }
  }

  last(ms: number): { t: number[]; v: number[] } {
    const end = this.t[this.t.length - 1] ?? 0
    return this.between(end - ms, end)
  }

  clear(): void {
    this.t = []
    this.v = []
  }
}

/**
 * Maps another clock (a phone's, the device's) onto this page's clock.
 * The smallest "received minus sent" ever seen is the best guess at the true offset.
 */
export class ClockMap {
  private offset = Infinity

  toLocal(remoteMs: number, receivedAtMs: number, newestRemoteMs = remoteMs): number {
    this.offset = Math.min(this.offset, receivedAtMs - newestRemoteMs)
    return remoteMs + this.offset
  }
}
