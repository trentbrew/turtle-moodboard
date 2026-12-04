import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MoodboardStore } from "../src/lib/trellis-store"
import type { MoodboardDoc } from "../src/lib/types"
import { VisionAnalyzer } from "../src/lib/vision-analyzer"
import { VisualIndex } from "../src/lib/visual-index"
import { createRequestHandler } from "../src/server"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-store-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/**
 * `GET /entities` as the hub actually answers it (`trentbrew/trellis`): a `data`
 * page with every stored fact projected flat onto the entity root. Fixtures that
 * return `{ entities: [...] }` with a nested `attributes` object test a shape no
 * hub version has served, which is how the read path stayed broken.
 */
function hubListResponse(
  matching: Array<{ id: string; type: string; attributes: Record<string, unknown> }>,
) {
  return Response.json({
    data: matching.map((e) => ({ id: e.id, type: e.type, ...e.attributes })),
    total: matching.length,
    limit: 100,
    offset: 0,
  })
}

function makeBoard(id = "moodboard:brutalist-warm"): MoodboardDoc {
  return {
    id,
    name: "Brutalist Warm",
    direction: "Sunlit raw concrete + oxidized copper",
    tags: ["architecture", "tactile"],
    linkedStyleGuideId: "styleguide:starter-editorial",
    items: [
      {
        id: "file:/ref1.png",
        source: "local",
        title: "ref1.png",
        thumbUrl: "/api/thumb?id=file%3A%2Fref1.png",
        imageUrl: "/api/raw?id=file%3A%2Fref1.png",
        palette: ["#141619", "#F4F1EA", "#2A9D8F", "#E76F51", "#26323D"],
        tags: ["concrete"],
        note: "Key shadow tone",
        pinnedAt: "2026-11-30T00:00:00.000Z",
      },
    ],
    boardPalette: [],
    updatedAt: "2026-11-30T00:00:00.000Z",
  }
}

