<script lang="ts">
  import type {
    IndexStatus,
    ReferenceItem,
    ReferenceSource,
    VisionProviderId,
    VisionStatus,
  } from "../lib/types"

  export type SourceFilter = "all" | ReferenceSource

  interface Props {
    query: string
    source: SourceFilter
    paletteFilter: string[]
    similarTarget: ReferenceItem | null
    indexStatus: IndexStatus | null
    visionStatus: VisionStatus | null
    selectedProvider: VisionProviderId
    selectedVisionModel: string
    syncing: boolean
    semanticBusy: boolean
    boardCount: number
    hubConnected: boolean
    onQueryChange: (q: string) => void
    onSubmitSearch: () => void
    onSourceChange: (s: SourceFilter) => void
    onAddColorFilter: (hex: string) => void
    onRemoveColorFilter: (hex: string) => void
    onClearSimilar: () => void
    onSyncIndex: () => void
    onRunSemantic: () => void
    onSelectProvider: (provider: VisionProviderId) => void
    onSelectVisionModel: (model: string) => void
    onStartVisionBatch: (limit: number) => void
    onStopVisionBatch: () => void
    onUnloadVision: () => void
    onRefreshVision: () => void
    onAddUrl: () => void
    onAddVideo: () => void
    onUploadClick: () => void
    onOpenBoard: () => void
  }

  let {
    query,
    source,
    paletteFilter,
    similarTarget,
    indexStatus,
    visionStatus,
    selectedProvider,
    selectedVisionModel,
    syncing,
    semanticBusy,
    boardCount,
    hubConnected,
    onQueryChange,
    onSubmitSearch,
    onSourceChange,
    onAddColorFilter,
    onRemoveColorFilter,
    onClearSimilar,
    onSyncIndex,
    onRunSemantic,
    onSelectProvider,
    onSelectVisionModel,
    onStartVisionBatch,
    onStopVisionBatch,
    onUnloadVision,
    onRefreshVision,
    onAddUrl,
    onAddVideo,
    onUploadClick,
    onOpenBoard,
  }: Props = $props()

  let colorInput = $state("#2A9D8F")
  let visionOpen = $state(false)

  const SOURCES: ReadonlyArray<{ id: SourceFilter; label: string }> = [
    { id: "local", label: "Local" },
    { id: "all", label: "All Sources" },
    { id: "video", label: "Videos" },
    { id: "pinterest", label: "Pinterest" },
    { id: "arena", label: "Are.na" },
    { id: "same-energy", label: "Same Energy" },
  ]
</script>

