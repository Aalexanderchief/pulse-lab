// The simulated device: a stand-in for the Pi, the ESP32 or the Android phone with a scripted body in front of it.
// It streams the same messages, times the same 3 stimuli and signs the same HMAC as the hardware,
// so the whole flow runs with no components on the desk. Only reachable in `npm run dev`, and
// always labelled as simulated on screen. It signs with the dev key from .env.local, which the
// deployed site never has, so a simulated verdict cannot pass the real server.
import { deviceMessage } from '../../server/protocol'
import { CONFIG } from '../signal/config'
import { pickTasks } from '../signal/tasks'
import { quorum, type AxesSummary } from '../signal/verdict'
import type { Side } from '../signal/reactions'
import type { DeviceTask, PulseDevice, SimProfile, SimulatedDeviceOptions } from './device-types'

const SAMPLE_MS = 20
/** 900 ms is a whole number of samples at both 50 Hz and 30 Hz, so the paced beat stays exactly flat. */
const PACED_BEAT_MS = 900
const RESTING_BPM = 69
const STARTLE_BPM = 9
const FLINCH_MS = 160

interface Body {
  pulse: 'natural' | 'paced' | 'none'
  /** Answers each stimulus: blink or gaze, flinch, and (with a natural heart) a faster pulse. */
  reacts: boolean
  /** Skin under infrared and the tremor of a living hand, as opposed to a flat, still screen. */
  physical: boolean
}

const BODIES: Record<SimProfile, Body> = {
  living: { pulse: 'natural', reacts: true, physical: true },
  augmented: { pulse: 'paced', reacts: true, physical: true },
  deepfake: { pulse: 'none', reacts: false, physical: false },
  // A recording carries a real pulse, but its blinks happened before anyone chose the stimuli.
  replay: { pulse: 'natural', reacts: false, physical: false },
  revoked: { pulse: 'natural', reacts: true, physical: true },
}

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Development keys only. The DEV test is what keeps a key out of a production bundle: Vite
 * replaces it with `false` there and drops the branch. Without a key the server rejects the verdict.
 */
async function sign(deviceId: string, message: string): Promise<string> {
  if (import.meta.env.DEV) {
    const master = import.meta.env.VITE_DEV_DEVICE_MASTER_KEY
    const key = master ? await hmacHex(master, deviceId) : import.meta.env.VITE_DEV_DEVICE_KEY
    if (key) return hmacHex(key, message)
  }
  return '0'.repeat(64)
}

