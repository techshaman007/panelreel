/**
 * @fileoverview Primary Studio stage combining live canvas preview, director controls,
 * inline dialogue editing, export orchestration, and quick-import actions.
 *
 * Key invariants for agents:
 * - Tracks failed image URLs in `failedImageUrlsRef` and validates `cached.dataset.sourceUrl`
 *   so expired `blob:` URLs never trigger repeated decode errors during playback scrubbing.
 * - Export prefers WebCodecs MP4 (`fastMp4Exporter`) and falls back to `MediaRecorder`,
 *   checking cancellation before fallback and stopping `capturedVideoStream` tracks on teardown.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Square,
  SkipBack,
  SkipForward,
  Download,
  Film,
  Subtitles,
  Sparkles,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Eye,
  Upload,
  Crop,
  Volume2,
  VolumeX,
  MessageSquarePlus,
  Trash2,
  BookOpen,
  Monitor,
  Smartphone,
  ArrowRight,
  ArrowLeft,
  Music,
  Type,
  RotateCcw,
  RefreshCw,
  Zap,
  Maximize2,
  ChevronUp,
  ChevronDown,
  X,
  Clock,
  Cpu,
  Contrast,
  FileText,
  History,
  Crosshair,
  Clapperboard,
  Sun,
  RectangleHorizontal,
  FolderUp,
  FolderOutput,
  FolderCheck,
  Layers,
  Link2,
} from 'lucide-react';
import type {
  AspectRatio,
  CameraMotionHint,
  CharacterVoiceProfile,
  CinemaLookPreset,
  ComicPage,
  ComicPanel,
  DialogueLine,
  DirectorStyle,
  ExportFps,
  ExportResult,
  FlattenedBeat,
  FocalPoint,
  FramingMode,
  GeminiVoiceName,
  KokoroVoiceName,
  LineEmotion,
  NeuralVoiceName,
  ProcessingOverlayState,
  ReadingOrder,
  ResolutionPreset,
  SfxCategory,
  SfxCue,
  SfxTriggerTiming,
  SpeakerAgeBracket,
  SpeakerGender,
  TransitionSpeed,
  TransitionStyle,
  TtsQuotaNotice,
  VisionModel,
  VoiceEngine,
} from '../types/comic';
import type { ProjectDraftSummary } from '../utils/projectStorage';
import {
  SAMPLE_COMICS,
  loadImageElement,
  type SampleComicSpec,
} from '../utils/pdfConverter';
import {
  GEMINI_VOICE_OPTIONS,
  KOKORO_VOICE_OPTIONS,
  LINE_EMOTION_OPTIONS,
  NEURAL_VOICE_OPTIONS,
  formatAgeBracket,
} from '../utils/voiceCasting';
import { audioEngine } from '../utils/audioEngine';
import { SFX_PRESETS, SFX_PRESET_MAP } from '../utils/foleyEngine';
import {
  CINEMA_LOOK_OPTIONS,
  DIRECTOR_STYLE_PRESETS,
  TRANSITION_DURATIONS_MS,
  applyChoreographedDrift,
  computeFullPagePose,
  computePanelPose,
  easeInOutCubic,
  getCanvasDimensions,
  interpolatePose,
  releaseCanvasCaches,
  renderMotionComicFrame,
  renderOpeningTitleCard,
  type CameraPose,
  type SubtitleOverlay,
  type TransitionEffectConfig,
} from '../utils/canvasCamera';
import { crashLogger } from '../utils/crashLogger';
import {
  buildTimelinePlan,
  renderTimelineAtTime,
  resolveEffectiveTransition,
  type TimelineRenderOptions,
} from '../utils/timelineEngine';
import {
  canUseFastMp4Export,
  exportFastHardwareMp4,
  getExportDimensions,
} from '../utils/fastMp4Exporter';
import {
  chooseDesignatedOutputFolder,
  extractFilesFromDataTransfer,
  isPdfOrArchiveFile,
  writeBlobToOutputFolder,
  type OutputFolderDestination,
} from '../utils/folderExport';
import { ProcessingTheater } from './ProcessingTheater';
import { StoryboardTimeline } from './StoryboardTimeline';

interface UnifiedStudioStageProps {
  pages: ComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
  movieTitle: string;
  onMovieTitleChange: (title: string) => void;
  aspectRatio: AspectRatio;
  onAspectRatioChange: (ratio: AspectRatio) => void;
  readingOrder: ReadingOrder;
  onReadingOrderChange: (order: ReadingOrder) => void;
  visionModel: VisionModel;
  onVisionModelChange: (model: VisionModel) => void;
  voiceEngine: VoiceEngine;
  onVoiceEngineChange: (engine: VoiceEngine) => void;
  transitionSpeed: TransitionSpeed;
  onTransitionSpeedChange: (speed: TransitionSpeed) => void;
  enableFoleySfx: boolean;
  onToggleFoleySfx: (enabled: boolean) => void;
  processingState: ProcessingOverlayState;
  synthesizingLineId: string | null;
  importError: string | null;
  onClearImportError: () => void;
  ttsQuotaNotice: TtsQuotaNotice | null;
  onDismissTtsQuotaNotice: () => void;
  onSetTtsQuotaNotice: (notice: TtsQuotaNotice | null) => void;
  onResumeStudioVoices: () => Promise<void>;
  autoExportNonce: number;
  onCancelProcessing: () => void;
  onImportFiles: (files: FileList | File[]) => Promise<void>;
  onLoadSampleAndProduce: (sample: SampleComicSpec) => Promise<void>;
  onUpdatePagePanels: (pageId: string, panels: ComicPanel[]) => void;
  onUpdateCharacter: (speakerName: string, patch: Partial<CharacterVoiceProfile>) => void;
  savedDraftSummary: ProjectDraftSummary | null;
  isRestoringDraft: boolean;
  onResumeSavedDraft: () => Promise<void>;
  onDiscardSavedDraft: () => void;
  onRetryPage: (pageId: string) => Promise<void>;
  onRetryAllFailedPages: () => Promise<void>;
  onClearProject: () => void;
  onOpenFrameEditor: (pageId: string) => void;
  onSendFilesToBatchFactory: (files: File[]) => void;
  onOpenBatchFactory: () => void;
  outputDestination: OutputFolderDestination;
  onOutputDestinationChange: (dest: OutputFolderDestination) => void;
}

const MOTION_OPTIONS: Array<{ value: CameraMotionHint; label: string }> = [
  { value: 'spielberg_dolly_eyes', label: 'Spielberg Eyes Push-In' },
  { value: 'dramatic_zoom_in', label: 'Dramatic Zoom In' },
  { value: 'dutch_angle_tension', label: 'Dutch Angle Tension' },
  { value: 'hero_low_crane_up', label: 'Hero Low Crane Up' },
  { value: 'wide_reveal', label: 'Grand Vista Pullback' },
  { value: 'slow_pan_left', label: 'Slow Pan Left' },
  { value: 'slow_pan_right', label: 'Slow Pan Right' },
  { value: 'whip_pan_reveal', label: 'Whip-Pan Focus Shift' },
  { value: 'vertigo_dolly_swell', label: 'Vertigo Tension Swell' },
  { value: 'action_punch', label: 'Action Crash-Zoom + Shake' },
];

const TRANSITION_OPTIONS: Array<{ value: TransitionStyle; label: string }> = [
  { value: 'auto', label: 'Auto (Director Style)' },
  { value: 'camera_glide', label: 'Seamless Camera Glide' },
  { value: 'lucas_wipe_right', label: 'Lucas Diagonal Wipe →' },
  { value: 'lucas_wipe_left', label: 'Lucas Diagonal Wipe ←' },
  { value: 'lucas_iris', label: 'Lucas Iris Reveal (Eyes)' },
  { value: 'whip_pan', label: 'Whip-Pan Action Cut' },
  { value: 'dip_black', label: 'Spielberg Dip to Black' },
  { value: 'impact_flash', label: 'Impact Flash Cut' },
  { value: 'cross_dissolve', label: 'Cinema Cross-Dissolve' },
];

const IMPACT_SFX_CATEGORIES = new Set<SfxCategory>([
  'explosion',
  'punch',
  'gunshot',
  'thunder',
  'shatter',
  'slash',
  'door_slam',
]);

function selectSupportedRecorderMime(): { mimeType: string; ext: 'webm' | 'mp4' } {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', ext: 'webm' };
  }
  const candidates: Array<{ mimeType: string; ext: 'webm' | 'mp4' }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimecode(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function triggerDownload(blobUrl: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export const UnifiedStudioStage: React.FC<UnifiedStudioStageProps> = ({
  pages,
  characters,
  movieTitle,
  onMovieTitleChange,
  aspectRatio,
  onAspectRatioChange,
  readingOrder,
  onReadingOrderChange,
  visionModel,
  onVisionModelChange,
  voiceEngine,
  onVoiceEngineChange,
  transitionSpeed,
  onTransitionSpeedChange,
  enableFoleySfx,
  onToggleFoleySfx,
  processingState,
  synthesizingLineId,
  importError,
  onClearImportError,
  ttsQuotaNotice,
  onDismissTtsQuotaNotice,
  onSetTtsQuotaNotice,
  onResumeStudioVoices,
  autoExportNonce,
  onCancelProcessing,
  onImportFiles,
  onLoadSampleAndProduce,
  onUpdatePagePanels,
  onUpdateCharacter,
  savedDraftSummary,
  isRestoringDraft,
  onResumeSavedDraft,
  onDiscardSavedDraft,
  onRetryPage,
  onRetryAllFailedPages,
  onClearProject,
  onOpenFrameEditor,
  onSendFilesToBatchFactory,
  onOpenBatchFactory,
  outputDestination,
  onOutputDestinationChange,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const monitorContainerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imagesCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const failedImageUrlsRef = useRef<Set<string>>(new Set());
  const rafRef = useRef<number | null>(null);
  const playbackRunIdRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const lastExportBlobUrlRef = useRef<string | null>(null);
  const lastExportSrtUrlRef = useRef<string | null>(null);
  const sfxTimersRef = useRef<number[]>([]);
  const runLivePlaybackRef = useRef<
    ((startBeatIndex: number, forFallbackRecord: boolean, existingRunId?: number) => Promise<void>) | null
  >(null);

  const [isDragging, setIsDragging] = useState(false);
  const [multiPdfDropMode, setMultiPdfDropMode] = useState<'link' | 'batch'>('link');
  const [savedFolderNote, setSavedFolderNote] = useState<string | null>(null);
  const [brokenSamples, setBrokenSamples] = useState<Record<string, boolean>>({});
  const [activeBeatIdx, setActiveBeatIdx] = useState(0);
  const [activeLineIdx, setActiveLineIdx] = useState<number | null>(null);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [previewingLineId, setPreviewingLineId] = useState<string | null>(null);
  const [refreshingLineId, setRefreshingLineId] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [audioCacheVersion, setAudioCacheVersion] = useState(0);
  const [supportsFastMp4, setSupportsFastMp4] = useState<boolean>(false);
  const [resolutionPreset, setResolutionPreset] = useState<ResolutionPreset>('1080p');
  const [exportFps, setExportFps] = useState<ExportFps>(30);
  const [isMuted, setIsMuted] = useState(false);

  const [exportTheater, setExportTheater] = useState<ProcessingOverlayState>({
    active: false,
    phase: 'tts',
    title: '',
    detail: '',
    completed: 0,
    total: 0,
    elapsedSec: 0,
    etaSec: null,
  });

  // Cinema display, Spielberg/Lucas optics & audio mastering options
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [enableChoreography, setEnableChoreography] = useState(true);
  const [dimSurroundings, setDimSurroundings] = useState(true);
  const [directorStyle, setDirectorStyle] = useState<DirectorStyle>('spielberg');
  const [cinemaLook, setCinemaLook] = useState<CinemaLookPreset>('spielberg_amber');
  const [framingMode, setFramingMode] = useState<FramingMode>('epic_fill');
  const [enableScopeBars, setEnableScopeBars] = useState(true);
  const [enableAnamorphicFlare, setEnableAnamorphicFlare] = useState(true);
  const [enableFilmGrain, setEnableFilmGrain] = useState(true);
  const [enableAmbience, setEnableAmbience] = useState(true);
  const [enableOpeningTitle, setEnableOpeningTitle] = useState(true);

  const cinemaGrade = cinemaLook !== 'raw';

  const applyDirectorStyle = useCallback((style: DirectorStyle) => {
    const preset = DIRECTOR_STYLE_PRESETS[style];
    setDirectorStyle(style);
    setCinemaLook(preset.cinemaLook);
    setFramingMode(preset.framingMode);
    setEnableScopeBars(preset.enableScopeBars);
    setEnableAnamorphicFlare(preset.enableAnamorphicFlare);
    setEnableFilmGrain(preset.enableFilmGrain);
  }, []);

  const optionsRef = useRef({
    showSubtitles,
    enableChoreography,
    dimSurroundings,
    cinemaGrade,
    directorStyle,
    cinemaLook,
    framingMode,
    enableScopeBars,
    enableAnamorphicFlare,
    enableFilmGrain,
    enableAmbience,
    enableOpeningTitle,
    enableFoleySfx,
    transitionSpeed,
    movieTitle,
    isMuted,
  });
  optionsRef.current = {
    showSubtitles,
    enableChoreography,
    dimSurroundings,
    cinemaGrade,
    directorStyle,
    cinemaLook,
    framingMode,
    enableScopeBars,
    enableAnamorphicFlare,
    enableFilmGrain,
    enableAmbience,
    enableOpeningTitle,
    enableFoleySfx,
    transitionSpeed,
    movieTitle,
    isMuted,
  };

  // Detect WebCodecs hardware-accelerated MP4 support for current aspect ratio & resolution preset
  useEffect(() => {
    let active = true;
    void canUseFastMp4Export(aspectRatio, resolutionPreset).then((ok) => {
      if (active) setSupportsFastMp4(ok);
    });
    return () => {
      active = false;
    };
  }, [aspectRatio, resolutionPreset]);

  // Keep TimelinePlan exact durations refreshed whenever TTS clips finish caching
  useEffect(() => {
    return audioEngine.subscribe(() => {
      setAudioCacheVersion((v) => v + 1);
    });
  }, []);

  const dimensions = useMemo(() => getCanvasDimensions(aspectRatio), [aspectRatio]);
  const exportDims = useMemo(
    () => getExportDimensions(aspectRatio, resolutionPreset),
    [aspectRatio, resolutionPreset]
  );
  const recorderSpec = useMemo(() => selectSupportedRecorderMime(), []);

  const cacheSummary = useMemo(
    () => audioEngine.countCachedLines(pages, characters),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pages, characters, audioCacheVersion]
  );

  const castNames = useMemo(() => Object.keys(characters), [characters]);

  const failedPages = useMemo(
    () => pages.filter((p) => p.status === 'error'),
    [pages]
  );

  const beats = useMemo<FlattenedBeat[]>(() => {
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
  }, [pages]);

  const timelinePlan = useMemo(
    () =>
      buildTimelinePlan(
        beats,
        characters,
        transitionSpeed,
        enableOpeningTitle,
        enableFoleySfx
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [beats, characters, transitionSpeed, enableOpeningTitle, enableFoleySfx, audioCacheVersion]
  );

  const pageMap = useMemo(() => {
    const map = new Map<string, ComicPage>();
    pages.forEach((p) => map.set(p.id, p));
    return map;
  }, [pages]);

  const ensurePageImage = useCallback(
    async (pageId: string): Promise<HTMLImageElement | null> => {
      const page = pageMap.get(pageId);
      if (!page || !page.imageUrl) return null;
      const cached = imagesCacheRef.current.get(pageId);
      if (cached && cached.dataset.sourceUrl === page.imageUrl && cached.naturalWidth > 0) {
        return cached;
      }
      if (cached) {
        imagesCacheRef.current.delete(pageId);
      }
      if (failedImageUrlsRef.current.has(page.imageUrl)) {
        return null;
      }
      try {
        const img = await loadImageElement(page.imageUrl);
        img.dataset.sourceUrl = page.imageUrl;
        if (imagesCacheRef.current.size >= 16) {
          const oldestKey = imagesCacheRef.current.keys().next().value;
          if (oldestKey) imagesCacheRef.current.delete(oldestKey);
        }
        imagesCacheRef.current.set(pageId, img);
        return img;
      } catch (err) {
        failedImageUrlsRef.current.add(page.imageUrl);
        crashLogger.warn('studio.image', `Could not decode page "${page.name}" in preview`, {
          err,
        });
        return null;
      }
    },
    [pageMap]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      playbackRunIdRef.current += 1;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      sfxTimersRef.current.forEach((id) => window.clearTimeout(id));
      sfxTimersRef.current = [];
      if (lastExportBlobUrlRef.current?.startsWith('blob:')) {
        URL.revokeObjectURL(lastExportBlobUrlRef.current);
      }
      if (lastExportSrtUrlRef.current?.startsWith('blob:')) {
        URL.revokeObjectURL(lastExportSrtUrlRef.current);
      }
      audioEngine.stop();
      audioEngine.stopRecordingAudioBed();
      imagesCacheRef.current.clear();
      releaseCanvasCaches();
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  useEffect(() => {
    if (pages.length === 0) {
      imagesCacheRef.current.clear();
      releaseCanvasCaches();
    }
  }, [pages.length]);

  useEffect(() => {
    if (beats.length === 0) {
      setActiveBeatIdx(0);
      setPlayheadSec(0);
    } else if (activeBeatIdx >= beats.length) {
      setActiveBeatIdx(beats.length - 1);
    }
  }, [beats.length, activeBeatIdx]);

  // Draw paused scene frame on canvas (or exact scrubbed frame when scrubbing playhead)
  useEffect(() => {
    if (isPlaying || isExporting || isScrubbing || beats.length === 0) return;
    let cancelled = false;
    const beat = beats[activeBeatIdx];
    if (!beat) return;

    void (async () => {
      const img = await ensurePageImage(beat.pageId);
      if (cancelled || !img) return;
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;

      const basePose = computePanelPose(
        img.naturalWidth,
        img.naturalHeight,
        beat.boundingBox,
        dimensions.width,
        dimensions.height,
        showSubtitles,
        {
          framingMode,
          focalPoint: beat.focalPoint,
          enableScopeBars,
        }
      );

      const previewTilt =
        beat.dutchTiltDeg !== undefined
          ? beat.dutchTiltDeg
          : beat.cameraMotionHint === 'dutch_angle_tension'
            ? -4.8
            : 0;
      const pose: CameraPose = { ...basePose, rotationDeg: previewTilt };

      let subtitle: SubtitleOverlay | null = null;
      const lineIdx = activeLineIdx ?? (beat.dialogue.length > 0 ? 0 : null);
      if (showSubtitles && lineIdx !== null && beat.dialogue[lineIdx]) {
        const line = beat.dialogue[lineIdx];
        const char = characters[line.speaker_name];
        subtitle = {
          speaker: line.speaker_name,
          speakerColor: char?.color || '#D99B43',
          text: line.text,
        };
      }

      renderMotionComicFrame({
        ctx,
        canvasWidth: dimensions.width,
        canvasHeight: dimensions.height,
        image: img,
        pose,
        activeBox: beat.boundingBox,
        focalPoint: beat.focalPoint,
        dimSurroundings,
        cinemaGrade,
        cinemaLook,
        enableScopeBars,
        enableAnamorphicFlare,
        enableFilmGrain,
        timeSec: activeBeatIdx * 1.35,
        fadeAlpha: 1,
        subtitle,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeBeatIdx,
    activeLineIdx,
    beats,
    characters,
    cinemaGrade,
    cinemaLook,
    dimSurroundings,
    dimensions.height,
    dimensions.width,
    enableAnamorphicFlare,
    enableFilmGrain,
    enableScopeBars,
    ensurePageImage,
    framingMode,
    isExporting,
    isPlaying,
    isScrubbing,
    showSubtitles,
  ]);

  const stopPlayback = useCallback(() => {
    playbackRunIdRef.current += 1;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    sfxTimersRef.current.forEach((id) => window.clearTimeout(id));
    sfxTimersRef.current = [];
    audioEngine.stop();
    audioEngine.stopRecordingAudioBed();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
      recorderRef.current = null;
    }
    setIsPlaying(false);
    setIsExporting(false);
    setPreviewingLineId(null);
    setExportTheater((prev) => ({ ...prev, active: false }));
    setActiveLineIdx(null);
  }, []);

  /**
   * Click-and-drag playhead scrubbing anywhere along the film timeline with live WYSIWYG rendering.
   */
  const handleScrubToTime = useCallback(
    async (targetSec: number) => {
      if (timelinePlan.segments.length === 0) return;
      const clamped = Math.max(0, Math.min(timelinePlan.totalDurationSec, targetSec));
      setPlayheadSec(clamped);

      // Find which page(s) are needed at this timestamp
      let segIdx = timelinePlan.segments.length - 1;
      for (let i = 0; i < timelinePlan.segments.length; i++) {
        if (clamped < timelinePlan.segments[i].endSec) {
          segIdx = i;
          break;
        }
      }

      const seg = timelinePlan.segments[segIdx];
      await ensurePageImage(seg.beat.pageId);
      if (segIdx > 0) {
        await ensurePageImage(timelinePlan.segments[segIdx - 1].beat.pageId);
      }

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;

      const sample = renderTimelineAtTime({
        ctx,
        t: clamped,
        plan: timelinePlan,
        imagesByPageId: imagesCacheRef.current,
        canvasWidth: dimensions.width,
        canvasHeight: dimensions.height,
        options: {
          showSubtitles,
          enableChoreography,
          dimSurroundings,
          cinemaGrade,
          directorStyle,
          cinemaLook,
          framingMode,
          enableScopeBars,
          enableAnamorphicFlare,
          enableFilmGrain,
          enableOpeningTitle,
          movieTitle: movieTitle || 'Motion Comic',
          pageCount: pages.length,
        },
      });
      setActiveBeatIdx(sample.beatIndex);
      setActiveLineIdx(sample.lineIndex);
    },
    [
      cinemaGrade,
      cinemaLook,
      dimSurroundings,
      dimensions.height,
      dimensions.width,
      directorStyle,
      enableAnamorphicFlare,
      enableChoreography,
      enableFilmGrain,
      enableOpeningTitle,
      enableScopeBars,
      ensurePageImage,
      framingMode,
      movieTitle,
      pages.length,
      showSubtitles,
      timelinePlan,
    ]
  );

  const animateCameraTransition = (
    runId: number,
    img: HTMLImageElement,
    fromPose: CameraPose,
    toPose: CameraPose,
    targetBox: FlattenedBeat['boundingBox'],
    focalPoint: FocalPoint | undefined,
    durationMs: number,
    isPageChange: boolean,
    resolvedTransition: TransitionStyle,
    outgoing: {
      image: HTMLImageElement;
      pose: CameraPose;
      activeBox: FlattenedBeat['boundingBox'];
    } | null,
    segmentStartSec: number
  ): Promise<void> => {
    return new Promise((resolve) => {
      const startTime = performance.now();
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) {
        resolve();
        return;
      }

      const isOpticalCut =
        outgoing !== null &&
        (resolvedTransition === 'lucas_wipe_right' ||
          resolvedTransition === 'lucas_wipe_left' ||
          resolvedTransition === 'lucas_iris' ||
          resolvedTransition === 'whip_pan' ||
          resolvedTransition === 'dip_black');

      const opticalStartPose: CameraPose = {
        ...toPose,
        scale: toPose.scale * (resolvedTransition === 'whip_pan' ? 1.06 : 1.03),
      };

      const tick = (now: number) => {
        if (playbackRunIdRef.current !== runId) {
          resolve();
          return;
        }
        const elapsedMs = now - startTime;
        const rawT = Math.min(1, elapsedMs / Math.max(1, durationMs));
        const currentPose = isOpticalCut
          ? interpolatePose(opticalStartPose, toPose, rawT)
          : interpolatePose(fromPose, toPose, rawT);
        const shouldDissolve = !isOpticalCut && (isPageChange || resolvedTransition === 'cross_dissolve');
        const dissolve = shouldDissolve ? easeInOutCubic(Math.min(1, rawT * 1.4)) : 1;

        const timeSec = segmentStartSec + elapsedMs / 1000;
        setPlayheadSec(timeSec);

        let transitionEffect: TransitionEffectConfig | null = null;
        if (isOpticalCut && outgoing) {
          transitionEffect = {
            style: resolvedTransition,
            progress: rawT,
            outgoingImage: outgoing.image,
            outgoingPose: outgoing.pose,
            outgoingBox: outgoing.activeBox,
          };
        } else if (resolvedTransition === 'impact_flash') {
          transitionEffect = {
            style: 'impact_flash',
            progress: rawT,
          };
        }

        renderMotionComicFrame({
          ctx,
          canvasWidth: dimensions.width,
          canvasHeight: dimensions.height,
          image: img,
          pose: currentPose,
          activeBox: targetBox,
          focalPoint,
          dimSurroundings: optionsRef.current.dimSurroundings,
          cinemaGrade: optionsRef.current.cinemaGrade,
          cinemaLook: optionsRef.current.cinemaLook,
          enableScopeBars: optionsRef.current.enableScopeBars,
          enableAnamorphicFlare: optionsRef.current.enableAnamorphicFlare,
          enableFilmGrain: optionsRef.current.enableFilmGrain,
          timeSec,
          fadeAlpha: dissolve,
          subtitle: null,
          outgoingLayer:
            shouldDissolve && outgoing
              ? {
                  image: outgoing.image,
                  pose: outgoing.pose,
                  activeBox: outgoing.activeBox,
                  alpha: Math.max(0, 1 - dissolve),
                }
              : null,
          transitionEffect,
        });

        if (rawT < 1) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          resolve();
        }
      };

      rafRef.current = requestAnimationFrame(tick);
    });
  };

  /**
   * Hardware-accelerated fast MP4 export via Mediabunny + OfflineAudioContext
   * with quota-safe TTS pre-sync (auto-resumes after cooldown so 100% of voices are included!)
   * and automatic fallback to real-time MediaRecorder if WebCodecs is unsupported.
   */
  const runFastOrFallbackExport = useCallback(async () => {
    if (beats.length === 0) return;

    stopPlayback();
    const runId = playbackRunIdRef.current + 1;
    playbackRunIdRef.current = runId;
    setPlayerError(null);
    setIsExporting(true);
    if (lastExportBlobUrlRef.current?.startsWith('blob:')) {
      URL.revokeObjectURL(lastExportBlobUrlRef.current);
      lastExportBlobUrlRef.current = null;
    }
    if (lastExportSrtUrlRef.current?.startsWith('blob:')) {
      URL.revokeObjectURL(lastExportSrtUrlRef.current);
      lastExportSrtUrlRef.current = null;
    }
    setExportResult(null);

    // Step 1: Ensure every voice clip is synthesized (Cinema Acting, Multilingual HD, or Kokoro 8-bit)
    const exportVoiceEngine: VoiceEngine = voiceEngine === 'webspeech' ? 'gemini' : voiceEngine;
    const ttsStart = performance.now();
    setExportTheater({
      active: true,
      phase: 'tts',
      title: 'Syncing Character Voices',
      detail: 'Ensuring all expressive dialogue clips are mastered before video encoding...',
      completed: 0,
      total: 1,
      elapsedSec: 0,
      etaSec: null,
      speedNote:
        exportVoiceEngine === 'kokoro'
          ? 'Kokoro 8-bit Local · 24kHz · Offline'
          : exportVoiceEngine === 'neural'
            ? 'Multilingual HD 96kbps · 4× parallel · Zero tokens'
            : 'Multi-Speaker Screenplay · 1 call/scene · HD failover',
      canCancel: true,
    });

    try {
      const synthRes = await audioEngine.preSynthesizePages(
        pages,
        characters,
        (done, total, currentLine) => {
          if (playbackRunIdRef.current !== runId) return;
          const elapsedSec = (performance.now() - ttsStart) / 1000;
          const avg = done > 0 ? elapsedSec / done : 0.4;
          const remainingLines = Math.max(0, total - done);
          setExportTheater({
            active: true,
            phase: 'tts',
            title: `Syncing Character Voices (${done} of ${total})`,
            detail: currentLine || 'Verifying voice cache...',
            completed: done,
            total: Math.max(1, total),
            elapsedSec,
            etaSec: Math.max(1, Math.round(remainingLines * avg + 2)),
            speedNote: '100% single-voice cast consistency',
            canCancel: true,
          });
        },
        () => playbackRunIdRef.current !== runId,
        {
          engine: exportVoiceEngine,
          fallbackToNeuralOnQuota: true,
        }
      );
      if (synthRes.harmonizedEngine && synthRes.harmonizedEngine !== exportVoiceEngine) {
        audioEngine.setActiveEngine(synthRes.harmonizedEngine);
        onVoiceEngineChange(synthRes.harmonizedEngine);
      }
      onSetTtsQuotaNotice(null);
    } catch (err) {
      if (playbackRunIdRef.current === runId) {
        setPlayerError(
          err instanceof Error
            ? `Voice synthesis failed before export: ${err.message}`
            : 'Voice synthesis failed before export.'
        );
        setIsExporting(false);
        setExportTheater((prev) => ({ ...prev, active: false }));
      }
      return;
    }

    if (playbackRunIdRef.current !== runId) return;

    // Step 2: Try Fast Offline Hardware-Accelerated H.264+AAC MP4 via Vanilagy/mediabunny
    const useFastMp4 = await canUseFastMp4Export(aspectRatio, resolutionPreset);
    if (playbackRunIdRef.current !== runId) return;

    if (useFastMp4) {
      try {
        // Build fresh timeline plan with exact decoded audio durations
        const exactPlan = buildTimelinePlan(
          beats,
          characters,
          optionsRef.current.transitionSpeed,
          optionsRef.current.enableOpeningTitle,
          optionsRef.current.enableFoleySfx
        );
        const renderOptions: TimelineRenderOptions = {
          showSubtitles: optionsRef.current.showSubtitles,
          enableChoreography: optionsRef.current.enableChoreography,
          dimSurroundings: optionsRef.current.dimSurroundings,
          cinemaGrade: optionsRef.current.cinemaGrade,
          directorStyle: optionsRef.current.directorStyle,
          cinemaLook: optionsRef.current.cinemaLook,
          framingMode: optionsRef.current.framingMode,
          enableScopeBars: optionsRef.current.enableScopeBars,
          enableAnamorphicFlare: optionsRef.current.enableAnamorphicFlare,
          enableFilmGrain: optionsRef.current.enableFilmGrain,
          enableOpeningTitle: optionsRef.current.enableOpeningTitle,
          movieTitle: optionsRef.current.movieTitle || 'Motion Comic',
          pageCount: pages.length,
        };

        const result = await exportFastHardwareMp4({
          pages,
          plan: exactPlan,
          aspectRatio,
          resolutionPreset,
          renderOptions,
          enableAmbience: optionsRef.current.enableAmbience,
          enableFoleySfx: optionsRef.current.enableFoleySfx,
          filenameSlug: optionsRef.current.movieTitle || 'panelreel-motion-comic',
          previewCanvas: canvasRef.current,
          fps: exportFps,
          shouldCancel: () => playbackRunIdRef.current !== runId,
          onProgress: (prog) => {
            if (playbackRunIdRef.current !== runId) return;
            const beatInfo = beats[prog.beatIndex] ?? beats[0];
            setActiveBeatIdx(prog.beatIndex);
            setPlayheadSec((prog.frame / Math.max(1, prog.totalFrames)) * exactPlan.totalDurationSec);

            setExportTheater({
              active: true,
              phase: 'recording',
              title:
                prog.phase === 'audio'
                  ? 'Mastering 48kHz Stereo Soundtrack'
                  : prog.phase === 'finalizing'
                    ? 'Finalizing Fast-Start MP4'
                    : `Encoding ${exportDims.width}×${exportDims.height} · ${exportFps}fps H.264 MP4`,
              detail:
                prog.phase === 'audio'
                  ? optionsRef.current.enableFoleySfx && exactPlan.sfxEvents.length > 0
                    ? `Mixing multi-character voices, ${exactPlan.sfxEvents.length} Foley SFX cues & cinema score offline...`
                    : 'Mixing multi-character voices & cinema score offline...'
                  : `Scene ${prog.beatIndex + 1} of ${beats.length} · Frame ${prog.frame}/${prog.totalFrames}`,
              completed: prog.frame,
              total: prog.totalFrames,
              elapsedSec: prog.elapsedSec,
              etaSec: prog.etaSec,
              speedNote:
                prog.speedMultiplier > 0.2
                  ? `${prog.speedMultiplier.toFixed(1)}× real-time · ${exportFps}fps H.264`
                  : `Hardware ${exportFps}fps MP4 encoder`,
              previewImageUrl: beatInfo?.thumbnailUrl || pageMap.get(beatInfo?.pageId)?.imageUrl,
              canCancel: true,
            });
          },
        });

        if (result && playbackRunIdRef.current === runId) {
          lastExportBlobUrlRef.current = result.blobUrl;
          lastExportSrtUrlRef.current = result.srtBlobUrl ?? null;
          setExportResult(result);

          // If user connected a Designated Output Folder, write MP4 + SRT directly to disk!
          if (outputDestination.mode === 'native_folder' && outputDestination.handle) {
            try {
              const mp4Blob = await fetch(result.blobUrl).then((r) => r.blob());
              const wroteMp4 = await writeBlobToOutputFolder(
                outputDestination.handle,
                result.filename,
                mp4Blob
              );
              if (result.srtBlobUrl && result.srtFilename) {
                const srtBlob = await fetch(result.srtBlobUrl).then((r) => r.blob());
                await writeBlobToOutputFolder(
                  outputDestination.handle,
                  result.srtFilename,
                  srtBlob
                );
              }
              if (wroteMp4) {
                setSavedFolderNote(`Saved directly to folder: ${outputDestination.folderName}`);
              } else {
                setSavedFolderNote(null);
                triggerDownload(result.blobUrl, result.filename);
              }
            } catch {
              setSavedFolderNote(null);
              triggerDownload(result.blobUrl, result.filename);
            }
          } else {
            setSavedFolderNote(null);
            triggerDownload(result.blobUrl, result.filename);
          }
        }
        return;
      } catch (err) {
        console.warn('Hardware MP4 encoder failed; falling back to MediaRecorder:', err);
        // Fall through cleanly to MediaRecorder fallback
      } finally {
        if (playbackRunIdRef.current === runId) {
          setIsExporting(false);
          setExportTheater((prev) => ({ ...prev, active: false }));
        }
      }
    }

    // Fallback: Real-time MediaRecorder path (only used if WebCodecs H.264/AAC is unavailable)
    if (playbackRunIdRef.current !== runId) return;
    await runLivePlaybackRef.current?.(0, true, runId);
  }, [
    aspectRatio,
    beats,
    characters,
    exportDims.height,
    exportDims.width,
    exportFps,
    onSetTtsQuotaNotice,
    onVoiceEngineChange,
    outputDestination,
    pageMap,
    pages,
    resolutionPreset,
    stopPlayback,
    voiceEngine,
  ]);

  const runLivePlaybackOrFallbackRecord = useCallback(
    async (startBeatIndex: number, forFallbackRecord: boolean, existingRunId?: number) => {
      if (beats.length === 0) return;
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;

      let runId: number;
      if (typeof existingRunId === 'number') {
        runId = existingRunId;
      } else {
        stopPlayback();
        runId = playbackRunIdRef.current + 1;
        playbackRunIdRef.current = runId;
      }

      setPlayerError(null);
      setIsPlaying(true);
      if (forFallbackRecord) setIsExporting(true);

      const effectiveEngine: VoiceEngine = forFallbackRecord
        ? voiceEngine === 'webspeech'
          ? 'gemini'
          : voiceEngine
        : voiceEngine;

      if (optionsRef.current.enableAmbience && (!optionsRef.current.isMuted || forFallbackRecord)) {
        audioEngine.startLiveAmbience();
      }

      let mediaRecorder: MediaRecorder | null = null;
      let capturedVideoStream: MediaStream | null = null;
      const recordedChunks: Blob[] = [];
      let recordingStartTime = performance.now();
      let elapsedInterval: number | null = null;
      let currentBeatTracker = startBeatIndex;

      if (forFallbackRecord) {
        try {
          const videoStream = canvas.captureStream(30);
          capturedVideoStream = videoStream;
          const audioStream = audioEngine.startRecordingAudioBed();
          const combinedStream = new MediaStream([
            ...videoStream.getVideoTracks(),
            ...audioStream.getAudioTracks(),
          ]);

          const recorderOptions: MediaRecorderOptions = {
            videoBitsPerSecond: 7_500_000,
            audioBitsPerSecond: 128_000,
          };
          if (recorderSpec.mimeType) {
            recorderOptions.mimeType = recorderSpec.mimeType;
          }

          mediaRecorder = new MediaRecorder(combinedStream, recorderOptions);
          recorderRef.current = mediaRecorder;
          mediaRecorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              recordedChunks.push(ev.data);
            }
          };

          recordingStartTime = performance.now();
          mediaRecorder.start(250);

          const updateRecordingTheater = () => {
            const elapsedSec = (performance.now() - recordingStartTime) / 1000;
            const beatInfo = beats[currentBeatTracker] ?? beats[0];
            const remainingSec = Math.max(0, Math.round(timelinePlan.totalDurationSec - elapsedSec));
            setExportTheater({
              active: true,
              phase: 'recording',
              title: `Filming ${dimensions.width}×${dimensions.height} Motion Comic`,
              detail: `Scene ${currentBeatTracker + 1} of ${beats.length} · Page ${beatInfo.pageIndex + 1}`,
              completed: Math.min(beats.length, currentBeatTracker + 1),
              total: beats.length,
              elapsedSec,
              etaSec: remainingSec,
              previewImageUrl: beatInfo.thumbnailUrl || pageMap.get(beatInfo.pageId)?.imageUrl,
              canCancel: true,
            });
          };

          updateRecordingTheater();
          elapsedInterval = window.setInterval(updateRecordingTheater, 250);
        } catch (err) {
          setPlayerError(
            err instanceof Error
              ? `MediaRecorder failed to initialize: ${err.message}`
              : 'Video recording is not supported in this browser.'
          );
          stopPlayback();
          return;
        }
      }

      let prevPose: CameraPose | null = null;
      let prevPageId: string | null = null;
      let prevImg: HTMLImageElement | null = null;
      let prevBox: FlattenedBeat['boundingBox'] | null = null;

      try {
        // Play optional Cinema Opening Title Card when starting from Scene 1
        if (startBeatIndex === 0 && optionsRef.current.enableOpeningTitle) {
          const firstImg = await ensurePageImage(beats[0].pageId);
          await new Promise<void>((resolve) => {
            const startMs = performance.now();
            const durMs = 2200;
            const tick = (now: number) => {
              if (playbackRunIdRef.current !== runId) {
                resolve();
                return;
              }
              const elapsed = now - startMs;
              const p = Math.min(1, elapsed / durMs);
              setPlayheadSec(elapsed / 1000);
              renderOpeningTitleCard({
                ctx,
                canvasWidth: dimensions.width,
                canvasHeight: dimensions.height,
                backdropImage: firstImg,
                title: optionsRef.current.movieTitle || 'Motion Comic',
                subtitle: `${pages.length} ${pages.length === 1 ? 'Page' : 'Pages'} · Motion Comic`,
                progress: p,
                enableScopeBars: optionsRef.current.enableScopeBars,
                cinemaLook: optionsRef.current.cinemaLook,
              });
              if (p < 1) {
                rafRef.current = requestAnimationFrame(tick);
              } else {
                resolve();
              }
            };
            rafRef.current = requestAnimationFrame(tick);
          });
          if (playbackRunIdRef.current !== runId) return;
        }

        for (let bIdx = startBeatIndex; bIdx < beats.length; bIdx++) {
          if (playbackRunIdRef.current !== runId) break;
          currentBeatTracker = bIdx;
          const beat = beats[bIdx];
          const seg = timelinePlan.segments[bIdx];
          const img = await ensurePageImage(beat.pageId);
          if (!img || playbackRunIdRef.current !== runId) continue;

          const nextBeat = beats[bIdx + 1];
          if (nextBeat && nextBeat.pageId !== beat.pageId) {
            void ensurePageImage(nextBeat.pageId);
          }

          setActiveBeatIdx(bIdx);
          setActiveLineIdx(null);

          const targetPose = computePanelPose(
            img.naturalWidth,
            img.naturalHeight,
            beat.boundingBox,
            dimensions.width,
            dimensions.height,
            optionsRef.current.showSubtitles,
            {
              framingMode: optionsRef.current.framingMode,
              focalPoint: beat.focalPoint,
              enableScopeBars: optionsRef.current.enableScopeBars,
            }
          );

          const isPageChange = prevPageId !== beat.pageId;
          const startPose = isPageChange
            ? computeFullPagePose(img.naturalWidth, img.naturalHeight, dimensions.width, dimensions.height)
            : prevPose || targetPose;

          const resolvedTransition = resolveEffectiveTransition(
            beat.transitionStyle,
            isPageChange,
            optionsRef.current.directorStyle,
            beat.cameraMotionHint
          );

          const transMs = TRANSITION_DURATIONS_MS[optionsRef.current.transitionSpeed];
          await animateCameraTransition(
            runId,
            img,
            startPose,
            targetPose,
            beat.boundingBox,
            beat.focalPoint,
            isPageChange ? Math.round(transMs * 1.15) : transMs,
            isPageChange,
            resolvedTransition,
            prevImg && prevPose && prevBox
              ? { image: prevImg, pose: prevPose, activeBox: prevBox }
              : null,
            seg?.startSec ?? 0
          );
          if (playbackRunIdRef.current !== runId) break;

          let holdActive = true;
          const holdStart = performance.now();
          let currentSubtitle: SubtitleOverlay | null = null;
          let subtitleStartMs = performance.now();
          let activeSpeakerFacePoint: FocalPoint | undefined;
          let speakerStartMs = performance.now();
          let latestImpactMs: number | null = null;
          let latestImpactStrength = 0.85;
          let lastRenderedPose = targetPose;
          const segHoldDur = seg ? Math.max(0.8, seg.endSec - seg.transitionEndSec) : Math.max(1.8, beat.holdDurationSec || 2.2);

          const renderHoldLoop = (now: number) => {
            if (!holdActive || playbackRunIdRef.current !== runId) return;
            const elapsedSec = (now - holdStart) / 1000;
            const timeSec = seg ? Math.min(seg.endSec, seg.transitionEndSec + elapsedSec) : elapsedSec;
            if (seg) {
              setPlayheadSec(timeSec);
            }

            const speakerTransitionProgress = activeSpeakerFacePoint
              ? Math.max(0, Math.min(1, (now - speakerStartMs) / 550))
              : 1;
            const impactAgeSec =
              latestImpactMs !== null ? Math.max(0, (now - latestImpactMs) / 1000) : null;

            const choreographedPose = applyChoreographedDrift(
              targetPose,
              img.naturalWidth,
              beat.boundingBox,
              elapsedSec,
              beat.cameraMotionHint,
              optionsRef.current.enableChoreography,
              {
                imgHeight: img.naturalHeight,
                holdDurationSec: segHoldDur,
                focalPoint: beat.focalPoint,
                secondaryFocalPoint: beat.secondaryFocalPoint,
                activeSpeakerFacePoint,
                speakerTransitionProgress,
                dutchTiltDeg: beat.dutchTiltDeg,
                dramaticIntensity: beat.dramaticIntensity,
                impactAgeSec,
                impactStrength: latestImpactStrength,
                canvasWidth: dimensions.width,
                canvasHeight: dimensions.height,
              }
            );
            lastRenderedPose = choreographedPose;
            const subtitleAlpha = currentSubtitle
              ? Math.max(0, Math.min(1, (now - subtitleStartMs) / 160))
              : 1;

            renderMotionComicFrame({
              ctx,
              canvasWidth: dimensions.width,
              canvasHeight: dimensions.height,
              image: img,
              pose: choreographedPose,
              activeBox: beat.boundingBox,
              focalPoint: beat.focalPoint,
              dimSurroundings: optionsRef.current.dimSurroundings,
              cinemaGrade: optionsRef.current.cinemaGrade,
              cinemaLook: optionsRef.current.cinemaLook,
              enableScopeBars: optionsRef.current.enableScopeBars,
              enableAnamorphicFlare: optionsRef.current.enableAnamorphicFlare,
              enableFilmGrain: optionsRef.current.enableFilmGrain,
              timeSec,
              fadeAlpha: 1,
              subtitle: optionsRef.current.showSubtitles ? currentSubtitle : null,
              subtitleAlpha,
            });
            rafRef.current = requestAnimationFrame(renderHoldLoop);
          };

          rafRef.current = requestAnimationFrame(renderHoldLoop);

          // Trigger optional synchronized Foley & SFX cues (and camera impact shake!) for this scene
          const beatSfxTimers: number[] = [];
          if (optionsRef.current.enableFoleySfx && beat.sfxCues.length > 0) {
            const muteSfx = !forFallbackRecord && optionsRef.current.isMuted;
            for (const cue of beat.sfxCues) {
              if (cue.trigger === 'panel_enter') {
                if (IMPACT_SFX_CATEGORIES.has(cue.category)) {
                  latestImpactMs = performance.now();
                  latestImpactStrength = Math.max(0.45, Math.min(1, cue.intensity));
                }
                void audioEngine.playSfxCue(cue, { muteSpeakers: muteSfx });
              } else {
                const delayMs =
                  cue.trigger === 'mid_beat'
                    ? Math.round(segHoldDur * 0.42 * 1000)
                    : Math.round(segHoldDur * 0.74 * 1000);
                const timerId = window.setTimeout(() => {
                  if (playbackRunIdRef.current === runId) {
                    if (IMPACT_SFX_CATEGORIES.has(cue.category)) {
                      latestImpactMs = performance.now();
                      latestImpactStrength = Math.max(0.45, Math.min(1, cue.intensity));
                    }
                    void audioEngine.playSfxCue(cue, {
                      muteSpeakers: !forFallbackRecord && optionsRef.current.isMuted,
                    });
                  }
                }, Math.max(80, delayMs));
                beatSfxTimers.push(timerId);
                sfxTimersRef.current.push(timerId);
              }
            }
          }

          if (beat.dialogue.length === 0) {
            const holdMs = Math.round(Math.max(0.8, beat.holdDurationSec || 2.2) * 1000);
            await new Promise((r) => setTimeout(r, holdMs));
          } else {
            for (let lIdx = 0; lIdx < beat.dialogue.length; lIdx++) {
              if (playbackRunIdRef.current !== runId) break;
              const line = beat.dialogue[lIdx];
              const profile: CharacterVoiceProfile = characters[line.speaker_name] ?? {
                speakerName: line.speaker_name,
                gender: line.speaker_gender || 'neutral',
                ageBracket: line.speaker_age_bracket || 'middle_aged',
                visualTraits: line.speaker_visual_traits || '',
                detectedTone: line.speaker_gender_tone,
                lineCount: 1,
                color: '#D99B43',
                kokoroVoice: line.speaker_gender === 'female' ? 'af_heart' : 'am_michael',
                neuralVoice:
                  line.speaker_gender === 'female'
                    ? 'en-US-AvaMultilingualNeural'
                    : 'en-US-AndrewMultilingualNeural',
                geminiVoice: line.speaker_gender === 'female' ? 'Kore' : 'Charon',
                stylePrompt: line.speaker_gender_tone || 'Cinematic narration',
                webSpeechVoiceURI: '',
                rate: 1.0,
                pitch: 0,
              };

              setActiveLineIdx(lIdx);
              subtitleStartMs = performance.now();
              if (line.speaker_face_point) {
                activeSpeakerFacePoint = line.speaker_face_point;
                speakerStartMs = performance.now();
              } else {
                activeSpeakerFacePoint = undefined;
              }
              currentSubtitle = {
                speaker: line.speaker_name,
                speakerColor: profile.color,
                text: line.text,
              };

              // Lookahead pre-warm the next spoken bubble (same panel OR next panel) for zero-pause flow
              if (
                (effectiveEngine === 'kokoro' ||
                  effectiveEngine === 'neural' ||
                  effectiveEngine === 'gemini') &&
                !forFallbackRecord
              ) {
                let nextLine: DialogueLine | null = null;
                if (lIdx + 1 < beat.dialogue.length) {
                  nextLine = beat.dialogue[lIdx + 1];
                } else {
                  for (let nb = bIdx + 1; nb < beats.length; nb++) {
                    if (beats[nb].dialogue.length > 0) {
                      nextLine = beats[nb].dialogue[0];
                      break;
                    }
                  }
                }
                if (nextLine) {
                  const nextProfile = characters[nextLine.speaker_name];
                  if (
                    nextProfile &&
                    nextLine.text.trim() &&
                    !audioEngine.hasCachedClip(
                      nextLine.text,
                      nextProfile,
                      nextLine.line_delivery,
                      nextLine.line_emotion,
                      effectiveEngine
                    )
                  ) {
                    void audioEngine
                      .fetchOrGetClipForEngine(
                        nextLine.text,
                        nextProfile,
                        effectiveEngine,
                        nextLine.line_delivery,
                        nextLine.line_emotion
                      )
                      .catch(() => {});
                  }
                }
              }

              await audioEngine.speakLine(line.text, profile, effectiveEngine, {
                muteSpeakers: !forFallbackRecord && optionsRef.current.isMuted,
                fallbackToWebSpeechOnQuota: !forFallbackRecord,
                lineDelivery: line.line_delivery,
                lineEmotion: line.line_emotion,
                onQuotaFallback: (retryAfterSec) => {
                  onSetTtsQuotaNotice({
                    retryAfterSec,
                    remainingLines: Math.max(1, cacheSummary.total - cacheSummary.cached),
                  });
                },
              });
              if (playbackRunIdRef.current !== runId) break;

              await new Promise((r) => setTimeout(r, 190));
            }
          }

          beatSfxTimers.forEach((id) => window.clearTimeout(id));
          holdActive = false;
          if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }

          prevPose = lastRenderedPose;
          prevPageId = beat.pageId;
          prevImg = img;
          prevBox = beat.boundingBox;
        }

        if (forFallbackRecord && playbackRunIdRef.current === runId) {
          await new Promise((r) => setTimeout(r, 650));
        }
      } catch (err) {
        if (playbackRunIdRef.current === runId) {
          setPlayerError(err instanceof Error ? err.message : 'Playback interrupted by an audio error.');
        }
      } finally {
        if (elapsedInterval) {
          window.clearInterval(elapsedInterval);
        }
        audioEngine.stopLiveAmbience();
        audioEngine.stopRecordingAudioBed();

        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
          const completedNormally = playbackRunIdRef.current === runId;
          await new Promise<void>((resolve) => {
            if (!mediaRecorder) {
              resolve();
              return;
            }
            mediaRecorder.onstop = () => {
              if (completedNormally && recordedChunks.length > 0) {
                const finalMime = recorderSpec.mimeType || 'video/webm';
                const blob = new Blob(recordedChunks, { type: finalMime });
                const blobUrl = URL.createObjectURL(blob);
                const ratioSlug = aspectRatio === '16:9' ? '16x9' : '9x16';
                const filename = `${(optionsRef.current.movieTitle || 'panelreel-motion-comic')
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '-')}-${ratioSlug}.${recorderSpec.ext}`;
                const durationSec = (performance.now() - recordingStartTime) / 1000;

                lastExportBlobUrlRef.current = blobUrl;
                setExportResult({
                  blobUrl,
                  filename,
                  mimeType: finalMime,
                  sizeBytes: blob.size,
                  durationSec,
                  renderElapsedSec: durationSec,
                  encoderUsed: 'mediarecorder',
                  resolutionPreset,
                });
                triggerDownload(blobUrl, filename);
              }
              resolve();
            };
            mediaRecorder.stop();
          });
          recorderRef.current = null;
        }
        if (capturedVideoStream) {
          capturedVideoStream.getTracks().forEach((t) => {
            try {
              t.stop();
            } catch {
              // ignore
            }
          });
          capturedVideoStream = null;
        }

        if (playbackRunIdRef.current === runId) {
          setIsPlaying(false);
          setIsExporting(false);
          setExportTheater((prev) => ({ ...prev, active: false }));
          setActiveLineIdx(null);
        }
      }
    },
    [
      aspectRatio,
      beats,
      characters,
      dimensions.height,
      dimensions.width,
      ensurePageImage,
      pageMap,
      pages.length,
      recorderSpec.ext,
      recorderSpec.mimeType,
      stopPlayback,
      timelinePlan.segments,
      timelinePlan.totalDurationSec,
      voiceEngine,
    ]
  );
  runLivePlaybackRef.current = runLivePlaybackOrFallbackRecord;

  // Top Bar Export CTA trigger
  const lastExportNonceRef = useRef(autoExportNonce);
  useEffect(() => {
    if (autoExportNonce > lastExportNonceRef.current) {
      lastExportNonceRef.current = autoExportNonce;
      if (beats.length > 0 && !isExporting) {
        void runFastOrFallbackExport();
      }
    }
  }, [autoExportNonce, beats.length, isExporting, runFastOrFallbackExport]);

  // Keyboard shortcuts (Space = Play/Stop, Left/Right = Prev/Next Scene, S = Subtitles)
  useEffect(() => {
    if (beats.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (isExporting) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (isPlaying) {
          stopPlayback();
        } else {
          void runLivePlaybackOrFallbackRecord(activeBeatIdx, false);
        }
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        stopPlayback();
        const nextIdx = Math.max(0, activeBeatIdx - 1);
        setActiveBeatIdx(nextIdx);
        setPlayheadSec(timelinePlan.segments[nextIdx]?.startSec ?? 0);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        stopPlayback();
        const nextIdx = Math.min(beats.length - 1, activeBeatIdx + 1);
        setActiveBeatIdx(nextIdx);
        setPlayheadSec(timelinePlan.segments[nextIdx]?.startSec ?? 0);
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        setShowSubtitles((v) => !v);
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        setIsMuted((v) => !v);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeBeatIdx,
    beats.length,
    isExporting,
    isPlaying,
    runLivePlaybackOrFallbackRecord,
    stopPlayback,
    timelinePlan.segments,
  ]);

  const handleToggleFullscreen = () => {
    const el = monitorContainerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (el.requestFullscreen) {
      void el.requestFullscreen().catch(() => {});
    }
  };

  const handlePlayLinePreview = async (beatIdx: number, lineIdx: number) => {
    const beat = beats[beatIdx];
    const line = beat?.dialogue[lineIdx];
    if (!beat || !line) return;

    stopPlayback();
    setActiveBeatIdx(beatIdx);
    setActiveLineIdx(lineIdx);
    setPlayerError(null);

    if (previewingLineId === line.id) {
      setPreviewingLineId(null);
      return;
    }

    const profile: CharacterVoiceProfile = characters[line.speaker_name] ?? {
      speakerName: line.speaker_name,
      gender: line.speaker_gender || 'neutral',
      ageBracket: line.speaker_age_bracket || 'middle_aged',
      visualTraits: line.speaker_visual_traits || '',
      detectedTone: line.speaker_gender_tone,
      lineCount: 1,
      color: '#D99B43',
      kokoroVoice: line.speaker_gender === 'female' ? 'af_heart' : 'am_michael',
      neuralVoice:
        line.speaker_gender === 'female'
          ? 'en-US-AvaMultilingualNeural'
          : 'en-US-AndrewMultilingualNeural',
      geminiVoice: line.speaker_gender === 'female' ? 'Kore' : 'Charon',
      stylePrompt: line.speaker_gender_tone || 'Cinematic narration',
      webSpeechVoiceURI: '',
      rate: 1.0,
      pitch: 0,
    };

    setPreviewingLineId(line.id);
    try {
      await audioEngine.speakLine(line.text, profile, voiceEngine, {
        muteSpeakers: isMuted,
        fallbackToWebSpeechOnQuota: true,
        lineDelivery: line.line_delivery,
        lineEmotion: line.line_emotion,
        onQuotaFallback: (retryAfterSec) => {
          onSetTtsQuotaNotice({
            retryAfterSec,
            remainingLines: Math.max(1, cacheSummary.total - cacheSummary.cached),
          });
        },
      });
    } catch (err) {
      setPlayerError(err instanceof Error ? err.message : 'Failed to play voice clip.');
    } finally {
      setPreviewingLineId(null);
    }
  };

  const handleSynthesizeSingleLine = async (line: DialogueLine) => {
    const profile = characters[line.speaker_name];
    if (!profile || !line.text.trim() || voiceEngine === 'webspeech') return;
    setRefreshingLineId(line.id);
    setPlayerError(null);
    try {
      await audioEngine.fetchOrGetClipForEngine(
        line.text,
        profile,
        voiceEngine,
        line.line_delivery,
        line.line_emotion
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to synthesize voice clip.';
      if (audioEngine.getCooldownRemainingSec() > 0) {
        onSetTtsQuotaNotice({
          retryAfterSec: audioEngine.getCooldownRemainingSec(),
          remainingLines: Math.max(1, cacheSummary.total - cacheSummary.cached),
        });
      } else {
        setPlayerError(msg);
      }
    } finally {
      setRefreshingLineId(null);
    }
  };

  // Scene Inspector mutations
  const currentBeat = beats[activeBeatIdx] ?? null;

  const handleReorderPanel = (pageId: string, panelId: string, dir: -1 | 1) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    const idx = page.panels.findIndex((p) => p.id === panelId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= page.panels.length) return;
    const copy = [...page.panels];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    onUpdatePagePanels(
      pageId,
      copy.map((p, i) => ({ ...p, panel_order: i + 1 }))
    );
  };

  const handleDragReorderPanel = (
    pageId: string,
    sourcePanelId: string,
    targetPanelId: string
  ) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    const fromIdx = page.panels.findIndex((p) => p.id === sourcePanelId);
    const toIdx = page.panels.findIndex((p) => p.id === targetPanelId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const copy = [...page.panels];
    const [moved] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, moved);
    onUpdatePagePanels(
      pageId,
      copy.map((p, i) => ({ ...p, panel_order: i + 1 }))
    );
  };

  const handleDeletePanel = (pageId: string, panelId: string) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    const next = page.panels
      .filter((p) => p.id !== panelId)
      .map((p, i) => ({ ...p, panel_order: i + 1 }));
    onUpdatePagePanels(pageId, next);
  };

  const handleUpdateCurrentPanel = (patch: Partial<ComicPanel>) => {
    if (!currentBeat) return;
    const page = pageMap.get(currentBeat.pageId);
    if (!page) return;
    onUpdatePagePanels(
      page.id,
      page.panels.map((p) => (p.id === currentBeat.panelId ? { ...p, ...patch } : p))
    );
  };

  const handleUpdateCurrentDialogue = (lineId: string, patch: Partial<DialogueLine>) => {
    if (!currentBeat) return;
    const page = pageMap.get(currentBeat.pageId);
    if (!page) return;
    onUpdatePagePanels(
      page.id,
      page.panels.map((p) =>
        p.id === currentBeat.panelId
          ? {
              ...p,
              dialogue_sequence: p.dialogue_sequence.map((d) =>
                d.id === lineId ? { ...d, ...patch } : d
              ),
            }
          : p
      )
    );
  };

  const handleMoveDialogueLine = (lineIdx: number, dir: -1 | 1) => {
    if (!currentBeat) return;
    const page = pageMap.get(currentBeat.pageId);
    if (!page) return;
    const target = lineIdx + dir;
    if (target < 0 || target >= currentBeat.dialogue.length) return;
    const nextDialogue = [...currentBeat.dialogue];
    const [moved] = nextDialogue.splice(lineIdx, 1);
    nextDialogue.splice(target, 0, moved);
    onUpdatePagePanels(
      page.id,
      page.panels.map((p) =>
        p.id === currentBeat.panelId ? { ...p, dialogue_sequence: nextDialogue } : p
      )
    );
  };

  const handleAddSilentBeat = () => {
    const targetPage = currentBeat ? pageMap.get(currentBeat.pageId) : pages[pages.length - 1];
    if (!targetPage) return;
    const nextOrder = targetPage.panels.length + 1;
    const newPanel: ComicPanel = {
      id: `${targetPage.id}_beat_${Date.now().toString(36)}`,
      panel_order: nextOrder,
      bounding_box: [40, 40, 960, 960],
      thumbnailUrl: targetPage.imageUrl,
      camera_focus_note: 'Wide establishing beat',
      camera_motion_hint: 'wide_reveal',
      holdDurationSec: 2.5,
      dialogue_sequence: [],
    };
    onUpdatePagePanels(targetPage.id, [...targetPage.panels, newPanel]);
  };

  const handleAddDialogueToCurrent = () => {
    if (!currentBeat) return;
    const page = pageMap.get(currentBeat.pageId);
    if (!page) return;
    const newLine: DialogueLine = {
      id: `line_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      speaker_name: 'Narrator',
      speaker_gender: 'neutral',
      speaker_age_bracket: 'middle_aged',
      speaker_visual_traits: 'Caption',
      speaker_gender_tone: 'Neutral Narrator',
      text: 'Enter dialogue line...',
    };
    onUpdatePagePanels(
      page.id,
      page.panels.map((p) =>
        p.id === currentBeat.panelId
          ? { ...p, dialogue_sequence: [...p.dialogue_sequence, newLine] }
          : p
      )
    );
  };

  const handleDeleteDialogueFromCurrent = (lineId: string) => {
    if (!currentBeat) return;
    const page = pageMap.get(currentBeat.pageId);
    if (!page) return;
    onUpdatePagePanels(
      page.id,
      page.panels.map((p) =>
        p.id === currentBeat.panelId
          ? {
              ...p,
              dialogue_sequence: p.dialogue_sequence.filter((d) => d.id !== lineId),
            }
          : p
      )
    );
  };

  // Optional Foley & SFX Track 3 handlers
  const handlePlaySfxCue = (cue: SfxCue) => {
    void audioEngine.playSfxCue(cue, { muteSpeakers: isMuted });
  };

  const handleAddSfxCue = (pageId: string, panelId: string) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    const targetPanel = page.panels.find((p) => p.id === panelId);
    if (!targetPanel) return;
    const existing = targetPanel.sfx_cues ?? [];
    const defaultCategory: SfxCategory =
      targetPanel.camera_motion_hint === 'action_punch'
        ? existing.some((c) => c.category === 'punch')
          ? 'whoosh'
          : 'punch'
        : existing.some((c) => c.category === 'whoosh')
          ? 'explosion'
          : 'whoosh';
    const preset = SFX_PRESET_MAP[defaultCategory];
    const newCue: SfxCue = {
      id: `sfx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      category: defaultCategory,
      label: preset.label,
      trigger: existing.length === 0 ? 'panel_enter' : 'mid_beat',
      intensity: 0.8,
      durationSec: preset.defaultDurationSec,
    };
    onUpdatePagePanels(
      pageId,
      page.panels.map((p) =>
        p.id === panelId ? { ...p, sfx_cues: [...existing, newCue] } : p
      )
    );
    void audioEngine.playSfxCue(newCue, { muteSpeakers: isMuted });
  };

  const handleUpdateSfxCue = (
    pageId: string,
    panelId: string,
    cueId: string,
    patch: Partial<SfxCue>
  ) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    onUpdatePagePanels(
      pageId,
      page.panels.map((p) =>
        p.id === panelId
          ? {
              ...p,
              sfx_cues: (p.sfx_cues ?? []).map((c) => (c.id === cueId ? { ...c, ...patch } : c)),
            }
          : p
      )
    );
  };

  const handleDeleteSfxCue = (pageId: string, panelId: string, cueId: string) => {
    const page = pageMap.get(pageId);
    if (!page) return;
    onUpdatePagePanels(
      pageId,
      page.panels.map((p) =>
        p.id === panelId
          ? {
              ...p,
              sfx_cues: (p.sfx_cues ?? []).filter((c) => c.id !== cueId),
            }
          : p
      )
    );
  };

  const routeIncomingFiles = useCallback(
    (incoming: File[]) => {
      if (incoming.length === 0) return;
      const pdfArchiveCount = incoming.filter(isPdfOrArchiveFile).length;
      crashLogger.info('studio.routeFiles', `Routing ${incoming.length} file(s)`, {
        mode: multiPdfDropMode,
        pdfArchiveCount,
        existingPages: pages.length,
      });
      if (pages.length === 0 && multiPdfDropMode === 'batch' && (pdfArchiveCount >= 1 || incoming.length > 1)) {
        onSendFilesToBatchFactory(incoming);
        return;
      }
      void onImportFiles(incoming);
    },
    [multiPdfDropMode, onImportFiles, onSendFilesToBatchFactory, pages.length]
  );

  const handleDropFiles = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const extracted = await extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.length > 0) {
      routeIncomingFiles(extracted);
    }
  };

  const handlePickStudioOutputFolder = async () => {
    const dest = await chooseDesignatedOutputFolder(outputDestination.folderName);
    if (dest) {
      onOutputDestinationChange(dest);
    }
  };

  const activeTheater = exportTheater.active ? exportTheater : processingState;
  const exportExtLabel = supportsFastMp4 ? 'MP4' : recorderSpec.ext.toUpperCase();

  // =========================================================================
  // EMPTY WELCOME STATE: Zero-Friction Apple-Style Drop-First Landing
  // =========================================================================
  if (pages.length === 0 && !processingState.active) {
    return (
      <div className="mx-auto max-w-[1120px] px-6 py-14 sm:py-20 space-y-12">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,application/pdf,.pdf,.cbz,.zip,application/zip"
          multiple
          onChange={(e) => {
            if (e.target.files?.length) {
              routeIncomingFiles(Array.from(e.target.files));
              e.target.value = '';
            }
          }}
          className="hidden"
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
          onChange={(e) => {
            if (e.target.files?.length) {
              routeIncomingFiles(Array.from(e.target.files));
              e.target.value = '';
            }
          }}
          className="hidden"
        />

        {/* Hero Headline */}
        <div className="mx-auto max-w-2xl text-center space-y-3">
          <h1 className="font-display text-3xl sm:text-5xl font-semibold tracking-tight text-white text-balance">
            Drop a comic PDF, folder, or batch. Watch it come alive.
          </h1>
          <p className="text-sm sm:text-base text-[#959BA9] leading-relaxed">
            Upload one or multiple comic PDFs, an entire folder, or CBZ/ZIP archives. Link issues into a single epic movie or batch-produce every PDF straight to your designated output folder in 1 click.
          </p>
        </div>

        {/* Auto-Saved Local Draft Recovery Card (jakearchibald/idb-keyval) */}
        {savedDraftSummary && (
          <div className="mx-auto max-w-3xl flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#D99B43]/35 bg-[#151412] px-4 py-3.5">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#D99B43]/30 bg-[#D99B43]/10 text-[#D99B43]">
                <History className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">
                  Resume "{savedDraftSummary.movieTitle}"
                </div>
                <div className="text-[11px] text-[#959BA9] tabular-nums">
                  {savedDraftSummary.pageCount}{' '}
                  {savedDraftSummary.pageCount === 1 ? 'page' : 'pages'} ·{' '}
                  {savedDraftSummary.panelCount}{' '}
                  {savedDraftSummary.panelCount === 1 ? 'scene' : 'scenes'} ·{' '}
                  {savedDraftSummary.speakerCount}{' '}
                  {savedDraftSummary.speakerCount === 1 ? 'voice' : 'voices'} saved locally
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={isRestoringDraft}
                onClick={() => void onResumeSavedDraft()}
                className="flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {isRestoringDraft && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{isRestoringDraft ? 'Restoring...' : 'Resume Project'}</span>
              </button>
              <button
                type="button"
                disabled={isRestoringDraft}
                onClick={onDiscardSavedDraft}
                className="rounded-lg border border-white/[0.12] bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#959BA9] hover:text-white cursor-pointer"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {/* Visible Import Error Alert on Welcome Screen */}
        {importError && (
          <div
            role="alert"
            className="mx-auto max-w-3xl flex items-start justify-between gap-3 rounded-xl border border-red-500/35 bg-red-950/30 px-4 py-3 text-xs text-red-200"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
              <span>{importError}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void crashLogger.downloadDebugLogFile()}
                className="rounded-md border border-red-400/35 bg-red-500/15 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-500/25 cursor-pointer whitespace-nowrap"
              >
                Download Log
              </button>
              <button
                type="button"
                onClick={onClearImportError}
                aria-label="Dismiss error"
                className="rounded p-1 text-red-300/80 hover:bg-red-500/20 hover:text-white cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Single Focal Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDropFiles}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`group mx-auto max-w-3xl rounded-2xl border border-dashed p-10 sm:p-14 text-center transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] ${
            isDragging
              ? 'border-[#D99B43] bg-[#D99B43]/10 scale-[1.01]'
              : 'border-white/[0.16] bg-[#111216] hover:border-white/[0.3] hover:bg-[#14161C]'
          }`}
        >
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05] text-white group-hover:scale-105 transition-transform">
            <Upload className="h-6 w-6" aria-hidden="true" />
          </div>
          <p className="font-display text-lg font-semibold text-white text-balance">
            Drag and drop 1 or multiple PDFs, an entire folder, or CBZ archives
          </p>
          <p className="mt-1.5 text-xs sm:text-sm text-[#8C92A4]">
            Natural chapter ordering · Auto-linking or Batch Factory · 16:9 Cinema & 9:16 Vertical MP4 + SRT
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-white px-5 py-2.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Choose PDFs or Comics</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                folderInputRef.current?.click();
              }}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-white/[0.16] bg-white/[0.04] px-4 py-2.5 text-xs font-medium text-white hover:bg-white/[0.1] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderUp className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
              <span>Upload Folder</span>
            </button>
          </div>
          <div className="mt-4">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenBatchFactory();
              }}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D99B43] hover:text-[#F5CB83] transition-colors duration-150 whitespace-nowrap cursor-pointer"
            >
              <span>Need separate videos per PDF? Open Batch Factory</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Clean Quick Preferences Row */}
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-center gap-x-5 gap-y-3 text-xs text-[#8C92A4]">
          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap shrink-0">Multi-PDF</span>
            <div
              role="group"
              aria-label="Multiple PDF upload behavior"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={multiPdfDropMode === 'link'}
                onClick={() => setMultiPdfDropMode('link')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  multiPdfDropMode === 'link'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Link2 className="h-3 w-3" aria-hidden="true" />
                <span>Link Into 1 Movie</span>
              </button>
              <button
                type="button"
                aria-pressed={multiPdfDropMode === 'batch'}
                onClick={() => setMultiPdfDropMode('batch')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  multiPdfDropMode === 'batch'
                    ? 'bg-[#D99B43]/25 text-[#F2C77D]'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Layers className="h-3 w-3" aria-hidden="true" />
                <span>Batch Separately</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap shrink-0">Output</span>
            <div
              role="group"
              aria-label="Output video aspect ratio"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={aspectRatio === '16:9'}
                onClick={() => onAspectRatioChange('16:9')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  aspectRatio === '16:9' ? 'bg-white/[0.14] text-white' : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                <span>16:9 Cinema</span>
              </button>
              <button
                type="button"
                aria-pressed={aspectRatio === '9:16'}
                onClick={() => onAspectRatioChange('9:16')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  aspectRatio === '9:16' ? 'bg-white/[0.14] text-white' : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                <span>9:16 Vertical</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap shrink-0">Reading Flow</span>
            <div
              role="group"
              aria-label="Comic reading direction"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={readingOrder === 'ltr'}
                onClick={() => onReadingOrderChange('ltr')}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  readingOrder === 'ltr' ? 'bg-white/[0.14] text-white' : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <span>Western</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={readingOrder === 'rtl'}
                onClick={() => onReadingOrderChange('rtl')}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  readingOrder === 'rtl' ? 'bg-white/[0.14] text-white' : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <ArrowLeft className="h-3 w-3" aria-hidden="true" />
                <span>Manga</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap shrink-0">Director AI</span>
            <div
              role="group"
              aria-label="Vision panel detection model"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={visionModel === 'gemini-4-hydrogen'}
                onClick={() => onVisionModelChange('gemini-4-hydrogen')}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  visionModel === 'gemini-4-hydrogen'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Cpu className="h-3 w-3" aria-hidden="true" />
                <span>Gemini 4 Flash</span>
              </button>
              <button
                type="button"
                aria-pressed={visionModel === 'gemini-3.5-flash-lite'}
                onClick={() => onVisionModelChange('gemini-3.5-flash-lite')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  visionModel === 'gemini-3.5-flash-lite'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <span>3.5 Flash Lite</span>
              </button>
            </div>
          </div>

          <div
            className="flex items-center gap-2"
            title="Choose how character dialogue is performed: Cinema Acting directs multi-speaker scenes with genuine emotion; Multilingual HD uses 96kbps neural voices with zero tokens"
          >
            <span className="whitespace-nowrap shrink-0">Voice Acting</span>
            <div
              role="group"
              aria-label="Voice synthesis engine"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={voiceEngine === 'gemini'}
                onClick={() => onVoiceEngineChange('gemini')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  voiceEngine === 'gemini'
                    ? 'bg-[#D99B43]/25 text-[#F2C77D]'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <span>Cinema Acting</span>
              </button>
              <button
                type="button"
                aria-pressed={voiceEngine === 'neural'}
                onClick={() => onVoiceEngineChange('neural')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  voiceEngine === 'neural'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <span>Multilingual HD</span>
              </button>
              <button
                type="button"
                aria-pressed={voiceEngine === 'kokoro'}
                onClick={() => onVoiceEngineChange('kokoro')}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  voiceEngine === 'kokoro'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <span>Kokoro Local</span>
              </button>
            </div>
          </div>

          <div
            className="flex items-center gap-2"
            title="Optional automated Foley & SFX track (off by default for fastest page cutting)"
          >
            <span className="whitespace-nowrap shrink-0">Foley SFX</span>
            <div
              role="group"
              aria-label="Automated Foley sound effects track"
              className="flex items-center rounded-lg border border-white/[0.08] bg-[#111216] p-0.5"
            >
              <button
                type="button"
                aria-pressed={!enableFoleySfx}
                onClick={() => onToggleFoleySfx(false)}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  !enableFoleySfx
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                Off (Fastest)
              </button>
              <button
                type="button"
                aria-pressed={enableFoleySfx}
                onClick={() => onToggleFoleySfx(true)}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                  enableFoleySfx
                    ? 'bg-[#D99B43]/25 text-[#F2C77D]'
                    : 'text-[#8C92A4] hover:text-white'
                }`}
              >
                <Zap className="h-3 w-3" aria-hidden="true" />
                <span>Auto Track 3</span>
              </button>
            </div>
          </div>
        </div>

        {/* Instant 1-Click Sample Issues */}
        <div className="mx-auto max-w-3xl border-t border-white/[0.07] pt-8 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-sm font-semibold text-white">
              Or try a studio sample immediately
            </h2>
            <span className="text-xs text-[#8C92A4]">Auto-cuts scenes & builds voice timeline</span>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {SAMPLE_COMICS.map((sample) => (
              <button
                key={sample.id}
                type="button"
                onClick={() => void onLoadSampleAndProduce(sample)}
                className="group flex items-center gap-4 rounded-xl border border-white/[0.08] bg-[#111216] p-3 text-left hover:border-white/[0.22] hover:bg-[#15171E] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
              >
                <div className="h-20 w-15 shrink-0 overflow-hidden rounded-md border border-white/[0.1] bg-black">
                  {brokenSamples[sample.id] ? (
                    <div className="flex h-full w-full items-center justify-center bg-[#181A22]">
                      <BookOpen className="h-5 w-5 text-[#737887]" aria-hidden="true" />
                    </div>
                  ) : (
                    <img
                      src={sample.imageUrl}
                      alt={sample.title}
                      referrerPolicy="no-referrer"
                      onError={() =>
                        setBrokenSamples((prev) => ({ ...prev, [sample.id]: true }))
                      }
                      className="h-full w-full object-cover group-hover:scale-105 transition-transform duration-300"
                    />
                  )}
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="font-display text-sm font-semibold text-white">
                    {sample.title}
                  </div>
                  <div className="text-xs text-[#8C92A4]">{sample.subtitle}</div>
                  <div className="text-xs font-medium text-[#D99B43] group-hover:underline">
                    Auto-produce motion comic
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // UNIFIED APPLE PRO STUDIO WORKSPACE (Player + Scrubber + Inspector + Timeline)
  // =========================================================================
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDropFiles}
      className="mx-auto max-w-[1440px] px-6 py-5 space-y-5"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,application/pdf,.pdf,.cbz,.zip,application/zip"
        multiple
        onChange={(e) => {
          if (e.target.files?.length) {
            void onImportFiles(e.target.files);
            e.target.value = '';
          }
        }}
        className="hidden"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        onChange={(e) => {
          if (e.target.files?.length) {
            void onImportFiles(Array.from(e.target.files));
            e.target.value = '';
          }
        }}
        className="hidden"
      />

      {/* Live Processing & Fast MP4 Encoding Theater */}
      {activeTheater.active && (
        <ProcessingTheater
          state={activeTheater}
          onCancel={exportTheater.active ? stopPlayback : onCancelProcessing}
        />
      )}

      {/* Inline Failed-Page Recovery Banner with 1-Click Retry All */}
      {failedPages.length > 0 && !activeTheater.active && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-xs text-amber-100"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
            <span className="truncate">
              {failedPages.length === 1
                ? `"${failedPages[0].name}" — ${failedPages[0].errorMessage || 'Scene detection paused'}`
                : `${failedPages.length} pages paused during scene detection and are ready to auto-retry.`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void onRetryAllFailedPages()}
              className="flex items-center gap-1.5 rounded-md bg-amber-400 px-3 py-1 text-xs font-semibold text-[#09090B] hover:bg-amber-300 cursor-pointer"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>
                {failedPages.length === 1
                  ? 'Retry Page'
                  : `Retry All Failed (${failedPages.length})`}
              </span>
            </button>
            {failedPages.length > 1 &&
              failedPages.slice(0, 2).map((fp) => (
                <button
                  key={fp.id}
                  type="button"
                  onClick={() => void onRetryPage(fp.id)}
                  className="flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-100 hover:bg-amber-500/25 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>{fp.name.slice(0, 18)}</span>
                </button>
              ))}
          </div>
        </div>
      )}

      {/* Inline Import Error Banner (if adding bad file to existing project) */}
      {importError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-500/35 bg-red-950/30 px-4 py-2.5 text-xs text-red-200"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
            <span>{importError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void crashLogger.downloadDebugLogFile()}
              className="rounded-md border border-red-400/35 bg-red-500/15 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-500/25 cursor-pointer whitespace-nowrap"
            >
              Download Log
            </button>
            <button
              type="button"
              onClick={onClearImportError}
              aria-label="Dismiss error"
              className="rounded p-1 text-red-300/80 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Quota-Aware Studio Voice Cooldown Banner */}
      {ttsQuotaNotice && !activeTheater.active && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#D99B43]/35 bg-[#D99B43]/10 px-4 py-3 text-xs text-[#F5DFB8]"
        >
          <div className="flex items-start gap-2.5 min-w-0 max-w-2xl">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-[#D99B43]" aria-hidden="true" />
            <div className="space-y-0.5">
              <div className="font-medium text-white">
                {ttsQuotaNotice.retryAfterSec > 0
                  ? `Studio AI voice rate limit paused (${ttsQuotaNotice.remainingLines} line${ttsQuotaNotice.remainingLines === 1 ? '' : 's'} queued · ready in ${ttsQuotaNotice.retryAfterSec}s)`
                  : `Studio AI voice quota window refreshed (${ttsQuotaNotice.remainingLines} line${ttsQuotaNotice.remainingLines === 1 ? '' : 's'} ready to finish)`}
              </div>
              <p className="text-[11px] text-[#D7C4A3]">
                {ttsQuotaNotice.message ||
                  'Cinema Acting voice quota was reached. Switch to 96kbps Multilingual HD voices (zero tokens) for unlimited fast playback and MP4 export.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                onVoiceEngineChange('neural');
                onDismissTtsQuotaNotice();
              }}
              className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer whitespace-nowrap"
            >
              Use Multilingual HD (Zero Tokens)
            </button>
            <button
              type="button"
              onClick={onDismissTtsQuotaNotice}
              aria-label="Dismiss notice"
              className="rounded p-1 text-white/60 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Drag-over feedback banner when adding more pages */}
      {isDragging && (
        <div className="rounded-xl border border-dashed border-[#D99B43] bg-[#D99B43]/10 px-6 py-4 text-center text-xs font-medium text-[#F5CB83]">
          Drop PDF or comic pages anywhere to cut scenes and append them to your timeline
        </div>
      )}

      {/* Upper 2-Column Studio Stage: Cinema Monitor (8 cols) + Scene & Voice Inspector (4 cols) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
        {/* Left/Center: Cinema Monitor, Scrubbable Playhead & Transport */}
        <section className="lg:col-span-8 space-y-3">
          {/* Canvas Monitor */}
          <div
            ref={monitorContainerRef}
            className="relative flex flex-col items-center justify-center rounded-xl border border-white/[0.08] bg-[#050507] p-3.5 min-h-[380px]"
          >
            {beats.length > 0 ? (
              <div className="relative flex items-center justify-center w-full">
                <canvas
                  ref={canvasRef}
                  width={dimensions.width}
                  height={dimensions.height}
                  onClick={() => {
                    if (isExporting) return;
                    if (isPlaying) {
                      stopPlayback();
                    } else {
                      void runLivePlaybackOrFallbackRecord(activeBeatIdx, false);
                    }
                  }}
                  title={isPlaying ? 'Click to stop' : 'Click to play from this scene'}
                  className="rounded-md border border-white/[0.1] bg-black shadow-[0_24px_60px_rgba(0,0,0,0.85)] cursor-pointer"
                  style={
                    aspectRatio === '16:9'
                      ? { width: '100%', maxHeight: '52vh', aspectRatio: '16 / 9' }
                      : { height: '52vh', maxWidth: '100%', aspectRatio: '9 / 16' }
                  }
                />
                <button
                  type="button"
                  onClick={handleToggleFullscreen}
                  aria-label="Toggle cinema fullscreen"
                  className="absolute right-2.5 top-2.5 rounded-md border border-white/[0.12] bg-black/65 p-1.5 text-white/75 hover:bg-black/90 hover:text-white transition-colors cursor-pointer"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                <Loader2 className="h-7 w-7 animate-spin text-[#D99B43]" aria-hidden="true" />
                <p className="text-sm font-medium text-white">Cutting comic scenes & casting voices...</p>
                <p className="text-xs text-[#8C92A4]">
                  Your storyboard and voice timeline will populate automatically as each page completes.
                </p>
              </div>
            )}

            {/* Continuous WYSIWYG Scrubbable Playhead Bar */}
            {beats.length > 0 && timelinePlan.totalDurationSec > 0 && (
              <div className="mt-3 w-full px-1 space-y-1">
                <div className="relative flex items-center">
                  {/* Scene boundary tick markers */}
                  <div className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5">
                    {timelinePlan.segments.map((seg) => {
                      const pct = (seg.startSec / timelinePlan.totalDurationSec) * 100;
                      return (
                        <span
                          key={seg.beat.panelId}
                          style={{ left: `${pct}%` }}
                          className="absolute top-0 bottom-0 w-px bg-white/30"
                        />
                      );
                    })}
                  </div>
                  <input
                    type="range"
                    aria-label="Scrub movie timeline"
                    min={0}
                    max={timelinePlan.totalDurationSec}
                    step={0.05}
                    value={Math.min(playheadSec, timelinePlan.totalDurationSec)}
                    disabled={isExporting}
                    onMouseDown={() => {
                      if (isPlaying) stopPlayback();
                      setIsScrubbing(true);
                    }}
                    onTouchStart={() => {
                      if (isPlaying) stopPlayback();
                      setIsScrubbing(true);
                    }}
                    onMouseUp={() => setIsScrubbing(false)}
                    onTouchEnd={() => setIsScrubbing(false)}
                    onChange={(e) => {
                      void handleScrubToTime(parseFloat(e.target.value));
                    }}
                    className="w-full h-1.5 accent-[#D99B43] cursor-pointer"
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono text-[#7D8394] tabular-nums">
                  <span className="text-white/90">{formatTimecode(playheadSec)}</span>
                  <span className="hidden sm:inline text-[#656B7A]">
                    Space: Play · ←/→: Scenes · S: Subtitles · M: Mute
                  </span>
                  <span>{formatTimecode(timelinePlan.totalDurationSec)}</span>
                </div>
              </div>
            )}
          </div>

          {/* Sleek Apple Pro Transport Bar + Spielberg/Lucas Director Cinema Deck */}
          <div className="rounded-xl border border-white/[0.08] bg-[#111216] divide-y divide-white/[0.06]">
            {/* Row 1: Playback Transport & Core Audio/Overlay Toggles */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
              <div className="flex items-center gap-2">
                {isPlaying || isExporting ? (
                  <button
                    type="button"
                    onClick={stopPlayback}
                    className="flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    <span>{isExporting ? 'Cancel Export' : 'Stop'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void runLivePlaybackOrFallbackRecord(activeBeatIdx, false)}
                    disabled={beats.length === 0}
                    className="flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-35 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    <span>Play</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    stopPlayback();
                    const prev = Math.max(0, activeBeatIdx - 1);
                    setActiveBeatIdx(prev);
                    setPlayheadSec(timelinePlan.segments[prev]?.startSec ?? 0);
                  }}
                  disabled={activeBeatIdx === 0 || isExporting || beats.length === 0}
                  aria-label="Previous scene"
                  className="rounded-lg border border-white/[0.1] bg-white/[0.04] p-2 text-[#E5E7EB] hover:bg-white/[0.1] disabled:opacity-30 cursor-pointer"
                >
                  <SkipBack className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopPlayback();
                    const next = Math.min(beats.length - 1, activeBeatIdx + 1);
                    setActiveBeatIdx(next);
                    setPlayheadSec(timelinePlan.segments[next]?.startSec ?? 0);
                  }}
                  disabled={activeBeatIdx >= beats.length - 1 || isExporting || beats.length === 0}
                  aria-label="Next scene"
                  className="rounded-lg border border-white/[0.1] bg-white/[0.04] p-2 text-[#E5E7EB] hover:bg-white/[0.1] disabled:opacity-30 cursor-pointer"
                >
                  <SkipForward className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setIsMuted((v) => !v)}
                  aria-label={isMuted ? 'Unmute preview audio' : 'Mute preview audio'}
                  title={isMuted ? 'Unmute (M)' : 'Mute preview (M)'}
                  className={`rounded-lg border p-2 transition-colors cursor-pointer ${
                    isMuted
                      ? 'border-red-500/40 bg-red-950/30 text-red-300'
                      : 'border-white/[0.1] bg-white/[0.04] text-[#E5E7EB] hover:bg-white/[0.1]'
                  }`}
                >
                  {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                </button>

                {beats.length > 0 && (
                  <span className="ml-1 hidden md:inline text-xs text-white font-mono tabular-nums">
                    Scene {activeBeatIdx + 1}/{beats.length}
                  </span>
                )}
              </div>

              {/* Inline Audio & Storyboard Toggles */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setShowSubtitles((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    showSubtitles
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Subtitles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Subtitles</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setEnableChoreography((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    enableChoreography
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Motion</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setDimSurroundings((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    dimSurroundings
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Spotlight</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setEnableAmbience((v) => !v)}
                  title="Subtle atmospheric cinema score that automatically ducks under voices"
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    enableAmbience
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Music className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Score</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => onToggleFoleySfx(!enableFoleySfx)}
                  title="Optional automated Foley & SFX layer for action panels on Track 3 (off by default for zero slowdown)"
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    enableFoleySfx
                      ? 'border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#FCD34D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Foley SFX</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setEnableOpeningTitle((v) => !v)}
                  title="Add a 2.2s animated cinema title card at the start of the video"
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                    enableOpeningTitle
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Type className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Title Card</span>
                </button>

                <select
                  aria-label="Camera pan speed"
                  value={transitionSpeed}
                  disabled={isExporting}
                  onChange={(e) => onTransitionSpeedChange(e.target.value as TransitionSpeed)}
                  className="rounded-lg border border-white/[0.09] bg-[#16181F] px-2.5 py-1.5 text-xs font-medium text-[#E5E7EB] cursor-pointer"
                >
                  <option value="fast">Fast Cuts</option>
                  <option value="cinematic">Cinematic Pace</option>
                  <option value="slow">Slow Drama</option>
                </select>
              </div>
            </div>

            {/* Row 2: Blockbuster Cinematography Deck (Dual 16:9 & 9:16 + Director Style + Optics) */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-[#0D0E12]/70 rounded-b-xl">
              {/* Instant Horizontal 16:9 / Vertical 9:16 Switch */}
              <div className="flex items-center gap-1.5">
                <div className="flex items-center rounded-lg border border-white/[0.09] bg-[#15171E] p-0.5">
                  <button
                    type="button"
                    disabled={isExporting}
                    onClick={() => onAspectRatioChange('16:9')}
                    title="16:9 Horizontal Widescreen Cinema (1920×1080)"
                    className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                      aspectRatio === '16:9'
                        ? 'bg-white/[0.15] text-white'
                        : 'text-[#8C92A4] hover:text-white'
                    }`}
                  >
                    <Monitor className="h-3 w-3" aria-hidden="true" />
                    <span>16:9</span>
                  </button>
                  <button
                    type="button"
                    disabled={isExporting}
                    onClick={() => onAspectRatioChange('9:16')}
                    title="9:16 Vertical Mobile Cinema / Reels / Shorts (1080×1920)"
                    className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                      aspectRatio === '9:16'
                        ? 'bg-white/[0.15] text-white'
                        : 'text-[#8C92A4] hover:text-white'
                    }`}
                  >
                    <Smartphone className="h-3 w-3" aria-hidden="true" />
                    <span>9:16</span>
                  </button>
                </div>

                {/* Director Style Preset */}
                <div className="flex items-center gap-1.5 rounded-lg border border-[#D99B43]/35 bg-[#161513] px-2 py-1">
                  <Clapperboard className="h-3.5 w-3.5 text-[#D99B43] shrink-0" aria-hidden="true" />
                  <select
                    aria-label="Director cinematography style"
                    value={directorStyle}
                    disabled={isExporting}
                    onChange={(e) => applyDirectorStyle(e.target.value as DirectorStyle)}
                    title={DIRECTOR_STYLE_PRESETS[directorStyle].tagline}
                    className="bg-transparent text-xs font-medium text-[#F5DFB8] cursor-pointer focus:outline-none"
                  >
                    {Object.values(DIRECTOR_STYLE_PRESETS).map((preset) => (
                      <option key={preset.id} value={preset.id} className="bg-[#111216] text-white">
                        {preset.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Dual-Aspect Reframing, Cinema Look & Anamorphic Optics */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setFramingMode((m) => (m === 'epic_fill' ? 'fit_panel' : 'epic_fill'))}
                  title="Epic Fill intelligently fills 16:9 widescreen OR 9:16 vertical anchored on character eyes; Full Panel shows the entire comic frame edge-to-edge"
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    framingMode === 'epic_fill'
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Crosshair className="h-3 w-3" aria-hidden="true" />
                  <span>{framingMode === 'epic_fill' ? 'Epic Fill' : 'Full Panel'}</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting || aspectRatio === '9:16'}
                  onClick={() => setEnableScopeBars((v) => !v)}
                  title={
                    aspectRatio === '9:16'
                      ? '9:16 Vertical automatically stays full-bleed (2.39:1 Scope bars apply to 16:9 Horizontal)'
                      : '2.39:1 Panavision theatrical widescreen matte bars'
                  }
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-45 ${
                    aspectRatio === '16:9' && enableScopeBars
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <RectangleHorizontal className="h-3 w-3" aria-hidden="true" />
                  <span>{aspectRatio === '9:16' ? 'Full-Bleed' : '2.39:1 Scope'}</span>
                </button>

                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => {
                    const next = !(enableAnamorphicFlare && enableFilmGrain);
                    setEnableAnamorphicFlare(next);
                    setEnableFilmGrain(next);
                  }}
                  title="Spielberg/Lucas anamorphic lens flare streak and subtle 35mm film grain"
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    enableAnamorphicFlare || enableFilmGrain
                      ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                      : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
                  }`}
                >
                  <Sun className="h-3 w-3" aria-hidden="true" />
                  <span>Flare & 35mm</span>
                </button>

                <div className="flex items-center gap-1 rounded-lg border border-white/[0.09] bg-[#16181F] px-2 py-1">
                  <Contrast className="h-3 w-3 text-[#8C92A4] shrink-0" aria-hidden="true" />
                  <select
                    aria-label="Cinema color look"
                    value={cinemaLook}
                    disabled={isExporting}
                    onChange={(e) => setCinemaLook(e.target.value as CinemaLookPreset)}
                    className="bg-transparent text-[11px] font-medium text-[#E5E7EB] cursor-pointer focus:outline-none"
                  >
                    {CINEMA_LOOK_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value} className="bg-[#111216] text-white">
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          </div>

          {playerError && (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
                <span>{playerError}</span>
              </div>
              <button
                type="button"
                onClick={() => void crashLogger.downloadDebugLogFile()}
                className="rounded-md border border-red-400/35 bg-red-500/15 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-500/25 cursor-pointer whitespace-nowrap shrink-0"
              >
                Download Log
              </button>
            </div>
          )}
        </section>

        {/* Right Column (4 cols): Contextual Scene & Voice Inspector + Fast MP4 Export */}
        <aside className="lg:col-span-4 space-y-4">
          {currentBeat ? (
            <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-4 space-y-4">
              {/* Scene Header */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="font-display text-sm font-semibold text-white">
                    Scene {activeBeatIdx + 1} · Page {currentBeat.pageIndex + 1}
                  </h2>
                  <p className="mt-0.5 text-xs text-[#8C92A4] truncate">
                    {currentBeat.cameraFocusNote || currentBeat.pageName}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenFrameEditor(currentBeat.pageId)}
                  className="flex items-center gap-1 rounded-lg border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.1] cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Crop className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Adjust Crop</span>
                </button>
              </div>

              {/* Spielberg / Lucas Camera Choreography, Optical Transition & Dutch Tilt */}
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[#8C92A4]">Camera Angle / Move</span>
                    <select
                      value={currentBeat.cameraMotionHint}
                      onChange={(e) =>
                        handleUpdateCurrentPanel({
                          camera_motion_hint: e.target.value as CameraMotionHint,
                        })
                      }
                      className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                    >
                      {MOTION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[#8C92A4]">Shot Transition</span>
                    <select
                      value={currentBeat.transitionStyle || 'auto'}
                      onChange={(e) =>
                        handleUpdateCurrentPanel({
                          transition_style: e.target.value as TransitionStyle,
                        })
                      }
                      className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                    >
                      {TRANSITION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* Dutch Tilt Horizon Angle */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#8C92A4]">Dutch Tilt Angle</span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-white tabular-nums">
                        {(currentBeat.dutchTiltDeg ?? 0) > 0 ? '+' : ''}
                        {(currentBeat.dutchTiltDeg ?? 0).toFixed(1)}°
                      </span>
                      {currentBeat.dutchTiltDeg !== undefined && currentBeat.dutchTiltDeg !== 0 && (
                        <button
                          type="button"
                          onClick={() => handleUpdateCurrentPanel({ dutch_tilt_deg: 0 })}
                          className="text-[10px] text-[#D99B43] hover:underline cursor-pointer"
                        >
                          Level
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    type="range"
                    aria-label="Dutch tilt horizon angle"
                    min={-8}
                    max={8}
                    step={0.5}
                    value={currentBeat.dutchTiltDeg ?? 0}
                    onChange={(e) =>
                      handleUpdateCurrentPanel({ dutch_tilt_deg: parseFloat(e.target.value) })
                    }
                    className="w-full h-1 accent-[#D99B43] cursor-pointer"
                  />
                </div>

                {/* Click-to-Aim Eye / Face Focal Targeter */}
                {currentBeat.thumbnailUrl && (
                  <div className="space-y-1.5 pt-0.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="flex items-center gap-1 font-medium text-[#8C92A4]">
                        <Crosshair className="h-3 w-3 text-[#D99B43]" aria-hidden="true" />
                        <span>Eye / Face Target (Click to Aim)</span>
                      </span>
                      {currentBeat.focalPoint && (
                        <button
                          type="button"
                          onClick={() => handleUpdateCurrentPanel({ focal_point: undefined })}
                          className="text-[10px] text-[#8C92A4] hover:text-white cursor-pointer"
                        >
                          Reset Auto
                        </button>
                      )}
                    </div>
                    {(() => {
                      const [ymin, xmin, ymax, xmax] = currentBeat.boundingBox;
                      const bw = Math.max(1, xmax - xmin);
                      const bh = Math.max(1, ymax - ymin);
                      const relX = currentBeat.focalPoint
                        ? Math.max(4, Math.min(96, ((currentBeat.focalPoint[1] - xmin) / bw) * 100))
                        : 50;
                      const relY = currentBeat.focalPoint
                        ? Math.max(4, Math.min(96, ((currentBeat.focalPoint[0] - ymin) / bh) * 100))
                        : 36;
                      return (
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label="Click on character eyes or face to set camera zoom focus point"
                          title="Click anywhere on a character's eyes or face to lock Spielberg push-ins & 9:16/16:9 Epic Fill reframing"
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                            const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                            const pageX = Math.round(xmin + nx * bw);
                            const pageY = Math.round(ymin + ny * bh);
                            handleUpdateCurrentPanel({ focal_point: [pageY, pageX] });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleUpdateCurrentPanel({
                                focal_point: [
                                  Math.round(ymin + bh * 0.36),
                                  Math.round(xmin + bw * 0.5),
                                ],
                              });
                            }
                          }}
                          className="relative w-full h-24 overflow-hidden rounded-lg border border-white/[0.12] bg-black cursor-crosshair select-none group"
                        >
                          <img
                            src={currentBeat.thumbnailUrl}
                            alt={`Scene ${activeBeatIdx + 1} eye target preview`}
                            className="h-full w-full object-fill opacity-90 group-hover:opacity-100 transition-opacity"
                            draggable={false}
                          />
                          {/* Glowing Golden Eye Target Crosshair */}
                          <span
                            aria-hidden="true"
                            style={{ left: `${relX}%`, top: `${relY}%` }}
                            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full border-2 border-[#D99B43] bg-[#D99B43]/20 shadow-[0_0_12px_rgba(217,155,67,0.9)]"
                          >
                            <span className="h-1.5 w-1.5 rounded-full bg-white" />
                          </span>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Dialogue & Instant Voice Casting for This Scene */}
              <div className="border-t border-white/[0.07] pt-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-xs font-semibold text-white">
                    Scene Script & Voices
                  </h3>
                  <button
                    type="button"
                    onClick={handleAddDialogueToCurrent}
                    className="flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-[#E5E7EB] hover:bg-white/[0.1] cursor-pointer"
                  >
                    <MessageSquarePlus className="h-3 w-3" aria-hidden="true" />
                    <span>Add Line</span>
                  </button>
                </div>

                {currentBeat.dialogue.length === 0 ? (
                  <div className="space-y-2.5 py-1">
                    <p className="text-xs text-[#8C92A4]">
                      Silent visual beat. Adjust camera hold duration or add a voice line above.
                    </p>
                    <label className="block space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#8C92A4]">Silent Hold Duration</span>
                        <span className="font-mono text-white tabular-nums">
                          {currentBeat.holdDurationSec.toFixed(1)}s
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.8}
                        max={6.0}
                        step={0.2}
                        value={currentBeat.holdDurationSec}
                        onChange={(e) =>
                          handleUpdateCurrentPanel({
                            holdDurationSec: parseFloat(e.target.value),
                          })
                        }
                        className="w-full accent-[#D99B43] cursor-pointer"
                      />
                    </label>
                  </div>
                ) : (
                  <div className="space-y-3 max-h-[280px] overflow-y-auto pr-1">
                    <datalist id="panelreel-cast-list">
                      {castNames.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                    {currentBeat.dialogue.map((line, lIdx) => {
                      const profile = characters[line.speaker_name];
                      const isAuditioning = previewingLineId === line.id;
                      const isRefreshing = refreshingLineId === line.id;
                      const isCached = profile
                        ? audioEngine.hasCachedClip(
                            line.text,
                            profile,
                            line.line_delivery,
                            line.line_emotion
                          )
                        : false;

                      return (
                        <div
                          key={line.id}
                          className="space-y-2 border-b border-white/[0.06] pb-3 last:border-b-0 last:pb-0"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                aria-hidden="true"
                                className="h-2.5 w-2.5 rounded-[2px] shrink-0"
                                style={{ backgroundColor: profile?.color || '#D99B43' }}
                              />
                              <input
                                type="text"
                                list="panelreel-cast-list"
                                value={line.speaker_name}
                                onChange={(e) =>
                                  handleUpdateCurrentDialogue(line.id, {
                                    speaker_name: e.target.value,
                                  })
                                }
                                aria-label="Speaker name"
                                className="w-28 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs font-semibold text-white hover:border-white/[0.12] focus:border-[#D99B43] focus:bg-[#0B0C0F] focus:outline-none"
                              />
                            </div>

                            <div className="flex items-center gap-0.5 shrink-0">
                              {profile && voiceEngine === 'kokoro' && (
                                <select
                                  aria-label={`Kokoro voice actor for ${line.speaker_name}`}
                                  value={profile.kokoroVoice || 'am_michael'}
                                  onChange={(e) => {
                                    const nextVoice = e.target.value as KokoroVoiceName;
                                    onUpdateCharacter(profile.speakerName, {
                                      kokoroVoice: nextVoice,
                                    });
                                  }}
                                  className="rounded border border-white/[0.1] bg-[#0B0C0F] px-1.5 py-0.5 text-[11px] text-[#E5E7EB] cursor-pointer max-w-[116px]"
                                >
                                  {KOKORO_VOICE_OPTIONS.map((v) => (
                                    <option key={v.name} value={v.name}>
                                      {v.shortLabel}
                                    </option>
                                  ))}
                                </select>
                              )}

                              {profile && voiceEngine === 'neural' && (
                                <select
                                  aria-label={`Multilingual HD voice for ${line.speaker_name}`}
                                  value={profile.neuralVoice || 'en-US-AndrewMultilingualNeural'}
                                  onChange={(e) => {
                                    const nextVoice = e.target.value as NeuralVoiceName;
                                    onUpdateCharacter(profile.speakerName, {
                                      neuralVoice: nextVoice,
                                    });
                                  }}
                                  className="rounded border border-white/[0.1] bg-[#0B0C0F] px-1.5 py-0.5 text-[11px] text-[#E5E7EB] cursor-pointer max-w-[116px]"
                                >
                                  {NEURAL_VOICE_OPTIONS.map((v) => (
                                    <option key={v.name} value={v.name}>
                                      {v.shortLabel}
                                    </option>
                                  ))}
                                </select>
                              )}

                              {profile && voiceEngine === 'gemini' && (
                                <select
                                  aria-label={`Voice for ${line.speaker_name}`}
                                  value={profile.geminiVoice}
                                  onChange={(e) => {
                                    const nextVoice = e.target.value as GeminiVoiceName;
                                    onUpdateCharacter(profile.speakerName, {
                                      geminiVoice: nextVoice,
                                    });
                                  }}
                                  className="rounded border border-white/[0.1] bg-[#0B0C0F] px-1.5 py-0.5 text-[11px] text-[#E5E7EB] cursor-pointer"
                                >
                                  {GEMINI_VOICE_OPTIONS.map((v) => (
                                    <option key={v.name} value={v.name}>
                                      {v.label}
                                    </option>
                                  ))}
                                </select>
                              )}

                              {voiceEngine !== 'webspeech' && profile && !isCached && (
                                <button
                                  type="button"
                                  disabled={isRefreshing}
                                  onClick={() => void handleSynthesizeSingleLine(line)}
                                  title="Render studio voice clip for this line"
                                  aria-label={`Synthesize ${line.speaker_name} line`}
                                  className="rounded p-1 text-amber-400 hover:bg-amber-500/15 cursor-pointer disabled:opacity-40"
                                >
                                  {isRefreshing ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3 w-3" />
                                  )}
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => void handlePlayLinePreview(activeBeatIdx, lIdx)}
                                aria-label={`Audition ${line.speaker_name} line`}
                                className={`rounded p-1 transition-colors cursor-pointer ${
                                  isAuditioning
                                    ? 'bg-[#D99B43]/20 text-[#D99B43]'
                                    : 'text-[#959BA9] hover:bg-white/10 hover:text-white'
                                }`}
                              >
                                <Volume2 className="h-3.5 w-3.5" />
                              </button>

                              {currentBeat.dialogue.length > 1 && (
                                <>
                                  <button
                                    type="button"
                                    disabled={lIdx === 0}
                                    onClick={() => handleMoveDialogueLine(lIdx, -1)}
                                    aria-label="Move line up"
                                    className="rounded p-0.5 text-[#7D8394] hover:text-white disabled:opacity-25 cursor-pointer"
                                  >
                                    <ChevronUp className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={lIdx === currentBeat.dialogue.length - 1}
                                    onClick={() => handleMoveDialogueLine(lIdx, 1)}
                                    aria-label="Move line down"
                                    className="rounded p-0.5 text-[#7D8394] hover:text-white disabled:opacity-25 cursor-pointer"
                                  >
                                    <ChevronDown className="h-3 w-3" />
                                  </button>
                                </>
                              )}

                              <button
                                type="button"
                                onClick={() => handleDeleteDialogueFromCurrent(line.id)}
                                aria-label="Delete line"
                                className="rounded p-1 text-[#7D8394] hover:text-red-400 cursor-pointer"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>

                          {/* Reactive Gender & Age Visual Casting Quick Controls */}
                          <div className="flex items-center gap-1.5">
                            <select
                              aria-label={`Gender for ${line.speaker_name}`}
                              value={line.speaker_gender}
                              onChange={(e) =>
                                handleUpdateCurrentDialogue(line.id, {
                                  speaker_gender: e.target.value as SpeakerGender,
                                })
                              }
                              className="rounded border border-white/[0.08] bg-[#0B0C0F] px-1.5 py-0.5 text-[10px] text-[#B4B9C6] cursor-pointer"
                            >
                              <option value="male">Male</option>
                              <option value="female">Female</option>
                              <option value="neutral">Neutral</option>
                            </select>
                            <select
                              aria-label={`Age bracket for ${line.speaker_name}`}
                              value={line.speaker_age_bracket}
                              onChange={(e) =>
                                handleUpdateCurrentDialogue(line.id, {
                                  speaker_age_bracket: e.target.value as SpeakerAgeBracket,
                                })
                              }
                              className="rounded border border-white/[0.08] bg-[#0B0C0F] px-1.5 py-0.5 text-[10px] text-[#B4B9C6] cursor-pointer"
                            >
                              <option value="child">Child</option>
                              <option value="teen">Teen</option>
                              <option value="young_adult">Young Adult</option>
                              <option value="middle_aged">Adult</option>
                              <option value="older">Older</option>
                              <option value="elderly">Elderly</option>
                            </select>
                            {profile && (
                              <span className="ml-auto truncate text-[10px] text-[#7D8394]">
                                {formatAgeBracket(profile.ageBracket)}
                                {voiceEngine !== 'webspeech' ? ` · ${isCached ? 'Ready' : 'Queued'}` : ''}
                              </span>
                            )}
                          </div>

                          {/* Per-Line Intonation & Acting Delivery Controls */}
                          <div className="flex items-center gap-1.5">
                            <select
                              aria-label={`Intonation for ${line.speaker_name}`}
                              value={line.line_emotion || 'auto'}
                              onChange={(e) => {
                                const nextEmotion = e.target.value as LineEmotion;
                                const preset = LINE_EMOTION_OPTIONS.find(
                                  (opt) => opt.value === nextEmotion
                                );
                                handleUpdateCurrentDialogue(line.id, {
                                  line_emotion: nextEmotion,
                                  line_delivery:
                                    nextEmotion === 'auto'
                                      ? line.line_delivery || ''
                                      : preset?.cue || '',
                                });
                              }}
                              className="rounded border border-white/[0.08] bg-[#0B0C0F] px-1.5 py-0.5 text-[10px] text-[#E6BA73] cursor-pointer shrink-0"
                            >
                              {LINE_EMOTION_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              value={line.line_delivery || ''}
                              onChange={(e) =>
                                handleUpdateCurrentDialogue(line.id, {
                                  line_delivery: e.target.value,
                                })
                              }
                              aria-label={`Acting cue for ${line.speaker_name}`}
                              placeholder="Acting cue (e.g. urgent whisper)"
                              className="min-w-0 flex-1 rounded border border-white/[0.08] bg-[#0B0C0F] px-2 py-0.5 text-[10px] text-[#C5CAD6] placeholder:text-[#5F6575] focus:border-[#D99B43] focus:outline-none"
                            />
                          </div>

                          <textarea
                            rows={2}
                            value={line.text}
                            onChange={(e) =>
                              handleUpdateCurrentDialogue(line.id, { text: e.target.value })
                            }
                            aria-label="Dialogue text"
                            className="w-full resize-none rounded-md border border-white/[0.08] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-[#F3F4F6] leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Optional Track 3: Automated Foley & SFX Cue Inspector */}
              {enableFoleySfx && (
                <div className="border-t border-white/[0.07] pt-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Zap className="h-3.5 w-3.5 text-[#F59E0B]" aria-hidden="true" />
                      <h3 className="font-display text-xs font-semibold text-white">
                        Foley & SFX (Track 3)
                      </h3>
                    </div>
                    <button
                      type="button"
                      disabled={isExporting || currentBeat.sfxCues.length >= 2}
                      onClick={() => handleAddSfxCue(currentBeat.pageId, currentBeat.panelId)}
                      className="flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-[#E5E7EB] hover:bg-white/[0.1] disabled:opacity-35 cursor-pointer"
                    >
                      <Zap className="h-3 w-3 text-[#F59E0B]" aria-hidden="true" />
                      <span>Add SFX</span>
                    </button>
                  </div>

                  {currentBeat.sfxCues.length === 0 ? (
                    <p className="text-[11px] text-[#8C92A4]">
                      No action SFX detected on this scene. Click Add SFX to drop a synchronized Foley cue.
                    </p>
                  ) : (
                    <div className="space-y-2.5">
                      {currentBeat.sfxCues.map((cue) => (
                        <div
                          key={cue.id}
                          className="rounded-lg border border-amber-400/20 bg-[#0B0C0F] p-2.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <select
                              aria-label="Foley sound effect preset"
                              value={cue.category}
                              onChange={(e) => {
                                const nextCat = e.target.value as SfxCategory;
                                const preset = SFX_PRESET_MAP[nextCat];
                                const updatedCue: SfxCue = {
                                  ...cue,
                                  category: nextCat,
                                  label: preset.label,
                                  durationSec: preset.defaultDurationSec,
                                };
                                handleUpdateSfxCue(currentBeat.pageId, currentBeat.panelId, cue.id, {
                                  category: nextCat,
                                  label: preset.label,
                                  durationSec: preset.defaultDurationSec,
                                });
                                handlePlaySfxCue(updatedCue);
                              }}
                              className="flex-1 min-w-0 rounded border border-white/[0.1] bg-[#14151A] px-2 py-1 text-xs font-medium text-amber-100 cursor-pointer"
                            >
                              {SFX_PRESETS.map((preset) => (
                                <option key={preset.category} value={preset.category}>
                                  {preset.label}
                                </option>
                              ))}
                            </select>

                            <select
                              aria-label="Foley cue timing"
                              value={cue.trigger}
                              onChange={(e) =>
                                handleUpdateSfxCue(currentBeat.pageId, currentBeat.panelId, cue.id, {
                                  trigger: e.target.value as SfxTriggerTiming,
                                })
                              }
                              className="rounded border border-white/[0.1] bg-[#14151A] px-1.5 py-1 text-[11px] text-[#E5E7EB] cursor-pointer"
                            >
                              <option value="panel_enter">On Enter</option>
                              <option value="mid_beat">Mid-Scene</option>
                              <option value="late_beat">Late Beat</option>
                            </select>

                            <button
                              type="button"
                              onClick={() => handlePlaySfxCue(cue)}
                              aria-label={`Audition ${cue.label}`}
                              className="rounded p-1 text-amber-300 hover:bg-amber-400/20 cursor-pointer"
                            >
                              <Volume2 className="h-3.5 w-3.5" />
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                handleDeleteSfxCue(currentBeat.pageId, currentBeat.panelId, cue.id)
                              }
                              aria-label={`Delete ${cue.label}`}
                              className="rounded p-1 text-[#7D8394] hover:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>

                          <label className="flex items-center gap-2 text-[10px] text-[#8C92A4]">
                            <span className="shrink-0">Level</span>
                            <input
                              type="range"
                              min={0.3}
                              max={1.0}
                              step={0.05}
                              value={cue.intensity}
                              onChange={(e) =>
                                handleUpdateSfxCue(currentBeat.pageId, currentBeat.panelId, cue.id, {
                                  intensity: parseFloat(e.target.value),
                                })
                              }
                              className="flex-1 accent-[#F59E0B] cursor-pointer"
                            />
                            <span className="font-mono text-[#E5E7EB] tabular-nums w-8 text-right">
                              {Math.round(cue.intensity * 100)}%
                            </span>
                          </label>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-5 text-xs text-[#8C92A4]">
              Preparing your first scene inspector...
            </div>
          )}

          {/* Fast Hardware MP4 Export & Project Box */}
          <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-4 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-1.5">
                <span className="font-display font-semibold text-white">Export Motion Comic</span>
                {supportsFastMp4 && (
                  <Zap
                    className="h-3.5 w-3.5 text-[#D99B43]"
                    aria-label="Fast hardware MP4 export ready"
                  />
                )}
              </div>
              <span className="font-mono text-[#8C92A4] tabular-nums">
                {exportDims.width}×{exportDims.height} · .{exportExtLabel.toLowerCase()}
              </span>
            </div>

            <div className="space-y-2.5">
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-[#8C92A4]">Movie Title</span>
                <input
                  type="text"
                  value={movieTitle}
                  onChange={(e) => onMovieTitleChange(e.target.value)}
                  placeholder="e.g. Neon Rain Issue 1"
                  className="w-full rounded-lg border border-white/[0.09] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white placeholder-[#5D6373] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-[#8C92A4]">Resolution</span>
                  <div className="grid grid-cols-2 rounded-lg border border-white/[0.09] bg-[#0B0C0F] p-0.5 text-[11px]">
                    <button
                      type="button"
                      disabled={isExporting}
                      onClick={() => setResolutionPreset('1080p')}
                      className={`rounded-md py-1 font-medium cursor-pointer ${
                        resolutionPreset === '1080p'
                          ? 'bg-white/[0.15] text-white'
                          : 'text-[#8C92A4] hover:text-white'
                      }`}
                    >
                      1080p
                    </button>
                    <button
                      type="button"
                      disabled={isExporting}
                      onClick={() => setResolutionPreset('720p')}
                      className={`rounded-md py-1 font-medium cursor-pointer ${
                        resolutionPreset === '720p'
                          ? 'bg-white/[0.15] text-white'
                          : 'text-[#8C92A4] hover:text-white'
                      }`}
                    >
                      720p
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-[#8C92A4]">Frame Rate</span>
                  <div className="grid grid-cols-2 rounded-lg border border-white/[0.09] bg-[#0B0C0F] p-0.5 text-[11px]">
                    <button
                      type="button"
                      disabled={isExporting}
                      onClick={() => setExportFps(30)}
                      className={`rounded-md py-1 font-medium cursor-pointer tabular-nums ${
                        exportFps === 30
                          ? 'bg-white/[0.15] text-white'
                          : 'text-[#8C92A4] hover:text-white'
                      }`}
                    >
                      30fps
                    </button>
                    <button
                      type="button"
                      disabled={isExporting}
                      onClick={() => setExportFps(60)}
                      className={`rounded-md py-1 font-medium cursor-pointer tabular-nums ${
                        exportFps === 60
                          ? 'bg-white/[0.15] text-white'
                          : 'text-[#8C92A4] hover:text-white'
                      }`}
                    >
                      60fps Silk
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {voiceEngine !== 'webspeech' && cacheSummary.total > 0 && (
              <div className="flex items-center justify-between text-[11px] text-[#8C92A4] tabular-nums">
                <span>
                  {voiceEngine === 'gemini'
                    ? 'Cinema Acting'
                    : voiceEngine === 'neural'
                      ? 'Multilingual HD'
                      : 'Kokoro 8-bit'}{' '}
                  voices ready: {cacheSummary.cached}/{cacheSummary.total}
                </span>
                {cacheSummary.cached < cacheSummary.total && (
                  <button
                    type="button"
                    onClick={() => void onResumeStudioVoices()}
                    disabled={isExporting || processingState.active}
                    className="text-[#D99B43] hover:underline cursor-pointer disabled:opacity-40"
                  >
                    Render remaining
                  </button>
                )}
              </div>
            )}

            {/* Designated Output Folder Selector */}
            <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-[#0B0C10] px-2.5 py-2 text-[11px]">
              <div className="flex items-center gap-1.5 min-w-0 text-[#B4BAC8]">
                {outputDestination.mode === 'native_folder' ? (
                  <FolderCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                ) : (
                  <FolderOutput className="h-3.5 w-3.5 shrink-0 text-[#D99B43]" aria-hidden="true" />
                )}
                <span className="truncate">
                  {outputDestination.mode === 'native_folder'
                    ? `Folder: ${outputDestination.folderName}`
                    : 'Save to Browser Downloads'}
                </span>
              </div>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => void handlePickStudioOutputFolder()}
                className="shrink-0 text-[#D99B43] hover:text-[#F5CB83] font-medium cursor-pointer disabled:opacity-40"
              >
                {outputDestination.mode === 'native_folder' ? 'Change' : 'Set Folder'}
              </button>
            </div>

            <button
              type="button"
              onClick={() => void runFastOrFallbackExport()}
              disabled={isExporting || beats.length === 0 || processingState.active}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-40 transition-colors cursor-pointer"
            >
              {isExporting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Film className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {isExporting
                  ? `Encoding ${exportFps}fps MP4...`
                  : supportsFastMp4
                    ? `Fast Render ${resolutionPreset} · ${exportFps}fps .MP4`
                    : `Render & Download .${exportExtLabel}`}
              </span>
            </button>

            {supportsFastMp4 && !exportResult && (
              <p className="text-[11px] text-[#7D8394]">
                Hardware H.264 + 48kHz AAC + Embedded CC & .SRT · QuickTime, iOS & YouTube ready
              </p>
            )}

            {exportResult && !isExporting && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/25 p-3 space-y-2.5">
                <div className="flex items-center gap-2 text-xs text-emerald-200">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  <span className="font-medium truncate">{exportResult.filename}</span>
                  <span className="ml-auto font-mono text-[11px] text-emerald-300/80 tabular-nums shrink-0">
                    {formatBytes(exportResult.sizeBytes)}
                  </span>
                </div>

                {savedFolderNote && (
                  <div className="flex items-center gap-1.5 text-[11px] text-emerald-300">
                    <FolderCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{savedFolderNote}</span>
                  </div>
                )}

                {/* Built-in Inline MP4 Verification Player */}
                <video
                  src={exportResult.blobUrl}
                  controls
                  playsInline
                  className="w-full max-h-44 rounded-md border border-white/[0.1] bg-black"
                />

                {exportResult.renderElapsedSec && exportResult.renderElapsedSec > 0 && (
                  <p className="font-mono text-[11px] text-emerald-300/80 tabular-nums">
                    {Math.round(exportResult.durationSec)}s film · {exportResult.fps ?? 30}fps in{' '}
                    {exportResult.renderElapsedSec.toFixed(1)}s (
                    {(exportResult.durationSec / exportResult.renderElapsedSec).toFixed(1)}× real-time)
                    {exportResult.hasEmbeddedSubtitles ? ' · CC embedded' : ''}
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <a
                    href={exportResult.blobUrl}
                    download={exportResult.filename}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-900/30 px-3 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-900/50 transition-colors whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Download MP4</span>
                  </a>
                  {exportResult.srtBlobUrl && exportResult.srtFilename && (
                    <a
                      href={exportResult.srtBlobUrl}
                      download={exportResult.srtFilename}
                      className="flex items-center justify-center gap-1.5 rounded-md border border-white/[0.16] bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-white hover:bg-white/[0.14] transition-colors whitespace-nowrap shrink-0"
                    >
                      <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>.SRT</span>
                    </a>
                  )}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5 text-[11px]">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isExporting}
                  className="flex items-center gap-1 text-[#D99B43] hover:text-[#F5CB83] disabled:opacity-40 cursor-pointer font-medium"
                >
                  <Link2 className="h-3 w-3" aria-hidden="true" />
                  <span>Link PDF</span>
                </button>
                <span className="text-white/20">·</span>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  disabled={isExporting}
                  className="flex items-center gap-1 text-[#959BA9] hover:text-white disabled:opacity-40 cursor-pointer"
                >
                  <FolderUp className="h-3 w-3" aria-hidden="true" />
                  <span>Add Folder</span>
                </button>
              </div>
              <button
                type="button"
                onClick={onClearProject}
                disabled={isExporting}
                className="flex items-center gap-1 text-[#959BA9] hover:text-white disabled:opacity-40 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>New Project</span>
              </button>
            </div>
          </div>
        </aside>
      </div>

      {/* Bottom Full-Width Dock: Visual Scene Storyboard + Multi-Track Voice Timeline */}
      {beats.length > 0 && (
        <StoryboardTimeline
          beats={beats}
          timelinePlan={timelinePlan}
          characters={characters}
          activeBeatIdx={activeBeatIdx}
          activeLineIdx={activeLineIdx}
          playheadSec={playheadSec}
          isPlaying={isPlaying}
          isExporting={isExporting}
          voiceEngine={voiceEngine}
          synthesizingLineId={synthesizingLineId}
          onSelectBeat={(bIdx, lIdx) => {
            stopPlayback();
            setActiveBeatIdx(bIdx);
            setActiveLineIdx(lIdx ?? null);
            setPlayheadSec(timelinePlan.segments[bIdx]?.startSec ?? 0);
          }}
          onSeekTime={(sec) => {
            stopPlayback();
            void handleScrubToTime(sec);
          }}
          onPlayLinePreview={(bIdx, lIdx) => void handlePlayLinePreview(bIdx, lIdx)}
          onReorderPanel={handleReorderPanel}
          onDragReorderPanel={handleDragReorderPanel}
          onDeletePanel={handleDeletePanel}
          onOpenFrameEditor={onOpenFrameEditor}
          onAddMorePagesClick={() => fileInputRef.current?.click()}
          onAddSilentBeat={handleAddSilentBeat}
          enableFoleySfx={enableFoleySfx}
          onPlaySfxCue={handlePlaySfxCue}
          onAddSfxCue={handleAddSfxCue}
          onDeleteSfxCue={handleDeleteSfxCue}
        />
      )}
    </div>
  );
};
