// Every threshold the verdict depends on lives here, so the team tunes one file at the venue.
import { QUICK_MIN_REACTIONS, type Level } from '../../server/protocol'

export const CONFIG = {
  // Pulse
  // Camera rPPG is kept in the repo (skin.ts, peaks.ts, session.ts) but disabled here:
  // webcam rPPG is unreliable under head-movement tasks and lighting changes, so it is not run or scored.
  // Hardware PPG (Step 2 ESP32/Pi) and optional fingertip phone PPG remain active.
  cameraPulseEnabled: false,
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

  // Blink: the tracker's eye-closure score (0 open, 1 shut). Its resting level differs from face to face
  // (0.1 for some, near 0.3 for others) and many real blinks peak at only 0.3 to 0.5. So a blink is a
  // jump above the face's own resting level, not a fixed level (tuned on recordings from #/pupil).
  blinkRise: 0.15, // above the resting level by at least this ...
  blinkMinPeak: 0.3, // ... and at least this high ...
  blinkHigh: 0.5, // ... though reaching this always counts, whatever the resting level
  blinkBaselineMs: 1_500, // the resting level: a low percentile of this stretch before ...
  blinkBaselineQuantile: 0.25, // (low, so the blink before in a "blink twice" does not raise it)
  blinkRefractoryMs: 200, // two closures closer than this are one blink seen twice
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

  // Pupil light reflex: after a flash a real pupil shrinks, then widens again. Sizes are pupil radius / iris radius.
  // The check judges it by the two phases below; the #/pupil lab shows every number.
  pupilMinContrast: 10, // red-channel levels between iris and pupil; less and the pupil cannot be told apart
  pupilBaselineMs: 500, // the size before the flash: median of this stretch
  // The camera's jitter is read over a longer stretch, and with how much one frame carries over to the
  // next: webcam noise and small head movements drift together, so 15 frames are worth fewer than 15
  // independent ones. Judged as independent, a pupil that never moved passed up to 1 flash in 10.
  // 1 s: flashes are at least 4 s apart and the last one's pupil has settled 3 s after it.
  pupilNoiseMs: 1_000,
  pupilFromMs: 250, // the smallest size is looked for from here (the flash's own reflection is gone by then) ...
  pupilToMs: 1_500, // ... to here
  pupilMinDrop: 0.08, // shrinks by at least this share of its size before the flash
  pupilOnsetMinMs: 150, // a pupil starts to shrink 200 to 500 ms after a flash
  pupilOnsetMaxMs: 700,
  pupilMinSnr: 3, // the drop is at least this many times the jitter before the flash
  // The two phases of a flash, judged apart. While the screen is white its light can fool the camera;
  // after it goes dark only a real pupil is still smaller (it takes a second or two to widen again).
  pupilAfterFromMs: 250, // after the flash ends (past camera AE off-transient): from here ...
  pupilAfterToMs: 850, // ... to here
  pupilPhaseMinDrop: 0.03, // smaller than before by at least this share
  // and surely so: by at least this many times the uncertainty of the two medians compared (from the
  // frame-to-frame jitter before the flash and how many frames each median has)
  pupilPhaseMinRatio: 3,
  // A real pupil widens again within a second or two; a phone that moved, or a tracker that slipped,
  // stays changed. So between the after window and here (after the flash ends) it must surely grow again.
  pupilLateFromMs: 1_500,
  pupilLateToMs: 2_400,
  pupilRecoverMinRatio: 2,
  // How much brighter the face gets while the screen is white. Ordinary lit rooms gave +13% to +24%, and
  // the reflex was still caught there (four people, 2026-12-05: the first three flashes of each series,
  // 12 of 12). Below this the screen barely reaches the eyes (dim screen, lamp in the face, far away)
  // and the result says so.
  flashWeakBelow: 0.1,

  // The face before and during the check.
  // Iris radius in camera pixels: at least this, or the pupil is too few pixels for its reflex to show.
  // In the recordings, 15 px caught the reflex on 6 of 6 flashes and 11 px on 2 of 6 (about 30-35 cm from a 720p webcam).
  faceMinIrisPx: 12,
  // From this size on the face chip stops asking to come closer. At 16 px (about 30 cm from a 720p
  // webcam) the reflex moved the pupil's edge by only 0.3-0.7 px; closer gives it more pixels.
  faceGoodIrisPx: 18,
  faceMaxOffCentre: 0.22, // the nose may be this far (share of the picture) from its middle
  faceSteadyMs: 700, // in place this long before the check can start
  faceLostMaxMs: 2_000, // out of the picture this long during the check, and it stops

  // Session
  countdownS: 3, // "3, 2, 1" after Start, before the first instruction: time to settle and look at the screen
  baselineMs: 12_000, // the device waits this long before its first stimulus (device/PROTOCOL.md)
  // Strong level: every device fires this many stimuli and needs 2 reactions. The device fixes the count
  // itself (device/PROTOCOL.md); the browser cannot ask for fewer. Here only for the screen.
  stimulusCount: 3,
  quickFlashCount: 2, // the quick check's surprise flashes: one real pupil reflex in two is expected about 94% of the time
  // One more flash when neither got a reaction (a real pupil answers about 3 flashes in 4; with a third,
  // about 98% of people pass), or when a flash gave no pupil reading (eyes shut, face turned) while the
  // camera does measure this person's pupils. Never more than this many in all.
  quickFlashMax: 3, // the extra one keeps the same gap from the one before
  // Between flashes: the pupil must have widened again, and the next flash needs a calm stretch before it.
  stimulusGapMinMs: 4_000,
  stimulusGapMaxMs: 6_000,
  // Simulated device: its surprise lands at a random moment this long after the last instruction.
  flashAfterTasksMinMs: 300,
  flashAfterTasksMaxMs: 1_800,
  // Quick check: every flash comes after the instructions, while the subject looks at a dot under the
  // camera with the head still. During a nod the eyelids cover the iris and the head moves through the
  // pupil's size before the flash; during "blink twice" the asked-for blinks could pass for a startled
  // one. The first flash is due this long after the last instruction ends; the next stimulusGap later.
  flashAfterTasksQuickMinMs: 800,
  flashAfterTasksQuickMaxMs: 2_200,
  // A due flash waits until the eyes are ready: over the last flashReadyMs the face was seen, the head
  // held still (yaw and pitch moved less than these), no blink began, and the pupils were measured in
  // most frames (when this camera measures them at all). So the 500 ms before the flash, the pupil's
  // size to compare with, is clean. Past flashReadyMaxWaitMs it fires anyway, so a check always ends.
  // The stillness limits are a guess (the tracker's own jitter is about 0.01): check them on a face.
  flashReadyMs: 600,
  flashStillYaw: 0.08,
  flashStillPitch: 0.035,
  flashReadyPupilShare: 0.7,
  flashReadyMaxWaitMs: 3_000,
  tailMs: 3_150, // after the last flash: long enough to see the pupil widen again (flashMs + pupilLateToMs + settle)
  flashMs: 500, // long enough to shrink the pupils too, for the pupil reflex (see #/pupil)
  // Quick level: flashes that must get a reaction (a pupil reflex or a blink). Set in server/protocol.ts,
  // because the server decides by the same rule.
  minReactions: QUICK_MIN_REACTIONS,
  // Fast level: one flash at a random moment, no instructions, the reflex alone (a blink or the pupil).
  fastFirstFlashMinMs: 800,
  fastFirstFlashMaxMs: 1_500,
  fastTailMs: 2_500, // the blink comes within 700 ms; the pupil needs the flash plus its first widening
  heartRateWindowMs: 6_000,
} as const

/** Flashes each level plans (the quick one may add one, up to quickFlashMax; a device always fires 3). */
export const LEVEL_STIMULI: Record<Level, number> = { fast: 1, quick: CONFIG.quickFlashCount, strong: CONFIG.stimulusCount }
