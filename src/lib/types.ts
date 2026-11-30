export type ReferenceSource = "local" | "upload" | "url" | "arena" | "same-energy"

export interface SynaestheticMeta {
  description: string
  mood: string
  feeling: string
  textures: string[]
  lighting: string
  synaesthesia: {
    keySignature: string
    tempo: string
    sonicProfile: string
    temperature: string
    tactileWeight: string
    season: string
  }
  tags: string[]
  model: string
  analyzedAt: string
}

export interface OllamaModelInfo {
  name: string
  sizeBytes: number
  sizeGb: number
  loaded: boolean
  recommended: boolean
  warning?: string
}

export interface VisionStatus {
  ollamaReachable: boolean
  availableMemMb: number | null
  models: OllamaModelInfo[]
  selectedModel: string | null
  loadedModels: string[]
  analyzedCount: number
  batchRunning: boolean
  batchDone: number
  batchTotal: number
  lastError: string | null
}

export interface ReferenceItem {
  id: string
  source: ReferenceSource
  title: string
  thumbUrl: string
  imageUrl: string
  sourceUrl?: string
  pageUrl?: string
  author?: string
  path?: string
  width?: number
  height?: number
  palette: string[]
  tags: string[]
  meta?: SynaestheticMeta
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
