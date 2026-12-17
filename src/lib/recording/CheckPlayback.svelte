<script>
  import { onDestroy } from 'svelte'
  import { buildWavBlob } from './audio-utils.js'
  import { checkWaveform } from './check-waveform.js'

  export let clip = null
  export let onPlaying = () => {}
  export let onIssue = () => {}
  export let table = false

  let audio
  let url
  let loaded
  let waveform
  let position = 0
  let duration = 0
  let error = ''
  let frame

  function clear() {
    cancelAnimationFrame(frame)
    loaded = null
    position = 0
    error = ''
    if (!url) return
    audio?.pause()
    audio?.removeAttribute('src')
    audio?.load()
    URL.revokeObjectURL(url)
    url = null
  }

  function load(next) {
    if (next === loaded) return
    clear()
    if (!next) return
    loaded = next
    waveform = checkWaveform(next.pcm)
    duration = next.pcm.length / next.sampleRate
    url = URL.createObjectURL(buildWavBlob([next.pcm], next.sampleRate))
    audio.src = url
  }

  $: if (audio) load(clip)

  // Keep play inside the original click, including on Safari.
  export function play(next) {
    load(next)
    if (!url) return
    const current = url
    audio.play().catch(cause => {
      if (url !== current) return
      error = 'Could not play this test. Try the audio controls below.'
      onIssue({ code: 'check-playback-failed', severity: 'warning', destination: 'playback',
        message: error, error: cause })
    })
  }

  function track() {
    cancelAnimationFrame(frame)
    if (!loaded || !audio) return
    position = audio.currentTime
    if (!audio.paused) frame = requestAnimationFrame(track)
  }

  function playing() {
    if (!loaded || audio.currentSrc !== url || audio.paused) return
    error = ''
    onPlaying(loaded, waveform)
    track()
  }

  function seek(event) {
    position = event.currentTarget.valueAsNumber
    audio.currentTime = position
  }

  onDestroy(clear)
</script>

<div hidden={!loaded} class="playback">
  {#if loaded}
    <div class="wave">
      <svg viewBox="0 0 360 64" preserveAspectRatio="none" aria-hidden="true">
        {#each waveform.peaks as peak, i}
          <rect x={i * 3} y={31.5 - peak * 31} width="2" height={1 + peak * 62}
            rx="1" opacity={i / waveform.peaks.length < position / duration ? 1 : 0.55} />
        {/each}
      </svg>
      <span class="head" style:left={100 * position / duration + '%'}></span>
      <input type="range" aria-label="Seek recorded audio" min="0" max={duration}
        step="0.001" value={position} aria-valuetext={position.toFixed(1) + ' seconds'} on:input={seek} />
    </div>
    <div class="times"><span>{position.toFixed(1)} s</span><span>Drag to seek</span><span>{duration.toFixed(1)} s</span></div>
    {#if waveform.silent}
      <p>No sound in this clip. Check the microphone and try again.</p>
    {:else if waveform.quiet}
      <p>Very quiet clip. Check that your voice is easy to hear.</p>
    {:else if waveform.clipped}
      <p>Audio reached full scale. Listen for distortion and try lowering the gain.</p>
    {/if}
  {/if}
  {#if error}<p class="check-error" role="status">{error}</p>{/if}
  <audio bind:this={audio} class:check-preview-audio={table} controls
    on:playing={playing} on:timeupdate={track} on:seeked={track}></audio>
</div>

<style>
  .playback { margin: 10px 0; }
  .wave { position: relative; height: 64px; background: var(--bg); border-radius: 8px; color: var(--accent-text); }
  svg, input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; fill: currentColor; }
  input { opacity: 0; cursor: ew-resize; touch-action: pan-y; }
  .wave:focus-within { outline: 2px solid currentColor; }
  .head { position: absolute; height: 100%; width: 2px; background: var(--danger-text); transform: translateX(-1px); }
  .times { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; margin: 4px 0 8px; }
  p { color: var(--warn-text); font-size: 13px; }
  audio { display: block; width: 100%; height: 40px; }
</style>
