export type ReferenceSource = "local" | "upload" | "url" | "arena" | "same-energy"

export interface ReferenceItem {
  id: string
  source: ReferenceSource
  title: string
  thumbUrl: string
  imageUrl: string
  sourceUrl?: string
  author?: string
  path?: string
  width?: number
  height?: number
  palette: string[]
  tags: string[]
  score?: number
  similarityReason?: string
}

export interface PinnedReference extends ReferenceItem {
  note: string
  pinnedAt: string
}

export interface MoodboardDoc {
  id: string
  name: string
  direction: string
  tags: string[]
  linkedStyleGuideId?: string
  items: PinnedReference[]
  boardPalette: string[]
  updatedAt: string
}

export interface StyleGuideSummary {
  id: string
  name: string
  direction?: string
  swatches: Array<{ hex: string; name?: string; role?: string }>
}

export interface IndexStatus {
  totalCatalogImages: number
  indexedImages: number
  semanticEmbeddings: number
  semanticAvailable: boolean
  indexing: boolean
  lastSyncedAt: string | null
  lastError: string | null
}
