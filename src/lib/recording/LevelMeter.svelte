<script>
  import {
    METER_MIN,
    METER_TICKS,
    dbToMeterPct,
    meterGradientCss,
  } from "./meter.js";

  export let meterPct = 0;
  export let peakPct = 0;
  export let peakHoldDb = METER_MIN;
  export let isClipping = false;
  export let compact = false;

  const meterGradient = `linear-gradient(90deg, ${meterGradientCss()})`;
</script>

<div class="db-meter-wrap">
  <div class="db-meter-track">
    <div
      class="db-meter-fill"
      style="--clip-right: {100 - meterPct}%; background: {meterGradient}"
    ></div>
    {#if peakHoldDb > METER_MIN}
      <!-- Sit the mark on the peak, including at the right edge. A line
           placed at 100% with overflow hidden used to disappear exactly
           when the input hit the top. -->
      <div class="db-peak-hold" style="left: {peakPct}%"></div>
    {/if}
  </div>
  {#if !compact}
    <div class="db-labels">
      {#each METER_TICKS as db}
        <span style="left: {dbToMeterPct(db)}%">{db}</span>
      {/each}
    </div>
    <div class="db-readout">
      {#if isClipping}<span class="clip-badge">CLIP</span>{/if}
    </div>
  {/if}
</div>

<style>
  .db-meter-wrap {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .db-meter-track {
    position: relative;
    height: 8px;
    border-radius: 999px;
    background: var(--border);
    overflow: hidden;
  }

  .db-meter-fill {
    position: absolute;
    inset: 0;
    clip-path: inset(0 var(--clip-right) 0 0);
  }

  .db-peak-hold {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 1;
    width: 2px;
    background: #fff;
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
    transform: translateX(-100%);
  }

  .db-labels {
    position: relative;
    height: 12px;
    font-size: 9px;
    color: var(--muted);
  }
  .db-labels span {
    position: absolute;
    transform: translateX(-50%);
  }

  .db-readout {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 14px;
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .clip-badge {
    color: var(--danger-text);
    font-weight: 700;
  }
</style>
