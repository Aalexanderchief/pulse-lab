package com.pulse.enclave;

import android.content.Context;

/** Stub for Task 0; full AKM09918 + BMI160 + Vibrator implementation owned by feature/android-sensors. */
public class SensorEngine implements EnclaveContracts.EnclaveRunner {
    public static final String DEVICE_ID = "pulse-phone-01";
    private final String deviceKey;

    public SensorEngine(Context context, String deviceKey) {
        this.deviceKey = deviceKey;
    }

    public void setTelemetryListener(EnclaveContracts.TelemetryListener listener) {}
    public void startLiveSensors() {}
    public void stopLiveSensors() {}
    public void zeroMagnetometer() {}
    public void runHapticProbe(int buzzMs, EnclaveContracts.ProbeListener listener) {}

    @Override public String getDeviceId() { return DEVICE_ID; }
    @Override public boolean hasGyro() { return true; }
    @Override public boolean hasMagnetometer() { return true; }

    @Override
    public void runStrongCheck(String nonce, String ctx, EnclaveContracts.StrongCheckListener listener) {
        String sig = PulseCrypto.signVerdict(deviceKey, nonce, ctx, DEVICE_ID, false, 0);
        listener.onVerdict(new EnclaveContracts.StrongVerdict(
                nonce, ctx, DEVICE_ID, false, 0, 0, "na", "fail", "fail", false, "stub", "stub", sig));
    }

    @Override public void cancelStrongCheck() {}
}
