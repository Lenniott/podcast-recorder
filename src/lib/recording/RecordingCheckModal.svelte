<script>
  import { onDestroy } from "svelte";
  import CheckPlayback from "./CheckPlayback.svelte";
  import LevelMeter from "./LevelMeter.svelte";
  import Model from "$lib/Model.svelte";
  import { checkLevelCopy } from "./check-level-copy.js";
  import { checkWaveform } from "./check-waveform.js";
  import { METER_MIN } from "./meter.js";
  import { stayQuietCopy } from "$lib/recording/recording-check-share.js";

  // Sits over the room the instant recording actually starts. Recording is
  // already running for real — nothing here is a throwaway test take. The
  // listen-back clip waits until Start and the countdown, then plays back
  // exactly what got WRITTEN during that window (never the live mic).
  export let open = false;
  export let sentence = "";
  export let micLabel = "";
  export let devices = [];
  export let selectedDeviceId = "";
  export let micConnected = false;
  export let openingMic = false;
  export let micChangeFailed = false;
  export let micFallback = false;
  export let audioRunning = true;
  export let meterPct = 0;
  export let peakPct = 0;
  export let peakHoldDb = METER_MIN;
  export let isClipping = false;
  export let gainValue = 1;
  export let gainDb = 0;
  export let onGainInput = () => {};
  export let testVersion = 0;
  export let canAsk = false;
  export let review = null;
  export let guestName = "";
  export let guestClip = null;
  export let livePcm = null;
  export let onSelectMic = () => {};
  export let onRetry = () => {};
  export let onBeginCapture = () => {};
  export let onRequestReview = () => {};
  export let onFeedback = () => {};
  export let onListen = () => null;
  export let onIssue = () => {};
  export let onConfirm = () => {};
  export let onDismiss = () => {};
  export let retaking = false;
  // Whose Check Turn the other person is on — stay-quiet overlay instead of
  // this peer's own modal. Derived from sequence turn, never mic level.
  export let quietRole = "";

  let clip = null;
  let phase = "prep";
  let count = 2;
  let countdownTimer = null;
  let playing = false;
  let played = false;
  let audible = false;
  let listenError = "";
  let heardGuest = null;
  let sent = null;
  let version;

  $: ready = micConnected && audioRunning && !openingMic;
  $: if (!open || testVersion !== version) {
    version = testVersion;
    cleanup();
  }
  $: if (guestClip !== heardGuest) heardGuest = null;
  $: if (guestClip !== sent?.clip) sent = null;
  $: liveWave = phase === "read" && livePcm?.length ? checkWaveform(livePcm) : null;
  $: showChoices = phase === "review" && played && !playing && review !== "waiting";
  $: showMeter = phase === "prep" || phase === "countdown" || phase === "read" || phase === "review";
  $: levelCopy = checkLevelCopy({ peakDb: peakHoldDb, isClipping });

  const GAIN_DB_MIN = -12;
  const GAIN_DB_MAX = 12;

  function onGainSlider(event) {
    gainValue = 10 ** (+event.currentTarget.value / 20);
    onGainInput();
  }

  function clearCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function startMicCheck() {
    if (!ready || phase !== "prep") return;
    clearCountdown();
    count = 3;
    phase = "countdown";
    countdownTimer = setInterval(() => {
      count -= 1;
      if (count > 0) return;
      clearCountdown();
      phase = "read";
      onBeginCapture();
    }, 1000);
  }

  function handleListen() {
    if (!ready || phase !== "read") return;
    if (!clip?.locked) clip = onListen();
    listenError = clip ? "" : "Waiting for recorded sound. Speak and try again.";
    if (!clip) return;
    phase = "review";
    playing = false;
    played = false;
    audible = false;
  }

  function handlePlaying(current, waveform) {
    if (current !== clip) return;
    playing = true;
    played = true;
    if (!waveform.silent) audible = true;
  }

  function handleSettled(current) {
    if (current !== clip) return;
    playing = false;
  }

  function feedback(decision) {
    if (onFeedback(guestClip, decision)) sent = { clip: guestClip, decision };
  }

  function handleConfirm() {
    if (!audible || playing) return;
    cleanup();
    onConfirm();
  }

  function handleDismiss() {
    cleanup();
    onDismiss();
  }

  function focusControl(node) {
    const previous = document.activeElement;
    node.focus();
    return { destroy() { if (previous?.isConnected) previous.focus(); } };
  }

  function handleKey(event) {
    if (event.key === "Escape" && (open || quietRole || retaking)) {
      event.preventDefault();
      handleDismiss();
    }
  }

  function cleanup() {
    clearCountdown();
    clip = null;
    phase = "prep";
    count = 3;
    playing = false;
    played = false;
    audible = false;
    listenError = "";
  }

  onDestroy(clearCountdown);
