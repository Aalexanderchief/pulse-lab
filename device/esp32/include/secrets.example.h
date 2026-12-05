// Copy this file to secrets.h (git-ignored) and set this device's own key.
// - If the server has DEVICE_MASTER_KEY: HMAC-SHA256(DEVICE_MASTER_KEY, "pulse-esp-01") as 64 lowercase
//   hex characters (device/README.md says how to make it). Never the master key itself.
// - If the server has only DEVICE_KEY (the setup before v0.2): that same key.
#pragma once
#define DEVICE_KEY "change-me"
