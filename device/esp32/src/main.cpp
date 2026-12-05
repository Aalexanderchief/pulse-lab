// Pulse device firmware for an ESP32 with an analog pulse sensor.
//
// Two jobs, both over USB serial at 115200 baud (protocol: device/PROTOCOL.md):
//   1. Sensor hub: it always streams pulse samples, so a Raspberry Pi can read them.
//   2. Stand-alone device: on "start" it runs a check itself, decides and signs.
//
// secrets.h holds DEVICE_KEY: this device's own key, HMAC-SHA256(DEVICE_MASTER_KEY, "pulse-esp-01")
// in hex, never the master key itself.
//
// Wiring: pulse sensor signal -> GPIO 34, sensor + -> 3V3 (never 5 V), sensor - -> GND.
// The reaction input is the BOOT button already on the board (GPIO 0): press it when the lamp
// flashes. That is a deliberate press, so it proves a hand is here, not a reflex. Say so on stage.

#include <Arduino.h>
#include <esp_random.h>

#include "hmac_sha256.h"
#include "secrets.h" // DEVICE_KEY (the per-device key); copy include/secrets.example.h to include/secrets.h

static const char *DEVICE_ID = "pulse-esp-01";
static const int PIN_PULSE = 34;
static const int PIN_BUTTON = 0; // BOOT button, pressed = LOW
static const int PIN_LAMP = 2;   // on-board lamp on most dev boards
static const int PIN_BUZZER = -1; // set to a pin when a buzzer is wired

static const uint32_t SAMPLE_EVERY_MS = 10; // 100 samples a second
static const uint32_t SEND_EVERY_MS = 20;   // 50 sent a second
static const int STIMULI = 3; // fixed on the device; a count sent by the browser is never read
static const uint32_t BASELINE_MS = 5000;
static const uint32_t GAP_MIN_MS = 1800;
static const uint32_t GAP_MAX_MS = 2800;
static const uint32_t REACT_MIN_MS = 60;
static const uint32_t REACT_MAX_MS = 700;
static const uint32_t TAIL_MS = 1200;
static const uint32_t FLASH_MS = 180;
static const uint32_t DEBOUNCE_MS = 20;
static const int MAX_BEATS = 48;
static const size_t MAX_LINE = 300;

// 12-bit ADC counts. Untested on a board: tune these three against the real sensor.
static const float NOISE_FLOOR = 25;   // a wave smaller than this is nobody touching the sensor
static const float ENVELOPE_MAX = 900; // one knock must not set the threshold above every real beat
static const int RAIL_MARGIN = 8;      // this close to 0 or 4095 the signal is clipped
static const uint32_t SETTLE_MS = 1000; // the filters need this long after a reset

// ---- Beat detection -------------------------------------------------------------------------

static float slowMean = 0;  // follows the sensor's resting level
static float smooth = 0;    // the pulse wave with the resting level removed
static float envelope = NOISE_FLOOR; // recent size of the wave
static uint32_t filterSince = 0;
static bool above = false;
static uint32_t lastBeatMs = 0;
static uint32_t beats[MAX_BEATS];
static int beatCount = 0;

static void addBeat(uint32_t at) {
  if (beatCount == MAX_BEATS) {
    memmove(beats, beats + 1, sizeof(uint32_t) * (MAX_BEATS - 1));
    beatCount--;
  }
  beats[beatCount++] = at;
}

static void resetFilter(uint32_t now) {
  slowMean = 0;
  smooth = 0;
  envelope = NOISE_FLOOR;
  above = false;
  lastBeatMs = now;
  filterSince = now;
  beatCount = 0;
}

static void feedSample(uint32_t now, int raw) {
  if (raw <= RAIL_MARGIN || raw >= 4095 - RAIL_MARGIN) { // clipped: learn nothing from it
    envelope = NOISE_FLOOR;
    above = false;
    return;
  }
  if (slowMean == 0) slowMean = raw;
  slowMean += 0.01f * (raw - slowMean);           // about 1 s
  smooth += 0.12f * ((raw - slowMean) - smooth);  // about 80 ms
  // With no beat for 2 s the envelope is probably left over from a knock, so it shrinks faster.
  const float decay = now - lastBeatMs > 2000 ? 0.98f : 0.998f;
  envelope = min(ENVELOPE_MAX, max(max(envelope * decay, fabsf(smooth)), NOISE_FLOOR));
  const float threshold = max(0.4f * envelope, NOISE_FLOOR);
  if (!above && smooth > threshold && now - lastBeatMs > 330) {
    above = true;
    lastBeatMs = now;
    if (now - filterSince >= SETTLE_MS) addBeat(now);
  } else if (above && smooth < 0) {
    above = false;
  }
}