export function simulatedDevice(options: SimulatedDeviceOptions): PulseDevice {
  const { profile, phone = false } = options
  const withTasks = !phone && !!options.tasks
  // The phone has a motion sensor and nothing else that this simulation plays (its magnetometer and
  // vibrator are the "body" below).
  const caps = phone ? { camera: false, ir: false, pulse: false, gyro: true, leds: false } : { ...options.caps }
  const body = BODIES[profile]
  const deviceId = profile === 'revoked' ? 'pulse-revoked-01' : phone ? 'pulse-sim-phone-01' : 'pulse-sim-pi-01'
  const timers: ReturnType<typeof setTimeout>[] = []
  let sampler: ReturnType<typeof setInterval> | undefined
  /** Raised by every start and close, so a verdict still being signed for an old run is dropped. */
  let run = 0

  const clearAll = () => {
    clearInterval(sampler)
    sampler = undefined
    for (const t of timers.splice(0)) clearTimeout(t)
  }

  const canSeeReaction = caps.camera || caps.ir || caps.gyro
  const canJudgeBody = caps.ir || caps.gyro

  const device: PulseDevice = {
    hello: {
      id: deviceId,
      // "android-" is how the screen tells the phone: it then speaks of the phone in the hand.
      fw: phone ? 'android-sim-0.3' : 'sim-0.2',
      pulse: caps.pulse,
      gyro: caps.gyro,
      touch: false,
      camera: caps.camera,
      ir: caps.ir,
      leds: caps.leds,
      sim: true,
      // Like the Raspberry Pi: it gives two face tasks itself. Without, it is an ESP32 and the browser gives them.
      tasks: withTasks,
    },
    simulated: true,
    handlers: {},
    start(nonce, ctx) {
      clearAll()
      const thisRun = ++run
      const t0 = performance.now()
      const clock = () => performance.now() - t0

      // Same timing as device/pi/check.py: tasks from 1.5 s, the first surprise at a random moment
      // after them; without tasks, as the ESP32, after the baseline. As every device does, it fires
      // CONFIG.stimulusCount whatever the browser would like.
      const kinds = withTasks ? pickTasks(CONFIG.taskCount, Math.random) : []
      const given: DeviceTask[] = []
      // A recording or a screen cannot follow an instruction nobody knew in advance.
      const follows = body.reacts
      kinds.forEach((kind, i) => {
        const shownAt = CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs)
        const ms = follows ? 500 + Math.round(Math.random() * 400) : null
        given.push({ kind, done: follows, ms })
        timers.push(setTimeout(() => device.handlers.onTask?.(i, kind, CONFIG.taskWindowMs), shownAt))
        timers.push(
          setTimeout(
            () => device.handlers.onTaskDone?.(i, follows, ms, follows ? `followed after ${ms} ms (simulated)` : 'not followed (simulated)'),
            shownAt + CONFIG.taskWindowMs + 150,
          ),
        )
      })
      const tasksEnd = CONFIG.taskFirstMs + kinds.length * (CONFIG.taskWindowMs + CONFIG.taskGapMs) - CONFIG.taskGapMs
      const stimuli: { at: number; side: Side; reactMs: number }[] = []
      let at = withTasks
        ? tasksEnd + CONFIG.flashAfterTasksMinMs + Math.random() * (CONFIG.flashAfterTasksMaxMs - CONFIG.flashAfterTasksMinMs)
        : CONFIG.baselineMs
      for (let i = 0; i < CONFIG.stimulusCount; i++) {
        const side: Side = Math.random() < 0.5 ? 'L' : 'R'
        stimuli.push({ at, side, reactMs: 190 + Math.round(Math.random() * 60) })
        at += CONFIG.stimulusGapMinMs + Math.random() * (CONFIG.stimulusGapMaxMs - CONFIG.stimulusGapMinMs)
      }
      const endAt = stimuli[stimuli.length - 1].at + CONFIG.tailMs

      let sampleAt = 0
      let cycles = 0
      const bpmAt = (ms: number) => {
        // Breathing and a slower wave: the variation a resting heart always has.
        let bpm = RESTING_BPM + 3 * Math.sin((2 * Math.PI * ms) / 4100) + 1.5 * Math.sin((2 * Math.PI * ms) / 2300)
        if (body.reacts) {
          for (const s of stimuli) {
            const since = ms - s.at - 500
            if (since > 0) bpm += STARTLE_BPM * Math.min(1, since / 700) * Math.exp(-since / 3500)
          }
        }
        return bpm
      }
      const emitSample = (ms: number) => {
        let wave: number
        if (body.pulse === 'none') {
          wave = 0.15 * (Math.random() - 0.5) // sensor noise, no heart
        } else {
          if (body.pulse === 'paced') cycles = ms / PACED_BEAT_MS
          else cycles += (bpmAt(ms) / 60) * (SAMPLE_MS / 1000)
          wave = Math.cos(2 * Math.PI * cycles) + 0.3 * Math.cos(4 * Math.PI * cycles)
        }
        let motion = 0
        if (caps.gyro) {
          motion = body.physical ? 0.02 + 0.015 * Math.random() : 0.001
          const flinch = body.reacts && stimuli.some((s) => ms >= s.at + s.reactMs && ms < s.at + s.reactMs + FLINCH_MS)
          if (flinch) motion += 0.4
        }
        device.handlers.onSample?.(ms, caps.pulse ? 50_000 + 400 * wave : 0, motion)
      }
      if (caps.pulse || caps.gyro) {
        sampler = setInterval(() => {
          // Samples carry their nominal times, so a late timer does not bend the rhythm.
          for (; sampleAt <= clock(); sampleAt += SAMPLE_MS) emitSample(sampleAt)
        }, SAMPLE_MS)
      }

      let reactions = 0
      const axes = (): AxesSummary => {
        const cardio = !caps.pulse ? 'na' : body.pulse === 'natural' ? 'pass' : body.pulse === 'paced' ? 'warn' : 'fail'
        const reflex = !canSeeReaction ? 'na' : reactions >= 2 ? 'pass' : 'fail'
        const physical = !canJudgeBody ? 'na' : body.physical ? 'pass' : 'fail'
        const startle = caps.pulse && body.reacts && body.pulse === 'natural' && reactions > 0
        return {
          cardio,
          reflex,
          physical,
          stimulusLocked: reflex === 'pass' || startle,
          notes: {
            cardio: {
              pass: 'Simulated: natural variable heartbeat',
              warn: 'Simulated: flat, paced rhythm (pacemaker)',
              fail: 'Simulated: no pulse',
              na: 'Pulse sensor not attached',
            }[cardio],
            reflex: !canSeeReaction
              ? 'No sensor that can see a reaction'
              : `Simulated: ${reactions} of ${stimuli.length} stimuli reacted${profile === 'replay' ? ' (blinks at the wrong moments)' : ''}`,
            physical: phone
              ? {
                  pass: 'Simulated: no metal near the hand, and the phone shook as it does in a hand when it vibrated',
                  fail: 'Simulated: the phone lay still on a table when it vibrated',
                  na: 'No motion sensor',
                }[physical]
              : {
                  pass: 'Simulated: living skin and micro-motion',
                  fail: 'Simulated: flat screen, no micro-motion',
                  na: 'No infrared or motion sensor attached',
                }[physical],
          },
        }
      }

      stimuli.forEach((s, i) => {
        timers.push(setTimeout(() => device.handlers.onStimulus?.(i, s.side, clock()), s.at))
        if (body.reacts && canSeeReaction) {
          timers.push(
            setTimeout(() => {
              reactions++
              device.handlers.onReaction?.(i, s.reactMs)
              device.handlers.onAxes?.(axes())
            }, s.at + s.reactMs),
          )
        }
      })

      timers.push(
        setTimeout(async () => {
          clearAll()
          const final = axes()
          const pass = quorum('strong', final, given.filter((t) => t.done).length, given.length)
          const startled = body.reacts && body.pulse === 'natural' && caps.pulse
          // The phone has no pulse to score: its points are the hand's reflex and the body in the hand.
          const score = phone
            ? Math.round(Math.min(100, (55 * reactions) / stimuli.length + (final.physical === 'pass' ? 40 : 0)))
            : Math.round(
                Math.min(
                  100,
                  (final.cardio === 'pass' ? 45 : final.cardio === 'warn' ? 15 : 0) +
                    (given.length ? (20 * reactions) / stimuli.length + (15 * given.filter((t) => t.done).length) / given.length : (35 * reactions) / stimuli.length) +
                    (final.physical === 'pass' ? 15 : 0) +
                    (startled ? 5 : 0),
                ),
              )
          const bpm = !caps.pulse || body.pulse === 'none' ? 0 : body.pulse === 'paced' ? 60_000 / PACED_BEAT_MS : (60 * cycles) / (sampleAt / 1000)
          const sig = await sign(deviceId, deviceMessage(nonce, ctx, deviceId, pass, score))
          if (thisRun !== run) return
          device.handlers.onAxes?.(final)
          device.handlers.onVerdict?.({ nonce, ctx, deviceId, pass, score, bpm: Math.round(bpm), reactions, tasks: given, axes: final, sig })
        }, endAt),
      )
    },
    async close() {
      run++
      clearAll()
    },
  }
  return device
}
