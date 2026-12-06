package com.pulse.enclave;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Hardware sensor engine for Pulse OS Enclave:
 * - Raw Magnetometer (TYPE_MAGNETIC_FIELD @ SENSOR_DELAY_GAME) with 12-sample auto-baseline & metal classification
 * - IMU (TYPE_GYROSCOPE rad/s -> deg/s, TYPE_LINEAR_ACCELERATION with high-pass TYPE_ACCELEROMETER fallback)
 * - Haptic Resonance + Micro-Tremor Probe (Vibrator + post-buzz ring-down damping & flinch detection)
 * - Hardcoded 3-stimulus Strong Check with signed HMAC-SHA256 verdicts via PulseCrypto
 */
public class SensorEngine implements EnclaveContracts.EnclaveRunner {
    public static final String DEVICE_ID = "pulse-phone-01";

    private static final float RAD_TO_DEG = 57.29578f;
    private static final int MAG_CALIBRATION_SAMPLES = 12;
    private static final float MAG_DELTA_THRESHOLD_UT = 10.0f;
    private static final float MAG_ABS_THRESHOLD_UT = 85.0f;
    /** Earth's natural field is ~25-65 uT; anything below this catches mu-metal / cancelling magnets. */
    static final float MAG_EARTH_MIN_UT = 20.0f;
    static final float MAG_EARTH_MAX_UT = 75.0f;
    private static final float MAG_RATE_DYNAMIC_UT_S = 12.0f;
    private static final float MAG_RATE_EMA_ALPHA = 0.25f;
    private static final long MAG_EMIT_INTERVAL_MS = 50L;
    private static final long IMU_EMIT_INTERVAL_MS = 20L;

    // Empirically calibrated on Huawei STK-LX1 (353 Hz BMI160 + AKM09918) across 6 materials + multi-person steady-hand tests:
    // Inanimate surfaces (fabric, denim, steel, plastic, wood): restGyro 0.25-0.63, tremor 0.17-0.46, tiltDrift 0.03-0.06 deg, buzzGyro 0.30-1.13
    // Living hands (1-hand, 2-hand, braced-elbows, steady smaller hands): restGyro 1.0-6.12, tremor 0.70-3.75, tiltDrift 0.10-1.37 deg, buzzGyro 1.8-3.69
    private static final float HAND_REST_GYRO_MIN_DPS = 1.00f;
    private static final float HAND_TILT_DRIFT_MIN_DEG = 0.10f;
    private static final float HAND_TREMOR_BAND_MIN_DPS = 0.68f;
    private static final float HAND_FLATNESS_MIN_DEG = 8.0f;
    private static final float HAND_STRONG_GYRO_DPS = 2.00f;
    private static final float HAND_BUZZ_GYRO_MIN_DPS = 1.65f;
    private static final float POST_BUZZ_REFLEX_GYRO_MIN_DPS = 1.45f;
    private static final float POST_BUZZ_REFLEX_MULT = 1.15f;
    private static final float SOFT_FABRIC_BUZZ_MAX_MS2 = 2.2f;
    private static final float SOFT_FABRIC_BUZZ_GYRO_MAX_DPS = 0.55f;
    private static final float RIGID_CHATTER_BUZZ_MAX_MS2 = 6.0f;
    private static final float RIGID_CHATTER_Z_MAX = 0.85f;
    private static final float TREMOR_HP_CUTOFF_HZ = 4.0f;
    private static final float FLINCH_MIN_GYRO_DPS = 5.5f;
    private static final float FLINCH_GYRO_MULT = 3.0f;
    private static final int WAVE_TARGET_POINTS = 120;

    private static final int STRONG_BASELINE_MS = 3500;
    private static final int STRONG_STIM_BUZZ_MS = 400;
    private static final double STRONG_POST_MIN_OFFSET_MS = 30.0;
    private static final double STRONG_POST_SPIKE_MAX_OFFSET_MS = 450.0;
    private static final double STRONG_POST_FLINCH_MAX_OFFSET_MS = 520.0;
    private static final int STRONG_TAIL_MS = 1000;
    private static final long STRONG_SAMPLE_INTERVAL_MS = 50L;
    private static final long PREEMPT_JOIN_MS = 1000L;

    private final Context appContext;
    private final String deviceKey;
    private final SensorManager sensorManager;
    private final Vibrator vibrator;
    private final Sensor magSensor;
    private final Sensor gyroSensor;
    private final Sensor linAccelSensor;
    private final Sensor rawAccelSensor;
    private final SecureRandom rng = new SecureRandom();

    private final Object sensorLock = new Object();
    private HandlerThread sensorThread;
    private Handler sensorHandler;
    private boolean liveRequested = false;
    private boolean sensorsRegistered = false;
    private boolean registeredFastest = false;
    private long liveStartMs = 0L;

    private volatile EnclaveContracts.TelemetryListener telemetryListener;

    // Magnetometer state (guarded by sensorLock)
    private int magSampleCount = 0;
    private float magCalSum = 0f;
    private float magBaselineUt = 0f;
    private boolean magCalibrated = false;
    private float prevMagUt = 0f;
    private long prevMagTimeNs = 0L;
    private float emaMagRateUtPerSec = 0f;
    private long lastMagEmitMs = 0L;
    private float latestMagDeltaUt = 0f;
    private float latestMagRateUtPerSec = 0f;
    private EnclaveContracts.MagClass latestMagClass = EnclaveContracts.MagClass.CLEAN;
    private boolean latestMagAnomaly = false;

    // IMU state (guarded by sensorLock)
    private float latestGx = 0f;
    private float latestGy = 0f;
    private float latestGz = 0f;
    private float latestAx = 0f;
    private float latestAy = 0f;
    private float latestAz = 0f;
    private float latestGyroDps = 0f;
    private float latestAccelMs2 = 0f;
    private long lastImuEmitMs = 0L;
    private final float[] gravity = new float[3];
    private boolean gravityInitialized = false;
    private long prevRawAccelNs = 0L;

    // Single busy slot shared by probes and Strong checks (guarded by sensorLock)
    private Run activeRun = null;

    /** One probe or Strong check. Recording state is per run, so a preempted run cannot touch its successor's. */
    private static final class Run {
        final boolean strongCheck;
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        Thread thread;
        // Guarded by sensorLock
        List<ImuPoint> buffer;
        long startNs;
        long magBlankUntilNs;
        float peakMagDeltaUt;
        float peakMagRateUtPerSec;
        EnclaveContracts.MagClass peakMagClass = EnclaveContracts.MagClass.CLEAN;
        boolean magAnomaly;
        boolean magChecked;

        Run(boolean strongCheck) {
            this.strongCheck = strongCheck;
        }
    }

    static final class ImuPoint {
        final double tMs;
        final float gyroDps;
        final float accelMs2;
        final float ax;
        final float ay;
        final float az;
        final float gx;
        final float gy;
        final float gz;
        final float gravX;
        final float gravY;
        final float gravZ;

        ImuPoint(double tMs, float gyroDps, float accelMs2) {
            this(tMs, gyroDps, accelMs2, 0f, 0f, accelMs2, gyroDps, 0f, 0f, 0f, 0f, 9.81f);
        }

        ImuPoint(double tMs,
                 float ax, float ay, float az,
                 float gx, float gy, float gz,
                 float gravX, float gravY, float gravZ) {
            this.tMs = tMs;
            this.ax = ax;
            this.ay = ay;
            this.az = az;
            this.gx = gx;
            this.gy = gy;
            this.gz = gz;
            this.gravX = gravX;
            this.gravY = gravY;
            this.gravZ = gravZ;
            this.gyroDps = (float) Math.sqrt((double) gx * gx + (double) gy * gy + (double) gz * gz);
            this.accelMs2 = (float) Math.sqrt((double) ax * ax + (double) ay * ay + (double) az * az);
        }

        private ImuPoint(double tMs, float gyroDps, float accelMs2,
                         float ax, float ay, float az,
                         float gx, float gy, float gz,
                         float gravX, float gravY, float gravZ) {
            this.tMs = tMs;
            this.gyroDps = gyroDps;
            this.accelMs2 = accelMs2;
            this.ax = ax;
            this.ay = ay;
            this.az = az;
            this.gx = gx;
            this.gy = gy;
            this.gz = gz;
            this.gravX = gravX;
            this.gravY = gravY;
            this.gravZ = gravZ;
        }
    }

