// Pulse device firmware for an ESP32 with an analog pulse sensor.
//
// Two jobs, both over USB serial at 115200 baud (protocol: device/PROTOCOL.md):
//   1. Sensor hub: it always streams pulse samples, so a Raspberry Pi can read them.
//   2. Stand-alone device: on "start" it runs a check itself, decides and signs.
//
// Wiring: pulse sensor signal -> GPIO 34, sensor + -> 3V3 (never 5 V), sensor - -> GND.
//         MPU6050 SDA -> GPIO 21, SCL -> GPIO 22, VCC -> 3V3, GND -> GND (optional; found at start-up).
// With the MPU6050 under the resting hand, a flinch after the flash counts as a reaction too.
//         Buzzer -> GPIO 25 through a transistor (see device/README.md).
//         Relay coil (12 V type, fed from a 9 V battery) -> GPIO 26 through a transistor.
// The relay is the knock test: glued to the plate the hand rests on, beside the MPU6050. Its
// numbers are reported ("knock", "ring") and nothing decides on them yet.
// The reaction input is the BOOT button already on the board (GPIO 0): press it when the lamp
// flashes. That is a deliberate press, so it proves a hand is here, not a reflex. Say so on stage.

#include <Arduino.h>
#include <Wire.h>
#include <esp_random.h>

#include "hmac_sha256.h"
#include "secrets.h" // DEVICE_KEY; copy include/secrets.example.h to include/secrets.h

static const char *DEVICE_ID = "pulse-esp-01";
static const int PIN_PULSE = 34;
static const int PIN_BUTTON = 0; // BOOT button, pressed = LOW
static const int PIN_LAMP = 2;   // on-board lamp on most dev boards
static const int PIN_BUZZER = 25; // through a transistor; harmless when no buzzer is there (-1 = off)
// true: a passive buzzer, which needs a tone. false: an active one, which sounds when switched on.
static const bool BUZZER_PASSIVE = true;
static const int PIN_SDA = 21;
static const int PIN_SCL = 22;
static const uint8_t MPU_ADDR = 0x68;
static const int PIN_RELAY = 26;             // relay coil's transistor; -1 when not fitted
static const uint32_t KNOCK_REST_US = 40000;   // listen to the still plate first
static const uint32_t KNOCK_LISTEN_US = 150000; // then to the knock and what follows
static const float KNOCK_MIN_MG = 30.0f;       // a smaller peak than this is no knock at all

static const uint32_t SAMPLE_EVERY_MS = 10; // 100 samples a second
static const uint32_t SEND_EVERY_MS = 20;   // 50 sent a second
// The first stimulus lands at a random moment in this range after start (no camera, so no face tasks).
// Six seconds longer than before (9 to 12 s): the pulse now has 20 s to show itself.
static const uint32_t FIRST_MIN_MS = 15000;
static const uint32_t FIRST_MAX_MS = 18000;
static const uint32_t GAP_MIN_MS = 3500;
static const uint32_t GAP_MAX_MS = 7000;
static const uint32_t REACT_MIN_MS = 100; // a press sooner than this was a guess
static const uint32_t REACT_MAX_MS = 800;
static const uint32_t TAIL_MS = 2000;
// A flinch is a reflex, so it may come sooner than a deliberate press.
static const uint32_t FLINCH_MIN_MS = 60;
static const uint32_t FLINCH_MAX_MS = 700;
static const float FLINCH_MIN_DPS = 6.0f; // degrees a second; below this it is only tremor
static const float FLINCH_FACTOR = 4.0f;  // times the hand's own movement just before the flash
static const uint32_t FLASH_MS = 180;
static const int MAX_STIMULI = 5;
static const int MAX_BEATS = 48;

// One read of the ESP32's converter jitters by a dozen counts, which is more than a faint pulse.
// So every pass of loop() reads the sensor, and a sample is the mean of all the reads of the
// last 20 ms. That length also cancels mains hum and lamp flicker (50 and 100 Hz).
struct Averager {
  long sum = 0;
  int reads = 0;
  float previous = -1; // the mean of the 10 ms before this one

  void add(int value) {
    sum += value;
    reads++;
  }

  float take(int pin) {
    const float mean = reads > 0 ? (float)sum / reads : (float)analogRead(pin);
    sum = 0;
    reads = 0;
    const float value = previous < 0 ? mean : 0.5f * (mean + previous);
    previous = mean;
    return value;
  }
};

static Averager greenReads;

