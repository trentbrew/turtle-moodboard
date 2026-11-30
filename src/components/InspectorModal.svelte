<script lang="ts">
  import type { ReferenceItem, VideoReference } from "../lib/types"

  interface Props {
    item: ReferenceItem
    video?: VideoReference | null
    similarItems: ReferenceItem[]
    pinned: boolean
    extracting: boolean
    analyzing: boolean
    onExtractPalette: (item: ReferenceItem) => void
    onAnalyzeVibe: (item: ReferenceItem, force?: boolean) => void
    onAnalyzeVideo?: (video: VideoReference) => void
    onSearchTerm: (term: string) => void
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
    video = null,
    similarItems,
    pinned,
    extracting,
    analyzing,
    onExtractPalette,
    onAnalyzeVibe,
    onAnalyzeVideo,
    onSearchTerm,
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

      <section class="vibe-sec">
        <div class="sec-head">
          <strong>Synaesthetic Profile</strong>
          <button
            type="button"
            class="mini-btn"
            disabled={analyzing}
            onclick={() => (video && onAnalyzeVideo ? onAnalyzeVideo(video) : onAnalyzeVibe(item, Boolean(item.meta)))}
          >
            {analyzing ? "Analyzing..." : item.meta ? "Re-analyze" : video ? "Analyze Video Vibe" : "Analyze Vibe"}
          </button>
        </div>

        {#if item.meta}
          <p class="vibe-desc">{item.meta.description}</p>
          {#if item.meta.tension}
            <button type="button" class="froggo-tension" onclick={() => onSearchTerm(item.meta!.tension!)}>
              <span>Tension</span>
              <strong>{item.meta.tension}</strong>
            </button>
          {/if}
          {#if item.meta.observation}
            <p class="froggo-obs">🐸 {item.meta.observation}</p>
          {/if}

          <div class="syn-grid">
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.mood)}>
              <span>Mood</span>
              <strong>{item.meta.mood}</strong>
            </button>
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.synaesthesia.keySignature)}>
              <span>Key & Tempo</span>
              <strong>{item.meta.synaesthesia.keySignature} · {item.meta.synaesthesia.tempo}</strong>
            </button>
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.synaesthesia.sonicProfile)}>
              <span>Sonic Texture</span>
              <strong>{item.meta.synaesthesia.sonicProfile}</strong>
            </button>
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.lighting)}>
              <span>Lighting</span>
              <strong>{item.meta.lighting}</strong>
            </button>
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.synaesthesia.temperature)}>
              <span>Temp & Weight</span>
              <strong>{item.meta.synaesthesia.temperature} · {item.meta.synaesthesia.tactileWeight}</strong>
            </button>
            <button type="button" class="syn-card" onclick={() => onSearchTerm(item.meta!.synaesthesia.season)}>
              <span>Season & Feel</span>
              <strong>{item.meta.synaesthesia.season} · {item.meta.feeling}</strong>
            </button>
          </div>

          <div class="chip-wrap">
            {#each item.meta.textures as tex}
              <button type="button" class="vibe-chip" onclick={() => onSearchTerm(tex)}>
                {tex}
              </button>
            {/each}
            {#each item.meta.tags as tag}
              <button type="button" class="vibe-chip muted" onclick={() => onSearchTerm(tag)}>
                #{tag}
              </button>
            {/each}
          </div>
          <div class="model-foot">Analyzed by {item.meta.model}</div>
        {:else}
          <p class="vibe-hint">
            Runs on-demand AI vision analysis (cloud Gemini/OpenAI/Claude or local Ollama fallback)
            to generate description, textures, mood, and synaesthetic key/sonic cues.
          </p>
        {/if}
      </section>

      {#if video}
        <section class="video-sec">
          <div class="sec-head">
            <strong>Video Color Script ({Math.round(video.durationSec)}s)</strong>
            <button type="button" class="mini-btn" onclick={() => onSendToPalette(video.colorScript)}>
              Color Script → Palette ↗
            </button>
          </div>
          <div class="swatches-strip">
            {#each video.colorScript as hex}
              <button
                type="button"
                class="swatch-cell"
                style:background={hex}
                onclick={() => onCopy(hex, hex)}
              >
                <span>{hex}</span>
              </button>
            {/each}
          </div>
          {#if video.channel}
            <div class="model-foot">Channel: {video.channel}</div>
          {/if}
          {#if video.transcriptExcerpt}
            <p class="transcript-box">{video.transcriptExcerpt}</p>
          {/if}
          <div class="kf-grid">
            {#each video.keyframes as kf (kf.frameId)}
              <button
                type="button"
                class="kf-item"
                class:active={kf.frameId === item.id}
                onclick={() =>
                  onInspect({
                    ...item,
                    id: kf.frameId,
                    thumbUrl: kf.thumbUrl,
                    imageUrl: `/api/raw?id=${encodeURIComponent(kf.frameId)}`,
                    palette: kf.palette,
                    timestampSec: kf.timestampSec,
                    videoId: video.id,
                  })}
                title="Inspect frame @ {Math.round(kf.timestampSec)}s"
              >
                <img src={kf.thumbUrl} alt="" />
                <span>{Math.round(kf.timestampSec)}s</span>
              </button>
            {/each}
          </div>
        </section>
      {/if}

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
  .vibe-sec,
  .nearby-sec {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .vibe-sec {
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
  }

  .vibe-desc {
    margin: 0;
    font-size: 0.82rem;
    line-height: 1.5;
    color: var(--fg);
  }

  .froggo-tension {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    text-align: left;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.4rem 0.55rem;
  }

  .froggo-tension span {
    font-family: var(--font-mono);
    font-size: 0.64rem;
    text-transform: uppercase;
    color: var(--muted);
    flex-shrink: 0;
  }

  .froggo-tension strong {
    font-size: 0.76rem;
    font-weight: 600;
  }

  .froggo-obs {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.48;
    font-style: italic;
    color: var(--fg);
    border-left: 2px solid var(--border-strong);
    padding-left: 0.55rem;
  }

  .vibe-hint {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.45;
    color: var(--muted);
  }

  .syn-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 0.45rem;
  }

  .syn-card {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.42rem 0.55rem;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .syn-card:hover {
    border-color: var(--border-strong);
  }

  .syn-card span {
    font-family: var(--font-mono);
    font-size: 0.65rem;
    text-transform: uppercase;
    color: var(--muted);
  }

  .syn-card strong {
    font-size: 0.76rem;
    font-weight: 600;
  }

  .chip-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
  }

  .vibe-chip {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 0.16rem 0.52rem;
    font-size: 0.72rem;
  }

  .vibe-chip.muted {
    color: var(--muted);
  }

  .model-foot {
    font-family: var(--font-mono);
    font-size: 0.68rem;
    color: var(--muted);
  }

  .video-sec {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
  }

  .transcript-box {
    margin: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.5rem 0.6rem;
    font-size: 0.74rem;
    line-height: 1.45;
    color: var(--muted);
    max-height: 88px;
    overflow-y: auto;
  }

  .kf-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0.4rem;
  }

  .kf-item {
    position: relative;
    border: 1px solid var(--border);
    border-radius: 7px;
    overflow: hidden;
    padding: 0;
    aspect-ratio: 16 / 9;
    background: var(--bg);
  }

  .kf-item.active {
    border-color: var(--fg);
    box-shadow: 0 0 0 1px var(--fg);
  }

  .kf-item img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .kf-item span {
    position: absolute;
    right: 4px;
    bottom: 4px;
    background: rgba(11, 12, 14, 0.8);
    color: #fff;
    font-family: var(--font-mono);
    font-size: 0.64rem;
    padding: 1px 4px;
    border-radius: 4px;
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
