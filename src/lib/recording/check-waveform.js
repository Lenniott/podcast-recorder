// Keep the amplitude scale consistent across microphones. A square-root
// scale makes quiet passages visible without normalising away differences.
export function checkWaveform(pcm, columns = 120) {
  const peaks = []
  let peak = 0
  let clipped = 0
  for (let x = 0; x < columns; x++) {
    const start = Math.floor(x * pcm.length / columns)
    const end = Math.floor((x + 1) * pcm.length / columns)
    let amplitude = 0
    for (let i = start; i < end; i++) {
      amplitude = Math.max(amplitude, Math.abs(pcm[i]))
      if (Math.abs(pcm[i]) >= 32767) clipped++
    }
    peak = Math.max(peak, amplitude)
    peaks.push(Math.sqrt(amplitude / 32768))
  }
  return { peaks, silent: peak === 0, quiet: peak > 0 && peak < 328, clipped: clipped > 0 }
}