static void buzzer(bool on) {
  if (PIN_BUZZER < 0) return;
  if (BUZZER_PASSIVE) {
    if (on) tone(PIN_BUZZER, 1400, 150); // stops by itself
  } else {
    digitalWrite(PIN_BUZZER, on ? HIGH : LOW);
  }
}

// ---- Beat detection -------------------------------------------------------------------------

// The smoothed wave of the last 20.5 s, 50 values a second, kept to ask whether it repeats.
static const int WAVE_N = 1024;

// Finds the beats in the pulse sensor's wave.
struct BeatDetector {
  float slowMean = 0;  // follows the sensor's resting level
  float smooth = 0;    // the pulse wave with the resting level removed
  float envelope = 1;  // recent size of the wave
  bool above = false;
  uint32_t lastBeatMs = 0;
  uint32_t beats[MAX_BEATS];
  int beatCount = 0;
  float wave[WAVE_N];
  uint32_t waveAt[WAVE_N];
  int waveHead = 0;  // the next slot to write
  int waveCount = 0;
  bool waveSkip = false;

  void add(uint32_t at) {
    if (beatCount == MAX_BEATS) {
      memmove(beats, beats + 1, sizeof(uint32_t) * (MAX_BEATS - 1));
      beatCount--;
    }
    beats[beatCount++] = at;
  }

  void feed(uint32_t now, float raw) {
    if (slowMean == 0) slowMean = raw;
    // In about a third of a second. At 0.01 (a full second) a level that drifts, as it does for a
    // while after the finger settles, left the wave riding above zero: the detector never
    // re-armed and beats were missed (25 found of 39 in a clean pulse). Tuned on the recordings
    // of 2026-12-06: a pulse is read in 144 of 148 windows that have one (125 before), and in
    // none of the 16 recordings that do not. The same number is in pi/signal_math.py.
    slowMean += 0.03f * (raw - slowMean);
    smooth += 0.12f * ((raw - slowMean) - smooth);  // about 80 ms
    // The size of the wave is forgotten within a few seconds, so a jolt does not hide the beats
    // after it for long; and a wave under 4 counts is the sensor's own noise, not a beat.
    envelope = max(envelope * 0.995f, fabsf(smooth));
    // The floor was 4 counts; 2 reads the faint pulses this sensor often gives (see pi/signal_math.py).
    const float threshold = max(0.4f * envelope, 2.0f);
    if (!above && smooth > threshold && now - lastBeatMs > 330) {
      above = true;
      lastBeatMs = now;
      add(now);
    } else if (above && smooth < 0) {
      above = false;
    }
    waveSkip = !waveSkip;
    if (waveSkip) { // every other step: 50 a second
      wave[waveHead] = smooth;
      waveAt[waveHead] = now;
      waveHead = (waveHead + 1) % WAVE_N;
      if (waveCount < WAVE_N) waveCount++;
    }
  }

  // How alike the wave is to itself one beat (gapMs) later, between two moments: 1 = the same
  // shape, 0 = unrelated. A heartbeat repeats; noise that happens to trip the detector at an even
  // pace does not (it read as "164 beats a minute" on a noisy supply before this test existed).
  float likeness(uint32_t from, uint32_t to, float gapMs) const {
    static float seg[WAVE_N];
    int n = 0;
    for (int k = 0; k < waveCount; k++) {
      const int i = (waveHead - waveCount + k + WAVE_N) % WAVE_N;
      if ((int32_t)(waveAt[i] - from) >= 0 && (int32_t)(to - waveAt[i]) >= 0) seg[n++] = wave[i];
    }
    const int lag = max(1, (int)lroundf(gapMs / 20.0f));
    const int m = n - lag;
    if (m < 5) return 0;
    float meanA = 0, meanB = 0;
    for (int i = 0; i < m; i++) {
      meanA += seg[i];
      meanB += seg[i + lag];
    }
    meanA /= m;
    meanB /= m;
    float ab = 0, aa = 0, bb = 0;
    for (int i = 0; i < m; i++) {
      const float a = seg[i] - meanA, b = seg[i + lag] - meanB;
      ab += a * b;
      aa += a * a;
      bb += b * b;
    }
    const float d = sqrtf(aa * bb);
    return d > 0 ? ab / d : 0;
  }
};

static BeatDetector green;

// A pulse is a run of at least 6 beats in the last 12 s, at a human rate, each gap within a quarter
// of the run's average gap so far, and the gaps varying a little (a heart, not a clock).
// It used to be all the beats of the 12 s together: then one jolt of the finger, which adds or
// drops a beat, failed a whole check of 12 to 15 s. Replayed over tonight's recordings
// (2026-12-06): every recording with a finger at rest still reads a pulse, one that the old rule
// lost half the time now always does, and none of the six without a pulse reads one.
static const int PULSE_MIN_BEATS = 6;
static const float BEAT_GAP_TOLERANCE = 0.25f;

