import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, extname, join } from "node:path"
import { normalizeHex, synthesizeBoardPalette } from "./lib/color-signature"
import { EMBED_KEY_ENV, embedPending, GEMINI_EMBED_DIM, GeminiEmbedder } from "./lib/gemini-embed"
import { ArenaAdapter } from "./lib/sources/arena"
import { parsePinterestBoardUrl, PinterestAdapter } from "./lib/sources/pinterest"
import { SameEnergyAdapter } from "./lib/sources/same-energy"
import type { VisualSourceAdapter } from "./lib/sources/types"
import { MoodboardStore, normalizeBoardId, slugifyMoodboardId } from "./lib/trellis-store"
import type { MoodboardDoc, PinnedReference, ReferenceItem, ReferenceSource, VisionProviderId, VisionStatus } from "./lib/types"
import { ingestVideo } from "./lib/video-ingest"
import { buildContactSheetBase64, imageFileToJpegBase64, readAvailableMemMb, VisionAnalyzer } from "./lib/vision-analyzer"
import { MAX_META_ATTEMPTS, VisionQueue } from "./lib/vision-queue"
import { type IndexedImageRow, VisualIndex } from "./lib/visual-index"
import {
  API_VERSION,
  DEFAULT_PORT,
  distDir,
  packageRoot,
  serverPidFile,
  stateDir,
  uploadsDir,
} from "./paths"

const port = Number(process.env.TURTLE_MOODBOARD_PORT ?? DEFAULT_PORT)

// Each agy spawn opens the OS keyring. Concurrent spawns can trip agy's
// one-hour keyring-timeout fallback, which forces a headless re-auth, so
// serialize by default and allow opt-in parallelism.
const agyBatchConcurrency = Math.max(
  1,
  Number.parseInt(process.env.TURTLE_MOODBOARD_AGY_CONCURRENCY ?? "1", 10) || 1,
)

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".json": "application/json; charset=utf-8",
}

function contentType(path: string): string {
  const idx = path.lastIndexOf(".")
  const ext = idx >= 0 ? path.slice(idx).toLowerCase() : ""
  return MIME[ext] ?? "application/octet-stream"
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v)
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

async function serveStatic(distRoot: string, pathname: string): Promise<Response | null> {
  const safe = pathname === "/" ? "/index.html" : pathname
  if (safe.includes("..")) return new Response("bad path", { status: 400 })
  const filePath = join(distRoot, safe)
  if (!existsSync(filePath)) return null
  return new Response(Bun.file(filePath), {
    headers: { "content-type": contentType(safe) },
  })
}

export interface ServerDeps {
  index?: VisualIndex
  store?: MoodboardStore
  vision?: VisionAnalyzer
  adapters?: VisualSourceAdapter[]
  pinterest?: PinterestAdapter
  /** Gemini embeddings for text search. Defaults to the key in the environment, if any. */
  embedder?: GeminiEmbedder | null
  fetchImpl?: typeof fetch
  distRoot?: string
  uploadsRoot?: string
  port?: number
  /**
   * Run the background vision queue (analyze every ingested image, critique finished boards).
   * Off by default so tests never call a real provider; the server entry point turns it on.
   */
  autoVision?: boolean
}

/** Read an optional tri-state `analyze` flag: true = analyze inline, false = opt out, undefined = queue. */
function parseAnalyzeFlag(value: unknown): boolean | undefined {
  if (value === true || value === "true" || value === "1") return true
  if (value === false || value === "false" || value === "0") return false
  return undefined
}

