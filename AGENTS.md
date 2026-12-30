# PanelReel — Agent & Developer Guide

This file is the canonical orientation guide for AI coding agents and engineers working on **PanelReel**. Read this before editing source files.

## 1. What This App Does
PanelReel converts comic books (PDF, CBZ/ZIP archives, image files, or nested folders of images) into narrated, camera-animated motion comic videos with:
- **AI Vision Panel Sequencing**: Detects panel bounding boxes, reading order (`ltr` / `rtl`), focal points, camera motion hints, dialogue lines, speaker identities, emotions, and optional Foley SFX cues via `/api/analyze-page`.
- **Multi-Engine Voice Acting**: Consistent per-character casting across 4 engines:
  1. `gemini` — Gemini 3.8 TTS (single, batched, and 2-speaker screenplay synthesis)
  2. `neural` — Microsoft Edge Multilingual HD Neural TTS (zero Gemini tokens) with automatic fallback ladder
  3. `kokoro` — Local Kokoro-82M ONNX `q8` CPU synthesis (offline, serialized)
  4. `webspeech` — Browser `speechSynthesis` fallback
- **Cinematic Canvas Renderer**: HTML5 2D camera choreography, director presets, transitions, color grading, film grain, scope bars, opening title cards, and portrait/landscape subtitle safe zones.
- **Hardware MP4 & Subtitle Export**: WebCodecs H.264/AAC MP4 muxing via `mediabunny` (with `MediaRecorder` fallback), embedded WebVTT tracks, and downloadable `.srt` captions.
- **Persistent Comic Library & Crash Logger**: IndexedDB-backed project drafts and comic catalog synced atomically to `library/comic-library.json`, plus rotating disk logs at `logs/panelreel-debug.log`.

## 2. Stack & Runtime
- **Runtime**: Node.js `>=22`, Express (`server.ts`, port `3000`, `0.0.0.0`), Vite middleware in dev (`NODE_ENV !== 'production'`), static `dist/` in prod.
- **Frontend**: React 19, TypeScript (`noEmit: true`), Tailwind CSS v4 (`@import "tailwindcss";` in `src/index.css`).
- **Key Packages**: `@google/genai`, `mediabunny`, `pdfjs-dist`, `fflate`, `idb-keyval`, `kokoro-js`, `msedge-tts`, `soundtouchjs`, `lucide-react`, `motion`.
- **Environment Variables** (see `.env.example`):
  - `GEMINI_API_KEY` — Required on server for `/api/analyze-page`, `/api/tts`, `/api/tts-batch`, `/api/tts-screenplay` (and optional Gemini fallback inside `/api/tts-neural`). Never expose to the client.
  - `PORT` — Optional server port (default `3000`).
  - `DISABLE_HMR` — Disables Vite HMR/file watching in managed environments. Do not alter `vite.config.ts` HMR handling.

## 3. Commands
```bash
npm run dev      # Starts Express + Vite middleware on port 3000 (tsx server.ts)
npm run lint     # Strict TypeScript check (tsc --noEmit)
npm run build    # Production Vite bundle -> dist/ (also copies src/assets/)
npm run start    # Production server (node server.ts)
npm run clean    # Removes dist/ and server.js
```
Syntax-check the server without booting it:
```bash
node --experimental-strip-types --check server.ts
```

## 4. Repository Map

### Root
- `server.ts` — Express server, security headers, Vision/TTS proxy routes, Kokoro/Edge worker pools, caching & deduplication, atomic `library/comic-library.json` persistence, rotating `logs/panelreel-debug.log`.
- `vite.config.ts` — Vite + React + Tailwind v4 config plus `copy-unbundled-src-assets` build hook.
- `tsconfig.json` — ES2022 + DOM TypeScript config (`allowImportingTsExtensions: true`, `@/*` alias).
- `index.html` — App shell, SEO/OG meta tags, theme color, inline SVG favicon.
- `metadata.json` — App identity (`PanelReel`) and declared capabilities.
- `docs/API.md` — Complete HTTP API contract for every `/api/*` endpoint.

