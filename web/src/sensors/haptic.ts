// Phone-side physicality lab:
// 1. Live 3-axis Magnetometer (W3C Generic Sensor API — unlocked in Chrome Android via
//    chrome://flags/#enable-generic-sensor-extra-classes) to spot ferromagnetic/actuator anomalies.
// 2. 2-second Haptic Resonance & Micro-Tremor Probe (navigator.vibrate + DeviceMotionEvent IMU)
//    to distinguish a viscoelastic living hand from a rigid table or static mount.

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
  /** Live compass heading in degrees (0-360) when in compass-gyro mode. */
  headingDeg: number | null
  /** Unexplained magnetic heading drift minus real gyro rotation (degrees). */
  headingAnomalyDeg: number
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

const MAG_DELTA_WARN_UT = 22
const MAG_ABS_WARN_UT = 95
const COMPASS_ANOMALY_WARN_DEG = 14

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
 * compares absolute geomagnetic compass heading (powered by AKM09918 magnetometer) against
 * real physical rotation from the gyroscope (BMI160). If compass jumps while gyro is still,
 * a ferromagnetic object or magnet is distorting the local magnetic field.
 */
function startCompassGyroFallback(onUpdate: (r: MagReading) => void): MagController {
  let lastHeading: number | null = null
  let lastMotionT: number | null = null
  let expectedHeading: number | null = null
  let integratedGyroDeg = 0
  let count = 0
  let stopped = false

  const emit = (headingDeg: number, anomalyDeg: number) => {
    if (stopped) return
    onUpdate({
      mode: 'compass-gyro',
      available: true,
      active: true,
      error: '',
      x: 0,
      y: 0,
      z: 0,
      magnitudeUt: headingDeg,
      baselineUt: expectedHeading,
      deltaUt: anomalyDeg,
      headingDeg,
      headingAnomalyDeg: anomalyDeg,
      anomaly: anomalyDeg >= COMPASS_ANOMALY_WARN_DEG,
      samples: count,
    })
  }

  const onMotion = (e: DeviceMotionEvent) => {
    const now = performance.now()
    const dt = lastMotionT !== null ? Math.min(0.2, (now - lastMotionT) / 1000) : 0
    lastMotionT = now
    const rot = e.rotationRate
    if (!rot || dt <= 0) return
    // Combine Z-axis (alpha) yaw rate; dampen slightly toward compass when phone is physically moving.
    const yawRate = rot.alpha ?? 0
    if (Math.abs(yawRate) > 1.2) {
      integratedGyroDeg += yawRate * dt
    }
  }

  const onOrient = (e: DeviceOrientationEvent) => {
    if (e.alpha === null || typeof e.alpha !== 'number') return
    const heading = (360 - e.alpha) % 360
    count++
    if (lastHeading === null || expectedHeading === null) {
      lastHeading = heading
      expectedHeading = heading
      integratedGyroDeg = 0
      emit(heading, 0)
      return
    }
    // Advance expected heading by physical gyro yaw since last compass tick.
    if (Math.abs(integratedGyroDeg) > 0.2) {
      expectedHeading = (expectedHeading - integratedGyroDeg + 3600) % 360
      integratedGyroDeg = 0
    }
    const divergence = Math.abs(shortestAngleDelta(heading, expectedHeading))
    // Gently pull expected heading toward compass ONLY when deviation is tiny (natural gyro drift),
    // never when a sudden magnetic disturbance is present.
    if (divergence < 4) {
      expectedHeading = (expectedHeading + 0.08 * shortestAngleDelta(heading, expectedHeading) + 360) % 360
    }
    lastHeading = heading
    emit(heading, divergence)
  }

  window.addEventListener('devicemotion', onMotion)
  const useAbs = 'ondeviceorientationabsolute' in window
  const eventName = useAbs ? 'deviceorientationabsolute' : 'deviceorientation'
  window.addEventListener(eventName, onOrient as EventListener)

  // If no readings arrive within 2 s, report honestly.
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
      headingAnomalyDeg: 0,
      anomaly: false,
      samples: 0,
    })
  }, 2000)

  return {
    recalibrate() {
      expectedHeading = lastHeading
      integratedGyroDeg = 0
      if (lastHeading !== null) emit(lastHeading, 0)
    },
    stop() {
      stopped = true
      window.clearTimeout(noDataTimer)
      window.removeEventListener('devicemotion', onMotion)
      window.removeEventListener(eventName, onOrient as EventListener)
    },
  }
}

export function startMagnetometer(onUpdate: (r: MagReading) => void): MagController {
  const Ctor = (window as unknown as { Magnetometer?: MagnetometerCtor }).Magnetometer
  if (!Ctor) {
    return startCompassGyroFallback(onUpdate)
  }

  let sensor: GenericMagnetometer | null = null
  let fallback: MagController | null = null
  let baselineSamples: number[] = []
  let baselineUt: number | null = null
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
    fallback = startCompassGyroFallback(onUpdate)
  }

  try {
    sensor = new Ctor({ frequency: 25 })
    sensor.onreading = () => {
      if (stopped || !sensor || sensor.x === null || sensor.y === null || sensor.z === null) return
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
      const deltaUt = baselineUt !== null ? Math.abs(mag - baselineUt) : 0
      const anomaly = deltaUt >= MAG_DELTA_WARN_UT || mag >= MAG_ABS_WARN_UT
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
        headingAnomalyDeg: 0,
        anomaly,
        samples: count,
      })
    }
    sensor.onerror = () => switchToFallback()
    sensor.start()
    // If Chrome silently blocks raw Magnetometer readings, fall back to Compass-vs-Gyro after 1.2 s.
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
  onPhase?: (phase: string) => void
  readMagDelta?: () => number | null
}): Promise<HapticResult> {
  const maybeReq = (DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> }).requestPermission
  if (typeof maybeReq === 'function') {
    const perm = await maybeReq()
    if (perm !== 'granted') throw new Error('Motion sensor permission was denied.')
  }

  const vibrateSupported = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
  const buzzAtMs = randomBetween(480, 720)
  const buzzDurationMs = 220
  const totalMs = buzzAtMs + buzzDurationMs + 900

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

  // Look for involuntary hand micro-flinch on the gyro 100-500 ms after buzz onset.
  const flinchFloor = Math.max(4.5, restGyroRms * 3.2)
  let flinchMs: number | null = null
  for (const s of samples) {
    const dt = s.t - buzzAtMs
    if (dt >= 100 && dt <= 500 && s.gyro >= flinchFloor) {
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
