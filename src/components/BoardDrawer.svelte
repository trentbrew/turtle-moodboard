<script lang="ts">
  import type { MoodboardDoc, PinnedReference, StyleGuideSummary } from "../lib/types"

  interface Props {
    board: MoodboardDoc
    savedBoards: MoodboardDoc[]
    styleGuides: StyleGuideSummary[]
    hubConnected: boolean
    saving: boolean
    curating: boolean
    onUpdateBoard: (patch: Partial<MoodboardDoc>) => void
    onUpdateItemNote: (id: string, note: string) => void
    onRemoveItem: (id: string) => void
    onInspectItem: (item: PinnedReference) => void
    onSendPalette: (palette: string[]) => void
    onSearchByPalette: (palette: string[]) => void
    onCurateWithFroggo: () => void
    onSave: () => void
    onSaveNew: () => void
    onLoadBoard: (doc: MoodboardDoc) => void
    onDeleteBoard: (id: string) => void
    onClose: () => void
  }

  let {
    board,
    savedBoards,
    styleGuides,
    hubConnected,
    saving,
    curating,
    onUpdateBoard,
    onUpdateItemNote,
    onRemoveItem,
    onInspectItem,
    onSendPalette,
    onSearchByPalette,
    onCurateWithFroggo,
    onSave,
    onSaveNew,
    onLoadBoard,
    onDeleteBoard,
    onClose,
  }: Props = $props()

  let tagDraft = $state("")

  function addTag() {
    const clean = tagDraft.trim().toLowerCase()
    if (!clean) return
    if (!board.tags.includes(clean)) {
      onUpdateBoard({ tags: [...board.tags, clean] })
    }
    tagDraft = ""
  }
</script>

<div
  class="drawer-backdrop"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose()
  }}
