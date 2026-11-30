export interface ColorSignature {
  palette: string[]
  vector: Float32Array
  meanL: number
  meanC: number
  contrast: number
  edgeEnergy: number
}

const HUE_BINS = 18
const LIGHT_BINS = 6
export const SIGNATURE_DIM = HUE_BINS + LIGHT_BINS + 4 // 28 dims

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function srgbByteToLinear(c255: number): number {
  const c = c255 / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgbByte(c: number): number {
  const clamped = clamp(c, 0, 1)
  const v = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
  return Math.round(clamp(v * 255, 0, 255))
}

export function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbByteToLinear(r)
  const lg = srgbByteToLinear(g)
  const lb = srgbByteToLinear(b)

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)

  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

export function oklabToHex(L: number, a: number, b: number): string {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const rr = linearToSrgbByte(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)
  const gg = linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)
  const bb = linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)

  const hex = (v: number) => v.toString(16).padStart(2, "0").toUpperCase()
  return `#${hex(rr)}${hex(gg)}${hex(bb)}`
}

export function hexToOklab(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "")
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [0, 0, 0]
  const n = parseInt(full, 16)
  return rgbToOklab((n >> 16) & 255, (n >> 8) & 255, n & 255)
}

export function normalizeHex(input: string): string | null {
  const clean = input.trim().replace(/^#/, "")
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean
      .split("")
      .map((c) => c + c)
      .join("")
      .toUpperCase()}`
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `#${clean.toUpperCase()}`
  }
  return null
}

export function normalizeVector(vec: Float32Array): Float32Array {
  let norm = 0
  for (let i = 0; i < vec.length; i++) norm += vec[i]! * vec[i]!
  norm = Math.sqrt(norm)
  if (norm <= 1e-8) return vec
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / norm
  return out
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < len; i++) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    na += va * va
    nb += vb * vb
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom <= 1e-8 ? 0 : dot / denom
}

/** Deterministic farthest-point k-means in OKLab space for 5 perceptual swatches. */
export function extractPaletteFromLabSamples(
  samples: Array<[number, number, number]>,
  k = 5,
): string[] {
  if (samples.length === 0) return ["#141619", "#F4F1EA", "#2A9D8F", "#E76F51", "#26323D"]
  const count = Math.min(k, samples.length)

  // Seed 1: highest chroma or middle sample
  let firstIdx = 0
  let bestScore = -1
  for (let i = 0; i < samples.length; i++) {
    const [, a, b] = samples[i]!
    const c = Math.sqrt(a * a + b * b)
    if (c > bestScore) {
      bestScore = c
      firstIdx = i
    }
  }

  const centroids: Array<[number, number, number]> = [[...samples[firstIdx]!]]
  const minDistSq = new Float64Array(samples.length).fill(Infinity)

  for (let c = 1; c < count; c++) {
    const prev = centroids[c - 1]!
    let farthestIdx = 0
    let maxD = -1
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!
      const dl = s[0] - prev[0]
      const da = s[1] - prev[1]
      const db = s[2] - prev[2]
      const d = dl * dl + da * da + db * db
      if (d < minDistSq[i]!) minDistSq[i] = d
      if (minDistSq[i]! > maxD) {
        maxD = minDistSq[i]!
        farthestIdx = i
      }
    }
    centroids.push([...samples[farthestIdx]!])
  }

  const sums = Array.from({ length: count }, () => [0, 0, 0, 0])
  for (let iter = 0; iter < 8; iter++) {
    for (const row of sums) {
      row[0] = 0
      row[1] = 0
      row[2] = 0
      row[3] = 0
    }
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!
      let bestC = 0
      let bestD = Infinity
      for (let c = 0; c < count; c++) {
        const cent = centroids[c]!
        const dl = s[0] - cent[0]
        const da = s[1] - cent[1]
        const db = s[2] - cent[2]
        const d = dl * dl + da * da + db * db
        if (d < bestD) {
          bestD = d
          bestC = c
        }
      }
      const bucket = sums[bestC]!
      bucket[0]! += s[0]
      bucket[1]! += s[1]
      bucket[2]! += s[2]
      bucket[3]! += 1
    }
    for (let c = 0; c < count; c++) {
      const n = sums[c]![3]!
      if (n > 0) {
        centroids[c] = [sums[c]![0]! / n, sums[c]![1]! / n, sums[c]![2]! / n]
      }
    }
  }

  // Sort by lightness (dark -> light) then deduplicate close hexes
  const sorted = [...centroids].sort((a, b) => a[0] - b[0])
  return sorted.map(([L, a, b]) => oklabToHex(L, a, b))
}

