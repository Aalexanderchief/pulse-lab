package com.pulse.enclave;

/**
 * Shared immutable data models and callback interfaces between SensorEngine, PulseWsServer, and MainActivity.
 * Task 0 contract — parallel lanes compile cleanly against these types.
 */
public final class EnclaveContracts {
    private EnclaveContracts() {}

    public enum MagClass {
        CLEAN,
        STATIC_METAL,
        DYNAMIC_METAL
    }

    public enum SurfaceClass {
        HUMAN_HAND,
        SOFT_FABRIC,
        RIGID_SURFACE,
        MAGNETIC_METAL,
        UNKNOWN
    }

    public static final class MagSnapshot {
        public final float x;
        public final float y;
        public final float z;
        public final float magUt;
        public final float baselineUt;
        public final boolean calibrated;
        public final float deltaUt;
        public final float rateUtPerSec;
        public final MagClass classification;
        public final int samples;

        public MagSnapshot(float x, float y, float z, float magUt, float baselineUt,
                           boolean calibrated, float deltaUt, float rateUtPerSec,
                           MagClass classification, int samples) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.magUt = magUt;
            this.baselineUt = baselineUt;
            this.calibrated = calibrated;
            this.deltaUt = deltaUt;
            this.rateUtPerSec = rateUtPerSec;
            this.classification = classification;
            this.samples = samples;
        }
    }

    public static final class HapticProbeResult {
        public final boolean isHand;
        public final String title;
        public final String summary;
        public final int buzzMs;
        public final int sampleCount;
        public final float sampleRateHz;
        public final float restGyroRms;
        public final float restAccelRms;
        public final float buzzRms;
        public final float ringDownRms;
        public final float dampingRatio;
        /** Post-buzz involuntary flinch delay in ms, or -1 if none. */
        public final int flinchMs;
        public final float peakMagDeltaUt;
        public final boolean magAnomaly;
        public final float[] wave;
        /** Total 3D gyro-integrated angular drift during the rest window (degrees). */
        public final float restTiltDriftDeg;
        /** Angle from flat horizontal (0 deg = lying flat on a surface, 15..90 deg = held). */
        public final float flatnessDeg;
        /** High-frequency physiological tremor proxy during rest (deg/s). */
        public final float tremorBandRms;
        /** Gyro RMS during the buzz window (deg/s). */
        public final float buzzGyroRms;
        /** Share of buzz linear accel along screen-normal Z axis (0..1); higher on chattering rigid surfaces. */
        public final float zChatterRatio;
        /** Gyro RMS in post-buzz reflex window (180..750 ms after buzz end, deg/s). */
        public final float postBuzzGyroRms;
        /** Late ring-down (120..300 ms) divided by buzz RMS; captures hollow/drum resonance. */
        public final float decayRatio;
        /** Classified physical environment (separates living hand from soft fabric, rigid surfaces, and metal). */
        public final SurfaceClass surfaceClass;
        /** Optional calibration material tag (e.g. "1-hand", "fabric", "steel"), or empty string. */
        public final String materialLabel;
        /** Worst magnetometer class observed during the probe: CLEAN, STATIC_METAL (passive DC), or DYNAMIC_METAL (active EM circuit/motor). */
        public final MagClass peakMagClass;
        /** Peak magnetic field rate of change (uT/s) observed during the probe. */
        public final float peakMagRateUtPerSec;

        public HapticProbeResult(boolean isHand, String title, String summary, int buzzMs,
                                 int sampleCount, float sampleRateHz, float restGyroRms,
                                 float restAccelRms, float buzzRms, float ringDownRms,
                                 float dampingRatio, int flinchMs, float peakMagDeltaUt,
                                 boolean magAnomaly, float[] wave) {
            this(isHand, title, summary, buzzMs, sampleCount, sampleRateHz, restGyroRms,
                    restAccelRms, buzzRms, ringDownRms, dampingRatio, flinchMs, peakMagDeltaUt,
                    magAnomaly, wave, 0f, 0f, 0f, 0f, 0f, 0f, 0f,
                    isHand ? SurfaceClass.HUMAN_HAND : SurfaceClass.UNKNOWN, "",
                    magAnomaly ? MagClass.STATIC_METAL : MagClass.CLEAN, 0f);
        }

        public HapticProbeResult(boolean isHand, String title, String summary, int buzzMs,
                                 int sampleCount, float sampleRateHz, float restGyroRms,
                                 float restAccelRms, float buzzRms, float ringDownRms,
                                 float dampingRatio, int flinchMs, float peakMagDeltaUt,
                                 boolean magAnomaly, float[] wave,
                                 float restTiltDriftDeg, float flatnessDeg, float tremorBandRms,
                                 float buzzGyroRms, float zChatterRatio, float postBuzzGyroRms,
                                 float decayRatio, SurfaceClass surfaceClass, String materialLabel) {
            this(isHand, title, summary, buzzMs, sampleCount, sampleRateHz, restGyroRms,
                    restAccelRms, buzzRms, ringDownRms, dampingRatio, flinchMs, peakMagDeltaUt,
                    magAnomaly, wave, restTiltDriftDeg, flatnessDeg, tremorBandRms, buzzGyroRms,
                    zChatterRatio, postBuzzGyroRms, decayRatio, surfaceClass, materialLabel,
                    magAnomaly ? MagClass.STATIC_METAL : MagClass.CLEAN, 0f);
        }

        public HapticProbeResult(boolean isHand, String title, String summary, int buzzMs,
                                 int sampleCount, float sampleRateHz, float restGyroRms,
                                 float restAccelRms, float buzzRms, float ringDownRms,
                                 float dampingRatio, int flinchMs, float peakMagDeltaUt,
                                 boolean magAnomaly, float[] wave,
                                 float restTiltDriftDeg, float flatnessDeg, float tremorBandRms,
                                 float buzzGyroRms, float zChatterRatio, float postBuzzGyroRms,
                                 float decayRatio, SurfaceClass surfaceClass, String materialLabel,
                                 MagClass peakMagClass, float peakMagRateUtPerSec) {
            this.isHand = isHand;
            this.title = title;
            this.summary = summary;
            this.buzzMs = buzzMs;
            this.sampleCount = sampleCount;
            this.sampleRateHz = sampleRateHz;
            this.restGyroRms = restGyroRms;
            this.restAccelRms = restAccelRms;
            this.buzzRms = buzzRms;
            this.ringDownRms = ringDownRms;
            this.dampingRatio = dampingRatio;
            this.flinchMs = flinchMs;
            this.peakMagDeltaUt = peakMagDeltaUt;
            this.magAnomaly = magAnomaly;
            this.wave = wave;
            this.restTiltDriftDeg = restTiltDriftDeg;
            this.flatnessDeg = flatnessDeg;
            this.tremorBandRms = tremorBandRms;
            this.buzzGyroRms = buzzGyroRms;
            this.zChatterRatio = zChatterRatio;
            this.postBuzzGyroRms = postBuzzGyroRms;
            this.decayRatio = decayRatio;
            this.surfaceClass = surfaceClass != null ? surfaceClass : SurfaceClass.UNKNOWN;
            this.materialLabel = materialLabel != null ? materialLabel : "";
            this.peakMagClass = peakMagClass != null ? peakMagClass : MagClass.CLEAN;
            this.peakMagRateUtPerSec = peakMagRateUtPerSec;
        }
    }

    public static final class StrongVerdict {
        public final String nonce;
        public final String ctx;
        public final String deviceId;
        public final boolean pass;
        public final int score;
        public final int reactions;
        public final String cardioAxis;   // "na" (honest: no PPG in v1)
        public final String reflexAxis;   // "pass" | "fail"
        public final String physicalAxis; // "pass" | "fail"
        public final boolean stimulusLocked;
        public final String reflexNote;
        public final String physicalNote;
        public final String sig;

        public StrongVerdict(String nonce, String ctx, String deviceId, boolean pass, int score,
                             int reactions, String cardioAxis, String reflexAxis, String physicalAxis,
                             boolean stimulusLocked, String reflexNote, String physicalNote, String sig) {
            this.nonce = nonce;
            this.ctx = ctx;
            this.deviceId = deviceId;
            this.pass = pass;
            this.score = score;
            this.reactions = reactions;
            this.cardioAxis = cardioAxis;
            this.reflexAxis = reflexAxis;
            this.physicalAxis = physicalAxis;
            this.stimulusLocked = stimulusLocked;
            this.reflexNote = reflexNote;
            this.physicalNote = physicalNote;
            this.sig = sig;
        }
    }

    public interface TelemetryListener {
        void onMagnetometer(MagSnapshot snap);
        void onImuSample(long deviceMs, float gyroDps, float accelMs2);
    }

    public interface ProbeListener {
        void onPhase(String message);
        void onComplete(HapticProbeResult result);
    }

    public interface StrongCheckListener {
        void onStarted(String nonce, String ctx);
        void onSample(long deviceMs, float pulse, float motionDps);
        void onStimulus(int index, String side, long deviceMs);
        void onReaction(int index, int ms);
        void onAxes(String cardio, String reflex, String physical, boolean stimulusLocked,
                    String reflexNote, String physicalNote);
        void onVerdict(StrongVerdict verdict);
    }

    public interface EnclaveRunner {
        String getDeviceId();
        boolean hasGyro();
        boolean hasMagnetometer();
        /** Run one hardcoded 3-stimulus Strong check and emit protocol events to listener. */
        void runStrongCheck(String nonce, String ctx, StrongCheckListener listener);
        void cancelStrongCheck();
    }

    public interface ServerStatusListener {
        void onListening(int port);
        void onClientChanged(boolean connected, String detail);
        void onStrongStarted(String nonce, String ctx);
        void onStrongStimulus(int index, String side);
        void onStrongVerdict(StrongVerdict verdict);
        void onError(String message);
    }
}
