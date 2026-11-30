import { describe, expect, test } from "bun:test"
import {
  cosineSimilarity,
  extractSignatureFromRgb,
  normalizeHex,
  paletteOverlapSimilarity,
  paletteToSignatureVector,
  synthesizeBoardPalette,
} from "../src/lib/color-signature"

function makeSolidRgb(r: number, g: number, b: number, w = 16, h = 16): Uint8Array {
  const buf = new Uint8Array(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = r
    buf[i * 3 + 1] = g
    buf[i * 3 + 2] = b
  }
  return buf
}

describe("OKLCH color signatures & palette extraction", () => {
  test("extractSignatureFromRgb extracts dominant color accurately", () => {
    const tealBuf = makeSolidRgb(42, 157, 143)
    const sig = extractSignatureFromRgb(tealBuf, 16, 16)
    expect(sig.palette).toHaveLength(5)
    expect(sig.palette[0]).toBe("#2A9D8F")
    expect(sig.meanC).toBeGreaterThan(0.05)
  })

  test("paletteToSignatureVector ranks matching image higher than opposite hue", () => {
    const tealSig = extractSignatureFromRgb(makeSolidRgb(42, 157, 143), 16, 16)
    const redSig = extractSignatureFromRgb(makeSolidRgb(220, 60, 50), 16, 16)
    const queryVec = paletteToSignatureVector(["#2A9D8F", "#1F7A6F"])

    expect(cosineSimilarity(queryVec, tealSig.vector)).toBeGreaterThan(
      cosineSimilarity(queryVec, redSig.vector),
    )
    expect(paletteOverlapSimilarity(["#2A9D8F"], tealSig.palette)).toBeGreaterThan(
      paletteOverlapSimilarity(["#2A9D8F"], redSig.palette),
    )
  })

  test("synthesizeBoardPalette produces 5 valid hex swatches", () => {
    const pal = synthesizeBoardPalette([
      ["#141619", "#F4F1EA", "#2A9D8F"],
      ["#E76F51", "#26323D", "#2A9D8F"],
    ])
    expect(pal).toHaveLength(5)
    for (const hex of pal) {
      expect(normalizeHex(hex)).toBe(hex)
    }
  })
})
