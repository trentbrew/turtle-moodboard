import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { defaultMp4Dir, videosWorkDir } from "../paths"
import { synthesizeBoardPalette } from "./color-signature"
import type { MoodboardStore } from "./trellis-store"
import type { ReferenceItem, SynaestheticMeta, VideoKeyframe, VideoReference, VisionProviderId } from "./types"
import { imageFileToJpegBase64, type VisionAnalyzer } from "./vision-analyzer"
import type { VisualIndex } from "./visual-index"

export interface VideoProbe {
  durationSec: number
  width: number
  height: number
}

export interface YtdlpResult {
  filePath: string
  title: string
  channel?: string
  durationSec: number
  sourceUrl: string
  tags: string[]
  transcriptExcerpt?: string
}

export function cleanSrtTranscript(srtRaw: string, maxChars = 800): string {
  const lines = srtRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false
      if (/^\d+$/.test(l)) return false
      if (/^\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->/.test(l)) return false
      return true
    })
    .map((l) => l.replace(/<[^>]+>/g, ""))

  const deduped: string[] = []
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line)
  }
  return deduped.join(" ").replace(/\s+/g, " ").trim().slice(0, maxChars)
}

export async function probeVideo(videoPath: string): Promise<VideoProbe> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "format=duration:stream=width,height",
      "-of",
      "json",
      videoPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const out = await new Response(proc.stdout).text()
  const code = await proc.exited
  if (code !== 0) {
    const err = await new Response(proc.stderr).text()
    throw new Error(`ffprobe failed: ${err.slice(0, 160)}`)
  }
  const parsed = JSON.parse(out) as {
    format?: { duration?: string }
    streams?: Array<{ width?: number; height?: number }>
  }
  const stream = parsed.streams?.[0]
  return {
    durationSec: Number(parsed.format?.duration) || 0,
    width: Number(stream?.width) || 0,
    height: Number(stream?.height) || 0,
  }
}

export function readSidecarMetadata(
  filePath: string,
  fallbackUrl: string,
): { title: string; channel?: string; durationSec: number; sourceUrl: string; tags: string[]; transcriptExcerpt?: string } {
  const stem = filePath.replace(/\.[^.]+$/, "")
  const infoPath = `${stem}.info.json`
  let title = basename(stem)
  let channel: string | undefined
  let durationSec = 0
  let sourceUrl = fallbackUrl
  let tags: string[] = []

  if (existsSync(infoPath)) {
    try {
      const info = JSON.parse(readFileSync(infoPath, "utf8")) as {
        title?: string
        channel?: string
        uploader?: string
        duration?: number
        webpage_url?: string
        tags?: string[]
      }
      if (info.title) title = info.title
      channel = info.channel || info.uploader || undefined
      durationSec = Number(info.duration) || 0
      if (info.webpage_url) sourceUrl = info.webpage_url
      if (Array.isArray(info.tags)) {
        tags = info.tags.filter((t): t is string => typeof t === "string").slice(0, 10)
      }
    } catch {}
  }

  let transcriptExcerpt: string | undefined
  const basePrefix = basename(stem)
  const dir = filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) || "."
  try {
    const srtName = readdirSync(dir).find((f) => f.startsWith(basePrefix) && f.endsWith(".srt"))
    if (srtName) {
      const raw = readFileSync(join(dir, srtName), "utf8")
      const cleaned = cleanSrtTranscript(raw, 800)
      if (cleaned) transcriptExcerpt = cleaned
    }
  } catch {}

  return { title, channel, durationSec, sourceUrl, tags, transcriptExcerpt }
}