/** Extract OKLCH signature + 5-swatch palette from raw RGB24 bytes (`width * height * 3`). */
export function extractSignatureFromRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
): ColorSignature {
  const totalPixels = Math.max(1, Math.min(width * height, Math.floor(rgb.length / 3)))
  const vec = new Float32Array(SIGNATURE_DIM)
  const samples: Array<[number, number, number]> = []
  const lValues = new Float32Array(totalPixels)

  let sumL = 0
  let sumC = 0
  let edgeSum = 0
  let edgeCount = 0

  for (let i = 0; i < totalPixels; i++) {
    const off = i * 3
    const [L, a, b] = rgbToOklab(rgb[off]!, rgb[off + 1]!, rgb[off + 2]!)
    const C = Math.sqrt(a * a + b * b)
    lValues[i] = L
    sumL += L
    sumC += C

    if (i % 2 === 0 || totalPixels <= 2500) {
      samples.push([L, a, b])
    }

    // Lightness histogram
    const lBin = clamp(Math.floor(L * LIGHT_BINS), 0, LIGHT_BINS - 1)
    vec[HUE_BINS + lBin]! += 1 / totalPixels

    // Hue histogram weighted by chroma
    if (C >= 0.03) {
      let hue = (Math.atan2(b, a) * 180) / Math.PI
      if (hue < 0) hue += 360
      const hBin = clamp(Math.floor((hue / 360) * HUE_BINS), 0, HUE_BINS - 1)
      vec[hBin]! += clamp(C * 4, 0.25, 1.5) / totalPixels
    }

    const x = i % width
    const y = Math.floor(i / width)
    if (x + 1 < width) {
      const rOff = (i + 1) * 3
      const [rL] = rgbToOklab(rgb[rOff]!, rgb[rOff + 1]!, rgb[rOff + 2]!)
      edgeSum += Math.abs(L - rL)
      edgeCount++
    }
    if (y + 1 < height && i + width < totalPixels) {
      const bOff = (i + width) * 3
      const [bL] = rgbToOklab(rgb[bOff]!, rgb[bOff + 1]!, rgb[bOff + 2]!)
      edgeSum += Math.abs(L - bL)
      edgeCount++
    }
  }

  const meanL = sumL / totalPixels
  const meanC = sumC / totalPixels
  let varL = 0
  for (let i = 0; i < totalPixels; i++) {
    const d = lValues[i]! - meanL
    varL += d * d
  }
  const contrast = Math.sqrt(varL / totalPixels)
  const edgeEnergy = edgeCount > 0 ? edgeSum / edgeCount : 0

  const statOffset = HUE_BINS + LIGHT_BINS
  vec[statOffset] = meanL * 0.5
  vec[statOffset + 1] = clamp(meanC * 2.5, 0, 1) * 0.5
  vec[statOffset + 2] = clamp(contrast * 2.5, 0, 1) * 0.35
  vec[statOffset + 3] = clamp(edgeEnergy * 4, 0, 1) * 0.25

  return {
    palette: extractPaletteFromLabSamples(samples, 5),
    vector: normalizeVector(vec),
    meanL,
    meanC,
    contrast,
    edgeEnergy,
  }
}

/** Build a signature vector directly from a list of hex swatches (e.g. from turtle-palette). */
export function paletteToSignatureVector(hexes: string[]): Float32Array {
  const valid = hexes.map(normalizeHex).filter((h): h is string => h !== null)
  const vec = new Float32Array(SIGNATURE_DIM)
  if (valid.length === 0) return vec

  let sumL = 0
  let sumC = 0
  const ls: number[] = []
  for (const hex of valid) {
    const [L, a, b] = hexToOklab(hex)
    const C = Math.sqrt(a * a + b * b)
    sumL += L
    sumC += C
    ls.push(L)

    const lBin = clamp(Math.floor(L * LIGHT_BINS), 0, LIGHT_BINS - 1)
    vec[HUE_BINS + lBin]! += 1 / valid.length

    if (C >= 0.03) {
      let hue = (Math.atan2(b, a) * 180) / Math.PI
      if (hue < 0) hue += 360
      const hBin = clamp(Math.floor((hue / 360) * HUE_BINS), 0, HUE_BINS - 1)
      vec[hBin]! += clamp(C * 4, 0.3, 1.5) / valid.length
    }
  }

  const meanL = sumL / valid.length
  const meanC = sumC / valid.length
  const varL = ls.reduce((acc, l) => acc + (l - meanL) ** 2, 0) / valid.length
  const statOffset = HUE_BINS + LIGHT_BINS
  vec[statOffset] = meanL * 0.5
  vec[statOffset + 1] = clamp(meanC * 2.5, 0, 1) * 0.5
  vec[statOffset + 2] = clamp(Math.sqrt(varL) * 2.5, 0, 1) * 0.35
  vec[statOffset + 3] = 0
  return normalizeVector(vec)
}

/** Symmetric nearest-swatch perceptual OKLab similarity (0..1) between two palettes. */
export function paletteOverlapSimilarity(queryHexes: string[], candidateHexes: string[]): number {
  const qLabs = queryHexes.map(normalizeHex).filter((h): h is string => h !== null).map(hexToOklab)
  const cLabs = candidateHexes.map(normalizeHex).filter((h): h is string => h !== null).map(hexToOklab)
  if (qLabs.length === 0 || cLabs.length === 0) return 0

  const avgMinDist = (from: Array<[number, number, number]>, to: Array<[number, number, number]>) => {
    let total = 0
    for (const [l1, a1, b1] of from) {
      let best = Infinity
      for (const [l2, a2, b2] of to) {
        const d = Math.sqrt((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2)
        if (d < best) best = d
      }
      total += best
    }
    return total / from.length
  }

  const symDist = 0.65 * avgMinDist(qLabs, cLabs) + 0.35 * avgMinDist(cLabs, qLabs)
  return clamp(Math.exp(-symDist * 4.2), 0, 1)
}

export function synthesizeBoardPalette(palettes: string[][], k = 5): string[] {
  const samples = palettes.flat().map(normalizeHex).filter((h): h is string => h !== null).map(hexToOklab)
  return extractPaletteFromLabSamples(samples, k)
}
