<script>
  import { onDestroy } from 'svelte'
  import { Play, Stop } from '$lib/icons'
  import { buildWavBlob } from './audio-utils.js'
  import { checkWaveform } from './check-waveform.js'

  export let clip = null
  export let onPlaying = () => {}
  export let onSettled = () => {}
  export let onIssue = () => {}
  export let table = false
  // The step's main action until playback has settled. After that, the
  // caller owns the primary button (Sounds good).
  export let primaryAction = false

  let audio
  let url
  let loaded
  let waveform
  let position = 0
  let duration = 0
  let error = ''
  let frame
  let playingNow = false

  function clear() {
    cancelAnimationFrame(frame)
    playingNow = false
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
    playingNow = true
    onPlaying(loaded, waveform)
    track()
  }

  function settled() {
    if (!playingNow) return
    playingNow = false
    onSettled(loaded, waveform)
  }

  function stopPlayback() {
    audio?.pause()
  }

  function seek(event) {
    position = event.currentTarget.valueAsNumber
    audio.currentTime = position
  }

  onDestroy(clear)
</script>

<div hidden={!loaded} class="playback" class:table>
  {#if loaded}
    {#if !table}
      <div class="transport">
        {#if playingNow}
          <button type="button" class={primaryAction ? "btn-primary" : "btn-secondary"} on:click={stopPlayback}><Stop /> Stop</button>
        {:else}
          <button type="button" class={primaryAction ? "btn-primary" : "btn-secondary"} on:click={() => play(loaded)}><Play /> Play</button>
        {/if}
      </div>
    {/if}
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
      <p>Very quiet clip. Turn the gain up if your voice is hard to hear.</p>
    {:else if waveform.clipped}
      <p>This clip is distorted. Turn the gain down and try again.</p>
    {/if}
  {/if}
  {#if error}<p class="check-error" role="status">{error}</p>{/if}
  <audio bind:this={audio} class:check-preview-audio={table} class:native-open={!!error} controls
    on:playing={playing} on:pause={settled} on:ended={settled} on:timeupdate={track} on:seeked={track}></audio>
</div>

<style>
  .playback { margin: 10px 0; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .transport { flex: 0 0 auto; }
  .transport button { min-width: 96px; }
  .wave { position: relative; flex: 1 1 160px; min-width: 0; height: 64px; background: var(--bg); border-radius: 8px; color: var(--accent-text); }
  .times, p, audio { flex: 1 1 100%; }
  .playback.table { display: block; }
  .playback.table .wave { width: 100%; }
  svg, input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; fill: currentColor; }
  input { opacity: 0; cursor: ew-resize; touch-action: pan-y; }
  .wave:focus-within { outline: 2px solid currentColor; }
  .head { position: absolute; height: 100%; width: 2px; background: var(--danger-text); transform: translateX(-1px); }
  .times { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; margin: 4px 0 8px; }
  p { color: var(--warn-text); font-size: 13px; }
  audio:not(.native-open) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  audio.native-open { display: block; width: 100%; height: 40px; }
</style>
