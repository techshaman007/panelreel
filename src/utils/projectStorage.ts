/**
 * @fileoverview Active project draft persistence in IndexedDB (`panelreel-project-db`).
 *
 * Stores page image blobs (capped at `80MB` / `180` pages, skipping 0-byte blobs), panel cuts,
 * dialogue, and character cast. Increments `draftMutationEpoch` inside {@link clearProjectDraft}
 * so in-flight async saves cannot resurrect a cleared project, and migrates pre-v3 drafts to `gemini`.
 */
import { createStore, del, get, set } from 'idb-keyval';
import { crashLogger } from './crashLogger';
import type {
  AspectRatio,
  CharacterVoiceProfile,
  ComicPage,
  ReadingOrder,
  TransitionSpeed,
  VisionModel,
  VoiceEngine,
} from '../types/comic';

const projectStore = createStore('panelreel-project-db', 'drafts');
const ACTIVE_DRAFT_KEY = 'active-project-v1';
let draftMutationEpoch = 0;

interface StoredComicPage {
  id: string;
  name: string;
  imageBlob: Blob | null;
  fallbackUrl?: string;
  mimeType: string;
  width: number;
  height: number;
  status: ComicPage['status'];
  errorMessage?: string;
  pageSummary?: string;
  panels: ComicPage['panels'];
}

interface StoredProjectDraft {
  savedAtMs: number;
  voiceSchemaVersion?: number;
  movieTitle: string;
  aspectRatio: AspectRatio;
  readingOrder: ReadingOrder;
  visionModel: VisionModel;
  transitionSpeed: TransitionSpeed;
  voiceEngine?: VoiceEngine;
  enableFoleySfx?: boolean;
  pages: StoredComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
}

export interface ProjectDraftSummary {
  savedAtMs: number;
  movieTitle: string;
  pageCount: number;
  panelCount: number;
  speakerCount: number;
}

export interface RestoredProjectDraft {
  movieTitle: string;
  aspectRatio: AspectRatio;
  readingOrder: ReadingOrder;
  visionModel: VisionModel;
  transitionSpeed: TransitionSpeed;
  voiceEngine: VoiceEngine;
  enableFoleySfx: boolean;
  pages: ComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
}

async function fetchUrlAsBlobSafe(url: string): Promise<Blob | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

const MAX_DRAFT_BLOB_BYTES = 80 * 1024 * 1024; // 80 MB IndexedDB safety cap
const MAX_DRAFT_PAGES_WITH_BLOBS = 180;

/**
 * Saves the active PanelReel project (including page image Blobs, cut panels, dialogue,
 * and character voice cast) into IndexedDB via jakearchibald/idb-keyval so refreshes never lose work.
 * Streams blobs sequentially under an 80MB cap so large 50-200 image folders never spike RAM or crash.
 */
export async function saveProjectDraft(params: {
  movieTitle: string;
  aspectRatio: AspectRatio;
  readingOrder: ReadingOrder;
  visionModel: VisionModel;
  transitionSpeed: TransitionSpeed;
  voiceEngine?: VoiceEngine;
  enableFoleySfx?: boolean;
  pages: ComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
}): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (params.pages.length === 0) return;

  const saveEpoch = draftMutationEpoch;
  try {
    const storedPages: StoredComicPage[] = [];
    let accumulatedBytes = 0;
    let budgetExceeded = false;

    for (let i = 0; i < params.pages.length; i++) {
      if (saveEpoch !== draftMutationEpoch) return;
      const page = params.pages[i];
      let blob: Blob | null = null;

      if (!budgetExceeded && i < MAX_DRAFT_PAGES_WITH_BLOBS) {
        const fetched = await fetchUrlAsBlobSafe(page.imageUrl);
        if (fetched && fetched.size > 0) {
          if (accumulatedBytes + fetched.size <= MAX_DRAFT_BLOB_BYTES) {
            blob = fetched;
            accumulatedBytes += fetched.size;
          } else {
            budgetExceeded = true;
          }
        }
      }

      if (blob || !page.imageUrl.startsWith('blob:')) {
        storedPages.push({
          id: page.id,
          name: page.name,
          imageBlob: blob,
          fallbackUrl: page.imageUrl.startsWith('blob:') ? undefined : page.imageUrl,
          mimeType: page.mimeType,
          width: page.width,
          height: page.height,
          status: page.status === 'analyzing' ? 'idle' : page.status,
          errorMessage: page.errorMessage,
          pageSummary: page.pageSummary,
          panels: page.panels,
        });
      }

      // Yield periodically so IndexedDB prep never causes UI jank
      if (i % 6 === 5) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (storedPages.length === 0) return;
    if (budgetExceeded) {
      crashLogger.warn(
        'storage.draft',
        `Draft auto-save capped at ${storedPages.length}/${params.pages.length} pages (${Math.round(accumulatedBytes / (1024 * 1024))}MB) to protect browser memory`
      );
    }

    const payload: StoredProjectDraft = {
      savedAtMs: Date.now(),
      voiceSchemaVersion: 3,
      movieTitle: params.movieTitle,
      aspectRatio: params.aspectRatio,
      readingOrder: params.readingOrder,
      visionModel: params.visionModel,
      transitionSpeed: params.transitionSpeed,
      voiceEngine: params.voiceEngine,
      enableFoleySfx: params.enableFoleySfx,
      pages: storedPages,
      characters: params.characters,
    };

    if (saveEpoch !== draftMutationEpoch) return;
    await set(ACTIVE_DRAFT_KEY, payload, projectStore);
  } catch (err) {
    crashLogger.warn('storage.draft', 'Skipped IndexedDB auto-save (storage quota or memory pressure)', {
      err,
    });
  }
}