static bool readPulse(const BeatDetector &d, uint32_t now, int &bpm) {
  uint32_t recent[MAX_BEATS];
  int n = 0;
  for (int i = 0; i < d.beatCount; i++) {
    if (now - d.beats[i] <= 20000) recent[n++] = d.beats[i]; // 20 s, as in pi/signal_math.py
  }
  bpm = 0;
  if (n < PULSE_MIN_BEATS) return false;

  // The longest run of evenly spaced beats.
  int bestStart = 0, bestGaps = 0;
  int i = 0;
  while (i < n - 1) {
    float sum = recent[i + 1] - recent[i];
    int gaps = 1;
    int j = i + 1;
    while (j < n - 1) {
      const float gap = recent[j + 1] - recent[j];
      const float mean = sum / gaps;
      if (fabsf(gap - mean) > BEAT_GAP_TOLERANCE * mean) break;
      sum += gap;
      gaps++;
      j++;
    }
    if (gaps > bestGaps) {
      bestGaps = gaps;
      bestStart = i;
    }
    i = j > i + 1 ? j : i + 1;
  }
  if (bestGaps + 1 < PULSE_MIN_BEATS) return false;

  float sum = 0, diffSq = 0, previous = 0;
  for (int k = 0; k < bestGaps; k++) {
    const float gap = recent[bestStart + k + 1] - recent[bestStart + k];
    sum += gap;
    if (k > 0) diffSq += (gap - previous) * (gap - previous);
    previous = gap;
  }
  const float mean = sum / bestGaps;
  const float rmssd = bestGaps > 1 ? sqrtf(diffSq / (bestGaps - 1)) : 0;
  const float rate = 60000.0f / mean;
  if (rate < 45 || rate > 180 || rmssd < 2.0f) return false;
  // The wave must repeat from beat to beat: 0.4, or 0.6 when the run is only six beats, which is
  // little to go on. Real pulses recorded scored 0.46 to 0.95; noise on a bad supply 0.14.
  const float alike = d.likeness(recent[bestStart], recent[bestStart + bestGaps], mean);
  if (alike < (bestGaps + 1 <= PULSE_MIN_BEATS ? 0.6f : 0.4f)) return false;
  bpm = (int)lroundf(rate);
  return true;
}

// ---- Motion (MPU6050) -----------------------------------------------------------------------

static bool hasGyro = false;
static bool biasSet = false;
static float gyroBias[3] = {0, 0, 0};
static float motion = 0;     // how fast the hand is turning right now, degrees a second
static float motionRest = 0; // its usual level over the last second or so

static void setupMotion() {
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(400000);
  Wire.beginTransmission(MPU_ADDR);
  hasGyro = Wire.endTransmission() == 0;
  if (!hasGyro) return;
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x6B); // power management: wake the chip
  Wire.write(0x00);
  Wire.endTransmission();
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x1C); // accelerometer range: +-8 g, so a knock does not clip
  Wire.write(0x10);
  Wire.endTransmission();
}

static void readMotion() {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x43); // first of six gyroscope bytes
  if (Wire.endTransmission(false) != 0) return;
  if (Wire.requestFrom((int)MPU_ADDR, 6) != 6) return;
  float sumSq = 0;
  for (int axis = 0; axis < 3; axis++) {
    const int hi = Wire.read();
    const int lo = Wire.read();
    const float dps = (int16_t)((hi << 8) | lo) / 131.0f; // 131 counts per degree a second
    // The chip reads a few degrees a second even when still; follow that offset slowly and remove it.
    if (!biasSet) gyroBias[axis] = dps;
    gyroBias[axis] += 0.002f * (dps - gyroBias[axis]);
    const float d = dps - gyroBias[axis];
    sumSq += d * d;
  }
  biasSet = true;
  motion = sqrtf(sumSq);
  motionRest += 0.01f * (motion - motionRest);
}

// ---- Held by a hand (tremor) ----------------------------------------------------------------

// A hand is never still. Measured on 2026-12-06 with one person, in one-second averages of the
// turning rate: the unit lying alone on a table never read above 0.15 degrees a second, and in a
// hand never below 0.94, even with that hand resting on the table. So the stillest second of a
// check must be above this, or the unit was lying somewhere and the pulse does not count.
static const float HELD_MIN_DPS = 0.4f;
static const uint32_t HELD_GRACE_MS = 3000; // time to pick the unit up after the check starts
static float stillest = -1; // lowest one-second average of this check; -1 = none measured yet
static float tremorSum = 0;
static int tremorCount = 0;
static uint32_t tremorWindowEnd = 0;