// "pass" when the last 12 s hold at least 6 beats at a human rate, with intervals that vary a little
// (a heart) but not wildly (noise). "warn" when they hardly vary at all (synthetic or pacemaker).
static const char *readPulse(uint32_t now, int &bpm) {
  uint32_t recent[MAX_BEATS];
  int n = 0;
  for (int i = 0; i < beatCount; i++) {
    if (now - beats[i] <= 12000) recent[n++] = beats[i];
  }
  bpm = 0;
  if (n < 6) return "fail";
  float sum = 0, sumSq = 0, diffSq = 0;
  const int m = n - 1;
  float previous = 0;
  for (int i = 0; i < m; i++) {
    const float interval = recent[i + 1] - recent[i];
    sum += interval;
    sumSq += interval * interval;
    if (i > 0) diffSq += (interval - previous) * (interval - previous);
    previous = interval;
  }
  const float mean = sum / m;
  const float variance = max(0.0f, sumSq / m - mean * mean);
  const float cv = sqrtf(variance) / mean;
  const float rmssd = m > 1 ? sqrtf(diffSq / (m - 1)) : 0;
  const float rate = 60000.0f / mean;
  if (rate < 45 || rate > 180 || cv > 0.25f) return "fail";
  bpm = (int)lroundf(rate);
  return rmssd < 2.0f ? "warn" : "pass";
}

// ---- One check ------------------------------------------------------------------------------

static bool running = false;
static String nonce;
static String ctx;
static uint32_t planAt[STIMULI];
static uint32_t firedAt[STIMULI];
static int32_t reactionMs[STIMULI]; // -1 = none
static int fired = 0;
static uint32_t endAt = 0;
static uint32_t lampOffAt = 0;
static bool buttonRaw = false;      // as last read
static bool buttonDown = false;     // after debouncing
static uint32_t buttonChangedAt = 0;

static void startCheck(const String &newNonce, const String &newCtx) {
  const uint32_t now = millis();
  nonce = newNonce;
  ctx = newCtx;
  uint32_t at = now + BASELINE_MS;
  for (int i = 0; i < STIMULI; i++) {
    planAt[i] = at;
    reactionMs[i] = -1;
    at += GAP_MIN_MS + esp_random() % (GAP_MAX_MS - GAP_MIN_MS + 1); // the device picks the moment
  }
  endAt = planAt[STIMULI - 1] + REACT_MAX_MS + TAIL_MS;
  fired = 0;
  resetFilter(now);
  buttonRaw = buttonDown = digitalRead(PIN_BUTTON) == LOW; // a button already held is not a press
  buttonChangedAt = now;
  running = true;
}

static void fire(uint32_t now) {
  const char side = (esp_random() & 1) ? 'L' : 'R';
  firedAt[fired] = now;
  digitalWrite(PIN_LAMP, HIGH);
  if (PIN_BUZZER >= 0) digitalWrite(PIN_BUZZER, HIGH);
  lampOffAt = now + FLASH_MS;
  Serial.printf("{\"type\":\"stim\",\"i\":%d,\"side\":\"%c\",\"t\":%lu}\n", fired, side, (unsigned long)now);
  fired++;
}

static void finishCheck(uint32_t now) {
  running = false;
  int bpm = 0;
  const char *cardio = readPulse(now, bpm);
  int reactions = 0;
  for (int i = 0; i < STIMULI; i++) {
    if (reactionMs[i] >= 0) reactions++;
  }
  // Two axes are needed and this board has no physicality sensor, so both of these must pass.
  const bool reflex = reactions >= 2;
  const bool pass = strcmp(cardio, "pass") == 0 && reflex;
  const int cardioPoints = strcmp(cardio, "pass") == 0 ? 45 : strcmp(cardio, "warn") == 0 ? 15 : 0;
  const int score = (int)lroundf(cardioPoints + 35.0f * reactions / STIMULI);
  char sig[65];
  pulse::signVerdict(DEVICE_KEY, nonce.c_str(), ctx.c_str(), DEVICE_ID, pass, score, sig);
  Serial.printf("{\"type\":\"verdict\",\"nonce\":\"%s\",\"ctx\":\"%s\",\"deviceId\":\"%s\",\"pass\":%s,\"score\":%d,"
                "\"bpm\":%d,\"reactions\":%d,\"axes\":{\"cardio\":\"%s\",\"reflex\":\"%s\",\"physical\":\"na\","
                "\"stimulusLocked\":%s},\"sig\":\"%s\"}\n",
                nonce.c_str(), ctx.c_str(), DEVICE_ID, pass ? "true" : "false", score, bpm, reactions, cardio,
                reflex ? "pass" : "fail", reflex ? "true" : "false", sig);
}

