// Stand-in Virtual Hardware Enclave (contract stub; full 5-profile simulator implemented in Task 1).
// Always labelled as simulated in the UI.
import { LEVELS } from '../signal/config'
import type { PulseDevice, SimulatedDeviceOptions } from './device-types'

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function simulatedDevice(options: SimulatedDeviceOptions): PulseDevice {
  const { profile, caps } = options
  const timers: number[] = []
  let sampler = 0
  const deviceId = profile === 'revoked' ? 'pulse-revoked-01' : 'pulse-sim-pi-01'
  const alive = profile === 'living' || profile === 'augmented' || profile === 'revoked'

  const clearAll = () => {
    window.clearInterval(sampler)
    sampler = 0
    while (timers.length) window.clearTimeout(timers.pop())
  }

  const device: PulseDevice = {
    hello: {
      id: deviceId,
      fw: 'sim-0.2',
      pulse: caps.pulse,
      gyro: caps.gyro,
      touch: false,
      camera: caps.camera,
      ir: caps.ir,
      leds: caps.leds,
      sim: true,
    },
    simulated: true,
    handlers: {},
    start(nonce, ctx) {
      clearAll()
      const timing = LEVELS.strong
      const t0 = performance.now()
      sampler = window.setInterval(() => {
        const ms = performance.now() - t0
        const phase = 2 * Math.PI * 1.15 * (ms / 1000) + 0.8 * Math.sin(0.6 * (ms / 1000))
        const wave = alive || profile === 'replay' ? Math.cos(phase) + 0.3 * Math.cos(2 * phase) : 0
        device.handlers.onSample?.(ms, 50_000 + 400 * wave, caps.gyro ? 0.03 : 0)
      }, 20)
      let at = timing.baselineMs
      let lastAt = at
      for (let i = 0; i < timing.stimulusCount; i++) {
        const side = Math.random() < 0.5 ? 'L' : 'R'
        lastAt = at
        timers.push(window.setTimeout(() => device.handlers.onStimulus?.(i, side, performance.now() - t0), at))
        if (alive) {
          timers.push(window.setTimeout(() => device.handlers.onReaction?.(i, 190 + Math.round(Math.random() * 60)), at + 240))
        }
        at += timing.gapMs[0] + Math.random() * (timing.gapMs[1] - timing.gapMs[0])
      }
      timers.push(
        window.setTimeout(async () => {
          clearAll()
          const pass = alive
          const score = alive ? 92 : 0
          const master = import.meta.env.VITE_DEV_DEVICE_MASTER_KEY ?? ''
          const key = master ? await hmacHex(master, deviceId) : (import.meta.env.VITE_DEV_DEVICE_KEY ?? 'no-key')
          const sig = await hmacHex(key, `${nonce}|${ctx}|${deviceId}|${pass ? 1 : 0}|${score}`)
          device.handlers.onVerdict?.({
            nonce,
            ctx,
            deviceId,
            pass,
            score,
            bpm: alive || profile === 'replay' ? 69 : 0,
            reactions: alive ? timing.stimulusCount : 0,
            axes: {
              cardio: profile === 'augmented' ? 'warn' : alive || profile === 'replay' ? 'pass' : 'fail',
              reflex: alive ? 'pass' : 'fail',
              physical: caps.ir || caps.gyro ? (alive ? 'pass' : 'fail') : 'na',
              stimulusLocked: alive,
            },
            sig,
          })
        }, lastAt + timing.tailMs),
      )
    },
    async close() {
      clearAll()
    },
  }
  return device
}
