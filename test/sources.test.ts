import { describe, expect, test } from "bun:test"
import { ArenaAdapter } from "../src/lib/sources/arena"
import { SameEnergyAdapter } from "../src/lib/sources/same-energy"

describe("External visual source adapters", () => {
  test("ArenaAdapter normalizes block search and channel contents", async () => {
    const fakeFetch = (async () =>
      Response.json({
        blocks: [
          {
            id: 42,
            title: "Brutalist Concrete",
            user: { full_name: "Ada" },
            image: {
              display: { url: "https://d2w9rnfcy7mm78.cloudfront.net/42/display.jpg" },
              original: { url: "https://d2w9rnfcy7mm78.cloudfront.net/42/original.jpg" },
            },
          },
          { id: 99, title: "Text only block", image: null },
        ],
      })) as unknown as typeof fetch

    const adapter = new ArenaAdapter(fakeFetch)
    const res = await adapter.search("brutalist", 10)
    expect(res.error).toBeUndefined()
    expect(res.items).toHaveLength(1)
    expect(res.items[0]!.id).toBe("arena:42")
    expect(res.items[0]!.author).toBe("Ada")
  })

  test("SameEnergyAdapter builds CDN thumbnails and handles HTTP errors gracefully", async () => {
    const okFetch = (async () =>
      Response.json({
        results: [
          {
            id: "abc123",
            sha1: "deadbeef1234",
            width: 1200,
            height: 800,
            metadata: { title: "Warm Ceramic" },
          },
        ],
      })) as unknown as typeof fetch

    const okAdapter = new SameEnergyAdapter(okFetch)
    const okRes = await okAdapter.search("warm ceramic", 10)
    expect(okRes.items).toHaveLength(1)
    expect(okRes.items[0]!.thumbUrl).toBe("https://blobcdn.same.energy/thumbnails/blobs/de/deadbeef1234")

    const errFetch = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch
    const errRes = await new SameEnergyAdapter(errFetch).search("test", 10)
    expect(errRes.items).toHaveLength(0)
    expect(errRes.error).toContain("429")
  })
})