static void tremorStart(uint32_t now) {
  stillest = -1;
  tremorSum = 0;
  tremorCount = 0;
  tremorWindowEnd = now + HELD_GRACE_MS + 1000;
}

// Called after every gyroscope reading while a check runs.
static void tremorStep(uint32_t now) {
  if ((int32_t)(now - (tremorWindowEnd - 1000)) < 0) return; // still in the first seconds
  tremorSum += motion;
  tremorCount++;
  if ((int32_t)(now - tremorWindowEnd) < 0) return;
  if (tremorCount >= 50) { // a second cut short (the knock test pauses the readings) is not judged
    const float mean = tremorSum / tremorCount;
    if (stillest < 0 || mean < stillest) stillest = mean;
  }
  tremorSum = 0;
  tremorCount = 0;
  tremorWindowEnd = now + 1000;
}

// ---- Knock test (relay + MPU6050) -----------------------------------------------------------

struct Knock {
  int peakMg;  // how hard the plate shook at the tap, in thousandths of g; 0 = no knock measured
  int ringPct; // how much shaking was left 15 to 80 ms later, as a percentage of the peak
  int rawMg;   // the largest shake seen, even when it is too small to count as a knock
  int samples; // how many accelerometer readings the listening time gave
};

// Acceleration in thousandths of g (4096 counts per g at the +-8 g range).
static bool readAccel(float a[3]) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B); // first of six accelerometer bytes
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((int)MPU_ADDR, 6) != 6) return false;
  for (int axis = 0; axis < 3; axis++) {
    const int hi = Wire.read();
    const int lo = Wire.read();
    a[axis] = (int16_t)((hi << 8) | lo) / 4.096f;
  }
  return true;
}

// Taps once and listens. Takes about 0.2 s, during which nothing else is read.
// A soft hand on the plate should leave less ringing than a table does; that is the hypothesis
// these two numbers let the team test.
// The raw readings of the last knock, for {"cmd":"trace"}: what the plate did, reading by reading.
static int16_t traceMg[512][3];
static uint32_t traceUs[512];
static int traceCount = 0;
static int traceRest[3] = {0, 0, 0};

static Knock knock() {
  Knock k = {0, 0, 0, 0};
  if (PIN_RELAY < 0 || !hasGyro) return k;
  static float deviation[512];
  static uint32_t at[512];
  traceCount = 0;
  float a[3];
  float rest[3] = {0, 0, 0};
  int n = 0;
  uint32_t t0 = micros();
  while (micros() - t0 < KNOCK_REST_US) {
    if (!readAccel(a)) continue;
    for (int i = 0; i < 3; i++) rest[i] += a[i];
    n++;
  }
  if (n == 0) return k;
  for (int i = 0; i < 3; i++) rest[i] /= n; // gravity, as the plate lies now
  for (int i = 0; i < 3; i++) traceRest[i] = (int)lroundf(rest[i]);

  // The coil stays on for the whole listening time: letting go makes a second knock.
  digitalWrite(PIN_RELAY, HIGH);
  t0 = micros();
  int count = 0;
  float peak = 0;
  uint32_t peakAt = 0;
  while (micros() - t0 < KNOCK_LISTEN_US && count < 512) {
    if (!readAccel(a)) continue;
    // Only x and y: on our MPU6050 the z reading sticks at its limit or jumps by a step when the
    // relay taps it (a known fault of this chip after shocks), which looked like a 10 g knock.
    const float dx = a[0] - rest[0], dy = a[1] - rest[1];
    deviation[count] = sqrtf(dx * dx + dy * dy);
    at[count] = micros() - t0;
    for (int i = 0; i < 3; i++) traceMg[count][i] = (int16_t)lroundf(a[i]);
    traceUs[count] = at[count];
    traceCount = count + 1;
    if (deviation[count] > peak) {
      peak = deviation[count];
      peakAt = at[count];
    }
    count++;
  }
  digitalWrite(PIN_RELAY, LOW);
  k.rawMg = (int)lroundf(peak);
  k.samples = count;
  if (peak < KNOCK_MIN_MG) return k;

  float sumSq = 0;
  int m = 0;
  for (int i = 0; i < count; i++) {
    if (at[i] >= peakAt + 15000 && at[i] <= peakAt + 80000) {
      sumSq += deviation[i] * deviation[i];
      m++;
    }
  }
  k.peakMg = (int)lroundf(peak);
  k.ringPct = m > 0 ? (int)lroundf(100.0f * sqrtf(sumSq / m) / peak) : 0;
  return k;
}