export async function downloadVideoWithYtdlp(url: string, outDir: string): Promise<YtdlpResult> {
  mkdirSync(outDir, { recursive: true })
  const template = join(outDir, "%(title).80B-%(id)s.%(ext)s")
  const proc = Bun.spawn(
    [
      "yt-dlp",
      "-f",
      "bv*[vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/b",
      "--merge-output-format",
      "mp4",
      "--write-info-json",
      "--write-auto-subs",
      "--sub-lang",
      "en.*",
      "--convert-subs",
      "srt",
      "--no-playlist",
      "--print",
      "after_move:filepath",
      "-o",
      template,
      url,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (code !== 0) {
    throw new Error(`yt-dlp failed (${code}): ${stderr.slice(0, 240)}`)
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const filePath = lines[lines.length - 1]
  if (!filePath || !existsSync(filePath)) {
    throw new Error("yt-dlp did not output a readable video file path")
  }

  return { filePath, ...readSidecarMetadata(filePath, url) }
}

export interface KeyframeExtractionResult {
  keyframes: VideoKeyframe[]
  frameItems: ReferenceItem[]
  colorScript: string[]
  posterPath: string
  sheetPath: string
  gridPath: string
}

export async function extractVideoKeyframes(opts: {
  videoId: string
  videoPath: string
  title: string
  sourceUrl: string
  durationSec: number
  frameCount?: number
  tags?: string[]
  index: VisualIndex
  workRoot?: string
}): Promise<KeyframeExtractionResult> {
  const count = Math.min(12, Math.max(2, opts.frameCount ?? 6))
  const hash = opts.videoId.replace(/^video:/, "")
  const workDir = join(opts.workRoot ?? videosWorkDir(), hash)
  mkdirSync(workDir, { recursive: true })

  const dur = Math.max(0.5, opts.durationSec)
  const margin = Math.min(dur * 0.12, Math.max(0.2, dur * 0.04))
  const start = dur > 1 ? margin : 0
  const end = Math.max(start, dur - margin)
  const span = Math.max(0, end - start)

  const frameFiles: Array<{ path: string; ts: number; idx: number }> = []
  for (let i = 0; i < count; i++) {
    const frac = count === 1 ? 0.5 : i / (count - 1)
    const ts = Number((start + span * frac).toFixed(2))
    const outPath = join(workDir, `frame-${String(i).padStart(2, "0")}.jpg`)
    const proc = Bun.spawn(
      ["ffmpeg", "-y", "-ss", String(ts), "-i", opts.videoPath, "-frames:v", "1", "-q:v", "2", outPath],
      { stdout: "ignore", stderr: "ignore" },
    )
    const code = await proc.exited
    if (code === 0 && existsSync(outPath)) {
      frameFiles.push({ path: outPath, ts, idx: i })
    }
  }

  if (frameFiles.length === 0) {
    throw new Error("ffmpeg failed to extract any keyframes from video")
  }

  // Index each extracted keyframe in VisualIndex
  const keyframes: VideoKeyframe[] = []
  const frameItems: ReferenceItem[] = []
  for (const ff of frameFiles) {
    const frameId = `vframe:${hash}:${ff.idx}`
    const item = await opts.index.indexLocalFile({
      id: frameId,
      source: "video",
      filePath: ff.path,
      title: `${opts.title} @ ${Math.round(ff.ts)}s`,
      sourceUrl: opts.sourceUrl,
      videoId: opts.videoId,
      timestampSec: ff.ts,
      tags: [...new Set(["video", ...(opts.tags ?? [])])].slice(0, 14),
    })
    if (item) {
      frameItems.push(item)
      keyframes.push({
        frameId: item.id,
        timestampSec: ff.ts,
        thumbUrl: item.thumbUrl,
        palette: item.palette,
      })
    }
  }

  // Build 2x2 grid for VisionAnalyzer (pick 4 spread frames)
  const gridIndices = [
    0,
    Math.floor((frameFiles.length - 1) * 0.33),
    Math.floor((frameFiles.length - 1) * 0.66),
    frameFiles.length - 1,
  ]
  const gridSources = gridIndices.map((idx) => frameFiles[idx]!.path)
  const gridPath = join(workDir, "grid.jpg")
  const gridProc = Bun.spawn(
    ["magick", "montage", ...gridSources, "-tile", "2x2", "-geometry", "320x180+4+4", "-background", "#0b0c0e", gridPath],
    { stdout: "ignore", stderr: "ignore" },
  )
  await gridProc.exited

  // Build full contact sheet for inspector
  const sheetPath = join(workDir, "sheet.webp")
  const cols = Math.min(3, frameFiles.length)
  const sheetProc = Bun.spawn(
    [
      "magick",
      "montage",
      ...frameFiles.map((f) => f.path),
      "-tile",
      `${cols}x`,
      "-geometry",
      "320x180+4+4",
      "-background",
      "#0b0c0e",
      "-quality",
      "82",
      sheetPath,
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  await sheetProc.exited

  const colorScript = synthesizeBoardPalette(
    keyframes.map((k) => k.palette),
    Math.min(6, Math.max(5, keyframes.length)),
  )

  return {
    keyframes,
    frameItems,
    colorScript,
    posterPath: frameFiles[0]!.path,
    sheetPath: existsSync(sheetPath) ? sheetPath : frameFiles[0]!.path,
    gridPath: existsSync(gridPath) ? gridPath : frameFiles[0]!.path,
  }
}

export async function ingestVideo(opts: {
  url?: string
  filePath?: string
  outDir?: string
  frames?: number
  analyze?: boolean
  provider?: VisionProviderId
  model?: string
  boardId?: string
  index: VisualIndex
  store: MoodboardStore
  vision?: VisionAnalyzer
  workRoot?: string
}): Promise<{
  video: VideoReference
  graphSynced: boolean
  graphEntityId: string
  pinnedBoardId?: string
  analysisError?: string
}> {
  let filePath = opts.filePath
  let title = filePath ? basename(filePath).replace(/\.[^.]+$/, "") : "Untitled Video"
  let channel: string | undefined
  let durationSec = 0
  let sourceUrl = opts.url || (filePath ? `file://${filePath}` : "")
  let tags: string[] = []
  let transcriptExcerpt: string | undefined

  if (!filePath && opts.url) {
    const dl = await downloadVideoWithYtdlp(opts.url, opts.outDir ?? defaultMp4Dir())
    filePath = dl.filePath
    title = dl.title
    channel = dl.channel
    durationSec = dl.durationSec
    sourceUrl = dl.sourceUrl
    tags = dl.tags
    transcriptExcerpt = dl.transcriptExcerpt
  } else if (filePath && existsSync(filePath)) {
    const sidecar = readSidecarMetadata(filePath, sourceUrl)
    title = sidecar.title
    channel = sidecar.channel
    durationSec = sidecar.durationSec
    sourceUrl = sidecar.sourceUrl
    tags = sidecar.tags
    transcriptExcerpt = sidecar.transcriptExcerpt
  }

  if (!filePath || !existsSync(filePath)) {
    throw new Error("valid local filePath or downloadable url required")
  }

  const probe = await probeVideo(filePath)
  if (!durationSec) durationSec = probe.durationSec

  const hash = createHash("sha256").update(sourceUrl || filePath).digest("hex").slice(0, 16)
  const videoId = `video:${hash}`

  const extracted = await extractVideoKeyframes({
    videoId,
    videoPath: filePath,
    title,
    sourceUrl,
    durationSec,
    frameCount: opts.frames ?? 6,
    tags,
    index: opts.index,
    workRoot: opts.workRoot,
  })

  let meta: SynaestheticMeta | undefined
  let analysisError: string | undefined

  if (opts.analyze && opts.vision) {
    try {
      const gridBase64 = await imageFileToJpegBase64(extracted.gridPath, 640)
      if (gridBase64) {
        meta = await opts.vision.analyzeVideoGrid({
          gridBase64,
          title,
          channel,
          durationSec,
          colorScript: extracted.colorScript,
          transcriptExcerpt,
          provider: opts.provider,
          model: opts.model,
        })
        tags = [...new Set([...tags, ...meta.tags])]
      }
    } catch (err) {
      analysisError = err instanceof Error ? err.message : "video analysis failed"
    }
  }

  const video: VideoReference = {
    id: videoId,
    title,
    channel,
    durationSec,
    width: probe.width || undefined,
    height: probe.height || undefined,
    sourceUrl,
    localPath: filePath,
    posterUrl: extracted.keyframes[0]?.thumbUrl ?? "",
    sheetUrl: `/api/videos/${encodeURIComponent(videoId)}/sheet`,
    keyframes: extracted.keyframes,
    colorScript: extracted.colorScript,
    transcriptExcerpt,
    tags,
    meta,
    createdAt: new Date().toISOString(),
  }

  opts.index.upsertVideo({
    ...video,
    posterPath: extracted.posterPath,
    sheetPath: extracted.sheetPath,
    gridPath: extracted.gridPath,
  })
  if (meta) {
    opts.index.setVideoMeta(video.id, meta)
  }

  const graph = await opts.store.upsertVideoReference(video)
  let pinnedBoardId: string | undefined
  if (opts.boardId && extracted.frameItems[0]) {
    const pinnedItem: ReferenceItem = {
      ...extracted.frameItems[0],
      title: `${title} (Video)`,
      palette: extracted.colorScript,
      meta,
      sourceUrl,
    }
    const board = await opts.store.pinItemToBoard(opts.boardId, pinnedItem, channel ? `Video by ${channel}` : "Video reference")
    pinnedBoardId = board.id
  }

  return {
    video,
    graphSynced: graph.synced,
    graphEntityId: graph.entityId,
    pinnedBoardId,
    analysisError,
  }
}
