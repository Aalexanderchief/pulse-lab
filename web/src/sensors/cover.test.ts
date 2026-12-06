import { describe, expect, it } from 'vitest'
import { coverFit } from './cover'

describe('coverFit', () => {
  it('fills a tall box from a wide picture: full height, the sides cut off equally', () => {
    const fit = coverFit(1920, 1080, 540, 720)!
    expect(fit.scale).toBeCloseTo(720 / 1080)
    expect(fit.dy).toBeCloseTo(0)
    expect(fit.dx).toBeCloseTo((540 - 1920 * (720 / 1080)) / 2)
    // The picture's centre lands on the box's centre.
    expect(960 * fit.scale + fit.dx).toBeCloseTo(270)
    expect(540 * fit.scale + fit.dy).toBeCloseTo(360)
  })

  it('fills a wide box from a tall picture: full width, top and bottom cut off equally', () => {
    const fit = coverFit(480, 640, 800, 400)!
    expect(fit.scale).toBeCloseTo(800 / 480)
    expect(fit.dx).toBeCloseTo(0)
    expect(fit.dy).toBeCloseTo((400 - 640 * (800 / 480)) / 2)
  })

  it('has no answer while the picture or the box has no size', () => {
    expect(coverFit(0, 1080, 540, 720)).toBeNull()
    expect(coverFit(1920, 1080, 0, 720)).toBeNull()
  })
})
