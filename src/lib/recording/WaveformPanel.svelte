<script>
  import { Clap } from "$lib/icons";
  import TakeCountdown from "./TakeCountdown.svelte";
  import LevelMeter from "./LevelMeter.svelte";
  import { METER_MIN } from "./meter.js";

  export let canvasEl = null;
  export let meterPct = 0;
  export let peakPct = 0;
  export let peakHoldDb = METER_MIN;
  export let isClipping = false;
  export let lastClapFrom = null;
  export let takeCountdownSec = 0;
  export let compact = false;
  export let live = false;

  // Bind through a local node so replacing the canvas (sidebar remount)
  // still assigns canvasEl — the renderer rebinds its 2d context from that.
  let paintNode = null;
  $: if (live && paintNode) canvasEl = paintNode;
</script>

<div class="waveform-wrap" class:compact data-testid={live ? "live-waveform" : undefined}>
  <canvas bind:this={paintNode}></canvas>
  <TakeCountdown remaining={takeCountdownSec} />

  <LevelMeter {meterPct} {peakPct} {peakHoldDb} {isClipping} {compact} />

  {#if lastClapFrom && !compact}
    <div class="clap-flash"><Clap /> from {lastClapFrom}</div>
  {/if}
</div>

<style>
  .waveform-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  canvas {
    width: 100%;
    height: 40px;
    border-radius: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    background-image: linear-gradient(var(--border), var(--border));
    background-size: 100% 1px;
    background-position: center;
    background-repeat: no-repeat;
  }

  .waveform-wrap.compact canvas {
    height: 28px;
  }

  .clap-flash {
    position: absolute;
    top: 8px;
    right: 8px;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.9);
    color: #111;
    font-size: 11px;
    font-weight: 600;
  }
</style>