export async function getProjectDraftSummary(): Promise<ProjectDraftSummary | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const draft = await get<StoredProjectDraft>(ACTIVE_DRAFT_KEY, projectStore);
    if (!draft || !Array.isArray(draft.pages) || draft.pages.length === 0) {
      return null;
    }
    const panelCount = draft.pages.reduce((sum, p) => sum + (p.panels?.length || 0), 0);
    return {
      savedAtMs: draft.savedAtMs,
      movieTitle: draft.movieTitle || draft.pages[0]?.name || 'Untitled Motion Comic',
      pageCount: draft.pages.length,
      panelCount,
      speakerCount: Object.keys(draft.characters || {}).length,
    };
  } catch {
    return null;
  }
}

export async function loadProjectDraft(): Promise<RestoredProjectDraft | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const draft = await get<StoredProjectDraft>(ACTIVE_DRAFT_KEY, projectStore);
    if (!draft || !Array.isArray(draft.pages) || draft.pages.length === 0) {
      return null;
    }

    const restoredPages: ComicPage[] = [];
    for (const sp of draft.pages) {
      let imageUrl = sp.fallbackUrl || '';
      if (sp.imageBlob && sp.imageBlob.size > 0) {
        imageUrl = URL.createObjectURL(sp.imageBlob);
      }
      if (!imageUrl) continue;

      restoredPages.push({
        id: sp.id,
        name: sp.name,
        imageUrl,
        mimeType: sp.mimeType,
        width: sp.width,
        height: sp.height,
        status: sp.status,
        errorMessage: sp.errorMessage,
        pageSummary: sp.pageSummary,
        panels: sp.panels || [],
      });
    }

    if (restoredPages.length === 0) return null;

    // Migrate pre-v3 drafts (which defaulted to old q4 Kokoro/48kbps Neural) to Cinema Acting (Multi-Speaker)
    const migratedEngine: VoiceEngine =
      (draft.voiceSchemaVersion ?? 0) >= 3 && draft.voiceEngine
        ? draft.voiceEngine
        : 'gemini';

    return {
      movieTitle: draft.movieTitle || '',
      aspectRatio: draft.aspectRatio || '16:9',
      readingOrder: draft.readingOrder || 'ltr',
      visionModel: draft.visionModel || 'gemini-4-hydrogen',
      transitionSpeed: draft.transitionSpeed || 'cinematic',
      voiceEngine: migratedEngine,
      enableFoleySfx: Boolean(draft.enableFoleySfx),
      pages: restoredPages,
      characters: draft.characters || {},
    };
  } catch {
    return null;
  }
}

export async function clearProjectDraft(): Promise<void> {
  draftMutationEpoch += 1;
  if (typeof indexedDB === 'undefined') return;
  try {
    await del(ACTIVE_DRAFT_KEY, projectStore);
  } catch {
    // ignore
  }
}