>
  <aside class="drawer" aria-label="Trellis Moodboard">
    <header class="drawer-head">
      <div>
        <h2>Trellis Moodboard</h2>
        <span class="status-pill" class:connected={hubConnected}>
          {hubConnected ? "Trellis Hub Connected" : "Local Cache Mode"}
        </span>
      </div>
      <button type="button" class="close-btn" onclick={onClose}>Close</button>
    </header>

    <section class="board-meta">
      <input
        class="name-input"
        value={board.name}
        placeholder="Moodboard title..."
        oninput={(e) => onUpdateBoard({ name: e.currentTarget.value })}
      />
      <textarea
        rows="2"
        class="dir-input"
        value={board.direction}
        placeholder="Art direction vibe, texture, lighting, pacing..."
        oninput={(e) => onUpdateBoard({ direction: e.currentTarget.value })}
      ></textarea>

      <label class="sg-link">
        <span>Linked StyleGuide</span>
        <select
          value={board.linkedStyleGuideId ?? ""}
          onchange={(e) =>
            onUpdateBoard({ linkedStyleGuideId: e.currentTarget.value || undefined })}
        >
          <option value="">None</option>
          {#each styleGuides as sg}
            <option value={sg.id}>{sg.name} ({sg.id})</option>
          {/each}
        </select>
      </label>

      <div class="tags-row">
        {#each board.tags as tag}
          <button
            type="button"
            class="tag-pill"
            onclick={() => onUpdateBoard({ tags: board.tags.filter((t) => t !== tag) })}
          >
            #{tag} ×
          </button>
        {/each}
        <input
          class="tag-input"
          bind:value={tagDraft}
          placeholder="+ tag"
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              addTag()
            }
          }}
        />
      </div>
    </section>

    {#if board.boardPalette.length > 0}
      <section class="palette-summary">
        <div class="sec-head">
          <strong>Synthesized Board Palette</strong>
          <div class="pal-actions">
            <button type="button" class="mini-btn" onclick={() => onSearchByPalette(board.boardPalette)}>
              Find Similar
            </button>
            <button type="button" class="mini-btn" onclick={() => onSendPalette(board.boardPalette)}>
              Turtle Palette ↗
            </button>
          </div>
        </div>
        <div class="board-strip">
          {#each board.boardPalette as hex}
            <div style:background={hex} title={hex}></div>
          {/each}
        </div>
      </section>
    {/if}

    <div class="save-row">
      <button type="button" class="primary-btn" disabled={saving} onclick={onSave}>
        {saving ? "Saving..." : "Save Board"}
      </button>
      <button type="button" class="secondary-btn" disabled={saving} onclick={onSaveNew}>
        Save as New
      </button>
      <button
        type="button"
        class="froggo-btn"
        disabled={curating || board.items.length === 0}
        onclick={onCurateWithFroggo}
      >
        {curating ? "Froggo is looking..." : board.critique ? "Re-curate with Froggo 🐸" : "Curate with Froggo 🐸"}
      </button>
    </div>

    <div class="scroll-sections">
      {#if board.critique}
        <section class="froggo-card">
          <div class="sec-head">
            <strong>🐸 Jean Froggo Reading</strong>
            <span class="froggo-model">{board.critique.model}</span>
          </div>
          <p class="froggo-thesis">{board.critique.thesis}</p>
          {#if board.critique.tensions.length > 0}
            <div class="froggo-group">
              <span>Productive Tensions</span>
              <div class="froggo-pills">
                {#each board.critique.tensions as t}
                  <span class="froggo-pill">{t}</span>
                {/each}
              </div>
            </div>
          {/if}
          {#if board.critique.systemsAndMaterials.length > 0}
            <div class="froggo-group">
              <span>Systems & Materials</span>
              <div class="froggo-pills">
                {#each board.critique.systemsAndMaterials as s}
                  <span class="froggo-pill">{s}</span>
                {/each}
              </div>
            </div>
          {/if}
          <p class="froggo-counter">
            <strong>Missing counterweight:</strong> {board.critique.missingCounterweight}
          </p>
          <p class="froggo-voice">“{board.critique.voiceNote}”</p>
        </section>
      {/if}
      <section class="pinned-sec">
        <h3>Pinned References ({board.items.length})</h3>
        {#if board.items.length === 0}
          <p class="empty">Pin images from the masonry grid to curate this board.</p>
        {:else}
          <div class="pinned-list">
            {#each board.items as item (item.id)}
              <div class="pin-row">
                <button type="button" class="pin-thumb" onclick={() => onInspectItem(item)}>
                  <img src={item.thumbUrl} alt={item.title} />
                </button>
                <div class="pin-info">
                  <div class="pin-head">
                    <strong class="pin-title">{item.title}</strong>
                    <button type="button" class="rm-btn" onclick={() => onRemoveItem(item.id)}>×</button>
                  </div>
                  <input
                    class="note-input"
                    value={item.note}
                    placeholder="Why this reference fits..."
                    oninput={(e) => onUpdateItemNote(item.id, e.currentTarget.value)}
                  />
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if savedBoards.length > 0}
        <section class="saved-sec">
          <h3>Saved Trellis Boards ({savedBoards.length})</h3>
          <div class="saved-list">
            {#each savedBoards as sb (sb.id)}
              <div class="saved-card" class:active={sb.id === board.id}>
                <button type="button" class="saved-main" onclick={() => onLoadBoard(sb)}>
                  <div class="mini-strip">
                    {#each sb.boardPalette as hex}
                      <span style:background={hex}></span>
                    {/each}
                  </div>
                  <div class="saved-title-row">
                    <strong>{sb.name}</strong>
                    <span>{sb.items.length} refs</span>
                  </div>
                </button>
                <button type="button" class="del-btn" onclick={() => onDeleteBoard(sb.id)}>
                  Delete
                </button>
              </div>
            {/each}
          </div>
        </section>
      {/if}
    </div>
  </aside>
</div>

<style>
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    z-index: 45;
    background: rgba(6, 7, 9, 0.56);
    backdrop-filter: blur(4px);
    display: flex;
    justify-content: flex-end;
  }

  .drawer {
    width: min(440px, 100%);
    height: 100%;
    background: var(--surface);
    border-left: 1px solid var(--border-strong);
    padding: 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .drawer-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }

  h2 {
    margin: 0 0 0.3rem;
    font-size: 1rem;
  }

  h3 {
    margin: 0 0 0.5rem;
    font-size: 0.78rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
  }

  .status-pill {
    display: inline-block;
    font-family: var(--font-mono);
    font-size: 0.7rem;
    padding: 0.14rem 0.48rem;
    border-radius: 999px;
    background: rgba(250, 204, 21, 0.14);
    color: #fde68a;
  }

  .status-pill.connected {
    background: rgba(34, 197, 94, 0.16);
    color: #86efac;
  }

  .close-btn,
  .secondary-btn,
  .mini-btn {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.35rem 0.65rem;
    font-size: 0.76rem;
    font-weight: 600;
  }

  .primary-btn {
    background: var(--fg);
    color: var(--bg);
    border: none;
    border-radius: 8px;
    padding: 0.42rem 0.75rem;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .board-meta {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .name-input,
  .dir-input,
  .sg-link select,
  .tag-input,
  .note-input {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.42rem 0.6rem;
    font-size: 0.82rem;
  }

  .sg-link {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.74rem;
    color: var(--muted);
  }

  .tags-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
    align-items: center;
  }

  .tag-pill {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 0.16rem 0.5rem;
    font-size: 0.72rem;
  }

  .tag-input {
    width: 82px;
    padding: 0.2rem 0.45rem;
    font-size: 0.74rem;
  }

  .palette-summary {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.78rem;
  }

  .pal-actions {
    display: flex;
    gap: 0.35rem;
  }

  .board-strip {
    display: flex;
    height: 22px;
    border-radius: 7px;
    overflow: hidden;
    border: 1px solid var(--border);
  }

  .board-strip div {
    flex: 1;
  }

  .save-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.5rem;
  }

  .froggo-btn {
    grid-column: 1 / -1;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 0.42rem 0.75rem;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .froggo-card {
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    padding: 0.7rem;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .froggo-model {
    font-family: var(--font-mono);
    font-size: 0.66rem;
    color: var(--muted);
  }

  .froggo-thesis,
  .froggo-counter,
  .froggo-voice {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.45;
  }

  .froggo-voice {
    font-style: italic;
    color: var(--muted);
    border-left: 2px solid var(--border-strong);
    padding-left: 0.5rem;
  }

  .froggo-group {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .froggo-group > span {
    font-family: var(--font-mono);
    font-size: 0.64rem;
    text-transform: uppercase;
    color: var(--muted);
  }

  .froggo-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
  }

  .froggo-pill {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 0.14rem 0.45rem;
    font-size: 0.7rem;
  }

  .scroll-sections {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .empty {
    font-size: 0.82rem;
    color: var(--muted);
  }

  .pinned-list,
  .saved-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .pin-row {
    display: grid;
    grid-template-columns: 56px 1fr;
    gap: 0.55rem;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0.45rem;
  }

  .pin-thumb {
    width: 56px;
    height: 56px;
    padding: 0;
    border: none;
    border-radius: 6px;
    overflow: hidden;
    background: var(--bg);
  }

  .pin-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .pin-info {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .pin-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
  }

  .pin-title {
    font-size: 0.78rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rm-btn {
    background: transparent;
    border: none;
    color: var(--muted);
    padding: 0 0.25rem;
  }

  .note-input {
    padding: 0.28rem 0.45rem;
    font-size: 0.74rem;
  }

  .saved-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0.5rem 0.65rem;
  }

  .saved-card.active {
    border-color: var(--fg);
  }

  .saved-main {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .mini-strip {
    display: flex;
    height: 10px;
    border-radius: 4px;
    overflow: hidden;
  }

  .mini-strip span {
    flex: 1;
  }

  .saved-title-row {
    display: flex;
    justify-content: space-between;
    font-size: 0.8rem;
  }

  .saved-title-row span {
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 0.72rem;
  }

  .del-btn {
    background: transparent;
    border: none;
    color: #fca5a5;
    font-size: 0.72rem;
  }
</style>
