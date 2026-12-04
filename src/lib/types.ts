export type ReferenceSource = "local" | "upload" | "url" | "arena" | "same-energy" | "pinterest" | "video"

export type VisionProviderId = "gemini" | "openai" | "anthropic" | "agy" | "ollama"

export interface VisionProviderInfo {
  id: VisionProviderId
  label: string
  available: boolean
  defaultModel: string
  kind: "cloud" | "local"
}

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
  tension?: string
  observation?: string
  model: string
  analyzedAt: string
}

export interface FroggoCritique {
  thesis: string
  direction: string
  tensions: string[]
  systemsAndMaterials: string[]
  missingCounterweight: string
  tags: string[]
  voiceNote: string
  model: string
  curatedAt: string
}

export interface OllamaModelInfo {
  name: string
  sizeBytes: number
  sizeGb: number
  loaded: boolean
  recommended: boolean
  warning?: string
}

/** Background vision queue state (src/lib/vision-queue.ts). */
export interface VisionQueueStatus {
  enabled: boolean
  running: boolean
  stopped: boolean
  pausedUntil: string | null
  /** Items processed in the current (or last) run. */
  done: number
  /** Items that run found waiting when it started. */
  total: number
  pending: number
  waitingRetry: number
  failed: number
  skipped: number
  boardsAwaitingCritique: number
  lastError: string | null
}

export interface VisionStatus {
  provider: VisionProviderId
  providers: VisionProviderInfo[]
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
  queue?: VisionQueueStatus
}

export interface VideoKeyframe {
  frameId: string
  timestampSec: number
  thumbUrl: string
  palette: string[]
}

export interface VideoReference {
  id: string
  title: string
  channel?: string
  durationSec: number
  width?: number
  height?: number
  sourceUrl: string
  localPath: string
  posterUrl: string
  sheetUrl: string
  keyframes: VideoKeyframe[]
  colorScript: string[]
  transcriptExcerpt?: string
  tags: string[]
  meta?: SynaestheticMeta
  createdAt: string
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
  videoId?: string
  timestampSec?: number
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
  critique?: FroggoCritique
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