describe("MoodboardStore and HTTP server", () => {
  test("persists locally when Trellis Hub is offline", async () => {
    const dir = makeTempDir()
    const store = new MoodboardStore({ storePath: join(dir, "boards.json"), hub: null })
    const saved = await store.saveBoard(makeBoard())
    expect(saved.source).toBe("local")
    expect(saved.doc.boardPalette).toHaveLength(5)

    const listed = await store.listBoards()
    expect(listed.docs).toHaveLength(1)
    expect(listed.hubConnected).toBe(false)

    await store.removeBoard("moodboard:brutalist-warm")
    expect((await store.listBoards()).docs).toHaveLength(0)
  })

  test("syncs Moodboard entities to Trellis Hub REST endpoints and serves API routes", async () => {
    const dir = makeTempDir()
    const entities = new Map<string, { id: string; type: string; attributes: Record<string, unknown> }>()
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      if (url.pathname === "/entities" && method === "GET") {
        const type = url.searchParams.get("type")
        const matching = [...entities.values()].filter((e) => !type || e.type === type)
        return hubListResponse(matching)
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

    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeFetch,
    })
    const index = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })

    const handler = createRequestHandler({ index, store, adapters: [] })
    const putRes = await handler(
      new Request("http://127.0.0.1:19557/api/boards/moodboard%3Abrutalist-warm", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(makeBoard()),
      }),
    )
    const putBody = (await putRes.json()) as { ok: boolean; source: string }
    expect(putBody.ok).toBe(true)
    expect(putBody.source).toBe("trellis-hub")
    expect(entities.get("moodboard:brutalist-warm")?.type).toBe("Moodboard")

    const listRes = await handler(new Request("http://127.0.0.1:19557/api/boards"))
    const listBody = (await listRes.json()) as { ok: boolean; hubConnected: boolean; docs: MoodboardDoc[] }
    expect(listBody.hubConnected).toBe(true)
    expect(listBody.docs).toHaveLength(1)

    index.close()
  })

  test("handles CORS preflight and multipart clip ingestion into Trellis VisualReference + Moodboard", async () => {
    const dir = makeTempDir()
    const entities = new Map<string, { id: string; type: string; attributes: Record<string, unknown> }>()
    const fakeHubFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      if (url.pathname === "/entities" && method === "GET") {
        const type = url.searchParams.get("type")
        return hubListResponse([...entities.values()].filter((e) => !type || e.type === type))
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
      const url = new URL(String(input))
      if (url.pathname === "/api/tags") {
        return Response.json({ models: [{ name: "moondream:latest", size: 1.7 * 1024 ** 3 }] })
      }
      if (url.pathname === "/api/ps") return Response.json({ models: [] })
      if (url.pathname === "/api/chat") {
        return Response.json({
          message: {
            content: JSON.stringify({
              description: "Clipped teal study.",
              mood: "serene focus",
              feeling: "calm clarity",
              textures: ["smooth matte"],
              lighting: "even studio",
              synaesthesia: {
                keySignature: "A minor",
                tempo: "80 BPM",
                sonicProfile: "warm sine pad",
                temperature: "cool",
                tactileWeight: "light",
                season: "spring",
              },
              tags: ["teal", "clip"],
            }),
          },
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeHubFetch,
    })
    const index = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })
    const vision = new VisionAnalyzer({ fetchImpl: fakeVisionFetch, env: {} })

    const handler = createRequestHandler({
      index,
      store,
      vision,
      uploadsRoot: join(dir, "uploads"),
      adapters: [],
    })

    const preflight = await handler(new Request("http://127.0.0.1:19557/api/uploads", { method: "OPTIONS" }))
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")

    // Generate a real 24x24 PNG via ImageMagick for multipart upload
    const pngPath = join(dir, "sample.png")
    const proc = Bun.spawn(["magick", "-size", "24x24", "xc:#2A9D8F", pngPath])
    await proc.exited
    const pngBytes = await Bun.file(pngPath).arrayBuffer()

    const form = new FormData()
    form.append("file", new File([pngBytes], "teal-clip.png", { type: "image/png" }))
    form.append("sourceUrl", "https://example.com/teal-clip.png")
    form.append("pageUrl", "https://example.com/gallery")
    form.append("analyze", "true")
    form.append("boardId", "moodboard:clipped-inbox")

    const upRes = await handler(
      new Request("http://127.0.0.1:19557/api/uploads", { method: "POST", body: form }),
    )
    expect(upRes.headers.get("access-control-allow-origin")).toBe("*")
    const upBody = (await upRes.json()) as {
      ok: boolean
      palette: string[]
      meta?: { synaesthesia?: { keySignature?: string } }
      graphSynced: boolean
      graphEntityId: string
      pinnedBoardId?: string
    }

    expect(upBody.ok).toBe(true)
    expect(upBody.palette).toContain("#2A9D8F")
    expect(upBody.meta?.synaesthesia?.keySignature).toBe("A minor")
    expect(upBody.graphSynced).toBe(true)
    expect(upBody.pinnedBoardId).toBe("moodboard:clipped-inbox")
    expect(entities.get(upBody.graphEntityId)?.type).toBe("VisualReference")
    expect(entities.get("moodboard:clipped-inbox")?.type).toBe("Moodboard")

    index.close()
  })

  test("ingests a Pinterest board into index, OKLCH palettes, Moodboard, and automatic vision metadata", async () => {
    const dir = makeTempDir()
    const entities = new Map<string, { id: string; type: string; attributes: Record<string, unknown> }>()

    const pngPath = join(dir, "pin.png")
    const proc = Bun.spawn(["magick", "-size", "24x24", "xc:#E76F51", pngPath])
    await proc.exited
    const pngBytes = new Uint8Array(await Bun.file(pngPath).arrayBuffer())

    const fakeHubFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      if (url.pathname === "/entities" && method === "GET") {
        const type = url.searchParams.get("type")
        return hubListResponse([...entities.values()].filter((e) => !type || e.type === type))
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
      const url = new URL(String(input))
      if (url.pathname === "/api/tags") {
        return Response.json({ models: [{ name: "moondream:latest", size: 1.7 * 1024 ** 3 }] })
      }
      if (url.pathname === "/api/ps") return Response.json({ models: [] })
      if (url.pathname === "/api/chat") {
        return Response.json({
          message: {
            content: JSON.stringify({
              description: "Warm terracotta study.",
              mood: "sunlit minimalism",
              feeling: "tactile warmth",
              textures: ["matte clay"],
              lighting: "direct golden hour",
              synaesthesia: {
                keySignature: "D major",
                tempo: "96 BPM",
                sonicProfile: "nylon guitar",
                temperature: "warm",
                tactileWeight: "medium",
                season: "late summer",
              },
              tags: ["terracotta", "warm"],
            }),
          },
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const htmlPayload = `<html><script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
      initialReduxState: {
        boards: {
          "9001": {
            id: "9001",
            name: "turtle_labs",
            description: "Turtle visual research",
            url: "/trent_brew/turtle_labs/",
            pin_count: 1,
            privacy: "public",
          },
        },
      },
    })}</script></html>`

    const fakeNetFetch = (async (input: string | URL) => {
      const url = new URL(String(input))
      if (url.pathname === "/trent_brew/turtle_labs/") {
        return new Response(htmlPayload, { status: 200 })
      }
      if (url.pathname === "/resource/BoardFeedResource/get/") {
        return Response.json({
          resource_response: {
            bookmark: null,
            data: [
              {
                id: "pin_abc",
                type: "pin",
                title: "Terracotta Tile",
                description: "Lab material study",
                link: "https://example.com/material",
                images: {
                  orig: { url: "https://i.pinimg.com/originals/aa/bb/cc.png", width: 24, height: 24 },
                },
              },
            ],
          },
        })
      }
      if (url.hostname === "i.pinimg.com") {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeHubFetch,
    })
    const index = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })
    const vision = new VisionAnalyzer({ fetchImpl: fakeVisionFetch, env: {} })

    const handler = createRequestHandler({
      index,
      store,
      vision,
      fetchImpl: fakeNetFetch,
      uploadsRoot: join(dir, "uploads"),
    })

    const res = await handler(
      new Request("http://127.0.0.1:19557/api/boards/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://www.pinterest.com/trent_brew/turtle_labs/",
          waitForVision: true,
        }),
      }),
    )
    const body = (await res.json()) as {
      ok: boolean
      kind: string
      downloaded: number
      board: MoodboardDoc
      boardPalette: string[]
      graphSyncedCount: number
      visionStarted: boolean
      items: Array<{ id: string; palette: string[]; meta?: { mood?: string } }>
    }

    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.kind).toBe("pinterest-board")
    expect(body.downloaded).toBe(1)
    expect(body.board.id).toBe("moodboard:turtle-labs")
    expect(body.boardPalette).toContain("#E76F51")
    expect(body.graphSyncedCount).toBe(1)
    expect(body.visionStarted).toBe(true)
    expect(body.items[0]!.palette).toContain("#E76F51")
    expect(body.items[0]!.meta?.mood).toBe("sunlit minimalism")
    expect(body.board.items[0]!.meta?.mood).toBe("sunlit minimalism")
    expect(entities.get("moodboard:turtle-labs")?.type).toBe("Moodboard")
    expect(entities.get("ref:pin_abc")?.type).toBe("VisualReference")

    index.close()
  })

  test("backfills and ingests Pinterest pins via Gemini Flash-Lite when Ollama is offline", async () => {
    const dir = makeTempDir()
    const pngPath = join(dir, "pin.png")
    const proc = Bun.spawn(["magick", "-size", "24x24", "xc:#264653", pngPath])
    await proc.exited
    const pngBytes = new Uint8Array(await Bun.file(pngPath).arrayBuffer())

    let geminiCalls = 0
    const fakeVisionFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes("generativelanguage.googleapis.com") && url.includes("gemini-2.5-flash-lite")) {
        geminiCalls++
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      description: "Deep slate coastal study.",
                      mood: "muted maritime",
                      feeling: "quiet clarity",
                      textures: ["matte slate"],
                      lighting: "diffused overcast",
                      synaesthesia: {
                        keySignature: "B minor",
                        tempo: "76 BPM",
                        sonicProfile: "cello harmonics",
                        temperature: "cool",
                        tactileWeight: "medium",
                        season: "autumn",
                      },
                      tags: ["slate", "maritime"],
                    }),
                  },
                ],
              },
            },
          ],
        })
      }
      throw new Error("Ollama offline")
    }) as typeof fetch

    const htmlPayload = `<html><script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
      initialReduxState: {
        boards: {
          "9002": {
            id: "9002",
            name: "cloud_test",
            url: "/trent_brew/cloud_test/",
            pin_count: 1,
            privacy: "public",
          },
        },
      },
    })}</script></html>`

    const fakeNetFetch = (async (input: string | URL) => {
      const url = new URL(String(input))
      if (url.pathname === "/trent_brew/cloud_test/") return new Response(htmlPayload, { status: 200 })
      if (url.pathname === "/resource/BoardFeedResource/get/") {
        return Response.json({
          resource_response: {
            bookmark: null,
            data: [
              {
                id: "pin_cloud_1",
                type: "pin",
                title: "Slate Study",
                images: { orig: { url: "https://i.pinimg.com/originals/12/34/56.png", width: 24, height: 24 } },
              },
            ],
          },
        })
      }
      if (url.hostname === "i.pinimg.com") {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    const store = new MoodboardStore({ storePath: join(dir, "boards.json"), hub: null })
    const index = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })
    const vision = new VisionAnalyzer({ fetchImpl: fakeVisionFetch, env: { GEMINI_API_KEY: "gem-test" } })

    const handler = createRequestHandler({
      index,
      store,
      vision,
      fetchImpl: fakeNetFetch,
      uploadsRoot: join(dir, "uploads"),
    })

    // First ingest without vision analysis (simulating earlier unanalyzed import)
    const impRes = await handler(
      new Request("http://127.0.0.1:19557/api/boards/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://www.pinterest.com/trent_brew/cloud_test/", analyze: false }),
      }),
    )
    expect(impRes.status).toBe(200)
    expect(geminiCalls).toBe(0)

    // Backfill via /api/vision/batch using Gemini Flash-Lite
    const batchRes = await handler(
      new Request("http://127.0.0.1:19557/api/vision/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 50, source: "pinterest", provider: "gemini", wait: true }),
      }),
    )
    const batchBody = (await batchRes.json()) as { ok: boolean; completed: number }
    expect(batchBody.ok).toBe(true)
    expect(batchBody.completed).toBe(1)
    expect(geminiCalls).toBe(1)

    const boards = (await store.listBoards()).docs
    expect(boards[0]!.items[0]!.meta?.model).toBe("gemini-2.5-flash-lite")
    expect(boards[0]!.items[0]!.meta?.mood).toBe("muted maritime")

    // Curate board with Jean Froggo
    const curateFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes("generativelanguage.googleapis.com")) {
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      thesis: "Tidal discipline disguised as coastal minimalism.",
                      direction: "Deep maritime slate anchored by weathered matte surfaces.",
                      tensions: ["coastal serenity vs. mineral austerity"],
                      systemsAndMaterials: ["low-albedo matte planes", "Dorian harmonic pacing"],
                      missingCounterweight: "A flash of oxidized copper to fracture the quiet.",
                      tags: ["maritime", "slate", "froggo"],
                      voiceNote: "Even stillness has an undertow, my friend.",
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

    const curateHandler = createRequestHandler({
      index,
      store,
      vision: new VisionAnalyzer({ fetchImpl: curateFetch, env: { GEMINI_API_KEY: "gem-test" } }),
      uploadsRoot: join(dir, "uploads"),
    })
    const curRes = await curateHandler(
      new Request("http://127.0.0.1:19557/api/boards/moodboard%3Acloud-test/curate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "gemini" }),
      }),
    )
    const curBody = (await curRes.json()) as {
      ok: boolean
      doc: MoodboardDoc
      critique: { thesis: string; missingCounterweight: string; voiceNote: string }
    }
    expect(curRes.status).toBe(200)
    expect(curBody.ok).toBe(true)
    expect(curBody.critique.thesis).toContain("Tidal discipline")
    expect(curBody.doc.direction).toContain("Deep maritime slate")
    expect(curBody.doc.critique?.voiceNote).toContain("undertow")
    expect(curBody.doc.tags).toContain("froggo")

    index.close()
  })

  test("reads a board that exists only on the hub (data page, flat attributes)", async () => {
    const dir = makeTempDir()
    const board = makeBoard("moodboard:from-hub")
    const { id, ...attrs } = board
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === "/entities" && (init?.method ?? "GET") === "GET") {
        return hubListResponse([{ id, type: "Moodboard", attributes: attrs }])
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeFetch,
    })

    const listed = await store.listBoards()
    expect(listed.hubConnected).toBe(true)
    expect(listed.docs.map((d) => d.id)).toEqual(["moodboard:from-hub"])
    expect(listed.docs[0]!.items[0]!.palette).toHaveLength(5)
  })

  test("accepts a legacy nested entities page with JSON-encoded attributes", async () => {
    const dir = makeTempDir()
    const board = makeBoard("moodboard:legacy")
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === "/entities" && (init?.method ?? "GET") === "GET") {
        return Response.json({
          entities: [
            {
              id: board.id,
              type: "Moodboard",
              attributes: {
                name: board.name,
                tags: JSON.stringify(board.tags),
                items: JSON.stringify(board.items),
                boardPalette: JSON.stringify(["#141619", "#F4F1EA"]),
                updatedAt: board.updatedAt,
              },
            },
          ],
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const store = new MoodboardStore({
      storePath: join(dir, "boards.json"),
      hub: { url: "http://127.0.0.1:4310" },
      fetchImpl: fakeFetch,
    })

    const listed = await store.listBoards()
    expect(listed.docs).toHaveLength(1)
    expect(listed.docs[0]!.tags).toEqual(board.tags)
    expect(listed.docs[0]!.items).toHaveLength(1)
    expect(listed.docs[0]!.boardPalette).toEqual(["#141619", "#F4F1EA"])
  })
})
