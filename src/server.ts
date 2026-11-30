import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, extname, join } from "node:path"
import { normalizeHex } from "./lib/color-signature"
import { ArenaAdapter } from "./lib/sources/arena"
import { SameEnergyAdapter } from "./lib/sources/same-energy"
import type { VisualSourceAdapter } from "./lib/sources/types"
import { MoodboardStore } from "./lib/trellis-store"
import type { MoodboardDoc, ReferenceItem, ReferenceSource, VisionStatus } from "./lib/types"
import { imageFileToJpegBase64, readAvailableMemMb, VisionAnalyzer } from "./lib/vision-analyzer"
import { VisualIndex } from "./lib/visual-index"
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
  distRoot?: string
  uploadsRoot?: string
  port?: number
}

export function createRequestHandler(deps: ServerDeps = {}) {
  const index = deps.index ?? new VisualIndex()
  const store = deps.store ?? new MoodboardStore()
  const vision = deps.vision ?? new VisionAnalyzer()
  const adapters = deps.adapters ?? [new ArenaAdapter(), new SameEnergyAdapter()]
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
    return {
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

      // Local + upload + URL indexed items
      if (source === "all" || source === "local" || source === "upload" || source === "url") {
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
        source === "arena" || source === "same-energy" || source === "external" || (source === "all" && q.trim().length >= 2)
      if (wantsExternal && q.trim()) {
        const selected = adapters.filter(
          (a) => source === "all" || source === "external" || a.id === source,
        )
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
        try {
          const fetchHeaders: Record<string, string> = {}
          if (body.pageUrl && /^https?:\/\//i.test(body.pageUrl)) {
            fetchHeaders.referer = body.pageUrl
          }
          const res = await fetch(rawUrl, { headers: fetchHeaders, signal: AbortSignal.timeout(8000) })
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
      let body: { id?: string; imageUrl?: string; model?: string; force?: boolean }
      try {
        body = (await req.json()) as { id?: string; imageUrl?: string; model?: string; force?: boolean }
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
      let model: string | undefined
      try {
        const body = (await req.json()) as { limit?: number; model?: string }
        if (typeof body?.limit === "number") limit = Math.min(20, Math.max(1, Math.round(body.limit)))
        if (typeof body?.model === "string" && body.model.trim()) model = body.model.trim()
      } catch {}

      const rows = index.listUnanalyzedRows(limit)
      batchRunning = true
      batchCancel = false
      batchDone = 0
      batchTotal = rows.length
      visionLastError = null

      void (async () => {
        try {
          for (const row of rows) {
            if (batchCancel) break
            const img = await resolveImageBase64(row.id)
            if (!img) {
              batchDone++
              continue
            }
            const meta = await vision.analyzeBase64({
              imageBase64: img.base64,
              model,
              paletteHint: img.palette,
            })
            index.setMeta(row.id, meta)
            batchDone++
          }
        } catch (err) {
          visionLastError = err instanceof Error ? err.message : "batch paused"
        } finally {
          batchRunning = false
        }
      })()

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