// A run of taps, for comparing mounts and hand positions: the relay switches `hz` times a second.
// Each switch-on's peak shake is printed, and each release's (letting go is a knock too). Peaks
// only, on x and y (see knock()), each against the plate's resting reading just before the tap.
static void burst(int taps, int hz) {
  if (PIN_RELAY < 0 || !hasGyro) return;
  taps = constrain(taps, 1, 60);
  hz = constrain(hz, 1, 5);
  const uint32_t periodUs = 1000000UL / hz;
  static int onMg[60];
  static int offMg[60];
  float a[3];
  for (int i = 0; i < taps; i++) {
    const uint32_t start = micros();
    float rest[2] = {0, 0};
    int n = 0;
    while (micros() - start < 30000) {
      if (!readAccel(a)) continue;
      rest[0] += a[0];
      rest[1] += a[1];
      n++;
    }
    onMg[i] = 0;
    offMg[i] = 0;
    if (n > 0) {
      rest[0] /= n;
      rest[1] /= n;
      float peak = 0;
      digitalWrite(PIN_RELAY, HIGH);
      uint32_t t0 = micros();
      while (micros() - t0 < 80000) {
        if (readAccel(a)) peak = max(peak, hypotf(a[0] - rest[0], a[1] - rest[1]));
      }
      onMg[i] = (int)lroundf(peak);
      peak = 0;
      digitalWrite(PIN_RELAY, LOW);
      t0 = micros();
      while (micros() - t0 < 60000) {
        if (readAccel(a)) peak = max(peak, hypotf(a[0] - rest[0], a[1] - rest[1]));
      }
      offMg[i] = (int)lroundf(peak);
    }
    digitalWrite(PIN_RELAY, LOW);
    while (micros() - start < periodUs) delay(1);
  }
  Serial.printf("{\"type\":\"burst\",\"hz\":%d,\"on\":[", hz);
  for (int i = 0; i < taps; i++) Serial.printf(i ? ",%d" : "%d", onMg[i]);
  Serial.print("],\"off\":[");
  for (int i = 0; i < taps; i++) Serial.printf(i ? ",%d" : "%d", offMg[i]);
  Serial.print("]}\n");
}

// Buzz: the relay switches `hz` times a second for `ms`, like a small vibration motor, and the
// plate's average shake over that whole time is measured (hundreds of hits, so far steadier than
// one tap's peak). x and y only, see knock(). `still` is the same measure over the 200 ms before,
// with the relay off: the sensor's noise plus whatever the hand does by itself.
struct Shake {
  double sum[2] = {0, 0};
  double sumSq[2] = {0, 0};
  long n = 0;

  void add(const float a[3]) {
    for (int i = 0; i < 2; i++) {
      sum[i] += a[i];
      sumSq[i] += (double)a[i] * a[i];
    }
    n++;
  }

  // Root mean square around the mean, both axes together, in mg.
  float rms() const {
    if (n < 2) return 0;
    double var = 0;
    for (int i = 0; i < 2; i++) var += sumSq[i] / n - (sum[i] / n) * (sum[i] / n);
    return var > 0 ? (float)sqrt(var) : 0;
  }
};

struct Buzz {
  float rmsMg;   // average shake while buzzing
  float stillMg; // the same measure just before, relay off
  int peakMg;
  long readings;
};

// The vibration response in a check: low-trust evidence, worth 10 of the 100 points and never
// needed to pass. Measured on 2026-12-06 with one person and this buzz (60 a second for half a
// second): 343 to 377 mg held in a hand, where the unit is free to swing, and 235 to 337 mg lying
// on a table, depending on how it happened to lie. So this number alone does NOT tell a hand from
// a table (337 against 343), and it only counts on top of the tremor rule: a unit that was held
// and shook as a held unit does. The level also depends on the 9 V battery.
static const int CHECK_BUZZ_HZ = 60;
static const int CHECK_BUZZ_MS = 500;
static const float VIBRATION_HELD_MIN_MG = 305.0f;

