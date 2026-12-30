/**
 * @fileoverview Headless end-to-end batch production pipeline (`produceBatchFileToVideos`).
 *
 * Runs each queued PDF, CBZ/ZIP archive, or sorted image folder through:
 * `extract pages -> /api/analyze-page -> syncCharacterCast -> buildTimelinePlan -> exportFastHardwareMp4 -> save output`.
 * Calls {@link releaseCanvasCaches} between jobs to keep browser memory bounded on multi-issue batches.
 */
import type {
  AspectRatio,
  BatchExportFormat,
  BatchJobStatus,
  BatchOutputArtifact,
  BoundingBox,
  CameraMotionHint,
  ComicPage,
  ComicPanel,
  DirectorStyle,
  ExportFps,
  FlattenedBeat,
  FocalPoint,
  LineEmotion,
  ReadingOrder,
  ResolutionPreset,
  SfxCategory,
  SfxCue,
  SfxTriggerTiming,
  SpeakerAgeBracket,
  SpeakerGender,
  TransitionSpeed,
  TransitionStyle,
  VisionModel,
  VoiceEngine,
} from '../types/comic';
import { audioEngine } from './audioEngine';
import { DIRECTOR_STYLE_PRESETS, releaseCanvasCaches } from './canvasCamera';
import { convertComicArchiveToPages } from './cbzConverter';
import { crashLogger } from './crashLogger';
import { canUseFastMp4Export, exportFastHardwareMp4 } from './fastMp4Exporter';
import { SFX_PRESET_MAP } from './foleyEngine';
import {
  deriveCleanMovieTitle,
  writeBlobToOutputFolder,
  type OutputFolderDestination,
} from './folderExport';
import {
  convertImageFileToPage,
  convertPdfFileToPages,
  prepareImageForVisionApi,
  renderCroppedPanelThumbnails,
} from './pdfConverter';
import { buildTimelinePlan, type TimelineRenderOptions } from './timelineEngine';
import { syncCharacterCast } from './voiceCasting';

export interface BatchProductionSettings {
  exportFormat: BatchExportFormat;
  readingOrder: ReadingOrder;
  visionModel: VisionModel;
  voiceEngine: VoiceEngine;
  directorStyle: DirectorStyle;
  transitionSpeed: TransitionSpeed;
  resolutionPreset: ResolutionPreset;
  exportFps: ExportFps;
  enableAmbience: boolean;
  enableFoleySfx: boolean;
  showSubtitles: boolean;
  enableOpeningTitle: boolean;
  dimSurroundings: boolean;
  outputDestination: OutputFolderDestination;
  autoDownloadEachWhenNoFolder: boolean;
}

export interface BatchJobProgressUpdate {
  status: BatchJobStatus;
  progressPct: number;
  statusDetail: string;
  pageCount?: number;
  panelCount?: number;
  elapsedSec: number;
}

interface ContinuityHint {
  speakerName: string;
  gender: SpeakerGender;
  ageBracket: SpeakerAgeBracket;
  visualTraits: string;
}

interface AnalyzeApiPanel {
  panel_order: number;
  bounding_box: BoundingBox;
  focal_point?: FocalPoint;
  secondary_focal_point?: FocalPoint;
  camera_focus_note?: string;
  camera_motion_hint?: CameraMotionHint;
  transition_style?: TransitionStyle;
  dramatic_intensity?: number;
  dialogue_sequence: Array<{
    speaker_name: string;
    speaker_gender?: SpeakerGender;
    speaker_age_bracket?: SpeakerAgeBracket;
    speaker_visual_traits?: string;
    speaker_gender_tone: string;
    line_emotion?: LineEmotion;
    line_delivery?: string;
    speaker_face_point?: FocalPoint;
    text: string;
  }>;
  sfx_cues?: Array<{
    category: SfxCategory;
    label: string;
    trigger: SfxTriggerTiming;
    intensity?: number;
    duration_sec?: number;
  }>;
}