### Entry & Types (`src/`)
- `src/main.tsx` — Installs global crash logger handlers, mounts `<ErrorBoundary><App /></ErrorBoundary>`.
- `src/App.tsx` — Top-level state orchestrator (pages, panels, characters, active stage, draft auto-save/restore, comic library cataloging, page analysis queue).
- `src/index.css` — Tailwind v4 import, font variables, animations, `.no-scrollbar` utility.
- `src/types/comic.ts` — Single source of truth for all domain types (coordinates, pages, panels, dialogue, voices, SFX, timeline beats, exports, batch jobs).
- `src/types/soundtouchjs.d.ts` — Ambient TypeScript declarations for `soundtouchjs`.

### Core Engines (`src/utils/`)
| File | Responsibility |
| --- | --- |
| `pdfConverter.ts` | PDF.js rendering, image normalization (2K JPEG), safe image decode (`loadImageElement`), Vision API resize/encoding, panel thumbnail crops, sample comic specs. |
| `cbzConverter.ts` | Off-thread `.cbz`/`.zip` extraction (`fflate`) with natural sort and archive safety limits (400 images / 80MB per file / 450MB total). |
| `folderExport.ts` | File filtering (blocks `.heic`/`.tiff`/`.psd`/`.svg`/hidden/0-byte files), natural sorting, folder-to-job grouping, drag-and-drop directory traversal, File System Access API writer, ZIP builder. |
| `voiceCasting.ts` | Voice catalogs (Kokoro/Neural/Gemini), canonical speaker name resolution with stopword guards, gender/age-aware casting, cast syncing, speaker merging, full recasting. |
| `audioEngine.ts` | Multi-engine TTS client (Gemini single/batch/screenplay, Edge Neural, Kokoro, Web Speech), decoded `AudioBuffer` caching, rate-limit error typing (`TtsRateLimitError`), preview & offline mixdown rendering. |
| `pitchTimeProcessor.ts` | RMS waveform peak extraction, silence trimming, broadcast loudness gain (finite-safe), emotion gain curves, studio vocal EQ chain, SoundTouch pitch/tempo processor (`[-1, 1]` clamped). |
| `foleyEngine.ts` | 12 procedural Web Audio SFX presets, heuristic comic SFX inference from panel text/motion, scheduled SFX playback. |
| `canvasCamera.ts` | Aspect dimensions, easing/lerp math, director style presets, focal-point camera pose & drift choreography, word/char wrapping (`wrapCanvasText`), portrait safe zones, multi-line subtitle/title auto-scaling, bounded LRU backdrop & grading caches, opening title card renderer. |
| `timelineEngine.ts` | Resolves concrete beat transitions, builds `TimelinePlan` (opening title + beat segments + dialogue spans + SFX events + outro), renders exact video frame at timestamp `t`. |
| `subtitleExporter.ts` | Converts `TimelinePlan` to monotonic, non-overlapping `.srt` and `.vtt` caption files (guards against non-finite timestamps). |
| `fastMp4Exporter.ts` | WebCodecs H.264/AAC MP4 offline exporter via `mediabunny` with embedded WebVTT track, fast-fail on unreadable opening page, `failedPageIds` retry guard. |
| `batchProductionEngine.ts` | Headless end-to-end pipeline per queued batch issue/folder (extract -> analyze -> voice -> encode -> save to folder/ZIP). |
| `projectStorage.ts` | Active draft persistence in IndexedDB (`panelreel-project-db`), 80MB/180-page safety cap, `draftMutationEpoch` race guard, v3 voice schema migration. |
| `comicLibrary.ts` | Multi-comic catalog in IndexedDB (`panelreel-comic-library-db`), compact JPEG `coverDataUrl` thumbnails, metadata manifest sync to `/api/library`, JSON export. |
| `crashLogger.ts` | Global browser error/rejection logger, debounced `localStorage` cache (`info`/`warn`) + sync flush (`error`/`fatal`), 48KB chunked beacon upload to `/api/debug-log`, `DOMException`-safe serialization, `.log` download. |

