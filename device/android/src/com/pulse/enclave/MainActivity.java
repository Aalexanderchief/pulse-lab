package com.pulse.enclave;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.Arrays;
import java.util.Locale;
import java.util.function.Consumer;

import static com.pulse.enclave.EnclaveViews.ACCENT;
import static com.pulse.enclave.EnclaveViews.BG;
import static com.pulse.enclave.EnclaveViews.BORDER;
import static com.pulse.enclave.EnclaveViews.CARD;
import static com.pulse.enclave.EnclaveViews.INSET;
import static com.pulse.enclave.EnclaveViews.MUTED;
import static com.pulse.enclave.EnclaveViews.PASS;
import static com.pulse.enclave.EnclaveViews.TEXT;
import static com.pulse.enclave.EnclaveViews.WARN;

/**
 * Dark-telemetry screen over {@link SensorEngine} (sensors and vibrator) and {@link PulseWsServer}
 * (browser link). Every engine and server callback is marshalled onto the UI thread.
 */
public class MainActivity extends Activity
        implements EnclaveContracts.TelemetryListener, EnclaveContracts.ServerStatusListener {

    private static final int LONG_BUZZ_MS = 1400;
    private static final int SHORT_BUZZ_MS = 250;
    /** The engine reports fewer samples than this as a failed probe. */
    private static final int MIN_PROBE_SAMPLES = 10;
    /** Lead-in, ring-down and scheduling slack on top of the buzz before a probe counts as lost. */
    private static final int PROBE_SLACK_MS = 6000;
    /** The protocol gives a verdict 60 s after start. */
    private static final int STRONG_TIMEOUT_MS = 60000;

    /** The calibration environments, in the order the user steps through them. */
    private static final CalStep[] CAL_STEPS = {
            new CalStep("1-hand", "1-HAND", "1/6 · One Hand (Natural Grip)",
                    "Hold the phone naturally in ONE hand, away from metal. "
                            + "Tap Measure and stay still."),
            new CalStep("2-hands", "2-HAND", "2/6 · Both Hands (Steady Grip)",
                    "Hold the phone steadily with BOTH hands (tests minimum human tremor). "
                            + "Tap Measure."),
            new CalStep("fabric", "FABRIC", "3/6 · Soft Fabric / Pillow (Fake-Hand Spoof)",
                    "Place the phone on a pillow, bed, sofa, or folded cloth/jacket. "
                            + "Do NOT touch it during the buzz."),
            new CalStep("steel", "STEEL", "4/6 · Steel / Metal Surface",
                    "Place the phone flat on a steel/metal object (frying pan, PC case, radiator, "
                            + "metal tray). Do NOT touch it."),
            new CalStep("plastic", "PLAST", "5/6 · Hard Plastic",
                    "Place the phone flat on hard plastic (box, laptop palmrest, plastic "
                            + "desk/chair). Do NOT touch it."),
            new CalStep("cardboard", "CARD", "6/6 · Cardboard / Hollow Box",
                    "Place the phone flat on a cardboard box or thick notebook. Do NOT touch it."),
    };
    /** Column heads of the comparison table, in the order {@link #showCalRow} fills them. */
    private static final String[] CAL_COLUMNS = {"g", "d°", "b", "z%", "p", "mµT"};

    private final Handler handler = new Handler(Looper.getMainLooper());

    private SensorEngine engine;
    private PulseWsServer server;

    private boolean resumed;
    private boolean destroyed;
    private boolean sensorsRunning;
    private boolean listening;
    private boolean probeRunning;
    private int probeGeneration;
    private int buzzMs = LONG_BUZZ_MS;
    private boolean strongActive;
    private String strongNonce = "";

    private ScrollView scroll;
    private TextView pill;
    private TextView serverError;

    private LinearLayout strongCard;
    private EnclaveViews.SignatureRingView ring;
    private TextView strongTitle;
    private TextView strongCtx;
    private TextView strongStatus;
    private TextView strongDetail;

    private TextView magNumber;
    private TextView magRate;
    private TextView magXyz;
    private TextView magBanner;
    private EnclaveViews.MagGaugeView magGauge;
    private Button zeroButton;

    private Button longToggle;
    private Button shortToggle;
    private Button runButton;
    private EnclaveViews.ImuWaveView wave;
    private TextView probeBanner;
    private TextView probeDetail;
    private TextView restGyro;
    private TextView restAccel;
    private TextView buzzRms;
    private TextView ringDown;
    private TextView flinch;
    private TextView peakMag;
    private TextView tiltFlat;
    private TextView chatterPost;

    private final EnclaveContracts.HapticProbeResult[] calResults =
            new EnclaveContracts.HapticProbeResult[CAL_STEPS.length];
    private final CalRow[] calRows = new CalRow[CAL_STEPS.length];
    /** The step shown on the lab card. */
    private int calStep;
    /** The step being measured, or -1 when no probe or a standalone probe is running. */
    private int calRunningStep = -1;
    private TextView calPill;
    private TextView calTitle;
    private TextView calInstruction;
    private TextView calStatus;
    private Button calMeasure;
    private Button calPrev;
    private Button calNext;
    private Button calReset;

    private final Runnable probeTimeout = () -> abortProbe("NO RESULT · probe timed out");
    private Runnable pendingProbeStart;

    private final Runnable strongTimeout = () -> {
        if (!strongActive) return;
        engine.cancelStrongCheck();
        showStrongStopped("NO VERDICT · timed out", "The check did not finish within 60 s.");
        endStrong();
    };

    // ---- Lifecycle ----

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);
        window.setBackgroundDrawable(new ColorDrawable(BG));

        engine = new SensorEngine(getApplicationContext(), BuildConfig.DEVICE_KEY);
        setContentView(buildUi());
        applyHardwareAvailability();
        updateControls();

        engine.setTelemetryListener(this);
        server = new PulseWsServer(BuildConfig.WS_PORT, engine, this);
        server.start();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        startSensors();
    }

    @Override
    protected void onPause() {
        resumed = false;
        abortProbe("INTERRUPTED · app left the foreground");
        if (!strongActive) stopSensors();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        handler.removeCallbacksAndMessages(null);
        stopServer();
        engine.setTelemetryListener(null);
        engine.cancelStrongCheck();
        stopSensors();
        super.onDestroy();
    }

    /** Off the main thread, because closing a client socket may write to the network. */
    private void stopServer() {
        final PulseWsServer s = server;
        if (s == null) return;
        server = null;
        Thread stopper = new Thread(s::stop, "pulse-ws-stop");
        stopper.start();
        try {
            stopper.join(500);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void startSensors() {
        if (sensorsRunning) return;
        engine.startLiveSensors();
        sensorsRunning = true;
    }

    private void stopSensors() {
        if (!sensorsRunning) return;
        engine.stopLiveSensors();
        sensorsRunning = false;
    }

    private void ui(Runnable action) {
        runOnUiThread(() -> {
            if (!destroyed) action.run();
        });
    }

    // ---- Telemetry ----

    @Override
    public void onMagnetometer(EnclaveContracts.MagSnapshot snap) {
        ui(() -> showMag(snap));
    }

    @Override
    public void onImuSample(long deviceMs, float gyroDps, float accelMs2) {
        ui(() -> wave.addSample(deviceMs, gyroDps, accelMs2));
    }

    private void showMag(EnclaveContracts.MagSnapshot s) {
        magNumber.setText(format("%.1f", s.magUt));
        magXyz.setText(format("X %+.1f  Y %+.1f  Z %+.1f", s.x, s.y, s.z));
        magGauge.setReading(s);
        if (!s.calibrated) {
            magNumber.setTextColor(TEXT);
            magRate.setText(format("DC Δ — µT  ·  EM %.1f µT/s", s.rateUtPerSec));
            banner(magBanner, "CALIBRATING · HOLD STILL", MUTED);
            return;
        }
        magRate.setText(format("DC Δ %.1f µT  ·  EM %.1f µT/s", s.deltaUt, s.rateUtPerSec));
        int color = EnclaveViews.magColor(s.classification);
        magNumber.setTextColor(color);
        switch (s.classification) {
            case STATIC_METAL:
                banner(magBanner, "PASSIVE METAL (DC) · RING / WATCH / STEEL", color);
                break;
            case DYNAMIC_METAL:
                banner(magBanner, "ACTIVE CIRCUIT / MOTOR · EM WAVES DETECTED", color);
                break;
            default:
                banner(magBanner, "CLEAN · LIVING HAND / NO EM CIRCUIT", color);
                break;
        }
    }

    // ---- Haptic probe ----

    private void runProbe() {
        if (probeRunning || strongActive) return;
        probeRunning = true;
        final int generation = ++probeGeneration;
        final int ms = buzzMs;
        updateControls();
        wave.clearCapture();
        clearMetrics();
        banner(probeBanner, "SETTLING · RELEASE BUTTON & STAY STILL", TEXT);
        probeDetail.setText("Waiting 0.8 s so tap motion settles…");
        handler.postDelayed(probeTimeout, ms + 800 + PROBE_SLACK_MS);

        pendingProbeStart = () -> {
            pendingProbeStart = null;
            if (!probeRunning || generation != probeGeneration || strongActive) return;
            banner(probeBanner, "TESTING · HOLD THE PHONE STILL", TEXT);
            probeDetail.setText("Starting…");
            engine.runHapticProbe(ms, probeListener(generation,
                    probeDetail::setText, this::showProbe));
        };
        handler.postDelayed(pendingProbeStart, 800);
    }

    /** Marshals one probe's callbacks to the UI thread and drops those of an abandoned probe. */
    private EnclaveContracts.ProbeListener probeListener(int generation,
            Consumer<String> phase, Consumer<EnclaveContracts.HapticProbeResult> complete) {
        return new EnclaveContracts.ProbeListener() {
            @Override
            public void onPhase(String message) {
                ui(() -> {
                    if (probeRunning && generation == probeGeneration) phase.accept(message);
                });
            }

            @Override
            public void onComplete(EnclaveContracts.HapticProbeResult result) {
                ui(() -> {
                    if (probeRunning && generation == probeGeneration) complete.accept(result);
                });
            }
        };
    }

    private void showProbe(EnclaveContracts.HapticProbeResult r) {
        endProbe();
        if (r.sampleCount <= 0) {
            banner(probeBanner, "NO IMU DATA", WARN);
            probeDetail.setText(r.summary);
            return;
        }
        showSurfaceBanner(r);
        probeDetail.setText(format("%s\n%s\nbuzz %d ms · %d samples @ %.0f Hz · damping %.2f%s",
                r.title, r.summary, r.buzzMs, r.sampleCount, r.sampleRateHz, r.dampingRatio,
                r.magAnomaly ? " · magnetic anomaly" : ""));
        restGyro.setText(format("%.2f °/s", r.restGyroRms));
        restAccel.setText(format("%.3f m/s²", r.restAccelRms));
        buzzRms.setText(format("%.2f", r.buzzRms));
        ringDown.setText(format("%.2f", r.ringDownRms));
        flinch.setText(r.flinchMs < 0 ? "none" : r.flinchMs + " ms");
        peakMag.setText(format("%.1f µT", r.peakMagDeltaUt));
        tiltFlat.setText(format("%.2f° · %.0f°", r.restTiltDriftDeg, r.flatnessDeg));
        chatterPost.setText(format("%.0f%% · %.1f °/s", r.zChatterRatio * 100f, r.postBuzzGyroRms));
        wave.showCapture(r.wave, format("%d ms buzz probe", r.buzzMs));
    }

    private void showSurfaceBanner(EnclaveContracts.HapticProbeResult r) {
        int color = EnclaveViews.surfaceColor(r.surfaceClass);
        switch (r.surfaceClass) {
            case HUMAN_HAND:
                if (r.peakMagClass == EnclaveContracts.MagClass.STATIC_METAL || r.magAnomaly) {
                    banner(probeBanner, "LIVE HUMAN HAND · PASSIVE METAL (RING/WATCH)", WARN);
                } else {
                    banner(probeBanner, "LIVE HUMAN HAND", color);
                }
                break;
            case SOFT_FABRIC:
                banner(probeBanner, "SOFT FABRIC / FAKE SURFACE · REJECTED", color);
                break;
            case MAGNETIC_METAL:
                if (r.peakMagClass == EnclaveContracts.MagClass.DYNAMIC_METAL) {
                    banner(probeBanner, "ACTIVE CIRCUIT / MOTOR EM · REJECTED", color);
                } else {
                    banner(probeBanner, "PASSIVE METAL SURFACE · REJECTED", color);
                }
                break;
            case RIGID_SURFACE:
                banner(probeBanner, "RIGID SURFACE · REJECTED", color);
                break;
            default:
                banner(probeBanner, r.title, color);
                break;
        }
    }

    /** Interrupts whichever probe holds the slot and reports it on the card that started it. */
    private void abortProbe(String reason) {
        if (!probeRunning) return;
        final int step = calRunningStep;
        probeGeneration++;
        endProbe();
        if (step >= 0) {
            banner(calStatus, reason, WARN);
        } else {
            banner(probeBanner, reason, WARN);
            probeDetail.setText("Run the test again.");
        }
    }

    private void endProbe() {
        probeRunning = false;
        calRunningStep = -1;
        if (pendingProbeStart != null) {
            handler.removeCallbacks(pendingProbeStart);
            pendingProbeStart = null;
        }
        handler.removeCallbacks(probeTimeout);
        updateControls();
    }

    private void clearMetrics() {
        for (TextView v : new TextView[]{restGyro, restAccel, buzzRms, ringDown, flinch, peakMag,
                tiltFlat, chatterPost}) {
            v.setText("—");
        }
    }

    // ---- Material calibration lab ----

    private void runCalStep() {
        if (probeRunning || strongActive) return;
        probeRunning = true;
        final int generation = ++probeGeneration;
        final int step = calStep;
        calRunningStep = step;
        updateControls();
        final boolean isSurface = step >= 2;
        final int settleMs = isSurface ? 1300 : 900;
        banner(calStatus, isSurface
                ? "HANDS OFF " + CAL_STEPS[step].tag + " · Settling 1.3 s…"
                : "HOLD STILL " + CAL_STEPS[step].tag + " · Settling 0.9 s…", TEXT);
        handler.postDelayed(probeTimeout, LONG_BUZZ_MS + settleMs + PROBE_SLACK_MS);

        pendingProbeStart = () -> {
            pendingProbeStart = null;
            if (!probeRunning || generation != probeGeneration || strongActive) return;
            banner(calStatus, "MEASURING " + CAL_STEPS[step].tag + " · Starting…", TEXT);
            // Always the long buzz, so all six materials are measured under identical conditions.
            engine.runHapticProbe(LONG_BUZZ_MS, CAL_STEPS[step].label, probeListener(generation,
                    message -> banner(calStatus, message, TEXT),
                    result -> finishCalStep(step, result)));
        };
        handler.postDelayed(pendingProbeStart, settleMs);
    }

    private void finishCalStep(int step, EnclaveContracts.HapticProbeResult r) {
        endProbe();
        // Busy, interrupted and starved probes carry no physics: keep any earlier measurement.
        if (r.sampleCount < MIN_PROBE_SAMPLES) {
            banner(calStatus, r.title + " · " + r.summary, WARN);
            return;
        }
        calResults[step] = r;
        showCalRow(step);

        int next = nextUnmeasuredStep(step);
        if (next < 0) {
            banner(calStatus, "ALL 6 MATERIALS MEASURED — Ready to analyze", PASS);
        } else {
            calStep = next;
            banner(calStatus, "SAVED " + CAL_STEPS[step].tag + " · "
                    + EnclaveViews.surfaceBadge(r.surfaceClass),
                    EnclaveViews.surfaceColor(r.surfaceClass));
        }
        showCalStep();
    }

    /** The first unmeasured step after {@code from}, wrapping round, or -1 if all are measured. */
    private int nextUnmeasuredStep(int from) {
        for (int k = 1; k < CAL_STEPS.length; k++) {
            int i = (from + k) % CAL_STEPS.length;
            if (calResults[i] == null) return i;
        }
        return -1;
    }

    private void selectCalStep(int step) {
        calStep = Math.max(0, Math.min(CAL_STEPS.length - 1, step));
        showCalStep();
    }

    private void resetCalLab() {
        Arrays.fill(calResults, null);
        for (int i = 0; i < CAL_STEPS.length; i++) showCalRow(i);
        banner(calStatus, "READY · FOLLOW THE STEP AND MEASURE", MUTED);
        selectCalStep(0);
    }

    private void showCalStep() {
        CalStep step = CAL_STEPS[calStep];
        int measured = 0;
        for (EnclaveContracts.HapticProbeResult r : calResults) {
            if (r != null) measured++;
        }
        calPill.setText(format("Step %d of %d · %d measured",
                calStep + 1, CAL_STEPS.length, measured));
        calTitle.setText(step.title);
        calInstruction.setText(step.instruction);
        for (int i = 0; i < calRows.length; i++) {
            calRows[i].view.setBackground(box(INSET, i == calStep ? MUTED : BORDER, 8, 1));
        }
        updateControls();
    }

    private void showCalRow(int step) {
        CalRow row = calRows[step];
        EnclaveContracts.HapticProbeResult r = calResults[step];
        if (r == null) {
            row.badge.setText("— pending");
            row.badge.setTextColor(MUTED);
            row.badge.setBackground(null);
            row.values.setVisibility(View.GONE);
            return;
        }
        int color = EnclaveViews.surfaceColor(r.surfaceClass);
        row.badge.setText(EnclaveViews.surfaceBadge(r.surfaceClass));
        row.badge.setTextColor(color);
        row.badge.setBackground(box(EnclaveViews.alpha(color, 0x1E),
                EnclaveViews.alpha(color, 0x80), 6, 1));
        String[] values = {
                compact(r.restGyroRms),
                compact(r.restTiltDriftDeg),
                compact(r.buzzRms),
                format("%.0f", r.zChatterRatio * 100f),
                compact(r.postBuzzGyroRms),
                compact(r.peakMagDeltaUt),
        };
        for (int i = 0; i < values.length; i++) row.cells[i].setText(values[i]);
        row.values.setVisibility(View.VISIBLE);
    }

    /** At most about five characters, so six columns fit a portrait screen. */
    private static String compact(float v) {
        float a = Math.abs(v);
        return format(a < 10f ? "%.2f" : a < 100f ? "%.1f" : "%.0f", v);
    }

    // ---- Server status and Strong Check ----

    @Override
    public void onListening(int port) {
        ui(() -> {
            listening = true;
            serverError.setVisibility(View.GONE);
            showPill("WS :" + port + " · Waiting for browser", MUTED);
        });
    }

    @Override
    public void onClientChanged(boolean connected, String detail) {
        ui(() -> {
            listening = true;
            serverError.setVisibility(View.GONE);
            if (connected) {
                showPill("Connected to browser", PASS);
                return;
            }
            showPill("WS :" + BuildConfig.WS_PORT + " · Waiting for browser", MUTED);
            if (strongActive) {
                showStrongStopped("CHECK CANCELLED", "The browser disconnected before the verdict.");
                endStrong();
            }
        });
    }

    @Override
    public void onStrongStarted(String nonce, String ctx) {
        ui(() -> {
            abortProbe("INTERRUPTED · Strong Check started");
            strongActive = true;
            strongNonce = nonce;
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            startSensors();
            handler.removeCallbacks(strongTimeout);
            handler.postDelayed(strongTimeout, STRONG_TIMEOUT_MS);

            strongCard.setVisibility(View.VISIBLE);
            strongCard.setBackground(box(CARD, ACCENT, 16, 2));
            ring.setState(EnclaveViews.SignatureRingView.RUNNING);
            strongTitle.setText("LIVING SIGNATURE ACTIVE");
            strongTitle.setTextColor(ACCENT);
            strongCtx.setText(ctx == null || ctx.isEmpty()
                    ? "ctx · none" : "ctx " + ctx.substring(0, Math.min(12, ctx.length())) + "…");
            strongStatus.setText("Waiting for stimulus 1/" + EnclaveViews.SignatureRingView.STIMULI);
            strongStatus.setTextColor(TEXT);
            strongDetail.setText("Hold the phone in your hand and stay still.");
            updateControls();
            scroll.smoothScrollTo(0, 0);
        });
    }

    @Override
    public void onStrongStimulus(int index, String side) {
        ui(() -> {
            if (!strongActive) return;
            ring.setFired(index + 1);
            strongStatus.setText(format("Stimulus %d/%d · %s",
                    index + 1, EnclaveViews.SignatureRingView.STIMULI, side));
        });
    }

    @Override
    public void onStrongVerdict(EnclaveContracts.StrongVerdict v) {
        ui(() -> {
            if (!strongActive || !v.nonce.equals(strongNonce)) return;
            int color = v.pass ? PASS : ACCENT;
            strongCard.setBackground(box(CARD, color, 16, 2));
            ring.setState(v.pass ? EnclaveViews.SignatureRingView.PASSED
                    : EnclaveViews.SignatureRingView.FAILED);
            strongTitle.setText("LIVING SIGNATURE COMPLETE");
            strongTitle.setTextColor(color);
            strongStatus.setText((v.pass ? "HUMAN · SIGNED" : "REJECTED") + " · score " + v.score);
            strongStatus.setTextColor(color);
            strongDetail.setText(format(
                    "reflex %s · physical %s · cardio %s\nreactions %d/%d\n%s\n%s\nsig %s",
                    v.reflexAxis, v.physicalAxis,
                    "na".equals(v.cardioAxis) ? "n/a (no PPG)" : v.cardioAxis,
                    v.reactions, EnclaveViews.SignatureRingView.STIMULI,
                    v.reflexNote, v.physicalNote, shortSig(v.sig)));
            endStrong();
        });
    }

    @Override
    public void onError(String message) {
        // An error does not end a running check: it may be about a second, refused client.
        ui(() -> {
            serverError.setText(message);
            serverError.setVisibility(View.VISIBLE);
            if (!listening) showPill("WS :" + BuildConfig.WS_PORT + " · Error", ACCENT);
        });
    }

    private void showStrongStopped(String status, String detail) {
        strongCard.setBackground(box(CARD, WARN, 16, 2));
        ring.setState(EnclaveViews.SignatureRingView.STOPPED);
        strongTitle.setText("LIVING SIGNATURE STOPPED");
        strongTitle.setTextColor(WARN);
        strongStatus.setText(status);
        strongStatus.setTextColor(WARN);
        strongDetail.setText(detail);
    }

    private void endStrong() {
        strongActive = false;
        handler.removeCallbacks(strongTimeout);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (!resumed) stopSensors();
        updateControls();
    }

    private static String shortSig(String sig) {
        if (sig == null || sig.length() <= 20) return String.valueOf(sig);
        return sig.substring(0, 12) + "…" + sig.substring(sig.length() - 8);
    }

    // ---- UI construction ----

    private View buildUi() {
        scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);

        LinearLayout root = column();
        root.setPadding(dp(14), dp(16), dp(14), dp(24));
        scroll.addView(root, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        buildHeader(root);
        buildStrongCard(root);
        buildMagCard(root);
        buildCalCard(root);
        buildProbeCard(root);
        return scroll;
    }

    private void buildHeader(LinearLayout root) {
        TextView title = label("PULSE OS ENCLAVE", 22, TEXT);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setLetterSpacing(0.08f);
        add(root, title, 0);
        add(root, label(BuildConfig.DEVICE_ID + " · Native Hardware Sensors", 13, MUTED), 2);

        pill = mono("", 12, MUTED);
        pill.setPadding(dp(12), dp(7), dp(12), dp(7));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(10);
        root.addView(pill, lp);
        showPill("WS :" + BuildConfig.WS_PORT + " · Waiting for browser", MUTED);

        serverError = mono("", 12, ACCENT);
        serverError.setVisibility(View.GONE);
        add(root, serverError, 6);
    }

    private void buildStrongCard(LinearLayout root) {
        strongCard = card(root);
        strongCard.setGravity(Gravity.CENTER_HORIZONTAL);
        strongCard.setVisibility(View.GONE);

        strongTitle = centered(label("", 14, ACCENT));
        strongTitle.setTypeface(Typeface.DEFAULT_BOLD);
        strongTitle.setLetterSpacing(0.1f);
        add(strongCard, strongTitle, 0);

        ring = new EnclaveViews.SignatureRingView(this);
        add(strongCard, ring, 12);

        strongStatus = centered(mono("", 18, TEXT));
        strongStatus.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        strongStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(strongCard, strongStatus, 12);

        strongCtx = centered(mono("", 12, MUTED));
        add(strongCard, strongCtx, 4);

        strongDetail = centered(mono("", 12, MUTED));
        strongDetail.setTextIsSelectable(true);
        add(strongCard, strongDetail, 8);
    }

    private void buildMagCard(LinearLayout root) {
        LinearLayout card = card(root);
        add(card, cardTitle("RAW MAGNETOMETER", "AKM09918 · Passive Metal (DC) vs. Active Circuit (EM)"), 0);

        LinearLayout numberRow = new LinearLayout(this);
        numberRow.setBaselineAligned(true);
        magNumber = mono("—", 56, TEXT);
        magNumber.setIncludeFontPadding(false);
        numberRow.addView(magNumber);
        TextView unit = mono(" µT", 18, MUTED);
        numberRow.addView(unit);
        add(card, numberRow, 10);

        magRate = mono("Δ — µT   — µT/s", 15, TEXT);
        add(card, magRate, 6);
        magXyz = mono("X —  Y —  Z —", 13, MUTED);
        add(card, magXyz, 2);

        magGauge = new EnclaveViews.MagGaugeView(this);
        add(card, magGauge, 14);

        magBanner = bannerView();
        banner(magBanner, "WAITING FOR MAGNETOMETER", MUTED);
        add(card, magBanner, 12);

        zeroButton = button("Zero in Hand", 15);
        zeroButton.setBackground(pressable(box(INSET, BORDER, 12, 1)));
        zeroButton.setOnClickListener(v -> {
            engine.zeroMagnetometer();
            banner(magBanner, "CALIBRATING · HOLD STILL", MUTED);
        });
        add(card, zeroButton, 10);
    }

    private void buildCalCard(LinearLayout root) {
        LinearLayout card = card(root);
        add(card, cardTitle("MATERIAL CALIBRATION LAB",
                "6-Environment Threshold Discovery · 1.4 s buzz"), 0);

        calPill = mono("", 12, TEXT);
        calPill.setPadding(dp(12), dp(6), dp(12), dp(6));
        calPill.setBackground(box(INSET, BORDER, 20, 1));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        card.addView(calPill, lp);

        calTitle = label("", 15, TEXT);
        calTitle.setTypeface(Typeface.DEFAULT_BOLD);
        add(card, calTitle, 10);
        calInstruction = label("", 13, MUTED);
        add(card, calInstruction, 4);

        calMeasure = button("", 16);
        calMeasure.setTypeface(Typeface.DEFAULT_BOLD);
        calMeasure.setTextColor(BG);
        calMeasure.setMinHeight(dp(52));
        calMeasure.setMinimumHeight(dp(52));
        calMeasure.setBackground(pressable(box(TEXT, TEXT, 14, 0)));
        calMeasure.setOnClickListener(v -> runCalStep());
        add(card, calMeasure, 12);

        LinearLayout controls = new LinearLayout(this);
        calPrev = button("Prev", 14);
        calNext = button("Next", 14);
        calReset = button("Reset Lab", 14);
        calPrev.setOnClickListener(v -> selectCalStep(calStep - 1));
        calNext.setOnClickListener(v -> selectCalStep(calStep + 1));
        calReset.setOnClickListener(v -> resetCalLab());
        for (Button b : new Button[]{calPrev, calNext, calReset}) {
            b.setBackground(pressable(box(INSET, BORDER, 12, 1)));
            controls.addView(b, weighted(controls.getChildCount() == 0 ? 0 : 8));
        }
        add(card, controls, 8);

        calStatus = bannerView();
        calStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(card, calStatus, 10);

        LinearLayout head = new LinearLayout(this);
        head.setPadding(dp(8), 0, dp(8), 0);
        for (String column : CAL_COLUMNS) {
            head.addView(mono(column, 11, MUTED), weighted(0));
        }
        add(card, head, 12);
        for (int i = 0; i < CAL_STEPS.length; i++) {
            calRows[i] = calRow(card, CAL_STEPS[i].tag);
            showCalRow(i);
        }
        add(card, mono("g rest gyro °/s · d tilt drift ° · b buzz RMS · z Z-chatter % · "
                + "p post-buzz gyro °/s · m peak mag Δ µT", 10, MUTED), 8);

        banner(calStatus, "READY · FOLLOW THE STEP AND MEASURE", MUTED);
        showCalStep();
    }

    /** Tag and class badge on one line, the six readouts in aligned columns below. */
    private CalRow calRow(LinearLayout card, String tag) {
        LinearLayout view = column();
        view.setPadding(dp(8), dp(6), dp(8), dp(6));
        add(card, view, 4);

        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView name = mono(tag, 12, TEXT);
        name.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        top.addView(name, weighted(0));
        TextView badge = mono("", 11, MUTED);
        badge.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        badge.setPadding(dp(8), dp(1), dp(8), dp(1));
        top.addView(badge);
        add(view, top, 0);

        LinearLayout values = new LinearLayout(this);
        TextView[] cells = new TextView[CAL_COLUMNS.length];
        for (int i = 0; i < cells.length; i++) {
            cells[i] = mono("", 11, TEXT);
            values.addView(cells[i], weighted(0));
        }
        add(view, values, 3);
        return new CalRow(view, badge, values, cells);
    }

    private void buildProbeCard(LinearLayout root) {
        LinearLayout card = card(root);
        add(card, cardTitle("HAPTIC BODY-RESONANCE", "BMI160 IMU + Vibrator"), 0);

        LinearLayout segmented = new LinearLayout(this);
        segmented.setBackground(box(INSET, BORDER, 12, 1));
        segmented.setPadding(dp(3), dp(3), dp(3), dp(3));
        longToggle = button("1.4 s buzz", 14);
        shortToggle = button("0.25 s buzz", 14);
        longToggle.setOnClickListener(v -> selectBuzz(LONG_BUZZ_MS));
        shortToggle.setOnClickListener(v -> selectBuzz(SHORT_BUZZ_MS));
        segmented.addView(longToggle, weighted(0));
        segmented.addView(shortToggle, weighted(0));
        add(card, segmented, 12);
        selectBuzz(buzzMs);

        runButton = button("Run Haptic Test", 17);
        runButton.setTypeface(Typeface.DEFAULT_BOLD);
        runButton.setTextColor(BG);
        runButton.setMinHeight(dp(56));
        runButton.setMinimumHeight(dp(56));
        runButton.setBackground(pressable(box(ACCENT, ACCENT, 14, 0)));
        runButton.setOnClickListener(v -> runProbe());
        add(card, runButton, 10);

        wave = new EnclaveViews.ImuWaveView(this);
        add(card, wave, 12);

        probeBanner = bannerView();
        banner(probeBanner, "READY · HOLD THE PHONE AND RUN", MUTED);
        add(card, probeBanner, 12);
        probeDetail = mono("", 12, MUTED);
        add(card, probeDetail, 6);

        LinearLayout first = metricRow(card);
        restGyro = metric(first, "Rest gyro");
        restAccel = metric(first, "Rest accel");
        LinearLayout second = metricRow(card);
        buzzRms = metric(second, "Buzz RMS");
        ringDown = metric(second, "Ring-down");
        LinearLayout third = metricRow(card);
        flinch = metric(third, "Post-buzz flinch");
        peakMag = metric(third, "Peak Mag Δ");
        LinearLayout fourth = metricRow(card);
        tiltFlat = metric(fourth, "Tilt drift / Flat");
        chatterPost = metric(fourth, "Z-chatter / Post");
        // Two readings share each of these cells.
        tiltFlat.setTextSize(14);
        chatterPost.setTextSize(14);
    }

    private void applyHardwareAvailability() {
        if (!engine.hasMagnetometer()) banner(magBanner, "NO MAGNETOMETER ON THIS PHONE", WARN);
        if (!engine.hasGyro()) {
            banner(probeBanner, "NO GYROSCOPE ON THIS PHONE", WARN);
            banner(calStatus, "NO GYROSCOPE ON THIS PHONE", WARN);
        }
    }

    private void selectBuzz(int ms) {
        buzzMs = ms;
        styleSegment(longToggle, ms == LONG_BUZZ_MS);
        styleSegment(shortToggle, ms == SHORT_BUZZ_MS);
    }

    private void styleSegment(Button b, boolean selected) {
        b.setSelected(selected);
        b.setTextColor(selected ? TEXT : MUTED);
        b.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        b.setBackground(pressable(box(selected ? BORDER : INSET, selected ? MUTED : INSET, 10, 1)));
    }

    /** Zeroing is locked during a check, so nobody can calibrate a magnet away mid-signature. */
    private void updateControls() {
        if (runButton == null) return; // still building the screen; onCreate calls this again
        boolean idle = !probeRunning && !strongActive;
        enable(runButton, idle);
        enable(longToggle, idle);
        enable(shortToggle, idle);
        enable(zeroButton, idle && engine.hasMagnetometer());
        runButton.setText(probeRunning
                ? (calRunningStep >= 0 ? "Calibration running…" : "Testing…")
                : strongActive ? "Strong Check running…" : "Run Haptic Test");

        enable(calMeasure, idle);
        enable(calPrev, idle && calStep > 0);
        enable(calNext, idle && calStep < CAL_STEPS.length - 1);
        enable(calReset, idle);
        calMeasure.setText(calRunningStep >= 0
                ? format("Measuring Step %d/%d…", calRunningStep + 1, CAL_STEPS.length)
                : strongActive ? "Strong Check running…"
                : probeRunning ? "Haptic Test running…"
                : format("Measure Step %d/%d (1.4 s)", calStep + 1, CAL_STEPS.length));
    }

    private static void enable(View v, boolean enabled) {
        v.setEnabled(enabled);
        v.setAlpha(enabled ? 1f : 0.45f);
    }

    private void showPill(String text, int color) {
        pill.setText("●  " + text);
        pill.setTextColor(color);
        pill.setBackground(box(CARD, color == MUTED ? BORDER : color, 20, 1));
    }

    // ---- Small view helpers ----

    private int dp(float v) {
        return Math.round(EnclaveViews.dp(this, v));
    }

    private static String format(String pattern, Object... args) {
        return String.format(Locale.US, pattern, args);
    }

    private LinearLayout column() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    private LinearLayout card(LinearLayout parent) {
        LinearLayout c = column();
        c.setPadding(dp(16), dp(16), dp(16), dp(16));
        c.setBackground(box(CARD, BORDER, 16, 1));
        add(parent, c, 14);
        return c;
    }

    private static void add(LinearLayout parent, View child, int topDp) {
        ViewGroup.LayoutParams own = child.getLayoutParams();
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                own == null ? ViewGroup.LayoutParams.WRAP_CONTENT : own.height);
        lp.topMargin = Math.round(EnclaveViews.dp(parent.getContext(), topDp));
        parent.addView(child, lp);
    }

    private LinearLayout.LayoutParams weighted(int startMarginDp) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        lp.setMarginStart(dp(startMarginDp));
        return lp;
    }

    private TextView label(String text, float sp, int color) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextSize(sp);
        v.setTextColor(color);
        return v;
    }

    private TextView mono(String text, float sp, int color) {
        TextView v = label(text, sp, color);
        v.setTypeface(Typeface.MONOSPACE);
        v.setFontFeatureSettings("tnum");
        return v;
    }

    private static TextView centered(TextView v) {
        v.setGravity(Gravity.CENTER_HORIZONTAL);
        return v;
    }

    private View cardTitle(String title, String hardware) {
        LinearLayout box = column();
        TextView t = label(title, 14, TEXT);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setLetterSpacing(0.08f);
        add(box, t, 0);
        add(box, mono(hardware, 11, MUTED), 2);
        return box;
    }

    private TextView bannerView() {
        TextView v = centered(mono("", 13, TEXT));
        v.setPadding(dp(10), dp(12), dp(10), dp(12));
        return v;
    }

    /** Restyles only on change, because the magnetometer calls this many times a second. */
    private void banner(TextView v, String text, int color) {
        String key = color + text;
        if (key.equals(v.getTag())) return;
        v.setTag(key);
        v.setText(text);
        v.setTextColor(color);
        v.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        v.setBackground(box(EnclaveViews.alpha(color, 0x1E), EnclaveViews.alpha(color, 0x80), 10, 1));
    }

    private Button button(String text, float sp) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(sp);
        b.setTextColor(TEXT);
        b.setAllCaps(false);
        b.setStateListAnimator(null);
        b.setMinHeight(dp(48));
        b.setMinimumHeight(dp(48));
        b.setPadding(dp(8), dp(8), dp(8), dp(8));
        return b;
    }

    private LinearLayout metricRow(LinearLayout card) {
        LinearLayout row = new LinearLayout(this);
        row.setBaselineAligned(false);
        add(card, row, 8);
        return row;
    }

    private TextView metric(LinearLayout row, String name) {
        LinearLayout cell = column();
        cell.setPadding(dp(10), dp(8), dp(10), dp(8));
        cell.setBackground(box(INSET, BORDER, 10, 1));
        add(cell, label(name, 11, MUTED), 0);
        TextView value = mono("—", 16, TEXT);
        add(cell, value, 2);
        row.addView(cell, weighted(row.getChildCount() == 0 ? 0 : 8));
        return value;
    }

    private GradientDrawable box(int fill, int stroke, float radiusDp, float strokeDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp(radiusDp));
        if (strokeDp > 0) d.setStroke(dp(strokeDp), stroke);
        return d;
    }

    private static RippleDrawable pressable(GradientDrawable shape) {
        return new RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), shape, null);
    }

    private static final class CalStep {
        final String label;
        final String tag;
        final String title;
        final String instruction;

        CalStep(String label, String tag, String title, String instruction) {
            this.label = label;
            this.tag = tag;
            this.title = title;
            this.instruction = instruction;
        }
    }

    private static final class CalRow {
        final LinearLayout view;
        final TextView badge;
        final LinearLayout values;
        final TextView[] cells;

        CalRow(LinearLayout view, TextView badge, LinearLayout values, TextView[] cells) {
            this.view = view;
            this.badge = badge;
            this.values = values;
            this.cells = cells;
        }
    }
}
