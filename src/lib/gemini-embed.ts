import { imageFileToJpegBase64 } from "./vision-analyzer"
import type { VisualIndex } from "./visual-index"

export const GEMINI_EMBED_MODEL = "gemini-embedding-2"
export const GEMINI_EMBED_DIM = 768

/** Its own variable, so setting it never switches the vision queue to a paid Gemini provider. */
export const EMBED_KEY_ENV = "TURTLE_MOODBOARD_EMBED_KEY"

export class EmbedQuotaError extends Error {
  constructor(
    message: string,
    readonly daily: boolean,
    readonly retryMs: number,
  ) {
    super(message)
  }
}

export class GeminiEmbedder {
  private readonly textCache = new Map<string, Float32Array>()

  constructor(
    private readonly key: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  static fromEnv(env: Record<string, string | undefined> = process.env): GeminiEmbedder | null {
    const key = env[EMBED_KEY_ENV]
    return key ? new GeminiEmbedder(key) : null
  }

  embedImage(jpegBase64: string): Promise<Float32Array> {
    return this.embed({ inlineData: { mimeType: "image/jpeg", data: jpegBase64 } }, 30_000)
  }

  /** One short attempt, so a search never waits on a rate limit. Null means fall back to keywords. */
  async embedQuery(query: string): Promise<Float32Array | null> {
    const hit = this.textCache.get(query)
    if (hit) return hit
    try {
      const vec = await this.embed({ text: query }, 3_000)
      if (this.textCache.size >= 500) this.textCache.clear()
      this.textCache.set(query, vec)
      return vec
    } catch {
      return null
    }
  }

  private async embed(part: Record<string, unknown>, timeoutMs: number): Promise<Float32Array> {
    const res = await this.fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBED_MODEL}:embedContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.key },
        body: JSON.stringify({ content: { parts: [part] }, outputDimensionality: GEMINI_EMBED_DIM }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    )
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: {
          message?: string
          details?: Array<{ violations?: Array<{ quotaId?: string }>; retryDelay?: string }>
        }
      }
      const message = `Gemini ${res.status}: ${(body.error?.message ?? "").slice(0, 160)}`
      if (res.status !== 429) throw new Error(message)
      const details = body.error?.details ?? []
      const daily = details.some((d) => d.violations?.some((v) => v.quotaId?.includes("PerDay")))
      const delay = details.map((d) => Number.parseFloat(d.retryDelay ?? "")).find((n) => n > 0)
      throw new EmbedQuotaError(message, daily, daily ? 60 * 60_000 : Math.max(5, delay ?? 60) * 1000)
    }
    const json = (await res.json()) as { embedding?: { values?: number[] } }
    const values = json.embedding?.values
    if (values?.length !== GEMINI_EMBED_DIM) throw new Error("Gemini returned no usable embedding")
    return new Float32Array(values)
  }
}

export interface EmbedRunOptions {
  source?: string
  limit?: number
  /** Minimum time between requests. 700 ms stays under the free tier's 100 a minute. */
  intervalMs?: number
  /** Wait out rate limits instead of returning. */
  wait?: boolean
  log?: (msg: string) => void
}

/** Embed images that have none yet. Each result is saved at once, so a stopped run loses nothing. */
export async function embedPending(
  index: VisualIndex,
  gemini: GeminiEmbedder,
  opts: EmbedRunOptions = {},
): Promise<{ embedded: number; failed: number; error?: string }> {
  const source = opts.source ?? "pinterest"
  const interval = opts.intervalMs ?? 700
  const log = opts.log ?? (() => {})
  const pending = index.listUnembedded(source, opts.limit)
  log(`${pending.length} ${source} images to embed`)
  let embedded = 0
  let failed = 0
  let streak = 0

  for (const item of pending) {
    const data = await imageFileToJpegBase64(item.path)
    if (!data) {
      failed++
      log(`unreadable: ${item.id}`)
      continue
    }
    for (;;) {
      const started = Date.now()
      try {
        index.setEmbedding(item.id, await gemini.embedImage(data))
        embedded++
        streak = 0
        if (embedded % 100 === 0) log(`${embedded}/${pending.length}`)
        await Bun.sleep(Math.max(0, interval - (Date.now() - started)))
        break
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (err instanceof EmbedQuotaError) {
          if (!opts.wait) return { embedded, failed, error: message }
          log(`${err.daily ? "daily" : "minute"} limit reached at ${embedded}, waiting ${Math.round(err.retryMs / 1000)}s`)
          await Bun.sleep(err.retryMs)
          continue
        }
        failed++
        log(`failed: ${item.id}: ${message}`)
        // A bad key or an outage fails every image: stop rather than burn through the list.
        if (++streak >= 5) return { embedded, failed, error: message }
        await Bun.sleep(interval)
        break
      }
    }
  }
  return { embedded, failed }
}
