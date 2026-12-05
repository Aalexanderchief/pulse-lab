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
    private static final float MAG_RATE_DYNAMIC_UT_S = 12.0f;
    private static final float MAG_RATE_EMA_ALPHA = 0.25f;
    private static final long MAG_EMIT_INTERVAL_MS = 50L;
    private static final long IMU_EMIT_INTERVAL_MS = 20L;

    private static final float HAND_REST_GYRO_MIN_DPS = 0.65f;
    private static final float HAND_REST_ACCEL_MIN_MS2 = 0.06f;
    private static final float FLINCH_MIN_GYRO_DPS = 5.5f;
    private static final float FLINCH_GYRO_MULT = 3.0f;
    private static final int WAVE_TARGET_POINTS = 120;

    private static final int STRONG_BASELINE_MS = 2500;
    private static final int STRONG_STIM_BUZZ_MS = 250;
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
    private boolean latestMagAnomaly = false;

    // IMU state (guarded by sensorLock)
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
        float peakMagDeltaUt;
        boolean magAnomaly;
        boolean magChecked;

        Run(boolean strongCheck) {
            this.strongCheck = strongCheck;
        }
    }

    private static final class ImuPoint {
        final double tMs;
        final float gyroDps;
        final float accelMs2;

        ImuPoint(double tMs, float gyroDps, float accelMs2) {
            this.tMs = tMs;
            this.gyroDps = gyroDps;
            this.accelMs2 = accelMs2;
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
        final Run run = new Run(false);
        final Run busy;
        synchronized (sensorLock) {
            busy = activeRun;
            if (busy == null) {
                run.thread = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        executeHapticProbe(run, safeBuzzMs, listener);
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
                    safeBuzzMs, 0, 0f, 0f, 0f, 0f, 0f, 0f, -1, 0f, false, new float[0]));
        }
    }

    private void executeHapticProbe(Run run, int buzzMs, EnclaveContracts.ProbeListener listener) {
        int leadInMs = 500 + rng.nextInt(251); // 500..750 ms
        int postWaitMs = 700;

        List<ImuPoint> captured = new ArrayList<>(256);
        EnclaveContracts.HapticProbeResult result;
        try {
            startRecording(run, captured);
            if (listener != null) listener.onPhase("Listening to resting micro-tremor…");
            sleepExact(leadInMs);

            double buzzStartMs = (SystemClock.elapsedRealtimeNanos() - run.startNs) / 1_000_000.0;
            if (listener != null) listener.onPhase("Buzzing — measuring hand damping & flinch…");
            if (run.cancelled.get()) throw new InterruptedException();
            vibrateOneShot(buzzMs);
            sleepExact(buzzMs);

            if (listener != null) listener.onPhase("Measuring ring-down decay…");
            sleepExact(postWaitMs);
            if (run.cancelled.get()) throw new InterruptedException();

            List<ImuPoint> samples;
            float peakMagDeltaUt;
            boolean magAnomaly;
            synchronized (sensorLock) {
                samples = new ArrayList<>(captured);
                peakMagDeltaUt = run.peakMagDeltaUt;
                magAnomaly = run.magAnomaly;
            }
            result = analyzeHapticProbe(samples, buzzStartMs, buzzMs, peakMagDeltaUt, magAnomaly);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            result = new EnclaveContracts.HapticProbeResult(
                    false, "PROBE INTERRUPTED", "Haptic probe was interrupted.",
                    buzzMs, 0, 0f, 0f, 0f, 0f, 0f, 0f, -1, 0f, false, new float[0]);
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
            run.startNs = SystemClock.elapsedRealtimeNanos();
            run.peakMagDeltaUt = magCalibrated ? latestMagDeltaUt : 0f;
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

            // Compute resting baseline RMS before stimulus 0
            double baselineEndMs = STRONG_BASELINE_MS + preStimJitterMs - 20.0;
            List<ImuPoint> baselinePts = snapshotBetween(captured, 100.0, baselineEndMs);
            float restGyroRms = computeGyroRms(baselinePts);
            float restAccelRms = computeAccelRms(baselinePts);
            boolean hasBaselineMotion = restGyroRms >= HAND_REST_GYRO_MIN_DPS || restAccelRms >= HAND_REST_ACCEL_MIN_MS2;

            int reactions = 0;
            boolean anyFlinch = false;
            List<Integer> reactionLatencies = new ArrayList<>(PulseCrypto.STIMULI);

            for (int i = 0; i < PulseCrypto.STIMULI; i++) {
                if (cancelled.get()) return;

                String side = rng.nextBoolean() ? "L" : "R";
                long stimElapsedMs = SystemClock.elapsedRealtime() - startMs;
                double stimTimeMs = (SystemClock.elapsedRealtimeNanos() - startNs) / 1_000_000.0;

                vibrateOneShot(STRONG_STIM_BUZZ_MS);
                listener.onStimulus(i, side, stimElapsedMs);

                long windowEndClockMs = SystemClock.elapsedRealtime() + STRONG_STIM_BUZZ_MS + postStimWaitMs[i];
                int scanCursor;
                synchronized (sensorLock) {
                    scanCursor = captured.size();
                }
                boolean reactedThisStim = false;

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
                            if (dt < STRONG_STIM_BUZZ_MS + 30.0 || dt > STRONG_STIM_BUZZ_MS + 520.0) continue;
                            boolean strongFlinch = dt >= STRONG_STIM_BUZZ_MS + 40.0
                                    && pt.gyroDps >= Math.max(FLINCH_MIN_GYRO_DPS, restGyroRms * FLINCH_GYRO_MULT);
                            boolean postBuzzResponse = dt <= 700.0
                                    && (pt.gyroDps >= Math.max(2.2f, restGyroRms * 2.0f)
                                    || (hasBaselineMotion && (pt.gyroDps >= Math.max(1.5f, restGyroRms * 1.5f)
                                    || pt.accelMs2 >= Math.max(0.25f, restAccelRms * 2.5f))));
                            if (strongFlinch || postBuzzResponse) {
                                int reactMs = (int) Math.round(dt);
                                reactedThisStim = true;
                                reactions++;
                                if (strongFlinch) anyFlinch = true;
                                reactionLatencies.add(reactMs);
                                listener.onReaction(i, reactMs);
                                break;
                            }
                        }
                    }

                    long remaining = windowEndClockMs - SystemClock.elapsedRealtime();
                    if (remaining > 0) {
                        Thread.sleep(Math.min(20L, remaining));
                    }
                }
            }

            if (cancelled.get()) return;

            boolean magAnomaly;
            boolean magChecked;
            float peakMagDeltaUt;
            synchronized (sensorLock) {
                magAnomaly = run.magAnomaly;
                magChecked = hasMagnetometer() && run.magChecked;
                peakMagDeltaUt = run.peakMagDeltaUt;
            }

            boolean isHand = hasBaselineMotion || anyFlinch;
            String cardioAxis = "na";
            String reflexAxis = (reactions >= 2) ? "pass" : "fail";
            String physicalAxis = (isHand && !magAnomaly) ? "pass" : "fail";
            boolean stimulusLocked = reactions >= 1;
            boolean pass = "pass".equals(reflexAxis) && "pass".equals(physicalAxis);

            int score = computeStrongScore(pass, reactions, isHand, magAnomaly);
            String reflexNote = reactions >= 2
                    ? String.format(Locale.US, "%d/%d stimulus-locked hand responses (%s ms)", reactions, PulseCrypto.STIMULI, reactionLatencies.toString())
                    : String.format(Locale.US, "Only %d/%d stimulus responses in 280-770 ms post-buzz window", reactions, PulseCrypto.STIMULI);
            String physicalNote;
            if (magAnomaly) {
                physicalNote = String.format(Locale.US, "Magnetic anomaly detected (peak Δ %.1f µT)", peakMagDeltaUt);
            } else if (!isHand) {
                physicalNote = String.format(Locale.US, "Stationary surface (rest %.2f°/s, %.3f m/s²)%s",
                        restGyroRms, restAccelRms, magChecked ? "" : ", mag unavailable");
            } else {
                physicalNote = String.format(Locale.US, "Live hand tremor (%.2f°/s, %.3f m/s²), %s",
                        restGyroRms, restAccelRms, magChecked ? "mag clean" : "mag unavailable");
            }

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
        if (shouldRun && !sensorsRegistered) {
            if (sensorManager == null) return;
            if (sensorThread == null) {
                sensorThread = new HandlerThread("pulse-sensor-thread");
                sensorThread.start();
                sensorHandler = new Handler(sensorThread.getLooper());
            }
            if (magSensor != null) {
                sensorManager.registerListener(sensorEventListener, magSensor, SensorManager.SENSOR_DELAY_GAME, sensorHandler);
            }
            if (gyroSensor != null) {
                sensorManager.registerListener(sensorEventListener, gyroSensor, SensorManager.SENSOR_DELAY_GAME, sensorHandler);
            }
            if (linAccelSensor != null) {
                sensorManager.registerListener(sensorEventListener, linAccelSensor, SensorManager.SENSOR_DELAY_GAME, sensorHandler);
            } else if (rawAccelSensor != null) {
                gravityInitialized = false;
                prevRawAccelNs = 0L;
                sensorManager.registerListener(sensorEventListener, rawAccelSensor, SensorManager.SENSOR_DELAY_GAME, sensorHandler);
            }
            sensorsRegistered = true;
        } else if (!shouldRun && sensorsRegistered) {
            if (sensorManager != null) {
                sensorManager.unregisterListener(sensorEventListener);
            }
            sensorsRegistered = false;
            if (sensorThread != null) {
                sensorThread.quitSafely();
                sensorThread = null;
                sensorHandler = null;
            }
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
                float gyroDps = (float) Math.sqrt(gx * gx + gy * gy + gz * gz);
                handleImuUpdate(gyroDps, true);
            } else if (type == Sensor.TYPE_LINEAR_ACCELERATION) {
                float ax = event.values[0];
                float ay = event.values[1];
                float az = event.values[2];
                float accelMs2 = (float) Math.sqrt(ax * ax + ay * ay + az * az);
                handleImuUpdate(accelMs2, false);
            } else if (type == Sensor.TYPE_ACCELEROMETER) {
                float accelMs2 = highPassRawAccel(event.values[0], event.values[1], event.values[2], tsNs);
                handleImuUpdate(accelMs2, false);
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    };

    private float highPassRawAccel(float ax, float ay, float az, long tsNs) {
        synchronized (sensorLock) {
            if (!gravityInitialized) {
                gravity[0] = ax;
                gravity[1] = ay;
                gravity[2] = az;
                gravityInitialized = true;
                prevRawAccelNs = tsNs;
                return 0f;
            }
            float dt = (tsNs > prevRawAccelNs) ? (tsNs - prevRawAccelNs) / 1_000_000_000.0f : 0.02f;
            if (dt <= 0f || dt > 0.5f) dt = 0.02f;
            prevRawAccelNs = tsNs;
            float tau = 0.15f;
            float alpha = tau / (tau + dt);
            gravity[0] = alpha * gravity[0] + (1.0f - alpha) * ax;
            gravity[1] = alpha * gravity[1] + (1.0f - alpha) * ay;
            gravity[2] = alpha * gravity[2] + (1.0f - alpha) * az;
            float lx = ax - gravity[0];
            float ly = ay - gravity[1];
            float lz = az - gravity[2];
            return (float) Math.sqrt(lx * lx + ly * ly + lz * lz);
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
                }
            }

            float deltaUt = Math.abs(magUt - magBaselineUt);
            EnclaveContracts.MagClass classification = classifyMagnetometer(deltaUt, magUt, emaMagRateUtPerSec);
            latestMagDeltaUt = deltaUt;
            latestMagAnomaly = (classification != EnclaveContracts.MagClass.CLEAN);

            Run run = activeRun;
            if (run != null && run.buffer != null && magCalibrated) {
                run.magChecked = true;
                if (deltaUt > run.peakMagDeltaUt) {
                    run.peakMagDeltaUt = deltaUt;
                }
                if (latestMagAnomaly) {
                    run.magAnomaly = true;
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

    private void handleImuUpdate(float value, boolean isGyro) {
        long emitElapsedMs = -1L;
        float emitGyro = 0f;
        float emitAccel = 0f;

        synchronized (sensorLock) {
            if (isGyro) {
                latestGyroDps = value;
            } else {
                latestAccelMs2 = value;
            }

            long nowNs = SystemClock.elapsedRealtimeNanos();
            Run run = activeRun;
            if (run != null && run.buffer != null) {
                double tMs = (nowNs - run.startNs) / 1_000_000.0;
                run.buffer.add(new ImuPoint(tMs, latestGyroDps, latestAccelMs2));
            }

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
        if (deltaUt < MAG_DELTA_THRESHOLD_UT && magUt < MAG_ABS_THRESHOLD_UT) {
            return EnclaveContracts.MagClass.CLEAN;
        }
        return (rateUtPerSec < MAG_RATE_DYNAMIC_UT_S)
                ? EnclaveContracts.MagClass.STATIC_METAL
                : EnclaveContracts.MagClass.DYNAMIC_METAL;
    }

    private static float computeGyroRms(List<ImuPoint> pts) {
        if (pts.isEmpty()) return 0f;
        double sum = 0.0;
        for (ImuPoint p : pts) sum += (double) p.gyroDps * p.gyroDps;
        return (float) Math.sqrt(sum / pts.size());
    }

    private static float computeAccelRms(List<ImuPoint> pts) {
        if (pts.isEmpty()) return 0f;
        double sum = 0.0;
        for (ImuPoint p : pts) sum += (double) p.accelMs2 * p.accelMs2;
        return (float) Math.sqrt(sum / pts.size());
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

    private static EnclaveContracts.HapticProbeResult analyzeHapticProbe(
            List<ImuPoint> samples, double buzzStartMs, int buzzMs,
            float peakMagDeltaUt, boolean magAnomaly) {
        if (samples.size() < 10) {
            return new EnclaveContracts.HapticProbeResult(
                    false,
                    "NO IMU SAMPLES",
                    "Device delivered insufficient IMU samples (" + samples.size() + ").",
                    buzzMs, samples.size(), 0f, 0f, 0f, 0f, 0f, 0f, -1,
                    peakMagDeltaUt, magAnomaly, new float[0]);
        }

        double buzzEndMs = buzzStartMs + buzzMs;
        List<ImuPoint> rest = new ArrayList<>();
        List<ImuPoint> buzz = new ArrayList<>();
        List<ImuPoint> ringDown = new ArrayList<>();
        double[] tFromBuzzStart = new double[samples.size()];
        float[] allGyro = new float[samples.size()];
        float[] allAccel = new float[samples.size()];

        for (int i = 0; i < samples.size(); i++) {
            ImuPoint p = samples.get(i);
            tFromBuzzStart[i] = p.tMs - buzzStartMs;
            allGyro[i] = p.gyroDps;
            allAccel[i] = p.accelMs2;
            if (p.tMs >= 80.0 && p.tMs < buzzStartMs - 20.0) {
                rest.add(p);
            } else if (p.tMs >= buzzStartMs + 20.0 && p.tMs <= buzzEndMs + 30.0) {
                buzz.add(p);
            } else if (p.tMs >= buzzEndMs + 40.0 && p.tMs <= buzzEndMs + 220.0) {
                ringDown.add(p);
            }
        }

        float restGyroRms = computeGyroRms(rest);
        float restAccelRms = computeAccelRms(rest);
        float buzzRms = computeAccelRms(buzz);
        float ringDownRms = computeAccelRms(ringDown);
        float dampingRatio = computeDampingRatio(buzzRms, ringDownRms);
        int flinchMs = findPostBuzzFlinchMs(tFromBuzzStart, allGyro, buzzMs, restGyroRms);

        double spanS = (samples.get(samples.size() - 1).tMs - samples.get(0).tMs) / 1000.0;
        float sampleRateHz = spanS > 0.0 ? (float) (samples.size() / spanS) : 0f;
        float[] wave = buildCenteredWave(allAccel, WAVE_TARGET_POINTS);

        boolean isHand = restGyroRms >= HAND_REST_GYRO_MIN_DPS
                || restAccelRms >= HAND_REST_ACCEL_MIN_MS2
                || flinchMs >= 0;

        String title = isHand ? "LIVE HAND DETECTED" : "RIGID SURFACE / TABLE";
        String summary;
        if (isHand) {
            summary = String.format(Locale.US,
                    "Natural hand micro-tremor (%.2f°/s, %.3f m/s²)%s. Buzz RMS %.3f m/s², damping %.2f×%s.",
                    restGyroRms, restAccelRms,
                    flinchMs >= 0 ? (" + flinch at " + flinchMs + " ms") : "",
                    buzzRms, dampingRatio,
                    magAnomaly ? String.format(Locale.US, " [MAG ANOMALY Δ%.1f µT]", peakMagDeltaUt) : "");
        } else {
            summary = String.format(Locale.US,
                    "Resting IMU is unnaturally still (%.2f°/s, %.3f m/s²) with no post-buzz flinch.",
                    restGyroRms, restAccelRms);
        }

        return new EnclaveContracts.HapticProbeResult(
                isHand, title, summary, buzzMs, samples.size(), sampleRateHz,
                restGyroRms, restAccelRms, buzzRms, ringDownRms, dampingRatio,
                flinchMs, peakMagDeltaUt, magAnomaly, wave);
    }
}
