import type { ReferenceItem } from "../types"
import type { ExternalSearchResult, VisualSourceAdapter } from "./types"

interface SameEnergyResult {
  id?: string
  sha1?: string
  prefix?: string
  width?: number
  height?: number
  title?: string
  metadata?: {
    source?: string
    title?: string
    url?: string
    caption?: string
  }
}

function buildSameEnergyThumbUrl(item: SameEnergyResult): string | null {
  if (!item.sha1) return null
  const prefix = item.prefix || item.sha1.slice(0, 2)
  return `https://blobcdn.same.energy/thumbnails/blobs/${prefix}/${item.sha1}`
}

export class SameEnergyAdapter implements VisualSourceAdapter {
  readonly id = "same-energy" as const

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async search(query: string, limit = 24): Promise<ExternalSearchResult> {
    const clean = query.trim()
    if (!clean) return { source: "same-energy", items: [] }

    try {
      const url = new URL("https://imageapi.same.energy/search")
      url.searchParams.set("text", clean)
      url.searchParams.set("n", String(Math.min(40, limit)))

      const res = await this.fetchImpl(url.toString(), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      })
      if (!res.ok) {
        return { source: "same-energy", items: [], error: `Same Energy HTTP ${res.status}` }
      }
      const data = (await res.json()) as { results?: SameEnergyResult[] }
      const items: ReferenceItem[] = []
      for (const r of data.results ?? []) {
        const thumbUrl = buildSameEnergyThumbUrl(r)
        if (!thumbUrl) continue
        items.push({
          id: `same-energy:${r.id ?? r.sha1}`,
          source: "same-energy",
          title: r.metadata?.title || r.metadata?.caption || r.title || "Same Energy Ref",
          thumbUrl,
          imageUrl: thumbUrl,
          sourceUrl: r.metadata?.url || (r.id ? `https://same.energy/i/${r.id}` : undefined),
          width: r.width,
          height: r.height,
          palette: [],
          tags: ["same-energy"],
        })
      }
      return { source: "same-energy", items: items.slice(0, limit) }
    } catch (err) {
      return {
        source: "same-energy",
        items: [],
        error: err instanceof Error ? err.message : "Same Energy unreachable",
      }
    }
  }
}
