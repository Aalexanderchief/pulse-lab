import { describe, expect, it } from 'vitest'
import { CONFIG } from './config'
import { analysePulse } from './peaks'
import { judgeTask, pickTasks, type PoseFrames, type TaskKind, type TaskResult } from './tasks'
import { decide, type StimulusEvidence } from './verdict'

const AT = 2_000 // the instruction appears here

/** 30 frames a second from 0 to 6 s; `shape` sets each pose value at a given time. */
function frames(shape: Partial<Record<'blink' | 'yaw' | 'pitch' | 'roll', (t: number) => number>>): PoseFrames {
  const t: number[] = []
  for (let x = 0; x <= 6_000; x += 33) t.push(x)
  const at = (k: 'blink' | 'yaw' | 'pitch' | 'roll', rest: number) => t.map((x) => shape[k]?.(x) ?? rest)
  return { t, blink: at('blink', 0.05), yaw: at('yaw', 0.02), pitch: at('pitch', 0.5), roll: at('roll', 1) }
}

/** A smooth move from 0 to `size` starting at `startMs`, over `durMs`, holding there `holdMs`, then back. */
function move(startMs: number, size: number, durMs = 300, holdMs = 400) {
  return (t: number) => {
    if (t < startMs) return 0
    if (t < startMs + durMs) return (size * (t - startMs)) / durMs
    if (t < startMs + durMs + holdMs) return size
    if (t < startMs + 2 * durMs + holdMs) return size * (1 - (t - startMs - durMs - holdMs) / durMs)
    return 0
  }
}

const blinksAt = (...times: number[]) => (t: number) => (times.some((b) => t >= b && t < b + 120) ? 0.9 : 0.05)

describe('pickTasks', () => {
  it('draws distinct tasks, never both left and right', () => {
    for (let seed = 0; seed < 200; seed++) {
      let s = seed
      const random = () => ((s = (s * 9301 + 49297) % 233280) / 233280)
      const kinds = pickTasks(2, random)
      expect(kinds).toHaveLength(2)
      expect(new Set(kinds).size).toBe(2)
      expect(kinds.includes('left') && kinds.includes('right')).toBe(false)
    }
  })
})

describe('judgeTask', () => {
  it('counts two blinks after the instruction', () => {
    const r = judgeTask('blink', frames({ blink: blinksAt(AT + 600, AT + 1100) }), AT)
    expect(r.done).toBe(true)
    expect(r.latencyMs).toBeGreaterThan(500)
  })

  it('does not count one blink, or blinks before the instruction', () => {
    expect(judgeTask('blink', frames({ blink: blinksAt(AT + 600) }), AT).done).toBe(false)
    expect(judgeTask('blink', frames({ blink: blinksAt(AT - 900, AT - 400) }), AT).done).toBe(false)
  })

  it('sees a turn to the left and to the right', () => {
    const left = (t: number) => 0.02 + move(AT + 500, 0.5)(t) * CONFIG.headYawSign
    const right = (t: number) => 0.02 - move(AT + 500, 0.5)(t) * CONFIG.headYawSign
    expect(judgeTask('left', frames({ yaw: left }), AT).done).toBe(true)
    expect(judgeTask('right', frames({ yaw: right }), AT).done).toBe(true)
  })

  it('fails a turn the wrong way, even if it later turns back past centre', () => {
    const wrongThenRight = (t: number) => 0.02 + (move(AT + 400, 0.5)(t) - move(AT + 1800, 0.5)(t)) * CONFIG.headYawSign
    const r = judgeTask('right', frames({ yaw: wrongThenRight }), AT)
    expect(r.done).toBe(false)
    expect(r.detail).toBe('turned the wrong way')
  })

  it('ignores a turn that was already under way when the instruction came', () => {
    const early = (t: number) => 0.02 + move(AT - 300, 0.5, 300, 3_000)(t) * CONFIG.headYawSign
    expect(judgeTask('left', frames({ yaw: early }), AT).done).toBe(false)
  })

  it('needs a nod to go down and come back', () => {
    const nod = (t: number) => 0.5 + move(AT + 500, 0.15)(t)
    const downOnly = (t: number) => 0.5 + move(AT + 500, 0.15, 300, 10_000)(t)
    expect(judgeTask('nod', frames({ pitch: nod }), AT).done).toBe(true)
    expect(judgeTask('nod', frames({ pitch: downOnly }), AT).detail).toBe('head went down but did not come back')
  })

  it('sees a tilt to either side', () => {
    expect(judgeTask('tilt', frames({ roll: (t) => 1 + move(AT + 500, 18)(t) }), AT).done).toBe(true)
    expect(judgeTask('tilt', frames({ roll: (t) => 1 - move(AT + 500, 18)(t) }), AT).done).toBe(true)
  })

  it('fails every task when the face holds still', () => {
    const still = frames({})
    for (const kind of ['blink', 'left', 'right', 'nod', 'tilt'] as TaskKind[]) {
      expect(judgeTask(kind, still, AT).done).toBe(false)
    }
  })

  it('fails when no face was seen', () => {
    const empty: PoseFrames = { t: [], blink: [], yaw: [], pitch: [], roll: [] }
    expect(judgeTask('left', empty, AT).detail).toBe('no face seen')
  })
})

describe('decide with face tasks', () => {
  // About 70 bpm, with the small beat-to-beat variation of a real heart.
  const beats: number[] = []
  for (let b = 0, k = 0; b < 16_000; k++) {
    beats.push(b)
    b += 857 + 35 * Math.sin(k * 1.7)
  }
  const t: number[] = []
  const v: number[] = []
  for (let x = 0; x < 14_000; x += 33) {
    let k = 0
    while (beats[k + 1] <= x) k++
    const phase = (x - beats[k]) / (beats[k + 1] - beats[k])
    t.push(x)
    v.push(100 + Math.cos(2 * Math.PI * phase) + 0.3 * Math.cos(4 * Math.PI * phase))
  }
  const pulse = analysePulse(t, v)

  it('uses a pulse the pulse maths accepts', () => {
    expect(pulse.present).toBe(true)
  })
  const flash: StimulusEvidence = { atMs: 0, side: 'L', blinkMs: 200, gazeMs: null, gazeToward: false, deviceMs: null, heartRateDelta: null }
  const ok = (kind: TaskKind): TaskResult => ({ kind, atMs: 0, done: true, latencyMs: 600, detail: 'ok' })
  const missed = (kind: TaskKind): TaskResult => ({ kind, atMs: 0, done: false, latencyMs: null, detail: 'head did not turn' })

  it('passes a pulse, both instructions and the surprise', () => {
    const v = decide(pulse, [flash], [ok('blink'), ok('left')])
    expect(v.pass).toBe(true)
    expect(v.reasons.join(' ')).toContain('Followed 2 of 2')
  })

  it('fails when one instruction was not followed, and says which', () => {
    const v = decide(pulse, [flash], [ok('blink'), missed('left')])
    expect(v.pass).toBe(false)
    expect(v.reasons.join(' ')).toContain('turn left (head did not turn)')
  })
})
