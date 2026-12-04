#!/usr/bin/env bun
// Embed indexed images with Gemini. Safe to stop and rerun.
//   turtle secret run --env TURTLE_MOODBOARD_EMBED_KEY=gemini -- bun run embed
import { EMBED_KEY_ENV, embedPending, GeminiEmbedder } from "../lib/gemini-embed"
import { VisualIndex } from "../lib/visual-index"

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

const gemini = GeminiEmbedder.fromEnv()
if (!gemini) {
  console.error(`${EMBED_KEY_ENV} is not set`)
  process.exit(1)
}
const index = new VisualIndex()
const result = await embedPending(index, gemini, {
  source: arg("--source"),
  limit: Number(arg("--limit")) || undefined,
  wait: true,
  log: (msg) => console.log(`${new Date().toLocaleTimeString()} ${msg}`),
})
index.close()
console.log(JSON.stringify(result))
process.exit(result.error ? 1 : 0)
