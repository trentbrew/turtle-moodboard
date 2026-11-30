<script lang="ts">
  import type { ReferenceItem } from "../lib/types"

  interface Props {
    items: ReferenceItem[]
    pinnedIds: Set<string>
    loading: boolean
    hasMore: boolean
    onInspect: (item: ReferenceItem) => void
    onFindSimilar: (item: ReferenceItem) => void
    onTogglePin: (item: ReferenceItem) => void
    onSendToPalette: (item: ReferenceItem) => void
    onLoadMore: () => void
  }

  let {
    items,
    pinnedIds,
    loading,
    hasMore,
    onInspect,
    onFindSimilar,
    onTogglePin,
    onSendToPalette,
    onLoadMore,
  }: Props = $props()
</script>

<main class="masonry-scroll">
  {#if loading && items.length === 0}
    <div class="empty-state">Searching visual references...</div>
  {:else if items.length === 0}
    <div class="empty-state">
      <p>No matching references yet.</p>
      <small>
        Click <strong>Sync Local</strong> to index your local image library, drop an image anywhere, or
        search Are.na / Same Energy.
      </small>
    </div>
  {:else}
    <div class="masonry-grid">
      {#each items as item (item.id)}
        {@const pinned = pinnedIds.has(item.id)}
        <article class="ref-card">
          <button type="button" class="img-trigger" onclick={() => onInspect(item)}>
            <img src={item.thumbUrl} alt={item.title} loading="lazy" />
          </button>

          <div class="card-overlay">
            <div class="overlay-top">
              <span class="source-badge">
                {item.source}{item.timestampSec != null ? ` · ${Math.round(item.timestampSec)}s` : ""}
              </span>
              <button
                type="button"
                class="pin-btn"
                class:pinned
                onclick={(e) => {
                  e.stopPropagation()
                  onTogglePin(item)
                }}
              >
                {pinned ? "Pinned" : "Pin"}
              </button>
            </div>

            <div class="overlay-bottom">
              {#if item.similarityReason}
                <div class="reason">{item.similarityReason}</div>
              {:else if item.meta}
                <div class="reason">{item.meta.mood} · {item.meta.synaesthesia.keySignature}</div>
              {/if}
              <div class="overlay-actions">
                <button
                  type="button"
                  class="ov-btn primary"
                  onclick={(e) => {
                    e.stopPropagation()
                    onFindSimilar(item)
                  }}
                >
                  Same Energy
                </button>
                {#if item.palette.length > 0}
                  <button
                    type="button"
                    class="ov-btn"
                    onclick={(e) => {
                      e.stopPropagation()
                      onSendToPalette(item)
                    }}
                    title="Open extracted palette in Turtle Palette"
                  >
                    Palette
                  </button>
                {/if}
              </div>
            </div>
          </div>

          {#if item.palette.length > 0}
            <div class="palette-bar" aria-hidden="true">
              {#each item.palette as hex}
                <span style:background={hex}></span>
              {/each}
            </div>
          {/if}
        </article>
      {/each}
    </div>

    {#if hasMore}
      <div class="load-more-wrap">
        <button type="button" class="load-more-btn" disabled={loading} onclick={onLoadMore}>
          {loading ? "Loading..." : "Load More"}
        </button>
      </div>
    {/if}
  {/if}
</main>

<style>
  .masonry-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 1rem 1.1rem 2rem;
  }

  .empty-state {
    height: 60%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 0.45rem;
    color: var(--muted);
  }

  .empty-state p {
    margin: 0;
    font-size: 1rem;
    color: var(--fg);
  }

  .masonry-grid {
    column-count: 5;
    column-gap: 0.85rem;
  }

  @media (max-width: 1450px) {
    .masonry-grid {
      column-count: 4;
    }
  }

  @media (max-width: 1080px) {
    .masonry-grid {
      column-count: 3;
    }
  }

  @media (max-width: 720px) {
    .masonry-grid {
      column-count: 2;
    }
  }

  .ref-card {
    position: relative;
    break-inside: avoid;
    margin-bottom: 0.85rem;
    border-radius: 10px;
    overflow: hidden;
    background: var(--surface);
    border: 1px solid var(--border);
  }

  .img-trigger {
    display: block;
    width: 100%;
    border: none;
    padding: 0;
    background: transparent;
  }

  .img-trigger img {
    display: block;
    width: 100%;
    height: auto;
    object-fit: cover;
  }

  .card-overlay {
    position: absolute;
    inset: 0;
    padding: 0.55rem;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: linear-gradient(
      to bottom,
      rgba(10, 11, 14, 0.55) 0%,
      transparent 35%,
      transparent 55%,
      rgba(10, 11, 14, 0.82) 100%
    );
    opacity: 0;
    transition: opacity 130ms ease;
    pointer-events: none;
  }

  .ref-card:hover .card-overlay,
  .ref-card:focus-within .card-overlay {
    opacity: 1;
  }

  .overlay-top,
  .overlay-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
    pointer-events: auto;
  }

  .source-badge {
    background: rgba(15, 16, 20, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px;
    padding: 0.16rem 0.48rem;
    font-family: var(--font-mono);
    font-size: 0.66rem;
    text-transform: uppercase;
  }

  .pin-btn,
  .ov-btn {
    background: rgba(15, 16, 20, 0.84);
    color: #f2f3f5;
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-radius: 7px;
    padding: 0.25rem 0.55rem;
    font-size: 0.72rem;
    font-weight: 600;
    backdrop-filter: blur(6px);
  }

  .pin-btn.pinned,
  .ov-btn.primary {
    background: #f2f3f5;
    color: #0b0c0e;
    border-color: transparent;
  }

  .overlay-bottom {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .reason {
    font-family: var(--font-mono);
    font-size: 0.68rem;
    color: rgba(255, 255, 255, 0.86);
  }

  .palette-bar {
    display: flex;
    height: 5px;
  }

  .palette-bar span {
    flex: 1;
  }

  .load-more-wrap {
    display: flex;
    justify-content: center;
    padding: 1rem 0 2rem;
  }

  .load-more-btn {
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    padding: 0.55rem 1.2rem;
    font-size: 0.82rem;
    font-weight: 600;
  }
</style>
