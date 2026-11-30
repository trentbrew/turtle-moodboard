import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, extname, join } from "node:path"
import { normalizeHex, synthesizeBoardPalette } from "./lib/color-signature"
import { ArenaAdapter } from "./lib/sources/arena"
import { parsePinterestBoardUrl, PinterestAdapter } from "./lib/sources/pinterest"
import { SameEnergyAdapter } from "./lib/sources/same-energy"
import type { VisualSourceAdapter } from "./lib/sources/types"
import { MoodboardStore, normalizeBoardId, slugifyMoodboardId } from "./lib/trellis-store"
import type { MoodboardDoc, PinnedReference, ReferenceItem, ReferenceSource, VisionProviderId, VisionStatus } from "./lib/types"
import { ingestVideo } from "./lib/video-ingest"
import { buildContactSheetBase64, imageFileToJpegBase64, readAvailableMemMb, VisionAnalyzer } from "./lib/vision-analyzer"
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
  fetchImpl?: typeof fetch
  distRoot?: string
  uploadsRoot?: string
  port?: number
}

export function createRequestHandler(deps: ServerDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch
  const index = deps.index ?? new VisualIndex()
  const store = deps.store ?? new MoodboardStore()
  const vision = deps.vision ?? new VisionAnalyzer()
  const pinterest = deps.pinterest ?? new PinterestAdapter(fetchImpl)
  const adapters = deps.adapters ?? [new ArenaAdapter(fetchImpl), new SameEnergyAdapter(fetchImpl), pinterest]
  const distRoot = deps.distRoot ?? distDir()
  const uploadRoot = deps.uploadsRoot ?? uploadsDir()
  const serverPort = deps.port ?? port

  let batchRunning = false
  let batchCancel = false
  let batchDone = 0
  let batchTotal = 0
  let visionLastError: string | null = null

  async function buildVisionStatus(): Promise<VisionStatus> {
    const ollama = await vision.inspectOllama()
    const { providers, defaultProvider } = vision.listProviders(ollama.reachable)
    return {
      provider: defaultProvider,
      providers,
      ollamaReachable: ollama.reachable,
      availableMemMb: readAvailableMemMb(),
      models: ollama.models,
      selectedModel: ollama.selectedModel,
      loadedModels: ollama.loadedModels,
      analyzedCount: index.getAnalyzedCount(),
      batchRunning,
      batchDone,
      batchTotal,
      lastError: visionLastError,
    }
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

    if (opts.analyze) {
      try {
        const img = await resolveImageBase64(finalItem.id)
        if (img) {
          const meta = await vision.analyzeBase64({
            imageBase64: img.base64,
            provider: opts.provider,
            model: opts.model,
            paletteHint: img.palette,
          })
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

    return {
      ok: true,
      item: finalItem,
      palette: finalItem.palette,
      meta: finalItem.meta,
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

  async function runVisionBatchRows(
    rows: IndexedImageRow[],
    model?: string,
    targetBoardId?: string,
    provider?: VisionProviderId,
  ): Promise<void> {
    if (rows.length === 0 || batchRunning) return
    batchRunning = true
    batchCancel = false
    batchDone = 0
    batchTotal = rows.length
    visionLastError = null

    try {
      const activeProvider = await vision.resolveProvider(provider)
      let storeChain = Promise.resolve()
      const persistMeta = (rowId: string, meta: Awaited<ReturnType<typeof vision.analyzeBase64>>) => {
        index.setMeta(rowId, meta)
        const updatedRow = index.getById(rowId)
        storeChain = storeChain.then(async () => {
          if (updatedRow) {
            await store.upsertVisualReference(index.rowToReferenceItem(updatedRow))
          }
          await store.updateItemMetaOnBoards(rowId, meta, targetBoardId)
        })
        return storeChain
      }

      if (activeProvider === "agy") {
        const chunkSize = 8
        const chunks: IndexedImageRow[][] = []
        for (let i = 0; i < rows.length; i += chunkSize) {
          chunks.push(rows.slice(i, i + chunkSize))
        }
        let chunkIdx = 0
        const concurrency = Math.min(3, chunks.length)
        const workers = Array.from({ length: concurrency }, async () => {
          while (chunkIdx < chunks.length && !batchCancel) {
            const chunk = chunks[chunkIdx++]!
            try {
              const inputs = chunk.map((row) => ({
                id: row.id,
                filePath: row.thumb_path && existsSync(row.thumb_path) ? row.thumb_path : row.path_or_url,
                paletteHint: JSON.parse(row.palette_json) as string[],
              }))
              const results = await vision.analyzeAgyBatch(inputs, model)
              for (const row of chunk) {
                const meta = results.get(row.id)
                if (meta) {
                  await persistMeta(row.id, meta)
                }
              }
            } catch (err) {
              visionLastError = err instanceof Error ? err.message : "agy batch failed"
            } finally {
              batchDone += chunk.length
            }
          }
        })
        await Promise.all(workers)
      } else {
        const concurrency = activeProvider === "ollama" ? 1 : Math.min(6, rows.length)
        let cursor = 0

        const workers = Array.from({ length: concurrency }, async () => {
          while (cursor < rows.length && !batchCancel) {
            const row = rows[cursor++]!
            try {
              const img = await resolveImageBase64(row.id)
              if (!img) {
                batchDone++
                continue
              }
              const meta = await vision.analyzeBase64({
                imageBase64: img.base64,
                provider: activeProvider,
                model,
                paletteHint: img.palette,
              })
              await persistMeta(row.id, meta)
            } catch (err) {
              visionLastError = err instanceof Error ? err.message : "batch item failed"
              if (activeProvider === "ollama") throw err
            } finally {
              batchDone++
            }
          }
        })
        await Promise.all(workers)
      }

      if (targetBoardId && !batchCancel) {
        try {
          await curateBoardDoc(targetBoardId, { provider: activeProvider, model, applyDirection: true })
        } catch (err) {
          visionLastError = err instanceof Error ? err.message : "board curation failed"
        }
      }
    } catch (err) {
      visionLastError = err instanceof Error ? err.message : "batch paused"
    } finally {
      batchRunning = false
    }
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

    // Automatic vision metadata generation on ingest (unless explicitly disabled)
    let visionStarted = false
    let visionSkippedReason: string | undefined
    const shouldAnalyze = opts.analyze !== false
    if (shouldAnalyze && indexedItems.length > 0) {
      const unanalyzed = indexedItems
        .map((e) => index.getById(e.item.id))
        .filter((r): r is IndexedImageRow => Boolean(r && !r.meta_json))

      const checkReady = async (providerId: VisionProviderId) => {
        if (providerId === "ollama") {
          const ollama = await vision.inspectOllama()
          if (!ollama.reachable) return { ready: false, reason: "Ollama not reachable" }
          if (!opts.model && !ollama.selectedModel) return { ready: false, reason: "no vision-capable Ollama model available" }
          return { ready: true }
        }
        const providerInfo = vision.listProviders(false).providers.find((p) => p.id === providerId)
        return providerInfo?.available
          ? { ready: true }
          : { ready: false, reason: `${providerId} API key not configured` }
      }

      if (unanalyzed.length === 0) {
        visionSkippedReason = "all pins already analyzed"
        if (!saved.doc.critique) {
          const activeProvider = await vision.resolveProvider(opts.provider)
          const statusCheck = await checkReady(activeProvider)
          if (statusCheck.ready) {
            if (opts.waitForVision) {
              const curated = await curateBoardDoc(saved.doc.id, {
                board: saved.doc,
                provider: activeProvider,
                model: opts.model,
                applyDirection: true,
              })
              saved.doc = curated.doc
            } else {
              void curateBoardDoc(saved.doc.id, {
                board: saved.doc,
                provider: activeProvider,
                model: opts.model,
                applyDirection: true,
              }).catch(() => {})
            }
          }
        }
      } else if (batchRunning) {
        visionSkippedReason = "another vision batch is already running"
      } else {
        const activeProvider = await vision.resolveProvider(opts.provider)
        const statusCheck = await checkReady(activeProvider)
        if (!statusCheck.ready) {
          visionSkippedReason = statusCheck.reason
        } else {
          visionStarted = true
          if (opts.waitForVision) {
            await runVisionBatchRows(unanalyzed, opts.model, saved.doc.id, activeProvider)
            const refreshed = (await store.listBoards()).docs.find((d) => d.id === saved.doc.id)
            if (refreshed) saved.doc = refreshed
          } else {
            void runVisionBatchRows(unanalyzed, opts.model, saved.doc.id, activeProvider)
          }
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
      visionSkippedReason,
      visionStatus: await buildVisionStatus(),
    }
  }

  return async function handleRequest(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }
    return withCors(await routeRequest(req))
  }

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
      const result = await index.indexSemanticBatch(limit)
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
        if (q.trim() && index.getStatus().semanticEmbeddings > 0) {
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
                analyze: body.analyze ?? true,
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
              analyze: Boolean(body.analyze),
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
        const analyze = form.get("analyze") === "true" || form.get("analyze") === "1"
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
            analyze: body.analyze ?? true,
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
        const curated = await curateBoardDoc(id, {
          board: body.board,
          provider: body.provider,
          model: body.model,
          applyDirection: body.applyDirection ?? true,
        })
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
        const res = await ingestVideo({
          url: body.url,
          filePath: body.filePath,
          outDir: body.outDir,
          frames: body.frames,
          analyze: Boolean(body.analyze),
          provider: body.provider,
          model: body.model,
          boardId: body.boardId,
          index,
          store,
          vision,
        })
        return Response.json({ ok: true, ...res })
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
        const gridBase64 = await imageFileToJpegBase64(row.grid_path, 640)
        if (!gridBase64) return Response.json({ ok: false, error: "missing grid image" }, { status: 404 })
        const video = index.rowToVideoReference(row)
        const meta = await vision.analyzeVideoGrid({
          gridBase64,
          title: video.title,
          channel: video.channel,
          durationSec: video.durationSec,
          colorScript: video.colorScript,
          transcriptExcerpt: video.transcriptExcerpt,
          provider: body.provider,
          model: body.model,
        })
        index.setVideoMeta(id, meta)
        const updated = index.getVideoById(id)!
        await store.upsertVideoReference(updated)
        return Response.json({ ok: true, video: updated, meta, status: await buildVisionStatus() })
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
        const meta = await vision.analyzeBase64({
          imageBase64: img.base64,
          provider: body.provider,
          model: body.model,
          paletteHint: img.palette,
        })
        if (body.id) index.setMeta(body.id, meta)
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
      if (batchRunning) {
        return Response.json({ ok: true, alreadyRunning: true, status: await buildVisionStatus() })
      }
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

      const rows = index.listUnanalyzedRows(limit, source)
      if (wait) {
        await runVisionBatchRows(rows, model, undefined, provider)
        return Response.json({ ok: true, completed: batchDone, status: await buildVisionStatus() })
      }
      void runVisionBatchRows(rows, model, undefined, provider)

      return Response.json({ ok: true, started: rows.length, status: await buildVisionStatus() })
    }

    if (url.pathname === "/api/vision/stop" && req.method === "POST") {
      batchCancel = true
      return Response.json({ ok: true, status: await buildVisionStatus() })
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
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: createRequestHandler({ index }),
  })

  console.log(`turtle-moodboard server on http://127.0.0.1:${server.port}`)

  // Kick off incremental background indexing of local graphd images if index is empty
  if (index.getStatus().indexedImages === 0) {
    void index.syncFromGraphd(300)
  }

  const shutdown = () => {
    server.stop()
    index.close()
    process.exit(0)
  }

  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