interface AnalyzeApiResponse {
  page_summary?: string;
  panels?: AnalyzeApiPanel[];
  error?: string;
  quotaExceeded?: boolean;
  transientUnavailable?: boolean;
  retryAfterSec?: number;
  dailyQuotaExhausted?: boolean;
}

async function sleepCancelable(ms: number, shouldCancel: () => boolean): Promise<boolean> {
  const step = 250;
  let waited = 0;
  while (waited < ms) {
    if (shouldCancel()) return false;
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
    waited += step;
  }
  return !shouldCancel();
}

/**
 * Analyzes a single comic page with full white-glove resilience:
 * automatically retries transient 503 UNAVAILABLE demand spikes (up to 4 attempts)
 * and short per-minute 429 cooldowns so batch runs almost never drop a page.
 */
async function analyzePageResilient({
  page,
  knownCharacters,
  readingOrder,
  visionModel,
  enableFoleySfx,
  shouldCancel,
  onStatus,
}: {
  page: ComicPage;
  knownCharacters: ContinuityHint[];
  readingOrder: ReadingOrder;
  visionModel: VisionModel;
  enableFoleySfx: boolean;
  shouldCancel: () => boolean;
  onStatus: (detail: string) => void;
}): Promise<{
  panels: ComicPanel[];
  pageSummary: string;
  continuity: ContinuityHint[];
  fatalQuotaError?: string;
}> {
  const { imageBase64, mimeType } = await prepareImageForVisionApi(page.imageUrl);
  let transientAttempts = 0;
  let rpmAttempts = 0;

  while (!shouldCancel()) {
    let res: Response;
    try {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 90_000);
      try {
        res = await fetch('/api/analyze-page', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            imageBase64,
            mimeType,
            readingOrder,
            model: visionModel,
            knownCharacters,
            enableFoleySfx,
          }),
        });
      } finally {
        window.clearTimeout(timeoutId);
      }
    } catch (netErr) {
      if (transientAttempts < 3) {
        transientAttempts += 1;
        const waitSec = 3 + transientAttempts * 2;
        onStatus(`Network hiccup on ${page.name} — auto-retrying in ${waitSec}s (${transientAttempts}/3)...`);
        const ok = await sleepCancelable(waitSec * 1000, shouldCancel);
        if (!ok) break;
        continue;
      }
      throw netErr;
    }

    const data = (await res.json().catch(() => ({}))) as AnalyzeApiResponse;

    if (res.status === 503 || res.status === 502 || res.status === 504 || data.transientUnavailable) {
      if (transientAttempts < 4) {
        transientAttempts += 1;
        const waitSec = Math.max(4, Math.min(14, (data.retryAfterSec ?? 5) + transientAttempts * 2));
        onStatus(
          `AI Vision high demand on ${page.name} — auto-retrying in ${waitSec}s (attempt ${transientAttempts}/4)...`
        );
        const ok = await sleepCancelable(waitSec * 1000, shouldCancel);
        if (!ok) break;
        continue;
      }
      throw new Error(
        data.error || `Gemini Vision remained temporarily busy on "${page.name}" after 4 retries.`
      );
    }

    if (res.status === 429 || data.quotaExceeded) {
      const waitSec = data.retryAfterSec ?? 45;
      if (!data.dailyQuotaExhausted && waitSec <= 75 && rpmAttempts < 2) {
        rpmAttempts += 1;
        onStatus(`Rate window cooldown — resuming ${page.name} in ${waitSec}s...`);
        const ok = await sleepCancelable((waitSec + 1) * 1000, shouldCancel);
        if (!ok) break;
        continue;
      }
      return {
        panels: [],
        pageSummary: '',
        continuity: knownCharacters,
        fatalQuotaError:
          data.error ||
          'Gemini Free Tier daily vision quota reached. Select a billing-enabled API key in Settings > Secrets.',
      };
    }

    if (!res.ok || !data.panels) {
      throw new Error(data.error || `Panel analysis failed on "${page.name}" (${res.status}).`);
    }

    const thumbnails = await renderCroppedPanelThumbnails(
      page.imageUrl,
      data.panels.map((p) => p.bounding_box)
    );

    const mappedPanels: ComicPanel[] = data.panels.map((p, pIdx) => ({
      id: `${page.id}_panel_${pIdx}_${Date.now().toString(36)}`,
      panel_order: p.panel_order,
      bounding_box: p.bounding_box,
      focal_point: p.focal_point,
      secondary_focal_point: p.secondary_focal_point,
      thumbnailUrl: thumbnails[pIdx],
      camera_focus_note: p.camera_focus_note,
      camera_motion_hint: p.camera_motion_hint || 'dramatic_zoom_in',
      transition_style: p.transition_style || 'auto',
      dramatic_intensity: typeof p.dramatic_intensity === 'number' ? p.dramatic_intensity : 0.65,
      holdDurationSec: 2.2,
      dialogue_sequence: (p.dialogue_sequence || []).map((d, dIdx) => ({
        id: `${page.id}_p${pIdx}_d${dIdx}_${Date.now().toString(36)}`,
        speaker_name: d.speaker_name,
        speaker_gender: d.speaker_gender || 'neutral',
        speaker_age_bracket: d.speaker_age_bracket || 'middle_aged',
        speaker_visual_traits: d.speaker_visual_traits || '',
        speaker_gender_tone: d.speaker_gender_tone,
        line_emotion: d.line_emotion || 'auto',
        line_delivery: d.line_delivery || '',
        speaker_face_point: d.speaker_face_point,
        text: d.text,
      })),
      sfx_cues:
        enableFoleySfx && Array.isArray(p.sfx_cues)
          ? p.sfx_cues.map((c, cIdx): SfxCue => ({
              id: `${page.id}_p${pIdx}_sfx${cIdx}_${Date.now().toString(36)}`,
              category: c.category,
              label: c.label || SFX_PRESET_MAP[c.category]?.label || 'Action SFX',
              trigger: c.trigger || 'panel_enter',
              intensity:
                typeof c.intensity === 'number' ? Math.max(0.3, Math.min(1, c.intensity)) : 0.78,
              durationSec:
                typeof c.duration_sec === 'number'
                  ? Math.max(0.3, Math.min(2.6, c.duration_sec))
                  : SFX_PRESET_MAP[c.category]?.defaultDurationSec ?? 1.0,
            }))
          : enableFoleySfx
            ? []
            : undefined,
    }));

    const merged = new Map<string, ContinuityHint>();
    knownCharacters.forEach((c) => merged.set(c.speakerName, c));
    for (const panel of mappedPanels) {
      for (const line of panel.dialogue_sequence) {
        const existing = merged.get(line.speaker_name);
        if (!existing) {
          merged.set(line.speaker_name, {
            speakerName: line.speaker_name,
            gender: line.speaker_gender,
            ageBracket: line.speaker_age_bracket,
            visualTraits: line.speaker_visual_traits,
          });
        } else if (
          (!existing.visualTraits || existing.visualTraits.length < 10) &&
          line.speaker_visual_traits &&
          line.speaker_visual_traits.length > (existing.visualTraits?.length ?? 0)
        ) {
          merged.set(line.speaker_name, {
            ...existing,
            visualTraits: line.speaker_visual_traits,
          });
        }
      }
    }

    return {
      panels: mappedPanels,
      pageSummary: data.page_summary || '',
      continuity: Array.from(merged.values()),
    };
  }

  return { panels: [], pageSummary: '', continuity: knownCharacters };
}