</script>

<svelte:window on:keydown={handleKey} />

<Model {open} labelledBy="check-title">
  <h2 id="check-title">Mic check</h2>
  {#if phase === "prep" || phase === "review"}
    <label for="check-input">Microphone</label>
    <select id="check-input" value={selectedDeviceId} disabled={openingMic || playing || !devices.length}
      on:change={event => onSelectMic(event.currentTarget.value)}>
      {#each devices as device, i}
        <option value={device.deviceId}>{device.label || "Microphone " + (i + 1)}</option>
      {/each}
    </select>
  {/if}
  {#if showMeter}
    <LevelMeter {meterPct} {peakPct} {peakHoldDb} {isClipping} />
    <p class="check-level" class:bad={isClipping || peakHoldDb >= -3} class:good={peakHoldDb >= -12 && peakHoldDb < -3 && !isClipping} role="status">{levelCopy}</p>
    <label for="check-gain-slider">Gain <span class="check-gain-db">{gainDb > 0 ? "+" : ""}{Number.isFinite(gainDb) ? gainDb.toFixed(1) : "0.0"} dB</span></label>
    <input id="check-gain-slider" class="check-gain" type="range" min={GAIN_DB_MIN} max={GAIN_DB_MAX} step="0.1"
      aria-label="Gain" value={Number.isFinite(gainDb) ? gainDb : 0} on:input={onGainSlider} />
  {/if}
  {#if openingMic}
    <p class="check-hint">Opening microphone…</p>
  {:else if !micConnected}
    <p class="check-error">Microphone disconnected. Connect or select a microphone.</p>
    <button class="btn-secondary" on:click={() => onSelectMic(selectedDeviceId)}>Reconnect microphone</button>
  {:else if !audioRunning}
    <p class="check-error">Audio paused. Click to resume before testing.</p>
  {:else if micChangeFailed || micFallback}
    <p class="check-error">{micChangeFailed ? "Could not open the selected microphone." : "Microphone changed automatically."} Test the connected input ({micLabel}).</p>
  {/if}

  {#if phase === "prep"}
    <p class="check-hint">This is the microphone this recording will use. When you are ready, read this sentence out loud:</p>
    <div class="check-sentence">“{sentence}”</div>
    <button type="button" class="btn-primary btn-block" disabled={!ready} on:click={startMicCheck} use:focusControl>
      <span class="rec-dot" aria-hidden="true"></span> Start mic check
    </button>
    <div class="check-skip-row center">
      <button type="button" class="check-skip" on:click={handleDismiss}>Skip microphone check</button>
    </div>
  {:else if phase === "countdown"}
    <p class="check-hint">Read the sentence when the count finishes.</p>
    <p class="check-count" data-testid="check-countdown">{count}</p>
    <button type="button" class="check-skip" on:click={handleDismiss}>Skip microphone check</button>
  {:else if phase === "read"}
    <p class="check-label">Read aloud</p>
    <div class="check-sentence">“{sentence}”</div>
    <div class="live-wave" aria-hidden="true">
      {#if liveWave}
        <svg viewBox="0 0 360 64" preserveAspectRatio="none">
          {#each liveWave.peaks as peak, i}
            <rect x={i * 3} y={31.5 - peak * 31} width="2" height={1 + peak * 62} rx="1" />
          {/each}
        </svg>
      {/if}
    </div>
    <button type="button" class="btn-primary btn-block" disabled={!ready} on:click={handleListen}>Listen back</button>
    {#if listenError}<p class="check-error">{listenError}</p>{/if}
    <button type="button" class="check-skip" on:click={handleDismiss}>Skip microphone check</button>
  {:else}
    <CheckPlayback {clip} primaryAction={!showChoices} onPlaying={handlePlaying} onSettled={handleSettled} {onIssue} />
    {#if review !== "waiting"}
      <div class="check-actions">
        <button type="button" class="btn-secondary" disabled={!ready || !showChoices} on:click={onRetry}>retry mic check</button>
        {#if review !== "retry"}
          <button type="button" class={showChoices && audible ? "btn-primary" : "btn-secondary"} disabled={!ready || !showChoices || !audible} on:click={handleConfirm}>Sounds good</button>
        {/if}
      </div>
    {/if}
    {#if canAsk && audible && showChoices && !review}
      <button class="btn-secondary" on:click={onRequestReview}>Ask host to review</button>
    {/if}
    {#if review}
      <p class="check-hint" role="status">
        {review === "approved" ? "Your host approved this clip." : review === "retry" ? "Your host suggests another test. Try again or choose another microphone." : canAsk ? "Waiting for your host to review this clip…" : "Host disconnected. Wait for reconnection or skip the check."}
      </p>
    {/if}
    <button type="button" class="check-skip" on:click={handleDismiss}>Skip microphone check</button>
  {/if}
</Model>

<Model open={!open && (!!quietRole || retaking)} labelledBy="check-wait-title">
  <div class="check-badge">● Recording</div>
  <h2 id="check-wait-title">{retaking ? "Preparing a fresh check" : "Stay quiet for a moment"}</h2>
  {#if quietRole}<p class="check-hint" data-testid="check-quiet">{stayQuietCopy(quietRole)}</p>{/if}
  {#if quietRole === "guest" && !retaking}
    {#if guestClip}
      <h3>{guestName} · {guestClip.micLabel || "Unknown microphone"}</h3>
      <p class="check-hint">{guestClip.requested ? "Review requested" : guestClip.locked ? "Guest’s listen-back" : "Early sample · Waiting for the guest to listen back"}</p>
      <CheckPlayback clip={guestClip} onPlaying={(current, wave) => heardGuest = wave.silent ? null : current} {onIssue} />
      {#if guestClip.locked}
        <div class="check-actions">
          <button class="btn-primary" disabled={heardGuest !== guestClip} on:click={() => feedback("approved")}>Sounds good</button>
          <button class="btn-secondary" on:click={() => feedback("retry")}>Request another test</button>
        </div>
        {#if sent}<p class="check-hint" role="status">{sent.decision === "approved" ? "Approval sent" : "Another test requested"}</p>{/if}
      {/if}
    {:else}
      <p class="check-hint">Waiting for recorded audio…</p>
    {/if}
  {/if}
  <button type="button" class="btn-secondary" on:click={handleDismiss} use:focusControl>Back to room</button>
</Model>

<style>
  h2 {
    font-size: 17px;
    font-weight: 600;
    margin: 0 0 8px;
  }

  label, h3, .check-label { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
  select { width: 100%; padding: 8px; margin: 4px 0 8px; background: var(--bg); color: inherit; border: 1px solid var(--border); border-radius: 6px; }
  .check-level {
    color: var(--muted, #a1a1aa);
    font-size: 13px;
    line-height: 1.5;
    margin: 6px 0 10px;
  }
  .check-level.good { color: var(--success-text); }
  .check-level.bad { color: var(--danger-text); font-weight: 600; }
  .check-hint {
    color: var(--muted, #a1a1aa);
    font-size: 13px;
    line-height: 1.5;
    margin: 4px 0 10px;
  }

  .check-sentence {
    font-size: 16px;
    font-style: italic;
    text-align: center;
    padding: 16px;
    border-radius: 10px;
    background: var(--bg, #0e0e10);
    border: 1px solid var(--border, #2a2a2e);
    margin-bottom: 18px;
  }

  .check-count {
    margin: 8px 0 16px;
    font-size: 96px;
    font-weight: 700;
    line-height: 1;
    text-align: center;
  }

  .check-skip-row.center { text-align: center; }
  .check-skip {
    margin-top: 14px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--muted, #a1a1aa);
    font-size: 12px;
    font-weight: 400;
    text-decoration: underline;
  }

  .check-gain {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 6px;
    margin: 6px 0 14px;
    padding: 0;
    border: none;
    border-radius: 999px;
    background: var(--border);
    accent-color: var(--accent);
  }
  .check-gain::-webkit-slider-runnable-track {
    height: 6px;
    border-radius: 999px;
    background: var(--border);
  }
  .check-gain::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 16px;
    height: 16px;
    margin-top: -5px;
    border-radius: 50%;
    background: var(--accent);
    border: 2px solid var(--text);
  }
  .check-gain::-moz-range-thumb {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--accent);
    border: 2px solid var(--text);
  }

  .check-gain-db {
    font-weight: 400;
    letter-spacing: 0;
    text-transform: none;
    color: var(--text);
  }

  .check-actions {
    margin-bottom: 8px;
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: stretch;
  }

  .check-actions button { flex: 1 1 auto; }
  .rec-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: currentColor;
  }

  .live-wave {
    height: 64px;
    margin-bottom: 12px;
    border-radius: 8px;
    background: var(--bg);
    color: var(--accent-text);
    overflow: hidden;
  }

  .live-wave svg { width: 100%; height: 100%; display: block; fill: currentColor; }

  .check-error {
    color: var(--warn-text);
    font-size: 12px;
    margin: 10px 0 0;
  }

  .check-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--danger-text);
    font-weight: 600;
    font-size: 12px;
    margin-bottom: 8px;
  }
</style>
