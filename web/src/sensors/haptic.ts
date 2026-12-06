// Phone-side physicality lab:
// 1. Live 3-axis Magnetometer (W3C Generic Sensor API — unlocked in Chrome Android via
//    chrome://flags/#enable-generic-sensor-extra-classes) to spot ferromagnetic/actuator anomalies.
// 2. 2-second Haptic Resonance & Micro-Tremor Probe (navigator.vibrate + DeviceMotionEvent IMU)
//    to distinguish a viscoelastic living hand from a rigid table or static mount.

export type MagClassification = 'clean' | 'static-metal' | 'dynamic-metal'

export interface MagReading {
  /** 'raw' = direct W3C Magnetometer (µT); 'compass-gyro' = deviceorientationabsolute (AKM09918) vs gyro (BMI160) divergence (°). */
  mode: 'raw' | 'compass-gyro' | 'none'
  available: boolean
  active: boolean
  error: string
  x: number
  y: number
  z: number
  magnitudeUt: number
  baselineUt: number | null
  deltaUt: number
  /** Live magnetic compass heading in degrees (0-360) from AKM09918 (altered by metal/magnets). */
  headingDeg: number | null
  /** True physical heading in degrees (0-360) integrated strictly from BMI160 gyroscope (unaffected by metal). */
  gyroHeadingDeg: number | null
  /** Signed difference compass - gyro in [-180, +180] degrees (shows exact pull direction & size). */
  signedDivergenceDeg: number
  /** Unsigned magnetic alteration in degrees. */
  headingAnomalyDeg: number
  /** How fast the magnetic divergence is changing (deg/s) while physically still: separates passive rings from active motors. */
  divergenceRateDps: number
  /** Which gyro source drives the True Physics needle: native 3D game-rotation-vector or 3D gravity-projected gyro. */
  gyroSource?: '3d-relative' | '3d-gyro-proj' | 'none'
  /** Distinguishes clean Earth field, static passive accessory/metal, and dynamic moving metal/motor. */
  classification: MagClassification
  /** True when local magnetic flux deviates sharply from clean human hand / Earth field. */
  anomaly: boolean
  samples: number
}

export interface MagController {
  recalibrate(): void
  stop(): void
}

interface GenericMagnetometer extends EventTarget {
  readonly x: number | null
  readonly y: number | null
  readonly z: number | null
  start(): void
  stop(): void
  onreading: ((ev: Event) => void) | null
  onerror: ((ev: Event & { error?: { name?: string; message?: string } }) => void) | null
}

type MagnetometerCtor = new (opts?: { frequency?: number }) => GenericMagnetometer

const MAG_DELTA_WARN_UT = 16
const MAG_ABS_WARN_UT = 85
const COMPASS_ANOMALY_WARN_DEG = 6
const DYNAMIC_RATE_DPS = 8

function shortestAngleDelta(nextDeg: number, prevDeg: number): number {
  let d = ((nextDeg - prevDeg + 540) % 360) - 180
  if (d < -180) d += 360
  return d
}

export function magnetometerSupported(): boolean {
  return typeof window !== 'undefined' && ('Magnetometer' in window || 'ondeviceorientationabsolute' in window)
}

/**
 * Fallback magnetic anomaly detector that works in stock Chrome Android with zero flags:
 * compares absolute geomagnetic compass heading (`deviceorientationabsolute`, powered by AKM09918)
 * against a 3D tilt-compensated True Physics heading:
 *  - Preferred: relative `deviceorientation` (`e.absolute === false`, Android's native 6-axis Game Rotation Vector —
 *    3D tilt-compensated gyro+accel with ZERO magnetometer).
 *  - Fallback: 3D gravity-projected gyro yaw rate `dot(omega_body, gravity_unit)` so tilting the phone
 *    upright in your hand does NOT break yaw tracking.
 */
export interface MagStartOptions {
  /** When true (default), prefer raw 3D gravity-projected gyro over Android's relative orientation (which some ROMs fuse with magnetometer). */
  preferPureGyro?: boolean
}

