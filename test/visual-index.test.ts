import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractSignatureFromRgb } from "../src/lib/color-signature"
import { VisualIndex } from "../src/lib/visual-index"

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turtle-moodboard-idx-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function solidVec(r: number, g: number, b: number) {
  const buf = new Uint8Array(16 * 16 * 3)
  for (let i = 0; i < 256; i++) {
    buf[i * 3] = r
    buf[i * 3 + 1] = g
    buf[i * 3 + 2] = b
  }
  return extractSignatureFromRgb(buf, 16, 16)
}

describe("VisualIndex", () => {
  test("ranks visually and chromatically similar items first", () => {
    const dir = makeTempDir()
    const idx = new VisualIndex({
      dbPath: join(dir, "index.sqlite"),
      thumbsRoot: join(dir, "thumbs"),
      uploadsRoot: join(dir, "uploads"),
    })

    const teal = solidVec(42, 157, 143)
    const cyan = solidVec(56, 178, 172)
    const coral = solidVec(231, 111, 81)

    const toBytes = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength)

    idx.upsertRow({
      id: "file:/teal.png",
      source: "local",
      path_or_url: "/teal.png",
      title: "teal-studio.png",
      width: 800,
      height: 600,
      mtime: 100,
      palette_json: JSON.stringify(teal.palette),
      hist_f32: toBytes(teal.vector),
      clip_f32: null,
      tags_json: JSON.stringify(["studio", "teal"]),
      thumb_path: null,
    })

    idx.upsertRow({
      id: "file:/cyan.png",
      source: "local",
      path_or_url: "/cyan.png",
      title: "cyan-poster.png",
      width: 800,
      height: 600,
      mtime: 101,
      palette_json: JSON.stringify(cyan.palette),
      hist_f32: toBytes(cyan.vector),
      clip_f32: null,
      tags_json: JSON.stringify(["poster"]),
      thumb_path: null,
    })

    idx.upsertRow({
      id: "file:/coral.png",
      source: "local",
      path_or_url: "/coral.png",
      title: "coral-sunset.png",
      width: 800,
      height: 600,
      mtime: 102,
      palette_json: JSON.stringify(coral.palette),
      hist_f32: toBytes(coral.vector),
      clip_f32: null,
      tags_json: JSON.stringify(["sunset"]),
      thumb_path: null,
    })

    const similar = idx.search({ similarTo: "file:/teal.png" })
    expect(similar.items).toHaveLength(2)
    expect(similar.items[0]!.id).toBe("file:/cyan.png")

    const byPalette = idx.search({ palette: ["#E76F51"] })
    expect(byPalette.items[0]!.id).toBe("file:/coral.png")

    const byText = idx.search({ query: "sunset" })
    expect(byText.items).toHaveLength(1)
    expect(byText.items[0]!.id).toBe("file:/coral.png")

    idx.close()
  })
})
