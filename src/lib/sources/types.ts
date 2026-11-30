import type { ReferenceItem } from "../types"

export interface ExternalSearchResult {
  source: "arena" | "same-energy"
  items: ReferenceItem[]
  error?: string
}

export interface VisualSourceAdapter {
  readonly id: "arena" | "same-energy"
  search(query: string, limit?: number): Promise<ExternalSearchResult>
}