function startCompassGyroFallback(onUpdate: (r: MagReading) => void, opts?: MagStartOptions): MagController {
  const preferPureGyro = opts?.preferPureGyro ?? true
  let absHeading: number | null = null
  let relHeading: number | null = null
  let relOffsetDeg: number | null = null
  let projGyroHeading: number | null = null
  let lastMotionT: number | null = null
  let lastOrientT: number | null = null
  let lastSignedDiv = 0
  let smoothedRate = 0
  let integratedEarthYawDeg = 0
  let count = 0
  let stopped = false

  const emit = (
    headingDeg: number,
    trueGyroDeg: number,
    signedDiv: number,
    rateDps: number,
    gyroSource: '3d-relative' | '3d-gyro-proj',
  ) => {
    if (stopped) return
    const absDiv = Math.abs(signedDiv)
    const anomaly = absDiv >= COMPASS_ANOMALY_WARN_DEG
    const classification: MagClassification = !anomaly
      ? 'clean'
      : rateDps >= DYNAMIC_RATE_DPS
        ? 'dynamic-metal'
        : 'static-metal'
    onUpdate({
      mode: 'compass-gyro',
      available: true,
      active: true,
      error: '',
      x: 0,
      y: 0,
      z: 0,
      magnitudeUt: headingDeg,
      baselineUt: trueGyroDeg,
      deltaUt: absDiv,
      headingDeg,
      gyroHeadingDeg: trueGyroDeg,
      signedDivergenceDeg: signedDiv,
      headingAnomalyDeg: absDiv,
      divergenceRateDps: rateDps,
      gyroSource,
      classification,
      anomaly,
      samples: count,
    })
  }

  // 3D tilt-compensated yaw from raw gyro projected onto unit gravity vector (used only if relative orientation is unavailable).
  const onMotion = (e: DeviceMotionEvent) => {
    const now = performance.now()
    const dt = lastMotionT !== null ? Math.min(0.1, (now - lastMotionT) / 1000) : 0
    lastMotionT = now
    const rot = e.rotationRate
    const ag = e.accelerationIncludingGravity
    if (!rot || !ag || dt <= 0) return
    const gx = ag.x ?? 0
    const gy = ag.y ?? 0
    const gz = ag.z ?? 0
    const gNorm = Math.hypot(gx, gy, gz)
    if (gNorm < 2) return
    // W3C DeviceMotion: beta = X rate, gamma = Y rate, alpha = Z rate (deg/s).
    const wx = rot.beta ?? 0
    const wy = rot.gamma ?? 0
    const wz = rot.alpha ?? 0
    // Earth-vertical angular velocity around +gravity (upward axis): dot(omega, g_hat).
    const earthYawRate = (wx * gx + wy * gy + wz * gz) / gNorm
    if (Math.abs(earthYawRate) > 1.5) {
      integratedEarthYawDeg += earthYawRate * dt
    }
  }

  // Native 3D gyro-only relative orientation (Android Game Rotation Vector: absolute === false, zero magnetometer).
  const onRelOrient = (e: DeviceOrientationEvent) => {
    if (e.absolute === true || e.alpha === null || typeof e.alpha !== 'number') return
    relHeading = (360 - e.alpha) % 360
    if (absHeading !== null && relOffsetDeg === null) {
      relOffsetDeg = shortestAngleDelta(absHeading, relHeading)
    }
  }

  // Absolute geomagnetic compass orientation (AKM09918 magnetometer-backed).
  const onAbsOrient = (e: DeviceOrientationEvent) => {
    if (e.alpha === null || typeof e.alpha !== 'number') return
    const now = performance.now()
    const heading = (360 - e.alpha) % 360
    absHeading = heading
    count++

    let trueGyroDeg: number
    let source: '3d-relative' | '3d-gyro-proj'

    if (!preferPureGyro && relHeading !== null) {
      if (relOffsetDeg === null) relOffsetDeg = shortestAngleDelta(heading, relHeading)
      trueGyroDeg = (relHeading + relOffsetDeg + 3600) % 360
      source = '3d-relative'
      integratedEarthYawDeg = 0
    } else {
      if (projGyroHeading === null) {
        projGyroHeading = heading
        integratedEarthYawDeg = 0
      } else if (Math.abs(integratedEarthYawDeg) > 0.25) {
        projGyroHeading = (projGyroHeading - integratedEarthYawDeg + 3600) % 360
        integratedEarthYawDeg = 0
      }
      trueGyroDeg = projGyroHeading
      source = '3d-gyro-proj'
    }

    const signedDiv = shortestAngleDelta(heading, trueGyroDeg)
    const dt = lastOrientT !== null ? Math.max(0.02, (now - lastOrientT) / 1000) : 0.05
    const instantRate = Math.abs(signedDiv - lastSignedDiv) / dt
    smoothedRate = 0.25 * instantRate + 0.75 * smoothedRate
    lastSignedDiv = signedDiv
    lastOrientT = now

    // Slowly absorb tiny gyro bias (< 2.5 deg) so needles stay locked in clean air without hiding metal pulls.
    if (Math.abs(signedDiv) < 2.5) {
      if (source === '3d-relative' && relOffsetDeg !== null) {
        relOffsetDeg += 0.05 * signedDiv
      } else if (projGyroHeading !== null) {
        projGyroHeading = (projGyroHeading + 0.05 * signedDiv + 360) % 360
      }
    }

    emit(heading, trueGyroDeg, signedDiv, smoothedRate, source)
  }

  window.addEventListener('devicemotion', onMotion)
  window.addEventListener('deviceorientation', onRelOrient)
  const useAbs = 'ondeviceorientationabsolute' in window
  if (useAbs) {
    window.addEventListener('deviceorientationabsolute', onAbsOrient as EventListener)
  } else {
    window.addEventListener('deviceorientation', onAbsOrient as EventListener)
  }

  const noDataTimer = window.setTimeout(() => {
    if (stopped || count > 0) return
    onUpdate({
      mode: 'none',
      available: false,
      active: false,
      error: 'No compass/orientation events arrived. Check Chrome Site settings → Motion sensors → Allowed.',
      x: 0,
      y: 0,
      z: 0,
      magnitudeUt: 0,
      baselineUt: null,
      deltaUt: 0,
      headingDeg: null,
      gyroHeadingDeg: null,
      signedDivergenceDeg: 0,
      headingAnomalyDeg: 0,
      divergenceRateDps: 0,
      gyroSource: 'none',
      classification: 'clean',
      anomaly: false,
      samples: 0,
    })
  }, 2000)

  return {
    recalibrate() {
      if (absHeading === null) return
      if (relHeading !== null) {
        relOffsetDeg = shortestAngleDelta(absHeading, relHeading)
      }
      projGyroHeading = absHeading
      integratedEarthYawDeg = 0
      lastSignedDiv = 0
      smoothedRate = 0
      emit(absHeading, absHeading, 0, 0, relHeading !== null ? '3d-relative' : '3d-gyro-proj')
    },
    stop() {
      stopped = true
      window.clearTimeout(noDataTimer)
      window.removeEventListener('devicemotion', onMotion)
      window.removeEventListener('deviceorientation', onRelOrient)
      if (useAbs) {
        window.removeEventListener('deviceorientationabsolute', onAbsOrient as EventListener)
      } else {
        window.removeEventListener('deviceorientation', onAbsOrient as EventListener)
      }
    },
  }
}

