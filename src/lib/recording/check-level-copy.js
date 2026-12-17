import { METER_MIN } from './meter.js'

/**
 * Plain-language reading of the live mic-check meter.
 * Uses the loudest recent moment, which is what you hear as volume and
 * distortion, rather than the quieter average the old green bar followed.
 */
export function checkLevelCopy({ peakDb, isClipping }) {
  if (isClipping) {
    return 'Too loud. This will sound distorted. Turn the gain down. If the light on the mic is flashing red, turn the mic’s own volume down too.'
  }
  if (peakDb >= -3) {
    return 'Very loud. Turn the gain down a little so it stays clear.'
  }
  if (peakDb >= -12) {
    return 'Level looks good.'
  }
  if (peakDb > METER_MIN) {
    return 'A bit quiet. Turn the gain up if your voice is hard to hear.'
  }
  return 'Speak so the bar moves. Then set the gain.'
}
