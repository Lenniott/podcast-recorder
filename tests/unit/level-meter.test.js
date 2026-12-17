import { describe, it, expect, afterEach, vi } from 'vitest'
import { createLevelMeter } from '../../src/lib/recording/level-meter.js'
import { METER_MIN } from '../../src/lib/recording/meter.js'

describe('createLevelMeter', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('uses RMS for the numeric level and smoothed fill', () => {
    let t = 1000
    const states = []
    const meter = createLevelMeter({
      now: () => t,
      onState: (state) => states.push(state)
    })

    meter.handleLevel(0.1, 0.2)
    expect(states.at(-1).dbLevel).toBeCloseTo(-20, 5)
    expect(states.at(-1).meterFillDb).toBeGreaterThan(METER_MIN)
    expect(states.at(-1).meterFillDb).toBeLessThan(-20)

    t += 100
    meter.handleLevel(0.01, 0.02)
    expect(states.at(-1).dbLevel).toBeCloseTo(-40, 5)
  })

  it('moves the live peak fill with the current peak instead of holding it', () => {
    let t = 1000
    const meter = createLevelMeter({ now: () => t })

    meter.handleLevel(0.1, 0.5)
    const afterHit = meter.state.peakFillDb
    expect(afterHit).toBeGreaterThan(METER_MIN)
    expect(meter.state.peakHoldDb).toBeCloseTo(-6.0206, 3)

    t += 200
    meter.handleLevel(0.01, 0.02)
    expect(meter.state.peakFillDb).toBeLessThan(afterHit - 5)
    expect(meter.state.peakHoldDb).toBeCloseTo(-6.0206, 3)
    meter.close()
  })

  it('uses peak for the hold marker and resets it after 2 seconds', () => {
    vi.useFakeTimers()
    const states = []
    const meter = createLevelMeter({ onState: (state) => states.push(state) })

    meter.handleLevel(0.01, 0.5)
    expect(states.at(-1).peakHoldDb).toBeCloseTo(-6.0206, 3)

    vi.advanceTimersByTime(1999)
    expect(states.at(-1).peakHoldDb).toBeCloseTo(-6.0206, 3)

    vi.advanceTimersByTime(1)
    expect(states.at(-1).peakHoldDb).toBe(METER_MIN)
  })

  it('does not report clipping for peaks below full scale', () => {
    vi.useFakeTimers()
    const meter = createLevelMeter()
    meter.handleLevel(0.1, 0.97)
    expect(meter.state.peakHoldDb).toBeGreaterThan(-0.5)
    expect(meter.state.isClipping).toBe(false)
    meter.close()
  })

  it('keeps the peak hold at the top for as long as CLIP stays lit', () => {
    vi.useFakeTimers()
    const meter = createLevelMeter()
    meter.handleLevel(0.2, 1)
    vi.advanceTimersByTime(1500)
    meter.handleLevel(0.2, 1)
    vi.advanceTimersByTime(1500)
    expect(meter.state.isClipping).toBe(true)
    expect(meter.state.peakHoldDb).toBe(0)
    vi.advanceTimersByTime(500)
    expect(meter.state.isClipping).toBe(false)
    expect(meter.state.peakHoldDb).toBe(METER_MIN)
    meter.close()
  })

  it.each([1, 1.1])('reports full-scale or over-range peaks (%s) and clears after 2 seconds', peak => {
    vi.useFakeTimers()
    const states = []
    const meter = createLevelMeter({ onState: (state) => states.push(state) })

    meter.handleLevel(0.1, peak)
    expect(states.at(-1).isClipping).toBe(true)

    vi.advanceTimersByTime(2000)
    expect(states.at(-1).isClipping).toBe(false)
  })

  it('close() cancels pending reset timers', () => {
    vi.useFakeTimers()
    const states = []
    const meter = createLevelMeter({ onState: (state) => states.push(state) })

    meter.handleLevel(0.1, 1)
    const emittedBeforeClose = states.length
    meter.close()
    vi.advanceTimersByTime(2000)

    expect(states).toHaveLength(emittedBeforeClose)
  })
})
