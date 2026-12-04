import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { boardsFile } from "../paths"
import { synthesizeBoardPalette } from "./color-signature"
import type {
  FroggoCritique,
  MoodboardDoc,
  PinnedReference,
  ReferenceItem,
  StyleGuideSummary,
  SynaestheticMeta,
  VideoReference,
} from "./types"

export interface HubTarget {
  url: string
  apiKey?: string
}

export type StorageSource = "trellis-hub" | "local"

export function resolveHub(env = process.env): HubTarget | null {
  if (env.TRELLIS_HUB_URL) return { url: env.TRELLIS_HUB_URL, apiKey: env.TRELLIS_HUB_API_KEY }
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  const dir = env.TRELLIS_HUB_DIR || join(dataHome, "trellis", "hub")
  try {
    const cfg = JSON.parse(readFileSync(join(dir, ".trellis-db.json"), "utf8")) as {
      url?: string
      port?: number
      apiKey?: string
    }
    const url = cfg.url ?? (cfg.port ? `http://127.0.0.1:${cfg.port}` : null)
    return url ? { url, apiKey: cfg.apiKey } : null
  } catch {
    return null
  }
}

export function slugifyMoodboardId(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `moodboard:${slug || "untitled"}`
}

export function normalizeBoardId(id: string): string {
  const clean = id.trim()
  if (!clean) return slugifyMoodboardId("untitled")
  return clean.startsWith("moodboard:") ? clean : slugifyMoodboardId(clean)
}

function hubHeaders(hub: HubTarget): Record<string, string> {
  const h: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  }
  if (hub.apiKey) h.authorization = `Bearer ${hub.apiKey}`
  return h
}

/** Parse a hub attribute that may already be a value or a JSON-encoded string. */
function asJson<T>(value: unknown): T | undefined {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T
    } catch {
      return undefined
    }
  }
  return value as T | undefined
}

/**
 * One entity from `GET /entities`.
 *
 * The hub returns `{ data: [...], total, limit, offset }` and projects every
 * stored fact onto the entity root (`src/schema/entity-projection.ts` in
 * `trentbrew/trellis`), so attributes arrive flat. Hand-written fixtures and
 * proxied/older hosts use `{ entities: [...] }` with a nested `attributes`
 * object instead, so both layouts are accepted.
 */
export interface HubEntity {
  id: string
  type?: string
  attributes?: Record<string, unknown>
  attrs?: Record<string, unknown>
  [key: string]: unknown
}

const ENTITY_META_KEYS = new Set(["id", "type", "attributes", "attrs", "createdAt", "updatedAt"])

export function hubEntityList(body: unknown): HubEntity[] {
  if (!body || typeof body !== "object") return []
  const rec = body as Record<string, unknown>
  const list = Array.isArray(rec.data) ? rec.data : Array.isArray(rec.entities) ? rec.entities : []
  return list.filter(
    (e): e is HubEntity => !!e && typeof e === "object" && typeof (e as HubEntity).id === "string",
  )
}

export function hubEntityAttrs(entity: HubEntity): Record<string, unknown> {
  const nested = (entity.attributes ?? entity.attrs ?? {}) as Record<string, unknown>
  const flat: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entity)) {
    if (ENTITY_META_KEYS.has(key)) continue
    flat[key] = value
  }
  return { ...nested, ...flat }
}

function hubEntityToBoard(entity: HubEntity): MoodboardDoc | null {
  const attrs = hubEntityAttrs(entity)
  if (attrs.archived === true) return null
  const items = asJson<MoodboardDoc["items"]>(attrs.items)
  if (!Array.isArray(items)) return null
  const tags = asJson<unknown>(attrs.tags)
  const boardPalette = asJson<unknown>(attrs.boardPalette)
  const critique = asJson<unknown>(attrs.critique)
  return {
    id: entity.id,
    name: typeof attrs.name === "string" ? attrs.name : entity.id.replace(/^moodboard:/, ""),
    direction: typeof attrs.direction === "string" ? attrs.direction : "",
    tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
    linkedStyleGuideId: typeof attrs.linkedStyleGuideId === "string" ? attrs.linkedStyleGuideId : undefined,
    items,
    boardPalette: Array.isArray(boardPalette)
      ? (boardPalette as string[])
      : synthesizeBoardPalette(items.map((i) => i.palette ?? [])),
    critique:
      critique && typeof critique === "object" && !Array.isArray(critique)
        ? (critique as FroggoCritique)
        : undefined,
    updatedAt: typeof attrs.updatedAt === "string" ? attrs.updatedAt : new Date().toISOString(),
  }
}