<header class="studio-header">
  <div class="top-row">
    <div class="brand">
      <span class="brand-glyph">◎</span>
      <span class="brand-title">Turtle Moodboard</span>
    </div>

    <form
      class="search-box"
      onsubmit={(e) => {
        e.preventDefault()
        onSubmitSearch()
      }}
    >
      {#if similarTarget}
        <span class="similar-pill">
          <img src={similarTarget.thumbUrl} alt="" />
          <span>Same energy</span>
          <button type="button" onclick={onClearSimilar} aria-label="Clear similarity filter">×</button>
        </span>
      {/if}

      {#each paletteFilter as hex}
        <button
          type="button"
          class="hex-chip"
          style:--chip={hex}
          onclick={() => onRemoveColorFilter(hex)}
          title="Remove {hex} filter"
        >
          <span class="swatch-dot" style:background={hex}></span>
          <span>{hex}</span>
          <span class="x">×</span>
        </button>
      {/each}

      <input
        class="search-input"
        value={query}
        placeholder="Search vibe, subject, filename, or paste coolors.co / #hex..."
        oninput={(e) => onQueryChange(e.currentTarget.value)}
      />

      {#if query}
        <button
          type="button"
          class="clear-btn"
          onclick={() => {
            onQueryChange("")
            onSubmitSearch()
          }}
        >
          Clear
        </button>
      {/if}
      <button type="submit" class="search-submit">Search</button>
    </form>

    <div class="actions">
      <label class="color-picker-btn" title="Filter by OKLCH color energy">
        <input
          type="color"
          bind:value={colorInput}
          onchange={() => onAddColorFilter(colorInput.toUpperCase())}
        />
        <span>+ Color</span>
      </label>
      <button type="button" class="tool-btn" onclick={onAddUrl} title="Import image or Pinterest board URL">
        + URL
      </button>
      <button type="button" class="tool-btn" onclick={onAddVideo} title="Ingest YouTube / video via yt-dlp + ffmpeg">
        + Video
      </button>
      <button type="button" class="tool-btn" onclick={onUploadClick} title="Upload or drag-drop images">
        + File
      </button>
      <button type="button" class="board-btn" onclick={onOpenBoard}>
        <span class="hub-dot" class:on={hubConnected}></span>
        Board ({boardCount})
      </button>
    </div>
  </div>

  <div class="sub-row">
    <nav class="source-tabs" aria-label="Image source">
      {#each SOURCES as tab}
        <button
          type="button"
          class:active={source === tab.id}
          onclick={() => onSourceChange(tab.id)}
        >
          {tab.label}
        </button>
      {/each}
    </nav>

    <div class="index-bar">
      {#if indexStatus}
        <span class="idx-meta">
          {indexStatus.indexedImages} indexed
          {#if indexStatus.semanticEmbeddings > 0}
            · {indexStatus.semanticEmbeddings} semantic
          {/if}
        </span>
      {/if}
      <button type="button" class="mini-btn" disabled={syncing} onclick={onSyncIndex}>
        {syncing ? "Syncing..." : "Sync Local"}
      </button>
      {#if indexStatus?.semanticAvailable}
        <button
          type="button"
          class="mini-btn"
          disabled={semanticBusy}
          onclick={onRunSemantic}
          title="Compute semantic embeddings for images that have none"
        >
          {semanticBusy ? "Embedding..." : "Embed Vibe"}
        </button>
      {/if}

      <div class="vision-wrap">
        <button
          type="button"
          class="mini-btn vision-trigger"
          onclick={() => {
            visionOpen = !visionOpen
            if (visionOpen) onRefreshVision()
          }}
          title="Ollama synaesthetic metadata & RAM controls"
        >
          <span
            class="mem-dot"
            class:loaded={(visionStatus?.loadedModels.length ?? 0) > 0}
            class:busy={visionStatus?.batchRunning}
          ></span>
          {#if visionStatus?.batchRunning}
            Vibe {visionStatus.batchDone}/{visionStatus.batchTotal}
          {:else if (visionStatus?.loadedModels.length ?? 0) > 0}
            Ollama Loaded
          {:else}
            AI Vibe ({selectedProvider} · {visionStatus?.analyzedCount ?? 0})
          {/if}
        </button>

        {#if visionOpen}
          <div class="vision-popover" role="dialog" aria-label="AI vision controls">
            <div class="vp-row">
              <strong>Synaesthetic Metadata</strong>
              {#if selectedProvider !== "ollama"}
                <span class="ram-pill">0 MB local RAM</span>
              {:else if visionStatus?.availableMemMb != null}
                <span class="ram-pill">
                  {(visionStatus.availableMemMb / 1024).toFixed(1)} GiB free
                </span>
              {/if}
            </div>

            <label class="vp-field">
              <span>Vision Provider</span>
              <select
                value={selectedProvider}
                onchange={(e) => onSelectProvider(e.currentTarget.value as VisionProviderId)}
              >
                {#each visionStatus?.providers ?? [] as p}
                  <option value={p.id} disabled={!p.available}>
                    {p.label}{p.available ? "" : " (unavailable)"}
                  </option>
                {/each}
              </select>
            </label>

            {#if selectedProvider === "ollama"}
              {#if !visionStatus?.ollamaReachable}
                <p class="vp-note">Ollama not reachable on <code>127.0.0.1:11434</code>.</p>
              {:else}
                <label class="vp-field">
                  <span>Ollama Model (30s auto-unload · 2 threads)</span>
                  <select
                    value={selectedVisionModel}
                    onchange={(e) => onSelectVisionModel(e.currentTarget.value)}
                  >
                    {#each visionStatus.models as m}
                      <option value={m.name}>
                        {m.name} ({m.sizeGb} GB){m.loaded ? " · loaded" : ""}
                      </option>
                    {/each}
                  </select>
                </label>

                {@const activeInfo = visionStatus.models.find((m) => m.name === selectedVisionModel)}
                {#if activeInfo?.warning}
                  <p class="vp-warn">{activeInfo.warning}</p>
                {/if}
              {/if}
            {:else}
              {@const pInfo = visionStatus?.providers.find((p) => p.id === selectedProvider)}
              <p class="vp-note">
                Using <code>{pInfo?.defaultModel ?? selectedProvider}</code> via cloud API (~1–2s, zero CPU/RAM spike).
              </p>
            {/if}

            {#if visionStatus?.lastError}
              <p class="vp-err">{visionStatus.lastError}</p>
            {/if}

            <div class="vp-actions">
              {#if visionStatus?.batchRunning}
                <button type="button" class="mini-btn warn" onclick={onStopVisionBatch}>
                  Stop Batch ({visionStatus.batchDone}/{visionStatus.batchTotal})
                </button>
              {:else}
                <button type="button" class="mini-btn solid" onclick={() => onStartVisionBatch(5)}>
                  Analyze Next 5
                </button>
              {/if}
              {#if selectedProvider === "ollama"}
                <button
                  type="button"
                  class="mini-btn"
                  disabled={(visionStatus?.loadedModels.length ?? 0) === 0}
                  onclick={onUnloadVision}
                >
                  Unload RAM
                </button>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</header>

<style>
  .studio-header {
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding: 0.65rem 1rem 0.55rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    z-index: 15;
  }

  .top-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-weight: 700;
    font-size: 0.92rem;
    white-space: nowrap;
  }

  .brand-glyph {
    font-size: 1.05rem;
  }

  .search-box {
    flex: 1;
    min-width: 260px;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.35rem;
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    padding: 0.25rem 0.35rem 0.25rem 0.6rem;
  }

  .search-input {
    flex: 1;
    min-width: 140px;
    background: transparent;
    border: none;
    outline: none;
    font-size: 0.85rem;
    padding: 0.3rem 0.2rem;
  }

  .similar-pill,
  .hex-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    padding: 0.16rem 0.45rem 0.16rem 0.22rem;
    font-size: 0.74rem;
    font-family: var(--font-mono);
  }

  .similar-pill img {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    object-fit: cover;
  }

  .similar-pill button {
    background: transparent;
    border: none;
    padding: 0 0.15rem;
    color: var(--muted);
  }

  .hex-chip {
    padding: 0.18rem 0.5rem;
  }

  .swatch-dot {
    width: 11px;
    height: 11px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.3);
  }

  .hex-chip .x {
    color: var(--muted);
  }

  .clear-btn {
    background: transparent;
    border: none;
    color: var(--muted);
    font-size: 0.76rem;
    padding: 0.25rem 0.4rem;
  }

  .search-submit {
    background: var(--fg);
    color: var(--bg);
    border: none;
    border-radius: 7px;
    padding: 0.35rem 0.75rem;
    font-size: 0.78rem;
    font-weight: 700;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .color-picker-btn,
  .tool-btn,
  .board-btn {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.38rem 0.68rem;
    font-size: 0.78rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    cursor: pointer;
  }

  .color-picker-btn input {
    position: absolute;
    opacity: 0;
    width: 0;
    height: 0;
  }

  .hub-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: #f59e0b;
  }

  .hub-dot.on {
    background: #22c55e;
  }

  .sub-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .source-tabs {
    display: flex;
    gap: 0.25rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 2px;
  }

  .source-tabs button {
    background: transparent;
    border: none;
    border-radius: 7px;
    padding: 0.28rem 0.68rem;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--muted);
  }

  .source-tabs button.active {
    background: var(--surface-2);
    color: var(--fg);
  }

  .index-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .idx-meta {
    font-family: var(--font-mono);
    font-size: 0.72rem;
    color: var(--muted);
  }

  .mini-btn {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 0.26rem 0.6rem;
    font-size: 0.74rem;
    color: var(--fg);
  }

  .mini-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .vision-wrap {
    position: relative;
  }

  .vision-trigger {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }

  .mem-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--muted);
  }

  .mem-dot.loaded {
    background: #f59e0b;
  }

  .mem-dot.busy {
    background: #38bdf8;
  }

  .vision-popover {
    position: absolute;
    right: 0;
    top: calc(100% + 8px);
    z-index: 30;
    width: 310px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    padding: 0.75rem;
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .vp-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.8rem;
  }

  .ram-pill {
    font-family: var(--font-mono);
    font-size: 0.7rem;
    padding: 0.14rem 0.45rem;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }

  .vp-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.72rem;
    color: var(--muted);
  }

  .vp-field select {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 0.35rem 0.5rem;
    font-size: 0.76rem;
    color: var(--fg);
  }

  .vp-actions {
    display: flex;
    gap: 0.45rem;
  }

  .mini-btn.solid {
    background: var(--fg);
    color: var(--bg);
    border-color: transparent;
    font-weight: 700;
  }

  .mini-btn.warn {
    border-color: rgba(245, 158, 11, 0.45);
    color: #fde68a;
  }

  .vp-note,
  .vp-warn,
  .vp-err {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.4;
    color: var(--muted);
  }

  .vp-warn {
    color: #fde68a;
  }

  .vp-err {
    color: #fca5a5;
  }
</style>
