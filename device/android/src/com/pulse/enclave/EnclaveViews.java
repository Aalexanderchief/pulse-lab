package com.pulse.enclave;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.SystemClock;
import android.view.View;

import java.util.Locale;

/** Warm-light Pulse palette (matching web/src/index.css) and custom Canvas views for {@link MainActivity}. */
public final class EnclaveViews {
    private EnclaveViews() {}

    static final int BG = 0xFFF7F6F3;
    static final int CARD = 0xFFFFFFFF;
    static final int INSET = 0xFFF2F1ED;
    static final int BORDER = 0xFFE6E4DF;
    static final int INK = 0xFF17181C;
    static final int INK_2 = 0xFF3F4249;
    static final int TEXT = INK;
    static final int MUTED = 0xFF63666E;
    static final int FAINT = 0xFFA3A5AB;
    static final int ACCENT = 0xFFFF5A6E;
    static final int ACCENT_INK = 0xFFC8283D;
    static final int PASS = 0xFF1FAE6B;
    static final int PASS_INK = 0xFF12784A;
    static final int WARN = 0xFF9A5B00;
    static final int WARN_FILL = 0xFFE59724;
    static final int WHITE = 0xFFFFFFFF;

    static float dp(Context c, float v) {
        return v * c.getResources().getDisplayMetrics().density;
    }

    static int alpha(int color, int a) {
        return (color & 0x00FFFFFF) | (a << 24);
    }

    static int magColor(EnclaveContracts.MagClass cls) {
        switch (cls) {
            case STATIC_METAL: return WARN;
            case DYNAMIC_METAL: return ACCENT_INK;
            default: return PASS_INK;
        }
    }

    static int magFillColor(EnclaveContracts.MagClass cls) {
        switch (cls) {
            case STATIC_METAL: return WARN_FILL;
            case DYNAMIC_METAL: return ACCENT;
            default: return PASS;
        }
    }

    static int surfaceColor(EnclaveContracts.SurfaceClass cls) {
        switch (cls) {
            case HUMAN_HAND: return PASS_INK;
            case SOFT_FABRIC:
            case RIGID_SURFACE:
            case MAGNETIC_METAL: return ACCENT_INK;
            default: return WARN;
        }
    }

    static String surfaceBadge(EnclaveContracts.SurfaceClass cls) {
        switch (cls) {
            case HUMAN_HAND: return "HAND";
            case SOFT_FABRIC: return "FABRIC";
            case RIGID_SURFACE: return "RIGID";
            case MAGNETIC_METAL: return "METAL";
            default: return "UNKNOWN";
        }
    }

    private static Paint fillPaint() {
        return new Paint(Paint.ANTI_ALIAS_FLAG);
    }

