import { expect, it } from 'vitest'
import { checkWaveform } from '../../src/lib/recording/check-waveform.js'

it('shows where sound is and distinguishes silence, low signal and negative clipping', () => {
  expect(checkWaveform(new Int16Array(48000)).silent).toBe(true)
  expect(checkWaveform(new Int16Array([0, 12])).quiet).toBe(true)
  const wave = checkWaveform(new Int16Array([0, 0, -32768, 0, 0, 0]), 3)
  expect(wave.peaks).toEqual([0, 1, 0])
  expect(wave.clipped).toBe(true)
  expect(wave.silent).toBe(false)
})
