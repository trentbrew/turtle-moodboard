import { existsSync, readFileSync } from "node:fs"
import type { OllamaModelInfo, SynaestheticMeta } from "./types"

const DEFAULT_OLLAMA_URL = process.env.OLLAMA_HOST || "http://127.0.0.1:11434"
const MIN_SAFE_MEM_MB = 1200

const VISION_NAME_PATTERNS: ReadonlyArray<{ re: RegExp; weight: number }> = [
  { re: /moondream/i, weight: 100 },
  { re: /qwen2\.?5-?vl.*:3b|qwen3-?vl.*:[24]b/i, weight: 95 },
  { re: /minicpm-v/i, weight: 90 },
  { re: /gemma3:(4b|12b)|gemma4:e[24]b/i, weight: 85 },
  { re: /llama3\.2-vision/i, weight: 70 },
  { re: /llava/i, weight: 65 },
  { re: /qwen.*vl/i, weight: 60 },
  { re: /gemma4:latest/i, weight: 50 },
  { re: /gemma4/i, weight: 40 },
]

export const SYNAESTHETIC_SCHEMA = {
  type: "object",
  properties: {
    description: { type: "string" },
    mood: { type: "string" },
    feeling: { type: "string" },
    textures: { type: "array", items: { type: "string" } },
    lighting: { type: "string" },
    synaesthesia: {
      type: "object",
      properties: {
        keySignature: { type: "string" },
        tempo: { type: "string" },
        sonicProfile: { type: "string" },
        temperature: { type: "string" },
        tactileWeight: { type: "string" },
        season: { type: "string" },
      },
      required: ["keySignature", "tempo", "sonicProfile", "temperature", "tactileWeight", "season"],
    },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["description", "mood", "feeling", "textures", "lighting", "synaesthesia", "tags"],
} as const

const ANALYSIS_PROMPT = `Analyze this visual reference for an art direction & design moodboard.
Be concise, evocative, and concrete (no filler). Return JSON matching the schema:
- description: 1-2 sentences describing subject, framing, and visual character.
- mood: 2-4 words capturing atmosphere (e.g. "quiet melancholic stillness").
- feeling: short emotional register phrase (e.g. "grounded nostalgia, subtle tension").
- textures: 3-5 tactile surface/material descriptors (e.g. ["35mm film grain", "raw concrete", "matte linen"]).
- lighting: short lighting & contrast summary (e.g. "low-angle diffused dusk light").
- synaesthesia: translate the visual energy into sensory/musical equivalents:
  - keySignature: musical key & mode (e.g. "F# minor", "D Dorian", "Eb major").
  - tempo: musical tempo feel (e.g. "72 BPM · unhurried", "118 BPM · crisp").
  - sonicProfile: 2-4 instruments/sound textures (e.g. "felt piano, warm tape hiss, distant sub-bass").
  - temperature: thermal quality (e.g. "cool mineral", "sun-baked amber").
  - tactileWeight: physical weight/density (e.g. "heavy & grounded", "airy & translucent").
  - season: time of day / season (e.g. "late autumn overcast").
- tags: 5-8 concise lowercase search tags.`

export function readAvailableMemMb(procMemPath = "/proc/meminfo"): number | null {
  try {
    if (!existsSync(procMemPath)) return null
    const raw = readFileSync(procMemPath, "utf8")
    const match = raw.match(/^MemAvailable:\s+(\d+)\s+kB$/m)
    if (!match) return null
    return Math.round(Number(match[1]) / 1024)
  } catch {
    return null
  }
}

export function rankVisionModel(name: string, sizeBytes: number): { score: number; warning?: string } {
  const sizeGb = sizeBytes / 1024 ** 3
  // Never auto-select huge models (>12 GB) that would thrash swap on 15 GiB RAM
  if (sizeGb > 12) {
    return { score: -1, warning: `${sizeGb.toFixed(1)} GB — too heavy for 15 GiB RAM` }
  }
  for (const pat of VISION_NAME_PATTERNS) {
    if (pat.re.test(name)) {
      const sizeBonus = Math.max(0, 12 - sizeGb)
      return {
        score: pat.weight + sizeBonus,
        warning: sizeGb > 7 ? `${sizeGb.toFixed(1)} GB — tight on 15 GiB RAM; keep_alive capped to 30s` : undefined,
      }
    }
  }
  return { score: 0 }
}

/** Encode a local image into a small 320px JPEG base64 string for fast low-token vision inference. */
export async function imageFileToJpegBase64(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null
  const proc = Bun.spawn(
    ["magick", `${filePath}[0]`, "-auto-orient", "-thumbnail", "320x320>", "-quality", "82", "jpeg:-"],
    { stdout: "pipe", stderr: "ignore" },
  )
  const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const code = await proc.exited
  if (code !== 0 || bytes.length === 0) return null
  return Buffer.from(bytes).toString("base64")
}

export function normalizeSynaestheticMeta(raw: unknown, model: string): SynaestheticMeta {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const syn = (obj.synaesthesia && typeof obj.synaesthesia === "object" ? obj.synaesthesia : {}) as Record<
    string,
    unknown
  >
  const str = (v: unknown, fallback = "") => (typeof v === "string" ? v.trim() : fallback)
  const strArr = (v: unknown) =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 10)
      : []

  return {
    description: str(obj.description, "Visual reference."),
    mood: str(obj.mood, "atmospheric"),
    feeling: str(obj.feeling, "balanced"),
    textures: strArr(obj.textures),
    lighting: str(obj.lighting, "natural"),
    synaesthesia: {
      keySignature: str(syn.keySignature, "C minor"),
      tempo: str(syn.tempo, "84 BPM"),
      sonicProfile: str(syn.sonicProfile, "ambient pad"),
      temperature: str(syn.temperature, "neutral"),
      tactileWeight: str(syn.tactileWeight, "medium"),
      season: str(syn.season, "overcast"),
    },
    tags: strArr(obj.tags).map((t) => t.toLowerCase()),
    model,
    analyzedAt: new Date().toISOString(),
  }
}