    private static Paint strokePaint(Context c, float widthDp) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(dp(c, widthDp));
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeJoin(Paint.Join.ROUND);
        return p;
    }

    private static Paint textPaint(Context c, float sizeDp) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setTypeface(Typeface.MONOSPACE);
        p.setTextSize(dp(c, sizeDp));
        return p;
    }

    /** Field-strength bar (live µT, baseline, delta) above a Clean / Static / Dynamic class strip. */
    public static final class MagGaugeView extends View {
        // Display only: mirrors SensorEngine's clean window. The class colour comes from the engine.
        private static final float CLEAN_DELTA_UT = 10f;
        private static final float CLEAN_MAX_UT = 85f;
        private static final String[] LABELS = {"CLEAN", "PASSIVE METAL", "ACTIVE CIRCUIT"};

        private final Paint fill = fillPaint();
        private final Paint border;
        private final Paint line;
        private final Paint text;
        private final RectF rect = new RectF();
        private EnclaveContracts.MagSnapshot snap;

        public MagGaugeView(Context c) {
            super(c);
            border = strokePaint(c, 1f);
            line = strokePaint(c, 2f);
            text = textPaint(c, 11f);
            setContentDescription("Magnetic field gauge, waiting for sensor");
        }

        public void setReading(EnclaveContracts.MagSnapshot s) {
            snap = s;
            setContentDescription(String.format(Locale.US,
                    "Magnetic field %.0f microtesla, delta %.0f, %s",
                    s.magUt, s.deltaUt,
                    s.calibrated ? s.classification.name().replace('_', ' ') : "calibrating"));
            invalidate();
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            setMeasuredDimension(MeasureSpec.getSize(widthSpec), (int) dp(getContext(), 96));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            Context c = getContext();
            float w = getWidth();
            float barTop = dp(c, 22);
            float barBottom = dp(c, 38);
            float radius = dp(c, 8);

            boolean has = snap != null;
            boolean cal = has && snap.calibrated;
            float mag = has ? snap.magUt : 0f;
            float base = cal ? snap.baselineUt : 0f;
            float max = Math.max(150f, (float) Math.ceil(Math.max(mag, base) / 50f) * 50f);

            text.setColor(MUTED);
            text.setTextAlign(Paint.Align.LEFT);
            canvas.drawText(has ? fmt("LIVE %.1f", mag) : "LIVE —", 0, dp(c, 12), text);
            text.setTextAlign(Paint.Align.CENTER);
            canvas.drawText(cal ? fmt("BASE %.1f", base) : "BASE —", w / 2f, dp(c, 12), text);
            text.setTextAlign(Paint.Align.RIGHT);
            canvas.drawText(cal ? fmt("Δ %.1f", snap.deltaUt) : "Δ —", w, dp(c, 12), text);

            fill.setColor(INSET);
            rect.set(0, barTop, w, barBottom);
            canvas.drawRoundRect(rect, radius, radius, fill);
            border.setColor(BORDER);
            rect.inset(dp(c, 0.5f), dp(c, 0.5f));
            canvas.drawRoundRect(rect, radius, radius, border);

            if (has) {
                int barColor = cal ? magFillColor(snap.classification) : FAINT;
                fill.setColor(barColor);
                float fillRight = Math.min(w, Math.max(radius * 2f, w * clamp01(mag / max)));
                rect.set(0, barTop, fillRight, barBottom);
                canvas.drawRoundRect(rect, radius, radius, fill);
            }
            if (cal) {
                float lo = w * clamp01((base - CLEAN_DELTA_UT) / max);
                float hi = w * clamp01(Math.min(base + CLEAN_DELTA_UT, CLEAN_MAX_UT) / max);
                if (hi > lo) {
                    line.setColor(PASS);
                    canvas.drawLine(lo, barBottom + dp(c, 4), hi, barBottom + dp(c, 4), line);
                }
                float bx = w * clamp01(base / max);
                line.setColor(INK);
                canvas.drawLine(bx, barTop - dp(c, 3), bx, barBottom + dp(c, 3), line);
            }
            float limit = w * (CLEAN_MAX_UT / max);
            line.setColor(WARN);
            canvas.drawLine(limit, barTop, limit, barBottom, line);

            text.setColor(MUTED);
            text.setTextAlign(Paint.Align.LEFT);
            canvas.drawText("0", 0, dp(c, 56), text);
            text.setTextAlign(Paint.Align.CENTER);
            canvas.drawText("85", limit, dp(c, 56), text);
            text.setTextAlign(Paint.Align.RIGHT);
            canvas.drawText(fmt("%.0f µT", max), w, dp(c, 56), text);

            float gap = dp(c, 6);
            float segW = (w - 2 * gap) / 3f;
            float segTop = dp(c, 66);
            float segBottom = dp(c, 92);
            float pillRadius = dp(c, 7);
            int active = cal ? snap.classification.ordinal() : -1;
            text.setTextAlign(Paint.Align.CENTER);
            text.setTextSize(dp(c, 10));
            for (int i = 0; i < 3; i++) {
                float left = i * (segW + gap);
                EnclaveContracts.MagClass cls = EnclaveContracts.MagClass.values()[i];
                int fillClr = magFillColor(cls);
                int inkClr = magColor(cls);
                boolean isActive = i == active;

                rect.set(left, segTop, left + segW, segBottom);
                fill.setColor(isActive ? alpha(fillClr, 0x24) : INSET);
                canvas.drawRoundRect(rect, pillRadius, pillRadius, fill);

                border.setColor(isActive ? alpha(inkClr, 0x90) : BORDER);
                rect.inset(dp(c, 0.5f), dp(c, 0.5f));
                canvas.drawRoundRect(rect, pillRadius, pillRadius, border);

                text.setColor(isActive ? inkClr : MUTED);
                text.setFakeBoldText(isActive);
                canvas.drawText(LABELS[i], left + segW / 2f, segTop + dp(c, 17), text);
            }
            text.setFakeBoldText(false);
            text.setTextSize(dp(c, 11));
        }

        private static String fmt(String f, float v) {
            return String.format(Locale.US, f, v);
        }

        private static float clamp01(float v) {
            return v < 0f ? 0f : Math.min(v, 1f);
        }
    }

    /**
     * Scrolling IMU trace (accel as a mirrored envelope, gyro as a line) that can switch to the
     * waveform captured by the last haptic probe. Tap to toggle between the two.
     */
    public static final class ImuWaveView extends View {
        private static final int CAPACITY = 1600;
        private static final long WINDOW_MS = 4000;

        private final long[] times = new long[CAPACITY];
        private final float[] gyro = new float[CAPACITY];
        private final float[] accel = new float[CAPACITY];
        private final float[] bars = new float[CAPACITY * 4];
        private int head;
        private int size;

        private float[] capture;
        private String captureLabel = "";
        private boolean showingCapture;

        private final Paint fill = fillPaint();
        private final Paint grid;
        private final Paint gyroLine;
        private final Paint accelBars;
        private final Paint text;
        private final Path path = new Path();
        private final RectF rect = new RectF();

        public ImuWaveView(Context c) {
            super(c);
            grid = strokePaint(c, 1f);
            grid.setColor(BORDER);
            gyroLine = strokePaint(c, 1.6f);
            accelBars = strokePaint(c, 2f);
            accelBars.setColor(alpha(WARN_FILL, 0x70));
            text = textPaint(c, 10f);
            setContentDescription("Live motion waveform");
            setOnClickListener(v -> toggle());
        }

        public void addSample(long deviceMs, float gyroDps, float accelMs2) {
            if (size > 0) {
                long last = times[(head - 1 + CAPACITY) % CAPACITY];
                if (deviceMs < last - 1000) size = 0; // the clock restarted
            }
            times[head] = deviceMs;
            gyro[head] = finite(gyroDps);
            accel[head] = finite(accelMs2);
            head = (head + 1) % CAPACITY;
            if (size < CAPACITY) size++;
            if (!showingCapture) postInvalidateOnAnimation();
        }

        public void showCapture(float[] wave, String label) {
            if (wave == null || wave.length < 2) {
                clearCapture();
                return;
            }
            capture = wave.clone();
            captureLabel = label;
            showingCapture = true;
            setContentDescription("Captured probe waveform, tap for live");
            invalidate();
        }

        public void clearCapture() {
            capture = null;
            showingCapture = false;
            setContentDescription("Live motion waveform");
            invalidate();
        }

        private void toggle() {
            if (capture == null) return;
            showingCapture = !showingCapture;
            setContentDescription(showingCapture
                    ? "Captured probe waveform, tap for live" : "Live motion waveform, tap for capture");
            invalidate();
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            setMeasuredDimension(MeasureSpec.getSize(widthSpec), (int) dp(getContext(), 132));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            Context c = getContext();
            float w = getWidth();
            float h = getHeight();
            rect.set(0, 0, w, h);
            fill.setColor(INSET);
            canvas.drawRoundRect(rect, dp(c, 10), dp(c, 10), fill);
            rect.inset(dp(c, 0.5f), dp(c, 0.5f));
            canvas.drawRoundRect(rect, dp(c, 10), dp(c, 10), grid);

            float pad = dp(c, 8);
            float top = dp(c, 24);
            float bottom = h - dp(c, 20);
            float mid = (top + bottom) / 2f;
            canvas.drawLine(pad, mid, w - pad, mid, grid);
            canvas.drawLine(pad, bottom, w - pad, bottom, grid);

            if (showingCapture) {
                drawCapture(canvas, pad, w - pad, top, bottom, mid);
            } else {
                drawLive(canvas, pad, w - pad, top, bottom, mid);
            }
        }

        private void drawCapture(Canvas canvas, float left, float right, float top, float bottom,
                                 float mid) {
            float peak = 1e-4f;
            for (float v : capture) peak = Math.max(peak, Math.abs(finite(v)));
            float half = (bottom - top) / 2f;
            path.rewind();
            for (int i = 0; i < capture.length; i++) {
                float x = left + (right - left) * i / (capture.length - 1);
                float y = mid - finite(capture[i]) / peak * half;
                if (i == 0) path.moveTo(x, y);
                else path.lineTo(x, y);
            }
            gyroLine.setColor(ACCENT);
            canvas.drawPath(path, gyroLine);

            float labelY = dp(getContext(), 15);
            text.setTextAlign(Paint.Align.LEFT);
            text.setColor(ACCENT_INK);
            canvas.drawText("PROBE CAPTURE", left, labelY, text);
            text.setTextAlign(Paint.Align.RIGHT);
            text.setColor(MUTED);
            canvas.drawText("tap for live", right, labelY, text);
            text.setTextAlign(Paint.Align.LEFT);
            text.setColor(INK);
            canvas.drawText(captureLabel, left, getHeight() - dp(getContext(), 7), text);
        }

        private void drawLive(Canvas canvas, float left, float right, float top, float bottom,
                              float mid) {
            Context c = getContext();
            float labelY = dp(c, 15);
            float footY = getHeight() - dp(c, 7);
            if (size == 0) {
                text.setColor(MUTED);
                text.setTextAlign(Paint.Align.CENTER);
                canvas.drawText("Waiting for IMU samples", (left + right) / 2f, mid - dp(c, 6), text);
                return;
            }
            int newest = (head - 1 + CAPACITY) % CAPACITY;
            long now = times[newest];

            int count = 0;
            int lastSecond = 0;
            float gMax = 20f;
            float aMax = 0.5f;
            while (count < size) {
                int i = (newest - count + CAPACITY) % CAPACITY;
                long age = now - times[i];
                if (age > WINDOW_MS) break;
                if (age < 1000) lastSecond++;
                gMax = Math.max(gMax, gyro[i]);
                aMax = Math.max(aMax, accel[i]);
                count++;
            }

            float half = (bottom - top) / 2f;
            path.rewind();
            int n = 0;
            for (int k = count - 1; k >= 0; k--) {
                int i = (newest - k + CAPACITY) % CAPACITY;
                float x = right - (right - left) * (now - times[i]) / WINDOW_MS;
                float a = Math.abs(accel[i]) / aMax * half;
                bars[n++] = x;
                bars[n++] = mid - a;
                bars[n++] = x;
                bars[n++] = mid + a;
                float y = bottom - Math.abs(gyro[i]) / gMax * (bottom - top);
                if (k == count - 1) path.moveTo(x, y);
                else path.lineTo(x, y);
            }
            canvas.drawLines(bars, 0, n, accelBars);
            gyroLine.setColor(PASS_INK);
            canvas.drawPath(path, gyroLine);

            text.setTextAlign(Paint.Align.LEFT);
            text.setColor(PASS_INK);
            canvas.drawText(String.format(Locale.US, "GYRO %.1f °/s", gyro[newest]), left, labelY, text);
            text.setTextAlign(Paint.Align.RIGHT);
            text.setColor(WARN);
            canvas.drawText(String.format(Locale.US, "ACCEL %.2f m/s²", accel[newest]), right, labelY, text);
            text.setColor(MUTED);
            canvas.drawText(lastSecond + " samples/s", right, footY, text);
            text.setTextAlign(Paint.Align.LEFT);
            text.setColor(capture == null ? MUTED : INK);
            canvas.drawText(capture == null ? "LIVE · 4 s" : "LIVE · tap for capture", left, footY, text);
        }

        private static float finite(float v) {
            return Float.isNaN(v) || Float.isInfinite(v) ? 0f : v;
        }
    }

    /** Calm FaceID-style ring: soft disc backdrop, three stimulus arcs, then check/cross/dash. */
    public static final class SignatureRingView extends View {
        public static final int RUNNING = 0;
        public static final int PASSED = 1;
        public static final int FAILED = 2;
        public static final int STOPPED = 3;
        public static final int IDLE = 4;

        static final int STIMULI = 3;

        private final Paint arc;
        private final Paint sweep;
        private final Paint glyph;
        private final Paint ecg;
        private final Paint fill = fillPaint();
        private final RectF rect = new RectF();
        private final Path path = new Path();
        private int state = IDLE;
        private int fired;
        private long flashAt;

        public SignatureRingView(Context c) {
            super(c);
            arc = strokePaint(c, 5f);
            sweep = strokePaint(c, 3f);
            glyph = strokePaint(c, 4.5f);
            ecg = strokePaint(c, 1.8f);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        public void setState(int s) {
            state = s;
            if (s == RUNNING) {
                fired = 0;
                flashAt = 0;
            }
            invalidate();
        }

        public void setFired(int count) {
            fired = Math.max(0, Math.min(STIMULI, count));
            flashAt = SystemClock.uptimeMillis();
            invalidate();
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int side = (int) dp(getContext(), 136);
            setMeasuredDimension(resolveSize(side, widthSpec), resolveSize(side, heightSpec));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            Context c = getContext();
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            long now = SystemClock.uptimeMillis();

            int backdropColor = state == PASSED ? alpha(PASS, 0x16)
                    : state == FAILED ? alpha(ACCENT, 0x14) : INSET;
            fill.setColor(backdropColor);
            canvas.drawCircle(cx, cy, dp(c, 47f), fill);

            float r = dp(c, 55f);
            rect.set(cx - r, cy - r, cx + r, cy + r);
            for (int i = 0; i < STIMULI; i++) {
                int segment;
                if (state == RUNNING) segment = i < fired ? ACCENT : BORDER;
                else if (state == PASSED) segment = PASS;
                else if (state == FAILED) segment = ACCENT;
                else if (state == STOPPED) segment = WARN_FILL;
                else segment = BORDER;
                arc.setColor(segment);
                canvas.drawArc(rect, -90f + i * 120f + 5f, 110f, false, arc);
            }

            if (state == IDLE) {
                float breath = (float) (0.5 + 0.5 * Math.sin(now / 700.0));
                fill.setColor(alpha(ACCENT, (int) (0x14 + 0x12 * breath)));
                canvas.drawCircle(cx, cy, dp(c, 22f) + dp(c, 6f) * breath, fill);

                path.rewind();
                path.moveTo(cx - dp(c, 28f), cy);
                path.lineTo(cx - dp(c, 13f), cy);
                path.lineTo(cx - dp(c, 8f), cy + dp(c, 6f));
                path.lineTo(cx - dp(c, 2f), cy - dp(c, 16f));
                path.lineTo(cx + dp(c, 4f), cy + dp(c, 9f));
                path.lineTo(cx + dp(c, 9f), cy);
                path.lineTo(cx + dp(c, 28f), cy);
                ecg.setColor(ACCENT);
                canvas.drawPath(path, ecg);
                postInvalidateOnAnimation();
                return;
            }

            if (state == RUNNING) {
                float flash = flashAt == 0 ? 0f : Math.max(0f, 1f - (now - flashAt) / 480f);
                if (flash > 0f) {
                    fill.setColor(alpha(ACCENT, (int) (flash * 76)));
                    canvas.drawCircle(cx, cy, dp(c, 16f) + dp(c, 28f) * (1f - flash), fill);
                }
                float inner = dp(c, 34f);
                rect.set(cx - inner, cy - inner, cx + inner, cy + inner);
                sweep.setColor(ACCENT);
                canvas.drawArc(rect, (now % 1400) * 360f / 1400f, 75f, false, sweep);

                float pulse = (float) (0.5 + 0.5 * Math.sin(now / 220.0));
                float dotR = dp(c, 6.5f) + dp(c, 3.5f) * pulse;
                fill.setColor(alpha(ACCENT, 0x26));
                canvas.drawCircle(cx, cy, dotR + dp(c, 5f), fill);
                fill.setColor(ACCENT);
                canvas.drawCircle(cx, cy, dotR, fill);
                postInvalidateOnAnimation();
                return;
            }

            path.rewind();
            if (state == PASSED) {
                glyph.setColor(PASS_INK);
                path.moveTo(cx - dp(c, 16f), cy + dp(c, 1f));
                path.lineTo(cx - dp(c, 4f), cy + dp(c, 13f));
                path.lineTo(cx + dp(c, 17f), cy - dp(c, 12f));
            } else if (state == FAILED) {
                glyph.setColor(ACCENT_INK);
                path.moveTo(cx - dp(c, 13f), cy - dp(c, 13f));
                path.lineTo(cx + dp(c, 13f), cy + dp(c, 13f));
                path.moveTo(cx + dp(c, 13f), cy - dp(c, 13f));
                path.lineTo(cx - dp(c, 13f), cy + dp(c, 13f));
            } else {
                glyph.setColor(WARN);
                path.moveTo(cx - dp(c, 14f), cy);
                path.lineTo(cx + dp(c, 14f), cy);
            }
            canvas.drawPath(path, glyph);
        }
    }

    /** Pulse brand wordmark: "p" + coral ECG heartbeat line + "lse" (matches web Wordmark.tsx). */
    public static final class PulseWordmarkView extends View {
        private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint beatPaint;
        private final Paint.FontMetrics fm;
        private final Path beatPath = new Path();
        private final float pWidth;
        private final float beatWidth;
        private final float gap;
        private float startX;
        private float lseX;
        private float baselineY;

        public PulseWordmarkView(Context c) {
            super(c);
            textPaint.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD));
            textPaint.setColor(INK);
            textPaint.setTextSize(dp(c, 22.5f));
            textPaint.setLetterSpacing(-0.04f);
            fm = textPaint.getFontMetrics();
            pWidth = textPaint.measureText("p");
            beatWidth = dp(c, 23f);
            gap = dp(c, 1.5f);

            beatPaint = strokePaint(c, 2.5f);
            beatPaint.setColor(ACCENT);
            setContentDescription("Pulse");
            updateGeometry(Math.round(dp(c, 28f)));
        }

        private void updateGeometry(int h) {
            Context c = getContext();
            startX = getPaddingLeft() + dp(c, 1f);
            baselineY = h / 2f - (fm.ascent + fm.descent) / 2f;

            float bx = startX + pWidth + gap;
            float midY = baselineY - dp(c, 2.5f);
            float dip1Y = baselineY + dp(c, 4.5f);
            float topY = baselineY + fm.ascent * 0.82f;
            float dip2Y = baselineY + dp(c, 2.0f);

            beatPath.rewind();
            beatPath.moveTo(bx, midY);
            beatPath.lineTo(bx + beatWidth * 0.22f, midY);
            beatPath.lineTo(bx + beatWidth * 0.34f, dip1Y);
            beatPath.lineTo(bx + beatWidth * 0.52f, topY);
            beatPath.lineTo(bx + beatWidth * 0.65f, dip2Y);
            beatPath.lineTo(bx + beatWidth * 0.76f, midY);
            beatPath.lineTo(bx + beatWidth, midY);

            lseX = bx + beatWidth + gap;
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            int w = (int) Math.ceil(dp(getContext(), 96f));
            int h = (int) Math.ceil(dp(getContext(), 28f));
            setMeasuredDimension(resolveSize(w, widthSpec), resolveSize(h, heightSpec));
        }

        @Override
        protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            updateGeometry(h);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            canvas.drawText("p", startX, baselineY, textPaint);
            canvas.drawPath(beatPath, beatPaint);
            canvas.drawText("lse", lseX, baselineY, textPaint);
        }
    }

    /** Three-step progress bar (Ready · Checking · Verdict) matching the web Verify stepper. */
    public static final class StepperView extends View {
        private final Paint barPaint = fillPaint();
        private final Paint labelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Typeface sansRegular = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL);
        private final Typeface sansBold = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD);
        private final RectF rect = new RectF();
        private int activeStep = 0;
        private boolean passed = false;
        private String[] labels = {"Ready", "Checking", "Verdict"};

        public StepperView(Context c) {
            super(c);
            labelPaint.setTypeface(sansRegular);
            labelPaint.setTextSize(dp(c, 11f));
            labelPaint.setTextAlign(Paint.Align.LEFT);
        }

        public void setStep(int step, String s0, String s1, String s2) {
            activeStep = Math.max(0, Math.min(2, step));
            labels[0] = s0 != null ? s0 : "";
            labels[1] = s1 != null ? s1 : "";
            labels[2] = s2 != null ? s2 : "";
            setContentDescription("Step " + (activeStep + 1) + " of 3: " + labels[activeStep]);
            invalidate();
        }

        public void setPassed(boolean isPassed) {
            passed = isPassed;
            invalidate();
        }

        @Override
        protected void onMeasure(int widthSpec, int heightSpec) {
            setMeasuredDimension(MeasureSpec.getSize(widthSpec), (int) dp(getContext(), 36));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            Context c = getContext();
            float padL = getPaddingLeft();
            float padR = getPaddingRight();
            float avail = Math.max(0f, getWidth() - padL - padR);
            float gap = dp(c, 6f);
            float segW = (avail - 2f * gap) / 3f;
            if (segW <= 0f) return;
            float barTop = dp(c, 2f);
            float barH = dp(c, 2.5f);
            float barRadius = barH / 2f;
            float labelY = barTop + barH + dp(c, 16f);

            for (int i = 0; i < 3; i++) {
                float left = padL + i * (segW + gap);
                int barColor;
                int textColor;
                boolean bold = false;

                if (i < activeStep) {
                    barColor = (activeStep == 2 && passed) ? PASS : INK;
                    textColor = MUTED;
                } else if (i == activeStep) {
                    if (activeStep == 2 && passed) {
                        barColor = PASS;
                        textColor = PASS_INK;
                    } else {
                        barColor = activeStep == 1 ? ACCENT : INK;
                        textColor = INK;
                    }
                    bold = true;
                } else {
                    barColor = BORDER;
                    textColor = MUTED;
                }

                rect.set(left, barTop, left + segW, barTop + barH);
                barPaint.setColor(barColor);
                canvas.drawRoundRect(rect, barRadius, barRadius, barPaint);

                labelPaint.setColor(textColor);
                labelPaint.setTypeface(bold ? sansBold : sansRegular);
                canvas.save();
                canvas.clipRect(left, barTop, left + segW, getHeight());
                canvas.drawText(labels[i], left, labelY, labelPaint);
                canvas.restore();
            }
        }
    }
}
