# Turtle Moodboard

> [!IMPORTANT]
> **This is not TurtleOS.** It is closer to **TrentOS** — diet dogfood built for my own workflow and machine setup. Expect personal defaults and local dependencies (`turtle-graphd`, `turtle secret`, `systemd`, etc.) rather than a general-purpose release.

A **Same Energy**-inspired visual search, moodboard curation, and palette-extraction studio built with Svelte 5, Vite, Bun, and SQLite, designed to pair with [`turtle-palette`](https://github.com/trentbrew/turtle-palette) and persist boards in Trellis.

## Features

- **Local Visual Library Indexing**: Connects to `turtle-graphd` (`GET /files?kind=image`) to incrementally index local images into `$XDG_STATE_HOME/turtleos/moodboard/index.sqlite` with cached WebP thumbnails.
- **Hybrid Similarity Search ("Same Energy")**:
  - **Tier 1 (Zero-download, always on)**: 28-dimensional perceptual OKLCH color-histogram, lightness/contrast spread, edge-energy signature, and 5-swatch OKLab k-means palette extraction.
  - **Tier 2 (Optional local ML)**: On-demand `uv run scripts/embed_worker.py` OpenCLIP (`ViT-B-32`) embeddings for natural-language vibe queries and semantic image-to-image matching.
- **Palette ↔ Moodboard Bridge**: Search references matching any hex list or `turtle-palette` / `coolors.co` URL (`?palette=...`), or extract a 5-color palette from any image/board and send it straight to `turtle-palette` (`http://127.0.0.1:19556/#...`).
- **External Discovery & Direct Input**: Public **Are.na** v2 search & channel browser, **Same Energy** search adapter, drag-and-drop image upload, `Ctrl+V` clipboard image paste, and URL import.
- **Trellis Hub Curation**: Pin references with notes and tags into `Moodboard` entities synced to Trellis Hub (`:4310`, with local JSON fallback) and link directly to `StyleGuide` entities.
- **Chrome Extension (`extension/`)**: Right-click any image, use the hover-to-clip picker (`Alt+Shift+M`), or scan page images to download, extract OKLCH swatches, ingest a `VisualReference` into Trellis Hub, and optionally run on-the-fly Ollama synaesthetic analysis.

## Vision metadata queue

Every ingested image gets synaesthetic metadata, and every board gets a Jean Froggo critique
once all its pins are analyzed. The queue is the index: any image without `meta_json` is waiting,
so nothing is lost on restart and no ingest is skipped because another run is busy.

- **Ingest flag** (`analyze` on uploads, URL imports, Pinterest imports, videos, the extension):
  `true` analyzes inline and waits, omitted queues it for the background, `false` opts it out.
- **What it analyzes**: everything except local library images (only when pinned to a board) and
  video keyframes (analyzed once per video).
- **Retries**: 1, 4, 16, 64 min, then the image counts as failed (`POST /api/vision/retry-failed`
  resets). Three failed chunks in a row pause the queue for 5 min, doubling to 1 h.
- **Critiques** run when no pin on the board is still waiting, and again when a pin is newer than
  the critique. A critique fills an empty or "Imported from Pinterest" direction; it never replaces
  a written one.
- **Status**: `GET /api/vision/queue`. `POST /api/vision/stop` pauses it until a manual batch,
  `POST /api/vision/retry-failed`, or a restart. `TURTLE_MOODBOARD_AUTO_ANALYZE=0` turns it off.

The queue only drains while the server runs. To keep it running:

```bash
ln -s ~/repos/trentbrew/turtle-moodboard/systemd/turtle-moodboard.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now turtle-moodboard
```

The service holds port 19557, which `bun run dev` also needs: stop it while running the dev server.

## Visual embeddings

`gemini-embedding-2` vectors drive "find similar" and text search. Images are sent to Google;
only Pinterest imports are embedded unless you pass `--source`.

```bash
turtle secret run --env TURTLE_MOODBOARD_EMBED_KEY=gemini -- bun run embed   # stop and rerun any time
turtle secret run --env TURTLE_MOODBOARD_EMBED_KEY=gemini -- bun run server  # text search needs the key too
```

Without the key, "find similar" still works on embedded images and text search falls back to keywords.

## Chrome Extension

Load `extension/` in Chrome (`chrome://extensions` → Developer mode → **Load unpacked**) or register it with Omarchy/Chromium:

```bash
turtle moodboard install-extension
```

## Development

```bash
bun install
bun run dev      # Vite dev server on http://127.0.0.1:19557
bun run dev:api  # Bun API server on 127.0.0.1:19558 (proxied by `dev`)
bun run build    # Production build into dist/
bun run server   # Serve dist/ and /api/* on 127.0.0.1:19557 (single process)
bun run check    # TypeScript check
bun test         # Run test suite
```

`bun run dev` alone serves the UI without persistence; run `bun run dev:api` in a
second terminal for a live hub/local store. Point the proxy elsewhere with
`TURTLE_MOODBOARD_API_URL`.

## Roadmap & Notes

- [Educational Videos Roadmap](docs/educational-videos.md) — notes on scene-cut extraction, full transcript alignment, and pedagogical vision lenses.
