// Every threshold the verdict depends on lives here, so the team tunes one file at the venue.
export const CONFIG = {
  // Pulse
  sampleRateHz: 30, // every pulse series is resampled to this rate before analysis
  bandLowHz: 0.7, // 42 beats per minute
  bandHighHz: 3.0, // 180 beats per minute
  minBpm: 45,
  maxBpm: 180,
  minBeats: 6,
  minSnr: 0.4, // share of band power at the heartbeat frequency and its second harmonic
  maxIntervalCv: 0.25, // beat intervals that vary more than this are noise, not a heart
  minRmssdMs: 2, // a perfectly regular beat is a generated one
  maxBpmDisagreement: 0.15, // beats counted against the spectrum's peak
  pulseWindowMs: 12_000,

  // Blink
  blinkHigh: 0.5,
  blinkLow: 0.3,
  // Measured from the stimulus to the blink as the camera sees it, so it includes camera delay.
  reactionMinMs: 60,
  reactionMaxMs: 700,

  // Gaze: positive values mean the subject looks to the right side of the screen.
  gazeSign: 1,
  gazeShiftThreshold: 0.12,
  gazeBaselineMs: 400,
  // Eyes cannot answer a surprise faster than this; an earlier move was already under way.
  gazeMinMs: 120,

  // Session
  baselineMs: 12_000,
  stimulusCount: 3,
  stimulusGapMinMs: 3_500,
  stimulusGapMaxMs: 7_000,
  tailMs: 4_000,
  flashMs: 180,
  minReactions: 2, // of stimulusCount
  heartRateWindowMs: 6_000,
} as const
