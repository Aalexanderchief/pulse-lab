import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision'

export interface FaceFrame {
  t: number
  found: boolean
  /** 0 = eyes open, 1 = eyes shut (the more closed eye). */
  blink: number
  /** Positive when the subject looks toward the right side of the screen. */
  gazeX: number
  /** Mean colour of the forehead and cheeks: the raw pulse signal. */
  red: number
  green: number
  blue: number
}

// Landmark numbers in the 478-point face mesh.
const FOREHEAD = 151
const CHEEK_A = 50
const CHEEK_B = 280
const FACE_EDGE_A = 234
const FACE_EDGE_B = 454

const WORK_WIDTH = 480
/** Weight of the newest landmarks in a patch's position: damps the jitter that swaps pixels in and out. */
const SMOOTHING = 0.35

interface Box {
  cx: number
  cy: number
  w: number
  h: number
}

export class FaceTracker {
  private landmarker: FaceLandmarker | null = null
  private canvas = document.createElement('canvas')
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
  private lastVideoTime = -1
  private lastStamp = 0

  private loading: Promise<void> | null = null
  private delegate: 'GPU' | 'CPU' = 'GPU'
  private boxes: Box[] | null = null

  /** Safe to call more than once, also while a first call is still loading. */
  init(): Promise<void> {
    if (this.landmarker) return Promise.resolve()
    this.loading ??= this.load().finally(() => (this.loading = null))
    return this.loading
  }

  private async load(): Promise<void> {
    const files = await FilesetResolver.forVisionTasks('/mediapipe/wasm')
    const create = (delegate: 'GPU' | 'CPU') =>
      FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: '/models/face_landmarker.task', delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
      })
    if (this.delegate === 'GPU') {
      try {
        this.landmarker = await create('GPU')
        return
      } catch {
        this.delegate = 'CPU' // no usable WebGL
      }
    }
    this.landmarker = await create('CPU')
  }

  /** Reads the newest video frame; null when the video has no new frame since the last call. */
  read(video: HTMLVideoElement, nowMs: number): FaceFrame | null {
    if (!this.landmarker || video.readyState < 2 || video.videoWidth === 0) return null
    if (video.currentTime === this.lastVideoTime) return null
    this.lastVideoTime = video.currentTime
    // The tracker needs strictly increasing timestamps.
    const stamp = Math.max(nowMs, this.lastStamp + 1)
    this.lastStamp = stamp

    let result
    try {
      result = this.landmarker.detectForVideo(video, stamp)
    } catch (e) {
      if (this.delegate === 'CPU') throw e
      // WebGL can also fail only once frames arrive: start again on the processor.
      this.delegate = 'CPU'
      this.landmarker.close()
      this.landmarker = null
      void this.init().catch(() => {})
      return null
    }
    const points = result.faceLandmarks[0]
    const shapes = result.faceBlendshapes?.[0]?.categories
    if (!points || !shapes) {
      this.boxes = null
      return { t: nowMs, found: false, blink: 0, gazeX: 0, red: 0, green: 0, blue: 0 }
    }

    const score: Record<string, number> = {}
    for (const c of shapes) score[c.categoryName] = c.score
    const blink = Math.max(score.eyeBlinkLeft ?? 0, score.eyeBlinkRight ?? 0)
    // "Left" and "Right" are the subject's own. The left eye turning in and the right eye
    // turning out both mean a look toward the subject's right: the screen's right side.
    const gazeX =
      ((score.eyeLookInLeft ?? 0) + (score.eyeLookOutRight ?? 0) - (score.eyeLookOutLeft ?? 0) - (score.eyeLookInRight ?? 0)) / 2

    const scale = WORK_WIDTH / video.videoWidth
    const w = WORK_WIDTH
    const h = Math.round(video.videoHeight * scale)
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    this.ctx.drawImage(video, 0, 0, w, h)
    const faceWidth = Math.abs(points[FACE_EDGE_B].x - points[FACE_EDGE_A].x) * w
    const raw: Box[] = [
      { cx: points[FOREHEAD].x * w, cy: points[FOREHEAD].y * h, w: faceWidth * 0.3, h: faceWidth * 0.12 },
      { cx: points[CHEEK_A].x * w, cy: points[CHEEK_A].y * h, w: faceWidth * 0.15, h: faceWidth * 0.15 },
      { cx: points[CHEEK_B].x * w, cy: points[CHEEK_B].y * h, w: faceWidth * 0.15, h: faceWidth * 0.15 },
    ]
    const previous = this.boxes
    const mix = (now: number, before: number) => before + SMOOTHING * (now - before)
    this.boxes = previous
      ? raw.map((b, i) => ({
          cx: mix(b.cx, previous[i].cx),
          cy: mix(b.cy, previous[i].cy),
          w: mix(b.w, previous[i].w),
          h: mix(b.h, previous[i].h),
        }))
      : raw
    // Every pixel counts once, so the large forehead patch weighs more than a small cheek.
    let area = 0
    const sum = [0, 0, 0]
    for (const box of this.boxes) {
      const p = this.patch(box)
      if (!p) continue
      area += p.pixels
      for (let k = 0; k < 3; k++) sum[k] += p.sum[k]
    }
    if (area === 0) return { t: nowMs, found: false, blink, gazeX, red: 0, green: 0, blue: 0 }
    return { t: nowMs, found: true, blink, gazeX, red: sum[0] / area, green: sum[1] / area, blue: sum[2] / area }
  }

  /** Summed red, green and blue of a rectangle; null when it falls outside the frame. */
  private patch(box: Box): { sum: [number, number, number]; pixels: number } | null {
    const x = Math.round(box.cx - box.w / 2)
    const y = Math.round(box.cy - box.h / 2)
    const w = Math.max(2, Math.round(box.w))
    const h = Math.max(2, Math.round(box.h))
    if (x < 0 || y < 0 || x + w > this.canvas.width || y + h > this.canvas.height) return null
    const data = this.ctx.getImageData(x, y, w, h).data
    let r = 0
    let g = 0
    let b = 0
    for (let i = 0; i < data.length; i += 4) {
      r += data[i]
      g += data[i + 1]
      b += data[i + 2]
    }
    return { sum: [r, g, b], pixels: data.length / 4 }
  }
}