function buildBeatsFromPages(pages: ComicPage[]): FlattenedBeat[] {
  const list: FlattenedBeat[] = [];
  pages.forEach((page, pageIndex) => {
    page.panels.forEach((panel, panelIndex) => {
      list.push({
        beatIndex: list.length,
        pageIndex,
        pageId: page.id,
        pageName: page.name,
        panelIndex,
        panelId: panel.id,
        panelOrder: panel.panel_order,
        boundingBox: panel.bounding_box,
        focalPoint: panel.focal_point,
        secondaryFocalPoint: panel.secondary_focal_point,
        thumbnailUrl: panel.thumbnailUrl,
        cameraFocusNote: panel.camera_focus_note,
        cameraMotionHint: panel.camera_motion_hint || 'dramatic_zoom_in',
        transitionStyle: panel.transition_style || 'auto',
        dutchTiltDeg: panel.dutch_tilt_deg,
        dramaticIntensity: panel.dramatic_intensity ?? 0.68,
        holdDurationSec: panel.holdDurationSec ?? 2.2,
        dialogue: panel.dialogue_sequence,
        sfxCues: panel.sfx_cues ?? [],
      });
    });
  });
  return list;
}

/**
 * Runs a complete unattended end-to-end comic-to-MP4 production for a single PDF, CBZ, ZIP, or image file:
 * Extract pages -> AI Scene Cut (with 503 auto-retry) -> Expressive Voices -> Spielberg/Lucas H.264 MP4 + SRT
 * -> Direct Save to Designated Output Folder (or Bundle Blob).
 * Releases temporary PDF page ObjectURLs cleanly when finished so 20+ PDFs stay memory-safe.
 */
