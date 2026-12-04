import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
  FroggoCritique,
  MoodboardDoc,
  OllamaModelInfo,
  SynaestheticMeta,
  VisionProviderId,
  VisionProviderInfo,
} from "./types"

const DEFAULT_OLLAMA_URL = process.env.OLLAMA_HOST || "http://127.0.0.1:11434"
const MIN_SAFE_MEM_MB = 1200

export const DEFAULT_CLOUD_MODELS: Record<Exclude<VisionProviderId, "ollama">, string> = {
  gemini: process.env.TURTLE_MOODBOARD_GEMINI_MODEL || "gemini-2.5-flash-lite",
  openai: process.env.TURTLE_MOODBOARD_OPENAI_MODEL || "gpt-4o-mini",
  anthropic: process.env.TURTLE_MOODBOARD_ANTHROPIC_MODEL || "claude-3-5-haiku-latest",
  agy: process.env.TURTLE_MOODBOARD_AGY_MODEL || "gemini-4-hydrogen-low",
}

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
    tension: { type: "string" },
    observation: { type: "string" },
  },
  required: ["description", "mood", "feeling", "textures", "lighting", "synaesthesia", "tags", "tension", "observation"],
} as const

export const FROGGO_BOARD_SCHEMA = {
  type: "object",
  properties: {
    thesis: { type: "string" },
    direction: { type: "string" },
    tensions: { type: "array", items: { type: "string" } },
    systemsAndMaterials: { type: "array", items: { type: "string" } },
    missingCounterweight: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    voiceNote: { type: "string" },
  },
  required: ["thesis", "direction", "tensions", "systemsAndMaterials", "missingCounterweight", "tags", "voiceNote"],
} as const

const ANALYSIS_PROMPT = `Analyze this visual reference for an art direction & design moodboard through the lens of Jean Froggo — an attentive, multidisciplinary critic drawing on Art & Design, Engineering, Science, Music, Philosophy, and History.
Be concise, evocative, and anchored in visible evidence (no filler, no invented biography). Return valid JSON matching the schema:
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
- tags: 5-8 concise lowercase search tags.
- tension: the central visual, material, or emotional contradiction beneath the composition (3-8 words, e.g. "monastic stillness vs. industrial hardware").
- observation: 1 sharp sentence on what is structurally or emotionally at stake (how form, material intelligence, or deliberate absence makes the piece resonate).`

const FROGGO_BOARD_PROMPT = `You are Jean Froggo — a thoughtful, ribbeting art critic and polymath interpreter of worlds (drawing across Art & Design, Engineering, Science, Music, Philosophy, and History).
Principles: Look longer. Find the structure beneath the chaos. Recognize that beauty and truth are not always companions. Ground emotional possibilities in visual evidence, and leave room for mystery.

Synthesize the entire moodboard below into a crisp curatorial reading. Return valid JSON matching the schema:
- thesis: 1-2 sentences naming the "invisible architecture" connecting this collection as a whole.
- direction: 1-2 concrete art-direction sentences summarizing palette, material intelligence, lighting, and pacing for a designer building from this board.
- tensions: 2-4 concise productive contradictions or polarities running across the pins.
- systemsAndMaterials: 2-4 recurring structural, engineering, acoustic, or compositional principles at work.
- missingCounterweight: 1 sentence naming what is deliberately absent—or what contrasting element would sharpen the collection's stakes.
- tags: 5-8 concise lowercase board-level tags.
- voiceNote: 1 short, wry, perceptive Jean Froggo closing remark leaving the conversation open.`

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

