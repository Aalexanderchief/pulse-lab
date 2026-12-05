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

  // Face tasks: instructions the subject follows while the pulse is read.
  taskCount: 2,
  taskFirstMs: 1_500, // first instruction, after the subject settles
  taskWindowMs: 3_800, // time allowed to follow one instruction
  taskGapMs: 600,
  taskMinMs: 250, // nobody reads and obeys faster than this: earlier movement was already under way
  taskBaselineMs: 200, // rest pose = the last moment before the instruction, so a move already under way does not count
  taskBlinks: 2, // "Blink twice"
  headYawSign: 1, // positive yaw = the subject turns to their own left. Confirm on a face, as gazeSign.
  headTurnThreshold: 0.25, // change in yaw (face widths, about -1 to 1)
  nodThreshold: 0.07, // change in pitch (share of the eyes-to-chin distance)
  tiltThresholdDeg: 10,

  // Pupil light reflex (experiment: not part of the verdict yet). Sizes are pupil radius / iris radius.
  pupilMinContrast: 10, // red-channel levels between iris and pupil; less and the pupil cannot be told apart
  pupilBaselineMs: 500, // the size before the flash: median of this stretch
  pupilFromMs: 250, // the smallest size is looked for from here (the flash's own reflection is gone by then) ...
  pupilToMs: 1_500, // ... to here
  pupilMinDrop: 0.08, // shrinks by at least this share of its size before the flash
  pupilOnsetMinMs: 150, // a pupil starts to shrink 200 to 500 ms after a flash
  pupilOnsetMaxMs: 700,
  pupilMinSnr: 3, // the drop is at least this many times the jitter before the flash

  // Session
  baselineMs: 12_000, // the device waits this long before its first stimulus (device/PROTOCOL.md)
  stimulusCount: 1,
  stimulusGapMinMs: 3_500,
  stimulusGapMaxMs: 7_000,
  // Quick check: the surprise lands at a random moment this long after the last instruction.
  flashAfterTasksMinMs: 300,
  flashAfterTasksMaxMs: 1_800,
  tailMs: 2_000,
  flashMs: 500, // long enough to shrink the pupils too, for the pupil reflex (see #/pupil)
  minReactions: 2, // of stimulusCount
  heartRateWindowMs: 6_000,
} as const
