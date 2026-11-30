import type { ReferenceItem } from "../types"

export type ExternalSource = "arena" | "same-energy" | "pinterest"

export interface ExternalSearchResult {
  source: ExternalSource
  items: ReferenceItem[]
  error?: string
}

export interface VisualSourceAdapter {
  readonly id: ExternalSource
  search(query: string, limit?: number): Promise<ExternalSearchResult>
}