export function startMagnetometer(onUpdate: (r: MagReading) => void, opts?: MagStartOptions): MagController {
  const Ctor = (window as unknown as { Magnetometer?: MagnetometerCtor }).Magnetometer
  if (!Ctor) {
    return startCompassGyroFallback(onUpdate, opts)
  }

  let sensor: GenericMagnetometer | null = null
  let fallback: MagController | null = null
  let baselineSamples: number[] = []
  let baselineUt: number | null = null
  let lastMag = 0
  let lastT = 0
  let smoothedRate = 0
  let count = 0
  let stopped = false

  const switchToFallback = () => {
    if (stopped || fallback) return
    try {
      sensor?.stop()
    } catch {
      // Ignore.
    }
    sensor = null
    fallback = startCompassGyroFallback(onUpdate, opts)
  }

  try {
    sensor = new Ctor({ frequency: 25 })
    sensor.onreading = () => {
      if (stopped || !sensor || sensor.x === null || sensor.y === null || sensor.z === null) return
      const now = performance.now()
      const x = sensor.x
      const y = sensor.y
      const z = sensor.z
      const mag = Math.hypot(x, y, z)
      count++
      if (baselineUt === null) {
        baselineSamples.push(mag)
        if (baselineSamples.length >= 10) {
          baselineUt = baselineSamples.reduce((a, b) => a + b, 0) / baselineSamples.length
        }
      }
      if (lastT > 0) {
        const dt = Math.max(0.02, (now - lastT) / 1000)
        smoothedRate = 0.25 * (Math.abs(mag - lastMag) / dt) + 0.75 * smoothedRate
      }
      lastMag = mag
      lastT = now
      const deltaUt = baselineUt !== null ? Math.abs(mag - baselineUt) : 0
      const anomaly = deltaUt >= MAG_DELTA_WARN_UT || mag >= MAG_ABS_WARN_UT
      const classification: MagClassification = !anomaly
        ? 'clean'
        : smoothedRate >= 15
          ? 'dynamic-metal'
          : 'static-metal'
      onUpdate({
        mode: 'raw',
        available: true,
        active: true,
        error: '',
        x,
        y,
        z,
        magnitudeUt: mag,
        baselineUt,
        deltaUt,
        headingDeg: null,
        gyroHeadingDeg: null,
        signedDivergenceDeg: 0,
        headingAnomalyDeg: 0,
        divergenceRateDps: smoothedRate,
        classification,
        anomaly,
        samples: count,
      })
    }
    sensor.onerror = () => switchToFallback()
    sensor.start()
    window.setTimeout(() => {
      if (!stopped && count === 0) switchToFallback()
    }, 1200)
  } catch {
    switchToFallback()
  }

  return {
    recalibrate() {
      if (fallback) return fallback.recalibrate()
      baselineSamples = []
      baselineUt = null
      smoothedRate = 0
    },
    stop() {
      stopped = true
      fallback?.stop()
      fallback = null
      try {
        sensor?.stop()
      } catch {
        // Already stopped.
      }
      sensor = null
    },
  }
}

