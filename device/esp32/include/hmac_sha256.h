// HMAC-SHA256 in plain C++, with no library behind it.
//
// The ESP32 framework's own crypto functions changed names between versions, and a signature
// that only builds on one version is a bad thing to depend on at a hackathon. This file builds
// anywhere, including on a PC: test/test_hmac.cpp checks it against the server's vectors.
#pragma once

#include <stdint.h>
#include <stdio.h>
#include <string.h>

namespace pulse {

struct Sha256 {
  uint32_t h[8];
  uint8_t block[64];
  uint64_t bits = 0;
  size_t used = 0;

  Sha256() {
    static const uint32_t init[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                     0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    memcpy(h, init, sizeof(h));
  }

  static uint32_t rotr(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }

  void compress() {
    static const uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
      w[i] = ((uint32_t)block[4 * i] << 24) | ((uint32_t)block[4 * i + 1] << 16) |
             ((uint32_t)block[4 * i + 2] << 8) | block[4 * i + 3];
    }
    for (int i = 16; i < 64; i++) {
      const uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      const uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; i++) {
      const uint32_t t1 = hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      const uint32_t t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g;
      g = f;
      f = e;
      e = d + t1;
      d = c;
      c = b;
      b = a;
      a = t1 + t2;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }

  void update(const uint8_t *data, size_t len) {
    bits += (uint64_t)len * 8;
    for (size_t i = 0; i < len; i++) {
      block[used++] = data[i];
      if (used == 64) {
        compress();
        used = 0;
      }
    }
  }

  void finish(uint8_t out[32]) {
    const uint64_t total = bits;
    const uint8_t one = 0x80;
    const uint8_t zero = 0;
    update(&one, 1);
    while (used != 56) update(&zero, 1);
    uint8_t length[8];
    for (int i = 0; i < 8; i++) length[i] = (uint8_t)(total >> (56 - 8 * i));
    update(length, 8);
    for (int i = 0; i < 8; i++) {
      out[4 * i] = (uint8_t)(h[i] >> 24);
      out[4 * i + 1] = (uint8_t)(h[i] >> 16);
      out[4 * i + 2] = (uint8_t)(h[i] >> 8);
      out[4 * i + 3] = (uint8_t)h[i];
    }
  }
};

/** HMAC-SHA256 of `message` under `key`, written as 64 lowercase hex characters plus a zero byte. */
inline void hmacSha256Hex(const char *key, const char *message, char hex[65]) {
  uint8_t k[64] = {0};
  const size_t keyLen = strlen(key);
  if (keyLen > 64) {
    Sha256 s;
    s.update((const uint8_t *)key, keyLen);
    s.finish(k); // a long key is replaced by its hash
  } else {
    memcpy(k, key, keyLen);
  }
  uint8_t inner[64], outer[64];
  for (int i = 0; i < 64; i++) {
    inner[i] = k[i] ^ 0x36;
    outer[i] = k[i] ^ 0x5c;
  }
  uint8_t digest[32];
  Sha256 a;
  a.update(inner, 64);
  a.update((const uint8_t *)message, strlen(message));
  a.finish(digest);
  Sha256 b;
  b.update(outer, 64);
  b.update(digest, 32);
  b.finish(digest);
  for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", digest[i]);
}

/**
 * The device's signature over "<nonce>|<ctx>|<deviceId>|<1 or 0>|<score>" (device/PROTOCOL.md, rule 4).
 * `key` is this device's own key, never the master key. The caller has already checked the shapes of
 * nonce (32 hex), ctx (empty or 64 hex) and deviceId (at most 64), so the message always fits.
 */
inline void signVerdict(const char *key, const char *nonce, const char *ctx, const char *deviceId, bool pass,
                        int score, char hex[65]) {
  char message[192];
  snprintf(message, sizeof(message), "%s|%s|%s|%d|%d", nonce, ctx, deviceId, pass ? 1 : 0, score);
  hmacSha256Hex(key, message, hex);
}

} // namespace pulse