    public SensorEngine(Context context, String deviceKey) {
        if (context == null) throw new IllegalArgumentException("context must not be null");
        if (deviceKey == null || deviceKey.isEmpty()) throw new IllegalArgumentException("deviceKey must not be empty");
        this.appContext = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        this.deviceKey = deviceKey;
        this.sensorManager = (SensorManager) appContext.getSystemService(Context.SENSOR_SERVICE);
        this.vibrator = resolveVibrator(appContext);
        if (sensorManager != null) {
            this.magSensor = sensorManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD);
            this.gyroSensor = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            this.linAccelSensor = sensorManager.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
            this.rawAccelSensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        } else {
            this.magSensor = null;
            this.gyroSensor = null;
            this.linAccelSensor = null;
            this.rawAccelSensor = null;
        }
    }

    @SuppressWarnings("deprecation")
    private static Vibrator resolveVibrator(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (vm != null) return vm.getDefaultVibrator();
        }
        return (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
    }

    public void setTelemetryListener(EnclaveContracts.TelemetryListener listener) {
        this.telemetryListener = listener;
    }

    public void startLiveSensors() {
        synchronized (sensorLock) {
            if (!liveRequested) {
                liveRequested = true;
                liveStartMs = SystemClock.elapsedRealtime();
            }
            updateRegistrationLocked();
        }
    }

    public void stopLiveSensors() {
        synchronized (sensorLock) {
            liveRequested = false;
            updateRegistrationLocked();
        }
    }

    public void zeroMagnetometer() {
        synchronized (sensorLock) {
            magSampleCount = 0;
            magCalSum = 0f;
            magBaselineUt = 0f;
            magCalibrated = false;
            prevMagUt = 0f;
            prevMagTimeNs = 0L;
            emaMagRateUtPerSec = 0f;
            lastMagEmitMs = 0L;
            latestMagDeltaUt = 0f;
            latestMagRateUtPerSec = 0f;
            latestMagClass = EnclaveContracts.MagClass.CLEAN;
            latestMagAnomaly = false;
        }
    }

    @Override
    public String getDeviceId() {
        return DEVICE_ID;
    }

    @Override
    public boolean hasGyro() {
        return gyroSensor != null;
    }

    @Override
    public boolean hasMagnetometer() {
        return magSensor != null;
    }

    public void runHapticProbe(final int buzzMs, final EnclaveContracts.ProbeListener listener) {
        runHapticProbe(buzzMs, "", listener);
    }

    public void runHapticProbe(final int buzzMs, final String materialLabel, final EnclaveContracts.ProbeListener listener) {
        final int safeBuzzMs = Math.max(50, buzzMs);
        final String safeLabel = materialLabel != null ? materialLabel : "";
        final Run run = new Run(false);
        final Run busy;
        synchronized (sensorLock) {
            busy = activeRun;
            if (busy == null) {
                run.thread = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        executeHapticProbe(run, safeBuzzMs, safeLabel, listener);
                    }
                }, "pulse-haptic-probe");
                activeRun = run;
                updateRegistrationLocked();
                run.thread.start();
            }
        }
        if (busy != null && listener != null) {
            listener.onComplete(new EnclaveContracts.HapticProbeResult(
                    false, "PROBE BUSY",
                    busy.strongCheck ? "A Strong Check is running." : "Another haptic probe is already running.",
                    safeBuzzMs, 0, 0f, 0f, 0f, 0f, 0f, 0f, -1, 0f, false, new float[0],
                    0f, 0f, 0f, 0f, 0f, 0f, 0f, EnclaveContracts.SurfaceClass.UNKNOWN, safeLabel));
        }
    }

    private void executeHapticProbe(Run run, int buzzMs, String materialLabel, EnclaveContracts.ProbeListener listener) {
        int leadInMs = 650 + rng.nextInt(151); // 650..800 ms (~700 ms pre-buzz rest)
        int postWaitMs = 800;

        List<ImuPoint> captured = new ArrayList<>(1024);
        EnclaveContracts.HapticProbeResult result;
        try {
            startRecording(run, captured);
            if (listener != null) listener.onPhase("Listening to resting micro-tremor…");
            sleepExact(leadInMs);

            double buzzStartMs = (SystemClock.elapsedRealtimeNanos() - run.startNs) / 1_000_000.0;
            if (listener != null) listener.onPhase("Buzzing — measuring hand damping & flinch…");
            if (run.cancelled.get()) throw new InterruptedException();
            synchronized (sensorLock) {
                run.magBlankUntilNs = SystemClock.elapsedRealtimeNanos() + (buzzMs + 100L) * 1_000_000L;
            }
            vibrateOneShot(buzzMs);
            sleepExact(buzzMs);

            if (listener != null) listener.onPhase("Measuring ring-down decay…");
            sleepExact(postWaitMs);
            if (run.cancelled.get()) throw new InterruptedException();

            List<ImuPoint> samples;
            float peakMagDeltaUt;
            float peakMagRateUtPerSec;
            EnclaveContracts.MagClass peakMagClass;
            boolean magAnomaly;
            synchronized (sensorLock) {
                samples = new ArrayList<>(captured);
                peakMagDeltaUt = run.peakMagDeltaUt;
                peakMagRateUtPerSec = run.peakMagRateUtPerSec;
                peakMagClass = run.peakMagClass;
                magAnomaly = run.magAnomaly;
            }
            String effectiveLabel = (materialLabel != null && !materialLabel.isEmpty()) ? materialLabel : "probe";
            result = analyzeHapticProbe(samples, buzzStartMs, buzzMs, peakMagDeltaUt, magAnomaly,
                    materialLabel, peakMagClass, peakMagRateUtPerSec);
            Log.i("PulseCal", formatPulseCalJson(result, effectiveLabel));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            result = new EnclaveContracts.HapticProbeResult(
                    false, "PROBE INTERRUPTED", "Haptic probe was interrupted.",
                    buzzMs, 0, 0f, 0f, 0f, 0f, 0f, 0f, -1, 0f, false, new float[0],
                    0f, 0f, 0f, 0f, 0f, 0f, 0f, EnclaveContracts.SurfaceClass.UNKNOWN, materialLabel);
        } finally {
            releaseRun(run);
        }
        if (listener != null) listener.onComplete(result);
    }

    @Override
    public void runStrongCheck(final String nonce, final String ctx, final EnclaveContracts.StrongCheckListener listener) {
        if (!PulseCrypto.isHex32(nonce)) {
            throw new IllegalArgumentException("bad-nonce");
        }
        if (!PulseCrypto.isEmptyOrHex64(ctx)) {
            throw new IllegalArgumentException("bad-ctx");
        }
        if (listener == null) {
            throw new IllegalArgumentException("listener must not be null");
        }

        final Run run = new Run(true);
        final Run predecessor;
        synchronized (sensorLock) {
            // A Strong check preempts whatever holds the slot (probe or older check).
            predecessor = activeRun;
            if (predecessor != null) {
                predecessor.cancelled.set(true);
                predecessor.thread.interrupt();
            }
            run.thread = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (predecessor != null) joinUninterruptibly(predecessor.thread, PREEMPT_JOIN_MS);
                        if (!run.cancelled.get()) executeStrongCheck(run, nonce, ctx, listener);
                    } finally {
                        releaseRun(run);
                    }
                }
            }, "pulse-strong-check");
            activeRun = run;
            updateRegistrationLocked();
            run.thread.start();
        }
        if (predecessor != null) cancelVibration();
    }

    @Override
    public void cancelStrongCheck() {
        final Run run;
        synchronized (sensorLock) {
            run = activeRun;
            if (run == null || !run.strongCheck) return;
            run.cancelled.set(true);
            run.thread.interrupt();
        }
        cancelVibration();
        if (run.thread != Thread.currentThread()) {
            try {
                run.thread.join(500L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void startRecording(Run run, List<ImuPoint> buffer) {
        synchronized (sensorLock) {
            latestGx = 0f;
            latestGy = 0f;
            latestGz = 0f;
            latestAx = 0f;
            latestAy = 0f;
            latestAz = 0f;
            latestGyroDps = 0f;
            latestAccelMs2 = 0f;
            run.startNs = SystemClock.elapsedRealtimeNanos();
            run.peakMagDeltaUt = magCalibrated ? latestMagDeltaUt : 0f;
            run.peakMagRateUtPerSec = magCalibrated ? latestMagRateUtPerSec : 0f;
            run.peakMagClass = magCalibrated ? latestMagClass : EnclaveContracts.MagClass.CLEAN;
            run.magAnomaly = magCalibrated && latestMagAnomaly;
            run.buffer = buffer;
        }
    }

    /** Called from the run's own thread; frees the shared slot only if this run still owns it. */
    private void releaseRun(Run run) {
        // A cancel can race with vibrate(), so silence the motor again on the way out.
        if (run.cancelled.get()) cancelVibration();
        synchronized (sensorLock) {
            run.buffer = null;
            if (activeRun == run) {
                activeRun = null;
                updateRegistrationLocked();
            }
        }
    }

    private static void joinUninterruptibly(Thread t, long timeoutMs) {
        long deadline = SystemClock.elapsedRealtime() + timeoutMs;
        boolean interrupted = false;
        long remaining;
        while (t.isAlive() && (remaining = deadline - SystemClock.elapsedRealtime()) > 0) {
            try {
                t.join(remaining);
            } catch (InterruptedException e) {
                interrupted = true;
            }
        }
        if (interrupted) Thread.currentThread().interrupt();
    }

    private void executeStrongCheck(Run run, String nonce, String ctx,
                                    EnclaveContracts.StrongCheckListener listener) {
        final AtomicBoolean cancelled = run.cancelled;
        List<ImuPoint> captured = new ArrayList<>(1024);
        startRecording(run, captured);
        long startNs = run.startNs;
        long startMs = startNs / 1_000_000L;

        try {
            listener.onStarted(nonce, ctx);

            // 2500 ms baseline + random 500..900 ms jitter before first stimulus,
            // then 2 random 1500..2300 ms gaps between the 3 stimuli, plus 1000 ms tail (~8-9 s total).
            int preStimJitterMs = 500 + rng.nextInt(401);
            int[] postStimWaitMs = new int[PulseCrypto.STIMULI];
            for (int i = 0; i < PulseCrypto.STIMULI - 1; i++) {
                postStimWaitMs[i] = 1500 + rng.nextInt(801); // 1500..2300 ms
            }
            postStimWaitMs[PulseCrypto.STIMULI - 1] = STRONG_TAIL_MS;

            long nextSampleEmitMs = startMs;
            nextSampleEmitMs = streamUntil(startMs + STRONG_BASELINE_MS + preStimJitterMs, startMs, nextSampleEmitMs, listener, cancelled);
            if (cancelled.get()) return;

            // Compute resting baseline metrics before stimulus 0
            double baselineEndMs = STRONG_BASELINE_MS + preStimJitterMs - 20.0;
            List<ImuPoint> baselinePts = snapshotBetween(captured, 100.0, baselineEndMs);
            float restGyroRms = computeGyroRms(baselinePts);
            float restAccelRms = computeAccelRms(baselinePts);
            float restTiltDriftDeg = computeTiltDriftDeg(baselinePts);
            float flatnessDeg = computeFlatnessDeg(baselinePts);
            float tremorBandRms = computeTremorBandRms(baselinePts);
            boolean hasBaselineMotion = tremorBandRms >= HAND_TREMOR_BAND_MIN_DPS
                    && restGyroRms >= HAND_REST_GYRO_MIN_DPS;

            int reactions = 0;
            boolean anyFlinch = false;
            boolean anyStimModulation = false;
            List<Integer> reactionLatencies = new ArrayList<>(PulseCrypto.STIMULI);
            float buzzGyroSum = 0f;
            float buzzAccelSum = 0f;
            float postGyroSum = 0f;

            for (int i = 0; i < PulseCrypto.STIMULI; i++) {
                if (cancelled.get()) return;

                String side = rng.nextBoolean() ? "L" : "R";
                long stimElapsedMs = SystemClock.elapsedRealtime() - startMs;
                long stimNowNs = SystemClock.elapsedRealtimeNanos();
                double stimTimeMs = (stimNowNs - startNs) / 1_000_000.0;

                synchronized (sensorLock) {
                    run.magBlankUntilNs = stimNowNs + (STRONG_STIM_BUZZ_MS + 100L) * 1_000_000L;
                }
                vibrateOneShot(STRONG_STIM_BUZZ_MS);
                listener.onStimulus(i, side, stimElapsedMs);

                long windowEndClockMs = SystemClock.elapsedRealtime() + STRONG_STIM_BUZZ_MS + postStimWaitMs[i];
                int scanCursor;
                synchronized (sensorLock) {
                    scanCursor = captured.size();
                }
                boolean reactedThisStim = false;
                boolean spikeThisStim = false;
                boolean checkedCompliantFallback = false;

                while (!cancelled.get() && SystemClock.elapsedRealtime() < windowEndClockMs) {
                    long nowMs = SystemClock.elapsedRealtime();
                    if (nowMs >= nextSampleEmitMs) {
                        float accel;
                        float gyro;
                        synchronized (sensorLock) {
                            accel = latestAccelMs2;
                            gyro = latestGyroDps;
                        }
                        listener.onSample(nowMs - startMs, accel, gyro);
                        nextSampleEmitMs = nowMs + STRONG_SAMPLE_INTERVAL_MS;
                    }

                    if (!reactedThisStim) {
                        List<ImuPoint> fresh = new ArrayList<>();
                        synchronized (sensorLock) {
                            while (scanCursor < captured.size()) {
                                fresh.add(captured.get(scanCursor++));
                            }
                        }
                        for (ImuPoint pt : fresh) {
                            double dt = pt.tMs - stimTimeMs;
                            // Nothing during the buzz counts: a phone rattling on a table moves too.
                            if (dt < STRONG_STIM_BUZZ_MS + STRONG_POST_MIN_OFFSET_MS
                                    || dt > STRONG_STIM_BUZZ_MS + STRONG_POST_FLINCH_MAX_OFFSET_MS) continue;
                            boolean strongFlinch = isStrongFlinchPoint(dt, pt.gyroDps, restGyroRms);
                            boolean postBuzzResponse = isStrongPostBuzzSpike(
                                    dt, pt.gyroDps, pt.accelMs2, restGyroRms, restAccelRms, hasBaselineMotion);
                            if (strongFlinch || postBuzzResponse) {
                                int reactMs = (int) Math.round(dt);
                                reactedThisStim = true;
                                spikeThisStim = true;
                                reactions++;
                                if (strongFlinch) anyFlinch = true;
                                reactionLatencies.add(reactMs);
                                listener.onReaction(i, reactMs);
                                break;
                            }
                        }
                        if (!reactedThisStim && !checkedCompliantFallback
                                && ((SystemClock.elapsedRealtimeNanos() - startNs) / 1_000_000.0 - stimTimeMs)
                                        >= STRONG_STIM_BUZZ_MS + STRONG_POST_SPIKE_MAX_OFFSET_MS + 10.0) {
                            checkedCompliantFallback = true;
                            List<ImuPoint> stimBuzzPts = snapshotBetween(captured, stimTimeMs + 50.0, stimTimeMs + STRONG_STIM_BUZZ_MS - 30.0);
                            List<ImuPoint> stimPostPts = snapshotBetween(captured,
                                    stimTimeMs + STRONG_STIM_BUZZ_MS + STRONG_POST_MIN_OFFSET_MS,
                                    stimTimeMs + STRONG_STIM_BUZZ_MS + STRONG_POST_SPIKE_MAX_OFFSET_MS);
                            float stimBuzzGyro = computeGyroRms(stimBuzzPts);
                            float stimPostGyro = computeGyroRms(stimPostPts);
                            if (isCompliantGripReaction(hasBaselineMotion, stimBuzzGyro, stimPostGyro)) {
                                int peakMs = findPeakGyroOffsetMs(stimPostPts, stimTimeMs, STRONG_STIM_BUZZ_MS + 200);
                                reactedThisStim = true;
                                reactions++;
                                reactionLatencies.add(peakMs);
                                listener.onReaction(i, peakMs);
                            }
                        }
                    }

                    long remaining = windowEndClockMs - SystemClock.elapsedRealtime();
                    if (remaining > 0) {
                        Thread.sleep(Math.min(20L, remaining));
                    }
                }

                List<ImuPoint> stimBuzzPts = snapshotBetween(captured, stimTimeMs + 50.0, stimTimeMs + STRONG_STIM_BUZZ_MS - 30.0);
                List<ImuPoint> stimPostPts = snapshotBetween(captured,
                        stimTimeMs + STRONG_STIM_BUZZ_MS + STRONG_POST_MIN_OFFSET_MS,
                        stimTimeMs + STRONG_STIM_BUZZ_MS + STRONG_POST_SPIKE_MAX_OFFSET_MS);
                float stimBuzzGyroFinal = computeGyroRms(stimBuzzPts);
                float stimPostGyroFinal = computeGyroRms(stimPostPts);
                buzzGyroSum += stimBuzzGyroFinal;
                buzzAccelSum += computeAccelRms(stimBuzzPts);
                postGyroSum += stimPostGyroFinal;
                if (hasStimModulation(spikeThisStim, restGyroRms, stimBuzzGyroFinal, stimPostGyroFinal)) {
                    anyStimModulation = true;
                }
            }

            if (cancelled.get()) return;

            float avgBuzzGyroRms = buzzGyroSum / PulseCrypto.STIMULI;
            float avgBuzzAccelRms = buzzAccelSum / PulseCrypto.STIMULI;
            float avgPostGyroRms = postGyroSum / PulseCrypto.STIMULI;

            boolean magAnomaly;
            boolean magChecked;
            float peakMagDeltaUt;
            float peakMagRateUtPerSec;
            EnclaveContracts.MagClass peakMagClass;
            synchronized (sensorLock) {
                magAnomaly = run.magAnomaly;
                magChecked = hasMagnetometer() && run.magChecked;
                peakMagDeltaUt = run.peakMagDeltaUt;
                peakMagRateUtPerSec = run.peakMagRateUtPerSec;
                peakMagClass = run.peakMagClass;
            }

            StrongAxisEval eval = evaluateStrongAxes(
                    restGyroRms, restTiltDriftDeg, flatnessDeg, tremorBandRms,
                    reactions, anyFlinch, magAnomaly, peakMagClass, avgBuzzGyroRms, anyStimModulation);
            String cardioAxis = eval.cardioAxis;
            String reflexAxis = eval.reflexAxis;
            String physicalAxis = eval.physicalAxis;
            boolean stimulusLocked = eval.stimulusLocked;
            boolean pass = eval.pass;
            int score = eval.score;
            boolean activeCircuitEm = peakMagClass == EnclaveContracts.MagClass.DYNAMIC_METAL;
            boolean passiveMetalDc = peakMagClass == EnclaveContracts.MagClass.STATIC_METAL;

            String reflexNote = reactions >= 2
                    ? String.format(Locale.US, "%d/%d stimulus-locked hand responses (%s ms)", reactions, PulseCrypto.STIMULI, reactionLatencies.toString())
                    : String.format(Locale.US, "Only %d/%d stimulus responses in %d-%d ms post-buzz window",
                            reactions, PulseCrypto.STIMULI,
                            STRONG_STIM_BUZZ_MS + (int) STRONG_POST_MIN_OFFSET_MS,
                            STRONG_STIM_BUZZ_MS + (int) STRONG_POST_FLINCH_MAX_OFFSET_MS);
            String physicalNote;
            if (activeCircuitEm) {
                physicalNote = String.format(Locale.US, "Active motor / EM field detected (peak %.1f µT/s, Δ%.1f µT)",
                        peakMagRateUtPerSec, peakMagDeltaUt);
            } else if (!eval.isHand && magAnomaly) {
                physicalNote = String.format(Locale.US, "Metal surface detected (peak Δ%.1f µT) with no living tremor (rest %.2f°/s, drift %.2f°)",
                        peakMagDeltaUt, restGyroRms, restTiltDriftDeg);
            } else if (!eval.isHand && avgBuzzGyroRms < SOFT_FABRIC_BUZZ_GYRO_MAX_DPS && avgBuzzAccelRms < SOFT_FABRIC_BUZZ_MAX_MS2) {
                physicalNote = String.format(Locale.US, "Soft surface / fabric detected (buzzGyro %.2f°/s, rest %.2f°/s, no living tremor)%s",
                        avgBuzzGyroRms, restGyroRms, magChecked ? "" : ", mag unavailable");
            } else if (!eval.isHand) {
                physicalNote = String.format(Locale.US, "Rigid surface detected (rest %.2f°/s, buzzGyro %.2f°/s, tilt %.0f°)%s",
                        restGyroRms, avgBuzzGyroRms, flatnessDeg, magChecked ? "" : ", mag unavailable");
            } else if (passiveMetalDc) {
                physicalNote = String.format(Locale.US, "Live hand tremor (%.2f°/s, drift %.2f°, tilt %.0f°), passive metal nearby (Δ%.1f µT)",
                        restGyroRms, restTiltDriftDeg, flatnessDeg, peakMagDeltaUt);
            } else {
                physicalNote = String.format(Locale.US, "Live hand tremor (%.2f°/s, drift %.2f°, tilt %.0f°), %s",
                        restGyroRms, restTiltDriftDeg, flatnessDeg, magChecked ? "mag clean" : "mag unavailable");
            }

            Log.i("PulseStrong", String.format(Locale.US,
                    "{\"pass\":%b,\"score\":%d,\"reactions\":%d,\"latencies\":%s,\"restGyro\":%.2f,\"restAccel\":%.3f,"
                            + "\"tremor\":%.2f,\"tiltDrift\":%.2f,\"flatDeg\":%.1f,\"avgBuzzGyro\":%.2f,\"avgPostGyro\":%.2f,"
                            + "\"magDelta\":%.1f,\"magRate\":%.1f,\"magClass\":\"%s\",\"reflex\":\"%s\",\"physical\":\"%s\"}",
                    pass, score, reactions, reactionLatencies.toString(),
                    finiteOrZero(restGyroRms), finiteOrZero(restAccelRms),
                    finiteOrZero(tremorBandRms), finiteOrZero(restTiltDriftDeg), finiteOrZero(flatnessDeg),
                    finiteOrZero(avgBuzzGyroRms), finiteOrZero(avgPostGyroRms),
                    finiteOrZero(peakMagDeltaUt), finiteOrZero(peakMagRateUtPerSec),
                    peakMagClass != null ? peakMagClass.name() : "CLEAN",
                    reflexAxis, physicalAxis));

            if (cancelled.get()) return;
            listener.onAxes(cardioAxis, reflexAxis, physicalAxis, stimulusLocked, reflexNote, physicalNote);
            String sig = PulseCrypto.signVerdict(deviceKey, nonce, ctx, DEVICE_ID, pass, score);
            if (cancelled.get()) return;
            listener.onVerdict(new EnclaveContracts.StrongVerdict(
                    nonce, ctx, DEVICE_ID, pass, score, reactions,
                    cardioAxis, reflexAxis, physicalAxis, stimulusLocked,
                    reflexNote, physicalNote, sig));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private long streamUntil(long targetClockMs, long startMs, long nextEmitMs,
                             EnclaveContracts.StrongCheckListener listener,
                             AtomicBoolean cancelled) throws InterruptedException {
        while (!cancelled.get() && SystemClock.elapsedRealtime() < targetClockMs) {
            long nowMs = SystemClock.elapsedRealtime();
            if (nowMs >= nextEmitMs) {
                float accel;
                float gyro;
                synchronized (sensorLock) {
                    accel = latestAccelMs2;
                    gyro = latestGyroDps;
                }
                listener.onSample(nowMs - startMs, accel, gyro);
                nextEmitMs = nowMs + STRONG_SAMPLE_INTERVAL_MS;
            }
            long remaining = targetClockMs - SystemClock.elapsedRealtime();
            if (remaining > 0) {
                Thread.sleep(Math.min(20L, remaining));
            }
        }
        return nextEmitMs;
    }

    private List<ImuPoint> snapshotBetween(List<ImuPoint> buf, double minMs, double maxMs) {
        List<ImuPoint> out = new ArrayList<>();
        synchronized (sensorLock) {
            for (ImuPoint p : buf) {
                if (p.tMs >= minMs && p.tMs <= maxMs) {
                    out.add(p);
                }
            }
        }
        return out;
    }

    private static void sleepExact(long durationMs) throws InterruptedException {
        long deadline = SystemClock.elapsedRealtime() + durationMs;
        while (true) {
            long remaining = deadline - SystemClock.elapsedRealtime();
            if (remaining <= 0) return;
            Thread.sleep(remaining);
        }
    }

    private void vibrateOneShot(int durationMs) {
        if (vibrator == null || !vibrator.hasVibrator() || durationMs <= 0) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE));
        } else {
            @SuppressWarnings("deprecation")
            Runnable legacy = new Runnable() {
                @Override public void run() { vibrator.vibrate(durationMs); }
            };
            legacy.run();
        }
    }

    private void cancelVibration() {
        if (vibrator != null) {
            try {
                vibrator.cancel();
            } catch (Exception ignored) {}
        }
    }

    private void updateRegistrationLocked() {
        boolean shouldRun = liveRequested || activeRun != null;
        boolean wantFastest = activeRun != null;

        if (!shouldRun) {
            if (sensorsRegistered) {
                if (sensorManager != null) {
                    sensorManager.unregisterListener(sensorEventListener);
                }
                sensorsRegistered = false;
                registeredFastest = false;
                if (sensorThread != null) {
                    sensorThread.quitSafely();
                    sensorThread = null;
                    sensorHandler = null;
                }
            }
            return;
        }

        if (sensorManager == null) return;
        if (sensorsRegistered && registeredFastest != wantFastest) {
            sensorManager.unregisterListener(sensorEventListener);
            sensorsRegistered = false;
        }
        if (!sensorsRegistered) {
            if (sensorThread == null) {
                sensorThread = new HandlerThread("pulse-sensor-thread");
                sensorThread.start();
                sensorHandler = new Handler(sensorThread.getLooper());
            }
            int imuDelay = wantFastest ? SensorManager.SENSOR_DELAY_FASTEST : SensorManager.SENSOR_DELAY_GAME;
            if (magSensor != null) {
                sensorManager.registerListener(sensorEventListener, magSensor, SensorManager.SENSOR_DELAY_GAME, sensorHandler);
            }
            if (gyroSensor != null) {
                sensorManager.registerListener(sensorEventListener, gyroSensor, imuDelay, sensorHandler);
            }
            if (wantFastest) {
                if (linAccelSensor != null) {
                    sensorManager.registerListener(sensorEventListener, linAccelSensor, imuDelay, sensorHandler);
                }
                if (rawAccelSensor != null) {
                    gravityInitialized = false;
                    prevRawAccelNs = 0L;
                    sensorManager.registerListener(sensorEventListener, rawAccelSensor, imuDelay, sensorHandler);
                }
            } else {
                if (linAccelSensor != null) {
                    sensorManager.registerListener(sensorEventListener, linAccelSensor, imuDelay, sensorHandler);
                } else if (rawAccelSensor != null) {
                    gravityInitialized = false;
                    prevRawAccelNs = 0L;
                    sensorManager.registerListener(sensorEventListener, rawAccelSensor, imuDelay, sensorHandler);
                }
            }
            sensorsRegistered = true;
            registeredFastest = wantFastest;
        }
    }

    private final SensorEventListener sensorEventListener = new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent event) {
            if (event == null || event.values == null || event.values.length < 3) return;
            long tsNs = event.timestamp > 0 ? event.timestamp : SystemClock.elapsedRealtimeNanos();
            int type = event.sensor.getType();

            if (type == Sensor.TYPE_MAGNETIC_FIELD) {
                handleMagnetometer(event.values[0], event.values[1], event.values[2], tsNs);
            } else if (type == Sensor.TYPE_GYROSCOPE) {
                float gx = event.values[0] * RAD_TO_DEG;
                float gy = event.values[1] * RAD_TO_DEG;
                float gz = event.values[2] * RAD_TO_DEG;
                handleGyroUpdate(gx, gy, gz, tsNs);
            } else if (type == Sensor.TYPE_LINEAR_ACCELERATION) {
                handleAccelUpdate(event.values[0], event.values[1], event.values[2], tsNs);
            } else if (type == Sensor.TYPE_ACCELEROMETER) {
                handleRawAccel(event.values[0], event.values[1], event.values[2], tsNs);
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    };

    private void handleRawAccel(float rx, float ry, float rz, long tsNs) {
        long emitElapsedMs = -1L;
        float emitGyro = 0f;
        float emitAccel = 0f;

        synchronized (sensorLock) {
            if (!gravityInitialized) {
                gravity[0] = rx;
                gravity[1] = ry;
                gravity[2] = rz;
                gravityInitialized = true;
                prevRawAccelNs = tsNs;
                if (linAccelSensor == null) {
                    latestAx = 0f;
                    latestAy = 0f;
                    latestAz = 0f;
                    latestAccelMs2 = 0f;
                    if (gyroSensor == null) appendImuPointLocked(tsNs);
                }
            } else {
                float dt = (tsNs > prevRawAccelNs) ? (tsNs - prevRawAccelNs) / 1_000_000_000.0f : 0.02f;
                if (dt <= 0f || dt > 0.5f) dt = 0.02f;
                prevRawAccelNs = tsNs;
                float tau = 0.15f;
                float alpha = tau / (tau + dt);
                gravity[0] = alpha * gravity[0] + (1.0f - alpha) * rx;
                gravity[1] = alpha * gravity[1] + (1.0f - alpha) * ry;
                gravity[2] = alpha * gravity[2] + (1.0f - alpha) * rz;
                if (linAccelSensor == null) {
                    float lx = rx - gravity[0];
                    float ly = ry - gravity[1];
                    float lz = rz - gravity[2];
                    latestAx = lx;
                    latestAy = ly;
                    latestAz = lz;
                    latestAccelMs2 = (float) Math.sqrt((double) lx * lx + (double) ly * ly + (double) lz * lz);
                    if (gyroSensor == null) appendImuPointLocked(tsNs);
                }
            }

            if (linAccelSensor == null && liveRequested) {
                long nowMs = SystemClock.elapsedRealtime();
                if ((nowMs - lastImuEmitMs) >= IMU_EMIT_INTERVAL_MS) {
                    lastImuEmitMs = nowMs;
                    emitElapsedMs = Math.max(0L, nowMs - liveStartMs);
                    emitGyro = latestGyroDps;
                    emitAccel = latestAccelMs2;
                }
            }
        }

        EnclaveContracts.TelemetryListener tl = this.telemetryListener;
        if (emitElapsedMs >= 0L && tl != null) {
            tl.onImuSample(emitElapsedMs, emitGyro, emitAccel);
        }
    }

    private void handleMagnetometer(float x, float y, float z, long tsNs) {
        EnclaveContracts.MagSnapshot snapToEmit = null;
        synchronized (sensorLock) {
            float magUt = (float) Math.sqrt(x * x + y * y + z * z);
            magSampleCount++;

            if (prevMagTimeNs > 0L && tsNs > prevMagTimeNs) {
                float dt = (tsNs - prevMagTimeNs) / 1_000_000_000.0f;
                if (dt > 1e-4f && dt < 2.0f) {
                    float instRate = Math.abs(magUt - prevMagUt) / dt;
                    emaMagRateUtPerSec = (magSampleCount <= 2)
                            ? instRate
                            : (MAG_RATE_EMA_ALPHA * instRate + (1.0f - MAG_RATE_EMA_ALPHA) * emaMagRateUtPerSec);
                }
            }
            prevMagUt = magUt;
            prevMagTimeNs = tsNs;

            if (!magCalibrated) {
                magCalSum += magUt;
                magBaselineUt = magCalSum / magSampleCount;
                if (magSampleCount >= MAG_CALIBRATION_SAMPLES) {
                    magCalibrated = true;
                    // Out-of-range baselines (< MAG_EARTH_MIN_UT or > MAG_EARTH_MAX_UT) are still accepted for
                    // calibration; classifyMagnetometer flags the absolute field itself as STATIC_METAL.
                }
            }

            float deltaUt = Math.abs(magUt - magBaselineUt);
            EnclaveContracts.MagClass classification = classifyMagnetometer(deltaUt, magUt, emaMagRateUtPerSec);
            latestMagDeltaUt = deltaUt;
            latestMagRateUtPerSec = emaMagRateUtPerSec;
            latestMagClass = classification;
            latestMagAnomaly = (classification != EnclaveContracts.MagClass.CLEAN);

            Run run = activeRun;
            if (run != null && run.buffer != null && magCalibrated) {
                run.magChecked = true;
                // Blank our own vibrator coil's EM spike so it never triggers a false DYNAMIC_METAL near a laptop.
                boolean selfMotorBlank = tsNs <= run.magBlankUntilNs;
                if (!selfMotorBlank) {
                    if (deltaUt > run.peakMagDeltaUt) {
                        run.peakMagDeltaUt = deltaUt;
                    }
                    if (emaMagRateUtPerSec > run.peakMagRateUtPerSec) {
                        run.peakMagRateUtPerSec = emaMagRateUtPerSec;
                    }
                    if (classification.ordinal() > run.peakMagClass.ordinal()) {
                        run.peakMagClass = classification;
                    }
                    if (latestMagAnomaly) {
                        run.magAnomaly = true;
                    }
                }
            }

            long nowMs = SystemClock.elapsedRealtime();
            if (magSampleCount == 1 || magSampleCount == MAG_CALIBRATION_SAMPLES
                    || (nowMs - lastMagEmitMs) >= MAG_EMIT_INTERVAL_MS) {
                lastMagEmitMs = nowMs;
                snapToEmit = new EnclaveContracts.MagSnapshot(
                        x, y, z, magUt, magBaselineUt, magCalibrated,
                        deltaUt, emaMagRateUtPerSec, classification, magSampleCount);
            }
        }

        EnclaveContracts.TelemetryListener tl = this.telemetryListener;
        if (snapToEmit != null && tl != null) {
            tl.onMagnetometer(snapToEmit);
        }
    }

    private void appendImuPointLocked(long tsNs) {
        Run run = activeRun;
        if (run != null && run.buffer != null) {
            long effectiveNs = tsNs > 0L ? tsNs : SystemClock.elapsedRealtimeNanos();
            double tMs = Math.max(0.0, (effectiveNs - run.startNs) / 1_000_000.0);
            float gravX = gravityInitialized ? gravity[0] : 0f;
            float gravY = gravityInitialized ? gravity[1] : 0f;
            float gravZ = gravityInitialized ? gravity[2] : 0f;
            run.buffer.add(new ImuPoint(
                    tMs,
                    latestAx, latestAy, latestAz,
                    latestGx, latestGy, latestGz,
                    gravX, gravY, gravZ));
        }
    }

    private void handleGyroUpdate(float gx, float gy, float gz, long tsNs) {
        long emitElapsedMs = -1L;
        float emitGyro = 0f;
        float emitAccel = 0f;

        synchronized (sensorLock) {
            latestGx = gx;
            latestGy = gy;
            latestGz = gz;
            latestGyroDps = (float) Math.sqrt((double) gx * gx + (double) gy * gy + (double) gz * gz);
            appendImuPointLocked(tsNs);

            if (liveRequested) {
                long nowMs = SystemClock.elapsedRealtime();
                if ((nowMs - lastImuEmitMs) >= IMU_EMIT_INTERVAL_MS) {
                    lastImuEmitMs = nowMs;
                    emitElapsedMs = Math.max(0L, nowMs - liveStartMs);
                    emitGyro = latestGyroDps;
                    emitAccel = latestAccelMs2;
                }
            }
        }

        EnclaveContracts.TelemetryListener tl = this.telemetryListener;
        if (emitElapsedMs >= 0L && tl != null) {
            tl.onImuSample(emitElapsedMs, emitGyro, emitAccel);
        }
    }

    private void handleAccelUpdate(float ax, float ay, float az, long tsNs) {
        long emitElapsedMs = -1L;
        float emitGyro = 0f;
        float emitAccel = 0f;

        synchronized (sensorLock) {
            latestAx = ax;
            latestAy = ay;
            latestAz = az;
            latestAccelMs2 = (float) Math.sqrt((double) ax * ax + (double) ay * ay + (double) az * az);
            // Gyro-driven append only (one buffer point per fresh gyro sample); accel-driven fallback when no gyro.
            if (gyroSensor == null) appendImuPointLocked(tsNs);

            if (liveRequested) {
                long nowMs = SystemClock.elapsedRealtime();
                if ((nowMs - lastImuEmitMs) >= IMU_EMIT_INTERVAL_MS) {
                    lastImuEmitMs = nowMs;
                    emitElapsedMs = Math.max(0L, nowMs - liveStartMs);
                    emitGyro = latestGyroDps;
                    emitAccel = latestAccelMs2;
                }
            }
        }

        EnclaveContracts.TelemetryListener tl = this.telemetryListener;
        if (emitElapsedMs >= 0L && tl != null) {
            tl.onImuSample(emitElapsedMs, emitGyro, emitAccel);
        }
    }

    static EnclaveContracts.MagClass classifyMagnetometer(float deltaUt, float magUt, float rateUtPerSec) {
        if (deltaUt < MAG_DELTA_THRESHOLD_UT && magUt < MAG_ABS_THRESHOLD_UT
                && !(magUt < MAG_EARTH_MIN_UT)) {
            return EnclaveContracts.MagClass.CLEAN;
        }
        return (rateUtPerSec < MAG_RATE_DYNAMIC_UT_S)
                ? EnclaveContracts.MagClass.STATIC_METAL
                : EnclaveContracts.MagClass.DYNAMIC_METAL;
    }

    static float computeGyroRms(List<ImuPoint> pts) {
        if (pts == null || pts.isEmpty()) return 0f;
        double sum = 0.0;
        for (ImuPoint p : pts) sum += (double) p.gyroDps * p.gyroDps;
        return (float) Math.sqrt(sum / pts.size());
    }

    static float computeAccelRms(List<ImuPoint> pts) {
        if (pts == null || pts.isEmpty()) return 0f;
        double sum = 0.0;
        for (ImuPoint p : pts) sum += (double) p.accelMs2 * p.accelMs2;
        return (float) Math.sqrt(sum / pts.size());
    }

    /**
     * Max 3D mean-removed integrated angular excursion during rest (degrees).
     * Removing the rest-window mean strips constant sensor bias (so a dead table with 0.1 deg/s bias
     * integrates to ~0 deg), while non-constant human postural wander still accumulates.
     */
    static float computeTiltDriftDeg(List<ImuPoint> rest) {
        if (rest == null || rest.size() < 2) return 0f;
        double sumGx = 0.0;
        double sumGy = 0.0;
        double sumGz = 0.0;
        for (ImuPoint p : rest) {
            sumGx += p.gx;
            sumGy += p.gy;
            sumGz += p.gz;
        }
        double meanGx = sumGx / rest.size();
        double meanGy = sumGy / rest.size();
        double meanGz = sumGz / rest.size();

        double thetaX = 0.0;
        double thetaY = 0.0;
        double thetaZ = 0.0;
        double maxExcursion = 0.0;
        for (int i = 1; i < rest.size(); i++) {
            ImuPoint prev = rest.get(i - 1);
            ImuPoint curr = rest.get(i);
            double dtSec = (curr.tMs - prev.tMs) / 1000.0;
            if (dtSec <= 0.0 || dtSec > 1.0) continue;
            thetaX += 0.5 * ((prev.gx - meanGx) + (curr.gx - meanGx)) * dtSec;
            thetaY += 0.5 * ((prev.gy - meanGy) + (curr.gy - meanGy)) * dtSec;
            thetaZ += 0.5 * ((prev.gz - meanGz) + (curr.gz - meanGz)) * dtSec;
            double exc = Math.sqrt(thetaX * thetaX + thetaY * thetaY + thetaZ * thetaZ);
            if (exc > maxExcursion) {
                maxExcursion = exc;
            }
        }
        return (float) maxExcursion;
    }

    /**
     * Angle from horizontal (0 deg = flat, 15..85 deg = naturally held) computed from average rest gravity.
     */
    static float computeFlatnessDeg(List<ImuPoint> rest) {
        if (rest == null || rest.isEmpty()) return 0f;
        double sumX = 0.0;
        double sumY = 0.0;
        double sumZ = 0.0;
        int count = 0;
        for (ImuPoint p : rest) {
            double g2 = (double) p.gravX * p.gravX + (double) p.gravY * p.gravY + (double) p.gravZ * p.gravZ;
            if (g2 >= 1.0) {
                sumX += p.gravX;
                sumY += p.gravY;
                sumZ += p.gravZ;
                count++;
            }
        }
        if (count == 0) return 0f;
        double mx = sumX / count;
        double my = sumY / count;
        double mz = sumZ / count;
        double norm = Math.sqrt(mx * mx + my * my + mz * mz);
        if (norm < 1.0) return 0f;
        double cosTilt = Math.abs(mz) / norm;
        if (cosTilt > 1.0) cosTilt = 1.0;
        if (cosTilt < 0.0) cosTilt = 0.0;
        return (float) (Math.acos(cosTilt) * RAD_TO_DEG);
    }

    /**
     * High-pass gyro RMS (~4 Hz cutoff) during rest, isolating 5-18 Hz physiological tremor from slow tilt.
     */
    static float computeTremorBandRms(List<ImuPoint> rest) {
        if (rest == null || rest.size() < 2) return 0f;
        double tau = 1.0 / (2.0 * Math.PI * TREMOR_HP_CUTOFF_HZ);
        ImuPoint first = rest.get(0);
        double lpX = first.gx;
        double lpY = first.gy;
        double lpZ = first.gz;
        double sumSq = 0.0;
        int count = 0;
        for (int i = 1; i < rest.size(); i++) {
            ImuPoint prev = rest.get(i - 1);
            ImuPoint curr = rest.get(i);
            double dt = (curr.tMs - prev.tMs) / 1000.0;
            if (dt < 0.0) continue;
            if (dt > 1.0) dt = 0.02;
            double alpha = tau / (tau + dt);
            lpX = alpha * lpX + (1.0 - alpha) * curr.gx;
            lpY = alpha * lpY + (1.0 - alpha) * curr.gy;
            lpZ = alpha * lpZ + (1.0 - alpha) * curr.gz;
            double hpX = curr.gx - lpX;
            double hpY = curr.gy - lpY;
            double hpZ = curr.gz - lpZ;
            sumSq += hpX * hpX + hpY * hpY + hpZ * hpZ;
            count++;
        }
        return count > 0 ? (float) Math.sqrt(sumSq / count) : 0f;
    }

    /**
     * Share of buzz linear acceleration along screen-normal Z axis (0..1).
     */
    static float computeZChatterRatio(List<ImuPoint> buzz) {
        if (buzz == null || buzz.isEmpty()) return 0f;
        double sumAz2 = 0.0;
        double sumTot2 = 0.0;
        for (ImuPoint p : buzz) {
            sumAz2 += (double) p.az * p.az;
            sumTot2 += (double) p.ax * p.ax + (double) p.ay * p.ay + (double) p.az * p.az;
        }
        double rmsAz = Math.sqrt(sumAz2 / buzz.size());
        double rmsTot = Math.sqrt(sumTot2 / buzz.size());
        float ratio = (float) (rmsAz / Math.max(rmsTot, 1e-4));
        if (ratio < 0f) return 0f;
        return Math.min(1f, ratio);
    }

    static float computeRms(float[] values) {
        if (values == null || values.length == 0) return 0f;
        double sum = 0.0;
        for (float v : values) sum += (double) v * v;
        return (float) Math.sqrt(sum / values.length);
    }

    static float computeDampingRatio(float buzzRms, float ringDownRms) {
        return buzzRms > 0.01f ? (ringDownRms / buzzRms) : 0f;
    }

    static int findPostBuzzFlinchMs(double[] tFromBuzzStartMs, float[] gyroDps, int buzzMs, float restGyroRms) {
        if (tFromBuzzStartMs == null || gyroDps == null) return -1;
        int n = Math.min(tFromBuzzStartMs.length, gyroDps.length);
        float threshold = Math.max(FLINCH_MIN_GYRO_DPS, restGyroRms * FLINCH_GYRO_MULT);
        double winStart = buzzMs + 40.0;
        double winEnd = buzzMs + 520.0;
        for (int i = 0; i < n; i++) {
            double dt = tFromBuzzStartMs[i];
            if (dt >= winStart && dt <= winEnd && gyroDps[i] >= threshold) {
                return (int) Math.round(dt);
            }
        }
        return -1;
    }

    static float[] buildCenteredWave(float[] accelSeries, int maxPoints) {
        if (accelSeries == null || accelSeries.length == 0 || maxPoints <= 0) return new float[0];
        double sum = 0.0;
        for (float v : accelSeries) sum += v;
        float mean = (float) (sum / accelSeries.length);

        int n = accelSeries.length;
        if (n <= maxPoints) {
            float[] out = new float[n];
            for (int i = 0; i < n; i++) out[i] = accelSeries[i] - mean;
            return out;
        }

        float[] out = new float[maxPoints];
        for (int i = 0; i < maxPoints; i++) {
            int start = (int) ((long) i * n / maxPoints);
            int end = (int) ((long) (i + 1) * n / maxPoints);
            if (end <= start) end = start + 1;
            float best = accelSeries[start] - mean;
            float bestAbs = Math.abs(best);
            for (int j = start + 1; j < end && j < n; j++) {
                float c = accelSeries[j] - mean;
                float a = Math.abs(c);
                if (a > bestAbs) {
                    bestAbs = a;
                    best = c;
                }
            }
            out[i] = best;
        }
        return out;
    }

    static int computeStrongScore(boolean pass, int reactions, boolean isHand, boolean magAnomaly) {
        if (pass) {
            int s = 65 + Math.min(3, reactions) * 10 + (isHand ? 5 : 0);
            return Math.max(70, Math.min(100, s));
        }
        int s = Math.min(3, reactions) * 15 + (isHand ? 15 : 0) - (magAnomaly ? 25 : 0);
        return Math.max(0, Math.min(59, s));
    }

    static final class StrongAxisEval {
        final boolean isHand;
        final String cardioAxis;
        final String reflexAxis;
        final String physicalAxis;
        final boolean stimulusLocked;
        final boolean pass;
        final int score;

        StrongAxisEval(boolean isHand, String cardioAxis, String reflexAxis, String physicalAxis,
                       boolean stimulusLocked, boolean pass, int score) {
            this.isHand = isHand;
            this.cardioAxis = cardioAxis;
            this.reflexAxis = reflexAxis;
            this.physicalAxis = physicalAxis;
            this.stimulusLocked = stimulusLocked;
            this.pass = pass;
            this.score = score;
        }
    }

    static boolean isStrongFlinchPoint(double dtMs, float gyroDps, float restGyroRms) {
        if (dtMs < STRONG_STIM_BUZZ_MS + 40.0 || dtMs > STRONG_STIM_BUZZ_MS + STRONG_POST_FLINCH_MAX_OFFSET_MS) return false;
        float cappedRest = Math.min(restGyroRms, 3.5f);
        return gyroDps >= Math.max(FLINCH_MIN_GYRO_DPS, cappedRest * FLINCH_GYRO_MULT);
    }

    static boolean isStrongPostBuzzSpike(double dtMs, float gyroDps, float accelMs2,
                                         float restGyroRms, float restAccelRms,
                                         boolean hasBaselineMotion) {
        if (dtMs < STRONG_STIM_BUZZ_MS + STRONG_POST_MIN_OFFSET_MS
                || dtMs > STRONG_STIM_BUZZ_MS + STRONG_POST_SPIKE_MAX_OFFSET_MS) return false;
        float cappedGyro = Math.min(restGyroRms, 2.5f);
        float cappedAccel = Math.min(restAccelRms, 0.22f);
        if (gyroDps >= Math.max(2.4f, cappedGyro * 1.8f)) return true;
        if (!hasBaselineMotion) return false;
        return gyroDps >= Math.max(1.8f, cappedGyro * 1.35f)
                || accelMs2 >= Math.max(0.24f, cappedAccel * 2.2f);
    }

    /**
     * True when a stimulus produced ANY difference from the resting baseline: a spike/flinch, a post-buzz rise,
     * or buzz-coupling modulation. A constant-amplitude mechanical shaker never satisfies this.
     */
    static boolean hasStimModulation(boolean spikeOrFlinch, float restGyroRms,
                                     float stimBuzzGyroRms, float stimPostGyroRms) {
        return spikeOrFlinch
                || stimPostGyroRms >= restGyroRms * 1.12f
                || stimBuzzGyroRms >= restGyroRms * 1.25f
                || Math.abs(stimBuzzGyroRms - restGyroRms) >= 0.45f;
    }

    static boolean isCompliantGripReaction(boolean hasBaselineMotion, float stimBuzzGyroRms, float stimPostGyroRms) {
        return hasBaselineMotion
                && stimBuzzGyroRms >= HAND_BUZZ_GYRO_MIN_DPS
                && stimPostGyroRms >= POST_BUZZ_REFLEX_GYRO_MIN_DPS;
    }

    static int findPeakGyroOffsetMs(List<ImuPoint> postPts, double stimTimeMs, int fallbackMs) {
        if (postPts == null || postPts.isEmpty()) return fallbackMs;
        float bestGyro = -1f;
        int bestMs = fallbackMs;
        for (ImuPoint p : postPts) {
            if (p.gyroDps > bestGyro) {
                bestGyro = p.gyroDps;
                bestMs = (int) Math.round(p.tMs - stimTimeMs);
            }
        }
        return bestMs;
    }

    static StrongAxisEval evaluateStrongAxes(
            float restGyroRms, float restTiltDriftDeg, float flatnessDeg, float tremorBandRms,
            int reactions, boolean anyFlinch, boolean magAnomaly) {
        return evaluateStrongAxes(restGyroRms, restTiltDriftDeg, flatnessDeg, tremorBandRms,
                reactions, anyFlinch, magAnomaly,
                magAnomaly ? EnclaveContracts.MagClass.DYNAMIC_METAL : EnclaveContracts.MagClass.CLEAN,
                0f);
    }

    static StrongAxisEval evaluateStrongAxes(
            float restGyroRms, float restTiltDriftDeg, float flatnessDeg, float tremorBandRms,
            int reactions, boolean anyFlinch, boolean magAnomaly,
            EnclaveContracts.MagClass peakMagClass, float avgBuzzGyroRms) {
        return evaluateStrongAxes(restGyroRms, restTiltDriftDeg, flatnessDeg, tremorBandRms,
                reactions, anyFlinch, magAnomaly, peakMagClass, avgBuzzGyroRms, true);
    }

    static StrongAxisEval evaluateStrongAxes(
            float restGyroRms, float restTiltDriftDeg, float flatnessDeg, float tremorBandRms,
            int reactions, boolean anyFlinch, boolean magAnomaly,
            EnclaveContracts.MagClass peakMagClass, float avgBuzzGyroRms, boolean anyStimModulation) {
        EnclaveContracts.MagClass safeMagClass = peakMagClass != null
                ? peakMagClass
                : (magAnomaly ? EnclaveContracts.MagClass.DYNAMIC_METAL : EnclaveContracts.MagClass.CLEAN);
        boolean activeCircuitEm = safeMagClass == EnclaveContracts.MagClass.DYNAMIC_METAL;

        boolean hasHumanTremor = tremorBandRms >= HAND_TREMOR_BAND_MIN_DPS
                && restGyroRms >= HAND_REST_GYRO_MIN_DPS;
        boolean hasBuzzCompliance = avgBuzzGyroRms >= HAND_BUZZ_GYRO_MIN_DPS;
        boolean hasLivingGripCue = restTiltDriftDeg >= HAND_TILT_DRIFT_MIN_DEG
                || restGyroRms >= HAND_STRONG_GYRO_DPS
                || hasBuzzCompliance
                || anyFlinch;
        boolean heldPosture = flatnessDeg >= HAND_FLATNESS_MIN_DEG;
        boolean isHand = hasHumanTremor && hasLivingGripCue
                && (heldPosture || hasBuzzCompliance || anyFlinch || restGyroRms >= HAND_STRONG_GYRO_DPS);
        String cardioAxis = "na";
        String reflexAxis = (reactions >= 2 && anyStimModulation) ? "pass" : "fail";
        String physicalAxis = (isHand && !activeCircuitEm) ? "pass" : "fail";
        boolean stimulusLocked = reactions >= 1 && anyStimModulation;
        boolean pass = "pass".equals(reflexAxis) && "pass".equals(physicalAxis);
        int score = computeStrongScore(pass, reactions, isHand, activeCircuitEm);
        return new StrongAxisEval(isHand, cardioAxis, reflexAxis, physicalAxis, stimulusLocked, pass, score);
    }

    static EnclaveContracts.HapticProbeResult analyzeHapticProbe(
            List<ImuPoint> samples, double buzzStartMs, int buzzMs,
            float peakMagDeltaUt, boolean magAnomaly) {
        return analyzeHapticProbe(samples, buzzStartMs, buzzMs, peakMagDeltaUt, magAnomaly, "");
    }

    static EnclaveContracts.HapticProbeResult analyzeHapticProbe(
            List<ImuPoint> samples, double buzzStartMs, int buzzMs,
            float peakMagDeltaUt, boolean magAnomaly, String materialLabel) {
        return analyzeHapticProbe(samples, buzzStartMs, buzzMs, peakMagDeltaUt, magAnomaly, materialLabel,
                magAnomaly ? EnclaveContracts.MagClass.STATIC_METAL : EnclaveContracts.MagClass.CLEAN, 0f);
    }

    static EnclaveContracts.HapticProbeResult analyzeHapticProbe(
            List<ImuPoint> samples, double buzzStartMs, int buzzMs,
            float peakMagDeltaUt, boolean magAnomaly, String materialLabel,
            EnclaveContracts.MagClass peakMagClass, float peakMagRateUtPerSec) {
        String safeLabel = materialLabel != null ? materialLabel : "";
        EnclaveContracts.MagClass safeMagClass = peakMagClass != null
                ? peakMagClass
                : (magAnomaly ? EnclaveContracts.MagClass.STATIC_METAL : EnclaveContracts.MagClass.CLEAN);
        if (samples == null || samples.size() < 10) {
            int count = samples == null ? 0 : samples.size();
            return new EnclaveContracts.HapticProbeResult(
                    false,
                    "NO IMU SAMPLES",
                    "Device delivered insufficient IMU samples (" + count + ").",
                    buzzMs, count, 0f, 0f, 0f, 0f, 0f, 0f, -1,
                    peakMagDeltaUt, magAnomaly, new float[0],
                    0f, 0f, 0f, 0f, 0f, 0f, 0f,
                    EnclaveContracts.SurfaceClass.UNKNOWN, safeLabel,
                    safeMagClass, peakMagRateUtPerSec);
        }

        double buzzEndMs = buzzStartMs + buzzMs;
        List<ImuPoint> rest = new ArrayList<>();
        List<ImuPoint> buzz = new ArrayList<>();
        List<ImuPoint> buzzCore = new ArrayList<>();
        List<ImuPoint> ringDown = new ArrayList<>();
        List<ImuPoint> lateRing = new ArrayList<>();
        List<ImuPoint> postBuzz = new ArrayList<>();
        double[] tFromBuzzStart = new double[samples.size()];
        float[] allGyro = new float[samples.size()];
        float[] allAccel = new float[samples.size()];

        for (int i = 0; i < samples.size(); i++) {
            ImuPoint p = samples.get(i);
            tFromBuzzStart[i] = p.tMs - buzzStartMs;
            allGyro[i] = p.gyroDps;
            allAccel[i] = p.accelMs2;
            if (p.tMs >= 200.0 && p.tMs < buzzStartMs - 20.0) {
                rest.add(p);
            }
            if (p.tMs >= buzzStartMs + 20.0 && p.tMs <= buzzEndMs + 30.0) {
                buzz.add(p);
            }
            if (p.tMs >= buzzStartMs + 40.0 && p.tMs <= buzzEndMs - 40.0) {
                buzzCore.add(p);
            }
            if (p.tMs >= buzzEndMs + 40.0 && p.tMs <= buzzEndMs + 220.0) {
                ringDown.add(p);
            }
            if (p.tMs >= buzzEndMs + 120.0 && p.tMs <= buzzEndMs + 300.0) {
                lateRing.add(p);
            }
            if (p.tMs >= buzzEndMs + 180.0 && p.tMs <= buzzEndMs + 750.0) {
                postBuzz.add(p);
            }
        }
        if (rest.isEmpty()) {
            for (ImuPoint p : samples) {
                if (p.tMs < buzzStartMs) rest.add(p);
            }
        }
        if (buzzCore.isEmpty()) {
            buzzCore = buzz;
        }

        float restGyroRms = computeGyroRms(rest);
        float restAccelRms = computeAccelRms(rest);
        float restTiltDriftDeg = computeTiltDriftDeg(rest);
        float flatnessDeg = computeFlatnessDeg(rest);
        float tremorBandRms = computeTremorBandRms(rest);
        float buzzRms = computeAccelRms(buzz);
        float buzzGyroRms = computeGyroRms(buzzCore);
        float zChatterRatio = computeZChatterRatio(buzz);
        float ringDownRms = computeAccelRms(ringDown);
        float dampingRatio = computeDampingRatio(buzzRms, ringDownRms);
        float lateRingRms = computeAccelRms(lateRing);
        float decayRatio = lateRingRms / Math.max(buzzRms, 1e-4f);
        float postBuzzGyroRms = computeGyroRms(postBuzz);
        int flinchMs = findPostBuzzFlinchMs(tFromBuzzStart, allGyro, buzzMs, restGyroRms);

        double spanS = (samples.get(samples.size() - 1).tMs - samples.get(0).tMs) / 1000.0;
        float sampleRateHz = spanS > 0.0 ? (float) (samples.size() / spanS) : 0f;
        float[] wave = buildCenteredWave(allAccel, WAVE_TARGET_POINTS);

        boolean hasHumanTremor = tremorBandRms >= HAND_TREMOR_BAND_MIN_DPS
                && restGyroRms >= HAND_REST_GYRO_MIN_DPS;
        boolean hasBuzzCompliance = buzzGyroRms >= HAND_BUZZ_GYRO_MIN_DPS;
        boolean hasLivingGripCue = restTiltDriftDeg >= HAND_TILT_DRIFT_MIN_DEG
                || hasBuzzCompliance
                || postBuzzGyroRms >= POST_BUZZ_REFLEX_GYRO_MIN_DPS
                || flinchMs >= 0;
        boolean hasGripReaction = flinchMs >= 0
                || (postBuzzGyroRms >= POST_BUZZ_REFLEX_GYRO_MIN_DPS
                && postBuzzGyroRms >= restGyroRms * POST_BUZZ_REFLEX_MULT);
        boolean notRigidChatter = (buzzRms >= 1.3f * ringDownRms && buzzRms > 0.01f)
                || (buzzRms < RIGID_CHATTER_BUZZ_MAX_MS2 && zChatterRatio < RIGID_CHATTER_Z_MAX);
        boolean heldPosture = flatnessDeg >= HAND_FLATNESS_MIN_DEG;
        boolean activeCircuitEm = safeMagClass == EnclaveContracts.MagClass.DYNAMIC_METAL;
        boolean passiveMetalDc = safeMagClass == EnclaveContracts.MagClass.STATIC_METAL;

        EnclaveContracts.SurfaceClass surfaceClass;
        boolean isHand;
        String title;
        String summary;

        if (activeCircuitEm) {
            surfaceClass = EnclaveContracts.SurfaceClass.MAGNETIC_METAL;
            isHand = false;
            title = "ACTIVE CIRCUIT / MOTOR EM";
            summary = String.format(Locale.US,
                    "Time-varying EM waves detected (peak %.1f µT/s, Δ%.1f µT) — electric motor / actuator circuit signature.",
                    peakMagRateUtPerSec, peakMagDeltaUt);
        } else if (magAnomaly && !hasHumanTremor) {
            surfaceClass = EnclaveContracts.SurfaceClass.MAGNETIC_METAL;
            isHand = false;
            title = "PASSIVE METAL SURFACE";
            summary = String.format(Locale.US,
                    "Steady DC magnetic offset (peak Δ%.1f µT, %.1f µT/s) with no living micro-tremor (rest %.2f°/s, drift %.2f°).",
                    peakMagDeltaUt, peakMagRateUtPerSec, restGyroRms, restTiltDriftDeg);
        } else if (hasHumanTremor && hasLivingGripCue && (hasBuzzCompliance || heldPosture || hasGripReaction) && notRigidChatter) {
            surfaceClass = EnclaveContracts.SurfaceClass.HUMAN_HAND;
            isHand = true;
            title = passiveMetalDc ? "LIVE HUMAN HAND · PASSIVE METAL" : "LIVE HUMAN HAND";
            summary = String.format(Locale.US,
                    "Living hand tremor (%.2f°/s, band %.2f°/s, drift %.2f°, tilt %.0f°)%s. BuzzGyro %.2f°/s, accel %.2f m/s²%s.",
                    restGyroRms, tremorBandRms, restTiltDriftDeg, flatnessDeg,
                    flinchMs >= 0
                            ? (" + flinch at " + flinchMs + " ms")
                            : (hasGripReaction ? String.format(Locale.US, " + grip reaction %.2f°/s", postBuzzGyroRms) : ""),
                    buzzGyroRms, buzzRms,
                    passiveMetalDc
                            ? String.format(Locale.US, " [PASSIVE METAL DC Δ%.1f µT · %.1f µT/s — ring/watch, not an active circuit]",
                                    peakMagDeltaUt, peakMagRateUtPerSec)
                            : "");
        } else if (magAnomaly && !heldPosture && !hasGripReaction) {
            surfaceClass = EnclaveContracts.SurfaceClass.MAGNETIC_METAL;
            isHand = false;
            title = "PASSIVE METAL SURFACE";
            summary = String.format(Locale.US,
                    "Steady DC magnetic offset (peak Δ%.1f µT) without held posture or living grip reaction.",
                    peakMagDeltaUt);
        } else if (buzzGyroRms < SOFT_FABRIC_BUZZ_GYRO_MAX_DPS && buzzRms < SOFT_FABRIC_BUZZ_MAX_MS2) {
            surfaceClass = EnclaveContracts.SurfaceClass.SOFT_FABRIC;
            isHand = false;
            title = "SOFT FABRIC / FAKE SURFACE";
            summary = String.format(Locale.US,
                    "Softly damped like flesh (buzzGyro %.2f°/s), but ZERO biological tremor (%.2f°/s) or postural drift (%.2f°) — rejected as fabric/pillow/dummy.",
                    buzzGyroRms, tremorBandRms, restTiltDriftDeg);
        } else {
            surfaceClass = EnclaveContracts.SurfaceClass.RIGID_SURFACE;
            isHand = false;
            title = "RIGID SURFACE";
            summary = String.format(Locale.US,
                    "Rigid surface vibration (buzzGyro %.2f°/s, tilt %.0f°) with no living tremor (%.2f°/s) or drift (%.2f°).",
                    buzzGyroRms, flatnessDeg, tremorBandRms, restTiltDriftDeg);
        }

        return new EnclaveContracts.HapticProbeResult(
                isHand, title, summary, buzzMs, samples.size(), sampleRateHz,
                restGyroRms, restAccelRms, buzzRms, ringDownRms, dampingRatio,
                flinchMs, peakMagDeltaUt, magAnomaly, wave,
                restTiltDriftDeg, flatnessDeg, tremorBandRms, buzzGyroRms,
                zChatterRatio, postBuzzGyroRms, decayRatio, surfaceClass, safeLabel,
                safeMagClass, peakMagRateUtPerSec);
    }

    static String formatPulseCalJson(EnclaveContracts.HapticProbeResult r) {
        return formatPulseCalJson(r, r.materialLabel);
    }

    static String formatPulseCalJson(EnclaveContracts.HapticProbeResult r, String label) {
        return String.format(Locale.US,
                "{\"label\":\"%s\",\"buzzMs\":%d,\"hz\":%.1f,\"samples\":%d,"
                        + "\"restGyro\":%.2f,\"restAccel\":%.3f,\"tiltDrift\":%.2f,\"flatDeg\":%.1f,\"tremor\":%.2f,"
                        + "\"buzzRms\":%.2f,\"buzzGyro\":%.2f,\"zChatter\":%.2f,\"ringDown\":%.2f,"
                        + "\"damp\":%.2f,\"decay\":%.2f,\"postGyro\":%.2f,\"flinchMs\":%d,"
                        + "\"magDelta\":%.1f,\"magRate\":%.1f,\"magClass\":\"%s\",\"magAnom\":%b,\"class\":\"%s\",\"isHand\":%b}",
                escapeJson(label != null ? label : ""),
                r.buzzMs,
                finiteOrZero(r.sampleRateHz),
                r.sampleCount,
                finiteOrZero(r.restGyroRms),
                finiteOrZero(r.restAccelRms),
                finiteOrZero(r.restTiltDriftDeg),
                finiteOrZero(r.flatnessDeg),
                finiteOrZero(r.tremorBandRms),
                finiteOrZero(r.buzzRms),
                finiteOrZero(r.buzzGyroRms),
                finiteOrZero(r.zChatterRatio),
                finiteOrZero(r.ringDownRms),
                finiteOrZero(r.dampingRatio),
                finiteOrZero(r.decayRatio),
                finiteOrZero(r.postBuzzGyroRms),
                r.flinchMs,
                finiteOrZero(r.peakMagDeltaUt),
                finiteOrZero(r.peakMagRateUtPerSec),
                r.peakMagClass.name(),
                r.magAnomaly,
                r.surfaceClass.name(),
                r.isHand);
    }

    private static float finiteOrZero(float v) {
        return (Float.isNaN(v) || Float.isInfinite(v)) ? 0f : v;
    }

    private static String escapeJson(String s) {
        if (s == null || s.isEmpty()) return "";
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\') sb.append("\\\\");
            else if (c == '"') sb.append("\\\"");
            else if (c == '\n') sb.append("\\n");
            else if (c == '\r') sb.append("\\r");
            else if (c == '\t') sb.append("\\t");
            else if (c < 0x20) sb.append(String.format(Locale.US, "\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.toString();
    }
}
