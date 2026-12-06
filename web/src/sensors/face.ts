import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision'
import { pupilEdgeFit, pupilSize } from '../signal/pupil'

export interface FaceFrame {
  t: number
  found: boolean
  /** 0 = eyes open, 1 = eyes shut (the more closed eye). */
  blink: number
  /** Each eye's own closure, the subject's right eye first; for testing per-eye blinks in the lab. */
  blinkEyes?: [number, number]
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

const WORK_WIDTH = 480
/** Weight of the newest landmarks in a patch's position: damps the jitter that swaps pixels in and out. */
const SMOOTHING = 0.35
/**
 * Weight of the newest iris radius: the tracker's iris jumps by a few percent from frame to frame, and
 * the eye patch is cut (so the pupil measured) by it, which would read as the pupil changing size.
 */
const IRIS_SMOOTHING = 0.25

interface Box {
  cx: number
  cy: number
  w: number
  h: number
}

// The two irises: a centre and four points on the edge each (the subject's right eye first).
const IRISES = [
  { centre: 468, edge: [469, 470, 471, 472] },
  { centre: 473, edge: [474, 475, 476, 477] },
] as const
// The outline of each eye between its lids (the subject's right eye first), in drawing order:
// along the lower lid from the outer corner to the inner one, then back along the upper lid.
const EYE_OUTLINES = [
  [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
] as const
/** Marks are only drawn from a frame this recent: an old one would sit where the face no longer is. */
const MARKS_FRESH_MS = 400
/** An eye more closed than this has no pupil to show. */
const MARK_BLINK_MAX = 0.5

/** One eye as the tracker sees it, in camera pixels, for drawing over the picture. */
export interface EyeMark {
  /** The eye's outline between the lids. */
  outline: { x: number; y: number }[]
  /** The iris: centre and radius. */
  x: number
  y: number
  irisPx: number
  /** The measured pupil's radius; null when it cannot be measured in this frame (a blink, a reflection). */
  pupilPx: number | null
}

/** An eye patch is this many iris radii wide, and drawn at this many pixels square. */
const EYE_SPAN_RADII = 2.6
export const EYE_PATCH_PX = 48

/** A square picture of one eye, centred on the iris, for measuring the pupil. */
export interface EyePatch {
  /** Red channel, 0 to 255, row by row, EYE_PATCH_PX square. Red best separates a brown iris from the pupil. */
  red: Float32Array
  /** The same patch in colour, for showing on screen only. */
  image: ImageData
  /** Iris radius in patch pixels. */
  irisRadius: number
  /** Iris radius in camera pixels: how much detail the camera really has. */
  irisRadiusCameraPx: number
}

export class FaceTracker {
  private landmarker: FaceLandmarker | null = null
  private canvas = document.createElement('canvas')
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
  private lastVideoTime = -1
  private lastStamp = 0
  private lastPoints: { x: number; y: number }[] | null = null
  private lastBlinkEyes: [number, number] = [0, 0]
  private lastSeenAt = -Infinity
  private eyesOfVideoTime = -1
  private eyesCache: (EyePatch | null)[] = [null, null]
  private marksOfVideoTime = -1
  private marksCache: EyeMark[] = []
  /** Each eye's iris radius in camera pixels, smoothed over frames; null until seen, and after the face is lost. */
  private irisRadii: (number | null)[] = [null, null]
  private irisOfVideoTime = -1
  private eyeCanvas = document.createElement('canvas')
  private eyeCtx = this.eyeCanvas.getContext('2d', { willReadFrequently: true })!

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
    this.lastPoints = points ?? null
    if (!points || !shapes) {
      this.boxes = null
      this.irisRadii = [null, null]
      return { t: nowMs, found: false, blink: 0, gazeX: 0, yaw: 0, pitch: 0, roll: 0, red: 0, green: 0, blue: 0 }
    }

    const score: Record<string, number> = {}
    for (const c of shapes) score[c.categoryName] = c.score
    const blinkEyes: [number, number] = [score.eyeBlinkRight ?? 0, score.eyeBlinkLeft ?? 0]
    this.lastBlinkEyes = blinkEyes
    this.lastSeenAt = performance.now()
    const blink = Math.max(...blinkEyes)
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
    if (area === 0) return { t: nowMs, found: false, blink, blinkEyes, gazeX, ...pose, red: 0, green: 0, blue: 0 }
    return { t: nowMs, found: true, blink, blinkEyes, gazeX, ...pose, red: sum[0] / area, green: sum[1] / area, blue: sum[2] / area }
  }

  /**
   * Where the face from the frame `read` last looked at is, and how big its irises are in camera
   * pixels (how close it is). Null when no face was found.
   */
  presence(video: HTMLVideoElement): { centreX: number; centreY: number; irisRadiusPx: number } | null {
    const points = this.lastPoints
    if (!points || points.length < 478 || video.videoWidth === 0) return null
    const vw = video.videoWidth
    const vh = video.videoHeight
    let sum = 0
    for (const { centre, edge } of IRISES) {
      for (const i of edge) sum += Math.hypot((points[i].x - points[centre].x) * vw, (points[i].y - points[centre].y) * vh)
    }
    return { centreX: points[NOSE_TIP].x, centreY: points[NOSE_TIP].y, irisRadiusPx: sum / 8 }
  }

  /**
   * Both eyes from the frame `read` last looked at, cut from the full-resolution video.
   * Null for an eye the tracker did not find. Call right after `read`, before the video moves on.
   */
  eyes(video: HTMLVideoElement): (EyePatch | null)[] {
    const points = this.lastPoints
    if (!points || points.length < 478 || video.videoWidth === 0) return [null, null]
    const vw = video.videoWidth
    const vh = video.videoHeight
    // Asked twice for one frame (the check, then the marks drawn over the picture): cut once.
    if (this.eyesOfVideoTime === this.lastVideoTime) return this.eyesCache
    if (this.eyeCanvas.width !== EYE_PATCH_PX) {
      this.eyeCanvas.width = EYE_PATCH_PX
      this.eyeCanvas.height = EYE_PATCH_PX
    }
    this.eyesOfVideoTime = this.lastVideoTime
    const radii = this.smoothIrisRadii(points, vw, vh)
    return (this.eyesCache = IRISES.map(({ centre }, eye) => {
      const cx = points[centre].x * vw
      const cy = points[centre].y * vh
      const radius = radii[eye]
      if (!(radius !== null && radius > 1)) return null
      const span = radius * EYE_SPAN_RADII
      const sx = cx - span / 2
      const sy = cy - span / 2
      if (sx < 0 || sy < 0 || sx + span > vw || sy + span > vh) return null
      this.eyeCtx.imageSmoothingEnabled = true
      this.eyeCtx.imageSmoothingQuality = 'high'
      this.eyeCtx.drawImage(video, sx, sy, span, span, 0, 0, EYE_PATCH_PX, EYE_PATCH_PX)
      const image = this.eyeCtx.getImageData(0, 0, EYE_PATCH_PX, EYE_PATCH_PX)
      const red = new Float32Array(EYE_PATCH_PX * EYE_PATCH_PX)
      for (let i = 0; i < red.length; i++) red[i] = image.data[i * 4]
      return { red, image, irisRadius: (radius * EYE_PATCH_PX) / span, irisRadiusCameraPx: radius }
    }))
  }

  /** Each eye's iris radius in camera pixels for the frame `read` last looked at, smoothed once per frame. */
  private smoothIrisRadii(points: { x: number; y: number }[], vw: number, vh: number): (number | null)[] {
    if (this.irisOfVideoTime === this.lastVideoTime) return this.irisRadii
    this.irisOfVideoTime = this.lastVideoTime
    this.irisRadii = IRISES.map(({ centre, edge }, eye) => {
      const cx = points[centre].x * vw
      const cy = points[centre].y * vh
      const raw = edge.reduce((sum, i) => sum + Math.hypot(points[i].x * vw - cx, points[i].y * vh - cy), 0) / edge.length
      if (!(raw > 1)) return null
      const before = this.irisRadii[eye]
      return before === null ? raw : before + IRIS_SMOOTHING * (raw - before)
    })
    return this.irisRadii
  }

  /**
   * Both eyes of the frame `read` last looked at, for drawing over the picture: the outline between
   * the lids, the iris and the pupil as measured for the reflex test. Empty when no face was found
   * or the last frame read is old (nothing is reading the camera).
   */
  marks(video: HTMLVideoElement): EyeMark[] {
    const points = this.lastPoints
    if (!points || points.length < 478 || video.videoWidth === 0) return []
    if (performance.now() - this.lastSeenAt > MARKS_FRESH_MS) return []
    // The screen redraws more often than the camera delivers frames: measure each frame once.
    if (this.marksOfVideoTime === this.lastVideoTime) return this.marksCache
    this.marksOfVideoTime = this.lastVideoTime
    const vw = video.videoWidth
    const vh = video.videoHeight
    const patches = this.eyes(video)
    const radii = this.smoothIrisRadii(points, vw, vh)
    return (this.marksCache = IRISES.map(({ centre, edge }, eye) => {
      const x = points[centre].x * vw
      const y = points[centre].y * vh
      const irisPx = radii[eye] ?? edge.reduce((sum, i) => sum + Math.hypot(points[i].x * vw - x, points[i].y * vh - y), 0) / edge.length
      const patch = patches[eye]
      const open = this.lastBlinkEyes[eye] < MARK_BLINK_MAX
      // As the check measures it: the edge fit when it holds, else the area.
      const fit = patch && open ? pupilEdgeFit(patch.red, EYE_PATCH_PX, patch.irisRadius) : null
      const measured = fit && fit.size !== null && fit.residualPx <= 1.2 ? fit : patch && open ? pupilSize(patch.red, EYE_PATCH_PX, patch.irisRadius) : null
      return {
        outline: EYE_OUTLINES[eye].map((i) => ({ x: points[i].x * vw, y: points[i].y * vh })),
        x,
        y,
        irisPx,
        pupilPx: measured?.size != null ? measured.size * irisPx : null,
      }
    }))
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
