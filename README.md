# Turtle Moodboard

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

## Chrome Extension

Load `extension/` in Chrome (`chrome://extensions` → Developer mode → **Load unpacked**) or register it with Omarchy/Chromium:

```bash
turtle moodboard install-extension
```

## Development

```bash
bun install
bun run dev      # Vite dev server on http://127.0.0.1:19557
bun run build    # Production build into dist/
bun run server   # Serve dist/ and /api/* on 127.0.0.1:19557
bun run check    # TypeScript check
bun test         # Run test suite
```

## Roadmap & Notes

- [Educational Videos Roadmap](docs/educational-videos.md) — notes on scene-cut extraction, full transcript alignment, and pedagogical vision lenses.
