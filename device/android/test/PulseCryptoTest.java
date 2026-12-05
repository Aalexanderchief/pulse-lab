import com.pulse.enclave.PulseCrypto;

public final class PulseCryptoTest {
    private static void eq(String label, String actual, String expected) {
        if (!expected.equals(actual)) {
            throw new AssertionError(label + ": expected " + expected + " got " + actual);
        }
    }

    public static void main(String[] args) {
        String nonce = "522a0e982f4f7be7d6b91fb8187918c8";
        String ctx = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

        eq("directPass",
                PulseCrypto.signVerdict("test-device-key", nonce, "", "pulse-01", true, 92),
                "3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44");
        eq("directFail",
                PulseCrypto.signVerdict("test-device-key", nonce, ctx, "pulse-01", false, 0),
                "4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2");
        String kDev = PulseCrypto.deriveDeviceKey("test-master-key", "pulse-pi-01");
        eq("derivedPass",
                PulseCrypto.signVerdict(kDev, nonce, ctx, "pulse-pi-01", true, 92),
                "2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53");

        if (PulseCrypto.isHex32(nonce + "|inject")) throw new AssertionError("allowed delimiter in nonce");
        if (PulseCrypto.isEmptyOrHex64("bad|ctx")) throw new AssertionError("allowed delimiter in ctx");
        System.out.println("PulseCryptoTest: all 5 vector & security assertions passed.");
    }
}
