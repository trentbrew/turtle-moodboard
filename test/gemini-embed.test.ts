import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractSignatureFromRgb } from "../src/lib/color-signature"
import { embedPending, EmbedQuotaError, GEMINI_EMBED_DIM, GeminiEmbedder } from "../src/lib/gemini-embed"
import { VisualIndex } from "../src/lib/visual-index"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function setup(files: Array<{ id: string; source?: "pinterest" | "local"; missing?: boolean }>) {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-embed-"))
  dirs.push(dir)
  const idx = new VisualIndex({ dbPath: join(dir, "i.sqlite"), thumbsRoot: join(dir, "t"), uploadsRoot: join(dir, "u") })
  const sig = extractSignatureFromRgb(new Uint8Array(16 * 16 * 3).fill(90), 16, 16)
  for (const f of files) {
    const path = join(dir, `${f.id}.png`)
    if (!f.missing) await Bun.$`magick -size 8x8 xc:teal ${path}`.quiet()
    idx.upsertRow({
      id: f.id, source: f.source ?? "pinterest", path_or_url: path, title: f.id, width: 8, height: 8, mtime: 1,
      palette_json: JSON.stringify(sig.palette), hist_f32: new Uint8Array(sig.vector.buffer), clip_f32: null,
      tags_json: "[]", thumb_path: null,
    })
  }
  return idx
}

const reply = (fn: () => Response) => (async () => fn()) as unknown as typeof fetch
const good = () => Response.json({ embedding: { values: new Array(GEMINI_EMBED_DIM).fill(0.1) } })
const limited = (quotaId: string) => () =>
  Response.json({ error: { message: "quota", details: [{ violations: [{ quotaId }] }, { retryDelay: "17s" }] } }, { status: 429 })

describe("Gemini embeddings", () => {
  test("embeds only the chosen source and skips unreadable files", async () => {
    const idx = await setup([{ id: "a", missing: true }, { id: "b" }, { id: "private", source: "local" }])
    const res = await embedPending(idx, new GeminiEmbedder("k", reply(good)), { intervalMs: 0 })
    expect(res).toEqual({ embedded: 1, failed: 1 })
    expect(idx.getById("private")!.clip_f32).toBeNull()
    expect(idx.embeddingDim()).toBe(GEMINI_EMBED_DIM)
    idx.close()
  })

  test("a rate limit keeps finished work and leaves the rest pending", async () => {
    const idx = await setup([{ id: "a" }, { id: "b" }])
    let n = 0
    const gemini = new GeminiEmbedder("k", reply(() => (n++ === 0 ? good() : limited("PerMinute")())))
    const res = await embedPending(idx, gemini, { intervalMs: 0 })
    expect(res.embedded).toBe(1)
    expect(res.error).toContain("429")
    expect(idx.listUnembedded("pinterest").map((r) => r.id)).toEqual(["b"])
    idx.close()
  })

  test("tells daily limits from minute limits, and a limited search returns null", async () => {
    const err = (q: string) => new GeminiEmbedder("k", reply(limited(q))).embedImage("x").catch((e) => e as EmbedQuotaError)
    expect(await err("RequestsPerDay-FreeTier")).toMatchObject({ daily: true })
    expect(await err("RequestsPerMinute-FreeTier")).toMatchObject({ daily: false, retryMs: 17_000 })
    expect(await new GeminiEmbedder("k", reply(limited("PerMinute"))).embedQuery("teal")).toBeNull()
  })
})