export function createRequestHandler(deps: ServerDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch
  const index = deps.index ?? new VisualIndex()
  const store = deps.store ?? new MoodboardStore()
  const vision = deps.vision ?? new VisionAnalyzer()
  const embedder = deps.embedder !== undefined ? deps.embedder : GeminiEmbedder.fromEnv()
  const pinterest = deps.pinterest ?? new PinterestAdapter(fetchImpl)
  const adapters = deps.adapters ?? [new ArenaAdapter(fetchImpl), new SameEnergyAdapter(fetchImpl), pinterest]
  const distRoot = deps.distRoot ?? distDir()
  const uploadRoot = deps.uploadsRoot ?? uploadsDir()
  const serverPort = deps.port ?? port

  let visionLastError: string | null = null

  const queue = new VisionQueue({
    index,
    store,
    vision,
    // applyDirection left unset: a critique only fills an empty or placeholder direction, never a written one.
    curateBoard: (boardId, board, provider, model) => curateBoardDoc(boardId, { board, provider, model }),
    adoptItem: adoptPinnedItem,
    enabled: deps.autoVision ?? false,
    agyConcurrency: agyBatchConcurrency,
    log: (msg) => console.log(msg),
  })

  async function buildVisionStatus(): Promise<VisionStatus> {
    const ollama = await vision.inspectOllama()
    const { providers, defaultProvider } = vision.listProviders(ollama.reachable)
    const q = await queue.status()
    return {
      provider: defaultProvider,
      providers,
      ollamaReachable: ollama.reachable,
      availableMemMb: readAvailableMemMb(),
      models: ollama.models,
      selectedModel: ollama.selectedModel,
      loadedModels: ollama.loadedModels,
      analyzedCount: index.getAnalyzedCount(),
      batchRunning: q.running,
      batchDone: q.done,
      batchTotal: q.total,
      lastError: visionLastError ?? q.lastError,
      queue: q,
    }
  }

  /** Download and index a board pin that never reached the index (e.g. an Are.na result saved onto a board). */
  async function adoptPinnedItem(item: PinnedReference): Promise<boolean> {
    if (item.source === "local" || item.source === "video") return false
    const url = /^https?:\/\//i.test(item.imageUrl) ? item.imageUrl : null
    if (!url) return false
    const res = await fetchImpl(url, {
      headers: item.pageUrl && /^https?:\/\//i.test(item.pageUrl) ? { referer: item.pageUrl } : {},
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) return false
    await mkdir(uploadRoot, { recursive: true })
    const bytes = new Uint8Array(await res.arrayBuffer())
    const hash = createHash("sha256").update(url).digest("hex").slice(0, 16)
    const dest = join(uploadRoot, `ref-${hash}${extname(new URL(url).pathname) || ".jpg"}`)
    await writeFile(dest, bytes)
    const indexed = await index.indexLocalFile({
      id: item.id,
      source: item.source,
      filePath: dest,
      title: item.title,
      tags: item.tags,
      sourceUrl: item.sourceUrl ?? url,
      pageUrl: item.pageUrl,
    })
    return Boolean(indexed)
  }

  async function resolveImageBase64(id?: string, imageUrl?: string): Promise<{ base64: string; palette: string[] } | null> {
    if (id) {
      const row = index.getById(id)
      if (row) {
        const src = row.thumb_path && existsSync(row.thumb_path) ? row.thumb_path : row.path_or_url
        if (!/^https?:\/\//i.test(src) && existsSync(src)) {
          const base64 = await imageFileToJpegBase64(src)
          if (base64) {
            return { base64, palette: JSON.parse(row.palette_json) as string[] }
          }
        }
      }
    }
    if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
      const res = await fetch(imageUrl, { signal: AbortSignal.timeout(6000) })
      if (!res.ok) return null
      const bytes = new Uint8Array(await res.arrayBuffer())
      await mkdir(uploadRoot, { recursive: true })
      const tmp = join(uploadRoot, `vision-${createHash("sha256").update(imageUrl).digest("hex").slice(0, 12)}.img`)
      await writeFile(tmp, bytes)
      const base64 = await imageFileToJpegBase64(tmp)
      if (!base64) return null
      const palette = await index.extractPaletteFromPath(tmp)
      return { base64, palette }
    }
    return null
  }

  async function finalizeIngest(opts: {
    item: ReferenceItem
    analyze?: boolean
    provider?: VisionProviderId
    model?: string
    boardId?: string
    note?: string
  }) {
    let finalItem = opts.item
    let analysisError: string | undefined

    index.setMetaSkip(finalItem.id, opts.analyze === false)
    if (opts.analyze === true && !finalItem.meta) {
      // Inline on request; on failure the image stays queued and the background queue retries it.
      try {
        const meta = await queue.exclusive(async () => {
          const img = await resolveImageBase64(finalItem.id)
          if (!img) return null
          return vision.analyzeBase64({
            imageBase64: img.base64,
            provider: opts.provider,
            model: opts.model,
            paletteHint: img.palette,
          })
        })
        if (meta) {
          index.setMeta(finalItem.id, meta)
          finalItem = {
            ...finalItem,
            meta,
            tags: [...new Set([...finalItem.tags, ...meta.tags])],
          }
        }
      } catch (err) {
        analysisError = err instanceof Error ? err.message : "analysis failed"
      }
    }

    const graph = await store.upsertVisualReference(finalItem)
    let pinnedBoardId: string | undefined
    if (opts.boardId) {
      const board = await store.pinItemToBoard(opts.boardId, finalItem, opts.note ?? "")
      pinnedBoardId = board.id
    }

    const queued = !finalItem.meta && opts.analyze !== false
    if (queued || pinnedBoardId) queue.kick("ingest")

    return {
      ok: true,
      item: finalItem,
      palette: finalItem.palette,
      meta: finalItem.meta,
      queued,
      graphSynced: graph.synced,
      graphEntityId: graph.entityId,
      pinnedBoardId,
      analysisError,
    }
  }

  async function curateBoardDoc(
    boardId: string,
    opts: {
      board?: MoodboardDoc
      provider?: VisionProviderId
      model?: string
      applyDirection?: boolean
    } = {},
  ) {
    const normId = normalizeBoardId(boardId)
    const { docs } = await store.listBoards()
    const targetBoard = opts.board ? { ...opts.board, id: normId } : docs.find((d) => d.id === normId)
    if (!targetBoard) {
      throw new Error(`Board not found: ${normId}`)
    }

    const thumbPaths = targetBoard.items
      .map((item) => {
        const row = index.getById(item.id)
        if (row?.thumb_path && existsSync(row.thumb_path)) return row.thumb_path
        if (row?.path_or_url && !/^https?:\/\//i.test(row.path_or_url) && existsSync(row.path_or_url)) {
          return row.path_or_url
        }
        return null
      })
      .filter((p): p is string => Boolean(p))

    const contactSheetBase64 = await buildContactSheetBase64(thumbPaths)
    const critique = await vision.curateBoardWithFroggo({
      board: targetBoard,
      contactSheetBase64,
      provider: opts.provider,
      model: opts.model,
    })

    const shouldApplyDirection =
      opts.applyDirection !== false &&
      (!targetBoard.direction.trim() ||
        targetBoard.direction.startsWith("Imported from Pinterest") ||
        opts.applyDirection === true)

    const mergedTags = [...new Set([...targetBoard.tags, ...critique.tags])].slice(0, 16)
    const saved = await store.saveBoard({
      ...targetBoard,
      direction: shouldApplyDirection ? critique.direction : targetBoard.direction,
      tags: mergedTags,
      critique,
    })
    return { ...saved, critique }
  }

  async function importPinterestBoard(opts: {
    url: string
    boardId?: string
    boardName?: string
    analyze?: boolean
    provider?: VisionProviderId
    model?: string
    waitForVision?: boolean
    maxPins?: number
  }) {
    const boardData = await pinterest.fetchBoard(opts.url)
    const maxPins = Math.min(300, Math.max(1, opts.maxPins ?? 200))
    const pins = boardData.pins.slice(0, maxPins)
    await mkdir(uploadRoot, { recursive: true })

    const indexedItems: Array<{ item: ReferenceItem; note: string; author?: string }> = []
    const failures: Array<{ pinId: string; error: string }> = []
    const concurrency = 6
    let cursor = 0

    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, pins.length)) }, async () => {
      while (cursor < pins.length) {
        const pin = pins[cursor++]!
        try {
          const res = await fetchImpl(pin.imageUrl, {
            headers: { referer: boardData.board.url },
            signal: AbortSignal.timeout(12000),
          })
          if (!res.ok) {
            failures.push({ pinId: pin.id, error: `HTTP ${res.status}` })
            continue
          }
          const bytes = new Uint8Array(await res.arrayBuffer())
          const hash = createHash("sha256").update(pin.imageUrl).digest("hex").slice(0, 16)
          const ext = extname(new URL(pin.imageUrl).pathname) || ".jpg"
          const dest = join(uploadRoot, `pin-${hash}${ext}`)
          await writeFile(dest, bytes)

          const item = await index.indexLocalFile({
            id: `pinterest:${pin.id}`,
            source: "pinterest",
            filePath: dest,
            title: pin.title,
            tags: pin.tags,
            sourceUrl: pin.sourceLink || pin.imageUrl,
            pageUrl: pin.pinUrl,
          })
          if (!item) {
            failures.push({ pinId: pin.id, error: "could not decode image" })
            continue
          }
          const enriched: ReferenceItem = {
            ...item,
            author: pin.pinner,
          }
          const noteParts = [pin.description, pin.altText && pin.altText !== pin.description ? pin.altText : ""]
            .filter(Boolean)
          indexedItems.push({
            item: enriched,
            note: noteParts.join(" — "),
            author: pin.pinner,
          })
        } catch (err) {
          failures.push({
            pinId: pin.id,
            error: err instanceof Error ? err.message : "download failed",
          })
        }
      }
    })
    await Promise.all(workers)

    let graphSyncedCount = 0
    for (const entry of indexedItems) {
      const graph = await store.upsertVisualReference(entry.item)
      if (graph.synced) graphSyncedCount++
    }

    const boardId = opts.boardId?.trim()
      ? normalizeBoardId(opts.boardId)
      : slugifyMoodboardId(opts.boardName?.trim() || boardData.board.name)
    const { docs } = await store.listBoards()
    const existing = docs.find((b) => b.id === boardId)
    const nowIso = new Date().toISOString()

    const incomingPinned: PinnedReference[] = indexedItems.map(({ item, note }) => ({
      ...item,
      note,
      pinnedAt: nowIso,
    }))
    const incomingIds = new Set(incomingPinned.map((p) => p.id))
    const mergedPinned = [
      ...incomingPinned,
      ...(existing?.items ?? []).filter((p) => !incomingIds.has(p.id)),
    ]

    const boardName = opts.boardName?.trim() || existing?.name || boardData.board.name
    const direction =
      existing?.direction ||
      boardData.board.description ||
      `Imported from Pinterest (${boardData.board.url})`
    const boardTags = [
      ...new Set([
        ...(existing?.tags ?? []),
        "pinterest",
        boardData.board.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
      ].filter(Boolean)),
    ]

    const saved = await store.saveBoard({
      id: boardId,
      name: boardName,
      direction,
      tags: boardTags,
      linkedStyleGuideId: existing?.linkedStyleGuideId,
      items: mergedPinned,
      boardPalette: synthesizeBoardPalette(mergedPinned.map((i) => i.palette), 5),
      critique: existing?.critique,
      updatedAt: nowIso,
    })

    // Every imported pin is queued for metadata unless this import opted out with analyze: false.
    let visionStarted = false
    let visionQueued = 0
    let visionSkippedReason: string | undefined
    if (indexedItems.length > 0) {
      for (const { item } of indexedItems) index.setMetaSkip(item.id, opts.analyze === false)
      if (opts.analyze === false) {
        visionSkippedReason = "analysis disabled for this import"
      } else {
        const unanalyzed = indexedItems
          .map((e) => index.getById(e.item.id))
          .filter((r): r is IndexedImageRow => Boolean(r && !r.meta_json))
        visionQueued = unanalyzed.length
        if (opts.waitForVision) {
          const activeProvider = await vision.resolveProvider(opts.provider)
          const ready = await queue.providerReady(activeProvider, opts.model)
          if (!ready.ready) {
            visionSkippedReason = `${ready.reason}; pins stay queued`
          } else {
            visionStarted = true
            await queue.runRows(unanalyzed, { provider: activeProvider, model: opts.model })
            try {
              await queue.critiqueIfReady(saved.doc.id, { provider: activeProvider, model: opts.model })
            } catch (err) {
              visionLastError = err instanceof Error ? err.message : "board curation failed"
            }
            const refreshed = (await store.listBoards()).docs.find((d) => d.id === saved.doc.id)
            if (refreshed) saved.doc = refreshed
          }
        } else if (queue.enabled) {
          visionStarted = unanalyzed.length > 0 || queue.needsCritique(saved.doc)
          queue.kick("import")
        } else {
          visionSkippedReason = "background analysis is off; pins stay queued"
        }
      }
    }

    const finalItems = indexedItems.map(({ item }) => {
      const row = index.getById(item.id)
      return row ? { ...index.rowToReferenceItem(row), author: item.author } : item
    })

    return {
      ok: true,
      kind: "pinterest-board" as const,
      pinterestBoard: boardData.board,
      board: saved.doc,
      storageSource: saved.source,
      items: finalItems,
      downloaded: indexedItems.length,
      failed: failures.length,
      failures,
      boardPalette: saved.doc.boardPalette,
      graphSyncedCount,
      visionStarted,
      visionQueued,
      visionSkippedReason,
      visionStatus: await buildVisionStatus(),
    }
  }

  async function handleRequest(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }
    return withCors(await routeRequest(req))
  }
  return Object.assign(handleRequest, { queue })

  async function routeRequest(req: Request): Promise<Response> {
    const url = new URL(req.url)

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        port: serverPort,
        version: API_VERSION,
        root: packageRoot(),
      })
    }

    if (url.pathname === "/api/index/status" && req.method === "GET") {
      return Response.json({ ok: true, status: index.getStatus() }, { headers: { "cache-control": "no-store" } })
    }

    if (url.pathname === "/api/index/sync" && req.method === "POST") {
      let maxItems = 1200
      try {
        const body = (await req.json()) as { maxItems?: number }
        if (typeof body?.maxItems === "number" && body.maxItems > 0) maxItems = body.maxItems
      } catch {}
      const result = await index.syncFromGraphd(maxItems)
      return Response.json({ ok: true, ...result, status: index.getStatus() })
    }

    if (url.pathname === "/api/index/semantic" && req.method === "POST") {
      let limit = 64
      try {
        const body = (await req.json()) as { limit?: number }
        if (typeof body?.limit === "number" && body.limit > 0) limit = body.limit
      } catch {}
      // Gemini and OpenCLIP vectors are not comparable, so an index keeps to one of them.
      const dim = index.embeddingDim()
      const useGemini = dim === GEMINI_EMBED_DIM || (dim === 0 && embedder !== null)
      const result: { embedded: number; error?: string } = !useGemini
        ? await index.indexSemanticBatch(limit)
        : embedder
          ? await embedPending(index, embedder, { limit })
          : { embedded: 0, error: `Start the server with ${EMBED_KEY_ENV} to embed more images` }
      return Response.json({ ok: !result.error, ...result, status: index.getStatus() })
    }

    if (url.pathname === "/api/search" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? ""
      const similarTo = url.searchParams.get("similarTo") ?? undefined
      const source = (url.searchParams.get("source") ?? "local") as "all" | ReferenceSource | "external"
      const limit = Number(url.searchParams.get("limit") ?? 60)
      const offset = Number(url.searchParams.get("offset") ?? 0)
      const paletteRaw = url.searchParams.get("palette") ?? ""
      const palette = paletteRaw
        .split(/[\s,-]+/)
        .map(normalizeHex)
        .filter((h): h is string => h !== null)

      const items: ReferenceItem[] = []
      const warnings: string[] = []
      let total = 0

      // Local + upload + URL + ingested Pinterest + video keyframe items
      if (
        source === "all" ||
        source === "local" ||
        source === "upload" ||
        source === "url" ||
        source === "pinterest" ||
        source === "video"
      ) {
        let semanticVec: Float32Array | null = null
        const dim = q.trim() ? index.embeddingDim() : 0
        if (dim === GEMINI_EMBED_DIM) {
          // Without a key this stays a keyword search.
          semanticVec = (await embedder?.embedQuery(q.trim())) ?? null
        } else if (dim > 0) {
          const sem = await index.runSemanticWorker({ op: "embed_text", query: q.trim() })
          if (sem.ok && sem.vector) semanticVec = new Float32Array(sem.vector)
        }
        const localRes = index.search(
          {
            query: q,
            similarTo,
            palette,
            source: source === "all" ? "all" : source,
            limit,
            offset,
          },
          semanticVec,
        )
        items.push(...localRes.items)
        total = localRes.total
      }

      // External visual discovery (when explicitly requested or in `all` mode with a text query)
      const wantsExternal =
        source === "arena" ||
        source === "same-energy" ||
        (source === "pinterest" && Boolean(parsePinterestBoardUrl(q))) ||
        source === "external" ||
        (source === "all" && q.trim().length >= 2)
      if (wantsExternal && q.trim()) {
        const selected = adapters.filter((a) => {
          if (source === "pinterest") return a.id === "pinterest"
          if (source === "all" || source === "external") return a.id !== "pinterest" || Boolean(parsePinterestBoardUrl(q))
          return a.id === source
        })
        const results = await Promise.all(selected.map((a) => a.search(q, Math.min(24, limit))))
        for (const res of results) {
          items.push(...res.items)
          if (res.error) warnings.push(`${res.source}: ${res.error}`)
        }
        total += results.reduce((n, r) => n + r.items.length, 0)
      }

      return Response.json(
        { ok: true, total, items, warnings },
        { headers: { "cache-control": "no-store" } },
      )
    }

    if (url.pathname === "/api/thumb" && req.method === "GET") {
      const id = url.searchParams.get("id")
      if (!id) return new Response("missing id", { status: 400 })
      const row = index.getById(id)
      if (!row) return new Response("not found", { status: 404 })
      const target = row.thumb_path && existsSync(row.thumb_path) ? row.thumb_path : row.path_or_url
      if (/^https?:\/\//i.test(target)) return Response.redirect(target, 302)
      if (!existsSync(target)) return new Response("missing file", { status: 404 })
      return new Response(Bun.file(target), {
        headers: {
          "content-type": contentType(target),
          "cache-control": "public, max-age=86400",
        },
      })
    }

    if (url.pathname === "/api/raw" && req.method === "GET") {
      const id = url.searchParams.get("id")
      if (!id) return new Response("missing id", { status: 400 })
      const row = index.getById(id)
      if (!row) return new Response("not found", { status: 404 })
      if (/^https?:\/\//i.test(row.path_or_url)) return Response.redirect(row.path_or_url, 302)
      if (!existsSync(row.path_or_url)) return new Response("missing file", { status: 404 })
      return new Response(Bun.file(row.path_or_url), {
        headers: {
          "content-type": contentType(row.path_or_url),
          "cache-control": "public, max-age=3600",
        },
      })
    }

    if (url.pathname === "/api/uploads" && req.method === "POST") {
      const ctype = req.headers.get("content-type") ?? ""
      await mkdir(uploadRoot, { recursive: true })

      // Support JSON { url, title, pageUrl, analyze, model, boardId } OR multipart/form-data
      if (ctype.includes("application/json")) {
        let body: {
          url?: string
          title?: string
          pageUrl?: string
          analyze?: boolean
          provider?: VisionProviderId
          model?: string
          boardId?: string
          note?: string
        }
        try {
          body = (await req.json()) as typeof body
        } catch {
          return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
        }
        const rawUrl = (body.url ?? "").trim()
        if (!/^https?:\/\//i.test(rawUrl)) {
          return Response.json({ ok: false, error: "valid http(s) url required" }, { status: 400 })
        }
        if (parsePinterestBoardUrl(rawUrl)) {
          try {
            return Response.json(
              await importPinterestBoard({
                url: rawUrl,
                boardId: body.boardId,
                analyze: parseAnalyzeFlag(body.analyze),
                provider: body.provider,
                model: body.model,
              }),
            )
          } catch (err) {
            return Response.json(
              { ok: false, error: err instanceof Error ? err.message : "pinterest import failed" },
              { status: 502 },
            )
          }
        }
        try {
          const fetchHeaders: Record<string, string> = {}
          if (body.pageUrl && /^https?:\/\//i.test(body.pageUrl)) {
            fetchHeaders.referer = body.pageUrl
          }
          const res = await fetchImpl(rawUrl, { headers: fetchHeaders, signal: AbortSignal.timeout(8000) })
          if (!res.ok) return Response.json({ ok: false, error: `fetch failed (${res.status})` }, { status: 502 })
          const bytes = new Uint8Array(await res.arrayBuffer())
          const hash = createHash("sha256").update(rawUrl).digest("hex").slice(0, 16)
          const ext = extname(new URL(rawUrl).pathname) || ".jpg"
          const dest = join(uploadRoot, `${hash}${ext}`)
          await writeFile(dest, bytes)
          const item = await index.indexLocalFile({
            id: `url:${hash}`,
            source: "url",
            filePath: dest,
            title: body.title?.trim() || basename(new URL(rawUrl).pathname) || "Imported Image",
            sourceUrl: rawUrl,
            pageUrl: body.pageUrl?.trim() || undefined,
          })
          if (!item) return Response.json({ ok: false, error: "could not decode image" }, { status: 422 })
          return Response.json(
            await finalizeIngest({
              item,
              analyze: parseAnalyzeFlag(body.analyze),
              provider: body.provider,
              model: body.model,
              boardId: body.boardId,
              note: body.note,
            }),
          )
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : "download failed" },
            { status: 502 },
          )
        }
      }

      if (ctype.includes("multipart/form-data")) {
        const form = await req.formData()
        const file = form.get("file")
        if (!(file instanceof File)) {
          return Response.json({ ok: false, error: "file field required" }, { status: 400 })
        }
        const bytes = new Uint8Array(await file.arrayBuffer())
        const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
        const ext = extname(file.name) || ".png"
        const dest = join(uploadRoot, `${hash}${ext}`)
        await writeFile(dest, bytes)
        const sourceUrl = typeof form.get("sourceUrl") === "string" ? String(form.get("sourceUrl")).trim() : undefined
        const pageUrl = typeof form.get("pageUrl") === "string" ? String(form.get("pageUrl")).trim() : undefined
        const title =
          typeof form.get("title") === "string" && String(form.get("title")).trim()
            ? String(form.get("title")).trim()
            : file.name || `upload-${hash}`
        const analyze = parseAnalyzeFlag(form.get("analyze"))
        const model = typeof form.get("model") === "string" ? String(form.get("model")).trim() || undefined : undefined
        const boardId =
          typeof form.get("boardId") === "string" ? String(form.get("boardId")).trim() || undefined : undefined
        const note = typeof form.get("note") === "string" ? String(form.get("note")) : undefined

        const item = await index.indexLocalFile({
          id: `upload:${hash}`,
          source: "upload",
          filePath: dest,
          title,
          sourceUrl: sourceUrl || undefined,
          pageUrl: pageUrl || undefined,
        })
        if (!item) return Response.json({ ok: false, error: "unsupported image format" }, { status: 422 })
        return Response.json(await finalizeIngest({ item, analyze, model, boardId, note }))
      }

      return Response.json({ ok: false, error: "unsupported content-type" }, { status: 415 })
    }

    if (url.pathname === "/api/extract-palette" && req.method === "POST") {
      let body: { id?: string; imageUrl?: string }
      try {
        body = (await req.json()) as { id?: string; imageUrl?: string }
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      if (body.id) {
        const row = index.getById(body.id)
        if (row) {
          return Response.json({ ok: true, palette: JSON.parse(row.palette_json) as string[] })
        }
      }
      if (body.imageUrl && /^https?:\/\//i.test(body.imageUrl)) {
        try {
          const res = await fetch(body.imageUrl, { signal: AbortSignal.timeout(6000) })
          if (!res.ok) return Response.json({ ok: false, error: `fetch ${res.status}` }, { status: 502 })
          const bytes = new Uint8Array(await res.arrayBuffer())
          await mkdir(uploadRoot, { recursive: true })
          const tmpFile = join(uploadRoot, `tmp-${createHash("sha256").update(body.imageUrl).digest("hex").slice(0, 12)}.img`)
          await writeFile(tmpFile, bytes)
          const palette = await index.extractPaletteFromPath(tmpFile)
          return Response.json({ ok: true, palette })
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : "extract failed" },
            { status: 502 },
          )
        }
      }
      return Response.json({ ok: false, error: "id or imageUrl required" }, { status: 400 })
    }

    if (url.pathname === "/api/boards/import" && req.method === "POST") {
      let body: {
        url?: string
        boardId?: string
        boardName?: string
        analyze?: boolean
        provider?: VisionProviderId
        model?: string
        waitForVision?: boolean
        maxPins?: number
      }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      const rawUrl = (body.url ?? "").trim()
      if (!parsePinterestBoardUrl(rawUrl)) {
        return Response.json(
          { ok: false, error: "valid Pinterest board URL required (https://www.pinterest.com/<user>/<board>/)" },
          { status: 400 },
        )
      }
      try {
        return Response.json(
          await importPinterestBoard({
            url: rawUrl,
            boardId: body.boardId,
            boardName: body.boardName,
            analyze: parseAnalyzeFlag(body.analyze),
            provider: body.provider,
            model: body.model,
            waitForVision: body.waitForVision,
            maxPins: body.maxPins,
          }),
        )
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : "board import failed" },
          { status: 502 },
        )
      }
    }

    if (url.pathname.startsWith("/api/boards/") && url.pathname.endsWith("/curate") && req.method === "POST") {
      const id = decodeURIComponent(
        url.pathname.slice("/api/boards/".length, url.pathname.length - "/curate".length),
      )
      let body: {
        board?: MoodboardDoc
        provider?: VisionProviderId
        model?: string
        applyDirection?: boolean
      } = {}
      try {
        const text = await req.text()
        if (text.trim()) body = JSON.parse(text) as typeof body
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      try {
        const curated = await queue.exclusive(() =>
          curateBoardDoc(id, {
            board: body.board,
            provider: body.provider,
            model: body.model,
            applyDirection: body.applyDirection ?? true,
          }),
        )
        return Response.json({ ok: true, ...curated })
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : "curation failed" },
          { status: 502 },
        )
      }
    }

    if (url.pathname === "/api/boards" && req.method === "GET") {
      const result = await store.listBoards()
      return Response.json({ ok: true, ...result }, { headers: { "cache-control": "no-store" } })
    }

    if (url.pathname.startsWith("/api/boards/") && req.method === "PUT") {
      const id = decodeURIComponent(url.pathname.slice("/api/boards/".length))
      let body: MoodboardDoc
      try {
        body = (await req.json()) as MoodboardDoc
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      if (!body || !Array.isArray(body.items)) {
        return Response.json({ ok: false, error: "items array required" }, { status: 400 })
      }
      const saved = await store.saveBoard({ ...body, id })
      queue.kick("board-save")
      return Response.json({ ok: true, ...saved })
    }

    if (url.pathname.startsWith("/api/boards/") && req.method === "DELETE") {
      const id = decodeURIComponent(url.pathname.slice("/api/boards/".length))
      const deleted = await store.removeBoard(id)
      return Response.json(deleted)
    }

    if (url.pathname === "/api/videos/ingest" && req.method === "POST") {
      let body: {
        url?: string
        filePath?: string
        outDir?: string
        frames?: number
        analyze?: boolean
        provider?: VisionProviderId
        model?: string
        boardId?: string
      }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      if (!body?.url && !body?.filePath) {
        return Response.json({ ok: false, error: "url or filePath required" }, { status: 400 })
      }
      try {
        const analyze = parseAnalyzeFlag(body.analyze)
        // Analysis runs after extraction, through the queue's lock, so it never overlaps a queue chunk.
        const res = await ingestVideo({
          url: body.url,
          filePath: body.filePath,
          outDir: body.outDir,
          frames: body.frames,
          analyze: false,
          provider: body.provider,
          model: body.model,
          boardId: body.boardId,
          index,
          store,
          vision,
        })
        index.setVideoMetaSkip(res.video.id, analyze === false)
        let analysisError = res.analysisError
        if (analyze === true) {
          const ok = await queue.analyzeVideo(res.video.id, { provider: body.provider, model: body.model })
          if (!ok) analysisError = index.getVideoRow(res.video.id)?.meta_error ?? "video analysis failed"
          res.video = index.getVideoById(res.video.id) ?? res.video
        } else if (analyze === undefined) {
          queue.kick("video")
        }
        return Response.json({ ok: true, ...res, analysisError, queued: analyze === undefined })
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : "video ingest failed" },
          { status: 502 },
        )
      }
    }

    if (url.pathname === "/api/videos" && req.method === "GET") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 50)))
      return Response.json(
        { ok: true, videos: index.listVideos(limit) },
        { headers: { "cache-control": "no-store" } },
      )
    }

    if (url.pathname.startsWith("/api/videos/") && req.method === "GET") {
      const rest = url.pathname.slice("/api/videos/".length)
      if (rest.endsWith("/sheet")) {
        const id = decodeURIComponent(rest.slice(0, -"/sheet".length))
        const row = index.getVideoRow(id)
        if (!row || !existsSync(row.sheet_path)) return new Response("not found", { status: 404 })
        return new Response(Bun.file(row.sheet_path), {
          headers: { "content-type": contentType(row.sheet_path), "cache-control": "public, max-age=86400" },
        })
      }
      const id = decodeURIComponent(rest)
      const video = index.getVideoById(id)
      if (!video) return Response.json({ ok: false, error: "not found" }, { status: 404 })
      return Response.json({ ok: true, video }, { headers: { "cache-control": "no-store" } })
    }

    if (url.pathname.startsWith("/api/videos/") && url.pathname.endsWith("/analyze") && req.method === "POST") {
      const id = decodeURIComponent(url.pathname.slice("/api/videos/".length, -"/analyze".length))
      const row = index.getVideoRow(id)
      if (!row) return Response.json({ ok: false, error: "video not found" }, { status: 404 })
      let body: { provider?: VisionProviderId; model?: string } = {}
      try {
        body = (await req.json()) as typeof body
      } catch {}
      try {
        if (!existsSync(row.grid_path)) return Response.json({ ok: false, error: "missing grid image" }, { status: 404 })
        const ok = await queue.analyzeVideo(id, { provider: body.provider, model: body.model })
        if (!ok) throw new Error(index.getVideoRow(id)?.meta_error ?? "video analysis failed")
        const updated = index.getVideoById(id)!
        return Response.json({ ok: true, video: updated, meta: updated.meta, status: await buildVisionStatus() })
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : "video analysis failed" },
          { status: 502 },
        )
      }
    }

    if (url.pathname === "/api/styleguides" && req.method === "GET") {
      const styleguides = await store.listStyleGuides()
      return Response.json({ ok: true, styleguides }, { headers: { "cache-control": "no-store" } })
    }

    if (url.pathname === "/api/vision/status" && req.method === "GET") {
      return Response.json(
        { ok: true, status: await buildVisionStatus() },
        { headers: { "cache-control": "no-store" } },
      )
    }

    if (url.pathname === "/api/vision/analyze" && req.method === "POST") {
      let body: { id?: string; imageUrl?: string; provider?: VisionProviderId; model?: string; force?: boolean }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 })
      }
      if (body.id && !body.force) {
        const existing = index.getById(body.id)
        if (existing?.meta_json) {
          return Response.json({
            ok: true,
            meta: JSON.parse(existing.meta_json),
            cached: true,
            status: await buildVisionStatus(),
          })
        }
      }
      const img = await resolveImageBase64(body.id, body.imageUrl)
      if (!img) {
        return Response.json({ ok: false, error: "could not load image for analysis" }, { status: 400 })
      }
      try {
        visionLastError = null
        const meta = await queue.exclusive(() =>
          vision.analyzeBase64({
            imageBase64: img.base64,
            provider: body.provider,
            model: body.model,
            paletteHint: img.palette,
          }),
        )
        if (body.id) {
          index.setMeta(body.id, meta)
          queue.kick("analyze") // copies the new metadata onto boards that pin this image
        }
        return Response.json({ ok: true, meta, cached: false, status: await buildVisionStatus() })
      } catch (err) {
        visionLastError = err instanceof Error ? err.message : "analysis failed"
        return Response.json(
          { ok: false, error: visionLastError, status: await buildVisionStatus() },
          { status: 502 },
        )
      }
    }

    if (url.pathname === "/api/vision/batch" && req.method === "POST") {
      let limit = 5
      let provider: VisionProviderId | undefined
      let model: string | undefined
      let source: ReferenceSource | undefined
      let wait = false
      try {
        const body = (await req.json()) as {
          limit?: number
          provider?: VisionProviderId
          model?: string
          source?: ReferenceSource
          wait?: boolean
        }
        if (typeof body?.limit === "number") limit = Math.min(250, Math.max(1, Math.round(body.limit)))
        if (typeof body?.provider === "string") provider = body.provider
        if (typeof body?.model === "string" && body.model.trim()) model = body.model.trim()
        if (typeof body?.source === "string") source = body.source
        if (typeof body?.wait === "boolean") wait = body.wait
      } catch {}

      // A manual batch is an explicit request: it also lifts a stop and includes opted-out images.
      queue.resume()
      const rows = index.listUnanalyzedRows(limit, source)
      if (wait) {
        const res = await queue.runRows(rows, { provider, model })
        return Response.json({
          ok: true,
          completed: res.analyzed + res.failed,
          analyzed: res.analyzed,
          failed: res.failed,
          status: await buildVisionStatus(),
        })
      }
      void queue.runRows(rows, { provider, model }).catch((err) => {
        visionLastError = err instanceof Error ? err.message : "batch failed"
      })

      return Response.json({ ok: true, started: rows.length, status: await buildVisionStatus() })
    }

    if (url.pathname === "/api/vision/stop" && req.method === "POST") {
      queue.stop()
      return Response.json({ ok: true, status: await buildVisionStatus() })
    }

    if (url.pathname === "/api/vision/queue" && req.method === "GET") {
      return Response.json({ ok: true, queue: await queue.status() }, { headers: { "cache-control": "no-store" } })
    }

    if (url.pathname === "/api/vision/retry-failed" && req.method === "POST") {
      const reset = index.resetFailedMeta(MAX_META_ATTEMPTS)
      queue.resume()
      return Response.json({ ok: true, reset, queue: await queue.status() })
    }

    if (url.pathname === "/api/vision/unload" && req.method === "POST") {
      let model: string | undefined
      try {
        const body = (await req.json()) as { model?: string }
        if (typeof body?.model === "string" && body.model.trim()) model = body.model.trim()
      } catch {}
      const info = await vision.inspectOllama()
      const targets = model ? [model] : info.loadedModels
      await Promise.all(targets.map((m) => vision.unloadModel(m)))
      return Response.json({ ok: true, unloaded: targets, status: await buildVisionStatus() })
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 })
    }

    const staticRes = await serveStatic(distRoot, url.pathname)
    if (staticRes) return staticRes

    if (!url.pathname.includes(".")) {
      const indexRes = await serveStatic(distRoot, "/index.html")
      if (indexRes) return indexRes
    }

    return new Response("not found", { status: 404 })
  }
}

if (import.meta.main) {
  await mkdir(stateDir(), { recursive: true })
  await writeFile(serverPidFile(), String(process.pid), "utf8")

  const index = new VisualIndex()
  const handler = createRequestHandler({
    index,
    autoVision: process.env.TURTLE_MOODBOARD_AUTO_ANALYZE !== "0",
  })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: handler,
  })

  console.log(`turtle-moodboard server on http://127.0.0.1:${server.port}`)
  handler.queue.start()

  // Kick off incremental background indexing of local graphd images if index is empty
  if (index.getStatus().indexedImages === 0) {
    void index.syncFromGraphd(300)
  }

  const shutdown = () => {
    handler.queue.dispose()
    server.stop()
    index.close()
    process.exit(0)
  }

  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
