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
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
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
import static com.pulse.enclave.EnclaveViews.ACCENT_INK;
import static com.pulse.enclave.EnclaveViews.BG;
import static com.pulse.enclave.EnclaveViews.BORDER;
import static com.pulse.enclave.EnclaveViews.CARD;
import static com.pulse.enclave.EnclaveViews.FAINT;
import static com.pulse.enclave.EnclaveViews.INK;
import static com.pulse.enclave.EnclaveViews.INK_2;
import static com.pulse.enclave.EnclaveViews.INSET;
import static com.pulse.enclave.EnclaveViews.MUTED;
import static com.pulse.enclave.EnclaveViews.PASS;
import static com.pulse.enclave.EnclaveViews.PASS_INK;
import static com.pulse.enclave.EnclaveViews.WARN;
import static com.pulse.enclave.EnclaveViews.WARN_FILL;
import static com.pulse.enclave.EnclaveViews.WHITE;

/**
 * Calm light demo screen over {@link SensorEngine} (sensors and vibrator) and {@link PulseWsServer}
 * (browser link). The default view is one hero check card; the engineering tools (raw
 * magnetometer, material calibration, haptic debug) sit behind the "Demo lab" toggle. Every engine
 * and server callback is marshalled onto the UI thread.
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
    private static final int STIMULI = EnclaveViews.SignatureRingView.STIMULI;

    /** What the hero card is showing. */
    private static final int HERO_IDLE = 0;
    private static final int HERO_PROBING = 1;
    private static final int HERO_STRONG = 2;
    private static final int HERO_PASS = 3;
    private static final int HERO_REJECT = 4;
    private static final int HERO_STOPPED = 5;
    /** Plain-English phases of a standalone check, in the order the engine reports them. */
    private static final String[] HERO_PHASES = {
            "Settling…", "Feeling your hand's grip…", "Checking response…"};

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
    private String strongCtx = "";

    // Link and field state shown by the two status pills.
    private boolean browserConnected;
    private boolean serverFailed;
    private boolean magCalibrated;
    private EnclaveContracts.MagClass magClass = EnclaveContracts.MagClass.CLEAN;

    // Hero card state: everything the card shows is derived from these in renderHero().
    private int heroMode = HERO_IDLE;
    private int heroPhaseCalls;
    private int heroBuzz;
    private boolean heroSigned;
    private String heroTitle = "";
    private String heroSub = "";
    private int ringState = -1;

    private ScrollView scroll;
    private LinearLayout demoContainer;
    private LinearLayout labContainer;
    private Button labToggle;
    private boolean labOpen;

    private TextView linkPill;
    private TextView fieldChip;
    private TextView serverError;
    private EnclaveViews.StepperView stepper;
    private EnclaveViews.SignatureRingView ring;
    private TextView heroHeadline;
    private TextView heroSubtitle;
    private Button heroCta;
    private TextView zeroLink;

    private LinearLayout evidenceBody;
    private TextView evidenceSummary;
    private TextView evidenceChevron;
    private boolean evidenceOpen;
    private boolean evidenceHas;
    private String evidenceHead = "Awaiting check";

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

    private final Runnable probeTimeout = () -> abortProbe("NO RESULT · probe timed out",
            "The check didn't finish. Please try again.");
    private Runnable pendingProbeStart;

    private final Runnable strongTimeout = () -> {
        if (!strongActive) return;
        engine.cancelStrongCheck();
        showStrongStopped("Check timed out.", "The check did not finish within 60 seconds.");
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
        // Dark clock, battery and navigation icons on the light bars.
        View decor = window.getDecorView();
        decor.setSystemUiVisibility(decor.getSystemUiVisibility()
                | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);

        engine = new SensorEngine(getApplicationContext(), BuildConfig.DEVICE_KEY);
        setContentView(buildUi());
        applyHardwareAvailability();
        renderHero();
        updateControls();

        engine.setTelemetryListener(this);
        server = new PulseWsServer(BuildConfig.WS_PORT, engine, this);
        server.setForeground(false); // flipped to true by onResume()
        server.start();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        PulseWsServer fgServer = server;
        if (fgServer != null) fgServer.setForeground(true);
        startSensors();
    }

    @Override
    protected void onPause() {
        resumed = false;
        PulseWsServer bgServer = server;
        if (bgServer != null) bgServer.setForeground(false);
        abortProbe("INTERRUPTED · app left the foreground",
                "The app left the screen during the check. Try again.");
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

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (labOpen) {
            setLabOpen(false);
            return;
        }
        super.onBackPressed();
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

    private void keepAwake(boolean on) {
        if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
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
        magCalibrated = s.calibrated;
        magClass = s.classification;
        updateFieldChip();

        magNumber.setText(format("%.1f", s.magUt));
        magXyz.setText(format("X %+.1f  Y %+.1f  Z %+.1f", s.x, s.y, s.z));
        magGauge.setReading(s);
        if (!s.calibrated) {
            magNumber.setTextColor(INK);
            magRate.setText(format("DC Δ — µT  ·  EM %.1f µT/s", s.rateUtPerSec));
            banner(magBanner, "CALIBRATING · HOLD STILL", MUTED);
            return;
        }
        magRate.setText(format("DC Δ %.1f µT  ·  EM %.1f µT/s", s.deltaUt, s.rateUtPerSec));
        int color = EnclaveViews.magColor(s.classification);
        magNumber.setTextColor(ink(color));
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

    /** Zeroing is only offered while idle, so nobody can calibrate a magnet away mid-signature. */
    private void zeroField() {
        if (probeRunning || strongActive || !engine.hasMagnetometer()) return;
        engine.zeroMagnetometer();
        banner(magBanner, "CALIBRATING · HOLD STILL", MUTED);
        magCalibrated = false;
        magClass = EnclaveContracts.MagClass.CLEAN;
        updateFieldChip();
    }

    // ---- Haptic probe ----

    /** One standalone hand check; the demo button always buzzes 1.4 s, the lab uses its toggle. */
    private void runProbe(int ms) {
        if (probeRunning || strongActive) return;
        probeRunning = true;
        final int generation = ++probeGeneration;
        keepAwake(true);
        heroMode = HERO_PROBING;
        heroPhaseCalls = 0;
        heroSigned = false;
        renderHero();
        updateControls();
        wave.clearCapture();
        clearMetrics();
        banner(probeBanner, "SETTLING · RELEASE BUTTON & STAY STILL", INK);
        probeDetail.setText("Waiting 0.8 s so tap motion settles…");
        handler.postDelayed(probeTimeout, ms + 800 + PROBE_SLACK_MS);

        pendingProbeStart = () -> {
            pendingProbeStart = null;
            if (!probeRunning || generation != probeGeneration || strongActive) return;
            banner(probeBanner, "TESTING · HOLD THE PHONE STILL", INK);
            probeDetail.setText("Starting…");
            engine.runHapticProbe(ms, probeListener(generation, message -> {
                probeDetail.setText(message);
                if (heroMode == HERO_PROBING) {
                    heroPhaseCalls++;
                    renderHero();
                }
            }, this::showProbe));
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
        showProbeHero(r);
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

    /**
     * Interrupts whichever probe holds the slot and reports it on the card that started it:
     * {@code reason} for the lab, {@code plain} for the hero card.
     */
    private void abortProbe(String reason, String plain) {
        if (!probeRunning) return;
        final int step = calRunningStep;
        probeGeneration++;
        endProbe();
        if (step >= 0) {
            banner(calStatus, reason, WARN);
        } else {
            banner(probeBanner, reason, WARN);
            probeDetail.setText("Run the test again.");
            heroStopped("Check interrupted.", plain);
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
        if (!strongActive) keepAwake(false);
        updateControls();
    }

    private void clearMetrics() {
        for (TextView v : new TextView[]{restGyro, restAccel, buzzRms, ringDown, flinch, peakMag,
                tiltFlat, chatterPost}) {
            v.setText("—");
        }
    }

    // ---- Hero card ----

    /** Turns a finished standalone probe into the verdict on the hero card and its evidence. */
    private void showProbeHero(EnclaveContracts.HapticProbeResult r) {
        if (r.sampleCount < MIN_PROBE_SAMPLES) {
            heroStopped("No reading.",
                    "The motion sensors didn't give a reading. Hold the phone and try again.");
            return;
        }
        EnclaveContracts.MagClass field = r.peakMagClass;
        if (field == EnclaveContracts.MagClass.CLEAN && r.magAnomaly) {
            field = EnclaveContracts.MagClass.STATIC_METAL;
        }
        boolean pass = r.surfaceClass == EnclaveContracts.SurfaceClass.HUMAN_HAND;
        String title;
        String sub;
        switch (r.surfaceClass) {
            case HUMAN_HAND:
                title = "You're human.";
                sub = field == EnclaveContracts.MagClass.STATIC_METAL
                        ? "Living hand confirmed · passive metal (ring or watch) nearby."
                        : "Living tremor and compliant grip confirmed.";
                break;
            case SOFT_FABRIC:
                title = "Soft surface detected.";
                sub = "Damped like flesh, but no living muscle tremor or grip response.";
                break;
            case RIGID_SURFACE:
                title = "Rigid surface detected.";
                sub = "The phone appears to be resting on a hard surface, not held in a hand.";
                break;
            case MAGNETIC_METAL:
                if (field == EnclaveContracts.MagClass.DYNAMIC_METAL) {
                    title = "Active motor or EM field.";
                    sub = "Oscillating electromagnetic field detected near the phone.";
                } else {
                    title = "Metal surface detected.";
                    sub = "Magnetic offset with no living hand tremor.";
                }
                break;
            default:
                heroStopped("Not sure yet.",
                        "The reading was inconclusive. Hold the phone naturally and check again.");
                return;
        }
        heroSigned = false;
        heroTitle = title;
        heroSub = sub;
        heroMode = pass ? HERO_PASS : HERO_REJECT;
        int verdictColor = pass ? PASS : ACCENT;
        setEvidence(format("Body: %s · Field: %s", pass ? "pass" : "fail", fieldWord(field)),
                new Ev("Tremor & sway", format("%.2f °/s at rest · %.1f° drift",
                        r.restGyroRms, r.restTiltDriftDeg), verdictColor),
                new Ev("Grip damping", format("damping %.2f · ring-down %.2f%s", r.dampingRatio,
                        r.ringDownRms, r.flinchMs < 0 ? "" : " · flinch " + r.flinchMs + " ms"),
                        verdictColor),
                new Ev("Magnetic field", format("%s · peak Δ %.1f µT", capitalize(fieldWord(field)),
                        r.peakMagDeltaUt), EnclaveViews.magColor(field)));
        renderHero();
        updateControls();
    }

    private void heroStopped(String title, String sub) {
        heroSigned = false;
        heroTitle = title;
        heroSub = sub;
        heroMode = HERO_STOPPED;
        clearEvidence("No verdict");
        renderHero();
        updateControls();
    }

    /** Draws the whole hero card from the hero state fields, touching the ring only on change. */
    private void renderHero() {
        String title;
        String sub;
        int titleColor = INK;
        int ringTarget;
        int step;
        String s1 = "Checking";
        String s2 = "Verdict";
        boolean passed = false;
        switch (heroMode) {
            case HERO_PROBING:
                title = "Hold still…";
                sub = HERO_PHASES[Math.max(0, Math.min(HERO_PHASES.length - 1, heroPhaseCalls - 1))];
                ringTarget = EnclaveViews.SignatureRingView.RUNNING;
                step = 1;
                break;
            case HERO_STRONG: {
                int n = Math.max(1, Math.min(STIMULI, heroBuzz));
                title = "Living signature";
                sub = format("Hold still in your hand · pulse %d of %d", n, STIMULI);
                ringTarget = EnclaveViews.SignatureRingView.RUNNING;
                step = 1;
                s1 = format("Buzz %d/%d", n, STIMULI);
                s2 = "Signed";
                break;
            }
            case HERO_PASS:
                title = heroTitle;
                sub = heroSub;
                titleColor = PASS_INK;
                ringTarget = EnclaveViews.SignatureRingView.PASSED;
                step = 2;
                passed = true;
                if (heroSigned) {
                    s1 = "Checked";
                    s2 = "Signed";
                }
                break;
            case HERO_REJECT:
                title = heroTitle;
                sub = heroSub;
                titleColor = ACCENT_INK;
                ringTarget = EnclaveViews.SignatureRingView.FAILED;
                step = 2;
                if (heroSigned) s1 = "Checked";
                break;
            case HERO_STOPPED:
                title = heroTitle;
                sub = heroSub;
                titleColor = WARN;
                ringTarget = EnclaveViews.SignatureRingView.STOPPED;
                step = 0;
                break;
            default:
                ringTarget = EnclaveViews.SignatureRingView.IDLE;
                step = 0;
                if (browserConnected) {
                    title = "Ready for Strong check";
                    sub = "Start the check on your laptop while holding this phone in your hand.";
                } else {
                    title = "Prove there's a hand";
                    sub = "Hold the phone naturally and tap below. "
                            + "A quick buzz checks your hand's response.";
                }
                break;
        }
        setRing(ringTarget, false);
        stepper.setStep(step, "Ready", s1, s2);
        stepper.setPassed(passed);
        heroHeadline.setText(title);
        heroHeadline.setTextColor(titleColor);
        heroSubtitle.setText(sub);
    }

    /** Setting RUNNING clears the ring's fired count, so a repeat is skipped unless forced. */
    private void setRing(int state, boolean force) {
        if (!force && ringState == state) return;
        ringState = state;
        ring.setState(state);
    }

    // ---- Evidence card ----

    private static final class Ev {
        final String name;
        final String value;
        final int color;

        Ev(String name, String value, int color) {
            this.name = name;
            this.value = value;
            this.color = color;
        }
    }

    private void setEvidence(String head, Ev... rows) {
        evidenceHas = true;
        evidenceHead = head;
        evidenceBody.removeAllViews();
        for (Ev e : rows) addEvidenceRow(e);
        refreshEvidenceHeader();
    }

    private void clearEvidence(String head) {
        evidenceHas = false;
        evidenceHead = head;
        evidenceBody.removeAllViews();
        TextView none = label("Run a check to see what it measured.", 13, MUTED);
        none.setPadding(0, dp(12), 0, dp(2));
        evidenceBody.addView(none);
        refreshEvidenceHeader();
    }

    private void addEvidenceRow(Ev e) {
        LinearLayout row = column();
        row.setPadding(0, dp(10), 0, dp(10));
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        View dot = new View(this);
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(e.color);
        dot.setBackground(d);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dlp.setMarginEnd(dp(8));
        top.addView(dot, dlp);
        TextView name = label(e.name, 14, INK);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        top.addView(name);
        add(row, top, 0);
        TextView value = label(e.value, 13, MUTED);
        value.setPadding(dp(16), 0, 0, 0);
        value.setTextIsSelectable(true);
        add(row, value, 2);

        if (evidenceBody.getChildCount() > 0) evidenceBody.addView(divider());
        evidenceBody.addView(row);
    }

    private void toggleEvidence() {
        evidenceOpen = !evidenceOpen;
        evidenceBody.setVisibility(evidenceOpen ? View.VISIBLE : View.GONE);
        refreshEvidenceHeader();
    }

    private void refreshEvidenceHeader() {
        evidenceSummary.setText(evidenceHas && !evidenceOpen
                ? evidenceHead + " · Tap to inspect" : evidenceHead);
        evidenceChevron.setText(evidenceOpen ? "▴" : "▾");
    }

    private View divider() {
        View v = new View(this);
        v.setBackgroundColor(BORDER);
        v.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
        return v;
    }

    private static String fieldWord(EnclaveContracts.MagClass c) {
        switch (c) {
            case STATIC_METAL: return "passive metal";
            case DYNAMIC_METAL: return "active EM";
            default: return "clean";
        }
    }

    private static String capitalize(String s) {
        return s.isEmpty() ? s : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    // ---- Material calibration lab ----

    private void runCalStep() {
        if (probeRunning || strongActive) return;
        probeRunning = true;
        final int generation = ++probeGeneration;
        final int step = calStep;
        calRunningStep = step;
        keepAwake(true);
        updateControls();
        final boolean isSurface = step >= 2;
        final int settleMs = isSurface ? 1300 : 900;
        banner(calStatus, isSurface
                ? "HANDS OFF " + CAL_STEPS[step].tag + " · Settling 1.3 s…"
                : "HOLD STILL " + CAL_STEPS[step].tag + " · Settling 0.9 s…", INK);
        handler.postDelayed(probeTimeout, LONG_BUZZ_MS + settleMs + PROBE_SLACK_MS);

        pendingProbeStart = () -> {
            pendingProbeStart = null;
            if (!probeRunning || generation != probeGeneration || strongActive) return;
            banner(calStatus, "MEASURING " + CAL_STEPS[step].tag + " · Starting…", INK);
            // Always the long buzz, so all six materials are measured under identical conditions.
            engine.runHapticProbe(LONG_BUZZ_MS, CAL_STEPS[step].label, probeListener(generation,
                    message -> banner(calStatus, message, INK),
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
        row.badge.setTextColor(ink(color));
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
            serverFailed = false;
            serverError.setVisibility(View.GONE);
            showLinkPill();
        });
    }

    @Override
    public void onClientChanged(boolean connected, String detail) {
        ui(() -> {
            listening = true;
            serverFailed = false;
            serverError.setVisibility(View.GONE);
            browserConnected = connected;
            showLinkPill();
            if (!connected && strongActive) {
                showStrongStopped("Check cancelled.", "The browser disconnected before the verdict.");
                endStrong();
            }
            if (heroMode == HERO_IDLE) renderHero();
        });
    }

    @Override
    public void onStrongStarted(String nonce, String ctx) {
        ui(() -> {
            abortProbe("INTERRUPTED · Strong Check started",
                    "A check from the browser took over.");
            strongActive = true;
            strongNonce = nonce;
            strongCtx = ctx == null ? "" : ctx;
            keepAwake(true);
            startSensors();
            handler.removeCallbacks(strongTimeout);
            handler.postDelayed(strongTimeout, STRONG_TIMEOUT_MS);

            // The live stage check always opens on the clean view, from the top.
            setLabOpen(false);
            clearEvidence("Check running…");
            heroMode = HERO_STRONG;
            heroSigned = true;
            heroBuzz = 0;
            setRing(EnclaveViews.SignatureRingView.RUNNING, true);
            renderHero();
            updateControls();
            scroll.post(() -> scroll.smoothScrollTo(0, 0));
        });
    }

    @Override
    public void onStrongStimulus(int index, String side) {
        ui(() -> {
            if (!strongActive) return;
            heroBuzz = index + 1;
            ring.setFired(index + 1);
            renderHero();
        });
    }

    @Override
    public void onStrongVerdict(EnclaveContracts.StrongVerdict v) {
        ui(() -> {
            if (!strongActive || !v.nonce.equals(strongNonce)) return;
            heroSigned = true;
            heroMode = v.pass ? HERO_PASS : HERO_REJECT;
            if (v.pass) {
                heroTitle = "You're human. Signed.";
                heroSub = magCalibrated && magClass == EnclaveContracts.MagClass.STATIC_METAL
                        ? format("Score %d of 100 · signed · passive metal (ring or watch) nearby.",
                                v.score)
                        : format("Score %d of 100 · signed for browser.", v.score);
            } else {
                heroTitle = rejectHeadline(v);
                heroSub = rejectReason(v);
            }
            boolean reflexOk = "pass".equals(v.reflexAxis);
            boolean physicalOk = "pass".equals(v.physicalAxis);
            String field = magCalibrated ? fieldWord(magClass) : "calibrating";
            setEvidence(format("Body: %s · Field: %s", reflexOk && physicalOk ? "pass" : "fail", field),
                    new Ev("Tremor & sway", axisText(v.physicalAxis, v.physicalNote),
                            physicalOk ? PASS : ACCENT),
                    new Ev("Grip damping", axisText(v.reflexAxis, v.reflexNote)
                            + format(" · %d of %d reactions", v.reactions, STIMULI),
                            reflexOk ? PASS : ACCENT),
                    new Ev("Magnetic field", magCalibrated ? capitalize(field) : "Still calibrating",
                            magCalibrated ? EnclaveViews.magColor(magClass) : FAINT),
                    new Ev("Heartbeat", "na".equals(v.cardioAxis)
                            ? "Not measured · this phone has no pulse sensor" : v.cardioAxis, FAINT),
                    new Ev("Signed verdict", format("%s · score %d of 100",
                            v.pass ? "Pass" : "Reject", v.score), v.pass ? PASS : ACCENT),
                    new Ev("Context", strongCtx.isEmpty() ? "none"
                            : strongCtx.substring(0, Math.min(16, strongCtx.length()))
                            + (strongCtx.length() > 16 ? "…" : ""), FAINT),
                    new Ev("Signature", shortSig(v.sig), FAINT));
            endStrong();
            renderHero();
            updateControls();
        });
    }

    @Override
    public void onError(String message) {
        // An error does not end a running check: it may be about a second, refused client.
        ui(() -> {
            serverError.setText(message);
            serverError.setVisibility(View.VISIBLE);
            if (!listening) {
                serverFailed = true;
                showLinkPill();
            }
        });
    }

    private void showStrongStopped(String title, String detail) {
        heroStopped(title, detail);
    }

    private void endStrong() {
        strongActive = false;
        handler.removeCallbacks(strongTimeout);
        if (!probeRunning) keepAwake(false);
        if (!resumed) stopSensors();
        updateControls();
    }

    /** Plain headline matching the local probe's surface classification when physicality failed. */
    private static String rejectHeadline(EnclaveContracts.StrongVerdict v) {
        if (!"pass".equals(v.physicalAxis) && v.physicalNote != null) {
            String p = v.physicalNote.toLowerCase(Locale.US);
            if (p.contains("active motor") || p.contains("active circuit")) return "Active motor or EM field.";
            if (p.contains("metal surface")) return "Metal surface detected.";
            if (p.contains("soft surface") || p.contains("fabric")) return "Soft surface detected.";
            if (p.contains("rigid surface") || p.contains("stationary surface")) return "Rigid surface detected.";
        }
        return "Could not verify.";
    }

    /** One plain sentence on why the browser check failed: physical surface cause takes priority over reaction count. */
    private static String rejectReason(EnclaveContracts.StrongVerdict v) {
        if (!"pass".equals(v.physicalAxis) && v.physicalNote != null) {
            String p = v.physicalNote.toLowerCase(Locale.US);
            if (p.contains("active motor") || p.contains("active circuit")) {
                return "Oscillating electromagnetic field detected near the phone.";
            }
            if (p.contains("metal surface")) {
                return "Magnetic offset with no living hand tremor.";
            }
            if (p.contains("soft surface") || p.contains("fabric")) {
                return "Damped like flesh, but no living muscle tremor or grip response.";
            }
            if (p.contains("rigid surface") || p.contains("stationary surface")) {
                return "The phone appears to be resting on a hard surface, not held in a hand.";
            }
        }
        String first = !"pass".equals(v.physicalAxis) ? v.physicalNote : v.reflexNote;
        String second = !"pass".equals(v.physicalAxis) ? v.reflexNote : v.physicalNote;
        if (first != null && !first.trim().isEmpty()) return first.trim();
        if (second != null && !second.trim().isEmpty()) return second.trim();
        return "The living signature did not match a hand holding the phone.";
    }

    private static String axisText(String axis, String note) {
        String word = capitalize(String.valueOf(axis));
        return note == null || note.trim().isEmpty() ? word : word + " · " + note.trim();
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
        root.setPadding(dp(16), dp(12), dp(16), dp(24));
        scroll.addView(root, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        buildTopBar(root);

        demoContainer = column();
        add(root, demoContainer, 0);
        buildStatusRow(demoContainer);
        buildHeroCard(demoContainer);
        buildEvidenceCard(demoContainer);
        buildTrustCard(demoContainer);

        labContainer = column();
        labContainer.setVisibility(View.GONE);
        add(root, labContainer, 0);
        TextView labNote = label("Engineering tools · raw sensor readings stay on this phone.",
                13, MUTED);
        add(labContainer, labNote, 0);
        buildMagCard(labContainer);
        buildCalCard(labContainer);
        buildProbeCard(labContainer);

        styleLabToggle();
        return scroll;
    }

    private void buildTopBar(LinearLayout root) {
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(0, 0, 0, dp(12));
        add(root, bar, 0);

        EnclaveViews.PulseWordmarkView wordmark = new EnclaveViews.PulseWordmarkView(this);
        bar.addView(wordmark, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        View spacer = new View(this);
        bar.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        labToggle = button("Demo lab", 13);
        labToggle.setMinWidth(0);
        labToggle.setMinimumWidth(0);
        labToggle.setMinHeight(dp(40));
        labToggle.setMinimumHeight(dp(40));
        labToggle.setPadding(dp(16), 0, dp(16), 0);
        labToggle.setOnClickListener(v -> setLabOpen(!labOpen));
        bar.addView(labToggle, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)));
    }

    /** The one switch between the clean demo and the engineering tools. */
    private void setLabOpen(boolean open) {
        labOpen = open;
        demoContainer.setVisibility(open ? View.GONE : View.VISIBLE);
        labContainer.setVisibility(open ? View.VISIBLE : View.GONE);
        styleLabToggle();
        scroll.scrollTo(0, 0);
    }

    private void styleLabToggle() {
        labToggle.setText(labOpen ? "← Demo" : "Demo lab");
        labToggle.setTextColor(labOpen ? WHITE : INK_2);
        labToggle.setTypeface(labOpen ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        labToggle.setBackground(pressable(
                labOpen ? box(INK, INK, 20, 1) : box(CARD, BORDER, 20, 1),
                labOpen ? 0x33FFFFFF : EnclaveViews.alpha(INK, 0x14)));
    }

    private void buildStatusRow(LinearLayout parent) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        add(parent, row, 0);

        linkPill = statusPill();
        row.addView(linkPill);
        fieldChip = statusPill();
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMarginStart(dp(8));
        row.addView(fieldChip, lp);
        fieldChip.setOnClickListener(v -> {
            if (magClass == EnclaveContracts.MagClass.STATIC_METAL) zeroField();
        });

        serverError = label("", 12, ACCENT_INK);
        serverError.setVisibility(View.GONE);
        add(parent, serverError, 6);

        showLinkPill();
        updateFieldChip();
    }

    private TextView statusPill() {
        TextView v = label("", 12, MUTED);
        v.setPadding(dp(12), dp(6), dp(12), dp(6));
        v.setSingleLine(true);
        return v;
    }

    private void showLinkPill() {
        if (serverFailed) {
            stylePill(linkPill, "●  Port error", EnclaveViews.alpha(ACCENT, 0x1A),
                    EnclaveViews.alpha(ACCENT, 0x55), ACCENT_INK);
        } else if (browserConnected) {
            stylePill(linkPill, "●  Connected to browser", EnclaveViews.alpha(PASS, 0x1A),
                    EnclaveViews.alpha(PASS, 0x55), PASS_INK);
        } else {
            stylePill(linkPill, "●  Standalone · USB ready", CARD, BORDER, MUTED);
        }
    }

    /** Plain-English field state, never a raw number. */
    private void updateFieldChip() {
        if (fieldChip == null) return;
        boolean clickable = false;
        if (!engine.hasMagnetometer()) {
            stylePill(fieldChip, "No magnetometer", CARD, BORDER, MUTED);
        } else if (!magCalibrated) {
            stylePill(fieldChip, "Calibrating…", CARD, BORDER, MUTED);
        } else {
            switch (magClass) {
                case STATIC_METAL:
                    stylePill(fieldChip, "Passive metal", EnclaveViews.alpha(WARN_FILL, 0x26),
                            EnclaveViews.alpha(WARN_FILL, 0x66), WARN);
                    clickable = true;
                    break;
                case DYNAMIC_METAL:
                    stylePill(fieldChip, "Active EM", EnclaveViews.alpha(ACCENT, 0x1A),
                            EnclaveViews.alpha(ACCENT, 0x55), ACCENT_INK);
                    break;
                default:
                    stylePill(fieldChip, "Field clean", EnclaveViews.alpha(PASS, 0x1A),
                            EnclaveViews.alpha(PASS, 0x55), PASS_INK);
                    break;
            }
        }
        fieldChip.setClickable(clickable);
        updateControls();
    }

    /** Restyles only on change, because the magnetometer feeds this many times a second. */
    private void stylePill(TextView v, String text, int fill, int stroke, int textColor) {
        String key = text + fill + stroke + textColor;
        if (key.equals(v.getTag())) return;
        v.setTag(key);
        v.setText(text);
        v.setTextColor(textColor);
        v.setBackground(box(fill, stroke, 20, 1));
    }

    private void buildHeroCard(LinearLayout parent) {
        LinearLayout card = column();
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        card.setBackground(box(CARD, BORDER, 18, 1));
        add(parent, card, 14);

        stepper = new EnclaveViews.StepperView(this);
        add(card, stepper, 0);

        ring = new EnclaveViews.SignatureRingView(this);
        add(card, ring, 8);

        heroHeadline = centered(label("", 24, INK));
        heroHeadline.setTypeface(Typeface.DEFAULT_BOLD);
        heroHeadline.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(card, heroHeadline, 8);

        // Three reserved lines keep the card the same height from idle to verdict.
        heroSubtitle = centered(label("", 14, MUTED));
        heroSubtitle.setMinLines(3);
        heroSubtitle.setMaxLines(4);
        heroSubtitle.setEllipsize(TextUtils.TruncateAt.END);
        add(card, heroSubtitle, 6);

        heroCta = button("Check my hand", 17);
        heroCta.setTypeface(Typeface.DEFAULT_BOLD);
        heroCta.setTextColor(WHITE);
        heroCta.setBackground(pressable(box(ACCENT, ACCENT, 26, 0), 0x33FFFFFF));
        heroCta.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52)));
        heroCta.setOnClickListener(v -> runProbe(LONG_BUZZ_MS));
        add(card, heroCta, 14);

        zeroLink = centered(label("Zero magnetic field", 13, MUTED));
        zeroLink.setPadding(dp(12), dp(10), dp(12), dp(10));
        zeroLink.setPaintFlags(zeroLink.getPaintFlags() | android.graphics.Paint.UNDERLINE_TEXT_FLAG);
        zeroLink.setClickable(true);
        zeroLink.setVisibility(View.GONE);
        zeroLink.setOnClickListener(v -> zeroField());
        add(card, zeroLink, 4);
    }

    private void buildEvidenceCard(LinearLayout parent) {
        LinearLayout card = column();
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setBackground(box(CARD, BORDER, 14, 1));
        add(parent, card, 12);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setClickable(true);
        header.setOnClickListener(v -> toggleEvidence());
        add(card, header, 0);

        LinearLayout text = column();
        header.addView(text, weighted(0));
        TextView title = label("Evidence & details", 15, INK);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        add(text, title, 0);
        evidenceSummary = label("", 13, MUTED);
        add(text, evidenceSummary, 2);
        evidenceChevron = label("▾", 18, MUTED);
        evidenceChevron.setPadding(dp(12), 0, 0, 0);
        header.addView(evidenceChevron);

        evidenceBody = column();
        evidenceBody.setVisibility(View.GONE);
        add(card, evidenceBody, 10);
        clearEvidence("Awaiting check");
    }

    private void buildTrustCard(LinearLayout parent) {
        LinearLayout card = column();
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setBackground(box(CARD, BORDER, 14, 1));
        add(parent, card, 10);

        add(card, label("What left this phone", 12, MUTED), 0);
        String line = "0 bytes of raw sensor data leave this phone.";
        SpannableString statement = new SpannableString(line);
        int end = "0 bytes".length();
        statement.setSpan(new ForegroundColorSpan(PASS_INK), 0, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        statement.setSpan(new StyleSpan(Typeface.BOLD), 0, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        TextView t = label("", 14, INK);
        t.setText(statement);
        add(card, t, 4);
        add(card, label("Only a signed yes/no verdict and score are sent to the browser.", 13, MUTED), 2);
    }

    private void buildMagCard(LinearLayout root) {
        LinearLayout card = card(root);
        add(card, cardTitle("RAW MAGNETOMETER", "AKM09918 · Passive Metal (DC) vs. Active Circuit (EM)"), 0);

        LinearLayout numberRow = new LinearLayout(this);
        numberRow.setBaselineAligned(true);
        magNumber = mono("—", 56, INK);
        magNumber.setIncludeFontPadding(false);
        numberRow.addView(magNumber);
        TextView unit = mono(" µT", 18, MUTED);
        numberRow.addView(unit);
        add(card, numberRow, 10);

        magRate = mono("Δ — µT   — µT/s", 15, INK);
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
        zeroButton.setOnClickListener(v -> zeroField());
        add(card, zeroButton, 10);
    }

    private void buildCalCard(LinearLayout root) {
        LinearLayout card = card(root);
        add(card, cardTitle("MATERIAL CALIBRATION LAB",
                "6-Environment Threshold Discovery · 1.4 s buzz"), 0);

        calPill = mono("", 12, INK);
        calPill.setPadding(dp(12), dp(6), dp(12), dp(6));
        calPill.setBackground(box(INSET, BORDER, 20, 1));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        card.addView(calPill, lp);

        calTitle = label("", 15, INK);
        calTitle.setTypeface(Typeface.DEFAULT_BOLD);
        add(card, calTitle, 10);
        calInstruction = label("", 13, MUTED);
        add(card, calInstruction, 4);

        calMeasure = button("", 16);
        calMeasure.setTypeface(Typeface.DEFAULT_BOLD);
        calMeasure.setTextColor(WHITE);
        calMeasure.setMinHeight(dp(52));
        calMeasure.setMinimumHeight(dp(52));
        calMeasure.setBackground(pressable(box(INK, INK, 14, 0), 0x33FFFFFF));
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
        TextView name = mono(tag, 12, INK);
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
            cells[i] = mono("", 11, INK);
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
        runButton.setTextColor(WHITE);
        runButton.setMinHeight(dp(56));
        runButton.setMinimumHeight(dp(56));
        runButton.setBackground(pressable(box(ACCENT, ACCENT, 14, 0), 0x33FFFFFF));
        runButton.setOnClickListener(v -> runProbe(buzzMs));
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
        b.setTextColor(selected ? INK : MUTED);
        b.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        b.setBackground(pressable(box(selected ? CARD : INSET, selected ? BORDER : INSET, 10, 1)));
    }

    /** Zeroing is locked during a check, so nobody can calibrate a magnet away mid-signature. */
    private void updateControls() {
        if (runButton == null) return; // still building the screen; onCreate calls this again
        boolean idle = !probeRunning && !strongActive;
        boolean canZero = idle && engine.hasMagnetometer();
        enable(runButton, idle);
        enable(longToggle, idle);
        enable(shortToggle, idle);
        enable(zeroButton, canZero);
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

        enable(heroCta, idle);
        heroCta.setText(strongActive ? "Strong check running…"
                : calRunningStep >= 0 ? "Calibrating…"
                : probeRunning ? "Checking…"
                : heroMode == HERO_STOPPED ? "Try again"
                : heroMode == HERO_PASS || heroMode == HERO_REJECT ? "Check again"
                : "Check my hand");
        boolean offerZero = canZero && magCalibrated && magClass != EnclaveContracts.MagClass.CLEAN;
        zeroLink.setVisibility(offerZero ? View.VISIBLE : View.GONE);
        fieldChip.setEnabled(canZero);
    }

    private static void enable(View v, boolean enabled) {
        v.setEnabled(enabled);
        v.setAlpha(enabled ? 1f : 0.45f);
    }

    // ---- Small view helpers ----

    private int dp(float v) {
        return Math.round(EnclaveViews.dp(this, v));
    }

    private static String format(String pattern, Object... args) {
        return String.format(Locale.US, pattern, args);
    }

    /** Pale tints are unreadable as text on white, so text uses the deeper ink of the colour. */
    private static int ink(int color) {
        return color == PASS ? PASS_INK : color == ACCENT ? ACCENT_INK : color;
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
        TextView t = label(title, 14, INK);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setLetterSpacing(0.08f);
        add(box, t, 0);
        add(box, mono(hardware, 11, MUTED), 2);
        return box;
    }

    private TextView bannerView() {
        TextView v = centered(mono("", 13, INK));
        v.setPadding(dp(10), dp(12), dp(10), dp(12));
        return v;
    }

    /** Restyles only on change, because the magnetometer calls this many times a second. */
    private void banner(TextView v, String text, int color) {
        String key = color + text;
        if (key.equals(v.getTag())) return;
        v.setTag(key);
        v.setText(text);
        v.setTextColor(ink(color));
        v.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        v.setBackground(box(EnclaveViews.alpha(color, 0x1E), EnclaveViews.alpha(color, 0x80), 10, 1));
    }

    private Button button(String text, float sp) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(sp);
        b.setTextColor(INK);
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
        TextView value = mono("—", 16, INK);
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

    /** A dark ripple suits the light buttons. */
    private static RippleDrawable pressable(GradientDrawable shape) {
        return pressable(shape, EnclaveViews.alpha(INK, 0x14));
    }

    private static RippleDrawable pressable(GradientDrawable shape, int rippleColor) {
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), shape, null);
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
