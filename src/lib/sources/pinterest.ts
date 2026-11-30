import type { ReferenceItem } from "../types"
import type { ExternalSearchResult, VisualSourceAdapter } from "./types"

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"

const RESERVED_SEGMENTS = new Set([
  "pin",
  "search",
  "ideas",
  "today",
  "settings",
  "business",
  "resource",
  "login",
  "signup",
  "_",
])

export interface PinterestBoardMeta {
  id: string
  name: string
  description: string
  url: string
  path: string
  privacy: string
  pinCountReported: number
  sectionCount: number
  followerCount: number
  createdAt?: string
  boardOrderModifiedAt?: string
  owner?: {
    id?: string
    username?: string
    fullName?: string
  }
  coverImageUrl?: string
}

export interface PinterestPinRecord {
  id: string
  nodeId?: string
  title: string
  description: string
  altText?: string
  sourceLink?: string
  domain?: string
  pinUrl: string
  imageUrl: string
  thumbUrl: string
  imageSignature?: string
  width?: number
  height?: number
  dominantColor?: string
  repinCount?: number
  pinner?: string
  tags: string[]
}

export interface PinterestBoardResult {
  board: PinterestBoardMeta
  pins: PinterestPinRecord[]
}

interface RawPinImage {
  url?: string
  width?: number
  height?: number
}

interface RawPin {
  id?: string
  node_id?: string
  type?: string
  title?: string | null
  grid_title?: string | null
  description?: string | null
  alt_text?: string | null
  auto_alt_text?: string | null
  link?: string | null
  domain?: string | null
  dominant_color?: string | null
  repin_count?: number | null
  image_signature?: string | null
  pinner?: { username?: string; full_name?: string } | null
  images?: Record<string, RawPinImage | undefined>
}

interface RawBoard {
  id?: string
  name?: string
  description?: string
  url?: string
  privacy?: string
  pin_count?: number
  section_count?: number
  follower_count?: number
  created_at?: string
  board_order_modified_at?: string
  image_cover_hd_url?: string
  image_cover_url?: string
  owner?: { id?: string; username?: string; full_name?: string }
}

export function parsePinterestBoardUrl(
  input: string,
): { username: string; slug: string; boardPath: string; canonicalUrl: string } | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!/(^|\.)pinterest\.[a-z.]+$/i.test(parsed.hostname)) return null
  const parts = parsed.pathname.split("/").filter(Boolean)
  if (parts.length < 2) return null
  const [username, slug] = parts
  if (!username || !slug || RESERVED_SEGMENTS.has(username.toLowerCase())) return null
  const boardPath = `/${username}/${slug}/`
  return {
    username,
    slug,
    boardPath,
    canonicalUrl: `https://www.pinterest.com${boardPath}`,
  }
}

function collectCookies(res: Response, jar: Map<string, string>): void {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] }
  const rawList =
    typeof hdrs.getSetCookie === "function"
      ? hdrs.getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : []
  for (const raw of rawList) {
    const first = raw.split(";")[0]?.trim()
    if (!first) continue
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim())
  }
}

function formatCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}

