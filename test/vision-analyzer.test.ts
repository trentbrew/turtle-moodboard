import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractSignatureFromRgb } from "../src/lib/color-signature"
import { rankVisionModel, readAvailableMemMb, VisionAnalyzer } from "../src/lib/vision-analyzer"
import { VisualIndex } from "../src/lib/visual-index"
import { createRequestHandler } from "../src/server"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-vis-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("VisionAnalyzer resource guardrails", () => {
  test("ranks lightweight vision models ahead of heavy ones and excludes >12 GB models", () => {
    const moon = rankVisionModel("moondream:latest", 1.7 * 1024 ** 3)
    const gemma1 = rankVisionModel("gemma:2b", 1.6 * 1024 ** 3)
    const gemma8 = rankVisionModel("gemma4:latest", 9.6 * 1024 ** 3)
    const gemma26 = rankVisionModel("gemma4:26b", 18 * 1024 ** 3)

    expect(moon.score).toBeGreaterThan(gemma8.score)
    expect(gemma1.score).toBe(0)
    expect(gemma8.warning).toContain("tight on 15 GiB RAM")
    expect(gemma26.score).toBe(-1)
    expect(gemma26.warning).toContain("too heavy")
  })

  test("parses /proc/meminfo MemAvailable cleanly", () => {
    const dir = makeTempDir()
    const file = join(dir, "meminfo")
    writeFileSync(file, "MemTotal:       16000000 kB\nMemAvailable:    6500000 kB\n")
    expect(readAvailableMemMb(file)).toBe(Math.round(6500000 / 1024))
  })

  test("enforces memory floor and sends resource-bounded Ollama payload", async () => {
    let capturedChatBody: Record<string, unknown> | null = null
    let capturedUnloadBody: Record<string, unknown> | null = null

    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === "/api/tags") {
        return Response.json({
          models: [
            { name: "gemma4:26b", size: 18 * 1024 ** 3 },
            { name: "gemma4:latest", size: 9.6 * 1024 ** 3 },
          ],
        })
      }
      if (url.pathname === "/api/ps") {
        return Response.json({ models: [] })
      }
      if (url.pathname === "/api/chat") {
        capturedChatBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return Response.json({
          message: {
            content: JSON.stringify({
              description: "Monolithic concrete wall lit by oblique dusk sun.",
              mood: "quiet stillness",
              feeling: "grounded solitude",
              textures: ["raw concrete", "matte mineral"],
              lighting: "warm side-lit dusk",
              synaesthesia: {
                keySignature: "F# minor",
                tempo: "68 BPM",
                sonicProfile: "felt piano, analog tape hiss",
                temperature: "cool stone",
                tactileWeight: "heavy",
                season: "late autumn",
              },
              tags: ["brutalist", "concrete", "dusk"],
            }),
          },
        })
      }
      if (url.pathname === "/api/generate") {
        capturedUnloadBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return Response.json({ done: true })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const analyzer = new VisionAnalyzer({ fetchImpl: fakeFetch, env: {} })

    // Refuses when free RAM is below safety floor
    await expect(
      analyzer.analyzeBase64({ imageBase64: "AAAA", availableMemMb: 800 }),
    ).rejects.toThrow("Low free RAM")

    // Succeeds when free RAM is healthy and applies bounded runtime options
    const meta = await analyzer.analyzeBase64({
      imageBase64: "AAAA",
      paletteHint: ["#141619", "#E76F51"],
      availableMemMb: 4096,
    })

    expect(meta.model).toBe("gemma4:latest")
    expect(meta.synaesthesia.keySignature).toBe("F# minor")
    expect((capturedChatBody as any).think).toBe(false)
    expect((capturedChatBody as any).keep_alive).toBe("30s")
    expect((capturedChatBody as any).options.num_ctx).toBe(2048)
    expect((capturedChatBody as any).options.num_thread).toBe(2)

    await analyzer.unloadModel("gemma4:latest")
    expect((capturedUnloadBody as any).keep_alive).toBe(0)
  })

  test("prefers cloud Gemini Flash when GEMINI_API_KEY is present and sends responseSchema", async () => {
    let calledUrl = ""
    const fakeFetch = (async (input: string | URL) => {
      calledUrl = String(input)
      if (calledUrl.includes("generativelanguage.googleapis.com")) {
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      description: "Sun-bleached film still.",
                      mood: "warm nostalgia",
                      feeling: "open air",
                      textures: ["35mm grain"],
                      lighting: "golden hour",
                      synaesthesia: {
                        keySignature: "D major",
                        tempo: "92 BPM",
                        sonicProfile: "acoustic guitar, tape chorus",
                        temperature: "warm",
                        tactileWeight: "light",
                        season: "late summer",
                      },
                      tags: ["film", "golden"],
                    }),
                  },
                ],
              },
            },
          ],
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const analyzer = new VisionAnalyzer({
      fetchImpl: fakeFetch,
      env: { GEMINI_API_KEY: "gem-key" },
    })

    expect(await analyzer.resolveProvider()).toBe("gemini")
    const meta = await analyzer.analyzeVideoGrid({
      gridBase64: "AAAA",
      title: "Summer Tape",
      durationSec: 45,
      colorScript: ["#F4F1EA", "#E76F51"],
    })
    expect(calledUrl).toContain("gemini-2.5-flash-lite:generateContent")
    expect(meta.synaesthesia.keySignature).toBe("D major")
    expect(meta.model).toBe("gemini-2.5-flash-lite")
  })

  test("falls back to agy CLI with gemini-4-hydrogen-low when API keys are unset", async () => {
    const dir = makeTempDir()
    const img1 = join(dir, "a.webp")
    const img2 = join(dir, "b.webp")
    writeFileSync(img1, "fake1")
    writeFileSync(img2, "fake2")

    let capturedArgs: string[] = []
    const analyzer = new VisionAnalyzer({
      env: {},
      agyBin: "/usr/local/bin/agy",
      agyRunner: async (args) => {
        capturedArgs = args
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            status: "SUCCESS",
            structured_output: {
              items: [
                {
                  id: "pinterest:1",
                  description: "Minimal brutalist stair.",
                  mood: "quiet geometry",
                  feeling: "stillness",
                  textures: ["raw concrete"],
                  lighting: "hard noon shadow",
                  synaesthesia: {
                    keySignature: "C minor",
                    tempo: "70 BPM",
                    sonicProfile: "sub bass",
                    temperature: "cool",
                    tactileWeight: "heavy",
                    season: "winter",
                  },
                  tags: ["concrete"],
                },
                {
                  id: "pinterest:2",
                  description: "Warm analog deck.",
                  mood: "analog warmth",
                  feeling: "nostalgic focus",
                  textures: ["birch plywood"],
                  lighting: "soft daylight",
                  synaesthesia: {
                    keySignature: "G major",
                    tempo: "88 BPM",
                    sonicProfile: "vinyl crackle",
                    temperature: "warm",
                    tactileWeight: "medium",
                    season: "autumn",
                  },
                  tags: ["analog"],
                },
              ],
            },
          }),
        }
      },
    })

    expect(await analyzer.resolveProvider()).toBe("agy")
    const batch = await analyzer.analyzeAgyBatch([
      { id: "pinterest:1", filePath: img1 },
      { id: "pinterest:2", filePath: img2 },
    ])
    expect(capturedArgs).toContain("gemini-4-hydrogen-low")
    expect(capturedArgs).not.toContain("--effort")
    expect(capturedArgs).toContain("--add-dir")
    expect(batch.get("pinterest:1")?.mood).toBe("quiet geometry")
    expect(batch.get("pinterest:2")?.synaesthesia.keySignature).toBe("G major")
  })
})

