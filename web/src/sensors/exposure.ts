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

/** Fixes exposure (and white balance, when offered) at the values the camera has settled on. */
export async function lockExposure(track: MediaStreamTrack): Promise<ExposureStatus> {
  const caps = (track.getCapabilities?.() ?? {}) as CaptureCapabilities
  if (!caps.exposureMode?.includes('manual')) {
    const offered = caps.exposureMode?.length ? `it offers only ${caps.exposureMode.join(', ')}` : 'it offers no exposure control'
    return { state: 'not offered', detail: `This camera cannot hold its exposure (${offered}).` }
  }
  const now = track.getSettings() as CaptureSettings
  const set: Record<string, unknown> = { exposureMode: 'manual' }
  if (typeof now.exposureTime === 'number') set.exposureTime = now.exposureTime
  if (caps.whiteBalanceMode?.includes('manual')) {
    set.whiteBalanceMode = 'manual'
    if (typeof now.colorTemperature === 'number') set.colorTemperature = now.colorTemperature
  }
  try {
    await track.applyConstraints({ advanced: [set as MediaTrackConstraintSet] })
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
