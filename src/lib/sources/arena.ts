import type { ReferenceItem } from "../types"
import type { ExternalSearchResult, VisualSourceAdapter } from "./types"

interface ArenaBlock {
  id: number
  title?: string | null
  class?: string
  user?: { username?: string; full_name?: string }
  image?: {
    original?: { url?: string }
    display?: { url?: string }
    thumb?: { url?: string }
    square?: { url?: string }
  } | null
  source?: { url?: string } | null
}

function blockToRef(b: ArenaBlock): ReferenceItem | null {
  const thumb = b.image?.display?.url || b.image?.thumb?.url || b.image?.square?.url
  const full = b.image?.original?.url || thumb
  if (!thumb || !full) return null
  return {
    id: `arena:${b.id}`,
    source: "arena",
    title: (b.title || "").trim() || `Are.na #${b.id}`,
    thumbUrl: thumb,
    imageUrl: full,
    sourceUrl: b.source?.url || `https://www.are.na/block/${b.id}`,
    author: b.user?.full_name || b.user?.username,
    palette: [],
    tags: ["arena"],
  }
}

function parseArenaChannelSlug(query: string): string | null {
  const trimmed = query.trim()
  if (trimmed.startsWith("channel:")) {
    return trimmed.slice("channel:".length).trim() || null
  }
  const match = trimmed.match(/are\.na\/[^/]+\/([a-z0-9-]+)(?:[/?#]|$)/i)
  return match ? match[1]! : null
}

export class ArenaAdapter implements VisualSourceAdapter {
  readonly id = "arena" as const

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async search(query: string, limit = 24): Promise<ExternalSearchResult> {
    const clean = query.trim()
    if (!clean) return { source: "arena", items: [] }

    try {
      const channelSlug = parseArenaChannelSlug(clean)
      const url = channelSlug
        ? `https://api.are.na/v2/channels/${encodeURIComponent(channelSlug)}/contents?per=${Math.min(50, limit)}`
        : `https://api.are.na/v2/search/blocks?q=${encodeURIComponent(clean)}&per=${Math.min(50, limit)}`

      const res = await this.fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      })
      if (!res.ok) {
        return { source: "arena", items: [], error: `Are.na HTTP ${res.status}` }
      }
      const data = (await res.json()) as { blocks?: ArenaBlock[]; contents?: ArenaBlock[] }
      const rawBlocks = data.contents ?? data.blocks ?? []
      const items = rawBlocks
        .map(blockToRef)
        .filter((r): r is ReferenceItem => r !== null)
        .slice(0, limit)
      return { source: "arena", items }
    } catch (err) {
      return {
        source: "arena",
        items: [],
        error: err instanceof Error ? err.message : "Are.na request failed",
      }
    }
  }
}
