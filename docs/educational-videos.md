# Educational Videos Roadmap

Notes on applying `turtle-moodboard` + `mp4` ingestion to educational videos, what already works out of the box, current bottlenecks, and planned enhancements to circle back to.

## Two Distinct Use Cases

### 1. Visual Craft & Explainer Production Reference (Works Today)
Using `mp4 <url>` / `extractVideoKeyframes` + `VisionAnalyzer` as a visual swipe file for studying how strong educational videos (e.g., 3Blue1Brown, Kurzgesagt, Vox, Primer) communicate visually:
- **Timeline & Color Script:** `sheetUrl` contact sheets, timestamped `VideoKeyframe` thumbnails, and `colorScript` (`synthesizeBoardPalette`) show visual pacing, chapter transitions, and color-coding across a video at a glance.
- **Beat Pinning:** Individual keyframes store `videoId` and `timestampSec`, allowing specific diagrams, transitions, or typography frames to be pinned onto `Moodboard` entities in Trellis.
- **Editorial/Motion Critique:** The existing `ANALYSIS_PROMPT` ("Jean Froggo") captures lighting, tactile weight, pacing/tempo, and visual tension—useful for art direction and motion-design reference.

### 2. Lecture, Talk & Concept Retrieval (Needs Targeted Extensions)
Ingesting tutorials, lectures, chalk-talks, or technical demos to search and revisit the *subject matter* itself hits several friction points in the current pipeline.

---

## Current Bottlenecks in the Codebase

| Area | Current Behavior | Impact on Educational Content |
|---|---|---|
| **Transcript cap** | `cleanSrtTranscript(raw, 800)` in `src/lib/video-ingest.ts` stores only an 800-character `transcriptExcerpt` (`transcript_excerpt` in `videos` table). | Loses most spoken explanation, terminology, and timestamp alignment beyond ~1 minute of speech. |
| **Fixed-interval sampling** | `extractVideoKeyframes` samples `count` (2–12, default 6) evenly spaced timestamps across `durationSec`. | Skips brief slide transitions, dense 2–3s diagrams, equations, or chalkboard reveals; oversamples talking-head segments. |
| **Art-direction vision schema** | `VisionAnalyzer` (`src/lib/vision-analyzer.ts`) uses `SYNAESTHETIC_SCHEMA` (`keySignature`, `tempo`, `sonicProfile`, `season`, `tactileWeight`). | Produces poetic metadata instead of extracting the concept taught, diagram structure, on-screen text/formulas, or visual metaphor. |
| **Visual-only embeddings** | `VisualIndex` (`src/lib/visual-index.ts`) relies on 28-dim OKLCH histograms + optional `ViT-B-32` OpenCLIP embeddings. | Dark-mode code walkthroughs, slides, and whiteboard frames look nearly identical visually despite completely different content. |

---

## Proposed Extensions (When Circling Back)

1. **Scene-Cut + Slide-Change Keyframe Extraction (`src/lib/video-ingest.ts`)**
   - Add an optional `mode: "uniform" | "scene"` (e.g. `mp4 <url> --mode scene`) using `ffmpeg` scene-change detection (`select='gt(scene,0.25)'` + minimum spacing + frame deduplication) so actual slide changes and diagram builds are captured cleanly.
   - Support higher frame ceilings for long lectures (e.g., adaptive count or chapter-based sampling from `.info.json` `chapters`).

2. **Full Timestamped Transcript & Keyframe Alignment (`src/lib/video-ingest.ts`, `src/lib/visual-index.ts`)**
   - Parse `.srt` cues into `{ startSec, endSec, text }` segments instead of flattening and slicing to 800 chars.
   - Persist full transcript / segments in SQLite (`FTS5` or indexed segments table) and attach the nearest spoken window (`±15s`) to each `VideoKeyframe` / `vframe:*` row so concept queries jump straight to the matching frame timestamp.

3. **Selectable Analysis Lenses (`src/lib/vision-analyzer.ts`, `src/lib/types.ts`)**
   - Keep `"froggo"` (synaesthetic art-direction lens) as default for moodboards.
   - Add an `"explainer"` / `"study"` lens with a dedicated schema:
     - `concept`: core idea or topic demonstrated on screen
     - `diagramType`: e.g. `architecture`, `equation`, `timeline`, `code`, `graph`, `talking-head`, `3d-simulation`
     - `visualMetaphor`: how the abstract idea is made concrete visually
     - `onScreenText`: key labels, equations, or symbols read from the frame (lightweight OCR via the vision model)
     - `takeaway`: 1-sentence pedagogical summary

4. **Hybrid Text + Visual Search (`src/lib/visual-index.ts`, `src/server.ts`)**
   - Include transcript segments, `onScreenText`, and `concept` fields in `VisualIndex.search()` alongside OpenCLIP and OKLCH signature matching.
   - Deep-link timestamped frames directly back to the source URL (`?t=<sec>`) or local `mp4` playback at `timestampSec`.
