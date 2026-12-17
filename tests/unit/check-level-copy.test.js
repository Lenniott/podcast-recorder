import { describe, expect, it } from 'vitest'
import { checkLevelCopy } from '../../src/lib/recording/check-level-copy.js'
import { METER_MIN } from '../../src/lib/recording/meter.js'

describe('checkLevelCopy', () => {
  it('tells you to turn the gain down when the take is clipping', () => {
    expect(checkLevelCopy({ peakDb: -1, isClipping: true })).toBe(
      'Too loud. This will sound distorted. Turn the gain down. If the light on the mic is flashing red, turn the mic’s own volume down too.'
    )
  })

  it('warns before clipping when the loudest moment is already very high', () => {
    expect(checkLevelCopy({ peakDb: -3, isClipping: false })).toBe(
      'Very loud. Turn the gain down a little so it stays clear.'
    )
  })

  it('says the level looks good in the usual speaking range', () => {
    expect(checkLevelCopy({ peakDb: -12, isClipping: false })).toBe('Level looks good.')
    expect(checkLevelCopy({ peakDb: -6, isClipping: false })).toBe('Level looks good.')
  })

  it('asks for more gain when the voice is quiet', () => {
    expect(checkLevelCopy({ peakDb: -20, isClipping: false })).toBe(
      'A bit quiet. Turn the gain up if your voice is hard to hear.'
    )
  })

  it('asks you to speak when the meter is at the floor', () => {
    expect(checkLevelCopy({ peakDb: METER_MIN, isClipping: false })).toBe(
      'Speak so the bar moves. Then set the gain.'
    )
  })
})
