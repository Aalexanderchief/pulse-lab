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

        public HapticProbeResult(boolean isHand, String title, String summary, int buzzMs,
                                 int sampleCount, float sampleRateHz, float restGyroRms,
                                 float restAccelRms, float buzzRms, float ringDownRms,
                                 float dampingRatio, int flinchMs, float peakMagDeltaUt,
                                 boolean magAnomaly, float[] wave) {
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