export class MoodboardStore {
  private readonly storePath: string
  private readonly hub: HubTarget | null
  private readonly fetchImpl: typeof fetch

  constructor(opts: { storePath?: string; hub?: HubTarget | null; fetchImpl?: typeof fetch } = {}) {
    this.storePath = opts.storePath ?? boardsFile()
    this.hub = opts.hub === undefined ? resolveHub() : opts.hub
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private readLocal(): Map<string, MoodboardDoc> {
    if (!existsSync(this.storePath)) return new Map()
    try {
      const raw = JSON.parse(readFileSync(this.storePath, "utf8")) as MoodboardDoc[]
      const map = new Map<string, MoodboardDoc>()
      for (const doc of raw) {
        if (doc?.id && Array.isArray(doc.items)) map.set(doc.id, doc)
      }
      return map
    } catch {
      return new Map()
    }
  }

  private writeLocal(map: Map<string, MoodboardDoc>): void {
    mkdirSync(dirname(this.storePath), { recursive: true })
    const sorted = [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    writeFileSync(this.storePath, JSON.stringify(sorted, null, 2), "utf8")
  }

  async listBoards(): Promise<{ docs: MoodboardDoc[]; source: StorageSource; hubConnected: boolean }> {
    const merged = this.readLocal()
    let hubConnected = false

    if (this.hub) {
      try {
        const url = new URL(`${this.hub.url.replace(/\/$/, "")}/entities`)
        url.searchParams.set("type", "Moodboard")
        url.searchParams.set("limit", "100")
        const res = await this.fetchImpl(url.toString(), {
          headers: hubHeaders(this.hub),
          signal: AbortSignal.timeout(1500),
        })
        if (res.ok) {
          hubConnected = true
          const body = await res.json()
          for (const ent of hubEntityList(body)) {
            const doc = hubEntityToBoard(ent)
            if (doc) merged.set(doc.id, doc)
          }
          this.writeLocal(merged)
        }
      } catch {
        hubConnected = false
      }
    }

    const docs = [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return {
      docs,
      source: hubConnected ? "trellis-hub" : "local",
      hubConnected,
    }
  }

  async saveBoard(input: MoodboardDoc): Promise<{ doc: MoodboardDoc; source: StorageSource; hubError?: string }> {
    const boardPalette =
      input.items.length > 0
        ? synthesizeBoardPalette(input.items.map((i) => i.palette ?? []), 5)
        : input.boardPalette

    const doc: MoodboardDoc = {
      ...input,
      id: normalizeBoardId(input.id || input.name),
      boardPalette,
      updatedAt: new Date().toISOString(),
    }

    const local = this.readLocal()
    local.set(doc.id, doc)
    this.writeLocal(local)

    if (!this.hub) return { doc, source: "local" }

    const attrs = {
      name: doc.name,
      direction: doc.direction,
      tags: doc.tags,
      linkedStyleGuideId: doc.linkedStyleGuideId ?? null,
      items: doc.items,
      boardPalette: doc.boardPalette,
      critique: doc.critique ?? null,
      updatedAt: doc.updatedAt,
      archived: false,
    }

    const res = await this.upsertEntity(doc.id, "Moodboard", attrs)
    return res.ok ? { doc, source: "trellis-hub" } : { doc, source: "local", hubError: res.error }
  }

  private async upsertEntity(
    id: string,
    type: string,
    attrs: Record<string, unknown>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.hub) return { ok: false, error: "hub not configured" }
    const base = this.hub.url.replace(/\/$/, "")
    try {
      const put = await this.fetchImpl(`${base}/entities/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: hubHeaders(this.hub),
        body: JSON.stringify(attrs),
        signal: AbortSignal.timeout(2000),
      })
      if (put.ok) return { ok: true }
      if (put.status === 404) {
        const post = await this.fetchImpl(`${base}/entities`, {
          method: "POST",
          headers: hubHeaders(this.hub),
          body: JSON.stringify({ id, type, attributes: attrs }),
          signal: AbortSignal.timeout(2000),
        })
        if (post.ok) return { ok: true }
        return { ok: false, error: `hub POST ${post.status}` }
      }
      return { ok: false, error: `hub PUT ${put.status}` }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "hub unreachable" }
    }
  }

  /** Upsert an ingested browser/upload visual reference into Trellis Hub as a VisualReference node. */
  async upsertVisualReference(item: ReferenceItem): Promise<{ synced: boolean; entityId: string; error?: string }> {
    const suffix = item.id.replace(/^(upload|url|file|pinterest):/, "").replace(/[^a-zA-Z0-9:_-]+/g, "-")
    const entityId = `ref:${suffix}`
    const attrs: Record<string, unknown> = {
      refId: item.id,
      title: item.title,
      source: item.source,
      localPath: item.path ?? null,
      sourceUrl: item.sourceUrl ?? null,
      pageUrl: item.pageUrl ?? null,
      width: item.width ?? null,
      height: item.height ?? null,
      palette: item.palette,
      tags: item.tags,
      meta: item.meta ?? null,
      updatedAt: new Date().toISOString(),
    }
    const res = await this.upsertEntity(entityId, "VisualReference", attrs)
    return { synced: res.ok, entityId, error: res.error }
  }

  /** Upsert an ingested video & its color script into Trellis Hub as a VideoReference node. */
  async upsertVideoReference(video: VideoReference): Promise<{ synced: boolean; entityId: string; error?: string }> {
    const suffix = video.id.replace(/^video:/, "").replace(/[^a-zA-Z0-9:_-]+/g, "-")
    const entityId = `vref:${suffix}`
    const attrs: Record<string, unknown> = {
      videoId: video.id,
      title: video.title,
      channel: video.channel ?? null,
      durationSec: video.durationSec,
      width: video.width ?? null,
      height: video.height ?? null,
      sourceUrl: video.sourceUrl,
      localPath: video.localPath,
      colorScript: video.colorScript,
      keyframeIds: video.keyframes.map((k) => k.frameId),
      transcriptExcerpt: video.transcriptExcerpt ?? null,
      tags: video.tags,
      meta: video.meta ?? null,
      updatedAt: new Date().toISOString(),
    }
    const res = await this.upsertEntity(entityId, "VideoReference", attrs)
    return { synced: res.ok, entityId, error: res.error }
  }

  /** Update an existing item's synaesthetic metadata across any saved boards containing it. */
  async updateItemMetaOnBoards(itemId: string, meta: SynaestheticMeta, targetBoardId?: string): Promise<void> {
    await this.applyItemMetaToBoards(new Map([[itemId, meta]]), targetBoardId)
  }

  /**
   * Copy synaesthetic metadata onto every saved board that pins these items, in one read and at
   * most one save per board. Returns the ids of the boards that changed.
   */
  async applyItemMetaToBoards(metas: Map<string, SynaestheticMeta>, targetBoardId?: string): Promise<string[]> {
    if (metas.size === 0) return []
    const { docs } = await this.listBoards()
    const normTarget = targetBoardId ? normalizeBoardId(targetBoardId) : null
    const changedIds: string[] = []
    for (const doc of docs) {
      if (normTarget && doc.id !== normTarget) continue
      let changed = false
      const nextItems = doc.items.map((item) => {
        const meta = metas.get(item.id)
        if (!meta) return item
        changed = true
        return {
          ...item,
          meta,
          tags: [...new Set([...(item.tags ?? []), ...meta.tags])],
        }
      })
      if (changed) {
        await this.saveBoard({ ...doc, items: nextItems })
        changedIds.push(doc.id)
      }
    }
    return changedIds
  }

  /** Pin an ingested item onto a Moodboard (creating it if needed) and sync. */
  async pinItemToBoard(boardId: string, item: ReferenceItem, note = ""): Promise<MoodboardDoc> {
    const normId = normalizeBoardId(boardId)
    const { docs } = await this.listBoards()
    const existing = docs.find((b) => b.id === normId)
    const base: MoodboardDoc = existing ?? {
      id: normId,
      name: normId.replace(/^moodboard:/, "").replace(/-/g, " "),
      direction: "",
      tags: [],
      items: [],
      boardPalette: [],
      updatedAt: new Date().toISOString(),
    }
    const nextPinned: PinnedReference = {
      ...item,
      note,
      pinnedAt: new Date().toISOString(),
    }
    const nextItems = [nextPinned, ...base.items.filter((i) => i.id !== item.id)]
    const saved = await this.saveBoard({ ...base, items: nextItems })
    return saved.doc
  }

  async removeBoard(id: string): Promise<{ ok: boolean; source: StorageSource }> {
    const norm = normalizeBoardId(id)
    const local = this.readLocal()
    local.delete(norm)
    this.writeLocal(local)

    if (!this.hub) return { ok: true, source: "local" }
    const base = this.hub.url.replace(/\/$/, "")
    try {
      const del = await this.fetchImpl(`${base}/entities/${encodeURIComponent(norm)}`, {
        method: "DELETE",
        headers: hubHeaders(this.hub),
        signal: AbortSignal.timeout(1500),
      })
      if (del.ok || del.status === 404) return { ok: true, source: "trellis-hub" }
      const put = await this.fetchImpl(`${base}/entities/${encodeURIComponent(norm)}`, {
        method: "PUT",
        headers: hubHeaders(this.hub),
        body: JSON.stringify({ archived: true }),
        signal: AbortSignal.timeout(1500),
      })
      return { ok: true, source: put.ok ? "trellis-hub" : "local" }
    } catch {
      return { ok: true, source: "local" }
    }
  }

  /** Fetch StyleGuide entities created by turtle-palette from Trellis Hub or local fallback. */
  async listStyleGuides(): Promise<StyleGuideSummary[]> {
    const byId = new Map<string, StyleGuideSummary>()

    // Also read turtle-palette's local cache as fallback
    const xdg = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
    const paletteLocal = join(xdg, "turtleos", "palette", "styleguides.json")
    if (existsSync(paletteLocal)) {
      try {
        const raw = JSON.parse(readFileSync(paletteLocal, "utf8")) as StyleGuideSummary[]
        for (const sg of raw) {
          if (sg?.id && Array.isArray(sg.swatches)) byId.set(sg.id, sg)
        }
      } catch {}
    }

    if (this.hub) {
      try {
        const url = new URL(`${this.hub.url.replace(/\/$/, "")}/entities`)
        url.searchParams.set("type", "StyleGuide")
        url.searchParams.set("limit", "100")
        const res = await this.fetchImpl(url.toString(), {
          headers: hubHeaders(this.hub),
          signal: AbortSignal.timeout(1500),
        })
        if (res.ok) {
          const body = await res.json()
          for (const ent of hubEntityList(body)) {
            const attrs = hubEntityAttrs(ent)
            const swatches = asJson<unknown>(attrs.swatches)
            if (attrs.archived === true || !Array.isArray(swatches)) continue
            byId.set(ent.id, {
              id: ent.id,
              name: typeof attrs.name === "string" ? attrs.name : ent.id,
              direction: typeof attrs.direction === "string" ? attrs.direction : undefined,
              swatches: swatches as StyleGuideSummary["swatches"],
            })
          }
        }
      } catch {}
    }

    return [...byId.values()]
  }
}
