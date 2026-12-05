// Runs on a PC, not on the board:
//   g++ -std=c++17 -I include test/test_hmac.cpp -o test_hmac && ./test_hmac
// Checks the firmware's signing code against the vectors pinned in web/server/core.test.ts
// and device/pi/test_check.py, and against two published HMAC-SHA256 test cases.
#include <stdio.h>
#include <string.h>

#include "../include/hmac_sha256.h"

static int failures = 0;

static void expect(const char *what, const char *got, const char *want) {
  if (strcmp(got, want) == 0) {
    printf("ok    %s\n", what);
  } else {
    printf("FAIL  %s\n      got  %s\n      want %s\n", what, got, want);
    failures++;
  }
}

int main() {
  char hex[65];
  const char *nonce = "522a0e982f4f7be7d6b91fb8187918c8";

  char ctx[65];
  memset(ctx, 'a', 64);
  ctx[64] = 0;

  pulse::signVerdict("test-device-key", nonce, "", "pulse-01", true, 92, hex);
  expect("verdict pass 92, no ctx", hex, "3b57cf6e036123060124607e0742d6cb1ec7093046145cf70775c30ab0a9cd44");

  pulse::signVerdict("test-device-key", nonce, ctx, "pulse-01", false, 0, hex);
  expect("verdict fail 0, with ctx", hex, "4e9e0390f08d0c5a823ecae58c555840f0a471879aef10c7073989d4c49b12e2");

  // The key a device holds when the server has DEVICE_MASTER_KEY: HMAC-SHA256(master, deviceId) as 64 hex.
  char deviceKey[65];
  pulse::hmacSha256Hex("test-master-key", "pulse-pi-01", deviceKey);
  pulse::signVerdict(deviceKey, nonce, ctx, "pulse-pi-01", true, 92, hex);
  expect("own device key", hex, "2c1520c7d24f9c41beeba6bad400e1afc6d053a07f99d83b96006134692bac53");

  // RFC 4231, test case 2.
  pulse::hmacSha256Hex("Jefe", "what do ya want for nothing?", hex);
  expect("RFC 4231 case 2", hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");

  // A key longer than one block is hashed first (the branch a short key never reaches).
  char longKey[101];
  memset(longKey, 'k', 100);
  longKey[100] = 0;
  pulse::hmacSha256Hex(longKey, "pulse", hex);
  expect("100-character key", hex, "151e23061203d6ff37371f242a52738473a05df9e71fd96e2d2d2ff98a4eccaf");

  printf(failures ? "\n%d FAILED\n" : "\nall passed\n", failures);
  return failures ? 1 : 0;
}
