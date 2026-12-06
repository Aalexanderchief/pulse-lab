# Pulse 2080 — Pitch Talking Points, Medical Implant Facts & Sensor Physics Notes

> Working notes for the Deutsche Bank HackITall 2026 pitch, live demo narrative, and judge Q&A.

---

## 1. Core Reframe: "We Aren't Looking for Metal — We're Listening for Active Motors & Living Physics"

A common first question from judges: *"What if a robot hand is built out of titanium, carbon fiber, or silicone? Or what if a human has metal implants or wears a ring?"*

The answer flips the problem cleanly:

1. **Medical implants don't trigger false rejects:**
   - **Titanium (`Ti-6Al-4V`)** — the standard for bone plates, screws, rods, joint replacements, and osseointegration anchors — is **non-ferromagnetic** (only weakly paramagnetic) and **unpowered**. Zero static shift, zero EM waves.
   - **Cobalt-Chromium (`Co-Cr`)** — joints, stents, dental implants — is **non-ferromagnetic to negligible** and unpowered.
   - **316L Stainless Steel** — older plates/wires/screws — is austenitic (**mostly non-ferromagnetic**; cold-working can add mild static magnetism, which produces at most a steady DC offset, never active AC waves).
   - **Honest exceptions to acknowledge if asked:**
     - **Cochlear implants** (internal magnet in the skull — far from the hand) and **pre-1990s ferromagnetic aneurysm clips** (head, not hand).
     - **Pacemakers / ICDs / LVADs** (chest): even if a pacemaker flattens heart-rate variability on the cardiovascular axis, Pulse uses a **3-Axis Autonomic Quorum** (Cardiovascular + Involuntary Reflex + Physicality; pass requires **≥ 2 axes + ≥ 1 stimulus-locked reaction**), so an augmented human with a pacemaker still passes cleanly.
     - **A human with a motorized bionic prosthetic hand:** Motorized prosthetics *do* contain DC/BLDC motors, gears, and lithium batteries. Holding the phone in the prosthetic hand flags the active motor field (just as MRI suites require removing motorized prosthetics), and Pulse's adaptive ladder lets the user verify with their biological hand or via **Camera Cardio + Eye/Blink Reflex (2/3 quorum)**.

2. **Passive human accessories (steel ring, watch, MagSafe) vs. Robotic/Bionic actuators:**
   - **Passive metal (`STATIC METAL`)** creates a **steady DC offset** (`Δ µT > 10 µT`, rate `≈ 0 µT/s`). Pulse treats this as a **soft step-up warning**, not an automatic bot rejection.
   - **Motorized / robotic / bionic arms (`DYNAMIC MOTOR`)** must push **active electric currents** through BLDC motors, servos, solenoids, or PWM drivers to grip, stabilize, or fake a flinch. By **Ampère's Law** ($B = \frac{\mu_0 I}{2\pi r}$), changing current generates **time-varying electromagnetic fields ("magnetic waves", high `µT/s` AC fluctuations while the phone isn't rotating)**.
   - **A titanium, aluminum, carbon-fiber, or silicone shell CANNOT hide active electric motors or wiring currents.**

---

## 2. How Pulse Defeats a Soft Fabric / Pillow / Silicone Fake Hand

A clever attacker might ask: *"What if I wrap the phone in soft fabric, put it on a pillow, or clamp it in a passive silicone dummy hand? It damps the buzz like human flesh AND has zero metal!"*

Pulse defeats inanimate soft spoofs with **4 orthogonal biological signatures**:

1. **Physiological Micro-Tremor (`tremorBandRms`, ≥ 4 Hz high-pass gyro band):**
   - Living muscles fire asynchronously at ~6–12 Hz (plus ballistocardiography), even when holding a phone steadily with **both hands**.
   - Inanimate surfaces — whether rigid steel/plastic/cardboard OR soft pillow/fabric/silicone — sit at the Bosch BMI160 white-noise floor (`~0.04–0.15 °/s`).
   - High-pass filtering above ~4 Hz also strips slow 1 Hz pillow rocking after a tap *and* constant DC gyro bias.
2. **De-Biased 3D Postural Sway (`restTiltDriftDeg`):**
   - Integrating mean-removed 3D gyro rate measures real postural wander while rejecting constant sensor bias.
3. **Stimulus-Locked Neuromuscular Response (`postBuzzGyroRms` & `flinchMs`):**
   - In Strong Check, 3 randomized haptic buzzes test involuntary post-buzz hand micro-reactions (`280–770 ms` strictly *after* the buzz stops so table rattle never counts). Dead fabric/silicone decays straight back to noise.
4. **Grip Posture (`flatnessDeg`) & Acoustic Coupling (`buzzRms`, `zChatterRatio`, `dampingRatio`, `decayRatio`):**
   - Separates flat rigid surfaces (steel chatter, hard plastic, hollow cardboard resonance) from soft tissue grip.

---

## 3. Pitch Soundbites (Ready for Stage)

- *"Faking a video costs pennies in 2080. Faking a living body with a heartbeat, involuntary reflexes, and zero motor-field emissions doesn't scale."*
- *"We aren't banning augmented humans — titanium medical implants are non-ferromagnetic and unpowered, and our 2-of-3 autonomic quorum protects people with pacemakers. What gives away a robotic arm isn't the metal shell — it's the active magnetic waves from the electric motors driving it."*
- *"Just like Apple FaceID runs inside a phone's Secure Enclave rather than inside a web browser tab, Pulse OS-Enclave runs natively on the phone's raw AKM09918 magnetometer and 200 Hz BMI160 IMU — sending **0 bytes** of raw sensor data off the device, only a short HMAC-signed living signature bound to the exact EUR 250,000 transaction hash (`ctx`)."*

