import { existsSync } from "node:fs"
import type { MoodboardStore } from "./trellis-store"
import type { MoodboardDoc, PinnedReference, SynaestheticMeta, VisionProviderId, VisionQueueStatus } from "./types"
import { imageFileToJpegBase64, type VisionAnalyzer } from "./vision-analyzer"
import type { IndexedImageRow, MetaQueueCounts, VisualIndex } from "./visual-index"

/**
 * Durable background queue for synaesthetic metadata and board critiques.
 *
 * The queue is the index itself: every image with no `meta_json` that is not opted out
 * (`meta_skip`) and is under the attempt cap is waiting. One drain loop works through it a
 * chunk at a time, so a restart loses nothing and ingest never has to decide whether a batch
 * is already running. Every vision call (background or on request) goes through one lock,
 * which keeps agy spawns serialized.
 */

export type { VisionQueueStatus }

export const MAX_META_ATTEMPTS = 5
const RETRY_BASE_MS = 60_000
const RETRY_CAP_MS = 6 * 60 * 60_000
const BREAKER_THRESHOLD = 3
const BREAKER_BASE_MS = 5 * 60_000
const BREAKER_CAP_MS = 60 * 60_000
const NOT_READY_RETRY_MS = 5 * 60_000
const MAX_CRITIQUE_ATTEMPTS = 3
const AGY_CHUNK = 8
const API_CONCURRENCY = 6

/** Delay before retry number `attempts + 1`: 1 min, 4 min, 16 min, 64 min, capped at 6 h. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 4 ** Math.max(0, attempts))
}

export interface VisionQueueOptions {
  index: VisualIndex
  store: MoodboardStore
  vision: VisionAnalyzer
  /** Runs a board critique and saves it (server's curateBoardDoc). */
  curateBoard: (boardId: string, board: MoodboardDoc, provider: VisionProviderId, model?: string) => Promise<unknown>
  /** Download and index a pinned item that is not in the index yet. Returns true when indexed. */
  adoptItem?: (item: PinnedReference) => Promise<boolean>
  /** When false, nothing runs in the background; explicit runs still work. */
  enabled?: boolean
  agyConcurrency?: number
  provider?: VisionProviderId
  model?: string
  now?: () => number
  log?: (msg: string) => void
}

interface RunOpts {
  provider?: VisionProviderId
  model?: string
}

export class VisionQueue {
  private readonly index: VisualIndex
  private readonly store: MoodboardStore
  private readonly vision: VisionAnalyzer
  private readonly opts: VisionQueueOptions
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private chain: Promise<unknown> = Promise.resolve()
  private draining: Promise<void> | null = null
  private rerun = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null

  private stopped = false
  private pausedUntil = 0
  private breakerTrips = 0
  private consecutiveFailures = 0
  private done = 0
  private total = 0
  private lastError: string | null = null
  private manualRuns = 0

  private pinnedLocalIds = new Set<string>()
  private boardsAwaitingCritique = 0
  private readonly critiqueFailures = new Map<string, number>()
  private readonly adoptFailures = new Set<string>()