export interface HapticResult {
  verdict: 'hand' | 'table' | 'no-motion'
  title: string
  summary: string
  vibrateSupported: boolean
  sampleCount: number
  sampleRateHz: number
  buzzAtMs: number
  /** Resting linear acceleration RMS before the buzz (m/s²). */
  restAccelRms: number
  /** Resting angular velocity RMS before the buzz (deg/s). */
  restGyroRms: number
  /** Acceleration RMS during the 220 ms vibration pulse (m/s²). */
  buzzRms: number
  /** Acceleration RMS 40-200 ms after the buzz stops (m/s²). */
  ringDownRms: number
  /** Ratio ringDownRms / buzzRms: lower = faster viscoelastic damping. */
  dampingRatio: number
  /** First post-buzz gyro/motion flinch latency in 100-500 ms, or null. */
  flinchMs: number | null
  /** Peak magnetic delta observed during the 2 s window (if Magnetometer active). */
  magPeakDeltaUt: number | null
  /** High-pass acceleration trace for plotting on <Wave>. */
  wave: number[]
}

function rms(values: readonly number[]): number {
  if (values.length === 0) return 0
  let s = 0
  for (const v of values) s += v * v
  return Math.sqrt(s / values.length)
}

function randomBetween(min: number, max: number): number {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
  return Math.round(min + r * (max - min))
}

/**
 * Runs a real 2-second Haptic Resonance + Micro-Tremor probe using navigator.vibrate() and DeviceMotionEvent.
 * Must be called from a tap/click handler so mobile browsers grant vibration and motion access.
 */
