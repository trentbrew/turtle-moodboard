<script lang="ts">
  import type { ReferenceItem } from "../lib/types"

  interface Props {
    item: ReferenceItem
    similarItems: ReferenceItem[]
    pinned: boolean
    extracting: boolean
    onExtractPalette: (item: ReferenceItem) => void
    onTogglePin: (item: ReferenceItem) => void
    onFindSimilar: (item: ReferenceItem) => void
    onInspect: (item: ReferenceItem) => void
    onSearchByPalette: (palette: string[]) => void
    onSendToPalette: (palette: string[]) => void
    onCopy: (text: string, label: string) => void
    onClose: () => void
  }

  let {
    item,
    similarItems,
    pinned,
    extracting,
    onExtractPalette,
    onTogglePin,
    onFindSimilar,
    onInspect,
    onSearchByPalette,
    onSendToPalette,
    onCopy,
    onClose,
  }: Props = $props()
</script>

<div
  class="backdrop"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose()
  }}
>
  <div class="inspector" role="dialog" aria-label="Reference inspector">
    <div class="preview-pane">
      <img src={item.imageUrl} alt={item.title} />
    </div>

    <div class="meta-pane">
      <header class="meta-head">
        <div>
          <span class="src-badge">{item.source}</span>
          <h2>{item.title}</h2>
        </div>
        <button type="button" class="close-btn" onclick={onClose}>Close</button>
      </header>

      <div class="action-row">
        <button type="button" class="primary-btn" onclick={() => onTogglePin(item)}>
          {pinned ? "Pinned to Board" : "Pin to Board"}
        </button>
        <button
          type="button"
          class="secondary-btn"
          onclick={() => {
            onFindSimilar(item)
            onClose()
          }}
        >
          Same Energy Search
        </button>
      </div>

      <section class="palette-sec">
        <div class="sec-head">
          <strong>Extracted OKLCH Palette</strong>
          {#if item.palette.length === 0}
            <button
              type="button"
              class="mini-btn"
              disabled={extracting}
              onclick={() => onExtractPalette(item)}
            >
              {extracting ? "Extracting..." : "Extract Colors"}
            </button>
          {/if}
        </div>

        {#if item.palette.length > 0}
          <div class="swatches-strip">
            {#each item.palette as hex}
              <button
                type="button"
                class="swatch-cell"
                style:background={hex}
                onclick={() => onCopy(hex, hex)}
                title="Click to copy {hex}"
              >
                <span>{hex}</span>
              </button>
            {/each}
          </div>
          <div class="palette-btns">
            <button type="button" class="mini-btn" onclick={() => onSearchByPalette(item.palette)}>
              Find Matching Refs
            </button>
            <button type="button" class="mini-btn" onclick={() => onSendToPalette(item.palette)}>
              Open in Turtle Palette ↗
            </button>
          </div>
        {/if}
      </section>

      <section class="details-sec">
        {#if item.width && item.height}
          <div><span>Dimensions</span><code>{item.width} × {item.height}</code></div>
        {/if}
        {#if item.author}
          <div><span>Author</span><span>{item.author}</span></div>
        {/if}
        {#if item.path}
          <div><span>Path</span><code>{item.path}</code></div>
        {/if}
        {#if item.sourceUrl}
          <div>
            <span>Source</span>
            <a href={item.sourceUrl} target="_blank" rel="noreferrer">{item.sourceUrl}</a>
          </div>
        {/if}
      </section>

      {#if similarItems.length > 0}
        <section class="nearby-sec">
          <strong>Visually Similar Nearby</strong>
          <div class="nearby-grid">
            {#each similarItems as sim (sim.id)}
              <button type="button" class="nearby-item" onclick={() => onInspect(sim)}>
                <img src={sim.thumbUrl} alt={sim.title} loading="lazy" />
              </button>
            {/each}
          </div>
        </section>
      {/if}
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 45;
    background: rgba(6, 7, 9, 0.78);
    backdrop-filter: blur(6px);
    display: grid;
    place-items: center;
    padding: 1.25rem;
  }

  .inspector {
    width: min(1120px, 100%);
    height: min(86vh, 780px);
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 16px;
    display: grid;
    grid-template-columns: 1.35fr 1fr;
    overflow: hidden;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.65);
  }

  .preview-pane {
    background: #07080a;
    display: grid;
    place-items: center;
    padding: 1rem;
    min-height: 0;
    overflow: hidden;
  }

  .preview-pane img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 8px;
  }

  .meta-pane {
    border-left: 1px solid var(--border);
    padding: 1.15rem;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }

  .meta-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .src-badge {
    display: inline-block;
    font-family: var(--font-mono);
    font-size: 0.68rem;
    text-transform: uppercase;
    padding: 0.14rem 0.45rem;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--muted);
    margin-bottom: 0.35rem;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
    word-break: break-word;
  }

  .close-btn,
  .secondary-btn,
  .mini-btn {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.38rem 0.75rem;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .primary-btn {
    background: var(--fg);
    color: var(--bg);
    border: none;
    border-radius: 8px;
    padding: 0.42rem 0.85rem;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .action-row,
  .palette-btns {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .palette-sec,
  .nearby-sec {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.82rem;
  }

  .swatches-strip {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    height: 54px;
    border-radius: 10px;
    overflow: hidden;
    border: 1px solid var(--border-strong);
  }

  .swatch-cell {
    border: none;
    padding: 0.3rem;
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }

  .swatch-cell span {
    font-family: var(--font-mono);
    font-size: 0.66rem;
    font-weight: 700;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    padding: 0.1rem 0.32rem;
    border-radius: 4px;
  }

  .details-sec {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    font-size: 0.78rem;
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
  }

  .details-sec div {
    display: grid;
    grid-template-columns: 82px 1fr;
    gap: 0.5rem;
  }

  .details-sec span:first-child {
    color: var(--muted);
  }

  .details-sec code,
  .details-sec a {
    font-family: var(--font-mono);
    font-size: 0.74rem;
    word-break: break-all;
    color: var(--fg);
  }

  .nearby-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0.45rem;
  }

  .nearby-item {
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    padding: 0;
    aspect-ratio: 1;
    background: var(--bg);
  }

  .nearby-item img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  @media (max-width: 860px) {
    .inspector {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr 1fr;
    }

    .meta-pane {
      border-left: none;
      border-top: 1px solid var(--border);
    }
  }
</style>
