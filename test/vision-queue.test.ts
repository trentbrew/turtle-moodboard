import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MoodboardStore } from "../src/lib/trellis-store"
import type { MoodboardDoc, PinnedReference, ReferenceItem } from "../src/lib/types"
import { VisionAnalyzer } from "../src/lib/vision-analyzer"
import { MAX_META_ATTEMPTS, retryDelayMs, VisionQueue } from "../src/lib/vision-queue"
import { VisualIndex } from "../src/lib/visual-index"
import { createRequestHandler } from "../src/server"

const tempDirs: string[] = []
const queues: VisionQueue[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-queue-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (queues.length > 0) queues.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const META = {
  description: "Teal field study.",
  mood: "cool focus",
  feeling: "calm",
  textures: ["matte"],
  lighting: "flat daylight",
  synaesthesia: {
    keySignature: "D minor",
    tempo: "Andante",
    sonicProfile: "soft pads",
    temperature: "cool",
    tactileWeight: "light",
    season: "spring",
  },
  tags: ["teal", "calm"],
}

const CRITIQUE = {
  thesis: "Quiet teal as a working surface.",
  direction: "Cool teal planes with matte restraint.",
  tensions: ["calm vs. sterile"],
  systemsAndMaterials: ["matte planes"],
  missingCounterweight: "One warm accent.",
  tags: ["froggo"],
  voiceNote: "Still water, my friend.",
}

/** Fake Gemini endpoint: answers board prompts with a critique and image prompts with metadata. */
function fakeGemini(opts: { fail?: () => boolean; delayMs?: number } = {}) {
  const calls = { analyze: 0, critique: 0 }
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    if (!String(input).includes("generativelanguage.googleapis.com")) return new Response("not found", { status: 404 })
    if (opts.delayMs) await Bun.sleep(opts.delayMs)
    if (opts.fail?.()) return new Response("quota exhausted", { status: 429 })
    const body = JSON.parse(String(init?.body ?? "{}")) as { contents: Array<{ parts: Array<{ text?: string }> }> }
    const prompt = body.contents[0]?.parts[0]?.text ?? ""
    const isBoard = prompt.includes("Board title:")
    if (isBoard) calls.critique++
    else calls.analyze++
    return Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify(isBoard ? CRITIQUE : META) }] } }],
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

async function makePng(dir: string, name: string, hex: string): Promise<string> {
  const path = join(dir, name)
  await Bun.spawn(["magick", "-size", "24x24", `xc:${hex}`, path]).exited
  return path
}

function setup(dir: string) {
  const index = new VisualIndex({
    dbPath: join(dir, "index.sqlite"),
    thumbsRoot: join(dir, "thumbs"),
    uploadsRoot: join(dir, "uploads"),
  })
  const store = new MoodboardStore({ storePath: join(dir, "boards.json"), hub: null })
  return { index, store }
}

function pin(item: ReferenceItem, pinnedAt = "2026-12-01T00:00:00.000Z"): PinnedReference {
  return { ...item, note: "", pinnedAt }
}

function board(id: string, items: PinnedReference[], direction = ""): MoodboardDoc {
  return { id, name: id.replace("moodboard:", ""), direction, tags: [], items, boardPalette: [], updatedAt: "" }
}