export async function runHapticProbe(options?: {
  /** Vibration length in ms (e.g. 1400 ms sustained body resonance or 250 ms short startle). */
  buzzDurationMs?: number
  onPhase?: (phase: string) => void
  readMagDelta?: () => number | null
}): Promise<HapticResult> {
  const maybeReq = (DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> }).requestPermission
  if (typeof maybeReq === 'function') {
    const perm = await maybeReq()
    if (perm !== 'granted') throw new Error('Motion sensor permission was denied.')
  }

  const vibrateSupported = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
  const buzzAtMs = randomBetween(500, 750)
  const buzzDurationMs = options?.buzzDurationMs ?? 1400
  const totalMs = buzzAtMs + buzzDurationMs + 800

  interface ImuSample {
    t: number
    lin: number
    gyro: number
    gravMag: number
  }
  const samples: ImuSample[] = []
  let magPeak: number | null = null
  const t0 = performance.now()

  const onMotion = (e: DeviceMotionEvent) => {
    const t = performance.now() - t0
    const a = e.acceleration
    const ag = e.accelerationIncludingGravity
    const rot = e.rotationRate
    const hasLinear = a !== null && (a.x !== null || a.y !== null || a.z !== null)
    const lin = hasLinear ? Math.hypot(a.x ?? 0, a.y ?? 0, a.z ?? 0) : 0
    const gravMag = ag !== null ? Math.hypot(ag.x ?? 0, ag.y ?? 0, ag.z ?? 0) : 0
    const gyro = rot !== null ? Math.hypot(rot.alpha ?? 0, rot.beta ?? 0, rot.gamma ?? 0) : 0
    samples.push({ t, lin, gyro, gravMag })
    const d = options?.readMagDelta?.()
    if (d !== null && d !== undefined) {
      magPeak = magPeak === null ? d : Math.max(magPeak, d)
    }
  }

  window.addEventListener('devicemotion', onMotion)
  options?.onPhase?.('Listening to resting micro-tremor…')

  await new Promise<void>((resolve) => {
    window.setTimeout(() => {
      options?.onPhase?.('Buzzing — measuring hand damping & flinch…')
      if (vibrateSupported) navigator.vibrate(buzzDurationMs)
    }, buzzAtMs)
    window.setTimeout(() => {
      options?.onPhase?.('Measuring ring-down decay…')
    }, buzzAtMs + buzzDurationMs)
    window.setTimeout(() => {
      window.removeEventListener('devicemotion', onMotion)
      resolve()
    }, totalMs)
  })

  if (samples.length < 10) {
    return {
      verdict: 'no-motion',
      title: 'NO IMU SAMPLES',
      summary: 'The browser delivered no accelerometer/gyro events. Make sure the page is on localhost or HTTPS.',
      vibrateSupported,
      sampleCount: samples.length,
      sampleRateHz: 0,
      buzzAtMs,
      restAccelRms: 0,
      restGyroRms: 0,
      buzzRms: 0,
      ringDownRms: 0,
      dampingRatio: 0,
      flinchMs: null,
      magPeakDeltaUt: magPeak,
      wave: [],
    }
  }

  // Fallback to high-passed gravity magnitude if linear acceleration is zero on a given handset.
  const anyLinear = samples.some((s) => s.lin > 1e-4)
  const gravMean = samples.reduce((sum, s) => sum + s.gravMag, 0) / samples.length
  const accOf = (s: ImuSample) => (anyLinear ? s.lin : Math.abs(s.gravMag - gravMean))

  const rest = samples.filter((s) => s.t >= 80 && s.t < buzzAtMs - 20)
  const buzz = samples.filter((s) => s.t >= buzzAtMs + 20 && s.t <= buzzAtMs + buzzDurationMs + 30)
  const ringDown = samples.filter((s) => s.t >= buzzAtMs + buzzDurationMs + 40 && s.t <= buzzAtMs + buzzDurationMs + 220)

  const restAccelRms = rms(rest.map(accOf))
  const restGyroRms = rms(rest.map((s) => s.gyro))
  const buzzRms = rms(buzz.map(accOf))
  const ringDownRms = rms(ringDown.map(accOf))
  const dampingRatio = buzzRms > 0.01 ? ringDownRms / buzzRms : 0

  // Scan strictly AFTER the 220 ms vibration motor stops (260-700 ms after buzz onset)
  // so motor vibration itself never triggers a false flinch on a table.
  const flinchFloor = Math.max(5.5, restGyroRms * 3.0)
  let flinchMs: number | null = null
  for (const s of samples) {
    const dt = s.t - buzzAtMs
    if (dt >= buzzDurationMs + 40 && dt <= buzzDurationMs + 480 && s.gyro >= flinchFloor) {
      flinchMs = Math.round(dt)
      break
    }
  }

  const spanS = (samples[samples.length - 1].t - samples[0].t) / 1000
  const sampleRateHz = spanS > 0 ? samples.length / spanS : 0

  // Build centered wave for <Wave> visualization (signed delta around mean).
  const rawSeries = samples.map(accOf)
  const meanAcc = rawSeries.reduce((a, b) => a + b, 0) / rawSeries.length
  const wave = rawSeries.map((v) => v - meanAcc)

  // Classification: a phone resting flat on a table has near-zero resting micro-tremor on gyro/accel
  // AND no involuntary flinch. A live hand exhibits natural micro-tremor (> 0.6 deg/s gyro or > 0.06 m/s²
  // linear accel) and/or a post-buzz involuntary flinch.
  const hasHumanTremor = restGyroRms >= 0.65 || restAccelRms >= 0.06
  const hasFlinch = flinchMs !== null
  const isHand = hasHumanTremor || hasFlinch

  return {
    verdict: isHand ? 'hand' : 'table',
    title: isHand ? 'LIVE HAND DETECTED' : 'RIGID SURFACE / TABLE',
    summary: isHand
      ? `Natural hand micro-tremor (${restGyroRms.toFixed(2)}°/s, ${restAccelRms.toFixed(3)} m/s²)${flinchMs !== null ? ` + flinch at ${flinchMs} ms` : ''}. Buzz RMS ${buzzRms.toFixed(3)} m/s².`
      : `Resting IMU is unnaturally still (${restGyroRms.toFixed(2)}°/s, ${restAccelRms.toFixed(3)} m/s²) with no involuntary grip flinch.`,
    vibrateSupported,
    sampleCount: samples.length,
    sampleRateHz,
    buzzAtMs,
    restAccelRms,
    restGyroRms,
    buzzRms,
    ringDownRms,
    dampingRatio,
    flinchMs,
    magPeakDeltaUt: magPeak,
    wave,
  }
}
