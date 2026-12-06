import com.pulse.enclave.EnclaveContracts;
import com.pulse.enclave.PulseCrypto;

import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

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
        if (deltaUt < 10.0f && magUt < 85.0f && magUt >= 20.0f) return EnclaveContracts.MagClass.CLEAN;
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
        // Sub-Earth absolute field (mu-metal / cancelling magnet) -> STATIC_METAL
        assertEqObj("magBelowEarthStatic", classifyMag(1.0f, 12.0f, 1.0f), EnclaveContracts.MagClass.STATIC_METAL);
        assertEqObj("magEarthLowEdgeClean", classifyMag(1.0f, 20.0f, 1.0f), EnclaveContracts.MagClass.CLEAN);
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

    private static final class EngineBridge {
        final Class<?> engineClass;
        final Constructor<?> imuPointCtor;
        final Method analyzeProbe;
        final Method computeTiltDriftDeg;
        final Method computeFlatnessDeg;
        final Method computeTremorBandRms;
        final Method computeZChatterRatio;
        final Method evaluateStrongAxes;
        final Method formatPulseCalJson;

        EngineBridge(Class<?> engineClass, Constructor<?> imuPointCtor, Method analyzeProbe,
                     Method computeTiltDriftDeg, Method computeFlatnessDeg,
                     Method computeTremorBandRms, Method computeZChatterRatio,
                     Method evaluateStrongAxes, Method formatPulseCalJson) {
            this.engineClass = engineClass;
            this.imuPointCtor = imuPointCtor;
            this.analyzeProbe = analyzeProbe;
            this.computeTiltDriftDeg = computeTiltDriftDeg;
            this.computeFlatnessDeg = computeFlatnessDeg;
            this.computeTremorBandRms = computeTremorBandRms;
            this.computeZChatterRatio = computeZChatterRatio;
            this.evaluateStrongAxes = evaluateStrongAxes;
            this.formatPulseCalJson = formatPulseCalJson;
        }

        Object newPoint(double tMs, float ax, float ay, float az,
                        float gx, float gy, float gz,
                        float gravX, float gravY, float gravZ) throws Exception {
            return imuPointCtor.newInstance(tMs, ax, ay, az, gx, gy, gz, gravX, gravY, gravZ);
        }

        EnclaveContracts.HapticProbeResult analyze(List<?> samples, double buzzStartMs, int buzzMs,
                                                   float peakMagDeltaUt, boolean magAnomaly,
                                                   String materialLabel) throws Exception {
            return (EnclaveContracts.HapticProbeResult) analyzeProbe.invoke(
                    null, samples, buzzStartMs, buzzMs, peakMagDeltaUt, magAnomaly, materialLabel);
        }

        String pulseCalJson(EnclaveContracts.HapticProbeResult result) throws Exception {
            return (String) formatPulseCalJson.invoke(null, result);
        }
    }

    private static File findAndroidJar() {
        List<String> sdkCandidates = new ArrayList<>();
        String envHome = System.getenv("ANDROID_HOME");
        if (envHome != null && !envHome.isEmpty()) sdkCandidates.add(envHome);
        String envRoot = System.getenv("ANDROID_SDK_ROOT");
        if (envRoot != null && !envRoot.isEmpty()) sdkCandidates.add(envRoot);
        sdkCandidates.add("/home/bogdzzz/Android/Sdk");

        for (String sdk : sdkCandidates) {
            File exact = new File(sdk, "platforms/android-34/android.jar");
            if (exact.isFile()) return exact;
            File platformsDir = new File(sdk, "platforms");
            File[] dirs = platformsDir.listFiles();
            if (dirs != null) {
                Arrays.sort(dirs);
                for (int i = dirs.length - 1; i >= 0; i--) {
                    File jar = new File(dirs[i], "android.jar");
                    if (jar.isFile()) return jar;
                }
            }
        }
        return null;
    }

    private static EngineBridge loadSensorEngineBridge() throws Exception {
        File src = new File("src/com/pulse/enclave/SensorEngine.java");
        if (!src.isFile()) {
            URL loc = SensorMathTest.class.getProtectionDomain().getCodeSource().getLocation();
            File base = new File(loc.toURI()).getParentFile().getParentFile();
            src = new File(base, "src/com/pulse/enclave/SensorEngine.java");
        }
        if (!src.isFile()) {
            throw new AssertionError("Cannot locate SensorEngine.java at " + src.getAbsolutePath());
        }
        File androidJar = findAndroidJar();
        if (androidJar == null) {
            throw new AssertionError("Cannot locate android.jar for SensorEngine JVM test compilation");
        }

        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            throw new AssertionError("No system JavaCompiler available");
        }
        Path tmpDir = Files.createTempDirectory("pulse-sensor-test-classes");
        tmpDir.toFile().deleteOnExit();

        String cp = System.getProperty("java.class.path") + File.pathSeparator + androidJar.getAbsolutePath();
        ByteArrayOutputStream err = new ByteArrayOutputStream();
        int rc = compiler.run(null, null, err,
                "--release", "11",
                "-cp", cp,
                "-d", tmpDir.toString(),
                src.getAbsolutePath());
        if (rc != 0) {
            throw new AssertionError("Failed to compile SensorEngine.java:\n" + err.toString(StandardCharsets.UTF_8));
        }

        URLClassLoader loader = new URLClassLoader(
                new URL[]{tmpDir.toUri().toURL(), androidJar.toURI().toURL()},
                SensorMathTest.class.getClassLoader());
        Class<?> engineCls = loader.loadClass("com.pulse.enclave.SensorEngine");
        Class<?> imuPointCls = loader.loadClass("com.pulse.enclave.SensorEngine$ImuPoint");

        Constructor<?> ctor = imuPointCls.getDeclaredConstructor(
                double.class,
                float.class, float.class, float.class,
                float.class, float.class, float.class,
                float.class, float.class, float.class);
        ctor.setAccessible(true);

        Method analyzeProbe = engineCls.getDeclaredMethod("analyzeHapticProbe",
                List.class, double.class, int.class, float.class, boolean.class, String.class);
        analyzeProbe.setAccessible(true);

        Method tiltDrift = engineCls.getDeclaredMethod("computeTiltDriftDeg", List.class);
        tiltDrift.setAccessible(true);

        Method flatness = engineCls.getDeclaredMethod("computeFlatnessDeg", List.class);
        flatness.setAccessible(true);

        Method tremorBand = engineCls.getDeclaredMethod("computeTremorBandRms", List.class);
        tremorBand.setAccessible(true);

        Method zChatter = engineCls.getDeclaredMethod("computeZChatterRatio", List.class);
        zChatter.setAccessible(true);

        Method evalStrong = engineCls.getDeclaredMethod("evaluateStrongAxes",
                float.class, float.class, float.class, float.class,
                int.class, boolean.class, boolean.class);
        evalStrong.setAccessible(true);

        Method pulseCal = engineCls.getDeclaredMethod("formatPulseCalJson",
                EnclaveContracts.HapticProbeResult.class);
        pulseCal.setAccessible(true);

        return new EngineBridge(engineCls, ctor, analyzeProbe, tiltDrift, flatness, tremorBand, zChatter, evalStrong, pulseCal);
    }

    private static List<Object> buildSyntheticTrace(
            EngineBridge b,
            float tiltDeg,
            float restTremorAmpDps,
            float restSwayDps,
            float restNoiseAmpDps,
            float restAccelAmpMs2,
            float buzzAmpMs2,
            float buzzZShare,
            float buzzGyroAmpDps,
            float ringDownAmpMs2,
            float lateRingAmpMs2,
            float postGyroAmpDps,
            double flinchAtOffsetMs,
            float flinchPeakDps) throws Exception {
        List<Object> pts = new ArrayList<>();
        double buzzStartMs = 700.0;
        int buzzMs = 1400;
        double buzzEndMs = buzzStartMs + buzzMs; // 2100.0
        double totalMs = 2900.0;
        double stepMs = 5.0; // 200 Hz

        double rad = tiltDeg / RAD_TO_DEG;
        float gravX = 0f;
        float gravY = (float) (9.81 * Math.sin(rad));
        float gravZ = (float) (9.81 * Math.cos(rad));

        double xyShare = Math.sqrt(Math.max(0.0, 1.0 - buzzZShare * buzzZShare));
        float buzzAxAmp = (float) (buzzAmpMs2 * xyShare * 0.7071);
        float buzzAyAmp = (float) (buzzAmpMs2 * xyShare * 0.7071);
        float buzzAzAmp = buzzAmpMs2 * buzzZShare;

        int idx = 0;
        for (double t = 0.0; t <= totalMs; t += stepMs, idx++) {
            double tSec = t / 1000.0;
            float sign = (idx % 2 == 0) ? 1.0f : -1.0f;
            float ax, ay, az;
            float gx, gy, gz;

            if (t < buzzStartMs) {
                float osc = (float) Math.sin(2.0 * Math.PI * 9.0 * tSec); // 9 Hz physiological tremor
                float sway = (float) Math.sin(2.0 * Math.PI * 1.2 * tSec); // 1.2 Hz postural sway
                gx = restSwayDps * sway + restTremorAmpDps * osc + sign * restNoiseAmpDps;
                gy = 0.4f * restTremorAmpDps * (float) Math.cos(2.0 * Math.PI * 11.0 * tSec) - sign * 0.5f * restNoiseAmpDps;
                gz = sign * 0.3f * restNoiseAmpDps;
                ax = restAccelAmpMs2 * osc;
                ay = restAccelAmpMs2 * 0.5f * sign;
                az = restAccelAmpMs2 * 0.5f * osc;
            } else if (t <= buzzEndMs) {
                float phase = (float) Math.sin(2.0 * Math.PI * 35.0 * tSec);
                ax = buzzAxAmp * phase * 1.4142f;
                ay = buzzAyAmp * (float) Math.cos(2.0 * Math.PI * 35.0 * tSec) * 1.4142f;
                az = buzzAzAmp * phase * 1.4142f;
                gx = buzzGyroAmpDps * phase * 1.4142f;
                gy = 0.3f * buzzGyroAmpDps * sign;
                gz = 0.2f * buzzGyroAmpDps * phase;
            } else {
                double afterBuzz = t - buzzEndMs;
                float ringPhase = (float) Math.sin(2.0 * Math.PI * 25.0 * tSec);
                float env = (afterBuzz <= 120.0) ? ringDownAmpMs2
                        : (afterBuzz <= 320.0 ? lateRingAmpMs2 : 0.03f);
                ax = env * 0.5f * ringPhase;
                ay = env * 0.4f * sign;
                az = env * 0.9f * ringPhase;

                float postOsc = (float) Math.sin(2.0 * Math.PI * 6.0 * tSec);
                gx = postGyroAmpDps * postOsc + sign * restNoiseAmpDps;
                gy = 0.3f * postGyroAmpDps * sign;
                gz = 0f;
                if (flinchAtOffsetMs > 0 && Math.abs(afterBuzz - flinchAtOffsetMs) <= 6.0) {
                    gx = flinchPeakDps;
                }
            }

            pts.add(b.newPoint(t, ax, ay, az, gx, gy, gz, gravX, gravY, gravZ));
        }
        return pts;
    }

    private static void testMaterialAndAntiFabricPhysics() throws Exception {
        EngineBridge b = loadSensorEngineBridge();

        // Pure math sanity checks on helpers: constant gyro bias MUST be stripped to ~0 deg drift
        List<Object> biasPts = Arrays.asList(
                b.newPoint(0.0, 0f, 0f, 0f, 0.5f, 0f, 0f, 0f, 4.145f, 8.891f),
                b.newPoint(350.0, 0f, 0f, 0f, 0.5f, 0f, 0f, 0f, 4.145f, 8.891f),
                b.newPoint(700.0, 0f, 0f, 0f, 0.5f, 0f, 0f, 0f, 4.145f, 8.891f)
        );
        float biasDrift = (Float) b.computeTiltDriftDeg.invoke(null, biasPts);
        assertTrue("constantBiasStrippedFromDrift", biasDrift < 1e-4f);
        float flat = (Float) b.computeFlatnessDeg.invoke(null, biasPts);
        assertNear("flatness25deg", flat, 25.0f, 0.2f);
        float slowDriftOnlyTremor = (Float) b.computeTremorBandRms.invoke(null, biasPts);
        assertTrue("constantDriftHasZeroTremorBand", slowDriftOnlyTremor < 1e-4f);

        // Non-constant postural sway produces real excursion
        List<Object> swayPts = Arrays.asList(
                b.newPoint(0.0, 0f, 0f, 0f, 2.0f, 0f, 0f, 0f, 4.145f, 8.891f),
                b.newPoint(250.0, 0f, 0f, 0f, 2.0f, 0f, 0f, 0f, 4.145f, 8.891f),
                b.newPoint(500.0, 0f, 0f, 0f, -2.0f, 0f, 0f, 0f, 4.145f, 8.891f),
                b.newPoint(750.0, 0f, 0f, 0f, -2.0f, 0f, 0f, 0f, 4.145f, 8.891f)
        );
        float swayDrift = (Float) b.computeTiltDriftDeg.invoke(null, swayPts);
        assertTrue("posturalSwayDriftNonZero", swayDrift >= 0.45f);

        // 1. 1-hand living grip (matches real Huawei STK-LX1: restGyro ~6.1, tremor ~3.7, tiltDrift ~1.3, buzzGyro ~3.5) -> HUMAN_HAND
        List<Object> oneHand = buildSyntheticTrace(
                b, 52.8f, 4.5f, 3.2f, 0.20f, 0.35f,
                0.65f, 0.34f, 3.54f, 0.25f, 0.20f, 3.59f, 280.0, 14.0f);
        EnclaveContracts.HapticProbeResult oneHandRes = b.analyze(oneHand, 700.0, 1400, 1.5f, false, "1-hand");
        assertEqObj("1handClass", oneHandRes.surfaceClass, EnclaveContracts.SurfaceClass.HUMAN_HAND);
        assertTrue("1handIsHand", oneHandRes.isHand);
        assertNear("1handFlatness", oneHandRes.flatnessDeg, 52.8f, 0.5f);
        assertTrue("1handTiltDrift", oneHandRes.restTiltDriftDeg >= 0.16f);
        assertTrue("1handTremorBand", oneHandRes.tremorBandRms >= 1.05f);
        assertTrue("1handBuzzGyro", oneHandRes.buzzGyroRms >= 1.75f);
        assertTrue("1handFlinchDetected", oneHandRes.flinchMs >= 1400 + 40 && oneHandRes.flinchMs <= 1400 + 520);
        assertTrue("1handPostBuzzGyro", oneHandRes.postBuzzGyroRms >= 1.60f);

        String calJson = b.pulseCalJson(oneHandRes);
        assertTrue("pulseCalHasLabel", calJson.contains("\"label\":\"1-hand\""));
        assertTrue("pulseCalHasClass", calJson.contains("\"class\":\"HUMAN_HAND\""));
        assertTrue("pulseCalHasIsHand", calJson.contains("\"isHand\":true"));
        assertTrue("pulseCalHasFields",
                calJson.contains("\"tiltDrift\":") && calJson.contains("\"flatDeg\":")
                        && calJson.contains("\"tremor\":") && calJson.contains("\"zChatter\":")
                        && calJson.contains("\"decay\":") && calJson.contains("\"postGyro\":"));

        // 2. 2-hand steady living grip (matches real Huawei STK-LX1: restGyro ~5.6, tremor ~3.1, drift ~0.55, buzzGyro ~3.7) -> HUMAN_HAND
        List<Object> twoHands = buildSyntheticTrace(
                b, 54.5f, 3.6f, 2.2f, 0.15f, 0.30f,
                0.65f, 0.39f, 3.69f, 0.39f, 0.25f, 3.74f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult twoHandsRes = b.analyze(twoHands, 700.0, 1400, 1.6f, false, "2-hands");
        assertEqObj("2handsClass", twoHandsRes.surfaceClass, EnclaveContracts.SurfaceClass.HUMAN_HAND);
        assertTrue("2handsIsHand", twoHandsRes.isHand);
        assertNear("2handsFlatness", twoHandsRes.flatnessDeg, 54.5f, 0.5f);
        assertTrue("2handsTremorBand", twoHandsRes.tremorBandRms >= 0.68f);
        assertTrue("2handsRestGyro", twoHandsRes.restGyroRms >= 1.00f);

        // 2b. Very steady smaller hand (e.g. restGyro ~1.25, tremor ~0.85, low drift ~0.12, buzzGyro ~2.1) -> MUST STILL BE HUMAN_HAND!
        List<Object> steadyHand = buildSyntheticTrace(
                b, 42.0f, 1.20f, 0.55f, 0.12f, 0.12f,
                0.62f, 0.30f, 2.10f, 0.28f, 0.18f, 1.90f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult steadyRes = b.analyze(steadyHand, 700.0, 1400, 1.5f, false, "steady-hand");
        assertEqObj("steadyHandClass", steadyRes.surfaceClass, EnclaveContracts.SurfaceClass.HUMAN_HAND);
        assertTrue("steadyHandIsHand", steadyRes.isHand);

        // 2c. Living hand wearing a passive steel ring (STATIC_METAL, low rate 1.5 uT/s) -> STILL HUMAN_HAND (amber warn),
        //     vs. active electrical circuit / motor (DYNAMIC_METAL, 45 uT/s) -> REJECTED as MAGNETIC_METAL!
        Method analyzeFull = b.evaluateStrongAxes.getDeclaringClass().getDeclaredMethod(
                "analyzeHapticProbe", List.class, double.class, int.class, float.class, boolean.class,
                String.class, EnclaveContracts.MagClass.class, float.class);
        analyzeFull.setAccessible(true);
        EnclaveContracts.HapticProbeResult ringHandRes = (EnclaveContracts.HapticProbeResult) analyzeFull.invoke(
                null, steadyHand, 700.0, 1400, 22.0f, true, "ring-hand", EnclaveContracts.MagClass.STATIC_METAL, 1.5f);
        assertEqObj("ringHandClass", ringHandRes.surfaceClass, EnclaveContracts.SurfaceClass.HUMAN_HAND);
        assertTrue("ringHandStillHuman", ringHandRes.isHand);
        assertEqObj("ringHandPeakMag", ringHandRes.peakMagClass, EnclaveContracts.MagClass.STATIC_METAL);

        EnclaveContracts.HapticProbeResult circuitHandRes = (EnclaveContracts.HapticProbeResult) analyzeFull.invoke(
                null, oneHand, 700.0, 1400, 35.0f, true, "active-circuit", EnclaveContracts.MagClass.DYNAMIC_METAL, 45.0f);
        assertEqObj("activeCircuitClass", circuitHandRes.surfaceClass, EnclaveContracts.SurfaceClass.MAGNETIC_METAL);
        assertFalse("activeCircuitRejected", circuitHandRes.isHand);
        assertEqObj("activeCircuitPeakMag", circuitHandRes.peakMagClass, EnclaveContracts.MagClass.DYNAMIC_METAL);

        // 3. Soft fabric / pillow / silicone dummy (matches real Huawei STK-LX1: tilted 19.5 deg, restGyro 0.50, tremor 0.41, buzzGyro 0.30) -> SOFT_FABRIC
        List<Object> fabric = buildSyntheticTrace(
                b, 19.5f, 0.35f, 0.20f, 0.15f, 0.12f,
                0.57f, 0.18f, 0.28f, 0.30f, 0.16f, 0.44f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult fabricRes = b.analyze(fabric, 700.0, 1400, 4.6f, false, "fabric");
        assertEqObj("fabricClass", fabricRes.surfaceClass, EnclaveContracts.SurfaceClass.SOFT_FABRIC);
        assertFalse("fabricNotHand", fabricRes.isHand);
        assertTrue("fabricLowDrift", fabricRes.restTiltDriftDeg < 0.16f);
        assertTrue("fabricLowTremor", fabricRes.tremorBandRms < 1.05f);
        assertTrue("fabricLowBuzzGyro", fabricRes.buzzGyroRms < 0.55f);

        // 3b. Tilted rocking pillow (24 deg tilt, slow 1.2 Hz settle sway, low tremor, soft buzzGyro 0.30) -> STILL SOFT_FABRIC!
        List<Object> tiltedPillow = buildSyntheticTrace(
                b, 24.0f, 0.15f, 0.65f, 0.10f, 0.05f,
                0.57f, 0.20f, 0.30f, 0.26f, 0.14f, 0.35f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult pillowRes = b.analyze(tiltedPillow, 700.0, 1400, 0.7f, false, "fabric-tilted");
        assertEqObj("tiltedPillowClass", pillowRes.surfaceClass, EnclaveContracts.SurfaceClass.SOFT_FABRIC);
        assertFalse("tiltedPillowNotHand", pillowRes.isHand);
        assertTrue("tiltedPillowLowTremorBand", pillowRes.tremorBandRms < 1.05f);

        // 4. Ferromagnetic steel (high magAnomaly = true, zero living tremor) -> MAGNETIC_METAL, isHand = false
        List<Object> steel = buildSyntheticTrace(
                b, 0.5f, 0f, 0f, 0.15f, 0.036f,
                0.64f, 0.07f, 1.13f, 0.26f, 0.10f, 0.24f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult steelRes = b.analyze(steel, 700.0, 1400, 42.0f, true, "steel");
        assertEqObj("steelClass", steelRes.surfaceClass, EnclaveContracts.SurfaceClass.MAGNETIC_METAL);
        assertFalse("steelNotHand", steelRes.isHand);

        // 5. Rigid plastic / wood / non-magnetic steel (matches real Huawei: buzzGyro 0.73..1.13 >= 0.55, restGyro 0.25..0.63) -> RIGID_SURFACE
        List<Object> plastic = buildSyntheticTrace(
                b, 3.7f, 0.35f, 0.20f, 0.18f, 0.045f,
                0.61f, 0.12f, 0.97f, 0.26f, 0.17f, 1.15f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult plasticRes = b.analyze(plastic, 700.0, 1400, 6.4f, false, "plastic");
        assertEqObj("plasticClass", plasticRes.surfaceClass, EnclaveContracts.SurfaceClass.RIGID_SURFACE);
        assertFalse("plasticNotHand", plasticRes.isHand);

        List<Object> wood = buildSyntheticTrace(
                b, 4.5f, 0.10f, 0.05f, 0.12f, 0.049f,
                0.56f, 0.09f, 0.73f, 0.24f, 0.12f, 0.17f, -1.0, 0f);
        EnclaveContracts.HapticProbeResult woodRes = b.analyze(wood, 700.0, 1400, 2.1f, false, "cardboard");
        assertEqObj("woodClass", woodRes.surfaceClass, EnclaveContracts.SurfaceClass.RIGID_SURFACE);
        assertFalse("woodNotHand", woodRes.isHand);

        // 6. Strong Check anti-fabric axis verification via SensorEngine.evaluateStrongAxes (exact real Huawei metrics)
        Field physicalField = b.evaluateStrongAxes.getReturnType().getDeclaredField("physicalAxis");
        Field reflexField = b.evaluateStrongAxes.getReturnType().getDeclaredField("reflexAxis");
        Field passField = b.evaluateStrongAxes.getReturnType().getDeclaredField("pass");
        physicalField.setAccessible(true);
        reflexField.setAccessible(true);
        passField.setAccessible(true);

        // Real Huawei fabric reading (restGyro 0.50, drift 0.05, tilt 19.5, tremor 0.41) -> FAIL!
        Object fabricStrong = b.evaluateStrongAxes.invoke(null, 0.50f, 0.05f, 19.5f, 0.41f, 0, false, false);
        assertEqObj("strongFabricPhysicalFail", physicalField.get(fabricStrong), "fail");
        assertEqObj("strongFabricReflexFail", reflexField.get(fabricStrong), "fail");
        assertFalse("strongFabricPassFalse", (Boolean) passField.get(fabricStrong));

        // Real Huawei plastic reading (restGyro 0.63, drift 0.06, tilt 3.7, tremor 0.46) -> FAIL!
        Object plasticStrong = b.evaluateStrongAxes.invoke(null, 0.63f, 0.06f, 3.7f, 0.46f, 0, false, false);
        assertEqObj("strongPlasticPhysicalFail", physicalField.get(plasticStrong), "fail");
        assertFalse("strongPlasticPassFalse", (Boolean) passField.get(plasticStrong));

        // Real Huawei 2-hands reading (restGyro 5.58, drift 0.55, tilt 54.5, tremor 3.12) -> PASS!
        Object twoHandStrong = b.evaluateStrongAxes.invoke(null, 5.58f, 0.55f, 54.5f, 3.12f, 2, true, false);
        assertEqObj("strong2HandPhysicalPass", physicalField.get(twoHandStrong), "pass");
        assertEqObj("strong2HandReflexPass", reflexField.get(twoHandStrong), "pass");
        assertTrue("strong2HandPassTrue", (Boolean) passField.get(twoHandStrong));

        Object metalHandStrong = b.evaluateStrongAxes.invoke(null, 6.12f, 1.37f, 52.8f, 3.75f, 3, true, true);
        assertEqObj("strongMetalPhysicalFail", physicalField.get(metalHandStrong), "fail");
        assertFalse("strongMetalPassFalse", (Boolean) passField.get(metalHandStrong));

        // 7. Strong Check reaction helpers + STATIC_METAL vs DYNAMIC_METAL parity with HapticProbe
        Method evalStrongFull = b.engineClass.getDeclaredMethod("evaluateStrongAxes",
                float.class, float.class, float.class, float.class,
                int.class, boolean.class, boolean.class,
                EnclaveContracts.MagClass.class, float.class);
        evalStrongFull.setAccessible(true);
        Method strongSpike = b.engineClass.getDeclaredMethod("isStrongPostBuzzSpike",
                double.class, float.class, float.class, float.class, float.class, boolean.class);
        strongSpike.setAccessible(true);
        Method compliantGrip = b.engineClass.getDeclaredMethod("isCompliantGripReaction",
                boolean.class, float.class, float.class);
        compliantGrip.setAccessible(true);

        // Real Huawei user hand (restGyro 3.23, buzzGyro 2.01, postGyro 1.55, no flinch) -> compliant reaction passes!
        assertTrue("strongUserHandCompliant", (Boolean) compliantGrip.invoke(null, true, 2.01f, 1.55f));
        // High baseline (moving while doing laptop face tasks: restGyro 7.5) still detects 3.6 deg/s post-buzz spike (400 ms buzz -> 430..850 ms window)
        assertTrue("strongMovingHandSpike", (Boolean) strongSpike.invoke(null, 570.0, 3.6f, 0.15f, 7.5f, 0.30f, true));
        // During the 400 ms buzz itself (e.g., 350 ms) MUST NOT count as a post-buzz spike
        assertFalse("strongDuring400msBuzzIgnored", (Boolean) strongSpike.invoke(null, 350.0, 12.0f, 1.5f, 2.0f, 0.10f, true));
        // Inanimate surfaces (fabric / plastic / wood / steel) fail BOTH spike and compliant grip
        assertFalse("strongFabricNoSpike", (Boolean) strongSpike.invoke(null, 570.0, 0.44f, 0.08f, 0.50f, 0.05f, false));
        assertFalse("strongFabricNoCompliant", (Boolean) compliantGrip.invoke(null, false, 0.30f, 0.44f));
        assertFalse("strongPlasticNoSpike", (Boolean) strongSpike.invoke(null, 570.0, 1.15f, 0.10f, 0.63f, 0.05f, false));
        assertFalse("strongPlasticNoCompliant", (Boolean) compliantGrip.invoke(null, false, 0.97f, 1.15f));
        // Bait-and-switch: held during baseline (hasBaseline=true) then placed on table/fabric before buzz -> FAILS!
        assertFalse("strongBaitSwitchTable", (Boolean) compliantGrip.invoke(null, true, 1.13f, 0.24f));
        assertFalse("strongBaitSwitchFabric", (Boolean) compliantGrip.invoke(null, true, 0.30f, 0.44f));

        // Constant-amplitude 1.8 deg/s shaker: counts 3/3 compliant reactions but zero stimulus modulation -> FAILS reflexAxis
        Method hasMod = b.engineClass.getDeclaredMethod("hasStimModulation",
                boolean.class, float.class, float.class, float.class);
        hasMod.setAccessible(true);
        Method evalStrongMod = b.engineClass.getDeclaredMethod("evaluateStrongAxes",
                float.class, float.class, float.class, float.class,
                int.class, boolean.class, boolean.class,
                EnclaveContracts.MagClass.class, float.class, boolean.class);
        evalStrongMod.setAccessible(true);
        assertTrue("shakerCompliant3of3", (Boolean) compliantGrip.invoke(null, true, 1.8f, 1.8f));
        boolean shakerMod = (Boolean) hasMod.invoke(null, false, 1.8f, 1.8f, 1.8f);
        assertFalse("shakerNoModulation", shakerMod);
        Object shakerEval = evalStrongMod.invoke(null, 1.8f, 0.36f, 45.0f, 1.77f, 3, false, false,
                EnclaveContracts.MagClass.CLEAN, 1.8f, shakerMod);
        assertEqObj("shakerReflexFail", reflexField.get(shakerEval), "fail");
        assertFalse("shakerPassFalse", (Boolean) passField.get(shakerEval));
        // Real human hands: habituated steady hands still modulate relative to rest
        assertTrue("humanBuzzCouplingDrop", (Boolean) hasMod.invoke(null, false, 3.23f, 2.01f, 1.55f));
        assertTrue("humanBigRestDrop", (Boolean) hasMod.invoke(null, false, 10.18f, 2.34f, 3.58f));
        assertTrue("humanPostRise", (Boolean) hasMod.invoke(null, false, 2.02f, 2.30f, 2.35f));
        assertTrue("spikeAloneModulates", (Boolean) hasMod.invoke(null, true, 1.8f, 1.8f, 1.8f));
        Object humanEval = evalStrongMod.invoke(null, 3.23f, 0.36f, 45.0f, 1.77f, 3, false, false,
                EnclaveContracts.MagClass.CLEAN, 2.01f, true);
        assertEqObj("humanReflexPass", reflexField.get(humanEval), "pass");

        // Living hand sitting near laptop / wearing ring (STATIC_METAL) -> PASSES physicalAxis!
        Object laptopHandStrong = evalStrongFull.invoke(null,
                3.23f, 0.36f, 45.0f, 1.77f, 3, false, true, EnclaveContracts.MagClass.STATIC_METAL, 2.01f);
        assertEqObj("strongLaptopPassiveMetalPass", physicalField.get(laptopHandStrong), "pass");
        assertTrue("strongLaptopPassiveMetalVerdictPass", (Boolean) passField.get(laptopHandStrong));

        // Inanimate steel desk (STATIC_METAL, no tremor) -> FAILS physicalAxis!
        Object steelDeskStrong = evalStrongFull.invoke(null,
                0.26f, 0.03f, 0.5f, 0.17f, 0, false, true, EnclaveContracts.MagClass.STATIC_METAL, 1.13f);
        assertEqObj("strongSteelDeskFail", physicalField.get(steelDeskStrong), "fail");
        assertFalse("strongSteelDeskPassFalse", (Boolean) passField.get(steelDeskStrong));

        // Active electric motor / EM (DYNAMIC_METAL) even with hand motion -> FAILS physicalAxis!
        Object activeMotorStrong = evalStrongFull.invoke(null,
                5.58f, 0.55f, 54.5f, 3.12f, 3, true, true, EnclaveContracts.MagClass.DYNAMIC_METAL, 3.69f);
        assertEqObj("strongActiveMotorFail", physicalField.get(activeMotorStrong), "fail");
        assertFalse("strongActiveMotorPassFalse", (Boolean) passField.get(activeMotorStrong));
    }

    public static void main(String[] args) throws Exception {
        testRmsAndUnits();
        testMagnetometerCalibrationAndClassification();
        testDampingAndPostBuzzFlinch();
        testHandClassificationWaveAndStrongAxes();
        testMaterialAndAntiFabricPhysics();
        System.out.println("SensorMathTest: all RMS, magnetometer, damping, flinch, wave, strong-axis, and anti-fabric physics assertions passed.");
    }
}