function extractHashtags(text: string): string[] {
  const matches = text.match(/#[a-z0-9_-]{2,}/gi) ?? []
  return matches.map((t) => t.slice(1).toLowerCase())
}

function normalizePin(raw: RawPin, boardSlug: string, boardUrl: string): PinterestPinRecord | null {
  if (!raw || raw.type !== "pin" || !raw.id) return null
  const imgs = raw.images ?? {}
  const orig = imgs.orig ?? imgs["736x"] ?? imgs["474x"] ?? Object.values(imgs).find((v) => v?.url)
  const thumb = imgs["736x"] ?? imgs["474x"] ?? imgs["236x"] ?? orig
  if (!orig?.url) return null

  const title = (raw.title || raw.grid_title || "").trim()
  const description = (raw.description || "").trim()
  const altText = (raw.alt_text || raw.auto_alt_text || "").trim() || undefined
  const fallbackTitle = title || description.slice(0, 80) || altText?.slice(0, 80) || `Pin ${raw.id.slice(0, 12)}`
  const tags = [...new Set(["pinterest", boardSlug.toLowerCase(), ...extractHashtags(description)])].slice(0, 12)

  return {
    id: raw.id,
    nodeId: raw.node_id,
    title: fallbackTitle,
    description,
    altText,
    sourceLink: raw.link?.trim() || undefined,
    domain: raw.domain?.trim() || undefined,
    pinUrl: /^\d+$/.test(raw.id) ? `https://www.pinterest.com/pin/${raw.id}/` : boardUrl,
    imageUrl: orig.url,
    thumbUrl: thumb?.url || orig.url,
    imageSignature: raw.image_signature ?? undefined,
    width: orig.width ?? undefined,
    height: orig.height ?? undefined,
    dominantColor: raw.dominant_color ?? undefined,
    repinCount: typeof raw.repin_count === "number" ? raw.repin_count : undefined,
    pinner: raw.pinner?.full_name || raw.pinner?.username || undefined,
    tags,
  }
}

export function pinToReferenceItem(pin: PinterestPinRecord): ReferenceItem {
  return {
    id: `pinterest:${pin.id}`,
    source: "pinterest",
    title: pin.title,
    thumbUrl: pin.thumbUrl,
    imageUrl: pin.imageUrl,
    sourceUrl: pin.sourceLink || pin.imageUrl,
    pageUrl: pin.pinUrl,
    author: pin.pinner,
    width: pin.width,
    height: pin.height,
    palette: pin.dominantColor ? [pin.dominantColor.toUpperCase()] : [],
    tags: pin.tags,
  }
}

export class PinterestAdapter implements VisualSourceAdapter {
  readonly id = "pinterest" as const

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async fetchBoard(boardUrl: string, maxPages = 40): Promise<PinterestBoardResult> {
    const parsed = parsePinterestBoardUrl(boardUrl)
    if (!parsed) {
      throw new Error("Invalid Pinterest board URL (expected https://www.pinterest.com/<user>/<board>/)")
    }

    const cookies = new Map<string, string>()
    const htmlRes = await this.fetchImpl(parsed.canonicalUrl, {
      headers: {
        "user-agent": USER_AGENT,
        "accept-language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!htmlRes.ok) {
      throw new Error(`Pinterest board fetch failed (HTTP ${htmlRes.status})`)
    }
    collectCookies(htmlRes, cookies)
    const html = await htmlRes.text()

    const initMatch = html.match(/<script[^>]+id="__PWS_INITIAL_PROPS__"[^>]*>([\s\S]*?)<\/script>/)
    if (!initMatch?.[1]) {
      throw new Error("Could not find Pinterest board state in page HTML")
    }

    const initProps = JSON.parse(initMatch[1]) as {
      initialReduxState?: {
        boards?: Record<string, RawBoard>
        resources?: {
          BoardFeedResource?: Record<string, { data?: RawPin[]; nextBookmark?: string | null }>
        }
      }
    }

    const redux = initProps.initialReduxState ?? {}
    const rawBoard = Object.values(redux.boards ?? {})[0]
    if (!rawBoard?.id) {
      throw new Error("Board metadata not found (board may be private or nonexistent)")
    }

    const boardPath = rawBoard.url || parsed.boardPath
    const boardMeta: PinterestBoardMeta = {
      id: rawBoard.id,
      name: rawBoard.name || parsed.slug,
      description: rawBoard.description || "",
      url: `https://www.pinterest.com${boardPath}`,
      path: boardPath,
      privacy: rawBoard.privacy || "public",
      pinCountReported: rawBoard.pin_count ?? 0,
      sectionCount: rawBoard.section_count ?? 0,
      followerCount: rawBoard.follower_count ?? 0,
      createdAt: rawBoard.created_at,
      boardOrderModifiedAt: rawBoard.board_order_modified_at,
      owner: rawBoard.owner
        ? {
            id: rawBoard.owner.id,
            username: rawBoard.owner.username,
            fullName: rawBoard.owner.full_name,
          }
        : undefined,
      coverImageUrl: rawBoard.image_cover_hd_url || rawBoard.image_cover_url,
    }

    const pins: PinterestPinRecord[] = []
    const seen = new Set<string>()
    const addRawPins = (batch: RawPin[]) => {
      for (const raw of batch) {
        const pin = normalizePin(raw, parsed.slug, boardMeta.url)
        if (pin && !seen.has(pin.id)) {
          seen.add(pin.id)
          pins.push(pin)
        }
      }
    }

    // Paginate BoardFeedResource from page 1 to retrieve full pin metadata (title, description, link, orig images).
    let bookmark: string | null = null
    let apiFailed = false
    for (let page = 0; page < maxPages; page++) {
      const options: Record<string, unknown> = {
        board_id: boardMeta.id,
        board_url: boardPath,
        currentFilter: -1,
        field_set_key: "react_grid_pin",
        filter_section_pins: true,
        sort: "default",
        layout: "default",
        page_size: 25,
        redux_normalize_feed: true,
      }
      if (bookmark) options.bookmarks = [bookmark]

      const params = new URLSearchParams({
        source_url: boardPath,
        data: JSON.stringify({ options, context: {} }),
      })
      const headers: Record<string, string> = {
        "user-agent": USER_AGENT,
        accept: "application/json, text/javascript, */*, q=0.01",
        "x-requested-with": "XMLHttpRequest",
        "x-pinterest-appstate": "active",
        "x-pinterest-source-url": boardPath,
        "x-pinterest-pws-handler": "www/[username]/[slug].js",
        referer: boardMeta.url,
      }
      const cookieHeader = formatCookieHeader(cookies)
      if (cookieHeader) headers.cookie = cookieHeader
      const csrf = cookies.get("csrftoken")
      if (csrf) headers["x-csrftoken"] = csrf

      const apiRes = await this.fetchImpl(
        `https://www.pinterest.com/resource/BoardFeedResource/get/?${params.toString()}`,
        { headers, signal: AbortSignal.timeout(15000) },
      )
      if (!apiRes.ok) {
        if (page === 0) {
          apiFailed = true
          break
        }
        break
      }
      collectCookies(apiRes, cookies)
      const payload = (await apiRes.json()) as {
        resource_response?: { data?: RawPin[]; bookmark?: string | null }
      }
      const batch = payload.resource_response?.data ?? []
      addRawPins(batch)
      bookmark = payload.resource_response?.bookmark ?? null
      if (!bookmark || bookmark === "-end-" || batch.length === 0) break
    }

    // Fallback to initial SSR pins if the paginated endpoint was blocked on page 0.
    if (apiFailed || pins.length === 0) {
      const ssrFeed = Object.values(redux.resources?.BoardFeedResource ?? {})[0]
      if (ssrFeed?.data) addRawPins(ssrFeed.data)
    }

    return { board: boardMeta, pins }
  }

  async search(query: string, limit = 24): Promise<ExternalSearchResult> {
    const parsed = parsePinterestBoardUrl(query)
    if (!parsed) {
      return { source: "pinterest", items: [] }
    }
    try {
      const result = await this.fetchBoard(parsed.canonicalUrl)
      return {
        source: "pinterest",
        items: result.pins.slice(0, limit).map(pinToReferenceItem),
      }
    } catch (err) {
      return {
        source: "pinterest",
        items: [],
        error: err instanceof Error ? err.message : "Pinterest request failed",
      }
    }
  }
}