/** Encode a local image into a small JPEG base64 string for fast low-token vision inference. */
export async function imageFileToJpegBase64(filePath: string, maxDim = 320): Promise<string | null> {
  if (!existsSync(filePath)) return null
  const proc = Bun.spawn(
    ["magick", `${filePath}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "82", "jpeg:-"],
    { stdout: "pipe", stderr: "ignore" },
  )
  const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const code = await proc.exited
  if (code !== 0 || bytes.length === 0) return null
  return Buffer.from(bytes).toString("base64")
}

/** Build a compact 4xN contact-sheet JPEG base64 from up to 12 evenly sampled local thumbnails. */
export async function buildContactSheetBase64(filePaths: string[], maxTiles = 12): Promise<string | null> {
  const existing = filePaths.filter((p) => existsSync(p))
  if (existing.length === 0) return null
  const sampled: string[] = []
  if (existing.length <= maxTiles) {
    sampled.push(...existing)
  } else {
    for (let i = 0; i < maxTiles; i++) {
      const idx = Math.floor((i * existing.length) / maxTiles)
      sampled.push(existing[idx]!)
    }
  }
  const proc = Bun.spawn(
    [
      "magick",
      "montage",
      ...sampled.map((p) => `${p}[0]`),
      "-auto-orient",
      "-thumbnail",
      "160x160^",
      "-gravity",
      "center",
      "-extent",
      "160x160",
      "-tile",
      "4x",
      "-geometry",
      "+2+2",
      "-background",
      "#0b0c0e",
      "-quality",
      "80",
      "jpeg:-",
    ],
    { stdout: "pipe", stderr: "ignore" },
  )
  const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const code = await proc.exited
  if (code !== 0 || bytes.length === 0) return null
  return Buffer.from(bytes).toString("base64")
}

function parseJsonFromText(rawText: string): unknown {
  const clean = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
  try {
    return JSON.parse(clean)
  } catch {
    const jsonMatch = clean.match(/\{[\s\S]*\}/)
    if (!jsonMatch) throw new Error("Vision model returned non-JSON output")
    return JSON.parse(jsonMatch[0]!)
  }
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
    ...(str(obj.tension) ? { tension: str(obj.tension) } : {}),
    ...(str(obj.observation) ? { observation: str(obj.observation) } : {}),
    model,
    analyzedAt: new Date().toISOString(),
  }
}

export function normalizeFroggoCritique(raw: unknown, model: string): FroggoCritique {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const str = (v: unknown, fallback = "") => (typeof v === "string" ? v.trim() : fallback)
  const strArr = (v: unknown, limit = 6) =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, limit)
      : []

  return {
    thesis: str(obj.thesis, "A collection held together by quiet structural affinities."),
    direction: str(obj.direction, "Tactile contrast balanced by measured negative space."),
    tensions: strArr(obj.tensions, 5),
    systemsAndMaterials: strArr(obj.systemsAndMaterials, 5),
    missingCounterweight: str(obj.missingCounterweight, "A deliberate point of raw friction could sharpen the stakes."),
    tags: strArr(obj.tags, 8).map((t) => t.toLowerCase()),
    voiceNote: str(obj.voiceNote, "Look longer — the quietest detail on the wall may be carrying the room."),
    model,
    curatedAt: new Date().toISOString(),
  }
}

export type AgyRunner = (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

async function defaultAgyRunner(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

const AGY_BATCH_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          ...SYNAESTHETIC_SCHEMA.properties,
        },
        required: ["id", ...SYNAESTHETIC_SCHEMA.required],
      },
    },
  },
  required: ["items"],
} as const

export interface VisionAnalyzerConfig {
  baseUrl?: string
  fetchImpl?: typeof fetch
  env?: Record<string, string | undefined>
  agyBin?: string | null
  agyRunner?: AgyRunner
}

export class VisionAnalyzer {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly env: Record<string, string | undefined>
  private readonly agyBin: string | null
  private readonly agyRunner: AgyRunner

  constructor(opts: VisionAnalyzerConfig = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_OLLAMA_URL).replace(/\/$/, "")
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.env = opts.env ?? process.env
    this.agyBin =
      opts.agyBin !== undefined
        ? opts.agyBin
        : opts.env
          ? opts.env.TURTLE_MOODBOARD_AGY_BIN || null
          : this.env.TURTLE_MOODBOARD_AGY_BIN || Bun.which("agy") || null
    this.agyRunner = opts.agyRunner ?? defaultAgyRunner
  }

  private apiKeys() {
    return {
      gemini: this.env.GEMINI_API_KEY || this.env.GOOGLE_API_KEY,
      openai: this.env.OPENAI_API_KEY,
      anthropic: this.env.ANTHROPIC_API_KEY,
    }
  }

  listProviders(ollamaReachable: boolean): { providers: VisionProviderInfo[]; defaultProvider: VisionProviderId } {
    const keys = this.apiKeys()
    const providers: VisionProviderInfo[] = [
      {
        id: "gemini",
        label: "Gemini 2.5 Flash-Lite (Cloud)",
        available: Boolean(keys.gemini),
        defaultModel: DEFAULT_CLOUD_MODELS.gemini,
        kind: "cloud",
      },
      {
        id: "openai",
        label: "OpenAI Vision (Cloud)",
        available: Boolean(keys.openai),
        defaultModel: DEFAULT_CLOUD_MODELS.openai,
        kind: "cloud",
      },
      {
        id: "anthropic",
        label: "Claude Vision (Cloud)",
        available: Boolean(keys.anthropic),
        defaultModel: DEFAULT_CLOUD_MODELS.anthropic,
        kind: "cloud",
      },
      {
        id: "agy",
        label: "Antigravity CLI (agy · Flash)",
        available: Boolean(this.agyBin),
        defaultModel: DEFAULT_CLOUD_MODELS.agy,
        kind: "cloud",
      },
      {
        id: "ollama",
        label: "Ollama (Local)",
        available: ollamaReachable,
        defaultModel: "gemma4:latest",
        kind: "local",
      },
    ]

    const envPref = this.env.TURTLE_MOODBOARD_VISION_PROVIDER as VisionProviderId | undefined
    if (envPref && providers.some((p) => p.id === envPref && p.available)) {
      return { providers, defaultProvider: envPref }
    }
    const firstAvail = providers.find((p) => p.available)?.id ?? "ollama"
    return { providers, defaultProvider: firstAvail }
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

      const envOverride = this.env.TURTLE_MOODBOARD_VISION_MODEL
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

  private async runGeminiJson(
    prompt: string,
    schema: unknown,
    model: string,
    imageBase64?: string,
  ): Promise<{ raw: unknown; model: string }> {
    const key = this.apiKeys().gemini
    if (!key) throw new Error("GEMINI_API_KEY not configured")
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`
    const parts: Array<Record<string, unknown>> = [{ text: prompt }]
    if (imageBase64) parts.push({ inlineData: { mimeType: "image/jpeg", data: imageBase64 } })

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.35,
          responseMimeType: "application/json",
          responseSchema: schema,
        },
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      throw new Error(`Gemini ${res.status}: ${detail.slice(0, 180)}`)
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
    }
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text ?? ""
    return { raw: parseJsonFromText(text), model }
  }

  private async runOpenAIJson(
    prompt: string,
    model: string,
    imageBase64?: string,
  ): Promise<{ raw: unknown; model: string }> {
    const key = this.apiKeys().openai
    if (!key) throw new Error("OPENAI_API_KEY not configured")
    const content: Array<Record<string, unknown>> = [{ type: "text", text: `${prompt}\nRespond strictly with JSON.` }]
    if (imageBase64) {
      content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}`, detail: "low" } })
    }
    const res = await this.fetchImpl("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.35,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content }],
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      throw new Error(`OpenAI ${res.status}: ${detail.slice(0, 180)}`)
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const text = json.choices?.[0]?.message?.content ?? ""
    return { raw: parseJsonFromText(text), model }
  }

  private async runAnthropicJson(
    prompt: string,
    model: string,
    imageBase64?: string,
  ): Promise<{ raw: unknown; model: string }> {
    const key = this.apiKeys().anthropic
    if (!key) throw new Error("ANTHROPIC_API_KEY not configured")
    const content: Array<Record<string, unknown>> = []
    if (imageBase64) {
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: imageBase64 } })
    }
    content.push({ type: "text", text: `${prompt}\nReturn ONLY raw JSON matching the schema.` })

    const res = await this.fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 768,
        temperature: 0.35,
        messages: [{ role: "user", content }],
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      throw new Error(`Anthropic ${res.status}: ${detail.slice(0, 180)}`)
    }
    const json = (await res.json()) as { content?: Array<{ text?: string }> }
    const text = json.content?.[0]?.text ?? ""
    return { raw: parseJsonFromText(text), model }
  }

  private async runOllamaJson(
    prompt: string,
    schema: unknown,
    imageBase64?: string,
    model?: string,
    availableMemMb?: number | null,
  ): Promise<{ raw: unknown; model: string }> {
    const avail = availableMemMb === undefined ? readAvailableMemMb() : availableMemMb
    const status = await this.inspectOllama()
    if (!status.reachable) {
      throw new Error("Ollama is not reachable at " + this.baseUrl)
    }

    const chosenModel = model || status.selectedModel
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
    if (modelInfo && modelInfo.sizeGb > 12 && !model) {
      throw new Error(`Refusing to auto-load ${chosenModel} (${modelInfo.sizeGb} GB)`)
    }

    const message: Record<string, unknown> = { role: "user", content: prompt }
    if (imageBase64) message.images = [imageBase64]

    const res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: chosenModel,
        stream: false,
        think: false,
        keep_alive: "30s",
        format: schema,
        options: {
          num_ctx: imageBase64 ? 2048 : 4096,
          num_predict: imageBase64 ? 320 : 512,
          num_thread: 2,
          temperature: 0.35,
        },
        messages: [message],
      }),
      signal: AbortSignal.timeout(90_000),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      throw new Error(`Ollama ${res.status}: ${detail.slice(0, 180)}`)
    }

    const data = (await res.json()) as { message?: { content?: string }; response?: string }
    const rawText = data.message?.content ?? data.response ?? ""
    return { raw: parseJsonFromText(rawText), model: chosenModel }
  }

  private async invokeAgy(
    prompt: string,
    schema: unknown,
    dirs: string[],
    model: string,
  ): Promise<unknown> {
    if (!this.agyBin) throw new Error("Antigravity CLI (agy) not found on PATH")
    const args = [
      this.agyBin,
      "--model",
      model,
      "--disable-slash-commands",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema),
    ]
    if (!/(?:-(?:low|medium|high|xhigh|minimal)|\((?:Low|Medium|High|XHigh)\))$/i.test(model)) {
      args.splice(3, 0, "--effort", "low")
    }
    for (const dir of [...new Set(dirs)]) {
      args.push("--add-dir", dir)
    }
    args.push("-p", prompt)

    const res = await this.agyRunner(args)
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 200)
      throw new Error(`agy exit ${res.exitCode}: ${detail || "failed"}`)
    }
    const envelope = parseJsonFromText(res.stdout) as {
      structured_output?: unknown
      response?: string
    }
    if (envelope && typeof envelope === "object") {
      if (envelope.structured_output !== undefined) return envelope.structured_output
      if (typeof envelope.response === "string") return parseJsonFromText(envelope.response)
    }
    return envelope
  }

  private async runAgyJson(
    prompt: string,
    schema: unknown,
    model: string,
    imageBase64?: string,
  ): Promise<{ raw: unknown; model: string }> {
    if (!imageBase64) {
      return { raw: await this.invokeAgy(prompt, schema, [], model), model }
    }
    const dir = join(tmpdir(), "turtle-moodboard-agy")
    mkdirSync(dir, { recursive: true })
    const tmpPath = join(dir, `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`)
    writeFileSync(tmpPath, Buffer.from(imageBase64, "base64"))
    try {
      const fullPrompt = `Read the image at ${tmpPath} using read_file.\n${prompt}`
      return { raw: await this.invokeAgy(fullPrompt, schema, [dir], model), model }
    } finally {
      rmSync(tmpPath, { force: true })
    }
  }

  private async runProviderJson(opts: {
    prompt: string
    schema: unknown
    imageBase64?: string
    provider?: VisionProviderId
    model?: string
    availableMemMb?: number | null
  }): Promise<{ raw: unknown; model: string }> {
    const provider = await this.resolveProvider(opts.provider)
    switch (provider) {
      case "gemini":
        return this.runGeminiJson(opts.prompt, opts.schema, opts.model || DEFAULT_CLOUD_MODELS.gemini, opts.imageBase64)
      case "openai":
        return this.runOpenAIJson(opts.prompt, opts.model || DEFAULT_CLOUD_MODELS.openai, opts.imageBase64)
      case "anthropic":
        return this.runAnthropicJson(opts.prompt, opts.model || DEFAULT_CLOUD_MODELS.anthropic, opts.imageBase64)
      case "agy":
        return this.runAgyJson(opts.prompt, opts.schema, opts.model || DEFAULT_CLOUD_MODELS.agy, opts.imageBase64)
      case "ollama":
      default:
        return this.runOllamaJson(opts.prompt, opts.schema, opts.imageBase64, opts.model, opts.availableMemMb)
    }
  }

  /** Analyze multiple local image files in a single agy turn to amortize CLI startup latency. */
  async analyzeAgyBatch(
    items: Array<{ id: string; filePath: string; paletteHint?: string[] }>,
    model?: string,
  ): Promise<Map<string, SynaestheticMeta>> {
    const chosenModel = model || DEFAULT_CLOUD_MODELS.agy
    const valid = items.filter((item) => existsSync(item.filePath))
    const out = new Map<string, SynaestheticMeta>()
    if (valid.length === 0) return out

    const lines = valid.map((item, i) => {
      const pal = item.paletteHint?.length ? ` (palette: ${item.paletteHint.join(", ")})` : ""
      return `${i + 1}. id="${item.id}" path="${item.filePath}"${pal}`
    })
    const prompt = [
      `Read each of these ${valid.length} image files using read_file (call read_file in parallel for all paths).`,
      ANALYSIS_PROMPT,
      `Return JSON matching the schema with an "items" array containing one entry per id (copy each "id" string verbatim):`,
      ...lines,
    ].join("\n")

    const dirs = valid.map((v) => dirname(v.filePath))
    const parsed = (await this.invokeAgy(prompt, AGY_BATCH_SCHEMA, dirs, chosenModel)) as {
      items?: Array<Record<string, unknown>>
    }
    for (const entry of parsed?.items ?? []) {
      const id = typeof entry?.id === "string" ? entry.id : ""
      if (!id) continue
      out.set(id, normalizeSynaestheticMeta(entry, chosenModel))
    }
    return out
  }

  async resolveProvider(requested?: VisionProviderId): Promise<VisionProviderId> {
    if (requested) return requested
    const envPref = this.env.TURTLE_MOODBOARD_VISION_PROVIDER as VisionProviderId | undefined
    if (envPref) {
      const avail = this.listProviders(true).providers.find((p) => p.id === envPref)?.available
      if (avail) return envPref
    }
    const keys = this.apiKeys()
    if (keys.gemini) return "gemini"
    if (keys.openai) return "openai"
    if (keys.anthropic) return "anthropic"
    if (this.agyBin) return "agy"
    return "ollama"
  }

  async analyzeBase64(opts: {
    imageBase64: string
    provider?: VisionProviderId
    model?: string
    paletteHint?: string[]
    extraContext?: string
    availableMemMb?: number | null
  }): Promise<SynaestheticMeta> {
    const paletteNote =
      opts.paletteHint && opts.paletteHint.length > 0
        ? `\nExtracted palette swatches: ${opts.paletteHint.join(", ")}.`
        : ""
    const extra = opts.extraContext ? `\n${opts.extraContext}` : ""
    const prompt = `${ANALYSIS_PROMPT}${paletteNote}${extra}`

    const { raw, model } = await this.runProviderJson({
      prompt,
      schema: SYNAESTHETIC_SCHEMA,
      imageBase64: opts.imageBase64,
      provider: opts.provider,
      model: opts.model,
      availableMemMb: opts.availableMemMb,
    })
    return normalizeSynaestheticMeta(raw, model)
  }

  /** Synthesize an entire MoodboardDoc into a Jean Froggo curatorial reading + art direction. */
  async curateBoardWithFroggo(opts: {
    board: MoodboardDoc
    contactSheetBase64?: string | null
    provider?: VisionProviderId
    model?: string
    availableMemMb?: number | null
  }): Promise<FroggoCritique> {
    const { board } = opts
    const itemSummaries = board.items.slice(0, 100).map((item, idx) => {
      const parts = [`${idx + 1}. "${item.title}"`]
      if (item.meta?.mood) parts.push(`mood=${item.meta.mood}`)
      if (item.meta?.feeling) parts.push(`feeling=${item.meta.feeling}`)
      if (item.meta?.tension) parts.push(`tension=${item.meta.tension}`)
      if (item.meta?.observation) parts.push(`note="${item.meta.observation}"`)
      else if (item.meta?.description) parts.push(`desc="${item.meta.description.slice(0, 120)}"`)
      if (item.meta?.synaesthesia?.keySignature) parts.push(`key=${item.meta.synaesthesia.keySignature}`)
      if (item.meta?.textures?.length) parts.push(`textures=[${item.meta.textures.slice(0, 4).join(", ")}]`)
      if (item.palette.length) parts.push(`palette=${item.palette.slice(0, 3).join("/")}`)
      return parts.join(" · ")
    })

    const prompt = [
      FROGGO_BOARD_PROMPT,
      "",
      `Board title: "${board.name}" (${board.items.length} references)`,
      board.boardPalette.length > 0 ? `Synthesized board palette: ${board.boardPalette.join(", ")}` : "",
      board.direction ? `Existing direction note: ${board.direction}` : "",
      board.tags.length > 0 ? `Existing tags: ${board.tags.join(", ")}` : "",
      opts.contactSheetBase64 ? "Attached image: 4xN visual contact sheet sampling the board wall." : "",
      "",
      "Pinned references:",
      ...(itemSummaries.length > 0 ? itemSummaries : ["(empty board)"]),
    ]
      .filter(Boolean)
      .join("\n")

    const { raw, model } = await this.runProviderJson({
      prompt,
      schema: FROGGO_BOARD_SCHEMA,
      imageBase64: opts.contactSheetBase64 ?? undefined,
      provider: opts.provider,
      model: opts.model,
      availableMemMb: opts.availableMemMb,
    })
    return normalizeFroggoCritique(raw, model)
  }

  async analyzeVideoGrid(opts: {
    gridBase64: string
    title: string
    channel?: string
    durationSec: number
    colorScript: string[]
    transcriptExcerpt?: string
    provider?: VisionProviderId
    model?: string
    availableMemMb?: number | null
  }): Promise<SynaestheticMeta> {
    const lines = [
      `This is a 2x2 temporal keyframe grid (top-left -> top-right -> bottom-left -> bottom-right) from a video.`,
      `Title: "${opts.title}"${opts.channel ? ` by ${opts.channel}` : ""} (${Math.round(opts.durationSec)}s).`,
      opts.transcriptExcerpt ? `Transcript excerpt: "${opts.transcriptExcerpt.slice(0, 600)}"` : "",
      `Evaluate temporal visual progression, editing rhythm/pacing, cinematography, lighting, textures, and synaesthetic musical feel.`,
    ]
      .filter(Boolean)
      .join("\n")

    return this.analyzeBase64({
      imageBase64: opts.gridBase64,
      provider: opts.provider,
      model: opts.model,
      paletteHint: opts.colorScript,
      extraContext: lines,
      availableMemMb: opts.availableMemMb,
    })
  }
}