### UI Components (`src/components/`)
| File | Responsibility |
| --- | --- |
| `TopBar.tsx` | Sticky header, stage navigation tabs (`studio`, `library`, `batch`, `frames`, `voices`, `import`), live count badges, crash-log download, Export CTA. |
| `WorkspaceToolbar.tsx` | Compact strip for aspect ratio (`16:9`/`9:16`), reading order (`ltr`/`rtl`), Vision model, voice engine, and inline runtime metrics. |
| `UnifiedStudioStage.tsx` | Primary studio player/director: live canvas playback, audio/video sync, export modal (WebCodecs MP4 + `MediaRecorder` fallback), camera/look/subtitle/foley controls, inline dialogue editing, history. |
| `StoryboardTimeline.tsx` | Interactive timeline strip with keyboard-accessible timecode ruler, beat/line selection, drag-and-drop panel reordering, SFX chips, reduced-motion-safe auto-scroll. |
| `LibraryStage.tsx` | Searchable, sortable comic catalog with drag-and-drop upload, inline rename, open/remove, `aria-live` status updates, and live JSON manifest viewer/copy/download. |
| `BatchFactoryStage.tsx` | Multi-issue / multi-folder queue manager, output folder picker (or ZIP fallback), separate-videos vs link-one-movie mode, per-job progress & artifact downloads. |
| `PagesStage.tsx` | Page import dropzone (PDF, CBZ/ZIP, images, folders, built-in samples), reorder/remove, single or batch Vision analysis triggers. |
| `PanelEditorStage.tsx` | Interactive bounding-box canvas editor (draw, move, 8-handle resize, reorder, motion hint override, dialogue editing, undo). |
| `VoicesStage.tsx` | Character cast roster, per-character engine/voice/rate/pitch/style overrides, line previews, speaker merging, quota notice banner, recast-all. |
| `ProcessingTheater.tsx` | Accessible live progress card with circular SVG gauge, elapsed/ETA clock, active page thumbnail, cancel button, and 4-phase tracker. |
| `ErrorBoundary.tsx` | Top-level React crash boundary that flushes fatal trace to server log and offers log download, in-place recovery, or reload. |

## 5. Critical Invariants (Do Not Break)
1. **Normalized Coordinate Space**: Every `BoundingBox` is `[ymin, xmin, ymax, xmax]` and every `FocalPoint` is `[y, x]` on a `0..1000` normalized page scale. Always clamp inside `[0, 1000]` (and focal points inside their panel box).
2. **Speaker Identity Continuity**: Never bypass `canonicalizeSpeakerName` / `resolveCanonicalSpeakerName` (client) or `resolveSpeakerContinuityServer` (server). Keep `genericTokens` stopword guards synchronized across both files so words like `"guard"` or `"voice"` never collapse distinct characters.
3. **Gender-Consistent Fallbacks**: Female characters/narrators must stay mapped to female candidate pools across Gemini, Neural, and Kokoro.
4. **Never Pollute `ttsCache` with Cross-Engine Audio**: In `server.ts`, `/api/tts-neural` only caches authentic Edge Neural MP3 audio under `neural::v4::`. Cross-engine fallback clips (Gemini/Kokoro) must **not** be stored under that key.
5. **Safari IndexedDB & `blob:` Safety**:
   - Never store raw `Blob`s inside the library index array (`LIBRARY_INDEX_KEY`); use compact JPEG `coverDataUrl` strings and store page blobs only in `payload-<id>` records with `blob.size > 0` checks.
   - Track failed image URLs (`failedPageIds` in `fastMp4Exporter.ts`, `failedImageUrlsRef` in `UnifiedStudioStage.tsx`) so expired `blob:` URLs never trigger per-frame retry storms.
