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

import java.util.Locale;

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
    /** Lead-in, ring-down and scheduling slack on top of the buzz before a probe counts as lost. */
    private static final int PROBE_SLACK_MS = 6000;
    /** The protocol gives a verdict 60 s after start. */
    private static final int STRONG_TIMEOUT_MS = 60000;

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

    private final Runnable probeTimeout = () -> abortProbe("NO RESULT · probe timed out");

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
            magRate.setText(format("Δ — µT   %.1f µT/s", s.rateUtPerSec));
            banner(magBanner, "CALIBRATING · HOLD STILL", MUTED);
            return;
        }
        magRate.setText(format("Δ %.1f µT   %.1f µT/s", s.deltaUt, s.rateUtPerSec));
        int color = EnclaveViews.magColor(s.classification);
        magNumber.setTextColor(color);
        switch (s.classification) {
            case STATIC_METAL:
                banner(magBanner, "STATIC METAL · RING / WATCH / STEEL", color);
                break;
            case DYNAMIC_METAL:
                banner(magBanner, "DYNAMIC MOTOR · MOVING MAGNET / SERVO", color);
                break;
            default:
                banner(magBanner, "CLEAN · HUMAN HAND / EARTH FIELD", color);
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
        banner(probeBanner, "TESTING · HOLD THE PHONE STILL", TEXT);
        probeDetail.setText("Starting…");
        handler.postDelayed(probeTimeout, ms + PROBE_SLACK_MS);

        engine.runHapticProbe(ms, new EnclaveContracts.ProbeListener() {
            @Override
            public void onPhase(String message) {
                ui(() -> {
                    if (probeRunning && generation == probeGeneration) probeDetail.setText(message);
                });
            }

            @Override
            public void onComplete(EnclaveContracts.HapticProbeResult result) {
                ui(() -> {
                    if (probeRunning && generation == probeGeneration) showProbe(result);
                });
            }
        });
    }

    private void showProbe(EnclaveContracts.HapticProbeResult r) {
        endProbe();
        if (r.sampleCount <= 0) {
            banner(probeBanner, "NO IMU DATA", WARN);
            probeDetail.setText(r.summary);
            return;
        }
        if (!r.isHand) {
            banner(probeBanner, "RIGID TABLE", ACCENT);
        } else if (r.magAnomaly) {
            banner(probeBanner, "HAND + MAGNETIC WARN", WARN);
        } else {
            banner(probeBanner, "LIVE HUMAN HAND", PASS);
        }
        probeDetail.setText(format("%s\n%s\nbuzz %d ms · %d samples @ %.0f Hz · damping %.2f%s",
                r.title, r.summary, r.buzzMs, r.sampleCount, r.sampleRateHz, r.dampingRatio,
                r.magAnomaly ? " · magnetic anomaly" : ""));
        restGyro.setText(format("%.2f °/s", r.restGyroRms));
        restAccel.setText(format("%.3f m/s²", r.restAccelRms));
        buzzRms.setText(format("%.2f", r.buzzRms));
        ringDown.setText(format("%.2f", r.ringDownRms));
        flinch.setText(r.flinchMs < 0 ? "none" : r.flinchMs + " ms");
        peakMag.setText(format("%.1f µT", r.peakMagDeltaUt));
        wave.showCapture(r.wave, format("%d ms buzz probe", r.buzzMs));
    }

    private void abortProbe(String reason) {
        if (!probeRunning) return;
        probeGeneration++;
        endProbe();
        banner(probeBanner, reason, WARN);
        probeDetail.setText("Run the test again.");
    }

    private void endProbe() {
        probeRunning = false;
        handler.removeCallbacks(probeTimeout);
        updateControls();
    }

    private void clearMetrics() {
        for (TextView v : new TextView[]{restGyro, restAccel, buzzRms, ringDown, flinch, peakMag}) {
            v.setText("—");
        }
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
        add(card, cardTitle("RAW MAGNETOMETER", "AKM09918 · µT"), 0);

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
    }

    private void applyHardwareAvailability() {
        if (!engine.hasMagnetometer()) banner(magBanner, "NO MAGNETOMETER ON THIS PHONE", WARN);
        if (!engine.hasGyro()) banner(probeBanner, "NO GYROSCOPE ON THIS PHONE", WARN);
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
        boolean idle = !probeRunning && !strongActive;
        enable(runButton, idle);
        enable(longToggle, idle);
        enable(shortToggle, idle);
        enable(zeroButton, idle && engine.hasMagnetometer());
        runButton.setText(probeRunning ? "Testing…"
                : strongActive ? "Strong Check running…" : "Run Haptic Test");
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
}
