<script>
  import CheckPlayback from "./CheckPlayback.svelte";
  import { Check, Play, X } from "$lib/icons";
  import Model from "$lib/Model.svelte";
  import { stayQuietCopy } from "$lib/recording/recording-check-share.js";

  // Sits over the room the instant recording actually starts. Recording is
  // already running for real — nothing here is a throwaway test take. It
  // asks you to read a line out loud, then plays back exactly what got
  // WRITTEN during that window (never the live mic) so a bad mic pick or a
  // broken write path is caught in the first few seconds, not after an hour.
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
  export let isClipping = false;
  export let testVersion = 0;
  export let canAsk = false;
  export let review = null;
  export let guestName = "";
  export let guestClip = null;
  export let onSelectMic = () => {};
  export let onRetry = () => {};
  export let onRequestReview = () => {};
  export let onFeedback = () => {};
  export let onListen = () => null;
  export let onIssue = () => {};
  export let onConfirm = () => {};
  export let onReject = () => {};
  export let onDismiss = () => {};
  export let retaking = false;
  // Whose Check Turn the other person is on — stay-quiet overlay instead of
  // this peer's own modal. Derived from sequence turn, never mic level.
  export let quietRole = "";

  let player;
  let clip = null;
  let hasListened = false;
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

  function handleListen() {
    if (!ready) return;
    if (!clip?.locked) clip = onListen();
    listenError = clip ? "" : "Waiting for recorded sound. Speak and try again.";
    if (clip) player.play(clip);
  }

  function handlePlaying(current, waveform) {
    if (current === clip) hasListened = !waveform.silent;
  }

  function feedback(decision) {
    if (onFeedback(guestClip, decision)) sent = { clip: guestClip, decision };
  }

  function handleConfirm() {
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
    if (event.key === 'Escape' && (open || quietRole || retaking)) {
      event.preventDefault();
      handleDismiss();
    }
  }

  function handleReject() {
    cleanup();
    onReject();
  }

  // Hidden until listen-back succeeds. Model draws the buttons; this
  // dialog only supplies the labels and what they do.
  $: checkActions = hasListened && ready && review !== "waiting" && review !== "retry"
    ? [
        { label: "Yes, continue", onClick: handleConfirm, primary: true, icon: Check },
        { label: "Something’s wrong · Full retake", onClick: handleReject, icon: X },
      ]
    : [];

  function cleanup() {
    clip = null;
    hasListened = false;
    listenError = "";
  }
</script>

<svelte:window on:keydown={handleKey} />

<Model
  {open}
  labelledBy="check-title"
  actionPrompt={hasListened ? "Sound good? A full retake starts a new file for everyone." : ""}
  actions={checkActions}
>
  <button
    type="button"
    class="btn-ghost btn-icon check-close"
    aria-label="Skip microphone check"
    title="Skip check, recording keeps going"
    on:click={handleDismiss}
    use:focusControl
  >
    <X />
  </button>
  <div class="check-badge">● Recording</div>
  <h2 id="check-title">Test your microphone?</h2>
  <label for="check-input">Microphone</label>
  <select id="check-input" value={selectedDeviceId} disabled={openingMic || !devices.length}
    on:change={event => onSelectMic(event.currentTarget.value)}>
    {#each devices as device, i}
      <option value={device.deviceId}>{device.label || "Microphone " + (i + 1)}</option>
    {/each}
  </select>
  <div class="level" aria-hidden="true"><div style:width={meterPct + '%'}></div></div>
  <p class="check-hint">Live input {isClipping ? "· Clipping" : ""}</p>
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
  <p class="check-hint">Read aloud, then listen to the last eight seconds.</p>
  <div class="check-sentence">“{sentence}”</div>
  <div class="check-actions">
    <button type="button" class="btn-secondary" disabled={!ready} on:click={handleListen}>
      <Play /> Listen back
    </button>
    <button type="button" class="btn-ghost" disabled={!ready} on:click={onRetry}>Try again</button>
  </div>
  <CheckPlayback bind:this={player} {clip} onPlaying={handlePlaying} {onIssue} />
  {#if canAsk && hasListened && !review}
    <button class="btn-secondary" on:click={onRequestReview}>Ask host to review</button>
  {/if}
  {#if review}
    <p class="check-hint" role="status">
      {review === "approved" ? "Your host approved this clip." : review === "retry" ? "Your host suggests another test. Try again or choose another microphone." : canAsk ? "Waiting for your host to review this clip…" : "Host disconnected. Wait for reconnection or skip the check."}
    </p>
  {/if}
  {#if listenError}
    <p class="check-error">{listenError}</p>
  {/if}
</Model>

<Model open={!open && (!!quietRole || retaking)} labelledBy="check-wait-title">
  <div class="check-badge">● Recording</div>
  <h2 id="check-wait-title">{retaking ? 'Preparing a fresh check' : 'Stay quiet for a moment'}</h2>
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
  .check-close {
    position: absolute;
    top: 10px;
    right: 10px;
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

  h2 {
    font-size: 17px;
    font-weight: 600;
    margin: 0 0 8px;
    padding-right: 28px;
  }

  label, h3 { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
  select { width: 100%; padding: 8px; margin: 4px 0 8px; background: var(--bg); color: inherit; border: 1px solid var(--border); border-radius: 6px; }
  .level { height: 5px; background: var(--border); border-radius: 4px; overflow: hidden; }
  .level div { height: 100%; background: var(--success-text); }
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

  .check-actions {
    margin-bottom: 8px;
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: stretch;
  }

  .check-actions button { flex: 1 1 auto; }


  .check-error {
    color: var(--warn-text);
    font-size: 12px;
    margin: 10px 0 0;
  }
</style>
