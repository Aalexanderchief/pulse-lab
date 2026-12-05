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

  pulse::signVerdict("test-device-key", nonce, true, 92, hex);
  expect("verdict pass 92", hex, "07697cf0494f6559d7eeac5dd0cc39f0ce025022972f5f5f2e5f123aab16ad82");

  pulse::signVerdict("test-device-key", nonce, false, 0, hex);
  expect("verdict fail 0", hex, "9cb1e3ea34953963e5b25604cde6074a83524cdfe464cfba1cc83909f661b74e");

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