export class VisionAnalyzer {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_OLLAMA_URL).replace(/\/$/, "")
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  async inspectOllama(): Promise<{
    reachable: boolean
    models: OllamaModelInfo[]
    loadedModels: string[]
    selectedModel: string | null
  }> {
    try {
      const [tagsRes, psRes] = await Promise.all([
        this.fetchImpl(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(1500) }),
        this.fetchImpl(`${this.baseUrl}/api/ps`, { signal: AbortSignal.timeout(1500) }).catch(() => null),
      ])
      if (!tagsRes.ok) {
        return { reachable: false, models: [], loadedModels: [], selectedModel: null }
      }

      const tagsJson = (await tagsRes.json()) as {
        models?: Array<{ name?: string; size?: number }>
      }
      const psJson = psRes && psRes.ok ? ((await psRes.json()) as { models?: Array<{ name?: string }> }) : {}
      const loadedSet = new Set((psJson.models ?? []).map((m) => m.name).filter((n): n is string => Boolean(n)))

      const scored = (tagsJson.models ?? [])
        .filter((m): m is { name: string; size: number } => typeof m.name === "string")
        .map((m) => {
          const sizeBytes = Number(m.size) || 0
          const { score, warning } = rankVisionModel(m.name, sizeBytes)
          return {
            score,
            info: {
              name: m.name,
              sizeBytes,
              sizeGb: Number((sizeBytes / 1024 ** 3).toFixed(1)),
              loaded: loadedSet.has(m.name),
              recommended: score >= 40,
              warning,
            } satisfies OllamaModelInfo,
          }
        })
        .sort((a, b) => b.score - a.score)

      const envOverride = process.env.TURTLE_MOODBOARD_VISION_MODEL
      const best =
        (envOverride && scored.find((s) => s.info.name === envOverride)?.info.name) ||
        scored.find((s) => s.score > 0)?.info.name ||
        null

      return {
        reachable: true,
        models: scored.map((s) => s.info),
        loadedModels: [...loadedSet],
        selectedModel: best,
      }
    } catch {
      return { reachable: false, models: [], loadedModels: [], selectedModel: null }
    }
  }

  async unloadModel(model: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, keep_alive: 0 }),
        signal: AbortSignal.timeout(3000),
      })
      return res.ok
    } catch {
      return false
    }
  }

  async analyzeBase64(opts: {
    imageBase64: string
    model?: string
    paletteHint?: string[]
    availableMemMb?: number | null
  }): Promise<SynaestheticMeta> {
    const avail = opts.availableMemMb === undefined ? readAvailableMemMb() : opts.availableMemMb
    const status = await this.inspectOllama()
    if (!status.reachable) {
      throw new Error("Ollama is not reachable at " + this.baseUrl)
    }

    const chosenModel = opts.model || status.selectedModel
    if (!chosenModel) {
      throw new Error("No vision-capable Ollama model found (try: ollama pull moondream)")
    }

    const alreadyLoaded = status.loadedModels.includes(chosenModel)
    const modelInfo = status.models.find((m) => m.name === chosenModel)
    if (!alreadyLoaded && avail !== null && avail < MIN_SAFE_MEM_MB) {
      throw new Error(
        `Low free RAM (${avail} MiB available < ${MIN_SAFE_MEM_MB} MiB safety floor); close apps or unload models first`,
      )
    }
    if (modelInfo && modelInfo.sizeGb > 12 && !opts.model) {
      throw new Error(`Refusing to auto-load ${chosenModel} (${modelInfo.sizeGb} GB)`)
    }

    const paletteNote =
      opts.paletteHint && opts.paletteHint.length > 0
        ? `\nExtracted palette swatches: ${opts.paletteHint.join(", ")}.`
        : ""

    const res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: chosenModel,
        stream: false,
        think: false,
        keep_alive: "30s",
        format: SYNAESTHETIC_SCHEMA,
        options: {
          num_ctx: 2048,
          num_predict: 320,
          num_thread: 2,
          temperature: 0.35,
        },
        messages: [
          {
            role: "user",
            content: `${ANALYSIS_PROMPT}${paletteNote}`,
            images: [opts.imageBase64],
          },
        ],
      }),
      signal: AbortSignal.timeout(90_000),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      throw new Error(`Ollama ${res.status}: ${detail.slice(0, 180)}`)
    }

    const data = (await res.json()) as {
      message?: { content?: string }
      response?: string
    }
    const rawText = (data.message?.content ?? data.response ?? "").trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      const jsonMatch = rawText.match(/\{[\s\S]*\}/)
      if (!jsonMatch) throw new Error("Vision model returned non-JSON output")
      parsed = JSON.parse(jsonMatch[0]!)
    }
    return normalizeSynaestheticMeta(parsed, chosenModel)
  }
}
