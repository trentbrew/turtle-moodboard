#!/usr/bin/env bun
import { MoodboardStore } from "../lib/trellis-store"
import type { VisionProviderId } from "../lib/types"
import { ingestVideo } from "../lib/video-ingest"
import { VisionAnalyzer } from "../lib/vision-analyzer"
import { VisualIndex } from "../lib/visual-index"

function parseArgs(argv: string[]) {
  let filePath: string | undefined
  let url: string | undefined
  let outDir: string | undefined
  let frames = 6
  let analyze = false
  let provider: VisionProviderId | undefined
  let model: string | undefined
  let boardId: string | undefined

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--file" && argv[i + 1]) filePath = argv[++i]
    else if (a === "--url" && argv[i + 1]) url = argv[++i]
    else if (a === "--out" && argv[i + 1]) outDir = argv[++i]
    else if (a === "--frames" && argv[i + 1]) frames = Number(argv[++i]) || 6
    else if (a === "--analyze" || a === "-a") analyze = true
    else if (a === "--provider" && argv[i + 1]) provider = argv[++i] as VisionProviderId
    else if (a === "--model" && argv[i + 1]) model = argv[++i]
    else if (a === "--board" && argv[i + 1]) boardId = argv[++i]
  }
  return { filePath, url, outDir, frames, analyze, provider, model, boardId }
}

const opts = parseArgs(process.argv)
if (!opts.filePath && !opts.url) {
  console.error("Usage: ingest-video --file <path> | --url <url> [--analyze] [--frames N] [--provider gemini|openai|anthropic|ollama]")
  process.exit(2)
}

const index = new VisualIndex()
const store = new MoodboardStore()
const vision = new VisionAnalyzer()

try {
  const res = await ingestVideo({ ...opts, index, store, vision })
  console.log(JSON.stringify({ ok: true, ...res }, null, 2))
} finally {
  index.close()
}
