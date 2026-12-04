import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { indexDbFile, packageRoot, thumbsDir, uploadsDir } from "../paths"
import {
  cosineSimilarity,
  extractSignatureFromRgb,
  normalizeHex,
  paletteOverlapSimilarity,
  paletteToSignatureVector,
  SIGNATURE_DIM,
} from "./color-signature"
import { GraphdClient } from "./graphd-client"
import type { IndexStatus, ReferenceItem, ReferenceSource, SynaestheticMeta, VideoKeyframe, VideoReference } from "./types"

export interface IndexedImageRow {
  id: string
  source: ReferenceSource
  path_or_url: string
  title: string
  width: number
  height: number
  mtime: number
  palette_json: string
  hist_f32: Uint8Array
  clip_f32: Uint8Array | null
  tags_json: string
  meta_json: string | null
  source_url: string | null
  page_url: string | null
  video_id: string | null
  timestamp_sec: number | null
  thumb_path: string | null
  indexed_at: string
  /** Vision queue bookkeeping (see src/lib/vision-queue.ts). */
  meta_attempts?: number
  meta_error?: string | null
  meta_retry_at?: number
  meta_skip?: number
}

/** Counts that describe the background vision queue. */
export interface MetaQueueCounts {
  /** Unanalyzed, eligible now or after a retry delay. */
  pending: number
  /** Waiting on a retry delay after a failed attempt. */
  waitingRetry: number
  /** Gave up after the maximum number of attempts. */
  failed: number
  /** Opted out at ingest with `analyze: false`. */
  skipped: number
  /** Earliest pending retry time (ms epoch), if any row is waiting. */
  nextRetryAt: number | null
}

/** Sources the queue analyzes automatically. Local library images only when pinned; video keyframes via their video. */
const QUEUE_EXCLUDED_SOURCES = "('local', 'video')"

export interface VideoRow {
  id: string
  title: string
  channel: string | null
  duration_sec: number
  width: number
  height: number
  source_url: string
  local_path: string
  poster_path: string
  sheet_path: string
  grid_path: string
  keyframes_json: string
  color_script_json: string
  transcript_excerpt: string | null
  tags_json: string
  meta_json: string | null
  created_at: string
  meta_attempts?: number
  meta_error?: string | null
  meta_retry_at?: number
  meta_skip?: number
}

export interface SearchOptions {
  query?: string
  similarTo?: string
  palette?: string[]
  source?: "all" | ReferenceSource
  limit?: number
  offset?: number
}

function float32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Float32Array(copy.buffer)
}

function hashId(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16)
}

function derivePathTags(filePath: string): string[] {
  const parts = filePath
    .split("/")
    .slice(-4)
    .flatMap((seg) => seg.toLowerCase().split(/[^a-z0-9]+/))
    .filter((tok) => tok.length >= 2 && !["home", "blobs", "pictures", "png", "jpg", "jpeg", "webp"].includes(tok))
  return [...new Set(parts)].slice(0, 12)
}

async function runMagickRgb(filePath: string): Promise<{ rgb: Uint8Array; width: number; height: number } | null> {
  // Extract 48x48 RGB bytes directly via ImageMagick
  const proc = Bun.spawn(
    ["magick", `${filePath}[0]`, "-auto-orient", "-thumbnail", "48x48!", "-colorspace", "sRGB", "-depth", "8", "rgb:-"],
    { stdout: "pipe", stderr: "ignore" },
  )
  const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const code = await proc.exited
  if (code !== 0 || buf.length < 48 * 48 * 3) return null
  return { rgb: buf.subarray(0, 48 * 48 * 3), width: 48, height: 48 }
}

async function generateThumbAndDims(
  srcPath: string,
  destPath: string,
): Promise<{ width: number; height: number } | null> {
  mkdirSync(dirname(destPath), { recursive: true })
  // Query original dimensions cleanly first
  const idProc = Bun.spawn(["magick", "identify", "-ping", "-format", "%w %h", `${srcPath}[0]`], {
    stdout: "pipe",
    stderr: "ignore",
  })
  const idOut = (await new Response(idProc.stdout).text()).trim()
  await idProc.exited
  const [wStr, hStr] = idOut.split(/\s+/)
  const width = Number(wStr) || 0
  const height = Number(hStr) || 0

  const thumbProc = Bun.spawn(
    ["magick", `${srcPath}[0]`, "-auto-orient", "-thumbnail", "360x360>", "-quality", "82", destPath],
    { stdout: "ignore", stderr: "ignore" },
  )
  const code = await thumbProc.exited
  if (code !== 0 || !existsSync(destPath)) return null
  return { width: width || 360, height: height || 360 }
}

