/**
 * @fileoverview Root PanelReel application orchestrator (`App`).
 *
 * Owns top-level studio state (pages, panels, character cast, active {@link StudioStage},
 * draft recovery, batch queue, and comic library catalog). Coordinates Vision analysis calls
 * (`/api/analyze-page`), debounced IndexedDB auto-saves (`projectStorage`), and comic library
 * persistence (`comicLibrary` via `libraryItemsRef` to avoid effect feedback loops).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AspectRatio,
  BatchPdfJob,
  BoundingBox,
  CameraMotionHint,
  CharacterVoiceProfile,
  ComicPage,
  ComicPanel,
  FocalPoint,
  LineEmotion,
  ProcessingOverlayState,
  ReadingOrder,
  SfxCategory,
  SfxCue,
  SfxTriggerTiming,
  SpeakerAgeBracket,
  SpeakerGender,
  StudioStage,
  TransitionSpeed,
  TransitionStyle,
  TtsQuotaNotice,
  VisionModel,
  VoiceEngine,
} from './types/comic';
import {
  convertImageFileToPage,
  convertPdfFileToPages,
  convertUrlToPage,
  prepareImageForVisionApi,
  renderCroppedPanelThumbnails,
  type SampleComicSpec,
} from './utils/pdfConverter';
import { convertComicArchiveToPages } from './utils/cbzConverter';
import {
  clearProjectDraft,
  getProjectDraftSummary,
  loadProjectDraft,
  saveProjectDraft,
  type ProjectDraftSummary,
} from './utils/projectStorage';
import {
  deriveCleanMovieTitle,
  filterAndSortComicFiles,
  groupFolderFilesIntoComicJobs,
  isPdfOrArchiveFile,
  isSupportedComicFile,
  type OutputFolderDestination,
} from './utils/folderExport';
import {
  mergeSpeakerInPages,
  recastAllCharacters,
  resolveCharacterProfile,
  syncCharacterCast,
} from './utils/voiceCasting';
import { estimateMotionComicDurationSec, releaseCanvasCaches } from './utils/canvasCamera';
import { audioEngine } from './utils/audioEngine';
import { crashLogger } from './utils/crashLogger';
import { inferFoleyCuesForPanel, SFX_PRESET_MAP } from './utils/foleyEngine';
import { TopBar } from './components/TopBar';
import { WorkspaceToolbar } from './components/WorkspaceToolbar';
import { UnifiedStudioStage } from './components/UnifiedStudioStage';
import { BatchFactoryStage } from './components/BatchFactoryStage';
import { PagesStage } from './components/PagesStage';
import { PanelEditorStage } from './components/PanelEditorStage';
import { VoicesStage } from './components/VoicesStage';
import { LibraryStage } from './components/LibraryStage';
import {
  buildLibraryEntryId,
  inferLibrarySourceType,
  loadComicFromLibrary,
  loadComicLibraryIndex,
  removeComicFromLibrary,
  renameComicInLibrary,
  syncLibraryManifestToServer,
  upsertComicInLibrary,
  type LibraryComicSummary,
} from './utils/comicLibrary';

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
  model?: string;
  usedFallbackModel?: boolean;
  page_summary?: string;
  panels?: AnalyzeApiPanel[];
  error?: string;
  quotaExceeded?: boolean;
  transientUnavailable?: boolean;
  retryAfterSec?: number;
  dailyQuotaExhausted?: boolean;
}

interface ContinuityHint {
  speakerName: string;
  gender: SpeakerGender;
  ageBracket: SpeakerAgeBracket;
  visualTraits: string;
}

const IDLE_PROCESSING: ProcessingOverlayState = {
  active: false,
  phase: 'pdf',
  title: '',
  detail: '',
  completed: 0,
  total: 0,
  elapsedSec: 0,
  etaSec: null,
};

export function App() {
  const [activeStage, setActiveStage] = useState<StudioStage>('studio');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('16:9');
  const [readingOrder, setReadingOrder] = useState<ReadingOrder>('ltr');
  const [visionModel, setVisionModel] = useState<VisionModel>('gemini-4-hydrogen');
  const [voiceEngine, setVoiceEngine] = useState<VoiceEngine>('gemini');
  const [transitionSpeed, setTransitionSpeed] = useState<TransitionSpeed>('cinematic');
  const [enableFoleySfx, setEnableFoleySfx] = useState(false);

  const [pages, setPages] = useState<ComicPage[]>([]);
  const [movieTitle, setMovieTitle] = useState<string>('');
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [characters, setCharacters] = useState<Record<string, CharacterVoiceProfile>>({});
  const [browserVoices, setBrowserVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [isBatchAnalyzing, setIsBatchAnalyzing] = useState(false);
  const [autoExportNonce, setAutoExportNonce] = useState(0);
  const [processingState, setProcessingState] = useState<ProcessingOverlayState>(IDLE_PROCESSING);
  const [synthesizingLineId, setSynthesizingLineId] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [ttsQuotaNotice, setTtsQuotaNotice] = useState<TtsQuotaNotice | null>(null);
  const [savedDraftSummary, setSavedDraftSummary] = useState<ProjectDraftSummary | null>(null);
  const [isRestoringDraft, setIsRestoringDraft] = useState(false);

  // Batch Factory & Designated Output Folder state
  const [batchJobs, setBatchJobs] = useState<BatchPdfJob[]>([]);
  const [outputDestination, setOutputDestination] = useState<OutputFolderDestination>({
    mode: 'zip_folder',
    folderName: 'PanelReel-Exports',
  });

  // Persistent Comic Library catalog state
  const [libraryItems, setLibraryItems] = useState<LibraryComicSummary[]>([]);
  const [isLibraryLoading, setIsLibraryLoading] = useState(true);
  const [openingLibraryId, setOpeningLibraryId] = useState<string | null>(null);
  const activeLibraryEntryIdRef = useRef<string | null>(null);

  const batchCancelRef = useRef(false);
  const libraryItemsRef = useRef(libraryItems);
  libraryItemsRef.current = libraryItems;
  const charactersRef = useRef(characters);
  charactersRef.current = characters;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const browserVoicesRef = useRef(browserVoices);
  browserVoicesRef.current = browserVoices;
  const cropDebounceRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (cropDebounceRef.current) {
        window.clearTimeout(cropDebounceRef.current);
      }
    };
  }, []);

  // Live 1-second countdown ticker whenever Free Tier TTS rate-limit notice is visible
  useEffect(() => {
    if (!ttsQuotaNotice || ttsQuotaNotice.retryAfterSec <= 0) return;
    const timer = window.setInterval(() => {
      setTtsQuotaNotice((prev) => {
        if (!prev) return null;
        if (prev.retryAfterSec <= 1) {
          return { ...prev, retryAfterSec: 0 };
        }
        return { ...prev, retryAfterSec: prev.retryAfterSec - 1 };
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [Boolean(ttsQuotaNotice && ttsQuotaNotice.retryAfterSec > 0)]);

  // Load browser Web Speech API voices
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const loadVoices = () => {
      const list = window.speechSynthesis.getVoices();
      if (list.length > 0) {
        setBrowserVoices(list);
      }
    };
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  // Keep audioEngine synced with active voice engine ('neural' | 'gemini' | 'webspeech')
  useEffect(() => {
    audioEngine.setActiveEngine(voiceEngine);
  }, [voiceEngine]);

  // Automatically keep multi-voice cast synchronized whenever pages, panels, or dialogue change
  useEffect(() => {
    setCharacters((prev) => syncCharacterCast(pages, prev, browserVoices));
  }, [pages, browserVoices]);

  // Check IndexedDB on boot for an auto-saved comic project draft & persistent library catalog
  useEffect(() => {
    let active = true;
    void getProjectDraftSummary().then((summary) => {
      if (active) setSavedDraftSummary(summary);
    });
    void loadComicLibraryIndex()
      .then((items) => {
        if (!active) return;
        setLibraryItems(items);
        syncLibraryManifestToServer(items);
      })
      .finally(() => {
        if (active) setIsLibraryLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Hydrate previously synthesized Studio AI voices from IndexedDB (<5ms local cache hit)
  useEffect(() => {
    if (pages.length === 0 || Object.keys(characters).length === 0) return;
    void audioEngine.hydrateFromPersistentCache(pages, characters);
  }, [pages, characters]);

  // Debounced IndexedDB project auto-save so refreshing never loses multi-page edits
  useEffect(() => {
    if (pages.length === 0 || isBatchAnalyzing) return;
    const timer = window.setTimeout(() => {
      void saveProjectDraft({
        movieTitle,
        aspectRatio,
        readingOrder,
        visionModel,
        transitionSpeed,
        voiceEngine,
        enableFoleySfx,
        pages,
        characters,
      });
      if (activeLibraryEntryIdRef.current) {
        const entryId = activeLibraryEntryIdRef.current;
        const existing = libraryItemsRef.current.find((item) => item.id === entryId);
        if (existing) {
          void upsertComicInLibrary({
            id: entryId,
            title: movieTitle.trim() || existing.title,
            sourceType: existing.sourceType,
            sourceNames: existing.sourceNames,
            totalSizeBytes: existing.totalSizeBytes,
            readingOrder,
            pages,
            characters,
          }).then(setLibraryItems);
        }
      }
    }, 1100);
    return () => window.clearTimeout(timer);
  }, [
    aspectRatio,
    characters,
    enableFoleySfx,
    isBatchAnalyzing,
    movieTitle,
    pages,
    readingOrder,
    transitionSpeed,
    visionModel,
    voiceEngine,
  ]);

  const handleResumeSavedDraft = useCallback(async () => {
    setIsRestoringDraft(true);
    try {
      const restored = await loadProjectDraft();
      if (!restored) {
        setSavedDraftSummary(null);
        return;
      }
      pagesRef.current.forEach((p) => {
        if (p.imageUrl.startsWith('blob:')) {
          URL.revokeObjectURL(p.imageUrl);
        }
      });
      setMovieTitle(restored.movieTitle);
      setAspectRatio(restored.aspectRatio);
      setReadingOrder(restored.readingOrder);
      setVisionModel(restored.visionModel);
      setTransitionSpeed(restored.transitionSpeed);
      setVoiceEngine(restored.voiceEngine || 'gemini');
      // Strip legacy automatic WSOLA pitch/rate offsets from older saved drafts and ensure kokoroVoice + neuralVoice cast
      const cleanedCharacters: Record<string, CharacterVoiceProfile> = {};
      for (const [key, char] of Object.entries(restored.characters)) {
        cleanedCharacters[key] = char.manualVoiceOverride
          ? char
          : { ...char, rate: 1.0, pitch: 0 };
      }
      const upgradedCharacters = syncCharacterCast(
        restored.pages,
        cleanedCharacters,
        browserVoicesRef.current
      );
      setPages(restored.pages);
      setCharacters(upgradedCharacters);
      const hasSavedSfx =
        restored.enableFoleySfx ||
        restored.pages.some((pg) => pg.panels.some((pl) => pl.sfx_cues && pl.sfx_cues.length > 0));
      setEnableFoleySfx(hasSavedSfx);
      setSelectedPageId(restored.pages[0]?.id ?? null);
      setSavedDraftSummary(null);
      setActiveStage('studio');
      void audioEngine.hydrateFromPersistentCache(restored.pages, upgradedCharacters);
    } finally {
      setIsRestoringDraft(false);
    }
  }, []);

  const handleDiscardSavedDraft = useCallback(() => {
    setSavedDraftSummary(null);
    void clearProjectDraft();
  }, []);

  const handleSelectStage = useCallback((stage: StudioStage) => {
    audioEngine.stop();
    setActiveStage(stage);
  }, []);

  const handleClearProject = useCallback(() => {
    batchCancelRef.current = true;
    audioEngine.stop();
    pagesRef.current.forEach((p) => {
      if (p.imageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(p.imageUrl);
      }
    });
    releaseCanvasCaches();
    setPages([]);
    setCharacters({});
    setSelectedPageId(null);
    setMovieTitle('');
    setSynthesizingLineId(null);
    setImportError(null);
    setTtsQuotaNotice(null);
    setSavedDraftSummary(null);
    setIsBatchAnalyzing(false);
    setProcessingState(IDLE_PROCESSING);
    setActiveStage('studio');
    activeLibraryEntryIdRef.current = null;
    void clearProjectDraft();
  }, []);

  const handleRemovePage = useCallback((pageId: string) => {
    setPages((prev) => {
      const removed = prev.find((p) => p.id === pageId);
      if (removed?.imageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(removed.imageUrl);
      }
      return prev.filter((p) => p.id !== pageId);
    });
    setSelectedPageId((prev) => (prev === pageId ? null : prev));
  }, []);

  const handleMovePage = useCallback((index: number, direction: -1 | 1) => {
    setPages((prev) => {
      const target = index + direction;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      copy.splice(target, 0, moved);
      return copy;
    });
  }, []);

  /**
   * Updates a page's panels and smoothly refreshes cropped scene thumbnails when crops change.
   */
  const handleUpdatePagePanels = useCallback((pageId: string, panels: ComicPanel[]) => {
    setPages((prev) =>
      prev.map((p) =>
        p.id === pageId
          ? {
              ...p,
              panels,
              status: panels.length > 0 ? 'done' : p.status,
            }
          : p
      )
    );

    // Debounce thumbnail re-cropping so dragging bounding box handles stays 60fps
    if (cropDebounceRef.current) {
      window.clearTimeout(cropDebounceRef.current);
    }
    cropDebounceRef.current = window.setTimeout(() => {
      const targetPage = pagesRef.current.find((p) => p.id === pageId);
      if (!targetPage || targetPage.panels.length === 0) return;
      void renderCroppedPanelThumbnails(
        targetPage.imageUrl,
        targetPage.panels.map((pl) => pl.bounding_box)
      ).then((thumbs) => {
        setPages((prev) =>
          prev.map((p) => {
            if (p.id !== pageId) return p;
            return {
              ...p,
              panels: p.panels.map((pl, idx) => ({
                ...pl,
                thumbnailUrl: thumbs[idx] || pl.thumbnailUrl,
              })),
            };
          })
        );
      });
    }, 260);
  }, []);

  /**
   * Analyzes a single page via Gemini Vision, physically crops every panel into a storyboard
   * thumbnail, and returns both the mapped panels and updated cross-page character continuity hints.
   */
  const analyzeSinglePage = useCallback(
    async (
      page: ComicPage,
      knownCharacters: ContinuityHint[],
      overrideOrder?: ReadingOrder
    ): Promise<{
      panels: ComicPanel[];
      continuity: ContinuityHint[];
      quotaExceeded?: boolean;
      transientUnavailable?: boolean;
      retryAfterSec?: number;
      dailyQuotaExhausted?: boolean;
      errorMessage?: string;
    }> => {
      setPages((prev) =>
        prev.map((p) =>
          p.id === page.id ? { ...p, status: 'analyzing', errorMessage: undefined } : p
        )
      );

      try {
        const { imageBase64, mimeType } = await prepareImageForVisionApi(page.imageUrl);
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 90_000);
        let res: Response;
        try {
          res = await fetch('/api/analyze-page', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              imageBase64,
              mimeType,
              readingOrder: overrideOrder ?? readingOrder,
              model: visionModel,
              knownCharacters,
              enableFoleySfx,
            }),
          });
        } finally {
          window.clearTimeout(timeoutId);
        }

        const data = (await res.json().catch(() => ({}))) as AnalyzeApiResponse;
        if (res.status === 429 || data.quotaExceeded) {
          const message =
            data.error ||
            'Gemini Free Tier vision quota reached. Select a billing-enabled API key in Settings > Secrets.';
          setPages((prev) =>
            prev.map((p) =>
              p.id === page.id ? { ...p, status: 'error', errorMessage: message } : p
            )
          );
          return {
            panels: [],
            continuity: knownCharacters,
            quotaExceeded: true,
            retryAfterSec: data.retryAfterSec ?? 45,
            dailyQuotaExhausted: Boolean(data.dailyQuotaExhausted),
            errorMessage: message,
          };
        }

        if (
          res.status === 503 ||
          res.status === 502 ||
          res.status === 504 ||
          data.transientUnavailable
        ) {
          const message =
            data.error ||
            'Gemini Vision is experiencing a brief high-demand spike. Retrying automatically...';
          setPages((prev) =>
            prev.map((p) =>
              p.id === page.id ? { ...p, status: 'error', errorMessage: message } : p
            )
          );
          return {
            panels: [],
            continuity: knownCharacters,
            transientUnavailable: true,
            retryAfterSec: data.retryAfterSec ?? 6,
            errorMessage: message,
          };
        }

        if (!res.ok || !data.panels) {
          throw new Error(data.error || `Panel analysis failed (${res.status}).`);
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
                    typeof c.intensity === 'number'
                      ? Math.max(0.3, Math.min(1, c.intensity))
                      : 0.78,
                  durationSec:
                    typeof c.duration_sec === 'number'
                      ? Math.max(0.3, Math.min(2.6, c.duration_sec))
                      : SFX_PRESET_MAP[c.category]?.defaultDurationSec ?? 1.0,
                }))
              : enableFoleySfx
                ? []
                : undefined,
        }));

        setPages((prev) =>
          prev.map((p) =>
            p.id === page.id
              ? {
                  ...p,
                  status: 'done',
                  pageSummary: data.page_summary || '',
                  errorMessage: undefined,
                  panels: mappedPanels,
                }
              : p
          )
        );

        const merged = new Map<string, ContinuityHint>();
        knownCharacters.forEach((c) => merged.set(c.speakerName, c));
        for (const panel of mappedPanels) {
          for (const line of panel.dialogue_sequence) {
            const existingHint = merged.get(line.speaker_name);
            if (!existingHint) {
              merged.set(line.speaker_name, {
                speakerName: line.speaker_name,
                gender: line.speaker_gender,
                ageBracket: line.speaker_age_bracket,
                visualTraits: line.speaker_visual_traits,
              });
            } else if (!existingHint.visualTraits && line.speaker_visual_traits) {
              merged.set(line.speaker_name, {
                ...existingHint,
                visualTraits: line.speaker_visual_traits,
              });
            }
          }
        }
        return { panels: mappedPanels, continuity: Array.from(merged.values()) };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to analyze comic page.';
        setPages((prev) =>
          prev.map((p) =>
            p.id === page.id ? { ...p, status: 'error', errorMessage: message } : p
          )
        );
        return { panels: [], continuity: knownCharacters, errorMessage: message };
      }
    },
    [enableFoleySfx, readingOrder, visionModel]
  );

  /**
   * Optional Foley & SFX toggle: OFF by default for zero overhead.
   * Turning ON after pages are already cut instantly infers synchronized Foley cues
   * for action panels locally (0ms, zero extra API calls).
   */
  const handleToggleFoleySfx = useCallback((next: boolean) => {
    setEnableFoleySfx(next);
    if (next) {
      setPages((prev) => {
        let changed = false;
        const updated = prev.map((pg) => {
          if (pg.panels.length === 0) return pg;
          let pageChanged = false;
          const nextPanels = pg.panels.map((pl) => {
            if (pl.sfx_cues !== undefined) return pl;
            pageChanged = true;
            changed = true;
            return {
              ...pl,
              sfx_cues: inferFoleyCuesForPanel(pl),
            };
          });
          return pageChanged ? { ...pg, panels: nextPanels } : pg;
        });
        return changed ? updated : prev;
      });
    }
  }, []);

  const buildCurrentContinuityHints = useCallback((): ContinuityHint[] => {
    return Object.values(charactersRef.current).map((c) => ({
      speakerName: c.speakerName,
      gender: c.gender,
      ageBracket: c.ageBracket,
      visualTraits: c.visualTraits,
    }));
  }, []);

  /**
   * Quota-respectful automatic production:
   * 1. Cuts every panel into visual storyboard scenes with cross-page character continuity
   *    and automatic Vision model failover + graceful cooldown handling
   * 2. Synthesizes voices at paced concurrency (2×) with dual-model failover and graceful 429 recovery
   */
  const autoDirectAndVoicePages = useCallback(
    async (targetPages: ComicPage[], overrideOrder?: ReadingOrder) => {
      if (targetPages.length === 0) return;
      setIsBatchAnalyzing(true);
      batchCancelRef.current = false;

      const visionStart = performance.now();
      let continuity = buildCurrentContinuityHints();
      const analyzedPagesSnapshot: ComicPage[] = [];

      try {
        // Phase A: Cut scenes & read dialogue page-by-page with continuity & quota safety
        for (let i = 0; i < targetPages.length; i++) {
          if (batchCancelRef.current) break;
          const page = targetPages[i];

          let pageResolved = false;
          let rpmRetries = 0;
          let overloadRetries = 0;

          while (!pageResolved && !batchCancelRef.current) {
            const elapsedSec = (performance.now() - visionStart) / 1000;
            const avgPerPage = i > 0 ? elapsedSec / i : 4.8;
            const remainingPages = targetPages.length - i;

            setProcessingState({
              active: true,
              phase: 'vision',
              title: `Cutting Scenes & Casting Voices (${i + 1} of ${targetPages.length})`,
              detail: `Reading "${page.name}" — slicing panels, tracing speech bubbles, and matching voices...`,
              completed: i,
              total: targetPages.length,
              elapsedSec,
              etaSec: Math.max(2, Math.round(avgPerPage * remainingPages + 2)),
              speedNote: 'Dual-model Vision failover',
              previewImageUrl: page.imageUrl,
              canCancel: true,
            });

            const result = await analyzeSinglePage(page, continuity, overrideOrder);
            continuity = result.continuity;

            // Automatic client-side recovery for transient 503 high-demand spikes
            if (result.transientUnavailable) {
              if (overloadRetries < 3) {
                overloadRetries += 1;
                const waitSec = Math.min(18, Math.max(4, result.retryAfterSec ?? 6) + overloadRetries * 3);
                for (let rem = waitSec; rem > 0; rem--) {
                  if (batchCancelRef.current) break;
                  setProcessingState({
                    active: true,
                    phase: 'vision',
                    title: `AI Vision High Demand — Auto-Retrying in ${rem}s (${i + 1} of ${targetPages.length})`,
                    detail: `Temporary model spike on "${page.name}" — auto-retrying (attempt ${overloadRetries + 1} of 4) with dual-model failover...`,
                    completed: i,
                    total: targetPages.length,
                    elapsedSec: (performance.now() - visionStart) / 1000,
                    etaSec: rem + Math.max(2, (targetPages.length - i) * 4),
                    speedNote: '503 Auto-Recovery Active',
                    previewImageUrl: page.imageUrl,
                    canCancel: true,
                  });
                  await new Promise((r) => setTimeout(r, 1000));
                }
                continue;
              }
              pageResolved = true;
              break;
            }

            if (result.quotaExceeded) {
              const waitSec = result.retryAfterSec ?? 45;
              if (!result.dailyQuotaExhausted && waitSec <= 75 && rpmRetries < 2) {
                rpmRetries += 1;
                for (let rem = waitSec + 1; rem > 0; rem--) {
                  if (batchCancelRef.current) break;
                  setProcessingState({
                    active: true,
                    phase: 'vision',
                    title: `Vision Rate Cooldown — Resuming in ${rem}s (${i + 1} of ${targetPages.length})`,
                    detail: `Waiting cleanly for the Free Tier per-minute quota window before reading "${page.name}"...`,
                    completed: i,
                    total: targetPages.length,
                    elapsedSec: (performance.now() - visionStart) / 1000,
                    etaSec: rem + Math.max(2, (targetPages.length - i) * 4),
                    speedNote: 'Auto-resumes cleanly',
                    previewImageUrl: page.imageUrl,
                    canCancel: true,
                  });
                  await new Promise((r) => setTimeout(r, 1000));
                }
                continue;
              }

              // Daily quota exhausted across all vision models: stop hammering remaining pages immediately
              setImportError(
                result.errorMessage ||
                  'Gemini Free Tier daily vision quota reached. Select a billing-enabled API key in Settings > Secrets to continue.'
              );
              batchCancelRef.current = true;
              pageResolved = true;
              break;
            }

            pageResolved = true;
            if (result.panels.length > 0) {
              const donePage: ComicPage = { ...page, panels: result.panels, status: 'done' };
              analyzedPagesSnapshot.push(donePage);

              const snapshotById = new Map(analyzedPagesSnapshot.map((ap) => [ap.id, ap]));
              const allLatestPages = pagesRef.current.map((p) => snapshotById.get(p.id) ?? p);
              for (const ap of analyzedPagesSnapshot) {
                if (!pagesRef.current.some((p) => p.id === ap.id)) {
                  allLatestPages.push(ap);
                }
              }
              const rollingCast = syncCharacterCast(
                allLatestPages,
                charactersRef.current,
                browserVoicesRef.current
              );
              setCharacters(rollingCast);
              charactersRef.current = rollingCast;
            }
          }
        }

        if (batchCancelRef.current || analyzedPagesSnapshot.length === 0) {
          return;
        }

        // Phase B: Expressive Voice Synthesis (Kokoro-82M Studio Actors, Edge Fast, or Gemini Acting + HD harmonization)
        if (voiceEngine === 'kokoro' || voiceEngine === 'neural' || voiceEngine === 'gemini') {
          const freshCast = charactersRef.current;
          const allItems = analyzedPagesSnapshot.flatMap((pg) =>
            pg.panels.flatMap((panel) =>
              panel.dialogue_sequence
                .map((line) => ({
                  line,
                  profile: resolveCharacterProfile(freshCast, line.speaker_name),
                }))
                .filter(
                  (entry): entry is { line: (typeof panel.dialogue_sequence)[number]; profile: CharacterVoiceProfile } =>
                    Boolean(entry.profile && entry.line.text.trim())
                )
                .map(({ line, profile }) => ({
                  lineId: line.id,
                  text: line.text,
                  profile,
                  lineDelivery: line.line_delivery,
                  lineEmotion: line.line_emotion,
                  thumb: panel.thumbnailUrl || pg.imageUrl,
                }))
            )
          );

          const uncachedItems = allItems.filter(
            (item) =>
              !audioEngine.hasCachedClip(
                item.text,
                item.profile,
                item.lineDelivery,
                item.lineEmotion,
                voiceEngine
              )
          );

          if (uncachedItems.length > 0) {
            const ttsStart = performance.now();
            const isKokoro = voiceEngine === 'kokoro';
            const isNeural = voiceEngine === 'neural';
            const estPerLine = isNeural ? 0.45 : isKokoro ? 2.2 : 0.7;
            const speedBadge = isKokoro
              ? 'Kokoro 8-bit Local · 24kHz · Offline'
              : isNeural
                ? 'Multilingual HD 96kbps · 4× parallel · Zero tokens'
                : 'Multi-Speaker Screenplay · 1 call/scene · HD failover';

            setProcessingState({
              active: true,
              phase: 'tts',
              title: `Recording Cast Voices (${allItems.length - uncachedItems.length} of ${allItems.length})`,
              detail: isKokoro
                ? 'Directing local Kokoro 8-bit voice actors offline...'
                : isNeural
                  ? 'Rendering 96kbps Multilingual HD voices in 4× parallel...'
                  : 'Directing multi-speaker scene performances with expressive acting...',
              completed: allItems.length - uncachedItems.length,
              total: allItems.length,
              elapsedSec: 0,
              etaSec: Math.max(1, Math.round(uncachedItems.length * estPerLine)),
              speedNote: speedBadge,
              previewImageUrl: uncachedItems[0]?.thumb,
              canCancel: true,
            });

            const synthResult = await audioEngine.preSynthesizeItemsParallel(uncachedItems, {
              engine: voiceEngine,
              concurrency: isNeural ? 4 : 2,
              fallbackToNeuralOnQuota: true,
              shouldCancel: () => batchCancelRef.current,
              onItemStart: (item) => setSynthesizingLineId(item.lineId),
              onProgress: (doneUncached, totalUncached, item) => {
                if (batchCancelRef.current) return;
                const elapsedSec = (performance.now() - ttsStart) / 1000;
                const avg = doneUncached > 0 ? elapsedSec / doneUncached : estPerLine;
                const remaining = Math.max(0, totalUncached - doneUncached);
                const totalDone = allItems.length - totalUncached + doneUncached;

                setProcessingState({
                  active: true,
                  phase: 'tts',
                  title: `Recording Cast Voices (${totalDone} of ${allItems.length})`,
                  detail: `${item.profile.speakerName}: "${item.text.slice(0, 48)}"`,
                  completed: totalDone,
                  total: allItems.length,
                  elapsedSec,
                  etaSec: Math.max(0, Math.round(avg * remaining)),
                  speedNote: speedBadge,
                  previewImageUrl: item.thumb,
                  canCancel: true,
                });
              },
            });

            if (synthResult.harmonizedEngine === 'neural' && voiceEngine === 'gemini') {
              audioEngine.setActiveEngine('neural');
              setVoiceEngine('neural');
              setTtsQuotaNotice({
                retryAfterSec: Math.max(10, synthResult.retryAfterSec || 45),
                remainingLines: 0,
                message:
                  'Cinema Acting quota was reached—harmonized the entire cast to 96kbps Multilingual HD so every character keeps one consistent voice from start to finish.',
              });
            } else {
              setTtsQuotaNotice(null);
            }
          }
        }
      } finally {
        setSynthesizingLineId(null);
        setIsBatchAnalyzing(false);
        setProcessingState(IDLE_PROCESSING);
      }
    },
    [analyzeSinglePage, buildCurrentContinuityHints, voiceEngine]
  );

  /**
   * Resumes synthesis for any uncached Studio AI dialogue lines across the project.
   */
  const handleResumeStudioVoices = useCallback(async () => {
    if (isBatchAnalyzing || pagesRef.current.length === 0) return;
    setIsBatchAnalyzing(true);
    batchCancelRef.current = false;
    setTtsQuotaNotice(null);

    const ttsStart = performance.now();
    try {
      const targetEngine: VoiceEngine = voiceEngine === 'webspeech' ? 'gemini' : voiceEngine;
      const result = await audioEngine.preSynthesizePages(
        pagesRef.current,
        charactersRef.current,
        (done, total, detail) => {
          const elapsedSec = (performance.now() - ttsStart) / 1000;
          const avg = done > 0 ? elapsedSec / done : targetEngine === 'kokoro' ? 2.2 : 0.65;
          const remaining = Math.max(0, total - done);
          setProcessingState({
            active: true,
            phase: 'tts',
            title: `Rendering Cast Voices (${done} of ${total})`,
            detail: detail || 'Rendering remaining character lines...',
            completed: done,
            total: Math.max(1, total),
            elapsedSec,
            etaSec: Math.max(0, Math.round(avg * remaining)),
            speedNote:
              targetEngine === 'kokoro'
                ? 'Kokoro 8-bit Local · 24kHz · Offline'
                : targetEngine === 'neural'
                  ? 'Multilingual HD 96kbps · 4× parallel'
                  : 'Multi-Speaker Screenplay · 1 call/scene · HD failover',
            canCancel: true,
          });
        },
        () => batchCancelRef.current,
        {
          engine: targetEngine,
          fallbackToNeuralOnQuota: true,
        }
      );

      if (result.harmonizedEngine === 'neural' && targetEngine === 'gemini') {
        audioEngine.setActiveEngine('neural');
        setVoiceEngine('neural');
        setTtsQuotaNotice({
          retryAfterSec: Math.max(10, result.retryAfterSec || 45),
          remainingLines: 0,
          message:
            'Cinema Acting quota was reached—harmonized the entire cast to 96kbps Multilingual HD so every character keeps one consistent voice from start to finish.',
        });
      }
    } finally {
      setIsBatchAnalyzing(false);
      setProcessingState(IDLE_PROCESSING);
    }
  }, [isBatchAnalyzing, voiceEngine]);

  /**
   * Zero-friction multi-PDF / folder / image drop handler:
   * Sorts files in natural chapter order -> extracts & links every page -> cuts scenes -> places voices on timeline!
   */
  const handleImportFilesAndProduce = useCallback(
    async (fileList: FileList | File[]) => {
      const rawFiles = Array.from(fileList);
      if (rawFiles.length === 0) return;
      const files = filterAndSortComicFiles(rawFiles);
      const rejected = rawFiles.filter((f) => !isSupportedComicFile(f));

      crashLogger.info('studio.import.start', `Incoming upload: ${rawFiles.length} raw, ${files.length} supported, ${rejected.length} filtered`, {
        sampleNames: files.slice(0, 5).map((f) => f.name),
      });

      audioEngine.stop();
      setImportError(null);
      batchCancelRef.current = false;
      setActiveStage('studio');
      const added: ComicPage[] = [];
      const rejectedNames: string[] = rejected.map((f) => f.name);
      const failedNames: string[] = [];

      if (files.length === 0) {
        setImportError(
          `Unsupported file format (${rejectedNames.slice(0, 3).join(', ')}). Please drop a PDF, CBZ, ZIP archive, folder, or PNG/JPG/WebP comic pages.`
        );
        return;
      }

      // Derive clean film title automatically from folder name or first file if none set yet
      if (!movieTitle.trim() && files[0]) {
        const rel = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '').replace(/\\/g, '/');
        const relParts = rel.split('/').filter(Boolean);
        const pdfArchiveCount = files.filter(isPdfOrArchiveFile).length;
        const folderTitle =
          relParts.length > 1 && pdfArchiveCount === 0
            ? deriveCleanMovieTitle(relParts[relParts.length - 2])
            : '';
        const cleanTitle = folderTitle || deriveCleanMovieTitle(files[0].name);
        if (cleanTitle) {
          setMovieTitle(
            pdfArchiveCount > 1 ? `${cleanTitle} (${pdfArchiveCount} Linked Issues)` : cleanTitle
          );
        }
      }

      const imageOnlyFiles = files.filter((f) => !isPdfOrArchiveFile(f));
      const totalImageFiles = imageOnlyFiles.length;
      let processedImageFiles = 0;
      const imageImportStartMs = performance.now();

      try {
        for (const file of files) {
          if (batchCancelRef.current) break;
          const lower = file.name.toLowerCase();
          try {
            if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
              setProcessingState({
                active: true,
                phase: 'pdf',
                title: `Importing ${file.name}`,
                detail: 'Extracting multi-page comic PDF at cinema resolution...',
                completed: 0,
                total: 1,
                elapsedSec: 0,
                etaSec: null,
                canCancel: true,
              });

              const pdfPages = await convertPdfFileToPages(
                file,
                (prog) => {
                  setProcessingState({
                    active: true,
                    phase: 'pdf',
                    title: `Importing ${file.name}`,
                    detail: `Extracting page ${prog.currentPage} of ${prog.totalPages}`,
                    completed: prog.currentPage,
                    total: prog.totalPages,
                    elapsedSec: prog.elapsedSec,
                    etaSec: prog.etaSec,
                    previewImageUrl: prog.previewImageUrl,
                    canCancel: true,
                  });
                },
                () => batchCancelRef.current
              );
              added.push(...pdfPages);
            } else if (lower.endsWith('.cbz') || lower.endsWith('.zip')) {
              setProcessingState({
                active: true,
                phase: 'pdf',
                title: `Unpacking ${file.name}`,
                detail: 'Decompressing multi-page comic book archive off main thread...',
                completed: 0,
                total: 1,
                elapsedSec: 0,
                etaSec: null,
                speedNote: 'fflate async archive engine',
                canCancel: true,
              });

              const archivePages = await convertComicArchiveToPages(
                file,
                (prog) => {
                  setProcessingState({
                    active: true,
                    phase: 'pdf',
                    title: `Unpacking ${file.name}`,
                    detail: `Extracted page ${prog.currentPage} of ${prog.totalPages} in natural order`,
                    completed: prog.currentPage,
                    total: prog.totalPages,
                    elapsedSec: prog.elapsedSec,
                    etaSec: prog.etaSec,
                    speedNote: 'fflate async archive engine',
                    previewImageUrl: prog.previewImageUrl,
                    canCancel: true,
                  });
                },
                () => batchCancelRef.current
              );
              added.push(...archivePages);
            } else {
              if (totalImageFiles > 1) {
                const elapsedSec = (performance.now() - imageImportStartMs) / 1000;
                const avg = processedImageFiles > 0 ? elapsedSec / processedImageFiles : 0.12;
                setProcessingState({
                  active: true,
                  phase: 'pdf',
                  title: `Importing Comic Images (${processedImageFiles + 1} of ${totalImageFiles})`,
                  detail: `Optimizing "${file.name}" to memory-safe cinema plate...`,
                  completed: processedImageFiles,
                  total: totalImageFiles,
                  elapsedSec,
                  etaSec: Math.max(1, Math.round((totalImageFiles - processedImageFiles) * avg)),
                  speedNote: '2K GPU-safe plate normalizer',
                  previewImageUrl: added[added.length - 1]?.imageUrl,
                  canCancel: true,
                });
              }

              const page = await convertImageFileToPage(file);
              added.push(page);
              processedImageFiles += 1;

              // Yield every 2 images so huge 50-200 image folders stay responsive and never OOM
              if (processedImageFiles % 2 === 0) {
                await new Promise((r) => setTimeout(r, 0));
              }
            }
          } catch (fileErr) {
            failedNames.push(file.name);
            crashLogger.warn('studio.import.fileError', `Skipped unreadable file "${file.name}"`, {
              err: fileErr,
              size: file.size,
              type: file.type,
            });
          }
        }

        const totalSkipped = [...rejectedNames, ...failedNames];

        if (added.length === 0) {
          const reason =
            failedNames.length > 0
              ? `Could not decode ${failedNames.length} image file(s) (${failedNames.slice(0, 3).join(', ')}).`
              : `Unsupported file format (${rejectedNames.slice(0, 3).join(', ')}).`;
          setImportError(
            `${reason} Please drop valid PDF, CBZ, ZIP, or PNG/JPG/WebP comic pages.`
          );
          setProcessingState(IDLE_PROCESSING);
          return;
        }

        if (failedNames.length > 0) {
          setImportError(
            `Imported ${added.length} pages cleanly. Skipped ${failedNames.length} unreadable/corrupt file(s): ${failedNames.slice(0, 3).join(', ')}.`
          );
        } else if (rejectedNames.length > 0 && rejectedNames.length <= 5) {
          setImportError(
            `Imported ${added.length} pages. Ignored ${rejectedNames.length} non-comic file(s) (${rejectedNames.slice(0, 2).join(', ')}).`
          );
        }

        crashLogger.info('studio.import.done', `Imported ${added.length} pages cleanly`, {
          skipped: totalSkipped.length,
          failed: failedNames.length,
        });

        if (added.length > 0 && !batchCancelRef.current) {
          const totalSizeBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
          const sourceNames = files.map((f) => f.name);
          const rel = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '').replace(/\\/g, '/');
          const relParts = rel.split('/').filter(Boolean);
          const pdfArchiveCount = files.filter(isPdfOrArchiveFile).length;
          const derivedTitle =
            movieTitle.trim() ||
            (relParts.length > 1 && pdfArchiveCount === 0
              ? deriveCleanMovieTitle(relParts[relParts.length - 2])
              : deriveCleanMovieTitle(files[0].name)) ||
            'Untitled Comic';
          const entryId = buildLibraryEntryId(derivedTitle, sourceNames, added.length, totalSizeBytes);
          activeLibraryEntryIdRef.current = entryId;
          void upsertComicInLibrary({
            id: entryId,
            title: derivedTitle,
            sourceType: inferLibrarySourceType(files),
            sourceNames,
            totalSizeBytes,
            readingOrder,
            pages: added,
            characters: charactersRef.current,
          }).then(setLibraryItems);

          setPages((prev) => [...prev, ...added]);
          if (!selectedPageId) {
            setSelectedPageId(added[0].id);
          }
          await autoDirectAndVoicePages(added);
        } else {
          setProcessingState(IDLE_PROCESSING);
        }
      } catch (err) {
        crashLogger.error('studio.import.fatal', 'Unhandled error importing comic files', { err });
        const message =
          err instanceof Error
            ? err.message
            : 'Could not import the dropped file. Please try another PDF or comic image.';
        setImportError(message);
        setProcessingState(IDLE_PROCESSING);
      }
    },
    [autoDirectAndVoicePages, movieTitle, readingOrder, selectedPageId]
  );

  const handleLoadSampleAndProduce = useCallback(
    async (sample: SampleComicSpec) => {
      audioEngine.stop();
      setReadingOrder(sample.readingOrder);
      setActiveStage('studio');
      if (!movieTitle.trim()) {
        setMovieTitle(sample.title);
      }
      setProcessingState({
        active: true,
        phase: 'pdf',
        title: `Loading ${sample.title}`,
        detail: 'Preparing studio sample plate...',
        completed: 0,
        total: 1,
        elapsedSec: 0,
        etaSec: 5,
      });

      try {
        const page = await convertUrlToPage(sample.imageUrl, sample.pageName);
        const sampleId = buildLibraryEntryId(sample.title, [sample.pageName], 1, 0);
        activeLibraryEntryIdRef.current = sampleId;
        void upsertComicInLibrary({
          id: sampleId,
          title: sample.title,
          sourceType: 'sample',
          sourceNames: [sample.pageName],
          totalSizeBytes: 0,
          readingOrder: sample.readingOrder,
          pages: [page],
          characters: charactersRef.current,
        }).then(setLibraryItems);
        setPages((prev) => [...prev, page]);
        setSelectedPageId(page.id);
        await autoDirectAndVoicePages([page], sample.readingOrder);
      } catch (err) {
        console.error('Failed to load sample:', err);
        setProcessingState(IDLE_PROCESSING);
      }
    },
    [autoDirectAndVoicePages, movieTitle]
  );

  const handleAddPagesFromManager = useCallback(
    (newPages: ComicPage[], suggestedOrder?: ReadingOrder, autoProduce?: boolean) => {
      if (suggestedOrder) {
        setReadingOrder(suggestedOrder);
      }
      if (!movieTitle.trim() && newPages[0]) {
        const cleanTitle = newPages[0].name
          .replace(/\s*—\s*Page\s*\d+$/i, '')
          .replace(/\.(pdf|png|jpe?g|webp)$/i, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        if (cleanTitle) setMovieTitle(cleanTitle);
      }
      if (newPages.length > 0) {
        const orderToUse = suggestedOrder || readingOrder;
        const libTitle =
          movieTitle.trim() ||
          deriveCleanMovieTitle(newPages[0].name.replace(/\s*—\s*Page\s*\d+$/i, '')) ||
          'Uploaded Comic';
        void upsertComicInLibrary({
          title: libTitle,
          sourceType: 'images',
          sourceNames: newPages.map((p) => p.name),
          totalSizeBytes: 0,
          readingOrder: orderToUse,
          pages: newPages,
          characters: charactersRef.current,
        }).then(setLibraryItems);
      }
      setPages((prev) => [...prev, ...newPages]);
      if (!selectedPageId && newPages[0]) {
        setSelectedPageId(newPages[0].id);
      }
      if (autoProduce && newPages.length > 0) {
        void autoDirectAndVoicePages(newPages, suggestedOrder);
      }
    },
    [autoDirectAndVoicePages, movieTitle, readingOrder, selectedPageId]
  );

  const handleAnalyzePageById = useCallback(
    async (pageId: string) => {
      if (isBatchAnalyzing) return;
      const page = pagesRef.current.find((p) => p.id === pageId);
      if (!page) return;
      await autoDirectAndVoicePages([page]);
    },
    [autoDirectAndVoicePages, isBatchAnalyzing]
  );

  const handleRetryAllFailedPages = useCallback(async () => {
    if (isBatchAnalyzing) return;
    const failed = pagesRef.current.filter((p) => p.status === 'error');
    if (failed.length === 0) return;
    await autoDirectAndVoicePages(failed);
  }, [autoDirectAndVoicePages, isBatchAnalyzing]);

  const handleAnalyzeAll = useCallback(
    async (autoOpenStudio = false) => {
      if (pagesRef.current.length === 0 || isBatchAnalyzing) return;
      const pending = pagesRef.current.filter((p) => p.status !== 'done');
      const targets = pending.length > 0 ? pending : pagesRef.current;
      if (autoOpenStudio) setActiveStage('studio');
      await autoDirectAndVoicePages(targets);
    },
    [autoDirectAndVoicePages, isBatchAnalyzing]
  );

  const handleCancelProcessing = useCallback(() => {
    batchCancelRef.current = true;
    setSynthesizingLineId(null);
    setProcessingState(IDLE_PROCESSING);
  }, []);

  // =========================================================================
  // BATCH FACTORY & MULTI-PDF LINKING HANDLERS
  // =========================================================================
  const handleAddBatchFiles = useCallback((files: File[]) => {
    const grouped = groupFolderFilesIntoComicJobs(files);
    if (grouped.length === 0) return;
    crashLogger.info('batch.queue.add', `Queued ${grouped.length} batch job(s) from ${files.length} uploaded file(s)`);
    const newJobs: BatchPdfJob[] = grouped.map((group, idx) => ({
      id: `job_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
      file: group.files[0],
      files: group.files.length > 1 ? group.files : undefined,
      displayName: group.displayName,
      relativePath: group.relativePath,
      sizeBytes: group.totalSizeBytes,
      status: 'queued',
      progressPct: 0,
      statusDetail:
        group.files.length > 1
          ? `Grouped folder (${group.files.length} comic pages) — ready for 1-click production`
          : 'Ready for 1-click batch production',
      pageCount: group.files.length > 1 ? group.files.length : 0,
      panelCount: 0,
      elapsedSec: 0,
      outputs: [],
    }));
    setBatchJobs((prev) => [...prev, ...newJobs]);
    // Catalog every uploaded batch comic immediately in the persistent Comic Library file
    void (async () => {
      for (const group of grouped) {
        await upsertComicInLibrary({
          title: group.displayName,
          sourceType: inferLibrarySourceType(group.files),
          sourceNames: group.files.map((f) => f.name),
          totalSizeBytes: group.totalSizeBytes,
          readingOrder,
          pageCountOverride: group.files.length > 1 ? group.files.length : 1,
        }).then(setLibraryItems);
      }
    })();
  }, [readingOrder]);

  const handleUploadToLibrary = useCallback(
    async (fileList: FileList | File[]) => {
      const rawFiles = Array.from(fileList);
      const grouped = groupFolderFilesIntoComicJobs(rawFiles);
      if (grouped.length === 0) return;

      for (const group of grouped) {
        const extracted: ComicPage[] = [];
        for (const f of group.files) {
          const lower = f.name.toLowerCase();
          try {
            if (f.type === 'application/pdf' || lower.endsWith('.pdf')) {
              const pdfPages = await convertPdfFileToPages(f, () => {}, () => false);
              extracted.push(...pdfPages);
            } else if (lower.endsWith('.cbz') || lower.endsWith('.zip')) {
              const archivePages = await convertComicArchiveToPages(f, () => {}, () => false);
              extracted.push(...archivePages);
            } else {
              const page = await convertImageFileToPage(f);
              extracted.push(page);
            }
          } catch (err) {
            crashLogger.warn('library.upload', `Skipped unreadable file "${f.name}"`, { err });
          }
        }

        const updated = await upsertComicInLibrary({
          title: group.displayName,
          sourceType: inferLibrarySourceType(group.files),
          sourceNames: group.files.map((f) => f.name),
          totalSizeBytes: group.totalSizeBytes,
          readingOrder,
          pages: extracted,
          pageCountOverride: extracted.length > 0 ? extracted.length : group.files.length,
        });
        setLibraryItems(updated);

        // Release temporary blob URLs created strictly for indexing
        extracted.forEach((pg) => {
          if (pg.imageUrl.startsWith('blob:')) URL.revokeObjectURL(pg.imageUrl);
        });
      }
    },
    [readingOrder]
  );

  const handleOpenComicFromLibrary = useCallback(async (entryId: string) => {
    setOpeningLibraryId(entryId);
    try {
      const loaded = await loadComicFromLibrary(entryId);
      if (!loaded) return;
      batchCancelRef.current = true;
      audioEngine.stop();
      pagesRef.current.forEach((p) => {
        if (p.imageUrl.startsWith('blob:')) URL.revokeObjectURL(p.imageUrl);
      });
      releaseCanvasCaches();
      activeLibraryEntryIdRef.current = loaded.summary.id;
      setMovieTitle(loaded.summary.title);
      setReadingOrder(loaded.summary.readingOrder);
      setPages(loaded.pages);
      const upgraded = syncCharacterCast(loaded.pages, loaded.characters, browserVoicesRef.current);
      setCharacters(upgraded);
      setSelectedPageId(loaded.pages[0]?.id ?? null);
      setImportError(null);
      setTtsQuotaNotice(null);
      setActiveStage('studio');
      void audioEngine.hydrateFromPersistentCache(loaded.pages, upgraded);
      void loadComicLibraryIndex().then(setLibraryItems);
    } finally {
      setOpeningLibraryId(null);
    }
  }, []);

  const handleRenameLibraryComic = useCallback(async (entryId: string, newTitle: string) => {
    const updated = await renameComicInLibrary(entryId, newTitle);
    setLibraryItems(updated);
    if (activeLibraryEntryIdRef.current === entryId) {
      setMovieTitle(newTitle.trim());
    }
  }, []);

  const handleRemoveLibraryComic = useCallback(async (entryId: string) => {
    const updated = await removeComicFromLibrary(entryId);
    setLibraryItems(updated);
    if (activeLibraryEntryIdRef.current === entryId) {
      activeLibraryEntryIdRef.current = null;
    }
  }, []);

  const handleUpdateBatchJob = useCallback((jobId: string, patch: Partial<BatchPdfJob>) => {
    setBatchJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, ...patch } : j)));
  }, []);

  const handleRemoveBatchJob = useCallback((jobId: string) => {
    setBatchJobs((prev) => {
      const target = prev.find((j) => j.id === jobId);
      target?.outputs.forEach((out) => {
        if (out.blobUrl.startsWith('blob:')) URL.revokeObjectURL(out.blobUrl);
        if (out.srtBlobUrl?.startsWith('blob:')) URL.revokeObjectURL(out.srtBlobUrl);
      });
      return prev.filter((j) => j.id !== jobId);
    });
  }, []);

  const handleMoveBatchJob = useCallback((index: number, direction: -1 | 1) => {
    setBatchJobs((prev) => {
      const target = index + direction;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      copy.splice(target, 0, moved);
      return copy;
    });
  }, []);

  const handleClearBatchJobs = useCallback(() => {
    setBatchJobs((prev) => {
      prev.forEach((job) => {
        job.outputs.forEach((out) => {
          if (out.blobUrl.startsWith('blob:')) URL.revokeObjectURL(out.blobUrl);
          if (out.srtBlobUrl?.startsWith('blob:')) URL.revokeObjectURL(out.srtBlobUrl);
        });
      });
      return [];
    });
  }, []);

  const handleSendFilesToBatchFactory = useCallback(
    (files: File[]) => {
      handleAddBatchFiles(files);
      audioEngine.stop();
      setActiveStage('batch');
    },
    [handleAddBatchFiles]
  );

  const handleLinkFilesIntoStudio = useCallback(
    async (files: File[], autoExportAfterLink: boolean) => {
      if (files.length === 0) return;
      handleClearProject();
      const firstClean = deriveCleanMovieTitle(files[0].name);
      if (firstClean) {
        setMovieTitle(files.length > 1 ? `${firstClean} (${files.length} Linked)` : firstClean);
      }
      setActiveStage('studio');
      await handleImportFilesAndProduce(files);
      if (autoExportAfterLink && !batchCancelRef.current) {
        const panelTotal = pagesRef.current.reduce((s, p) => s + p.panels.length, 0);
        if (panelTotal > 0) {
          setAutoExportNonce((n) => n + 1);
        }
      }
    },
    [handleClearProject, handleImportFilesAndProduce]
  );

  const handleOpenSingleFileInStudio = useCallback(
    async (fileOrFiles: File | File[], titleOverride?: string) => {
      const list = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
      if (list.length === 0) return;
      handleClearProject();
      if (titleOverride) {
        setMovieTitle(deriveCleanMovieTitle(titleOverride));
      }
      setActiveStage('studio');
      await handleImportFilesAndProduce(list);
    },
    [handleClearProject, handleImportFilesAndProduce]
  );

  const handleUpdateCharacter = useCallback(
    (speakerName: string, patch: Partial<CharacterVoiceProfile>) => {
      const isManualVoiceEdit =
        patch.kokoroVoice !== undefined ||
        patch.neuralVoice !== undefined ||
        patch.geminiVoice !== undefined ||
        patch.rate !== undefined ||
        patch.pitch !== undefined ||
        patch.stylePrompt !== undefined ||
        patch.webSpeechVoiceURI !== undefined;

      setCharacters((prev) => {
        const existing = prev[speakerName];
        if (!existing) return prev;
        return {
          ...prev,
          [speakerName]: {
            ...existing,
            ...patch,
            manualVoiceOverride: isManualVoiceEdit ? true : existing.manualVoiceOverride,
          },
        };
      });
    },
    []
  );

  const handleRecastAllCharacters = useCallback(() => {
    setCharacters(recastAllCharacters(pagesRef.current, browserVoicesRef.current));
  }, []);

  const handleMergeSpeaker = useCallback((sourceSpeaker: string, targetSpeaker: string) => {
    if (!sourceSpeaker || !targetSpeaker || sourceSpeaker === targetSpeaker) return;
    const targetProfile = resolveCharacterProfile(charactersRef.current, targetSpeaker);
    const mergedPages = mergeSpeakerInPages(
      pagesRef.current,
      sourceSpeaker,
      targetSpeaker,
      targetProfile
    );
    pagesRef.current = mergedPages;
    setPages(mergedPages);
    setCharacters((prev) => {
      const nextExisting = { ...prev };
      delete nextExisting[sourceSpeaker];
      const synced = syncCharacterCast(mergedPages, nextExisting, browserVoicesRef.current);
      charactersRef.current = synced;
      return synced;
    });
  }, []);

  const totalPanels = useMemo(
    () => pages.reduce((sum, p) => sum + p.panels.length, 0),
    [pages]
  );
  const speakerCount = Object.keys(characters).length;
  const estimatedRuntimeSec = useMemo(
    () => estimateMotionComicDurationSec(pages, transitionSpeed),
    [pages, transitionSpeed]
  );

  const handleTopBarExport = useCallback(() => {
    if (totalPanels === 0) return;
    setActiveStage('studio');
    setAutoExportNonce((n) => n + 1);
  }, [totalPanels]);

  return (
    <div className="min-h-screen bg-[#09090B] text-[#F4F4F6] flex flex-col">
      <TopBar
        activeStage={activeStage}
        onSelectStage={handleSelectStage}
        canExport={totalPanels > 0}
        onExportClick={handleTopBarExport}
        batchCount={batchJobs.length}
        libraryCount={libraryItems.length}
      />

      {pages.length > 0 && activeStage !== 'batch' && activeStage !== 'library' && (
        <WorkspaceToolbar
          aspectRatio={aspectRatio}
          onAspectRatioChange={setAspectRatio}
          readingOrder={readingOrder}
          onReadingOrderChange={setReadingOrder}
          visionModel={visionModel}
          onVisionModelChange={setVisionModel}
          voiceEngine={voiceEngine}
          onVoiceEngineChange={setVoiceEngine}
          pageCount={pages.length}
          panelCount={totalPanels}
          speakerCount={speakerCount}
          estimatedRuntimeSec={estimatedRuntimeSec}
        />
      )}

      <main className="flex-1">
        {activeStage === 'studio' && (
          <UnifiedStudioStage
            pages={pages}
            characters={characters}
            movieTitle={movieTitle}
            onMovieTitleChange={setMovieTitle}
            aspectRatio={aspectRatio}
            onAspectRatioChange={setAspectRatio}
            readingOrder={readingOrder}
            onReadingOrderChange={setReadingOrder}
            visionModel={visionModel}
            onVisionModelChange={setVisionModel}
            voiceEngine={voiceEngine}
            onVoiceEngineChange={setVoiceEngine}
            transitionSpeed={transitionSpeed}
            onTransitionSpeedChange={setTransitionSpeed}
            enableFoleySfx={enableFoleySfx}
            onToggleFoleySfx={handleToggleFoleySfx}
            processingState={processingState}
            synthesizingLineId={synthesizingLineId}
            importError={importError}
            onClearImportError={() => setImportError(null)}
            ttsQuotaNotice={ttsQuotaNotice}
            onDismissTtsQuotaNotice={() => setTtsQuotaNotice(null)}
            onSetTtsQuotaNotice={setTtsQuotaNotice}
            onResumeStudioVoices={handleResumeStudioVoices}
            autoExportNonce={autoExportNonce}
            onCancelProcessing={handleCancelProcessing}
            onImportFiles={handleImportFilesAndProduce}
            onLoadSampleAndProduce={handleLoadSampleAndProduce}
            onUpdatePagePanels={handleUpdatePagePanels}
            onUpdateCharacter={handleUpdateCharacter}
            savedDraftSummary={savedDraftSummary}
            isRestoringDraft={isRestoringDraft}
            onResumeSavedDraft={handleResumeSavedDraft}
            onDiscardSavedDraft={handleDiscardSavedDraft}
            onRetryPage={handleAnalyzePageById}
            onRetryAllFailedPages={handleRetryAllFailedPages}
            onClearProject={handleClearProject}
            onOpenFrameEditor={(pageId) => {
              setSelectedPageId(pageId);
              handleSelectStage('frames');
            }}
            onSendFilesToBatchFactory={handleSendFilesToBatchFactory}
            onOpenBatchFactory={() => handleSelectStage('batch')}
            outputDestination={outputDestination}
            onOutputDestinationChange={setOutputDestination}
          />
        )}

        {activeStage === 'library' && (
          <LibraryStage
            items={libraryItems}
            isLoading={isLibraryLoading}
            isOpeningId={openingLibraryId}
            onOpenComic={(id) => void handleOpenComicFromLibrary(id)}
            onRenameComic={(id, title) => void handleRenameLibraryComic(id, title)}
            onRemoveComic={(id) => void handleRemoveLibraryComic(id)}
            onUploadFiles={(files) => void handleUploadToLibrary(files)}
          />
        )}

        {activeStage === 'batch' && (
          <BatchFactoryStage
            jobs={batchJobs}
            onAddFiles={handleAddBatchFiles}
            onUpdateJob={handleUpdateBatchJob}
            onRemoveJob={handleRemoveBatchJob}
            onMoveJob={handleMoveBatchJob}
            onClearJobs={handleClearBatchJobs}
            outputDestination={outputDestination}
            onOutputDestinationChange={setOutputDestination}
            readingOrder={readingOrder}
            onReadingOrderChange={setReadingOrder}
            visionModel={visionModel}
            onVisionModelChange={setVisionModel}
            voiceEngine={voiceEngine}
            onVoiceEngineChange={setVoiceEngine}
            transitionSpeed={transitionSpeed}
            onTransitionSpeedChange={setTransitionSpeed}
            enableFoleySfx={enableFoleySfx}
            onToggleFoleySfx={handleToggleFoleySfx}
            onLinkFilesIntoStudio={handleLinkFilesIntoStudio}
            onOpenSingleFileInStudio={handleOpenSingleFileInStudio}
          />
        )}

        {activeStage === 'frames' && (
          <PanelEditorStage
            pages={pages}
            aspectRatio={aspectRatio}
            selectedPageId={selectedPageId}
            processingState={processingState}
            onCancelProcessing={handleCancelProcessing}
            onSelectPage={setSelectedPageId}
            onUpdatePagePanels={handleUpdatePagePanels}
            onAnalyzePage={handleAnalyzePageById}
            onContinueToVoices={() => handleSelectStage('studio')}
          />
        )}

        {activeStage === 'voices' && (
          <VoicesStage
            pages={pages}
            characters={characters}
            voiceEngine={voiceEngine}
            onVoiceEngineChange={setVoiceEngine}
            browserVoices={browserVoices}
            ttsQuotaNotice={ttsQuotaNotice}
            onSetTtsQuotaNotice={setTtsQuotaNotice}
            onUpdateCharacter={handleUpdateCharacter}
            onMergeSpeaker={handleMergeSpeaker}
            onRecastAll={handleRecastAllCharacters}
            onContinueToPlayer={() => handleSelectStage('studio')}
          />
        )}

        {activeStage === 'import' && (
          <PagesStage
            pages={pages}
            readingOrder={readingOrder}
            processingState={processingState}
            onUpdateProcessing={setProcessingState}
            onCancelProcessing={handleCancelProcessing}
            onAddPages={handleAddPagesFromManager}
            onRemovePage={handleRemovePage}
            onMovePage={handleMovePage}
            onAnalyzePage={handleAnalyzePageById}
            onAnalyzeAll={handleAnalyzeAll}
            onOpenPanelEditor={(pageId) => {
              setSelectedPageId(pageId);
              handleSelectStage('frames');
            }}
            onOpenPlayer={() => handleSelectStage('studio')}
            isBatchAnalyzing={isBatchAnalyzing}
          />
        )}
      </main>
    </div>
  );
}

export default App;