export async function produceBatchFileToVideos({
  file,
  files,
  displayName,
  settings,
  shouldCancel,
  onProgress,
}: {
  file: File;
  files?: File[];
  displayName?: string;
  settings: BatchProductionSettings;
  shouldCancel: () => boolean;
  onProgress: (update: BatchJobProgressUpdate) => void;
}): Promise<{
  outputs: BatchOutputArtifact[];
  pageCount: number;
  panelCount: number;
  elapsedSec: number;
  fatalQuotaError?: string;
}> {
  const startMs = performance.now();
  const sourceFiles = files && files.length > 0 ? files : [file];
  const jobLabel = displayName || file.name;
  const movieTitle = deriveCleanMovieTitle(jobLabel);
  const elapsed = () => (performance.now() - startMs) / 1000;
  let extractedPages: ComicPage[] = [];

  crashLogger.info('batch.job.start', `Starting batch production for "${jobLabel}"`, {
    fileCount: sourceFiles.length,
    exportFormat: settings.exportFormat,
    resolutionPreset: settings.resolutionPreset,
    voiceEngine: settings.voiceEngine,
  });

  try {
    // 1. Extract pages (PDF, CBZ/ZIP, or grouped folder of comic images with per-file error isolation)
    onProgress({
      status: 'extracting',
      progressPct: 3,
      statusDetail:
        sourceFiles.length > 1
          ? `Importing ${sourceFiles.length} comic images from "${jobLabel}"...`
          : `Extracting pages from ${jobLabel}...`,
      elapsedSec: elapsed(),
    });

    if (sourceFiles.length === 1) {
      const singleFile = sourceFiles[0];
      const lower = singleFile.name.toLowerCase();
      if (singleFile.type === 'application/pdf' || lower.endsWith('.pdf')) {
        extractedPages = await convertPdfFileToPages(
          singleFile,
          (prog) => {
            const pct = Math.round(3 + (prog.currentPage / Math.max(1, prog.totalPages)) * 14);
            onProgress({
              status: 'extracting',
              progressPct: pct,
              statusDetail: `Extracted page ${prog.currentPage} of ${prog.totalPages}`,
              pageCount: prog.totalPages,
              elapsedSec: elapsed(),
            });
          },
          shouldCancel
        );
      } else if (lower.endsWith('.cbz') || lower.endsWith('.zip')) {
        extractedPages = await convertComicArchiveToPages(
          singleFile,
          (prog) => {
            const pct = Math.round(3 + (prog.currentPage / Math.max(1, prog.totalPages)) * 14);
            onProgress({
              status: 'extracting',
              progressPct: pct,
              statusDetail: `Unpacked page ${prog.currentPage} of ${prog.totalPages}`,
              pageCount: prog.totalPages,
              elapsedSec: elapsed(),
            });
          },
          shouldCancel
        );
      } else {
        const single = await convertImageFileToPage(singleFile);
        extractedPages = [single];
      }
    } else {
      let skippedCount = 0;
      for (let i = 0; i < sourceFiles.length; i++) {
        if (shouldCancel()) break;
        const imgFile = sourceFiles[i];
        const lower = imgFile.name.toLowerCase();
        try {
          if (imgFile.type === 'application/pdf' || lower.endsWith('.pdf')) {
            const pdfPages = await convertPdfFileToPages(imgFile, undefined, shouldCancel);
            extractedPages.push(...pdfPages);
          } else if (lower.endsWith('.cbz') || lower.endsWith('.zip')) {
            const archivePages = await convertComicArchiveToPages(imgFile, undefined, shouldCancel);
            extractedPages.push(...archivePages);
          } else {
            const pg = await convertImageFileToPage(imgFile);
            extractedPages.push(pg);
          }
        } catch (imgErr) {
          skippedCount += 1;
          crashLogger.warn('batch.extract.skip', `Skipped unreadable image "${imgFile.name}"`, {
            err: imgErr,
          });
        }

        const pct = Math.round(3 + ((i + 1) / sourceFiles.length) * 14);
        onProgress({
          status: 'extracting',
          progressPct: pct,
          statusDetail: `Normalized image ${i + 1} of ${sourceFiles.length}${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}`,
          pageCount: extractedPages.length,
          elapsedSec: elapsed(),
        });

        // Yield every 2 images so folder decoding never freezes or exhausts GC
        if (i % 2 === 1) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    }

    if (shouldCancel()) {
      return { outputs: [], pageCount: extractedPages.length, panelCount: 0, elapsedSec: elapsed() };
    }
    if (extractedPages.length === 0) {
      throw new Error(`No decodable comic pages could be extracted from "${jobLabel}".`);
    }

    // 2. AI Scene Cutting with cross-page continuity & 503 auto-retry
    let continuity: ContinuityHint[] = [];
    const analyzedPages: ComicPage[] = [];
    let totalPanels = 0;

    for (let i = 0; i < extractedPages.length; i++) {
      if (shouldCancel()) {
        return {
          outputs: [],
          pageCount: extractedPages.length,
          panelCount: totalPanels,
          elapsedSec: elapsed(),
        };
      }
      const pg = extractedPages[i];
      const basePct = 18 + (i / extractedPages.length) * 34;
      onProgress({
        status: 'analyzing',
        progressPct: Math.round(basePct),
        statusDetail: `Directing scenes & eyes on Page ${i + 1} of ${extractedPages.length}...`,
        pageCount: extractedPages.length,
        panelCount: totalPanels,
        elapsedSec: elapsed(),
      });

      const res = await analyzePageResilient({
        page: pg,
        knownCharacters: continuity,
        readingOrder: settings.readingOrder,
        visionModel: settings.visionModel,
        enableFoleySfx: settings.enableFoleySfx,
        shouldCancel,
        onStatus: (detail) => {
          onProgress({
            status: 'analyzing',
            progressPct: Math.round(basePct),
            statusDetail: detail,
            pageCount: extractedPages.length,
            panelCount: totalPanels,
            elapsedSec: elapsed(),
          });
        },
      });

      if (res.fatalQuotaError) {
        return {
          outputs: [],
          pageCount: extractedPages.length,
          panelCount: totalPanels,
          elapsedSec: elapsed(),
          fatalQuotaError: res.fatalQuotaError,
        };
      }

      continuity = res.continuity;
      totalPanels += res.panels.length;
      analyzedPages.push({
        ...pg,
        status: 'done',
        pageSummary: res.pageSummary,
        panels: res.panels,
      });
    }

    if (shouldCancel()) {
      return {
        outputs: [],
        pageCount: extractedPages.length,
        panelCount: totalPanels,
        elapsedSec: elapsed(),
      };
    }

    if (totalPanels === 0) {
      throw new Error(`No comic panels were detected across "${file.name}".`);
    }

    // 3. Cast distinct voices & synthesize all dialogue lines (with automatic Multilingual HD failover)
    const characters = syncCharacterCast(analyzedPages, {}, []);
    const targetVoiceEngine: VoiceEngine =
      settings.voiceEngine === 'webspeech' ? 'neural' : settings.voiceEngine;

    onProgress({
      status: 'voicing',
      progressPct: 54,
      statusDetail: `Casting ${Object.keys(characters).length} voices & recording lines...`,
      pageCount: analyzedPages.length,
      panelCount: totalPanels,
      elapsedSec: elapsed(),
    });

    const synthRes = await audioEngine.preSynthesizePages(
      analyzedPages,
      characters,
      (done, total, detail) => {
        const pct = Math.round(54 + (done / Math.max(1, total)) * 20);
        onProgress({
          status: 'voicing',
          progressPct: pct,
          statusDetail: detail || `Recorded ${done} of ${total} voice lines`,
          pageCount: analyzedPages.length,
          panelCount: totalPanels,
          elapsedSec: elapsed(),
        });
      },
      shouldCancel,
      {
        engine: targetVoiceEngine,
        fallbackToNeuralOnQuota: true,
      }
    );

    if (shouldCancel()) {
      return {
        outputs: [],
        pageCount: analyzedPages.length,
        panelCount: totalPanels,
        elapsedSec: elapsed(),
      };
    }

    // Lock audioEngine to the single harmonized engine for duration measurement + MP4 mastering
    const previousActiveEngine = audioEngine.getActiveEngine();
    const lockedBatchEngine: VoiceEngine = synthRes.harmonizedEngine ?? targetVoiceEngine;
    audioEngine.setActiveEngine(lockedBatchEngine);

    // 4. Render H.264 MP4 + SRT for requested aspect ratio(s): 16:9, 9:16, or BOTH!
    const ratiosToRender: AspectRatio[] =
      settings.exportFormat === 'both' ? ['16:9', '9:16'] : [settings.exportFormat];

    const outputs: BatchOutputArtifact[] = [];

    try {
      const beats = buildBeatsFromPages(analyzedPages);
      const plan = buildTimelinePlan(
        beats,
        characters,
        settings.transitionSpeed,
        settings.enableOpeningTitle,
        settings.enableFoleySfx
      );

      const preset = DIRECTOR_STYLE_PRESETS[settings.directorStyle] ?? DIRECTOR_STYLE_PRESETS.spielberg;
      const renderOptions: TimelineRenderOptions = {
        showSubtitles: settings.showSubtitles,
        enableChoreography: true,
        dimSurroundings: settings.dimSurroundings,
        cinemaGrade: preset.cinemaLook !== 'raw',
        directorStyle: settings.directorStyle,
        cinemaLook: preset.cinemaLook,
        framingMode: preset.framingMode,
        enableScopeBars: preset.enableScopeBars,
        enableAnamorphicFlare: preset.enableAnamorphicFlare,
        enableFilmGrain: preset.enableFilmGrain,
        enableOpeningTitle: settings.enableOpeningTitle,
        movieTitle,
        pageCount: analyzedPages.length,
      };

      for (let rIdx = 0; rIdx < ratiosToRender.length; rIdx++) {
        if (shouldCancel()) break;
        const ratio = ratiosToRender[rIdx];
        let effectiveResolution: ResolutionPreset = settings.resolutionPreset;
        let canFast = await canUseFastMp4Export(ratio, effectiveResolution);
        if (!canFast && effectiveResolution === '1080p') {
          const can720 = await canUseFastMp4Export(ratio, '720p');
          if (can720) {
            effectiveResolution = '720p';
            canFast = true;
            crashLogger.warn('batch.export.fallback', `Stepped down ${ratio} batch encode from 1080p to 720p for hardware H.264 compatibility`);
          }
        }
        if (!canFast) {
          throw new Error(
            `Hardware WebCodecs H.264 MP4 encoding is unavailable for ${ratio} ${effectiveResolution} in this browser. Try Chrome/Edge or 720p.`
          );
        }

        const sliceStart = 75 + (rIdx / ratiosToRender.length) * 21;
        const sliceSpan = 21 / ratiosToRender.length;

        const exported = await exportFastHardwareMp4({
          pages: analyzedPages,
          plan,
          aspectRatio: ratio,
          resolutionPreset: effectiveResolution,
          renderOptions,
          enableAmbience: settings.enableAmbience,
          enableFoleySfx: settings.enableFoleySfx,
          filenameSlug: movieTitle,
          fps: settings.exportFps,
          shouldCancel,
          onProgress: (prog) => {
            const frac = prog.totalFrames > 0 ? prog.frame / prog.totalFrames : 0;
            const pct = Math.round(sliceStart + frac * sliceSpan);
            onProgress({
              status: 'encoding',
              progressPct: pct,
              statusDetail:
                prog.phase === 'audio'
                  ? `Mastering ${ratio} stereo soundtrack...`
                  : `Encoding ${ratio} ${effectiveResolution} MP4 (${prog.frame}/${prog.totalFrames})`,
              pageCount: analyzedPages.length,
              panelCount: totalPanels,
              elapsedSec: elapsed(),
            });
          },
        });

        if (!exported || shouldCancel()) break;

        const mp4Blob = await (await fetch(exported.blobUrl)).blob();
        const srtBlob = exported.srtBlobUrl
          ? await (await fetch(exported.srtBlobUrl)).blob()
          : undefined;

        let savedToDiskFolder = false;
        if (
          settings.outputDestination.mode === 'native_folder' &&
          settings.outputDestination.handle
        ) {
          onProgress({
            status: 'saving',
            progressPct: 97,
            statusDetail: `Writing ${exported.filename} to "${settings.outputDestination.folderName}"...`,
            pageCount: analyzedPages.length,
            panelCount: totalPanels,
            elapsedSec: elapsed(),
          });
          savedToDiskFolder = await writeBlobToOutputFolder(
            settings.outputDestination.handle,
            exported.filename,
            mp4Blob
          );
          if (savedToDiskFolder && srtBlob && exported.srtFilename) {
            await writeBlobToOutputFolder(
              settings.outputDestination.handle,
              exported.srtFilename,
              srtBlob
            );
          }
        }

        outputs.push({
          aspectRatio: ratio,
          filename: exported.filename,
          blobUrl: exported.blobUrl,
          blob: mp4Blob,
          sizeBytes: exported.sizeBytes,
          durationSec: exported.durationSec,
          srtFilename: exported.srtFilename,
          srtBlobUrl: exported.srtBlobUrl,
          srtBlob,
          savedToDiskFolder,
        });
      }
    } finally {
      audioEngine.setActiveEngine(previousActiveEngine);
    }

    onProgress({
      status: 'done',
      progressPct: 100,
      statusDetail:
        outputs.every((o) => o.savedToDiskFolder) && outputs.length > 0
          ? `Saved ${outputs.length} video${outputs.length === 1 ? '' : 's'} straight to "${settings.outputDestination.folderName}"`
          : `Finished ${outputs.length} cinema MP4${outputs.length === 1 ? '' : 's'} ready for export`,
      pageCount: analyzedPages.length,
      panelCount: totalPanels,
      elapsedSec: elapsed(),
    });

    crashLogger.info('batch.job.done', `Completed batch job "${jobLabel}"`, {
      outputs: outputs.length,
      pages: analyzedPages.length,
      panels: totalPanels,
      elapsedSec: Math.round(elapsed()),
    });

    return {
      outputs,
      pageCount: analyzedPages.length,
      panelCount: totalPanels,
      elapsedSec: elapsed(),
    };
  } catch (err) {
    crashLogger.error('batch.job.error', `Batch job "${jobLabel}" failed`, { err });
    throw err;
  } finally {
    // Release high-res page blob URLs & offscreen GPU canvas caches immediately after job finishes
    extractedPages.forEach((p) => {
      if (p.imageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(p.imageUrl);
      }
    });
    releaseCanvasCaches();
  }
}
