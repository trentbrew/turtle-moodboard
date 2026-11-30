<script lang="ts">
  import { onMount } from "svelte"
  import BoardDrawer from "./components/BoardDrawer.svelte"
  import InspectorModal from "./components/InspectorModal.svelte"
  import MasonryGrid from "./components/MasonryGrid.svelte"
  import SearchHeader, { type SourceFilter } from "./components/SearchHeader.svelte"
  import { normalizeHex, synthesizeBoardPalette } from "./lib/color-signature"
  import type {
    IndexStatus,
    MoodboardDoc,
    PinnedReference,
    ReferenceItem,
    StyleGuideSummary,
    SynaestheticMeta,
    VisionStatus,
  } from "./lib/types"

  const PALETTE_URL = "http://127.0.0.1:19556"

  function makeInitialBoard(): MoodboardDoc {
    return {
      id: "moodboard:untitled",
      name: "Untitled Moodboard",
      direction: "",
      tags: [],
      items: [],
      boardPalette: [],
      updatedAt: new Date().toISOString(),
    }
  }

  let query = $state("")
  let source = $state<SourceFilter>("local")
  let paletteFilter = $state<string[]>([])
  let similarTarget = $state<ReferenceItem | null>(null)

  let items = $state<ReferenceItem[]>([])
  let total = $state(0)
  let loading = $state(false)
  let warnings = $state<string[]>([])

  let indexStatus = $state<IndexStatus | null>(null)
  let visionStatus = $state<VisionStatus | null>(null)
  let selectedVisionModel = $state("")
  let syncing = $state(false)
  let semanticBusy = $state(false)
  let extracting = $state(false)
  let analyzing = $state(false)
  let batchPollTimer: ReturnType<typeof setInterval> | null = null

  let inspected = $state<ReferenceItem | null>(null)
  let similarNearby = $state<ReferenceItem[]>([])

  let board = $state<MoodboardDoc>(makeInitialBoard())
  let savedBoards = $state<MoodboardDoc[]>([])
  let styleGuides = $state<StyleGuideSummary[]>([])
  let hubConnected = $state(false)
  let boardOpen = $state(false)
  let saving = $state(false)
  let urlModalOpen = $state(false)
  let urlDraft = $state("")
  let draggingFile = $state(false)
  let toast = $state<string | null>(null)
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let fileInputEl: HTMLInputElement | null = null

  const pinnedIds = $derived(new Set(board.items.map((i) => i.id)))

  function showToast(msg: string) {
    toast = msg
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toast = null
    }, 2200)
  }

  function parseIncomingPalette(raw: string): string[] {
    return raw
      .replace(/^https?:\/\/[^/]+\/?#?/i, "")
      .split(/[\s,;|/-]+/)
      .map(normalizeHex)
      .filter((h): h is string => h !== null)
      .slice(0, 8)
  }

  async function refreshStatus() {
    try {
      const res = await fetch("/api/index/status")
      const data = (await res.json()) as { ok?: boolean; status?: IndexStatus }
      if (res.ok && data.ok && data.status) indexStatus = data.status
    } catch {}
  }

  async function runSearch(append = false) {
    loading = true
    warnings = []
    try {
      // Auto-parse coolors.co / turtle-palette URLs pasted into search
      if (!append && /coolors\.co|127\.0\.0\.1:19556/i.test(query)) {
        const parsed = parseIncomingPalette(query)
        if (parsed.length >= 2) {
          paletteFilter = parsed
          query = ""
        }
      }

      const params = new URLSearchParams()
      if (query.trim()) params.set("q", query.trim())
      if (similarTarget) params.set("similarTo", similarTarget.id)
      if (paletteFilter.length > 0) params.set("palette", paletteFilter.join(","))
      params.set("source", source)
      params.set("limit", "60")
      params.set("offset", String(append ? items.length : 0))

      const res = await fetch(`/api/search?${params.toString()}`)
      const data = (await res.json()) as {
        ok?: boolean
        total?: number
        items?: ReferenceItem[]
        warnings?: string[]
      }
      if (res.ok && data.ok) {
        items = append ? [...items, ...(data.items ?? [])] : (data.items ?? [])
        total = data.total ?? items.length
        warnings = data.warnings ?? []
      }
    } finally {
      loading = false
    }
  }

  async function syncLocalIndex() {
    syncing = true
    try {
      const res = await fetch("/api/index/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxItems: 1500 }),
      })
      const data = (await res.json()) as { ok?: boolean; synced?: number; status?: IndexStatus }
      if (data.status) indexStatus = data.status
      showToast(`Synced ${data.synced ?? 0} images`)
      await runSearch(false)
    } finally {
      syncing = false
    }
  }

  async function runSemanticPass() {
    semanticBusy = true
    try {
      const res = await fetch("/api/index/semantic", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 64 }),
      })
      const data = (await res.json()) as { ok?: boolean; embedded?: number; error?: string; status?: IndexStatus }
      if (data.status) indexStatus = data.status
      showToast(data.ok ? `Embedded ${data.embedded ?? 0} images` : (data.error ?? "Semantic pass failed"))
    } finally {
      semanticBusy = false
    }
  }

  async function openInspector(item: ReferenceItem) {
    inspected = item
    similarNearby = []
    if (item.source === "local" || item.source === "upload" || item.source === "url") {
      try {
        const res = await fetch(
          `/api/search?similarTo=${encodeURIComponent(item.id)}&source=all&limit=8`,
        )
        const data = (await res.json()) as { ok?: boolean; items?: ReferenceItem[] }
        if (res.ok && data.ok) {
          similarNearby = (data.items ?? []).filter((r) => r.id !== item.id).slice(0, 8)
        }
      } catch {}
    } else if (item.palette.length === 0) {
      void extractPaletteForItem(item)
    }
  }

  async function extractPaletteForItem(item: ReferenceItem) {
    extracting = true
    try {
      const res = await fetch("/api/extract-palette", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: item.id, imageUrl: item.imageUrl }),
      })
      const data = (await res.json()) as { ok?: boolean; palette?: string[] }
      if (res.ok && data.ok && Array.isArray(data.palette) && data.palette.length > 0) {
        const updated = { ...item, palette: data.palette }
        if (inspected?.id === item.id) inspected = updated
        items = items.map((r) => (r.id === item.id ? updated : r))
        board = {
          ...board,
          items: board.items.map((p) => (p.id === item.id ? { ...p, palette: data.palette! } : p)),
        }
      }
    } finally {
      extracting = false
    }
  }

  function togglePin(item: ReferenceItem) {
    const exists = board.items.some((p) => p.id === item.id)
    const nextItems: PinnedReference[] = exists
      ? board.items.filter((p) => p.id !== item.id)
      : [
          ...board.items,
          {
            ...item,
            note: "",
            pinnedAt: new Date().toISOString(),
          },
        ]
    board = {
      ...board,
      items: nextItems,
      boardPalette: synthesizeBoardPalette(nextItems.map((i) => i.palette), 5),
      updatedAt: new Date().toISOString(),
    }
    showToast(exists ? "Removed from board" : "Pinned to board")
  }

  function sendToTurtlePalette(palette: string[]) {
    if (palette.length === 0) return
    const hash = palette.map((h) => h.replace(/^#/, "").toLowerCase()).join("-")
    window.open(`${PALETTE_URL}/#${hash}`, "_blank", "noopener")
  }

  async function uploadFiles(files: FileList | File[]) {
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue
      const form = new FormData()
      form.append("file", file)
      const res = await fetch("/api/uploads", { method: "POST", body: form })
      const data = (await res.json()) as { ok?: boolean; item?: ReferenceItem; error?: string }
      if (res.ok && data.ok && data.item) {
        items = [data.item, ...items]
        showToast(`Added ${data.item.title}`)
      } else {
        showToast(data.error ?? "Upload failed")
      }
    }
    void refreshStatus()
  }

  async function importImageUrl() {
    const clean = urlDraft.trim()
    if (!clean) return
    const res = await fetch("/api/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: clean }),
    })
    const data = (await res.json()) as { ok?: boolean; item?: ReferenceItem; error?: string }
    if (res.ok && data.ok && data.item) {
      items = [data.item, ...items]
      urlDraft = ""
      urlModalOpen = false
      showToast("Imported reference image")
      void refreshStatus()
    } else {
      showToast(data.error ?? "Import failed")
    }
  }

  async function refreshBoardsAndGuides() {
    try {
      const [bRes, sgRes] = await Promise.all([fetch("/api/boards"), fetch("/api/styleguides")])
      const bData = (await bRes.json()) as { ok?: boolean; docs?: MoodboardDoc[]; hubConnected?: boolean }
      if (bRes.ok && bData.ok) {
        savedBoards = bData.docs ?? []
        hubConnected = Boolean(bData.hubConnected)
      }
      const sgData = (await sgRes.json()) as { ok?: boolean; styleguides?: StyleGuideSummary[] }
      if (sgRes.ok && sgData.ok) {
        styleGuides = sgData.styleguides ?? []
      }
    } catch {}
  }

  async function saveBoard(asNew = false) {
    saving = true
    try {
      const id = asNew
        ? `moodboard:${(board.name || "untitled").toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString(36).slice(-4)}`
        : board.id
      const res = await fetch(`/api/boards/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...board, id }),
      })
      const data = (await res.json()) as { ok?: boolean; doc?: MoodboardDoc; source?: string }
      if (res.ok && data.ok && data.doc) {
        board = data.doc
        showToast(data.source === "trellis-hub" ? "Saved board to Trellis Hub" : "Saved board locally")
        await refreshBoardsAndGuides()
      }
    } finally {
      saving = false
    }
  }

  async function deleteBoard(id: string) {
    await fetch(`/api/boards/${encodeURIComponent(id)}`, { method: "DELETE" })
    await refreshBoardsAndGuides()
    showToast("Deleted board")
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      showToast(`Copied ${label}`)
    } catch {
      showToast(text)
    }
  }

  function onPaste(e: ClipboardEvent) {
    const pastedFiles = [...(e.clipboardData?.files ?? [])]
    if (pastedFiles.length > 0) {
      e.preventDefault()
      void uploadFiles(pastedFiles)
    }
  }

  async function refreshVisionStatus() {
    try {
      const res = await fetch("/api/vision/status")
      const data = (await res.json()) as { ok?: boolean; status?: VisionStatus }
      if (res.ok && data.ok && data.status) {
        visionStatus = data.status
        if (!selectedVisionModel && data.status.selectedModel) {
          selectedVisionModel = data.status.selectedModel
        }
        if (!data.status.batchRunning && batchPollTimer) {
          clearInterval(batchPollTimer)
          batchPollTimer = null
          void runSearch(false)
        }
      }
    } catch {}
  }

  async function analyzeVibe(item: ReferenceItem, force = false) {
    analyzing = true
    try {
      const res = await fetch("/api/vision/analyze", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: item.id,
          imageUrl: item.imageUrl,
          model: selectedVisionModel || undefined,
          force,
        }),
      })
      const data = (await res.json()) as {
        ok?: boolean
        meta?: SynaestheticMeta
        status?: VisionStatus
        error?: string
      }
      if (data.status) visionStatus = data.status
      if (res.ok && data.ok && data.meta) {
        const updated = {
          ...item,
          meta: data.meta,
          tags: [...new Set([...item.tags, ...data.meta.tags])],
        }
        if (inspected?.id === item.id) inspected = updated
        items = items.map((r) => (r.id === item.id ? updated : r))
        board = {
          ...board,
          items: board.items.map((p) => (p.id === item.id ? { ...p, meta: data.meta } : p)),
        }
        showToast("Generated synaesthetic metadata")
      } else {
        showToast(data.error ?? "Vision analysis failed")
      }
    } finally {
      analyzing = false
    }
  }

  async function startVisionBatch(limit = 5) {
    const res = await fetch("/api/vision/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit, model: selectedVisionModel || undefined }),
    })
    const data = (await res.json()) as { ok?: boolean; status?: VisionStatus }
    if (data.status) visionStatus = data.status
    if (!batchPollTimer) {
      batchPollTimer = setInterval(() => {
        void refreshVisionStatus()
      }, 2500)
    }
    showToast(`Analyzing up to ${limit} images sequentially`)
  }

  async function stopVisionBatch() {
    const res = await fetch("/api/vision/stop", { method: "POST" })
    const data = (await res.json()) as { status?: VisionStatus }
    if (data.status) visionStatus = data.status
    showToast("Stopping batch after current image")
  }

  async function unloadVision() {
    const res = await fetch("/api/vision/unload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    const data = (await res.json()) as { status?: VisionStatus }
    if (data.status) visionStatus = data.status
    showToast("Unloaded Ollama model from RAM")
  }

  onMount(() => {
    const urlParams = new URLSearchParams(window.location.search)
    const pal = urlParams.get("palette")
    if (pal) {
      const parsed = parseIncomingPalette(pal)
      if (parsed.length > 0) paletteFilter = parsed
    }
    const qParam = urlParams.get("q")
    if (qParam) query = qParam

    void refreshStatus()
    void refreshVisionStatus()
    void refreshBoardsAndGuides()
    void runSearch(false)

    return () => {
      if (batchPollTimer) clearInterval(batchPollTimer)
    }
  })
</script>

<svelte:window
  onpaste={onPaste}
  onkeydown={(e) => {
    if (e.key === "Escape") {
      inspected = null
      boardOpen = false
      urlModalOpen = false
    }
  }}
/>

<div
  class="mood-shell"
  role="application"
  ondragover={(e) => {
    e.preventDefault()
    draggingFile = true
  }}
  ondragleave={(e) => {
    if (e.currentTarget === e.target) draggingFile = false
  }}
  ondrop={(e) => {
    e.preventDefault()
    draggingFile = false
    if (e.dataTransfer?.files?.length) void uploadFiles(e.dataTransfer.files)
  }}
>
  <SearchHeader
    {query}
    {source}
    {paletteFilter}
    {similarTarget}
    {indexStatus}
    {visionStatus}
    {selectedVisionModel}
    {syncing}
    {semanticBusy}
    boardCount={board.items.length}
    {hubConnected}
    onQueryChange={(q) => (query = q)}
    onSubmitSearch={() => runSearch(false)}
    onSourceChange={(s) => {
      source = s
      void runSearch(false)
    }}
    onAddColorFilter={(hex) => {
      if (!paletteFilter.includes(hex)) {
        paletteFilter = [...paletteFilter, hex]
        void runSearch(false)
      }
    }}
    onRemoveColorFilter={(hex) => {
      paletteFilter = paletteFilter.filter((h) => h !== hex)
      void runSearch(false)
    }}
    onClearSimilar={() => {
      similarTarget = null
      void runSearch(false)
    }}
    onSyncIndex={syncLocalIndex}
    onRunSemantic={runSemanticPass}
    onSelectVisionModel={(m) => (selectedVisionModel = m)}
    onStartVisionBatch={startVisionBatch}
    onStopVisionBatch={stopVisionBatch}
    onUnloadVision={unloadVision}
    onRefreshVision={refreshVisionStatus}
    onAddUrl={() => (urlModalOpen = true)}
    onUploadClick={() => fileInputEl?.click()}
    onOpenBoard={() => {
      boardOpen = true
      void refreshBoardsAndGuides()
    }}
  />

  {#if warnings.length > 0}
    <div class="warn-banner">{warnings.join(" · ")}</div>
  {/if}

  <MasonryGrid
    {items}
    {pinnedIds}
    {loading}
    hasMore={items.length < total}
    onInspect={openInspector}
    onFindSimilar={(item) => {
      similarTarget = item
      source = "local"
      void runSearch(false)
    }}
    onTogglePin={togglePin}
    onSendToPalette={(item) => sendToTurtlePalette(item.palette)}
    onLoadMore={() => runSearch(true)}
  />

  <input
    bind:this={fileInputEl}
    type="file"
    accept="image/*"
    multiple
    hidden
    onchange={(e) => {
      if (e.currentTarget.files?.length) void uploadFiles(e.currentTarget.files)
      e.currentTarget.value = ""
    }}
  />

  {#if inspected}
    <InspectorModal
      item={inspected}
      similarItems={similarNearby}
      pinned={pinnedIds.has(inspected.id)}
      {extracting}
      {analyzing}
      onExtractPalette={extractPaletteForItem}
      onAnalyzeVibe={analyzeVibe}
      onSearchTerm={(term) => {
        query = term
        similarTarget = null
        inspected = null
        source = "local"
        void runSearch(false)
      }}
      onTogglePin={togglePin}
      onFindSimilar={(item) => {
        similarTarget = item
        source = "local"
        void runSearch(false)
      }}
      onInspect={openInspector}
      onSearchByPalette={(pal) => {
        paletteFilter = pal
        similarTarget = null
        inspected = null
        source = "local"
        void runSearch(false)
      }}
      onSendToPalette={sendToTurtlePalette}
      onCopy={copyText}
      onClose={() => (inspected = null)}
    />
  {/if}

  {#if boardOpen}
    <BoardDrawer
      {board}
      {savedBoards}
      {styleGuides}
      {hubConnected}
      {saving}
      onUpdateBoard={(patch) => (board = { ...board, ...patch, updatedAt: new Date().toISOString() })}
      onUpdateItemNote={(id, note) =>
        (board = {
          ...board,
          items: board.items.map((i) => (i.id === id ? { ...i, note } : i)),
        })}
      onRemoveItem={(id) => {
        const nextItems = board.items.filter((i) => i.id !== id)
        board = {
          ...board,
          items: nextItems,
          boardPalette: synthesizeBoardPalette(nextItems.map((i) => i.palette), 5),
        }
      }}
      onInspectItem={(item) => {
        boardOpen = false
        void openInspector(item)
      }}
      onSendPalette={sendToTurtlePalette}
      onSearchByPalette={(pal) => {
        paletteFilter = pal
        similarTarget = null
        boardOpen = false
        source = "local"
        void runSearch(false)
      }}
      onSave={() => saveBoard(false)}
      onSaveNew={() => saveBoard(true)}
      onLoadBoard={(doc) => {
        board = doc
        boardOpen = false
        showToast(`Loaded "${doc.name}"`)
      }}
      onDeleteBoard={deleteBoard}
      onClose={() => (boardOpen = false)}
    />
  {/if}

  {#if urlModalOpen}
    <div
      class="modal-backdrop"
      role="presentation"
      onclick={(e) => {
        if (e.target === e.currentTarget) urlModalOpen = false
      }}
    >
      <form
        class="url-modal"
        onsubmit={(e) => {
          e.preventDefault()
          void importImageUrl()
        }}
      >
        <h3>Import Image URL</h3>
        <input bind:value={urlDraft} placeholder="https://..." />
        <div class="url-actions">
          <button type="button" class="cancel-btn" onclick={() => (urlModalOpen = false)}>Cancel</button>
          <button type="submit" class="ok-btn">Import</button>
        </div>
      </form>
    </div>
  {/if}

  {#if draggingFile}
    <div class="drop-overlay">Drop reference images to index & extract OKLCH palette</div>
  {/if}

  {#if toast}
    <div class="toast" role="status">{toast}</div>
  {/if}
</div>

<style>
  .mood-shell {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    position: relative;
  }

  .warn-banner {
    background: rgba(245, 158, 11, 0.14);
    border-bottom: 1px solid rgba(245, 158, 11, 0.3);
    color: #fde68a;
    padding: 0.35rem 1rem;
    font-family: var(--font-mono);
    font-size: 0.74rem;
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: rgba(6, 7, 9, 0.65);
    display: grid;
    place-items: center;
    padding: 1rem;
  }

  .url-modal {
    width: min(440px, 100%);
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .url-modal h3 {
    margin: 0;
    font-size: 0.95rem;
  }

  .url-modal input {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.5rem 0.7rem;
    font-family: var(--font-mono);
    font-size: 0.82rem;
  }

  .url-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  .cancel-btn {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.4rem 0.8rem;
    font-size: 0.8rem;
  }

  .ok-btn {
    background: var(--fg);
    color: var(--bg);
    border: none;
    border-radius: 8px;
    padding: 0.4rem 0.85rem;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .drop-overlay {
    position: fixed;
    inset: 1rem;
    z-index: 55;
    border: 2px dashed var(--fg);
    border-radius: 16px;
    background: rgba(11, 12, 14, 0.86);
    display: grid;
    place-items: center;
    font-size: 1.05rem;
    font-weight: 700;
    pointer-events: none;
  }

  .toast {
    position: fixed;
    bottom: 1.25rem;
    left: 50%;
    transform: translateX(-50%);
    z-index: 60;
    background: var(--fg);
    color: var(--bg);
    padding: 0.48rem 0.95rem;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 700;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
  }
</style>