static Buzz buzz(int hz, int ms) {
  Buzz result = {0, 0, 0, 0};
  if (PIN_RELAY < 0 || !hasGyro) return result;
  hz = constrain(hz, 1, 80);
  ms = constrain(ms, 100, 5000);
  const uint32_t halfUs = 500000UL / hz;
  float a[3];
  Shake still;
  uint32_t t0 = micros();
  while (micros() - t0 < 200000) {
    if (readAccel(a)) still.add(a);
  }
  const float restX = still.n ? still.sum[0] / still.n : 0;
  const float restY = still.n ? still.sum[1] / still.n : 0;
  Shake shaking;
  float peak = 0;
  t0 = micros();
  for (;;) {
    const uint32_t passed = micros() - t0;
    if (passed >= (uint32_t)ms * 1000UL) break;
    digitalWrite(PIN_RELAY, (passed / halfUs) % 2 == 0 ? HIGH : LOW);
    if (!readAccel(a)) continue;
    shaking.add(a);
    peak = max(peak, hypotf(a[0] - restX, a[1] - restY));
  }
  digitalWrite(PIN_RELAY, LOW);
  result = {shaking.rms(), still.rms(), (int)lroundf(peak), shaking.n};
  return result;
}

// ---- Signing --------------------------------------------------------------------------------

// HMAC-SHA256 over "<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>", as 64 hex characters.
static String sign(const String &nonce, const String &ctx, bool pass, int score) {
  char hex[65];
  pulse::signVerdict(DEVICE_KEY, nonce.c_str(), ctx.c_str(), DEVICE_ID, pass, score, hex);
  return String(hex);
}

// ---- One check ------------------------------------------------------------------------------

// Every check fires this many, whatever the browser asks: a browser could otherwise ask for one and
// need a single lucky reaction.
static const int STIMULI = 3;
static bool running = false;
static String nonce;
static String ctx; // what the person approves: empty, or the SHA-256 of it as 64 hex
static int stimuli = 0;
static uint32_t planAt[MAX_STIMULI];
static uint32_t firedAt[MAX_STIMULI];
static int32_t reactionMs[MAX_STIMULI]; // -1 = none
static int fired = 0;
static uint32_t endAt = 0;
static uint32_t lampOffAt = 0;
static bool buttonWasDown = false;
static float restAtStimulus = 0;
static Buzz lastBuzz = {0, 0, 0, 0};

static uint32_t checkStartedAt = 0;

static void startCheck(const String &newNonce, const String &newCtx) {
  nonce = newNonce;
  ctx = newCtx;
  stimuli = STIMULI;
  uint32_t at = millis() + FIRST_MIN_MS + esp_random() % (FIRST_MAX_MS - FIRST_MIN_MS + 1); // the device picks this moment too
  for (int i = 0; i < stimuli; i++) {
    planAt[i] = at;
    reactionMs[i] = -1;
    at += GAP_MIN_MS + esp_random() % (GAP_MAX_MS - GAP_MIN_MS + 1); // the device picks the moment
  }
  endAt = planAt[stimuli - 1] + REACT_MAX_MS + TAIL_MS;
  fired = 0;
  green.beatCount = 0;
  checkStartedAt = millis();
  tremorStart(checkStartedAt);
  lastBuzz = {0, 0, 0, 0};
  running = true;
}

static void fire(uint32_t now) {
  const char side = (esp_random() & 1) ? 'L' : 'R';
  firedAt[fired] = now;
  restAtStimulus = motionRest;
  digitalWrite(PIN_LAMP, HIGH);
  buzzer(true);
  lampOffAt = now + FLASH_MS;
  Serial.printf("{\"type\":\"stim\",\"i\":%d,\"side\":\"%c\",\"t\":%lu}\n", fired, side, (unsigned long)now);
  fired++;
}

