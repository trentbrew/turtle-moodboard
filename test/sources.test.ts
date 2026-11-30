import { describe, expect, test } from "bun:test"
import { ArenaAdapter } from "../src/lib/sources/arena"
import { parsePinterestBoardUrl, PinterestAdapter } from "../src/lib/sources/pinterest"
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

  test("PinterestAdapter parses board URLs and paginates BoardFeedResource", async () => {
    expect(parsePinterestBoardUrl("https://www.pinterest.com/trent_brew/turtle_labs/")).toEqual({
      username: "trent_brew",
      slug: "turtle_labs",
      boardPath: "/trent_brew/turtle_labs/",
      canonicalUrl: "https://www.pinterest.com/trent_brew/turtle_labs/",
    })
    expect(parsePinterestBoardUrl("https://www.pinterest.com/pin/12345/")).toBeNull()

    const htmlPayload = `<html><script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
      initialReduxState: {
        boards: {
          "8401": {
            id: "8401",
            name: "turtle_labs",
            description: "Lab refs",
            url: "/trent_brew/turtle_labs/",
            pin_count: 2,
            privacy: "public",
            owner: { id: "u1", username: "trent_brew", full_name: "Trent Brew" },
          },
        },
        resources: { BoardFeedResource: {} },
      },
    })}</script></html>`

    const fakeFetch = (async (input: string | URL) => {
      const url = new URL(String(input))
      if (url.pathname === "/trent_brew/turtle_labs/") {
        return new Response(htmlPayload, {
          status: 200,
          headers: { "set-cookie": "csrftoken=tok123; Path=/" },
        })
      }
      if (url.pathname === "/resource/BoardFeedResource/get/") {
        const dataParam = JSON.parse(url.searchParams.get("data") ?? "{}") as {
          options?: { bookmarks?: string[] }
        }
        if (!dataParam.options?.bookmarks) {
          return Response.json({
            resource_response: {
              bookmark: "page2",
              data: [
                {
                  id: "pin_1",
                  type: "pin",
                  title: "Grid Study",
                  description: "Minimal UI #uidesign",
                  link: "https://example.com/1",
                  dominant_color: "#2A9D8F",
                  pinner: { username: "trent_brew" },
                  images: {
                    "736x": { url: "https://i.pinimg.com/736x/11/22/33.jpg", width: 736, height: 736 },
                    orig: { url: "https://i.pinimg.com/originals/11/22/33.jpg", width: 1200, height: 1200 },
                  },
                },
                { id: "story_1", type: "story" },
              ],
            },
          })
        }
        return Response.json({
          resource_response: {
            bookmark: null,
            data: [
              {
                id: "pin_2",
                type: "pin",
                description: "Concrete Shadow",
                images: {
                  orig: { url: "https://i.pinimg.com/originals/44/55/66.png", width: 800, height: 1000 },
                },
              },
            ],
          },
        })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    const adapter = new PinterestAdapter(fakeFetch)
    const res = await adapter.fetchBoard("https://www.pinterest.com/trent_brew/turtle_labs/")
    expect(res.board.name).toBe("turtle_labs")
    expect(res.pins).toHaveLength(2)
    expect(res.pins[0]!.title).toBe("Grid Study")
    expect(res.pins[0]!.tags).toContain("uidesign")
    expect(res.pins[1]!.imageUrl).toBe("https://i.pinimg.com/originals/44/55/66.png")

    const searchRes = await adapter.search("https://www.pinterest.com/trent_brew/turtle_labs/", 10)
    expect(searchRes.items).toHaveLength(2)
    expect(searchRes.items[0]!.id).toBe("pinterest:pin_1")
  })
})
