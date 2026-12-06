export interface FingerSample {
  t: number
  /** Mean red value of the frame: the raw pulse signal through a fingertip. */
  red: number
  /** True when the frame looks like a lit fingertip (bright and red all over). */
  covered: boolean
}

export interface FingerSensor {
  torch: boolean
  stop(): void
}

/** Opens the rear camera, turns the flash on when the phone allows it, and reports one sample per frame. */
export async function startFinger(video: HTMLVideoElement, onSample: (s: FingerSample) => void): Promise<FingerSensor> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 } },
  })
  const track = stream.getVideoTracks()[0]
  let torch = false
  try {
    // `torch` is not in TypeScript's camera types yet.
    const caps = (track.getCapabilities?.() ?? {}) as { torch?: boolean }
    if (caps.torch) {
      await track.applyConstraints({ advanced: [{ torch: true } as MediaTrackConstraintSet] })
      torch = true
    }
  } catch {
    torch = false
  }
  video.srcObject = stream
  video.muted = true
  video.playsInline = true
  try {
    await video.play()
  } catch (e) {
    for (const t of stream.getTracks()) t.stop() // do not leave the camera and flash on
    throw e
  }

  const canvas = document.createElement('canvas')
  canvas.width = 40
  canvas.height = 30
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  let stopped = false
  let lastTime = -1

  const tick = () => {
    if (stopped) return
    if (video.readyState >= 2 && video.currentTime !== lastTime) {
      lastTime = video.currentTime
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let r = 0
      let g = 0
      let b = 0
      for (let i = 0; i < data.length; i += 4) {
        r += data[i]
        g += data[i + 1]
        b += data[i + 2]
      }
      const n = data.length / 4
      r /= n
      g /= n
      b /= n
      onSample({ t: performance.now(), red: r, covered: r > 90 && r > 1.6 * g && r > 1.6 * b })
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)

  return {
    torch,
    stop() {
      stopped = true
      for (const t of stream.getTracks()) t.stop()
    },
  }
}