static void finishCheck(uint32_t now) {
  running = false;
  int bpm = 0;
  const bool pulse = readPulse(green, now, bpm);
  int reactions = 0;
  for (int i = 0; i < stimuli; i++) {
    if (reactionMs[i] >= 0) reactions++;
  }
  // With a gyroscope, a pulse only counts when a hand held the unit: no second of the check was still.
  const bool held = !hasGyro || stillest >= HELD_MIN_DPS;
  // The buzz comes last, when the pulse, the reactions and the tremor have all been read: it stops
  // every other reading for 0.7 s, and a check with one flash is too short to hide that from the
  // 12 s the pulse is read from.
  lastBuzz = buzz(CHECK_BUZZ_HZ, CHECK_BUZZ_MS);
  const bool pulseCounts = pulse && held;
  if (!pulseCounts) bpm = 0;
  const bool pass = pulseCounts && reactions >= min(2, stimuli);
  const bool hasBuzz = PIN_RELAY >= 0 && hasGyro;
  const bool vibration = hasBuzz && held && lastBuzz.rmsMg >= VIBRATION_HELD_MIN_MG;
  const int score = (pulseCounts ? 50 : 0) + (int)lroundf(40.0f * reactions / stimuli) + (vibration ? 10 : 0);
  const String heldField = hasGyro ? String(",\"held\":") + (held ? "true" : "false") + ",\"tremor\":" + String(max(stillest, 0.0f), 2)
                                   : String("");
  const String knockField = hasBuzz ? String(",\"buzz\":") + String((int)lroundf(lastBuzz.rmsMg)) + ",\"vibration\":" + (vibration ? "true" : "false")
                                    : String("");
  // The three kinds of evidence, for the screen and the site (not signed: pass and score decide).
  // The body's own proof is the tremor rule: a hand held the unit. Without a gyroscope nothing measures it.
  const char *physical = hasGyro ? (held ? "pass" : "fail") : "na";
  const String axesField = String(",\"axes\":{\"cardio\":\"") + (pulseCounts ? "pass" : "fail") + "\",\"reflex\":\"" +
                           (reactions >= min(2, stimuli) ? "pass" : "fail") + "\",\"physical\":\"" + physical +
                           "\",\"stimulusLocked\":" + (reactions > 0 ? "true" : "false") + "}";
  Serial.printf("{\"type\":\"verdict\",\"nonce\":\"%s\",\"ctx\":\"%s\",\"deviceId\":\"%s\",\"pass\":%s,\"score\":%d,\"bpm\":%d,\"reactions\":%d%s,\"sig\":\"%s\"}\n",
                nonce.c_str(), ctx.c_str(), DEVICE_ID, pass ? "true" : "false", score, bpm, reactions,
                (heldField + knockField + axesField).c_str(), sign(nonce, ctx, pass, score).c_str());
}

static void stepCheck(uint32_t now) {
  if (fired < stimuli && (int32_t)(now - planAt[fired]) >= 0) fire(now);

  // A new press counts for the newest stimulus, once, inside its window.
  const bool down = digitalRead(PIN_BUTTON) == LOW;
  if (down && !buttonWasDown && fired > 0) {
    const int i = fired - 1;
    const uint32_t delay = now - firedAt[i];
    if (reactionMs[i] < 0 && delay >= REACT_MIN_MS && delay <= REACT_MAX_MS) {
      reactionMs[i] = delay;
      Serial.printf("{\"type\":\"react\",\"i\":%d,\"ms\":%lu}\n", i, (unsigned long)delay);
    }
  }
  buttonWasDown = down;

  // A flinch: the hand suddenly moves several times more than it did just before the flash.
  if (hasGyro && fired > 0) {
    const int i = fired - 1;
    const uint32_t delay = now - firedAt[i];
    if (reactionMs[i] < 0 && delay >= FLINCH_MIN_MS && delay <= FLINCH_MAX_MS &&
        motion > max(FLINCH_MIN_DPS, FLINCH_FACTOR * restAtStimulus)) {
      reactionMs[i] = delay;
      Serial.printf("{\"type\":\"react\",\"i\":%d,\"ms\":%lu}\n", i, (unsigned long)delay);
    }
  }

  if ((int32_t)(now - endAt) >= 0) finishCheck(now);
}

// ---- Commands -------------------------------------------------------------------------------

// The two commands are tiny, so they are read by hand; no JSON library needed.
static String field(const String &line, const char *name) {
  const String key = String("\"") + name + "\":";
  int at = line.indexOf(key);
  if (at < 0) return "";
  at += key.length();
  if (line[at] == '"') {
    const int close = line.indexOf('"', at + 1);
    return close < 0 ? "" : line.substring(at + 1, close);
  }
  int stop = at;
  while (stop < (int)line.length() && isDigit(line[stop])) stop++;
  return line.substring(at, stop);
}