export class VisualIndex {
  private readonly db: Database
  private readonly thumbsRoot: string
  private readonly uploadsRoot: string
  private readonly graphd: GraphdClient
  private indexing = false
  private lastSyncedAt: string | null = null
  private lastError: string | null = null
  private totalCatalogImages = 0

  constructor(opts: {
    dbPath?: string
    thumbsRoot?: string
    uploadsRoot?: string
    graphd?: GraphdClient
  } = {}) {
    const dbFile = opts.dbPath ?? indexDbFile()
    mkdirSync(dirname(dbFile), { recursive: true })
    this.thumbsRoot = opts.thumbsRoot ?? thumbsDir()
    this.uploadsRoot = opts.uploadsRoot ?? uploadsDir()
    mkdirSync(this.thumbsRoot, { recursive: true })
    mkdirSync(this.uploadsRoot, { recursive: true })
    this.graphd = opts.graphd ?? new GraphdClient()

    this.db = new Database(dbFile)
    this.db.run("PRAGMA busy_timeout = 5000;")
    this.db.run("PRAGMA journal_mode = WAL;")
    this.db.run(`
      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        path_or_url TEXT NOT NULL,
        title TEXT NOT NULL,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        mtime INTEGER NOT NULL DEFAULT 0,
        palette_json TEXT NOT NULL,
        hist_f32 BLOB NOT NULL,
        clip_f32 BLOB,
        tags_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT,
        source_url TEXT,
        page_url TEXT,
        video_id TEXT,
        timestamp_sec REAL,
        thumb_path TEXT,
        indexed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_images_source ON images(source);
      CREATE INDEX IF NOT EXISTS idx_images_mtime ON images(mtime DESC);

      CREATE TABLE IF NOT EXISTS videos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        channel TEXT,
        duration_sec REAL NOT NULL DEFAULT 0,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        source_url TEXT NOT NULL,
        local_path TEXT NOT NULL,
        poster_path TEXT NOT NULL,
        sheet_path TEXT NOT NULL,
        grid_path TEXT NOT NULL,
        keyframes_json TEXT NOT NULL,
        color_script_json TEXT NOT NULL,
        transcript_excerpt TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC);
    `)

    // Safe migrations for existing SQLite databases
    const cols = this.db.query("PRAGMA table_info(images)").all() as Array<{ name: string }>
    const colNames = new Set(cols.map((c) => c.name))
    if (!colNames.has("meta_json")) {
      this.db.run("ALTER TABLE images ADD COLUMN meta_json TEXT;")
    }
    if (!colNames.has("source_url")) {
      this.db.run("ALTER TABLE images ADD COLUMN source_url TEXT;")
    }
    if (!colNames.has("page_url")) {
      this.db.run("ALTER TABLE images ADD COLUMN page_url TEXT;")
    }
    if (!colNames.has("video_id")) {
      this.db.run("ALTER TABLE images ADD COLUMN video_id TEXT;")
    }
    if (!colNames.has("timestamp_sec")) {
      this.db.run("ALTER TABLE images ADD COLUMN timestamp_sec REAL;")
    }
    // Vision queue bookkeeping on both images and videos
    const videoCols = new Set(
      (this.db.query("PRAGMA table_info(videos)").all() as Array<{ name: string }>).map((c) => c.name),
    )
    for (const [table, names] of [
      ["images", colNames],
      ["videos", videoCols],
    ] as const) {
      if (!names.has("meta_attempts")) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN meta_attempts INTEGER NOT NULL DEFAULT 0;`)
      }
      if (!names.has("meta_error")) this.db.run(`ALTER TABLE ${table} ADD COLUMN meta_error TEXT;`)
      if (!names.has("meta_retry_at")) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN meta_retry_at INTEGER NOT NULL DEFAULT 0;`)
      }
      if (!names.has("meta_skip")) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN meta_skip INTEGER NOT NULL DEFAULT 0;`)
      }
    }
  }

  close(): void {
    this.db.close()
  }

  getStatus(): IndexStatus {
    const counts = this.db
      .query(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN clip_f32 IS NOT NULL THEN 1 ELSE 0 END) AS sem FROM images",
      )
      .get() as { total: number; sem: number | null }

    const workerExists = existsSync(join(packageRoot(), "scripts", "embed_worker.py"))
    return {
      totalCatalogImages: this.totalCatalogImages || counts.total,
      indexedImages: counts.total,
      semanticEmbeddings: counts.sem ?? 0,
      semanticAvailable: workerExists && Boolean(Bun.which("uv")),
      indexing: this.indexing,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
    }
  }

  upsertRow(
    row: Omit<IndexedImageRow, "indexed_at" | "meta_json" | "source_url" | "page_url" | "video_id" | "timestamp_sec"> & {
      meta_json?: string | null
      source_url?: string | null
      page_url?: string | null
      video_id?: string | null
      timestamp_sec?: number | null
      indexed_at?: string
    },
  ): void {
    const stmt = this.db.query(`
      INSERT INTO images (id, source, path_or_url, title, width, height, mtime, palette_json, hist_f32, clip_f32, tags_json, meta_json, source_url, page_url, video_id, timestamp_sec, thumb_path, indexed_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        path_or_url = excluded.path_or_url,
        title = excluded.title,
        width = excluded.width,
        height = excluded.height,
        mtime = excluded.mtime,
        palette_json = excluded.palette_json,
        hist_f32 = excluded.hist_f32,
        clip_f32 = COALESCE(excluded.clip_f32, images.clip_f32),
        tags_json = excluded.tags_json,
        meta_json = COALESCE(excluded.meta_json, images.meta_json),
        source_url = COALESCE(excluded.source_url, images.source_url),
        page_url = COALESCE(excluded.page_url, images.page_url),
        video_id = COALESCE(excluded.video_id, images.video_id),
        timestamp_sec = COALESCE(excluded.timestamp_sec, images.timestamp_sec),
        thumb_path = excluded.thumb_path,
        indexed_at = excluded.indexed_at
    `)
    stmt.run(
      row.id,
      row.source,
      row.path_or_url,
      row.title,
      row.width,
      row.height,
      row.mtime,
      row.palette_json,
      row.hist_f32,
      row.clip_f32,
      row.tags_json,
      row.meta_json ?? null,
      row.source_url ?? null,
      row.page_url ?? null,
      row.video_id ?? null,
      row.timestamp_sec ?? null,
      row.thumb_path,
      row.indexed_at ?? new Date().toISOString(),
    )
  }

  getById(id: string): IndexedImageRow | null {
    return (this.db.query("SELECT * FROM images WHERE id = ?1").get(id) as IndexedImageRow | null) ?? null
  }

  setMeta(id: string, meta: SynaestheticMeta): void {
    const existing = this.getById(id)
    if (!existing) return
    const existingTags = JSON.parse(existing.tags_json) as string[]
    const mergedTags = [...new Set([...existingTags, ...meta.tags])]
    this.db
      .query(
        "UPDATE images SET meta_json = ?1, tags_json = ?2, meta_attempts = 0, meta_error = NULL, meta_retry_at = 0, meta_skip = 0 WHERE id = ?3",
      )
      .run(JSON.stringify(meta), JSON.stringify(mergedTags), id)
  }

  /** Record a failed analysis attempt; the queue retries after `retryAt` until it hits its attempt cap. */
  recordMetaFailure(id: string, error: string, retryAt: number): void {
    this.db
      .query(
        "UPDATE images SET meta_attempts = meta_attempts + 1, meta_error = ?1, meta_retry_at = ?2 WHERE id = ?3",
      )
      .run(error.slice(0, 500), retryAt, id)
  }

  /** Opt an image in or out of automatic analysis (`analyze: false` at ingest). */
  setMetaSkip(id: string, skip: boolean): void {
    this.db.query("UPDATE images SET meta_skip = ?1 WHERE id = ?2").run(skip ? 1 : 0, id)
  }

  /**
   * Images the queue should analyze now: unanalyzed, not opted out, under the attempt cap and past
   * their retry time. Local library images and video keyframes are excluded unless listed in
   * `includeIds` (local images pinned to a board).
   */
  listQueuedRows(opts: { limit: number; now: number; maxAttempts: number; includeIds?: Iterable<string> }): IndexedImageRow[] {
    const rows = this.db
      .query(
        `SELECT * FROM images WHERE meta_json IS NULL AND meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at <= ?2
         AND source NOT IN ${QUEUE_EXCLUDED_SOURCES} ORDER BY mtime DESC LIMIT ?3`,
      )
      .all(opts.maxAttempts, opts.now, opts.limit) as IndexedImageRow[]
    if (rows.length >= opts.limit || !opts.includeIds) return rows
    for (const id of opts.includeIds) {
      if (rows.length >= opts.limit) break
      const row = this.getById(id)
      if (!row || row.source === "video" || rows.some((r) => r.id === id)) continue
      if (row.meta_json || row.meta_skip || (row.meta_attempts ?? 0) >= opts.maxAttempts) continue
      if ((row.meta_retry_at ?? 0) > opts.now) continue
      rows.push(row)
    }
    return rows
  }

  /** Whether an image still counts as waiting for analysis (not analyzed, opted out or given up on). */
  isMetaPending(row: IndexedImageRow, maxAttempts: number): boolean {
    return !row.meta_json && !row.meta_skip && (row.meta_attempts ?? 0) < maxAttempts
  }

  getMetaQueueCounts(now: number, maxAttempts: number, includeIds: Iterable<string> = []): MetaQueueCounts {
    const base = this.db
      .query(
        `SELECT
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at > ?2 THEN 1 ELSE 0 END) AS waiting,
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts >= ?1 THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN meta_skip = 1 THEN 1 ELSE 0 END) AS skipped,
           MIN(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at > ?2 THEN meta_retry_at END) AS next_retry
         FROM images WHERE meta_json IS NULL AND source NOT IN ${QUEUE_EXCLUDED_SOURCES}`,
      )
      .get(maxAttempts, now) as {
      pending: number | null
      waiting: number | null
      failed: number | null
      skipped: number | null
      next_retry: number | null
    }
    const counts: MetaQueueCounts = {
      pending: base.pending ?? 0,
      waitingRetry: base.waiting ?? 0,
      failed: base.failed ?? 0,
      skipped: base.skipped ?? 0,
      nextRetryAt: base.next_retry ?? null,
    }
    for (const id of includeIds) {
      const row = this.getById(id)
      if (!row || row.source !== "local" || row.meta_json) continue
      if (row.meta_skip) counts.skipped++
      else if ((row.meta_attempts ?? 0) >= maxAttempts) counts.failed++
      else {
        counts.pending++
        const retryAt = row.meta_retry_at ?? 0
        if (retryAt > now) {
          counts.waitingRetry++
          counts.nextRetryAt = counts.nextRetryAt === null ? retryAt : Math.min(counts.nextRetryAt, retryAt)
        }
      }
    }
    const videos = this.db
      .query(
        `SELECT
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at > ?2 THEN 1 ELSE 0 END) AS waiting,
           SUM(CASE WHEN meta_skip = 0 AND meta_attempts >= ?1 THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN meta_skip = 1 THEN 1 ELSE 0 END) AS skipped,
           MIN(CASE WHEN meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at > ?2 THEN meta_retry_at END) AS next_retry
         FROM videos WHERE meta_json IS NULL`,
      )
      .get(maxAttempts, now) as typeof base
    counts.pending += videos.pending ?? 0
    counts.waitingRetry += videos.waiting ?? 0
    counts.failed += videos.failed ?? 0
    counts.skipped += videos.skipped ?? 0
    if (videos.next_retry !== null) {
      counts.nextRetryAt = counts.nextRetryAt === null ? videos.next_retry : Math.min(counts.nextRetryAt, videos.next_retry)
    }
    return counts
  }

  /** Give failed images and videos a fresh set of attempts. Returns how many were reset. */
  resetFailedMeta(maxAttempts: number): number {
    const a = this.db
      .query("UPDATE images SET meta_attempts = 0, meta_retry_at = 0 WHERE meta_json IS NULL AND meta_attempts >= ?1")
      .run(maxAttempts)
    const b = this.db
      .query("UPDATE videos SET meta_attempts = 0, meta_retry_at = 0 WHERE meta_json IS NULL AND meta_attempts >= ?1")
      .run(maxAttempts)
    return Number(a.changes) + Number(b.changes)
  }

  getAnalyzedCount(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM images WHERE meta_json IS NOT NULL").get() as { n: number }
    return row?.n ?? 0
  }

  listUnanalyzedRows(limit = 5, source?: ReferenceSource): IndexedImageRow[] {
    if (source) {
      return this.db
        .query("SELECT * FROM images WHERE meta_json IS NULL AND source = ?1 ORDER BY mtime DESC LIMIT ?2")
        .all(source, limit) as IndexedImageRow[]
    }
    return this.db
      .query("SELECT * FROM images WHERE meta_json IS NULL ORDER BY mtime DESC LIMIT ?1")
      .all(limit) as IndexedImageRow[]
  }

  rowToReferenceItem(row: IndexedImageRow, score?: number, similarityReason?: string): ReferenceItem {
    const palette = JSON.parse(row.palette_json) as string[]
    const tags = JSON.parse(row.tags_json) as string[]
    let meta: SynaestheticMeta | undefined
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json) as SynaestheticMeta
      } catch {}
    }
    const isRemote = /^https?:\/\//i.test(row.path_or_url)
    return {
      id: row.id,
      source: row.source,
      title: row.title,
      thumbUrl: row.thumb_path ? `/api/thumb?id=${encodeURIComponent(row.id)}` : isRemote ? row.path_or_url : `/api/thumb?id=${encodeURIComponent(row.id)}`,
      imageUrl: isRemote ? row.path_or_url : `/api/raw?id=${encodeURIComponent(row.id)}`,
      sourceUrl: row.source_url ?? (isRemote ? row.path_or_url : undefined),
      pageUrl: row.page_url ?? undefined,
      path: isRemote ? undefined : row.path_or_url,
      width: row.width || undefined,
      height: row.height || undefined,
      palette,
      tags,
      meta,
      videoId: row.video_id ?? undefined,
      timestampSec: row.timestamp_sec ?? undefined,
      score,
      similarityReason,
    }
  }

  upsertVideo(video: VideoReference & { posterPath: string; sheetPath: string; gridPath: string }): void {
    this.db
      .query(`
      INSERT INTO videos (id, title, channel, duration_sec, width, height, source_url, local_path, poster_path, sheet_path, grid_path, keyframes_json, color_script_json, transcript_excerpt, tags_json, meta_json, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        channel = excluded.channel,
        duration_sec = excluded.duration_sec,
        width = excluded.width,
        height = excluded.height,
        source_url = excluded.source_url,
        local_path = excluded.local_path,
        poster_path = excluded.poster_path,
        sheet_path = excluded.sheet_path,
        grid_path = excluded.grid_path,
        keyframes_json = excluded.keyframes_json,
        color_script_json = excluded.color_script_json,
        transcript_excerpt = excluded.transcript_excerpt,
        tags_json = excluded.tags_json,
        meta_json = COALESCE(excluded.meta_json, videos.meta_json)
    `)
      .run(
        video.id,
        video.title,
        video.channel ?? null,
        video.durationSec,
        video.width ?? 0,
        video.height ?? 0,
        video.sourceUrl,
        video.localPath,
        video.posterPath,
        video.sheetPath,
        video.gridPath,
        JSON.stringify(video.keyframes),
        JSON.stringify(video.colorScript),
        video.transcriptExcerpt ?? null,
        JSON.stringify(video.tags),
        video.meta ? JSON.stringify(video.meta) : null,
        video.createdAt,
      )
  }

  rowToVideoReference(row: VideoRow): VideoReference {
    let meta: SynaestheticMeta | undefined
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json) as SynaestheticMeta
      } catch {}
    }
    return {
      id: row.id,
      title: row.title,
      channel: row.channel ?? undefined,
      durationSec: row.duration_sec,
      width: row.width || undefined,
      height: row.height || undefined,
      sourceUrl: row.source_url,
      localPath: row.local_path,
      posterUrl: `/api/thumb?id=${encodeURIComponent((JSON.parse(row.keyframes_json) as VideoKeyframe[])[0]?.frameId ?? "")}`,
      sheetUrl: `/api/videos/${encodeURIComponent(row.id)}/sheet`,
      keyframes: JSON.parse(row.keyframes_json) as VideoKeyframe[],
      colorScript: JSON.parse(row.color_script_json) as string[],
      transcriptExcerpt: row.transcript_excerpt ?? undefined,
      tags: JSON.parse(row.tags_json) as string[],
      meta,
      createdAt: row.created_at,
    }
  }

  getVideoRow(id: string): VideoRow | null {
    return (this.db.query("SELECT * FROM videos WHERE id = ?1").get(id) as VideoRow | null) ?? null
  }

  getVideoById(id: string): VideoReference | null {
    const row = this.getVideoRow(id)
    return row ? this.rowToVideoReference(row) : null
  }

  listVideos(limit = 50): VideoReference[] {
    const rows = this.db
      .query("SELECT * FROM videos ORDER BY created_at DESC LIMIT ?1")
      .all(limit) as VideoRow[]
    return rows.map((r) => this.rowToVideoReference(r))
  }

  setVideoMeta(id: string, meta: SynaestheticMeta): void {
    const row = this.getVideoRow(id)
    if (!row) return
    const existingTags = JSON.parse(row.tags_json) as string[]
    const mergedTags = [...new Set([...existingTags, ...meta.tags])]
    this.db
      .query("UPDATE videos SET meta_json = ?1, tags_json = ?2 WHERE id = ?3")
      .run(JSON.stringify(meta), JSON.stringify(mergedTags), id)
    this.db
      .query("UPDATE videos SET meta_attempts = 0, meta_error = NULL, meta_retry_at = 0, meta_skip = 0 WHERE id = ?1")
      .run(id)
    // Also mirror metadata onto all keyframes belonging to this video so frame searches match it
    this.db
      .query("UPDATE images SET meta_json = ?1 WHERE video_id = ?2")
      .run(JSON.stringify(meta), id)
  }

  recordVideoMetaFailure(id: string, error: string, retryAt: number): void {
    this.db
      .query(
        "UPDATE videos SET meta_attempts = meta_attempts + 1, meta_error = ?1, meta_retry_at = ?2 WHERE id = ?3",
      )
      .run(error.slice(0, 500), retryAt, id)
  }

  setVideoMetaSkip(id: string, skip: boolean): void {
    this.db.query("UPDATE videos SET meta_skip = ?1 WHERE id = ?2").run(skip ? 1 : 0, id)
  }

  listQueuedVideoRows(opts: { limit: number; now: number; maxAttempts: number }): VideoRow[] {
    return this.db
      .query(
        `SELECT * FROM videos WHERE meta_json IS NULL AND meta_skip = 0 AND meta_attempts < ?1 AND meta_retry_at <= ?2
         ORDER BY created_at DESC LIMIT ?3`,
      )
      .all(opts.maxAttempts, opts.now, opts.limit) as VideoRow[]
  }

  async indexLocalFile(opts: {
    id: string
    source: ReferenceSource
    filePath: string
    title?: string
    mtime?: number
    tags?: string[]
    sourceUrl?: string
    pageUrl?: string
    videoId?: string
    timestampSec?: number
  }): Promise<ReferenceItem | null> {
    if (!existsSync(opts.filePath)) return null
    const thumbPath = join(this.thumbsRoot, `${hashId(opts.id)}.webp`)
    const dims = await generateThumbAndDims(opts.filePath, thumbPath)
    if (!dims) return null

    const rgbBuf = await runMagickRgb(thumbPath)
    if (!rgbBuf) return null

    const sig = extractSignatureFromRgb(rgbBuf.rgb, rgbBuf.width, rgbBuf.height)
    const tags = opts.tags ?? derivePathTags(opts.filePath)
    const title = opts.title || basename(opts.filePath)
    this.upsertRow({
      id: opts.id,
      source: opts.source,
      path_or_url: opts.filePath,
      title,
      width: dims.width,
      height: dims.height,
      mtime: opts.mtime ?? Date.now(),
      palette_json: JSON.stringify(sig.palette),
      hist_f32: float32ToBytes(sig.vector),
      clip_f32: null,
      tags_json: JSON.stringify(tags),
      source_url: opts.sourceUrl ?? null,
      page_url: opts.pageUrl ?? null,
      video_id: opts.videoId ?? null,
      timestamp_sec: opts.timestampSec ?? null,
      thumb_path: thumbPath,
    })

    const saved = this.getById(opts.id)
    return saved ? this.rowToReferenceItem(saved) : null
  }

  async syncFromGraphd(maxItems = 1200): Promise<{ synced: number; skipped: number; total: number }> {
    if (this.indexing) return { synced: 0, skipped: 0, total: this.totalCatalogImages }
    this.indexing = true
    this.lastError = null
    let synced = 0
    let skipped = 0

    try {
      const files = await this.graphd.listAllImages(maxItems)
      this.totalCatalogImages = files.length

      const existingRows = this.db.query("SELECT id, mtime FROM images WHERE source = 'local'").all() as Array<{
        id: string
        mtime: number
      }>
      const existingMap = new Map(existingRows.map((r) => [r.id, r.mtime]))

      const queue = files.filter((f) => {
        if (f.ext === "svg" || f.ext === "ico") return false
        const prevMtime = existingMap.get(f.id)
        if (prevMtime !== undefined && prevMtime === f.mtime) {
          skipped++
          return false
        }
        return true
      })

      const concurrency = 6
      let cursor = 0
      const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < queue.length) {
          const item = queue[cursor++]!
          const ok = await this.indexLocalFile({
            id: item.id,
            source: "local",
            filePath: item.path,
            title: item.title || basename(item.path),
            mtime: item.mtime,
          })
          if (ok) synced++
        }
      })
      await Promise.all(workers)
      this.lastSyncedAt = new Date().toISOString()
      return { synced, skipped, total: files.length }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : "sync failed"
      return { synced, skipped, total: this.totalCatalogImages }
    } finally {
      this.indexing = false
    }
  }

  async extractPaletteFromPath(filePath: string): Promise<string[]> {
    const rgbBuf = await runMagickRgb(filePath)
    if (!rgbBuf) return []
    return extractSignatureFromRgb(rgbBuf.rgb, rgbBuf.width, rgbBuf.height).palette
  }

  async runSemanticWorker(
    op: { op: "embed_text"; query: string } | { op: "embed_images"; items: Array<{ id: string; path: string }> },
  ): Promise<{ ok: boolean; vector?: number[]; vectors?: Array<{ id: string; vector: number[] }>; error?: string }> {
    const scriptPath = join(packageRoot(), "scripts", "embed_worker.py")
    if (!existsSync(scriptPath) || !Bun.which("uv")) {
      return { ok: false, error: "uv or embed_worker.py unavailable" }
    }
    const proc = Bun.spawn(["uv", "run", scriptPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    proc.stdin.write(JSON.stringify(op) + "\n")
    proc.stdin.end()
    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    if (code !== 0 || !stdout.trim()) {
      return { ok: false, error: `worker exited ${code}` }
    }
    return JSON.parse(stdout.trim().split("\n").pop()!) as {
      ok: boolean
      vector?: number[]
      vectors?: Array<{ id: string; vector: number[] }>
      error?: string
    }
  }

  /** Length of the stored embeddings (768 Gemini, 512 OpenCLIP), or 0 when there are none. */
  embeddingDim(): number {
    const row = this.db.query("SELECT length(clip_f32) AS n FROM images WHERE clip_f32 IS NOT NULL LIMIT 1").get() as {
      n: number
    } | null
    return row ? row.n / 4 : 0
  }

  listUnembedded(source: string, limit = -1): Array<{ id: string; path: string }> {
    const rows = this.db
      .query("SELECT id, thumb_path, path_or_url FROM images WHERE clip_f32 IS NULL AND source = ?1 ORDER BY id LIMIT ?2")
      .all(source, limit) as Array<{ id: string; thumb_path: string | null; path_or_url: string }>
    return rows.map((r) => ({ id: r.id, path: r.thumb_path && existsSync(r.thumb_path) ? r.thumb_path : r.path_or_url }))
  }

  setEmbedding(id: string, vec: Float32Array): void {
    this.db.query("UPDATE images SET clip_f32 = ?1 WHERE id = ?2").run(float32ToBytes(vec), id)
  }

  async indexSemanticBatch(limit = 64): Promise<{ embedded: number; error?: string }> {
    const rows = this.db
      .query("SELECT id, thumb_path, path_or_url FROM images WHERE clip_f32 IS NULL LIMIT ?1")
      .all(limit) as Array<{ id: string; thumb_path: string | null; path_or_url: string }>

    const candidates = rows
      .map((r) => ({ id: r.id, path: r.thumb_path || r.path_or_url }))
      .filter((r) => !/^https?:\/\//i.test(r.path) && existsSync(r.path))

    if (candidates.length === 0) return { embedded: 0 }

    const res = await this.runSemanticWorker({ op: "embed_images", items: candidates })
    if (!res.ok || !res.vectors) return { embedded: 0, error: res.error }

    const stmt = this.db.query("UPDATE images SET clip_f32 = ?1 WHERE id = ?2")
    for (const item of res.vectors) {
      stmt.run(float32ToBytes(new Float32Array(item.vector)), item.id)
    }
    return { embedded: res.vectors.length }
  }

  search(opts: SearchOptions, semanticQueryVec?: Float32Array | null): { total: number; items: ReferenceItem[] } {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 60))
    const offset = Math.max(0, opts.offset ?? 0)
    const whereClause = opts.source && opts.source !== "all" ? "WHERE source = ?1" : ""
    const rows = (
      whereClause
        ? this.db.query(`SELECT * FROM images ${whereClause} ORDER BY mtime DESC`).all(opts.source!)
        : this.db.query("SELECT * FROM images ORDER BY mtime DESC").all()
    ) as IndexedImageRow[]

    const targetRow = opts.similarTo ? this.getById(opts.similarTo) : null
    const targetHist = targetRow ? bytesToFloat32(targetRow.hist_f32) : null
    const targetClip = targetRow?.clip_f32 ? bytesToFloat32(targetRow.clip_f32) : null
    const targetPalette = targetRow ? (JSON.parse(targetRow.palette_json) as string[]) : null

    const queryHexes = (opts.palette ?? []).map(normalizeHex).filter((h): h is string => h !== null)
    const paletteVec = queryHexes.length > 0 ? paletteToSignatureVector(queryHexes) : null

    // Also allow typing hex codes directly into the text query
    const rawQuery = (opts.query ?? "").trim()
    const queryHexMatches = rawQuery.match(/#?[0-9a-fA-F]{6}\b/g) ?? []
    const effectiveHexes =
      queryHexes.length > 0
        ? queryHexes
        : queryHexMatches.map(normalizeHex).filter((h): h is string => h !== null)
    const effectivePaletteVec = paletteVec ?? (effectiveHexes.length > 0 ? paletteToSignatureVector(effectiveHexes) : null)

    const textTokens = rawQuery
      .toLowerCase()
      .replace(/#?[0-9a-fA-F]{6}\b/g, "")
      .split(/\s+/)
      .filter((t) => t.length >= 2)

    const scored: Array<{ row: IndexedImageRow; score: number; reason?: string }> = []

    for (const row of rows) {
      if (targetRow && row.id === targetRow.id) continue

      let score = 0
      const reasons: string[] = []
      const rowHist =
        row.hist_f32.byteLength === SIGNATURE_DIM * 4 ? bytesToFloat32(row.hist_f32) : new Float32Array(SIGNATURE_DIM)
      const rowPalette = JSON.parse(row.palette_json) as string[]

      if (targetRow && targetHist) {
        const colSim = cosineSimilarity(targetHist, rowHist)
        const palSim = targetPalette ? paletteOverlapSimilarity(targetPalette, rowPalette) : colSim
        if (targetClip && row.clip_f32) {
          const semSim = cosineSimilarity(targetClip, bytesToFloat32(row.clip_f32))
          score = 0.9 * semSim + 0.05 * colSim + 0.05 * palSim
          reasons.push(`${Math.round(score * 100)}% energy match`)
        } else if (targetClip) {
          // Not embedded yet: color alone must not outrank a real visual match.
          score = 0.05 * colSim + 0.05 * palSim
          reasons.push("tone & palette only")
        } else {
          score = 0.55 * colSim + 0.45 * palSim
          reasons.push(`${Math.round(score * 100)}% tone & palette`)
        }
      } else if (effectivePaletteVec && effectiveHexes.length > 0) {
        const colSim = cosineSimilarity(effectivePaletteVec, rowHist)
        const palSim = paletteOverlapSimilarity(effectiveHexes, rowPalette)
        score = 0.45 * colSim + 0.55 * palSim
        reasons.push(`${Math.round(score * 100)}% palette match`)
      } else if (semanticQueryVec && row.clip_f32) {
        score = cosineSimilarity(semanticQueryVec, bytesToFloat32(row.clip_f32))
        reasons.push(`${Math.round(score * 100)}% semantic`)
      }

      if (textTokens.length > 0) {
        const hay = `${row.title} ${row.path_or_url} ${row.tags_json} ${row.meta_json ?? ""}`.toLowerCase()
        let hits = 0
        for (const tok of textTokens) {
          if (hay.includes(tok)) hits++
        }
        if (hits === 0 && !semanticQueryVec && !targetRow && !effectivePaletteVec) {
          continue
        }
        const textScore = hits / textTokens.length
        score = semanticQueryVec ? score + textScore * 0.25 : Math.max(score, textScore)
        if (hits > 0) reasons.push(`matches "${textTokens.join(" ")}"`)
      }

      if (!targetRow && !effectivePaletteVec && textTokens.length === 0 && !semanticQueryVec) {
        score = 1
      }

      scored.push({
        row,
        score: Number(score.toFixed(4)),
        reason: reasons.join(" · ") || undefined,
      })
    }

    if (targetRow || effectivePaletteVec || textTokens.length > 0 || semanticQueryVec) {
      scored.sort((a, b) => b.score - a.score)
    }

    const slice = scored.slice(offset, offset + limit)
    return {
      total: scored.length,
      items: slice.map((s) => this.rowToReferenceItem(s.row, s.score, s.reason)),
    }
  }
}
