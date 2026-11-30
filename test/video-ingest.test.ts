import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MoodboardStore } from "../src/lib/trellis-store"
import { cleanSrtTranscript, ingestVideo, probeVideo } from "../src/lib/video-ingest"
import { VisionAnalyzer } from "../src/lib/vision-analyzer"
import { VisualIndex } from "../src/lib/visual-index"
import { createRequestHandler } from "../src/server"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-vid-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeSyntheticMp4(outPath: string): Promise<void> {
  // Generate a 2-second 320x180 test MP4 transitioning color bars via ffmpeg
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=320x180:rate=10",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  const code = await proc.exited
  if (code !== 0) throw new Error(`ffmpeg synthetic mp4 failed (${code})`)
}

describe("Video ingest & color script pipeline", () => {
  test("cleanSrtTranscript strips indices, timestamps, HTML tags, and duplicates", () => {
    const raw = `1
00:00:00,000 --> 00:00:02,000
<i>Architectural silence</i>

2
00:00:02,000 --> 00:00:04,000
Architectural silence

3
00:00:04,000 --> 00:00:06,000
meets warm concrete light.`
    expect(cleanSrtTranscript(raw)).toBe("Architectural silence meets warm concrete light.")
  })

  test("ingests local MP4, extracts keyframes + Color Script, analyzes via Gemini, and syncs Trellis VideoReference", async () => {
    const dir = makeTempDir()
    const videoPath = join(dir, "sample-clip.mp4")
    await makeSyntheticMp4(videoPath)

    writeFileSync(
      join(dir, "sample-clip.info.json"),
      JSON.stringify({
        title: "Brutalist Concrete Study",
        channel: "Design Archive",
        duration: 2,
        webpage_url: "https://youtube.com/watch?v=test123",
        tags: ["architecture", "film"],
      }),
    )
    writeFileSync(
      join(dir, "sample-clip.en.srt"),
      "1\n00:00:00,000 --> 00:00:02,000\nMorning shadow moving across raw concrete.\n",
    )

    const probe = await probeVideo(videoPath)
    expect(probe.width).toBe(320)
    expect(probe.height).toBe(180)
    expect(probe.durationSec).toBeGreaterThan(1)

    const entities = new Map<string, { id: string; type: string; attributes: Record<string, unknown> }>()
    const fakeHubFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      if (url.pathname === "/entities" && method === "GET") {
        const type = url.searchParams.get("type")
        return Response.json({ entities: [...entities.values()].filter((e) => !type || e.type === type) })
      }
      if (url.pathname.startsWith("/entities/") && method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/entities/".length))
        const existing = entities.get(id)
        if (!existing) return new Response("not found", { status: 404 })
        existing.attributes = { ...existing.attributes, ...JSON.parse(String(init?.body ?? "{}")) }
        return Response.json(existing)
      }
      if (url.pathname === "/entities" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id: string
          type: string
          attributes: Record<string, unknown>
        }
        entities.set(body.id, body)
        return Response.json(body, { status: 201 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const fakeVisionFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes("generativelanguage.googleapis.com")) {
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      description: "Slow architectural camera pan over sunlit geometric color blocks.",
                      mood: "crisp kinetic minimalism",
                      feeling: "measured focus",
                      textures: ["clean vector", "matte pigment"],
                      lighting: "high-key studio",
                      synaesthesia: {
                        keySignature: "E minor",
                        tempo: "110 BPM",
                        sonicProfile: "modular arpeggio, crisp rimshot",
                        temperature: "neutral daylight",
                        tactileWeight: "crisp & structured",
                        season: "high noon",
                      },
                      tags: ["minimal", "kinetic", "color-study"],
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

    const index = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })
    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeHubFetch,
    })
    const vision = new VisionAnalyzer({
      fetchImpl: fakeVisionFetch,
      env: { GEMINI_API_KEY: "test-key" },
    })

    const res = await ingestVideo({
      filePath: videoPath,
      frames: 4,
      analyze: true,
      boardId: "moodboard:motion-refs",
      index,
      store,
      vision,
      workRoot: join(dir, "videos"),
    })

    expect(res.video.title).toBe("Brutalist Concrete Study")
    expect(res.video.channel).toBe("Design Archive")
    expect(res.video.keyframes).toHaveLength(4)
    expect(res.video.colorScript.length).toBeGreaterThanOrEqual(5)
    expect(res.video.transcriptExcerpt).toContain("Morning shadow")
    expect(res.video.meta?.synaesthesia.keySignature).toBe("E minor")
    expect(res.graphSynced).toBe(true)
    expect(res.pinnedBoardId).toBe("moodboard:motion-refs")
    expect(entities.get(res.graphEntityId)?.type).toBe("VideoReference")

    const row = index.getVideoRow(res.video.id)
    expect(row).not.toBeNull()
    expect(existsSync(row!.sheet_path)).toBe(true)

    // Verify video keyframes are searchable under source=video and sheet endpoint works
    const handler = createRequestHandler({ index, store, vision, adapters: [] })
    const searchRes = await (
      await handler(new Request("http://127.0.0.1:19557/api/search?source=video&q=minimal"))
    ).json()
    expect(searchRes.items).toHaveLength(4)

    const sheetRes = await handler(new Request(`http://127.0.0.1:19557${res.video.sheetUrl}`))
    expect(sheetRes.status).toBe(200)

    index.close()
  })
})