// Lowercase only, exactly as the server issues them: then no "|" can ever reach the signed text.
static bool isLowerHex(const String &s, size_t length) {
  if (s.length() != length) return false;
  for (size_t i = 0; i < s.length(); i++) {
    const char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

static void handleLine(const String &line) {
  const String cmd = field(line, "cmd");
  if (cmd == "hello") {
    Serial.printf("{\"type\":\"hello\",\"id\":\"%s\",\"fw\":\"esp-0.2\",\"pulse\":true,\"gyro\":%s,\"touch\":true,\"camera\":false,\"knock\":%s}\n", DEVICE_ID, hasGyro ? "true" : "false", PIN_RELAY >= 0 && hasGyro ? "true" : "false");
  } else if (cmd == "start" && !running) {
    const String n = field(line, "nonce");
    const String c = field(line, "ctx");
    // Only a nonce and a ctx in the server's own shapes are ever signed. Any "n" is ignored.
    if (isLowerHex(n, 32) && (c.length() == 0 || isLowerHex(c, 64))) startCheck(n, c);
  } else if (cmd == "click" && !running && PIN_RELAY >= 0) {
    // For testing the relay circuit alone, with no MPU6050: type {"cmd":"click"} in the serial monitor.
    digitalWrite(PIN_RELAY, HIGH);
    delay(150);
    digitalWrite(PIN_RELAY, LOW);
    Serial.println("{\"type\":\"click\"}");
  } else if (cmd == "knock" && !running) {
    // For trying the knock by hand: type {"cmd":"knock"} in the serial monitor.
    const Knock k = knock();
    Serial.printf("{\"type\":\"knock\",\"peak\":%d,\"ring\":%d,\"raw\":%d,\"n\":%d}\n", k.peakMg, k.ringPct, k.rawMg, k.samples);
  } else if (cmd == "burst" && !running) {
    // {"cmd":"burst","n":20,"hz":4}: 20 taps at 4 a second, then every tap's peak in mg.
    const int n = field(line, "n").toInt();
    const int hz = field(line, "hz").toInt();
    burst(n > 0 ? n : 20, hz > 0 ? hz : 4);
  } else if (cmd == "buzz" && !running) {
    // {"cmd":"buzz","hz":30,"ms":1000}: buzz for a second at 30 switches a second, then the average shake.
    const int hz = field(line, "hz").toInt();
    const int ms = field(line, "ms").toInt();
    const Buzz b = buzz(hz > 0 ? hz : 30, ms > 0 ? ms : 1000);
    Serial.printf("{\"type\":\"buzz\",\"hz\":%d,\"ms\":%d,\"rms\":%.1f,\"still\":%.1f,\"peak\":%d,\"n\":%ld}\n",
                  constrain(hz > 0 ? hz : 30, 1, 80), constrain(ms > 0 ? ms : 1000, 100, 5000), b.rmsMg, b.stillMg, b.peakMg, b.readings);
  } else if (cmd == "trace" && !running) {
    // One knock, then every accelerometer reading of it: microseconds after the tap, and x, y, z in mg.
    knock();
    Serial.printf("{\"type\":\"trace\",\"rest\":[%d,%d,%d],\"us\":[", traceRest[0], traceRest[1], traceRest[2]);
    for (int i = 0; i < traceCount; i++) Serial.printf(i ? ",%lu" : "%lu", (unsigned long)traceUs[i]);
    for (int axis = 0; axis < 3; axis++) {
      Serial.printf("],\"%c\":[", "xyz"[axis]);
      for (int i = 0; i < traceCount; i++) Serial.printf(i ? ",%d" : "%d", traceMg[i][axis]);
    }
    Serial.print("]}\n");
  }
}

// ---- Arduino --------------------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_LAMP, OUTPUT);
  if (PIN_BUZZER >= 0) pinMode(PIN_BUZZER, OUTPUT);
  analogReadResolution(12);
  setupMotion();
  if (PIN_RELAY >= 0) {
    pinMode(PIN_RELAY, OUTPUT);
    digitalWrite(PIN_RELAY, LOW);
  }
}

void loop() {
  static uint32_t nextSample = 0;
  static uint32_t nextSend = 0;
  static String line;
  const uint32_t now = millis();

  while (Serial.available()) {
    const char c = Serial.read();
    if (c == '\n') {
      handleLine(line);
      line = "";
    } else if (line.length() < 200) {
      line += c;
    }
  }

  greenReads.add(analogRead(PIN_PULSE));

  if ((int32_t)(now - nextSample) >= 0) {
    nextSample = now + SAMPLE_EVERY_MS;
    const float pulse = greenReads.take(PIN_PULSE);
    green.feed(now, pulse);
    if (hasGyro) readMotion();
    if (hasGyro && running) tremorStep(now);
    if ((int32_t)(now - nextSend) >= 0) {
      nextSend = now + SEND_EVERY_MS;
      Serial.printf("{\"type\":\"s\",\"t\":%lu,\"p\":%d,\"m\":%.2f}\n", (unsigned long)now, (int)lroundf(pulse), motion);
    }
  }

  if (lampOffAt && (int32_t)(now - lampOffAt) >= 0) {
    digitalWrite(PIN_LAMP, LOW);
    buzzer(false);
    lampOffAt = 0;
  }

  if (running) stepCheck(now);
}
