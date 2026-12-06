#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-/home/bogdzzz/Android/Sdk}"
BUILD_TOOLS="$SDK/build-tools/36.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
JBR="${JAVA_HOME:-/opt/android-studio/jbr}"
JAVAC="$JBR/bin/javac"
JAVA="$JBR/bin/java"
KEYTOOL="$JBR/bin/keytool"

BUILD="$HERE/build"
GEN="$BUILD/gen/com/pulse/enclave"
CLASSES="$BUILD/classes"
TEST_CLASSES="$BUILD/test-classes"
DEX="$BUILD/dex"

rm -rf "$CLASSES" "$TEST_CLASSES" "$DEX" "$GEN"
mkdir -p "$CLASSES" "$TEST_CLASSES" "$DEX" "$GEN"

# 1. Run pure-JVM unit tests (always works without Android runtime)
"$JAVAC" --release 11 -d "$TEST_CLASSES" \
  "$HERE/src/com/pulse/enclave/PulseCrypto.java" \
  "$HERE/src/com/pulse/enclave/EnclaveContracts.java" \
  "$HERE/test/"*.java
for t in "$HERE/test/"*Test.java; do
  cls="$(basename "$t" .java)"
  "$JAVA" -cp "$TEST_CLASSES" "$cls"
done

# 2. Derive per-device K_dev for pulse-phone-01 from local env (never committed to git)
DEVICE_ID="pulse-phone-01"
MASTER_KEY="${DEVICE_MASTER_KEY:-}"
if [ -z "$MASTER_KEY" ] && [ -f "$HERE/secrets.env" ]; then
  MASTER_KEY="$(grep -E '^DEVICE_MASTER_KEY=' "$HERE/secrets.env" | head -n1 | cut -d= -f2- | tr -d '"\r' || true)"
fi
if [ -z "$MASTER_KEY" ] && [ -f "$HERE/../../web/.env.local" ]; then
  MASTER_KEY="$(grep -E '^DEVICE_MASTER_KEY=' "$HERE/../../web/.env.local" | head -n1 | cut -d= -f2- | tr -d '"\r' || true)"
fi
if [ -z "$MASTER_KEY" ]; then
  MASTER_KEY="pulse-local-dev-master-key-change-in-prod-2080"
fi

DEVICE_KEY="$("$JAVA" -cp "$TEST_CLASSES" -e "dummy" 2>/dev/null || true)"
DEVICE_KEY="$(python3 -c 'import hashlib,hmac,sys; print(hmac.new(sys.argv[1].encode(), sys.argv[2].encode(), hashlib.sha256).hexdigest())' "$MASTER_KEY" "$DEVICE_ID")"

cat > "$GEN/BuildConfig.java" <<EOF
package com.pulse.enclave;
public final class BuildConfig {
    public static final String DEVICE_ID = "$DEVICE_ID";
    public static final String DEVICE_KEY = "$DEVICE_KEY";
    public static final int WS_PORT = 8765;
}
EOF

# 3. Compile Android Java sources against android-34
mapfile -t JAVA_SRCS < <(find "$HERE/src" "$GEN" -name '*.java' | sort)
"$JAVAC" --release 11 -classpath "$ANDROID_JAR" -d "$CLASSES" "${JAVA_SRCS[@]}"

# 4. DEX compilation
mapfile -t CLASS_FILES < <(find "$CLASSES" -name '*.class' | sort)
"$BUILD_TOOLS/d8" --min-api 26 --lib "$ANDROID_JAR" --output "$DEX" "${CLASS_FILES[@]}"

# 5. Package APK with aapt2 + zipalign + apksigner
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$HERE/AndroidManifest.xml" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  --auto-add-overlay

(cd "$DEX" && zip -q -r "$BUILD/unsigned.apk" classes.dex)

"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

KEYSTORE="$BUILD/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  "$KEYTOOL" -genkeypair -v -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Pulse Debug,O=Pulse,C=RO" >/dev/null 2>&1
fi

"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
  --ks-key-alias androiddebugkey \
  --out "$BUILD/pulse-enclave.apk" "$BUILD/aligned.apk"

ls -lh "$BUILD/pulse-enclave.apk"
echo "APK_BUILD_OK: $BUILD/pulse-enclave.apk"
