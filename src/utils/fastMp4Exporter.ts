/**
 * @fileoverview Offline hardware-accelerated H.264 + AAC MP4 exporter powered by `mediabunny`.
 *
 * Renders frames directly from {@link renderTimelineAtTime} (immune to background tab throttling),
 * embeds a native WebVTT caption track alongside downloadable `.srt` output, tracks unreadable
 * pages in `failedPageIds` to avoid per-frame retry storms, and fails fast if the opening page
 * cannot be decoded.
 */
import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  QUALITY_MEDIUM,
  TextSubtitleSource,
  canEncodeAudio,
  canEncodeVideo,
} from 'mediabunny';
import type {
  AspectRatio,
  ComicPage,
  ExportFps,
  ExportResult,
  ResolutionPreset,
} from '../types/comic';
import { audioEngine } from './audioEngine';
import { getCanvasDimensions, releaseCanvasCaches } from './canvasCamera';
import { crashLogger } from './crashLogger';
import { loadImageElement } from './pdfConverter';
import { buildSrtFromTimelinePlan, buildWebVttFromTimelinePlan } from './subtitleExporter';
import {
  renderTimelineAtTime,
  type TimelinePlan,
  type TimelineRenderOptions,
} from './timelineEngine';

export interface FastMp4ExportProgress {
  phase: 'audio' | 'encoding' | 'finalizing';
  frame: number;
  totalFrames: number;
  beatIndex: number;
  elapsedSec: number;
  etaSec: number;
  speedMultiplier: number;
}

export interface FastMp4ExportParams {
  pages: ComicPage[];
  plan: TimelinePlan;
  aspectRatio: AspectRatio;
  resolutionPreset?: ResolutionPreset;
  renderOptions: TimelineRenderOptions;
  enableAmbience: boolean;
  enableFoleySfx?: boolean;
  filenameSlug: string;
  previewCanvas?: HTMLCanvasElement | null;
  fps?: ExportFps;
  shouldCancel: () => boolean;
  onProgress: (progress: FastMp4ExportProgress) => void;
}

export function getExportDimensions(
  aspectRatio: AspectRatio,
  preset: ResolutionPreset = '1080p'
): { width: number; height: number } {
  if (preset === '720p') {
    return aspectRatio === '16:9' ? { width: 1280, height: 720 } : { width: 720, height: 1280 };
  }
  return getCanvasDimensions(aspectRatio);
}

/**
 * Checks whether the current browser supports hardware/WebCodecs H.264 + AAC MP4 export
 * via Mediabunny (fast offline rendering, immune to tab throttling).
 */
export async function canUseFastMp4Export(
  aspectRatio: AspectRatio,
  preset: ResolutionPreset = '1080p'
): Promise<boolean> {
  if (
    typeof window === 'undefined' ||
    typeof VideoEncoder === 'undefined' ||
    typeof AudioEncoder === 'undefined'
  ) {
    return false;
  }

  try {
    const { width, height } = getExportDimensions(aspectRatio, preset);
    const [videoOk, audioOk] = await Promise.all([
      canEncodeVideo('avc', { width, height }),
      canEncodeAudio('aac'),
    ]);
    return videoOk && audioOk;
  } catch {
    return false;
  }
}

function sanitizeFilenameSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'panelreel-motion-comic';
}

/**
 * Offline, faster-than-real-time hardware-accelerated H.264 + AAC MP4 exporter powered by
 * Vanilagy/mediabunny + WebCodecs + OfflineAudioContext.
 */
