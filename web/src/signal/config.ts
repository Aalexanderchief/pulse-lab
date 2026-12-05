import type { Level } from '../../server/protocol'

export interface LevelTiming {
  /** Active baseline before the first stimulus (pre-warmed sensor buffer supplements this). */
  baselineMs: number
  /** Random jitter range [min, max] added before stimulus 0 when baselineMs is 0 (Fast mode). */
  firstStimulusMs: readonly [number, number]
  stimulusCount: number
  gapMs: readonly [number, number]
  tailMs: number
  reactionMaxMs: number
}

/**
 * 3-speed adaptive check timings:
 * - fast:   2-3 s (1 unpredictable directional flash+beep -> blink/gaze reflex)
 * - quick:  ~10-14 s max (pre-warmed pulse + 3 stimuli)
 * - strong: ~10-14 s max (pre-warmed device pulse + 3 hardware-timed stimuli, STIMULI=3)
 */
export const LEVELS: Record<Level, LevelTiming> = {
  fast: {
    baselineMs: 0,
    firstStimulusMs: [800, 1_500],
    stimulusCount: 1,
    gapMs: [0, 0],
    tailMs: 300,
    reactionMaxMs: 700,
  },
  quick: {
    baselineMs: 5_000,
    firstStimulusMs: [5_000, 5_000],
    stimulusCount: 3,
    gapMs: [1_800, 2_800],
    tailMs: 1_200,
    reactionMaxMs: 700,
  },
  strong: {
    baselineMs: 5_000,
    firstStimulusMs: [5_000, 5_000],
    stimulusCount: 3,
    gapMs: [1_800, 2_800],
    tailMs: 1_200,
    reactionMaxMs: 700,
  },
} as const

// Every threshold the verdict depends on lives here, so the team tunes one file at the venue.
export const CONFIG = {
  // Pulse
  sampleRateHz: 30, // every pulse series is resampled to this rate before analysis
  bandLowHz: 0.7, // 42 beats per minute
  bandHighHz: 3.0, // 180 beats per minute
  minBpm: 45,
  maxBpm: 180,
  minBeats: 6,
  minSnr: 0.32, // share of band power at heartbeat frequency and its 2nd harmonic (tuned with Hann window in Task 1)
  maxIntervalCv: 0.25, // beat intervals that vary more than this are noise, not a heart
  minRmssdMs: 2, // a perfectly regular beat is either synthetic or a pacemaker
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

  // Session (legacy aliases kept aligned with Quick/Strong defaults for tests and Pi parity)
  baselineMs: LEVELS.quick.baselineMs,
  stimulusCount: LEVELS.quick.stimulusCount,
  stimulusGapMinMs: LEVELS.quick.gapMs[0],
  stimulusGapMaxMs: LEVELS.quick.gapMs[1],
  tailMs: LEVELS.quick.tailMs,
  flashMs: 180,
  minReactions: 2, // of stimulusCount
  heartRateWindowMs: 5_000,
} as const