  constructor(opts: VisionQueueOptions) {
    this.opts = opts
    this.index = opts.index
    this.store = opts.store
    this.vision = opts.vision
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => {})
  }

  get enabled(): boolean {
    return this.opts.enabled !== false
  }

  get running(): boolean {
    return this.draining !== null || this.manualRuns > 0
  }

  /** Start background work: drain now, then re-check every `heartbeatMs`. */
  start(heartbeatMs = 15 * 60_000): void {
    if (!this.enabled) return
    this.kick("start")
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => this.kick("heartbeat"), heartbeatMs)
      ;(this.heartbeat as { unref?: () => void }).unref?.()
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.timer = null
    this.heartbeat = null
  }

  /** Ask for a drain. Coalesces: a kick during a drain makes the drain loop once more. */
  kick(reason = "ingest"): void {
    if (!this.enabled || this.stopped) return
    if (this.draining) {
      this.rerun = true
      return
    }
    if (this.pausedUntil > this.now()) return
    this.draining = this.drainLoop(reason).finally(() => {
      this.draining = null
    })
  }

  /** Pause background work until `resume()` (or a manual batch). Queued items stay queued. */
  stop(): void {
    this.stopped = true
  }

  resume(): void {
    this.stopped = false
    this.pausedUntil = 0
    this.kick("resume")
  }

  /** Wait for the current background drain, if any. */
  async idle(): Promise<void> {
    while (this.draining) await this.draining
  }

  /** Run `fn` while holding the vision lock, so it never overlaps a queue chunk. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async status(): Promise<VisionQueueStatus> {
    const counts: MetaQueueCounts = this.index.getMetaQueueCounts(this.now(), MAX_META_ATTEMPTS, this.pinnedLocalIds)
    return {
      enabled: this.enabled,
      running: this.running,
      stopped: this.stopped,
      pausedUntil: this.pausedUntil > this.now() ? new Date(this.pausedUntil).toISOString() : null,
      done: this.done,
      total: this.total,
      pending: counts.pending,
      waitingRetry: counts.waitingRetry,
      failed: counts.failed,
      skipped: counts.skipped,
      boardsAwaitingCritique: this.boardsAwaitingCritique,
      lastError: this.lastError,
    }
  }

  /** Whether a provider can be called right now; `reason` says why not. */
  async providerReady(provider: VisionProviderId, model?: string): Promise<{ ready: boolean; reason?: string }> {
    if (provider === "ollama") {
      const ollama = await this.vision.inspectOllama()
      if (!ollama.reachable) return { ready: false, reason: "Ollama not reachable" }
      if (!model && !ollama.selectedModel) return { ready: false, reason: "no vision-capable Ollama model available" }
      return { ready: true }
    }
    const info = this.vision.listProviders(false).providers.find((p) => p.id === provider)
    if (info?.available) return { ready: true }
    return { ready: false, reason: provider === "agy" ? "agy CLI not found" : `${provider} API key not configured` }
  }

  /**
   * Analyze specific rows now (manual batch, `waitForVision` imports), chunk by chunk under the
   * lock. Ignores retry delays and opt-outs because the caller asked for these rows.
   */
  async runRows(rows: IndexedImageRow[], opts: RunOpts = {}): Promise<{ analyzed: number; failed: number }> {
    const provider = await this.vision.resolveProvider(opts.provider ?? this.opts.provider)
    let analyzed = 0
    let failed = 0
    this.manualRuns++
    if (!this.draining) {
      this.done = 0
      this.total = 0
    }
    this.total += rows.length
    try {
      for (const group of this.groupsFor(rows, provider)) {
        if (this.stopped) break
        const res = await this.exclusive(() => this.processGroup(group, provider, opts.model ?? this.opts.model))
        analyzed += res.analyzed
        failed += res.failed
        this.done += group.reduce((n, c) => n + c.length, 0)
      }
    } finally {
      this.manualRuns--
    }
    return { analyzed, failed }
  }

  /** Critique one board now if every pin is settled and the critique is missing or stale. */
  async critiqueIfReady(boardId: string, opts: RunOpts = {}): Promise<boolean> {
    const { docs } = await this.store.listBoards()
    const board = docs.find((d) => d.id === boardId)
    if (!board || !this.needsCritique(board)) return false
    const provider = await this.vision.resolveProvider(opts.provider ?? this.opts.provider)
    await this.exclusive(() => this.opts.curateBoard(board.id, board, provider, opts.model ?? this.opts.model))
    return true
  }

  // ---------------------------------------------------------------------------

  private async drainLoop(reason: string): Promise<void> {
    do {
      this.rerun = false
      try {
        await this.drainOnce(reason)
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
        this.log(`vision queue: ${this.lastError}`)
      }
      reason = "rerun"
    } while (this.rerun && !this.stopped && this.pausedUntil <= this.now())
    this.scheduleNextWake()
  }

  private async drainOnce(reason: string): Promise<void> {
    const provider = await this.vision.resolveProvider(this.opts.provider)
    const ready = await this.providerReady(provider, this.opts.model)
    if (!ready.ready) {
      this.lastError = ready.reason ?? "vision provider not ready"
      this.pausedUntil = this.now() + NOT_READY_RETRY_MS
      return
    }

    await this.reconcileBoards()

    const counts = this.index.getMetaQueueCounts(this.now(), MAX_META_ATTEMPTS, this.pinnedLocalIds)
    this.done = 0
    this.total = counts.pending - counts.waitingRetry
    if (this.total > 0) this.log(`vision queue: ${this.total} waiting (${reason}, provider ${provider})`)

    const seen = new Set<string>()
    while (!this.stopped && this.pausedUntil <= this.now()) {
      const rows = this.index.listQueuedRows({
        limit: this.groupSize(provider),
        now: this.now(),
        maxAttempts: MAX_META_ATTEMPTS,
        includeIds: this.pinnedLocalIds,
      })
      if (rows.length === 0) break
      if (rows.every((r) => seen.has(r.id))) {
        // Every row was already handled in this drain and is still listed: stop rather than spin.
        this.lastError = "vision queue made no progress; stopping this drain"
        break
      }
      for (const r of rows) seen.add(r.id)
      for (const group of this.groupsFor(rows, provider)) {
        if (this.stopped) break
        const res = await this.exclusive(() => this.processGroup(group, provider, this.opts.model))
        this.done += group.reduce((n, c) => n + c.length, 0)
        this.noteChunkResult(res.analyzed, res.failed)
        if (this.pausedUntil > this.now()) break
      }
    }

    if (!this.stopped && this.pausedUntil <= this.now()) await this.drainVideos(provider)
    if (!this.stopped && this.pausedUntil <= this.now()) await this.critiqueSweep(provider)
  }

  private chunkSize(provider: VisionProviderId): number {
    return provider === "agy" ? AGY_CHUNK : provider === "ollama" ? 1 : API_CONCURRENCY
  }

  /** agy chunks run `agyConcurrency` at a time (default 1, see server.ts); other providers one chunk at a time. */
  private groupSize(provider: VisionProviderId): number {
    const parallel = provider === "agy" ? Math.max(1, this.opts.agyConcurrency ?? 1) : 1
    return this.chunkSize(provider) * parallel
  }

  /** Split rows into groups (one lock hold each) of chunks (one provider call each). */
  private groupsFor(rows: IndexedImageRow[], provider: VisionProviderId): IndexedImageRow[][][] {
    const size = this.chunkSize(provider)
    const perGroup = this.groupSize(provider) / size
    const chunks: IndexedImageRow[][] = []
    for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size))
    const groups: IndexedImageRow[][][] = []
    for (let i = 0; i < chunks.length; i += perGroup) groups.push(chunks.slice(i, i + perGroup))
    return groups
  }

  /** Analyze a group of chunks in parallel, then persist results once. Call under the lock. */
  private async processGroup(
    chunks: IndexedImageRow[][],
    provider: VisionProviderId,
    model?: string,
  ): Promise<{ analyzed: number; failed: number }> {
    // A row listed before the lock may have been analyzed meanwhile (inline ingest, another run).
    const fresh = chunks
      .map((c) => c.map((r) => this.index.getById(r.id)).filter((r): r is IndexedImageRow => Boolean(r && !r.meta_json)))
      .filter((c) => c.length > 0)
    const results = await Promise.all(fresh.map((c) => this.analyzeChunk(c, provider, model)))
    const metas = new Map<string, SynaestheticMeta>()
    let failed = 0
    for (const r of results) {
      for (const [id, meta] of r.metas) metas.set(id, meta)
      failed += r.failed
    }
    await this.syncMetas(metas)
    return { analyzed: metas.size, failed }
  }

  /** Analyze one chunk with one provider call (agy) or one call per image; write results to the index. */
  private async analyzeChunk(
    rows: IndexedImageRow[],
    provider: VisionProviderId,
    model?: string,
  ): Promise<{ metas: Map<string, SynaestheticMeta>; failed: number }> {
    const metas = new Map<string, SynaestheticMeta>()
    const failures = new Map<string, string>()

    if (provider === "agy") {
      const inputs = rows.map((row) => ({
        id: row.id,
        filePath: row.thumb_path && existsSync(row.thumb_path) ? row.thumb_path : row.path_or_url,
        paletteHint: JSON.parse(row.palette_json) as string[],
      }))
      for (const input of inputs) {
        if (!existsSync(input.filePath)) failures.set(input.id, "image file missing")
      }
      const valid = inputs.filter((i) => !failures.has(i.id))
      if (valid.length > 0) {
        try {
          const results = await this.vision.analyzeAgyBatch(valid, model)
          for (const input of valid) {
            const meta = results.get(input.id)
            if (meta) metas.set(input.id, meta)
            else failures.set(input.id, "agy returned no entry for this image")
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "agy batch failed"
          for (const input of valid) failures.set(input.id, msg)
        }
      }
    } else {
      await Promise.all(
        rows.map(async (row) => {
          try {
            const src = row.thumb_path && existsSync(row.thumb_path) ? row.thumb_path : row.path_or_url
            const base64 = existsSync(src) ? await imageFileToJpegBase64(src) : null
            if (!base64) {
              failures.set(row.id, "could not load image")
              return
            }
            const meta = await this.vision.analyzeBase64({
              imageBase64: base64,
              provider,
              model,
              paletteHint: JSON.parse(row.palette_json) as string[],
            })
            metas.set(row.id, meta)
          } catch (err) {
            failures.set(row.id, err instanceof Error ? err.message : "analysis failed")
          }
        }),
      )
    }

    for (const [id, meta] of metas) this.index.setMeta(id, meta)
    for (const [id, error] of failures) {
      const attempts = this.index.getById(id)?.meta_attempts ?? 0
      this.index.recordMetaFailure(id, error, this.now() + retryDelayMs(attempts))
      this.lastError = error
    }
    return { metas, failed: failures.size }
  }

  /** Push new metadata to the hub (VisualReference) and onto every board that pins the items. */
  private async syncMetas(metas: Map<string, SynaestheticMeta>): Promise<void> {
    if (metas.size === 0) return
    for (const id of metas.keys()) {
      const row = this.index.getById(id)
      if (row) await this.store.upsertVisualReference(this.index.rowToReferenceItem(row))
    }
    await this.store.applyItemMetaToBoards(metas)
  }

  /** Trip a breaker after repeated all-failure chunks so an outage doesn't burn every item's attempts. */
  private noteChunkResult(analyzed: number, failed: number): void {
    if (analyzed > 0) {
      this.consecutiveFailures = 0
      this.breakerTrips = 0
      return
    }
    if (failed === 0) return
    this.consecutiveFailures++
    if (this.consecutiveFailures >= BREAKER_THRESHOLD) {
      const delay = Math.min(BREAKER_CAP_MS, BREAKER_BASE_MS * 2 ** this.breakerTrips)
      this.breakerTrips++
      this.consecutiveFailures = 0
      this.pausedUntil = this.now() + delay
      this.log(`vision queue: ${BREAKER_THRESHOLD} failed chunks in a row, pausing ${Math.round(delay / 60_000)} min`)
    }
  }

  private async drainVideos(provider: VisionProviderId): Promise<void> {
    const rows = this.index.listQueuedVideoRows({ limit: 50, now: this.now(), maxAttempts: MAX_META_ATTEMPTS })
    for (const row of rows) {
      if (this.stopped || this.pausedUntil > this.now()) return
      const ok = await this.exclusive(() => this.analyzeVideoUnlocked(row.id, { provider, model: this.opts.model }))
      this.noteChunkResult(ok ? 1 : 0, ok ? 0 : 1)
    }
  }

  /** Analyze a video's keyframe grid now, under the lock. Returns false (and records the failure) on error. */
  analyzeVideo(id: string, opts: RunOpts = {}): Promise<boolean> {
    return this.exclusive(() => this.analyzeVideoUnlocked(id, opts))
  }

  private async analyzeVideoUnlocked(id: string, opts: RunOpts): Promise<boolean> {
    const row = this.index.getVideoRow(id)
    if (!row) return false
    try {
      const gridBase64 = existsSync(row.grid_path) ? await imageFileToJpegBase64(row.grid_path, 640) : null
      if (!gridBase64) throw new Error("missing grid image")
      const video = this.index.rowToVideoReference(row)
      const meta = await this.vision.analyzeVideoGrid({
        gridBase64,
        title: video.title,
        channel: video.channel,
        durationSec: video.durationSec,
        colorScript: video.colorScript,
        transcriptExcerpt: video.transcriptExcerpt,
        provider: opts.provider ?? this.opts.provider,
        model: opts.model ?? this.opts.model,
      })
      this.index.setVideoMeta(id, meta)
      const updated = this.index.getVideoById(id)
      if (updated) await this.store.upsertVideoReference(updated)
      const frameMetas = new Map(updated?.keyframes.map((k) => [k.frameId, meta]) ?? [])
      await this.store.applyItemMetaToBoards(frameMetas)
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : "video analysis failed"
      this.index.recordVideoMetaFailure(id, msg, this.now() + retryDelayMs(row.meta_attempts ?? 0))
      this.lastError = msg
      return false
    }
  }

  /**
   * Bring boards in line with the index: copy metadata the index has but a board copy lacks,
   * index pinned items that never reached the index, and note which local images are pinned.
   */
  private async reconcileBoards(): Promise<void> {
    const { docs } = await this.store.listBoards()
    const missingOnBoards = new Map<string, SynaestheticMeta>()
    const pinnedLocal = new Set<string>()
    let adopted = 0
    for (const doc of docs) {
      for (const item of doc.items) {
        const row = this.index.getById(item.id)
        if (!row) {
          if (!item.meta && this.opts.adoptItem && !this.adoptFailures.has(item.id)) {
            const ok = await this.opts.adoptItem(item).catch(() => false)
            if (ok) adopted++
            else this.adoptFailures.add(item.id)
          }
          continue
        }
        if (row.source === "local") pinnedLocal.add(row.id)
        if (!item.meta && row.meta_json) {
          try {
            missingOnBoards.set(item.id, JSON.parse(row.meta_json) as SynaestheticMeta)
          } catch {}
        }
      }
    }
    this.pinnedLocalIds = pinnedLocal
    if (adopted > 0) this.log(`vision queue: indexed ${adopted} pinned items that were missing from the index`)
    if (missingOnBoards.size > 0) {
      await this.exclusive(() => this.store.applyItemMetaToBoards(missingOnBoards))
      this.log(`vision queue: copied index metadata onto ${missingOnBoards.size} board pins`)
    }
  }

  /** A board needs a critique when no pin is still waiting, at least one has metadata, and the critique is missing or older than the newest pin. */
  needsCritique(board: MoodboardDoc): boolean {
    if (board.items.length === 0) return false
    let withMeta = 0
    for (const item of board.items) {
      const row = this.index.getById(item.id)
      const hasMeta = Boolean(item.meta || row?.meta_json)
      if (hasMeta) {
        withMeta++
        continue
      }
      if (row && row.source === "video" && row.video_id) {
        const video = this.index.getVideoRow(row.video_id)
        if (video && !video.meta_skip && (video.meta_attempts ?? 0) < MAX_META_ATTEMPTS) return false
        continue
      }
      if (row ? this.index.isMetaPending(row, MAX_META_ATTEMPTS) : !this.adoptFailures.has(item.id)) return false
    }
    if (withMeta === 0) return false
    if (!board.critique) return true
    const newestPin = board.items.reduce((max, i) => (i.pinnedAt > max ? i.pinnedAt : max), "")
    return newestPin > board.critique.curatedAt
  }

  private async critiqueSweep(provider: VisionProviderId): Promise<void> {
    const { docs } = await this.store.listBoards()
    const due = docs.filter(
      (d) => this.needsCritique(d) && (this.critiqueFailures.get(d.id) ?? 0) < MAX_CRITIQUE_ATTEMPTS,
    )
    this.boardsAwaitingCritique = due.length
    for (const board of due) {
      if (this.stopped || this.pausedUntil > this.now()) return
      try {
        await this.exclusive(() => this.opts.curateBoard(board.id, board, provider, this.opts.model))
        this.critiqueFailures.delete(board.id)
        this.noteChunkResult(1, 0)
      } catch (err) {
        this.critiqueFailures.set(board.id, (this.critiqueFailures.get(board.id) ?? 0) + 1)
        this.lastError = `critique ${board.id}: ${err instanceof Error ? err.message : "failed"}`
        this.noteChunkResult(0, 1)
      }
      this.boardsAwaitingCritique = Math.max(0, this.boardsAwaitingCritique - 1)
    }
  }

  /** Wake for the earliest retry or the end of a pause. */
  private scheduleNextWake(): void {
    if (!this.enabled || this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const now = this.now()
    const counts = this.index.getMetaQueueCounts(now, MAX_META_ATTEMPTS, this.pinnedLocalIds)
    const candidates = [this.pausedUntil > now ? this.pausedUntil : null, counts.nextRetryAt].filter(
      (t): t is number => t !== null,
    )
    if (candidates.length === 0) return
    const delay = Math.max(1000, Math.min(...candidates) - now)
    this.timer = setTimeout(() => {
      this.timer = null
      this.kick("retry")
    }, delay)
    ;(this.timer as { unref?: () => void }).unref?.()
  }
}
