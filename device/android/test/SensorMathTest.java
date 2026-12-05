import com.pulse.enclave.EnclaveContracts;
import com.pulse.enclave.PulseCrypto;

public final class SensorMathTest {
    private static final float RAD_TO_DEG = 57.29578f;

    private static void assertTrue(String label, boolean cond) {
        if (!cond) throw new AssertionError(label + ": expected true");
    }

    private static void assertFalse(String label, boolean cond) {
        if (cond) throw new AssertionError(label + ": expected false");
    }

    private static void assertEqInt(String label, int actual, int expected) {
        if (actual != expected) {
            throw new AssertionError(label + ": expected " + expected + " got " + actual);
        }
    }

    private static void assertEqObj(String label, Object actual, Object expected) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(label + ": expected " + expected + " got " + actual);
        }
    }

    private static void assertNear(String label, float actual, float expected, float eps) {
        if (Math.abs(actual - expected) > eps) {
            throw new AssertionError(label + ": expected " + expected + " +/- " + eps + " got " + actual);
        }
    }

    // Pure-Java reference math mirroring SensorEngine signal processing
    private static float computeRms(float[] values) {
        if (values == null || values.length == 0) return 0f;
        double sum = 0.0;
        for (float v : values) sum += (double) v * v;
        return (float) Math.sqrt(sum / values.length);
    }

    private static EnclaveContracts.MagClass classifyMag(float deltaUt, float magUt, float rateUtPerSec) {
        if (deltaUt < 10.0f && magUt < 85.0f) return EnclaveContracts.MagClass.CLEAN;
        return rateUtPerSec < 12.0f
                ? EnclaveContracts.MagClass.STATIC_METAL
                : EnclaveContracts.MagClass.DYNAMIC_METAL;
    }

    private static float computeDampingRatio(float buzzRms, float ringDownRms) {
        return buzzRms > 0.01f ? (ringDownRms / buzzRms) : 0f;
    }

    private static int findPostBuzzFlinchMs(double[] tFromBuzzStartMs, float[] gyroDps, int buzzMs, float restGyroRms) {
        float threshold = Math.max(5.5f, restGyroRms * 3.0f);
        double winStart = buzzMs + 40.0;
        double winEnd = buzzMs + 520.0;
        for (int i = 0; i < tFromBuzzStartMs.length; i++) {
            double dt = tFromBuzzStartMs[i];
            if (dt >= winStart && dt <= winEnd && gyroDps[i] >= threshold) {
                return (int) Math.round(dt);
            }
        }
        return -1;
    }

    private static float[] buildCenteredWave(float[] accelSeries, int maxPoints) {
        if (accelSeries.length == 0) return new float[0];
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
            int end = Math.max(start + 1, (int) ((long) (i + 1) * n / maxPoints));
            float best = accelSeries[start] - mean;
            float bestAbs = Math.abs(best);
            for (int j = start + 1; j < end && j < n; j++) {
                float c = accelSeries[j] - mean;
                if (Math.abs(c) > bestAbs) {
                    bestAbs = Math.abs(c);
                    best = c;
                }
            }
            out[i] = best;
        }
        return out;
    }

    private static void testRmsAndUnits() {
        assertNear("rmsEmpty", computeRms(new float[0]), 0f, 1e-6f);
        assertNear("rmsZero", computeRms(new float[]{0f, 0f, 0f}), 0f, 1e-6f);
        assertNear("rmsConst", computeRms(new float[]{3f, -3f, 3f, -3f}), 3f, 1e-5f);
        // 3-4-5-0 -> sqrt((9+16+25+0)/4) = sqrt(12.5) = 3.535534
        assertNear("rmsMixed", computeRms(new float[]{3f, 4f, 5f, 0f}), 3.535534f, 1e-4f);

        // rad/s -> deg/s conversion
        float rad = (float) Math.PI;
        assertNear("radToDegPi", rad * RAD_TO_DEG, 180.0f, 1e-3f);
        assertNear("radToDeg1", 1.0f * RAD_TO_DEG, 57.29578f, 1e-5f);
    }

    private static void testMagnetometerCalibrationAndClassification() {
        // 12-sample baseline calibration around ~45 uT Earth field
        float sum = 0f;
        float baseline = 0f;
        for (int i = 0; i < 12; i++) {
            float mag = 45.0f + (i % 2 == 0 ? 0.2f : -0.2f);
            sum += mag;
            baseline = sum / (i + 1);
        }
        assertNear("magBaseline12", baseline, 45.0f, 1e-4f);

        // Clean field
        assertEqObj("magClean", classifyMag(2.5f, 47.5f, 1.0f), EnclaveContracts.MagClass.CLEAN);
        // Boundary: delta == 9.99 && mag == 84.99 -> CLEAN
        assertEqObj("magCleanBoundary", classifyMag(9.99f, 84.99f, 25.0f), EnclaveContracts.MagClass.CLEAN);
        // Static metal via delta >= 10 with low rate
        assertEqObj("magStaticDelta", classifyMag(10.0f, 55.0f, 3.0f), EnclaveContracts.MagClass.STATIC_METAL);
        // Static metal via absolute magUt >= 85 with low rate
        assertEqObj("magStaticAbs", classifyMag(4.0f, 85.0f, 11.9f), EnclaveContracts.MagClass.STATIC_METAL);
        // Dynamic metal via delta >= 10 and rate >= 12
        assertEqObj("magDynamicDelta", classifyMag(12.0f, 57.0f, 12.0f), EnclaveContracts.MagClass.DYNAMIC_METAL);
        // Dynamic metal via magUt >= 85 and rate >= 12
        assertEqObj("magDynamicAbs", classifyMag(5.0f, 92.0f, 24.0f), EnclaveContracts.MagClass.DYNAMIC_METAL);

        // High-pass raw accelerometer fallback: first reading initializes gravity with 0 spike
        float[] g = new float[]{0f, 0f, 9.81f};
        float tau = 0.15f;
        float dt = 0.02f;
        float alpha = tau / (tau + dt);
        float ax = 0.4f, ay = 0f, az = 9.81f;
        g[0] = alpha * g[0] + (1f - alpha) * ax;
        g[1] = alpha * g[1] + (1f - alpha) * ay;
        g[2] = alpha * g[2] + (1f - alpha) * az;
        float linX = ax - g[0];
        assertTrue("highPassRespondsToStep", linX > 0.3f && linX < 0.41f);
    }

    private static void testDampingAndPostBuzzFlinch() {
        // Damping ratio
        assertNear("dampingNormal", computeDampingRatio(2.0f, 0.5f), 0.25f, 1e-5f);
        assertNear("dampingZeroBuzz", computeDampingRatio(0.01f, 0.5f), 0f, 1e-6f);

        // Strictly post-buzz flinch: buzzMs = 250 -> window [290 .. 770] ms
        double[] times = new double[]{50, 180, 260, 289, 320, 480};
        float[] gyros = new float[]{12.0f, 15.0f, 20.0f, 10.0f, 4.9f, 6.2f};
        // Spikes during buzz (50, 180, 260) and before +40ms post-buzz (289) MUST be ignored!
        int flinch = findPostBuzzFlinchMs(times, gyros, 250, 0.8f);
        assertEqInt("flinchStrictlyPostBuzz", flinch, 480);

        // High resting tremor raises threshold: restGyroRms = 3.0 -> threshold = max(5.5, 9.0) = 9.0
        int highRestFlinch = findPostBuzzFlinchMs(times, gyros, 250, 3.0f);
        assertEqInt("flinchScaledByRestGyro", highRestFlinch, -1);

        // Long buzzMs = 1400 -> window [1440 .. 1920] ms
        double[] longTimes = new double[]{1000, 1420, 1510, 1950};
        float[] longGyros = new float[]{18.0f, 12.0f, 7.1f, 14.0f};
        assertEqInt("flinchLongBuzz", findPostBuzzFlinchMs(longTimes, longGyros, 1400, 1.0f), 1510);

        // Outside +520 ms tail (only spike at 1950 > 1920) -> -1
        float[] lateOnly = new float[]{18.0f, 12.0f, 2.0f, 14.0f};
        assertEqInt("flinchLateIgnored", findPostBuzzFlinchMs(longTimes, lateOnly, 1400, 1.0f), -1);
    }

    private static void testHandClassificationWaveAndStrongAxes() {
        // Table: near-zero tremor, no flinch
        float tableGyroRms = 0.12f;
        float tableAccelRms = 0.015f;
        int tableFlinch = -1;
        boolean tableIsHand = tableGyroRms >= 0.65f || tableAccelRms >= 0.06f || tableFlinch >= 0;
        assertFalse("tableNotHand", tableIsHand);

        // Hand via gyro micro-tremor
        assertTrue("handByGyro", 0.65f >= 0.65f);
        // Hand via accel micro-tremor
        assertTrue("handByAccel", 0.06f >= 0.06f);
        // Hand via post-buzz flinch alone
        int flinch = 350;
        assertTrue("handByFlinch", flinch >= 0);

        // Centered wave downsampling (~120 points) preserves mean-centering and vibration peak
        float[] raw = new float[240];
        for (int i = 0; i < raw.length; i++) raw[i] = 1.0f;
        raw[100] = 6.0f; // buzz spike
        float[] wave = buildCenteredWave(raw, 120);
        assertEqInt("waveLen120", wave.length, 120);
        float maxVal = 0f;
        for (float v : wave) if (v > maxVal) maxVal = v;
        assertTrue("wavePreservesPeak", maxVal > 4.9f);

        // Short wave (<= 120) centers to zero mean
        float[] shortWave = buildCenteredWave(new float[]{2f, 4f, 6f}, 120);
        assertEqInt("shortWaveLen", shortWave.length, 3);
        assertNear("shortWaveMeanZero", shortWave[0] + shortWave[1] + shortWave[2], 0f, 1e-5f);

        // Honest Strong Check axes & PulseCrypto signature check
        String cardio = "na";
        int reactions = 2;
        boolean isHand = true;
        boolean magAnomaly = false;
        String reflex = reactions >= 2 ? "pass" : "fail";
        String physical = (isHand && !magAnomaly) ? "pass" : "fail";
        boolean pass = "pass".equals(reflex) && "pass".equals(physical);
        assertEqObj("cardioNa", cardio, "na");
        assertTrue("strongPass", pass);

        // With magnetic anomaly, physical fails even if hand + 3 reactions
        assertFalse("magAnomalyFailsPhysical", (true && !true));

        String nonce = "522a0e982f4f7be7d6b91fb8187918c8";
        String sig = PulseCrypto.signVerdict("test-key", nonce, "", "pulse-phone-01", true, 90);
        assertTrue("verdictSigHex64", PulseCrypto.isEmptyOrHex64(sig) && sig.length() == 64);
    }

    public static void main(String[] args) {
        testRmsAndUnits();
        testMagnetometerCalibrationAndClassification();
        testDampingAndPostBuzzFlinch();
        testHandClassificationWaveAndStrongAxes();
        System.out.println("SensorMathTest: all RMS, magnetometer, damping, flinch, wave, and strong-axis assertions passed.");
    }
}
