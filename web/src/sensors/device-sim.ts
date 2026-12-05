// A stand-in for the board, for developing the strong check before the hardware exists.
// Only reachable in `npm run dev`. It signs with the dev key from .env.local, which the
// deployed site never has, so a simulated verdict cannot pass the real server.
import { CONFIG } from '../signal/config'
import { pickTasks } from '../signal/tasks'
import type { DeviceTask, PulseDevice } from './device'

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * `alive` false imitates a device with nothing on its sensor: it signs a failed verdict.
 * `withTasks` imitates the Raspberry Pi: it gives two face tasks first and, having no camera,
 * counts them as followed when alive. Without it, it is an ESP32 and the browser gives the tasks.
 */
export function simulatedDevice(alive: boolean, withTasks = false): PulseDevice {
  const timers: number[] = []
  let sampler = 0
  // The session swaps `device.handlers` for its own, so always read them off the device.
  const device: PulseDevice = {
    hello: { id: 'sim-01', fw: 'simulated', pulse: true, gyro: true, touch: false, tasks: withTasks },
    simulated: true,
    handlers: {},
    start(nonce, stimuli) {
      const t0 = performance.now()
      sampler = window.setInterval(() => {
        const ms = performance.now() - t0
        // About 69 beats per minute, drifting slightly as a real heart does. Computed from the
        // clock, because a busy tab calls this less often than every 20 ms.
        const phase = 2 * Math.PI * 1.15 * (ms / 1000) + 0.8 * Math.sin(0.6 * (ms / 1000))
        const wave = alive ? Math.cos(phase) + 0.3 * Math.cos(2 * phase) : 0
        device.handlers.onSample?.(ms, 50_000 + 400 * wave + 20 * (Math.random() - 0.5), 0)
      }, 20)
      // Same timing as device/pi/check.py: tasks from 1.5 s, the surprise at a random moment after them.
      const kinds = withTasks ? pickTasks(CONFIG.taskCount, Math.random) : []
      const given: DeviceTask[] = []
      kinds.forEach((kind, i) => {
        const shownAt = CONFIG.taskFirstMs + i * (CONFIG.taskWindowMs + CONFIG.taskGapMs)
        const ms = alive ? 500 + Math.round(Math.random() * 400) : null
        given.push({ kind, done: alive, ms })
        timers.push(window.setTimeout(() => device.handlers.onTask?.(i, kind, CONFIG.taskWindowMs), shownAt))
        timers.push(
          window.setTimeout(
            () => device.handlers.onTaskDone?.(i, alive, ms, alive ? `followed after ${ms} ms (simulated)` : 'nothing on the sensor'),
            shownAt + CONFIG.taskWindowMs + 150,
          ),
        )
      })
      const tasksEnd = CONFIG.taskFirstMs + kinds.length * (CONFIG.taskWindowMs + CONFIG.taskGapMs) - CONFIG.taskGapMs
      let at = withTasks
        ? tasksEnd + CONFIG.flashAfterTasksMinMs + Math.random() * (CONFIG.flashAfterTasksMaxMs - CONFIG.flashAfterTasksMinMs)
        : CONFIG.baselineMs
      let lastAt = at
      for (let i = 0; i < stimuli; i++) {
        const side = Math.random() < 0.5 ? 'L' : 'R'
        lastAt = at
        timers.push(window.setTimeout(() => device.handlers.onStimulus?.(i, side, performance.now() - t0), at))
        if (alive) timers.push(window.setTimeout(() => device.handlers.onReaction?.(i, 190 + Math.round(Math.random() * 60)), at + 250))
        at += CONFIG.stimulusGapMinMs + Math.random() * (CONFIG.stimulusGapMaxMs - CONFIG.stimulusGapMinMs)
      }
      timers.push(
        window.setTimeout(async () => {
          window.clearInterval(sampler)
          const pass = alive
          const score = alive ? 92 : 0
          const key = import.meta.env.VITE_DEV_DEVICE_KEY ?? ''
          const sig = await hmacHex(key || 'no-key', `${nonce}|${pass ? 1 : 0}|${score}`)
          device.handlers.onVerdict?.({ nonce, pass, score, bpm: alive ? 69 : 0, reactions: alive ? stimuli : 0, tasks: given, sig })
        }, lastAt + CONFIG.tailMs),
      )
    },
    async close() {
      window.clearInterval(sampler)
      for (const t of timers) window.clearTimeout(t)
    },
  }
  return device
}