describe("Synaesthetic metadata indexing & search", () => {
  test("persists synaesthetic metadata in SQLite and makes key signatures / textures searchable", async () => {
    const dir = makeTempDir()
    const idx = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })

    const buf = new Uint8Array(16 * 16 * 3).fill(120)
    const sig = extractSignatureFromRgb(buf, 16, 16)
    const toBytes = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength)

    idx.upsertRow({
      id: "file:/wall.png",
      source: "local",
      path_or_url: "/wall.png",
      title: "wall.png",
      width: 640,
      height: 480,
      mtime: 100,
      palette_json: JSON.stringify(sig.palette),
      hist_f32: toBytes(sig.vector),
      clip_f32: null,
      tags_json: JSON.stringify(["wall"]),
      thumb_path: null,
    })

    idx.setMeta("file:/wall.png", {
      description: "Weathered plaster surface",
      mood: "quiet nostalgia",
      feeling: "calm",
      textures: ["cracked plaster", "35mm grain"],
      lighting: "soft overcast",
      synaesthesia: {
        keySignature: "D Dorian",
        tempo: "74 BPM",
        sonicProfile: "felt piano, warm tape hiss",
        temperature: "cool neutral",
        tactileWeight: "medium",
        season: "autumn",
      },
      tags: ["plaster", "minimal"],
      tension: "fragile patina vs. architectural permanence",
      observation: "The hairline fractures carry the whole temporal weight of the surface.",
      model: "gemma4:latest",
      analyzedAt: "2026-11-30T00:00:00.000Z",
    })

    expect(idx.getAnalyzedCount()).toBe(1)
    expect(idx.search({ query: "Dorian" }).items).toHaveLength(1)
    expect(idx.search({ query: "tape hiss" }).items).toHaveLength(1)
    expect(idx.search({ query: "patina" }).items).toHaveLength(1)

    const handler = createRequestHandler({ index: idx, adapters: [] })
    const statusRes = await handler(new Request("http://127.0.0.1:19557/api/vision/status"))
    const statusBody = (await statusRes.json()) as { ok: boolean; status: { analyzedCount: number } }
    expect(statusBody.ok).toBe(true)
    expect(statusBody.status.analyzedCount).toBe(1)

    idx.close()
  })
})
