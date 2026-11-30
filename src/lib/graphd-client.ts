import { existsSync } from "node:fs"
import { graphdSocketPath } from "../paths"

export interface CatalogImageFile {
  id: string
  path: string
  kind: string
  ext: string
  size: number
  mtime: number
  title: string | null
}

export interface FilesPage {
  total: number
  limit: number
  offset: number
  items: CatalogImageFile[]
}

export class GraphdClient {
  constructor(private readonly socketPath: string = graphdSocketPath()) {}

  isAvailable(): boolean {
    return existsSync(this.socketPath)
  }

  async listImages(opts: { limit?: number; offset?: number; q?: string; sort?: "mtime" | "frecency" } = {}): Promise<FilesPage> {
    if (!this.isAvailable()) {
      return { total: 0, limit: opts.limit ?? 100, offset: opts.offset ?? 0, items: [] }
    }
    const url = new URL("http://localhost/files")
    url.searchParams.set("kind", "image")
    url.searchParams.set("limit", String(opts.limit ?? 200))
    url.searchParams.set("offset", String(opts.offset ?? 0))
    if (opts.q) url.searchParams.set("q", opts.q)
    if (opts.sort) url.searchParams.set("sort", opts.sort)

    const res = await fetch(url.toString(), {
      unix: this.socketPath,
      signal: AbortSignal.timeout(4000),
    } as RequestInit)
    if (!res.ok) {
      throw new Error(`graphd /files returned ${res.status}`)
    }
    return (await res.json()) as FilesPage
  }

  async listAllImages(maxItems = 5000): Promise<CatalogImageFile[]> {
    const pageSize = 500
    const all: CatalogImageFile[] = []
    let offset = 0
    while (all.length < maxItems) {
      const page = await this.listImages({ limit: pageSize, offset, sort: "mtime" })
      all.push(...page.items)
      if (page.items.length < pageSize || all.length >= page.total) break
      offset += pageSize
    }
    return all.slice(0, maxItems)
  }

  async fetchRaw(filePath: string): Promise<Response> {
    const url = new URL("http://localhost/files/raw")
    url.searchParams.set("path", filePath)
    return fetch(url.toString(), {
      unix: this.socketPath,
      signal: AbortSignal.timeout(4000),
    } as RequestInit)
  }
}
