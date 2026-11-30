<script lang="ts">
  import type { IndexStatus, ReferenceItem, ReferenceSource } from "../lib/types"

  export type SourceFilter = "all" | ReferenceSource

  interface Props {
    query: string
    source: SourceFilter
    paletteFilter: string[]
    similarTarget: ReferenceItem | null
    indexStatus: IndexStatus | null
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
    onAddUrl: () => void
    onUploadClick: () => void
    onOpenBoard: () => void
  }

  let {
    query,
    source,
    paletteFilter,
    similarTarget,
    indexStatus,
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
    onAddUrl,
    onUploadClick,
    onOpenBoard,
  }: Props = $props()

  let colorInput = $state("#2A9D8F")

  const SOURCES: ReadonlyArray<{ id: SourceFilter; label: string }> = [
    { id: "local", label: "Local" },
    { id: "all", label: "All Sources" },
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
      <button type="button" class="tool-btn" onclick={onAddUrl} title="Import image from URL">
        + URL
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
          title="Compute OpenCLIP semantic embeddings via uv"
        >
          {semanticBusy ? "Embedding..." : "Embed Vibe (CLIP)"}
        </button>
      {/if}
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
</style>