static void stepCheck(uint32_t now) {
  if (fired < STIMULI && (int32_t)(now - planAt[fired]) >= 0) fire(now);

  const bool raw = digitalRead(PIN_BUTTON) == LOW;
  if (raw != buttonRaw) {
    buttonRaw = raw;
    buttonChangedAt = now;
  } else if (raw != buttonDown && now - buttonChangedAt >= DEBOUNCE_MS) {
    buttonDown = raw;
    // A new press counts for the newest stimulus, once, timed from when the contact first closed.
    if (buttonDown && fired > 0) {
      const int i = fired - 1;
      const int32_t delay = (int32_t)(buttonChangedAt - firedAt[i]);
      if (reactionMs[i] < 0 && delay >= (int32_t)REACT_MIN_MS && delay <= (int32_t)REACT_MAX_MS) {
        reactionMs[i] = delay;
        Serial.printf("{\"type\":\"react\",\"i\":%d,\"ms\":%ld}\n", i, (long)delay);
      }
    }
  }

  if ((int32_t)(now - endAt) >= 0) finishCheck(now);
}

// ---- Commands -------------------------------------------------------------------------------

// The two commands are tiny, so they are read by hand; no JSON library needed.
static int skipSpace(const String &line, int at) {
  while (at < (int)line.length() && isSpace(line[at])) at++;
  return at;
}

// The text of a string field. False when the field is there but is not a complete string;
// a field that is absent gives true and leaves `value` empty.
static bool field(const String &line, const char *name, String &value) {
  const String key = String("\"") + name + "\"";
  value = "";
  for (int found = line.indexOf(key); found >= 0; found = line.indexOf(key, found + 1)) {
    int at = skipSpace(line, found + key.length());
    if (line[at] != ':') continue; // the same text as somebody's value, not a field name
    at = skipSpace(line, at + 1);
    if (line[at] != '"') return false;
    const int close = line.indexOf('"', at + 1);
    if (close < 0) return false;
    value = line.substring(at + 1, close);
    return true;
  }
  return true;
}

// Lowercase hex of exactly this length: the server's shape, so no '|' is ever signed.
static bool isLowerHex(const String &s, size_t length) {
  if (s.length() != length) return false;
  for (size_t i = 0; i < length; i++) {
    if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return false;
  }
  return true;
}

static void handleLine(const String &line) {
  String cmd, newNonce, newCtx;
  if (!field(line, "cmd", cmd)) return;
  if (cmd == "hello") {
    Serial.printf("{\"type\":\"hello\",\"id\":\"%s\",\"fw\":\"0.2\",\"pulse\":true,\"gyro\":false,\"touch\":true,"
                  "\"camera\":false,\"ir\":false,\"leds\":true}\n",
                  DEVICE_ID);
  } else if (cmd == "start" && !running) {
    if (!field(line, "nonce", newNonce) || !field(line, "ctx", newCtx)) return;
    if (isLowerHex(newNonce, 32) && (newCtx.length() == 0 || isLowerHex(newCtx, 64))) startCheck(newNonce, newCtx);
  }
}

// ---- Arduino --------------------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_LAMP, OUTPUT);
  if (PIN_BUZZER >= 0) pinMode(PIN_BUZZER, OUTPUT);
  analogReadResolution(12);
}

void loop() {
  static uint32_t nextSample = 0;
  static uint32_t nextSend = 0;
  static String line;
  static bool tooLong = false;
  const uint32_t now = millis();

  while (Serial.available()) {
    const char c = Serial.read();
    if (c == '\n') {
      if (!tooLong) handleLine(line); // a cut-off line is dropped, not guessed at
      line = "";
      tooLong = false;
    } else if (line.length() < MAX_LINE) {
      line += c;
    } else {
      tooLong = true;
    }
  }

  if ((int32_t)(now - nextSample) >= 0) {
    nextSample = now + SAMPLE_EVERY_MS;
    const int raw = analogRead(PIN_PULSE);
    feedSample(now, raw);
    if ((int32_t)(now - nextSend) >= 0) {
      nextSend = now + SEND_EVERY_MS;
      Serial.printf("{\"type\":\"s\",\"t\":%lu,\"p\":%d,\"m\":0}\n", (unsigned long)now, raw);
    }
  }

  if (lampOffAt && (int32_t)(now - lampOffAt) >= 0) {
    digitalWrite(PIN_LAMP, LOW);
    if (PIN_BUZZER >= 0) digitalWrite(PIN_BUZZER, LOW);
    lampOffAt = 0;
  }

  if (running) stepCheck(now);
}