describe("vision queue", () => {
  test("an upload without an analyze flag is queued, analyzed in the background, synced to its board, and the board is critiqued", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const gem = fakeGemini()
    const vision = new VisionAnalyzer({ fetchImpl: gem.fetchImpl, env: { GEMINI_API_KEY: "k" } })
    const handler = createRequestHandler({ index, store, vision, adapters: [], uploadsRoot: join(dir, "uploads"), autoVision: true })
    queues.push(handler.queue)

    const png = await makePng(dir, "teal.png", "#2A9D8F")
    const form = new FormData()
    form.append("file", new File([await Bun.file(png).arrayBuffer()], "teal.png", { type: "image/png" }))
    form.append("boardId", "moodboard:inbox")
    const res = await handler(new Request("http://127.0.0.1:19557/api/uploads", { method: "POST", body: form }))
    const body = (await res.json()) as { ok: boolean; queued: boolean; meta?: unknown; item: { id: string } }
    expect(body.ok).toBe(true)
    expect(body.queued).toBe(true)
    expect(body.meta).toBeUndefined()

    await handler.queue.idle()

    expect(index.getById(body.item.id)?.meta_json).toContain("cool focus")
    const doc = (await store.listBoards()).docs.find((d) => d.id === "moodboard:inbox")!
    expect(doc.items[0]!.meta?.mood).toBe("cool focus")
    expect(doc.critique?.thesis).toContain("Quiet teal")
    // The board had no direction, so the critique fills it.
    expect(doc.direction).toBe(CRITIQUE.direction)
    expect(gem.calls).toEqual({ analyze: 1, critique: 1 })

    const q = await handler.queue.status()
    expect(q.pending).toBe(0)
    expect(q.failed).toBe(0)
    index.close()
  })

  test("analyze: false opts an upload out of the queue, but a manual batch still analyzes it", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const gem = fakeGemini()
    const vision = new VisionAnalyzer({ fetchImpl: gem.fetchImpl, env: { GEMINI_API_KEY: "k" } })
    const handler = createRequestHandler({ index, store, vision, adapters: [], uploadsRoot: join(dir, "uploads"), autoVision: true })
    queues.push(handler.queue)

    const png = await makePng(dir, "slate.png", "#264653")
    const form = new FormData()
    form.append("file", new File([await Bun.file(png).arrayBuffer()], "slate.png", { type: "image/png" }))
    form.append("analyze", "false")
    const res = await handler(new Request("http://127.0.0.1:19557/api/uploads", { method: "POST", body: form }))
    const body = (await res.json()) as { queued: boolean; item: { id: string } }
    expect(body.queued).toBe(false)

    await handler.queue.idle()
    expect(gem.calls.analyze).toBe(0)
    expect((await handler.queue.status()).skipped).toBe(1)

    const batch = await handler(
      new Request("http://127.0.0.1:19557/api/vision/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 10, wait: true }),
      }),
    )
    expect(((await batch.json()) as { analyzed: number }).analyzed).toBe(1)
    expect(index.getById(body.item.id)?.meta_json).toContain("cool focus")
    index.close()
  })

  test("failures back off, trip the breaker, give up at the attempt cap, and can be reset", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const gem = fakeGemini({ fail: () => true })
    const vision = new VisionAnalyzer({ fetchImpl: gem.fetchImpl, env: { GEMINI_API_KEY: "k" } })
    let clock = Date.parse("2026-12-02T00:00:00.000Z")
    const queue = new VisionQueue({
      index,
      store,
      vision,
      curateBoard: async () => {},
      enabled: true,
      now: () => clock,
    })
    queues.push(queue)

    const item = (await index.indexLocalFile({
      id: "pinterest:1",
      source: "pinterest",
      filePath: await makePng(dir, "p1.png", "#E76F51"),
      title: "p1",
    }))!

    queue.kick()
    await queue.idle()
    let row = index.getById(item.id)!
    expect(row.meta_attempts).toBe(1)
    expect(row.meta_retry_at).toBe(clock + retryDelayMs(0))
    expect(row.meta_error).toContain("429")

    // Not due yet: a kick before the retry time does nothing.
    queue.kick()
    await queue.idle()
    expect(index.getById(item.id)!.meta_attempts).toBe(1)

    for (let attempt = 2; attempt <= MAX_META_ATTEMPTS; attempt++) {
      clock += 7 * 60 * 60_000 // past any retry delay and any breaker pause
      queue.kick()
      await queue.idle()
      row = index.getById(item.id)!
      expect(row.meta_attempts).toBe(attempt)
      if (attempt === 3) expect((await queue.status()).pausedUntil).not.toBeNull()
    }

    const status = await queue.status()
    expect(status.failed).toBe(1)
    expect(status.pending).toBe(0)

    clock += 7 * 60 * 60_000
    queue.kick()
    await queue.idle()
    expect(index.getById(item.id)!.meta_attempts).toBe(MAX_META_ATTEMPTS)

    expect(index.resetFailedMeta(MAX_META_ATTEMPTS)).toBe(1)
    expect((await queue.status()).pending).toBe(1)
    index.close()
  })

  test("a pin added while a drain is running is picked up by the same drain", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const gem = fakeGemini({ delayMs: 40 })
    const vision = new VisionAnalyzer({ fetchImpl: gem.fetchImpl, env: { GEMINI_API_KEY: "k" } })
    const queue = new VisionQueue({ index, store, vision, curateBoard: async () => {}, enabled: true })
    queues.push(queue)

    await index.indexLocalFile({ id: "pinterest:a", source: "pinterest", filePath: await makePng(dir, "a.png", "#111111"), title: "a" })
    queue.kick()
    await Bun.sleep(5)
    expect(queue.running).toBe(true)
    await index.indexLocalFile({ id: "pinterest:b", source: "pinterest", filePath: await makePng(dir, "b.png", "#222222"), title: "b" })
    queue.kick()
    await queue.idle()

    expect(index.getById("pinterest:a")?.meta_json).not.toBeNull()
    expect(index.getById("pinterest:b")?.meta_json).not.toBeNull()
    index.close()
  })

  test("copies index metadata onto board pins that lack it, keeps a written direction, and re-critiques only for newer pins", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const gem = fakeGemini()
    const vision = new VisionAnalyzer({ fetchImpl: gem.fetchImpl, env: { GEMINI_API_KEY: "k" } })
    const curated: string[] = []
    const queue = new VisionQueue({
      index,
      store,
      vision,
      enabled: true,
      curateBoard: async (id, b) => {
        curated.push(id)
        await store.saveBoard({ ...b, critique: { ...CRITIQUE, model: "fake", curatedAt: "2026-12-02T00:00:00.000Z" } })
      },
    })
    queues.push(queue)

    const item = (await index.indexLocalFile({
      id: "pinterest:x",
      source: "pinterest",
      filePath: await makePng(dir, "x.png", "#F4A261"),
      title: "x",
    }))!
    index.setMeta(item.id, { ...META, model: "earlier", analyzedAt: "2026-11-30T00:00:00.000Z" })
    await store.saveBoard(board("moodboard:handmade", [pin(item)], "My own direction"))

    queue.kick()
    await queue.idle()

    let doc = (await store.listBoards()).docs[0]!
    expect(gem.calls.analyze).toBe(0)
    expect(doc.items[0]!.meta?.model).toBe("earlier")
    expect(doc.direction).toBe("My own direction")
    expect(curated).toEqual(["moodboard:handmade"])
    expect(queue.needsCritique(doc)).toBe(false)

    // Re-pinning after the critique makes it stale.
    expect(queue.needsCritique({ ...doc, items: [{ ...doc.items[0]!, pinnedAt: "2026-12-03T00:00:00.000Z" }] })).toBe(true)
    index.close()
  })

  test("a board with a pin still waiting is not critiqued", async () => {
    const dir = makeTempDir()
    const { index, store } = setup(dir)
    const vision = new VisionAnalyzer({ fetchImpl: fakeGemini().fetchImpl, env: { GEMINI_API_KEY: "k" } })
    const queue = new VisionQueue({ index, store, vision, curateBoard: async () => {}, enabled: false })

    const done = (await index.indexLocalFile({ id: "pinterest:d", source: "pinterest", filePath: await makePng(dir, "d.png", "#333333"), title: "d" }))!
    const waiting = (await index.indexLocalFile({ id: "pinterest:w", source: "pinterest", filePath: await makePng(dir, "w.png", "#444444"), title: "w" }))!
    index.setMeta(done.id, { ...META, model: "m", analyzedAt: "2026-12-01T00:00:00.000Z" })

    const b = board("moodboard:half", [pin(done), pin(waiting)])
    expect(queue.needsCritique(b)).toBe(false)
    index.setMetaSkip(waiting.id, true)
    expect(queue.needsCritique(b)).toBe(true)
    index.close()
  })
})