---

## 4. Empirical 6-Material Calibration Results (Huawei STK-LX1 · 353 Hz BMI160 + AKM09918)

Measured live on a real Huawei STK-LX1 (`1.4 s` buzz, magnetometer zeroed in air away from metal before each run, `0.9–1.3 s` tap-settle delay):

| Environment | `restGyro` (°/s) | `tremor` (≥4 Hz °/s) | `tiltDrift` (°) | `buzzGyro` (°/s) | `postGyro` (°/s) | `flatDeg` (°) | `buzzRms` (m/s²) | `magΔ` (µT) | Tuned Class |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **1 Hand (Natural)** | **6.12** | **3.75** | **1.37** | **3.54** | **3.59** | 52.8 | 0.65 | 1.5 | `HUMAN_HAND` |
| **2 Hands (Steady)** | **5.58** | **3.12** | **0.55** | **3.69** | **3.74** | 54.5 | 0.65 | 1.6 | `HUMAN_HAND` |
| **Soft Fabric (Tilted)** | 0.50 | 0.41 | 0.05 | **0.30** | 0.44 | 19.5 | 0.57 | 4.6 | `SOFT_FABRIC` |
| **Steel Plate** | 0.26 | 0.17 | 0.03 | **1.13** | 0.24 | 0.5 | 0.64 | 2.5 | `RIGID_SURFACE` |
| **Hard Plastic** | 0.63 | 0.46 | 0.06 | **0.97** | 1.15 | 3.7 | 0.61 | 6.4 | `RIGID_SURFACE` |
| **Wood / Plywood** | 0.25 | 0.19 | 0.03 | **0.73** | 0.17 | 4.5 | 0.56 | 2.1 | `RIGID_SURFACE` |

### Key Empirical Findings & Tuned Thresholds
- **6.8×–9.2× gap between ANY living hand and ALL inanimate surfaces** (including tilted soft fabric that mimics flesh accel damping `0.57` vs `0.65 m/s²`!):
  - `HAND_REST_GYRO_MIN_DPS = 1.60 °/s` (inanimate max `0.63`, living min `5.58`)
  - `HAND_TREMOR_BAND_MIN_DPS = 1.05 °/s` (inanimate max `0.46`, living min `3.12`)
  - `HAND_TILT_DRIFT_MIN_DEG = 0.16°` (inanimate max `0.06°`, living min `0.55°`)
  - `HAND_BUZZ_GYRO_MIN_DPS = 1.75 °/s` (inanimate max `1.13`, living min `3.54`)
- **Soft fabric vs. rigid surfaces** cleanly split by rotational buzz coupling (`SOFT_FABRIC_BUZZ_GYRO_MAX_DPS = 0.55 °/s`): cloth absorbs buzz rotation (`0.30 °/s`), while wood/plastic/steel skitter (`0.73–1.13 °/s`).
- **Stress tests verified on tuned APK:**
  - Braced-elbows 2-hand grip (quietest human posture): `restGyro 2.02 °/s`, `tremor 1.36 °/s`, `tiltDrift 0.18°`, `buzzGyro 2.30 °/s` → **`LIVE HUMAN HAND`** ✅
  - Harder textile (denim jacket): → **`SOFT FABRIC / FAKE SURFACE · REJECTED`** ✅

---

## 5. Known Hardware Caveat & Future Fix: AKM09918 Post-Saturation Offset Shift

- **Observed behavior**: Bringing the phone directly against a strong laptop lid/speaker neodymium magnet spikes `TYPE_MAGNETIC_FIELD` to **~4,000 µT** (near the AKM09918's `±4,912 µT` saturation ceiling). After pulling away, the ambient reading can stay elevated at `60–80 µT` instead of `30–40 µT`.
- **Root cause** (confirmed via `dumpsys sensorservice`):
  1. Android's AKM background calibration daemon (`AKMD`) updates its hard-iron offset `(bias_x, bias_y, bias_z)` during the 4,000 µT spike, shifting the calibrated baseline by `20–50 µT` until a 3D figure-8 re-converges it.
  2. Minor ferromagnetic remanence (hysteresis) in tiny steel EMI shields/screws near the AKM09918 chip can add a `5–15 µT` residual DC offset.
- **Demo workaround (keep current stable build)**:
  - Avoid slamming the phone directly onto 4,000 µT laptop lid magnets during the demo (demonstrate metal/motor detection at a few centimeters, where readings stay in `80–500 µT`).
  - If it ever saturates, wave the phone in a quick **3D figure-8** away from metal and tap **Zero in Hand**.
- **Planned post-hackathon hardening (documented, not shipped yet to keep demo APK frozen)**:
  - Switch `SensorEngine.java` to `Sensor.TYPE_MAGNETIC_FIELD_UNCALIBRATED` (`values[0..2]` raw + `values[3..5]` AKM bias), **freezing** `(lockedBiasX, lockedBiasY, lockedBiasZ)` on startup / **Zero in Hand** in clean air and computing `raw - lockedBias` so `AKMD` spikes can never shift the baseline, while preserving automatic fallback to `TYPE_MAGNETIC_FIELD` on devices without uncalibrated mag.
  - Pair with high-pass **AC magnetic wave RMS** (> 1 Hz) so active motors/servos stand out cleanly even in the presence of residual DC remanence.
