# Pulse: Phone Haptic-Magnetic Check & Handheld Enclave Approach

This document specifies the **camera-free, 2-second phone approach** and the **ESP32 handheld enclave approach** for Pulse (Deutsche Bank HackITall 2026), integrating physical hand dynamics and magnetic anomaly sensing into Pulse's **3-Speed Adaptive CAPTCHA** and **3-Axis Quorum** model.

---

## 1. Motivation: Fast Everyday UX + Embodied-AI Resilience

Traditional webcam rPPG + ocular checks take ~10–15 s and require good lighting and a camera. Adding hand-level physical sensing gives Pulse two major advantages while keeping all raw sensor telemetry strictly local (0 bytes of raw waveforms or frames ever leave the device):

1. **2-Second Camera-Free Fast Check**: Hold a phone (or touch a handheld USB puck) → an unpredictable vibration/startle pulse fires → the device checks living hand mechanics in ~2 seconds, even in the dark.
2. **Stronger Physicality Axis (Route A + Route B)**:
   - Against **software AI / digital injection (CEN/TS 18099)**: sensors run inside a sealed hardware enclave (2080 phone Secure Enclave; today's ESP32 / Raspberry Pi stand-in) and sign the verdict with per-device derived HMAC (`K_dev = HMAC(DEVICE_MASTER_KEY, deviceId)`) bound to the transaction hash (`ctx`).
   - Against **embodied robots / synthetic hands (ISO/IEC 30107-3)** while supporting **2080 augmented humans**: combines viscoelastic soft-tissue damping, `6–12 Hz` physiological micro-tremor, magnetic-field integrity, and living cardiovascular PPG inside our **3-Axis Quorum** (`>= 2` passing axes AND `>= 1` stimulus-locked response).

---

## 2. Approach A: Phone-in-Hand (`/#/phone` & 2080 Phone Enclave)

Implemented in `web/src/sensors/haptic.ts` and `web/src/screens/Phone.tsx`.

### 2.1 2-Second Haptic Grip & Mechanical Impedance Probe
- **Mechanism**:
  1. **Resting baseline (`~480–720 ms`, random via `crypto.getRandomValues`)**: Samples the phone's IMU (`DeviceMotionEvent` — linear acceleration + gyroscope, e.g., Bosch `BMI160` at 60–200 Hz) to measure resting physiological micro-tremor (`restGyroRms`, `restAccelRms`).
  2. **Unpredictable vibration pulse (`220 ms`)**: Fires `navigator.vibrate(220)` (Taptic Engine / LRA in native 2080 enclaves) and records active vibration amplitude (`buzzRms`).
  3. **Ring-down & involuntary flinch (`~900 ms`)**: Measures post-buzz damping ratio (`ringDownRms / buzzRms`) and scans `100–500 ms` after buzz onset for an involuntary grip micro-flinch (`flinchMs`).
- **Physical separation**:
  - **Living human hand**: Soft viscoelastic tissue + bone + tendons dampen vibration smoothly, exhibit natural resting micro-tremor (`>= 0.65°/s` gyro or `>= 0.06 m/s²` linear accel), and often produce an involuntary grip flinch.
  - **Rigid table / tripod / static mount**: Near-zero resting micro-tremor, sharp rigid ringing, no involuntary flinch → rejected (`RIGID SURFACE / TABLE`).
  - **Synthetic / robotic hand (even under silicone skin)**: Rigid metal/carbon endoskeleton + actuator stiffness yields a distinct damping/resonance signature.

### 2.2 Magnetic Anomaly Sensing (Zero-Flag Chrome Compass-vs-Gyro + Raw Magnetometer)
- **Physics**: Living human flesh, bone, and water are diamagnetic ($\mu_r \approx 1.00000$, magnetically transparent) — holding a phone in a bare human hand causes ~0 µT local distortion. A robotic hand hiding steel linkages, permanent-magnet BLDC/servo motors, Hall encoders, or active DC current loops perturbs the local magnetic field.
- **How it runs in stock Chrome Android (zero flags required)**:
  - Modern Chrome blocks raw `new Magnetometer()` by default for anti-fingerprinting (even when legacy flags are toggled).
  - `haptic.ts` automatically falls back to **Compass-vs-Gyro Sensor Fusion**: it compares absolute geomagnetic heading (`deviceorientationabsolute`, driven by the phone's 3-axis magnetometer such as `AKM09918`) against real physical yaw from the gyroscope (`DeviceMotionEvent`, e.g., `BMI160`).
  - **Turning a human hand naturally**: both compass and gyro rotate together → divergence `≈ 0°` (**Clean**).
  - **Bringing metal, a magnet, or an active motor near the phone**: gyro sees `0°` physical rotation while the magnetic compass swings `>= 14°` → **`WARN: Ferromagnetic / actuator anomaly`**.
- **Handling false positives (rings, MagSafe, 2080 cybernetic prosthetics)**:
  - A magnetic anomaly **never** auto-bans a human on its own. It marks `Physicality` as `WARN` and triggers **step-up verification** through the other two axes (Cardiovascular pulse/HRV + Involuntary Reflex). An augmented human with a metal implant passes via Pulse + Reflex; a full android fails living biology.

### 2.3 2080 Native Device Equivalents (Phones & Laptops)
- **Smartphones (e.g., iPhone 16 side pressure button / Android StrongBox)**: OS Secure Enclave reads capacitive skin contact + continuous force pressure + Taptic Engine damping + raw 3-axis magnetometer directly, outside any untrusted browser.
- **Laptops / PCs**: Force Touch trackpads (built-in Taptic Engine + force sensors under glass) provide the same palm/finger buzz-and-damping surface; desktops use a small USB-C handheld enclave puck.

---

## 3. Approach B: ESP32 Handheld Enclave Puck (Physical Prototype)

Acts either **standalone over USB WebSerial** (works directly from Vercel HTTPS, zero Wi-Fi/mixed-content risk) or **tethered over USB to the Raspberry Pi** (`--sensor /dev/ttyUSB0`) alongside the USB + IR cameras.

### 3.1 Build With Current Kit (Zero Extra Purchases)

| Component (in kit) | ESP32 Pin | Role in 3-Axis Model | Notes & Honesty Guardrails |
|---|---|---|---|
| **Analog Pulse Sensor** | `GPIO 34`, `3V3`, `GND` | **Axis 1 (Cardiovascular)**: capillary PPG pulse, HRV (`RMSSD`), stimulus-locked HR startle delta | Strongest anti-android signal (silicone skin has no pulsing capillary blood). Never power with `5V`. |
| **MPU6050** (6-axis accel + gyro) | I2C `GPIO 21 (SDA)`, `GPIO 22 (SCL)`, `3V3`, `GND` | **Axis 2 (Reflex)** + **Axis 3 (Physicality)**: `6–12 Hz` resting hand micro-tremor (hand vs. table) + `60–400 ms` involuntary hand micro-flinch on startle | Replaces deliberate `BOOT` button press with a true involuntary reflex. |
| **Active or Passive Buzzer + Flash LED** | `GPIO 2` (LED), `GPIO 25` (buzzer) | Hardware-timed unpredictable startle stimulus (`esp_random()`) | Active buzzer uses `HIGH/LOW`; passive piezo uses `tone(pin, 1400, 150)`. |
| **Insulated Capacitive TouchPad** (built-in ESP32 `touchRead`) | `GPIO 13` (`T4`) → small foil pad **covered with thin tape/plastic** | **Presence / UX only**: detects hand-on-puck vs. sitting on desk | **Never leave bare metal exposed** (ESD risk). **Do not claim anti-robot security** (a conductive stylus can trigger capacitive touch). |
| **Internal ESP32 Hall Sensor** (`hallRead()`, classic `esp32dev` only) | Internal (no wiring) | Optional **Axis 3 bonus**: detects a real permanent magnet / actuator motor within 1–2 cm of the metal RF shield | Classic WROOM-32 only (not S3/C3). Average 16–32 samples; detects real magnets, not unmagnetized steel. |

### 3.2 Optional Hardware Upgrade (~25–50 RON)
If adding parts before the venue for full ESP32 haptic damping + microtesla magnetometry:
1. **3V Coin Vibration Motor (10 mm)** — **must** be driven through an NPN transistor (`2N2222`/`BC547`/`S8050`) + `1 kΩ` base resistor + `1N4148`/`1N4007` flyback diode (or a pre-built 3V vibration module); never drive directly from an ESP32 GPIO pin. Mount rigidly on the same plate as the `MPU6050`.
2. **`QMC5883L` / `HMC5883L` (GY-271) 3-axis Magnetometer** — shares the exact same I2C bus (`GPIO 21/22`) as the `MPU6050` for full µT magnetic field measurement.
3. *(Optional)* **`FSR402` Force-Sensitive Resistor** + `10 kΩ` divider on `GPIO 35` — captures involuntary grip-squeeze curves (iPhone side-button equivalent).

---

## 4. Integration With Pulse v0.2 Protocol & 3-Speed Ladder

- **Fast Reflex (`2–3 s`)**: Webcam blink/gaze OR Phone/Puck 2-second Haptic Grip + Magnetic check (low-friction everyday CAPTCHA).
- **Quick Check (`~12 s`)**: Browser webcam rPPG + reflexes (or paired phone fingertip PPG), server-side aggregate metric validation + `MIN_DURATION_S`.
- **Strong Enclave (`≤15 s`)**: Hardware device (Pi + USB/IR camera + ESP32 puck, or ESP32 puck standalone) runs all 3 axes with hardcoded `STIMULI = 3` and signs `<nonce>|<ctx>|<deviceId>|<1|0>|<score>` using its unique derived key `K_dev`.
- **Privacy invariant**: Raw IMU streams, magnetic vectors, PPG waveforms, and camera frames **never** leave the phone or local enclave.

---

## 5. Testing Live on an Android Phone Over USB

```bash
# Terminal 1: run the local dev server
cd web && npm run dev -- --port 5173 --strictPort

# Terminal 2: forward port 5173 over USB (Chrome treats localhost as a Secure Context)
adb reverse tcp:5173 tcp:5173
adb shell am start -a android.intent.action.VIEW -d "http://localhost:5173/#/phone"
```

1. **Magnetometer check (Compass-vs-Gyro)**: Tap **Zero in hand**, hold the phone still, then bring a metal object, laptop edge, or magnet near the back of the phone (`drift >= 14°` triggers `WARN`).
2. **Haptic Grip check**: Tap **Run 2s Haptic Test** once held in hand (`LIVE HAND DETECTED`) and once flat on a table (`RIGID SURFACE / TABLE`), then compare resting gyro/accel RMS, buzz amplitude, and ring-down ratio in **Recent runs**.
