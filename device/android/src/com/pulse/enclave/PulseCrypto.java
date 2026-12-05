package com.pulse.enclave;

import java.nio.charset.StandardCharsets;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure-Java v0.2 Pulse HMAC-SHA256 implementation matching web/server/core.ts,
 * device/pi/check.py, and device/esp32/include/hmac_sha256.h byte-for-byte.
 */
public final class PulseCrypto {
    public static final int STIMULI = 3;

    private PulseCrypto() {}

    public static boolean isHex(String s, int expectedLen) {
        if (s == null || s.length() != expectedLen) return false;
        for (int i = 0; i < expectedLen; i++) {
            char c = s.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!ok) return false;
        }
        return true;
    }

    public static boolean isHex32(String s) {
        return isHex(s, 32);
    }

    public static boolean isEmptyOrHex64(String s) {
        return s != null && (s.isEmpty() || isHex(s, 64));
    }

    public static boolean isSafeId(String s) {
        if (s == null || s.isEmpty() || s.length() > 64) return false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '.' || c == '_' || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    public static String hmacSha256Hex(String key, String message) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            byte[] raw = mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(64);
            for (byte b : raw) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException("HMAC-SHA256 failed", e);
        }
    }

    public static String deriveDeviceKey(String masterKey, String deviceId) {
        if (!isSafeId(deviceId)) throw new IllegalArgumentException("bad-device-id");
        return hmacSha256Hex(masterKey, deviceId);
    }

    public static String deviceMessage(String nonce, String ctx, String deviceId, boolean pass, int score) {
        if (!isHex32(nonce)) throw new IllegalArgumentException("bad-nonce");
        if (!isEmptyOrHex64(ctx)) throw new IllegalArgumentException("bad-ctx");
        if (!isSafeId(deviceId)) throw new IllegalArgumentException("bad-device-id");
        if (score < 0 || score > 100) throw new IllegalArgumentException("bad-score");
        return nonce + "|" + ctx + "|" + deviceId + "|" + (pass ? 1 : 0) + "|" + score;
    }

    public static String signVerdict(String deviceKey, String nonce, String ctx, String deviceId, boolean pass, int score) {
        return hmacSha256Hex(deviceKey, deviceMessage(nonce, ctx, deviceId, pass, score));
    }
}