6. **Draft & Library Race Guards**:
   - `clearProjectDraft()` increments `draftMutationEpoch`; `saveProjectDraft()` aborts if the epoch changed mid-async read.
   - In `App.tsx`, read current library items via `libraryItemsRef` inside auto-save effects so updating library state never loops.
7. **Atomic Server Writes**: Always write `library/comic-library.json` via `.tmp` + `fs.renameSync`.
8. **Bounded Canvas Caches**: Keep `blurredBackdropLru` (max 6) and `gradedPageLookLru` (max 4) bounded in `canvasCamera.ts`, and call `releaseCanvasCaches()` between batch jobs or project clears.
9. **Portrait Subtitle Safe Zone**: Keep `9:16` bottom subtitle padding at `210px` (1080×1920) so captions clear short-form video platform UI overlays.
10. **No Blocking Browser Dialogs**: Never use `window.alert`, `window.confirm`, or `window.open` in UI components.
11. **Single-Turn Edge WebSockets**: Do not reuse `MsEdgeTTS` sockets across turns; keep `runSingleSsmlOnWorker` creating and closing a fresh socket per turn inside the 3-slot pool.
12. **Kokoro CPU Serialization**: Always execute local ONNX `KokoroTTS.generate()` inside `runKokoroSerialized(...)` to avoid thread contention.

## 6. End-to-End Pipeline Flow
```
Files / PDF / CBZ / Folder
  → folderExport.filterAndSortComicFiles()
  → pdfConverter / cbzConverter → ComicPage[] (2K JPEG ObjectURLs)
  → comicLibrary.upsertComicInLibrary() → IndexedDB + POST /api/library
  → prepareImageForVisionApi() → POST /api/analyze-page → ComicPanel[]
  → voiceCasting.syncCharacterCast() → Record<string, CharacterVoiceProfile>
  → timelineEngine.buildTimelinePlan() → TimelinePlan
  → audioEngine (synthesize + trim + EQ + loudness) + foleyEngine
  → Preview: UnifiedStudioStage (requestAnimationFrame + timelineEngine.renderTimelineAtTime)
  → Export: fastMp4Exporter (WebCodecs H.264/AAC + WebVTT) | MediaRecorder fallback + .srt
```

## 7. Safe Change Recipes
- **Adding a new voice ID**: Update `src/types/comic.ts` union type, `ALLOWED_*_VOICES` (and fallback maps if neural) in `server.ts`, and the corresponding `*_VOICE_OPTIONS` array in `src/utils/voiceCasting.ts`.
- **Adding a new SFX preset**: Add enum value in `src/types/comic.ts`, `VALID_SFX_CATEGORIES` in `server.ts`, preset entry + synth branch in `src/utils/foleyEngine.ts`.
- **Adding a new camera motion or transition**: Add enum value in `src/types/comic.ts`, `VALID_MOTIONS`/`VALID_TRANSITIONS` in `server.ts`, handler in `src/utils/canvasCamera.ts` and `src/utils/timelineEngine.ts`, and dropdown option in `src/components/PanelEditorStage.tsx` / `UnifiedStudioStage.tsx`.
- **Debugging crashes or export issues**: Inspect `logs/panelreel-debug.log` (or `GET /api/debug-log?limit=200`). Both browser (`[CLIENT:*]`) and server (`[SERVER:*]`) events write to the same rotating 2 MB file.

## 8. Verification Checklist for Agents
1. Run `npm run lint` (`tsc --noEmit`).
2. Run `npm run build` (`vite build`).
3. If `server.ts` changed, run `node --experimental-strip-types --check server.ts`, restart the server, and smoke-test `GET /api/health`, `GET /api/library`, and `GET /api/nonexistent` (expect JSON `404`).