export async function exportFastHardwareMp4({
  pages,
  plan,
  aspectRatio,
  resolutionPreset = '1080p',
  renderOptions,
  enableAmbience,
  enableFoleySfx = false,
  filenameSlug,
  previewCanvas,
  fps = 30,
  shouldCancel,
  onProgress,
}: FastMp4ExportParams): Promise<ExportResult | null> {
  const startWallMs = performance.now();
  const { width, height } = getExportDimensions(aspectRatio, resolutionPreset);
  const totalFrames = Math.max(1, Math.ceil(plan.totalDurationSec * fps));
  const dt = 1 / fps;

  crashLogger.info('export.mp4', `Starting hardware MP4 export (${width}x${height} @ ${fps}fps)`, {
    pages: pages.length,
    segments: plan.segments.length,
    durationSec: Math.round(plan.totalDurationSec * 10) / 10,
    totalFrames,
  });

  // 1. Sliding-window LRU image cache (max 3 decoded pages in RAM at any instant: prev + current + next)
  // Prevents browser OOM crashes when exporting 30–200 page comic folders!
  const pageById = new Map<string, ComicPage>(pages.map((p) => [p.id, p]));
  const imagesByPageId = new Map<string, HTMLImageElement>();
  const failedPageIds = new Set<string>();
  const ensureWindowPagesLoaded = async (centerSegIdx: number) => {
    const keepIds = new Set<string>();
    const candidateIndices = [
      Math.max(0, centerSegIdx - 1),
      centerSegIdx,
      Math.min(plan.segments.length - 1, centerSegIdx + 1),
    ];
    for (const idx of candidateIndices) {
      const seg = plan.segments[idx];
      if (seg) keepIds.add(seg.beat.pageId);
    }

    // Evict pages outside the active 3-segment sliding window
    for (const existingId of Array.from(imagesByPageId.keys())) {
      if (!keepIds.has(existingId)) {
        imagesByPageId.delete(existingId);
      }
    }

    // Lazily decode only the missing pages in the active window (sequentially to avoid RAM spikes)
    for (const pid of keepIds) {
      if (imagesByPageId.has(pid) || failedPageIds.has(pid)) continue;
      const page = pageById.get(pid);
      if (!page) continue;
      try {
        const img = await loadImageElement(page.imageUrl);
        imagesByPageId.set(pid, img);
      } catch {
        try {
          const img = await loadImageElement(page.imageUrl);
          imagesByPageId.set(pid, img);
        } catch (imgErr) {
          failedPageIds.add(pid);
          crashLogger.warn('export.mp4', `Failed decoding page "${page.name}" during export`, {
            err: imgErr,
          });
        }
      }
    }
  };

  let offscreen: HTMLCanvasElement | null = null;
  let output: Output | null = null;
  let subtitleAdded = false;
  let target: BufferTarget | null = null;
  let subtitleSource: TextSubtitleSource | null = null;

  try {
    if (plan.segments.length > 0) {
      await ensureWindowPagesLoaded(0);
      const firstPageId = plan.segments[0].beat.pageId;
      if (!imagesByPageId.has(firstPageId) && failedPageIds.has(firstPageId)) {
        throw new Error(
          'Comic page images expired or could not be decoded for export. Please re-import the PDF/comic file and try again.'
        );
      }
    }

    if (shouldCancel()) return null;

    // 2. Render the entire broadcast-mastered 48kHz stereo soundtrack offline in a fraction of a second
    onProgress({
      phase: 'audio',
      frame: 0,
      totalFrames,
      beatIndex: 0,
      elapsedSec: (performance.now() - startWallMs) / 1000,
      etaSec: Math.max(2, Math.round(plan.totalDurationSec * 0.15)),
      speedMultiplier: 0,
    });

    const masteredAudioBuffer = await audioEngine.renderMasteredAudioTrack(
      plan.audioEvents,
      plan.totalDurationSec,
      {
        enableAmbience,
        sfxEvents: enableFoleySfx ? plan.sfxEvents : undefined,
      }
    );

    if (shouldCancel()) return null;

    // 3. Set up Mediabunny fast-start MP4 muxer with H.264 AVC video + AAC audio
    offscreen = document.createElement('canvas');
    offscreen.width = width;
    offscreen.height = height;
    const ctx = offscreen.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Could not initialize 2D rendering context for MP4 export.');
    }

    target = new BufferTarget();
    output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });

    const videoSource = new CanvasSource(offscreen, {
      codec: 'avc',
      quality: resolutionPreset === '720p' ? QUALITY_MEDIUM : QUALITY_HIGH,
      keyFrameInterval: 2,
      latencyMode: 'quality',
    });
    const audioSource = new AudioBufferSource({
      codec: 'aac',
      quality: QUALITY_HIGH,
    });

    output.addVideoTrack(videoSource, { frameRate: fps });
    output.addAudioTrack(audioSource);

    // Embed native toggleable WebVTT closed captions directly inside the MP4 container
    const webVttText = buildWebVttFromTimelinePlan(plan);
    if (webVttText) {
      try {
        subtitleSource = new TextSubtitleSource('webvtt');
        output.addSubtitleTrack(subtitleSource, { languageCode: 'eng', name: 'English' });
      } catch {
        subtitleSource = null;
      }
    }

    await output.start();

    // Feed the complete mastered audio buffer and embedded caption track immediately;
    // monitor audio encoding error synchronously inside the frame loop so failures abort fast.
    let audioEncodeError: unknown = null;
    const audioEncodePromise = audioSource.add(masteredAudioBuffer).catch((err: unknown) => {
      audioEncodeError = err;
      throw err;
    });
    const subtitleEncodePromise = subtitleSource
      ? subtitleSource
          .add(webVttText)
          .then(() => {
            subtitleAdded = true;
          })
          .catch((subErr) => {
            subtitleAdded = false;
            crashLogger.warn('export.mp4', 'Embedded WebVTT caption mux skipped', { err: subErr });
          })
      : Promise.resolve();

    const encodeStartMs = performance.now();
    const previewCtx = previewCanvas?.getContext('2d') ?? null;

    let activeSegHint = 0;

    for (let frame = 0; frame < totalFrames; frame++) {
      if (audioEncodeError) {
        throw audioEncodeError;
      }
      if (shouldCancel()) {
        await output.cancel();
        output = null;
        return null;
      }

      const t = frame * dt;
      // Advance segment hint and keep only prev/current/next page images loaded in RAM
      while (
        activeSegHint < plan.segments.length - 1 &&
        t >= plan.segments[activeSegHint].endSec
      ) {
        activeSegHint += 1;
      }
      const curSeg = plan.segments[activeSegHint];
      const prevSeg = activeSegHint > 0 ? plan.segments[activeSegHint - 1] : null;
      if (
        (curSeg && !imagesByPageId.has(curSeg.beat.pageId) && !failedPageIds.has(curSeg.beat.pageId)) ||
        (prevSeg && !imagesByPageId.has(prevSeg.beat.pageId) && !failedPageIds.has(prevSeg.beat.pageId))
      ) {
        await ensureWindowPagesLoaded(activeSegHint);
      }

      const sample = renderTimelineAtTime({
        ctx,
        t,
        plan,
        imagesByPageId,
        canvasWidth: width,
        canvasHeight: height,
        options: renderOptions,
      });

      await videoSource.add(t, dt);

      // Mirror fast progress onto the visible cinema monitor every 8 frames & yield UI
      if (frame % 8 === 0 || frame === totalFrames - 1) {
        if (previewCtx && previewCanvas && previewCanvas.width > 0 && previewCanvas.height > 0) {
          previewCtx.drawImage(offscreen, 0, 0, previewCanvas.width, previewCanvas.height);
        }

        const elapsedEncodeSec = Math.max(0.05, (performance.now() - encodeStartMs) / 1000);
        const videoTimeEncoded = (frame + 1) * dt;
        const speedMultiplier = videoTimeEncoded / elapsedEncodeSec;
        const remainingVideoSec = Math.max(0, plan.totalDurationSec - videoTimeEncoded);
        const etaSec =
          speedMultiplier > 0.05 ? Math.max(0, Math.round(remainingVideoSec / speedMultiplier)) : 2;

        onProgress({
          phase: 'encoding',
          frame: frame + 1,
          totalFrames,
          beatIndex: sample.beatIndex,
          elapsedSec: (performance.now() - startWallMs) / 1000,
          etaSec,
          speedMultiplier,
        });

        // Brief yield so browser paints progress gauge and handles cancel clicks smoothly
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    onProgress({
      phase: 'finalizing',
      frame: totalFrames,
      totalFrames,
      beatIndex: Math.max(0, plan.segments.length - 1),
      elapsedSec: (performance.now() - startWallMs) / 1000,
      etaSec: 0,
      speedMultiplier: plan.totalDurationSec / Math.max(0.1, (performance.now() - encodeStartMs) / 1000),
    });

    await Promise.all([audioEncodePromise, subtitleEncodePromise]);
    await output.finalize();
    output = null;
    crashLogger.info('export.mp4', 'Hardware MP4 finalized successfully', {
      sizeMb: target.buffer ? Math.round((target.buffer.byteLength / (1024 * 1024)) * 100) / 100 : 0,
      elapsedSec: Math.round(((performance.now() - startWallMs) / 1000) * 10) / 10,
    });
  } catch (err) {
    crashLogger.error('export.mp4', 'Hardware MP4 export failed', { err });
    if (output) {
      try {
        await output.cancel();
      } catch {
        // ignore cancel errors
      }
    }
    throw err;
  } finally {
    imagesByPageId.clear();
    releaseCanvasCaches();
    if (offscreen) {
      offscreen.width = 0;
      offscreen.height = 0;
    }
  }

  if (!target?.buffer) {
    throw new Error('MP4 muxer finalized without output buffer.');
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const blobUrl = URL.createObjectURL(blob);
  const ratioSlug = aspectRatio === '16:9' ? '16x9' : '9x16';
  const cleanSlug = sanitizeFilenameSlug(filenameSlug);
  const fpsSuffix = fps === 60 ? '-60fps' : '';
  const filename = `${cleanSlug}-${ratioSlug}-${resolutionPreset}${fpsSuffix}.mp4`;
  const renderElapsedSec = (performance.now() - startWallMs) / 1000;

  // Build matching SubRip (.srt) sidecar caption file for YouTube/Premiere/CapCut
  const srtText = buildSrtFromTimelinePlan(plan);
  let srtBlobUrl: string | undefined;
  let srtFilename: string | undefined;
  if (srtText) {
    const srtBlob = new Blob([srtText], { type: 'application/x-subrip;charset=utf-8' });
    srtBlobUrl = URL.createObjectURL(srtBlob);
    srtFilename = `${cleanSlug}.srt`;
  }

  return {
    blobUrl,
    filename,
    mimeType: 'video/mp4',
    sizeBytes: blob.size,
    durationSec: plan.totalDurationSec,
    renderElapsedSec,
    encoderUsed: 'webcodecs-mp4',
    resolutionPreset,
    fps,
    srtBlobUrl,
    srtFilename,
    hasEmbeddedSubtitles: subtitleAdded,
  };
}
