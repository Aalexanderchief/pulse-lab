// Holding the camera's exposure still, so a bright flash cannot make the camera re-adjust its
// brightness: that re-adjustment changes the whole picture and can look like a smaller pupil.
// Many webcams allow it through the browser; some do not, and then the camera stays on automatic.

export type ExposureState = 'automatic' | 'locked' | 'not offered' | 'refused'

export interface ExposureStatus {
  state: ExposureState
  detail: string
}

// Not in every TypeScript DOM library yet: the image-capture extensions to track constraints.
interface CaptureCapabilities {
  exposureMode?: string[]
  whiteBalanceMode?: string[]
  focusMode?: string[]
}
interface CaptureSettings {
  exposureTime?: number
  colorTemperature?: number
}

/** Mean brightness (0..255) of a tiny downsampled frame from `video`, or null if unavailable. */
function sampleLuma(video: HTMLVideoElement): number | null {
  if (video.readyState < 2 || video.videoWidth === 0) return null
  const c = document.createElement('canvas')
  c.width = 32
  c.height = 24
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(video, 0, 0, c.width, c.height)
  const d = ctx.getImageData(0, 0, c.width, c.height).data
  let sum = 0
  for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
  return sum / (c.width * c.height)
}

/** Fixes exposure (and white balance, when offered) at the values the camera has settled on. */
export async function lockExposure(track: MediaStreamTrack, video?: HTMLVideoElement | null): Promise<ExposureStatus> {
  const caps = (track.getCapabilities?.() ?? {}) as CaptureCapabilities
  if (!caps.exposureMode?.includes('manual')) {
    const offered = caps.exposureMode?.length ? `it offers only ${caps.exposureMode.join(', ')}` : 'it offers no exposure control'
    return { state: 'not offered', detail: `This camera cannot hold its exposure (${offered}).` }
  }
  const beforeLuma = video ? sampleLuma(video) : null
  const now = track.getSettings() as CaptureSettings
  const set: Record<string, unknown> = { exposureMode: 'manual' }
  if (typeof now.exposureTime === 'number') set.exposureTime = now.exposureTime
  if (caps.whiteBalanceMode?.includes('manual')) {
    set.whiteBalanceMode = 'manual'
    if (typeof now.colorTemperature === 'number') set.colorTemperature = now.colorTemperature
  }
  try {
    await track.applyConstraints({ advanced: [set as MediaTrackConstraintSet] })
    // Some Linux UVC/V4L2 drivers snap exposure/gain to a dark floor when switching to manual mode.
    // Check frame brightness after ~350 ms; if it collapsed (> 35% darker), immediately restore automatic exposure.
    if (video && beforeLuma !== null && beforeLuma > 18) {
      await new Promise((r) => setTimeout(r, 350))
      const afterLuma = sampleLuma(video)
      if (afterLuma !== null && afterLuma < beforeLuma * 0.65) {
        await unlockExposure(track)
        return { state: 'refused', detail: 'Camera darkened under manual exposure — left on automatic.' }
      }
    }
    const time = typeof now.exposureTime === 'number' ? ` at ${now.exposureTime}` : ''
    return { state: 'locked', detail: `Exposure held${time}${set.whiteBalanceMode ? ', white balance held' : ''}.` }
  } catch (e) {
    return { state: 'refused', detail: `The camera refused: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Gives exposure back to the camera. */
export async function unlockExposure(track: MediaStreamTrack): Promise<ExposureStatus> {
  const caps = (track.getCapabilities?.() ?? {}) as CaptureCapabilities
  const set: Record<string, unknown> = {}
  if (caps.exposureMode?.includes('continuous')) set.exposureMode = 'continuous'
  if (caps.whiteBalanceMode?.includes('continuous')) set.whiteBalanceMode = 'continuous'
  try {
    await track.applyConstraints({ advanced: [set as MediaTrackConstraintSet] })
  } catch {
    // Left as it was.
  }
  return { state: 'automatic', detail: 'The camera adjusts its own exposure.' }
}
