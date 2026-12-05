import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision'

export interface FaceFrame {
  t: number
  found: boolean
  /** 0 = eyes open, 1 = eyes shut (the more closed eye). */
  blink: number
  /** Positive when the subject looks toward the right side of the screen. */
  gazeX: number
  /** Head turn: positive when the subject turns toward their own left. About -1 to 1. */
  yaw: number
  /** Head pitch: grows when the subject looks down (nose toward chin). About 0.3 to 0.8. */
  pitch: number
  /** Head tilt in degrees: the angle of the line between the outer eye corners. */
  roll: number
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
const NOSE_TIP = 1
const CHIN = 152
const EYE_OUTER_A = 33 // the subject's right eye, on the left of the picture
const EYE_OUTER_B = 263

const WORK_WIDTH = 320

export class FaceTracker {
  private landmarker: FaceLandmarker | null = null
  private canvas = document.createElement('canvas')
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
  private lastVideoTime = -1
  private lastStamp = 0

  async init(): Promise<void> {
    if (this.landmarker) return
    const files = await FilesetResolver.forVisionTasks('/mediapipe/wasm')
    this.landmarker = await FaceLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: '/models/face_landmarker.task', delegate: 'GPU' },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
    })
  }

  /** Reads the newest video frame; null when the video has no new frame since the last call. */
  read(video: HTMLVideoElement, nowMs: number): FaceFrame | null {
    if (!this.landmarker || video.readyState < 2 || video.videoWidth === 0) return null
    if (video.currentTime === this.lastVideoTime) return null
    this.lastVideoTime = video.currentTime
    // The tracker needs strictly increasing timestamps.
    const stamp = Math.max(nowMs, this.lastStamp + 1)
    this.lastStamp = stamp

    const result = this.landmarker.detectForVideo(video, stamp)
    const points = result.faceLandmarks[0]
    const shapes = result.faceBlendshapes?.[0]?.categories
    if (!points || !shapes) return { t: nowMs, found: false, blink: 0, gazeX: 0, yaw: 0, pitch: 0, roll: 0, red: 0, green: 0, blue: 0 }

    const score: Record<string, number> = {}
    for (const c of shapes) score[c.categoryName] = c.score
    const blink = Math.max(score.eyeBlinkLeft ?? 0, score.eyeBlinkRight ?? 0)
    // "Left" and "Right" are the subject's own. The left eye turning in and the right eye
    // turning out both mean a look toward the subject's right: the screen's right side.
    const gazeX =
      ((score.eyeLookInLeft ?? 0) + (score.eyeLookOutRight ?? 0) - (score.eyeLookOutLeft ?? 0) - (score.eyeLookInRight ?? 0)) / 2

    // Head pose from a few landmarks, in the picture's own (unmirrored) coordinates.
    const vw = video.videoWidth
    const vh = video.videoHeight
    const edgeA = points[FACE_EDGE_A]
    const edgeB = points[FACE_EDGE_B]
    const nose = points[NOSE_TIP]
    const eyeA = points[EYE_OUTER_A]
    const eyeB = points[EYE_OUTER_B]
    const eyeY = (eyeA.y + eyeB.y) / 2
    // A subject turning to their own left moves the nose toward the picture's right edge.
    const yaw = ((nose.x - edgeA.x) / (edgeB.x - edgeA.x || 1e-6) - 0.5) * 2
    const pitch = (nose.y - eyeY) / (points[CHIN].y - eyeY || 1e-6)
    const roll = (Math.atan2((eyeB.y - eyeA.y) * vh, (eyeB.x - eyeA.x) * vw) * 180) / Math.PI
    const pose = { yaw, pitch, roll }

    const scale = WORK_WIDTH / video.videoWidth
    const w = WORK_WIDTH
    const h = Math.round(video.videoHeight * scale)
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    this.ctx.drawImage(video, 0, 0, w, h)
    const faceWidth = Math.abs(points[FACE_EDGE_B].x - points[FACE_EDGE_A].x) * w
    const patches = [
      this.patch(points[FOREHEAD].x * w, points[FOREHEAD].y * h, faceWidth * 0.3, faceWidth * 0.12),
      this.patch(points[CHEEK_A].x * w, points[CHEEK_A].y * h, faceWidth * 0.15, faceWidth * 0.15),
      this.patch(points[CHEEK_B].x * w, points[CHEEK_B].y * h, faceWidth * 0.15, faceWidth * 0.15),
    ].filter((p) => p !== null)
    if (patches.length === 0) return { t: nowMs, found: false, blink, gazeX, ...pose, red: 0, green: 0, blue: 0 }
    const avg = (k: 0 | 1 | 2) => patches.reduce((sum, p) => sum + p[k], 0) / patches.length
    return { t: nowMs, found: true, blink, gazeX, ...pose, red: avg(0), green: avg(1), blue: avg(2) }
  }

  /** Mean red, green and blue of a rectangle centred on (cx, cy); null when it falls outside the frame. */
  private patch(cx: number, cy: number, width: number, height: number): [number, number, number] | null {
    const x = Math.round(cx - width / 2)
    const y = Math.round(cy - height / 2)
    const w = Math.max(2, Math.round(width))
    const h = Math.max(2, Math.round(height))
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
    const n = data.length / 4
    return [r / n, g / n, b / n]
  }
}
