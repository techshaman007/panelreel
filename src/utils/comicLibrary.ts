/**
 * @fileoverview Persistent multi-comic catalog backed by IndexedDB (`panelreel-comic-library-db`)
 * and synced to the server manifest file `library/comic-library.json` via `/api/library`.
 *
 * Safari safety invariant: never store raw `Blob` instances inside the catalog index record
 * (`catalog-index-v1`). Thumbnails are stored as compact JPEG `coverDataUrl` strings, and page
 * blobs live under separate `payload-<id>` keys capped at `80MB` / `180` pages per comic.
 */
import { createStore, del, get, set } from 'idb-keyval';
import { crashLogger } from './crashLogger';
import type {
  CharacterVoiceProfile,
  ComicPage,
  ReadingOrder,
} from '../types/comic';

export type LibrarySourceType = 'pdf' | 'archive' | 'folder' | 'images' | 'sample';

export interface LibraryComicSummary {
  id: string;
  title: string;
  sourceType: LibrarySourceType;
  sourceNames: string[];
  pageCount: number;
  panelCount: number;
  speakerCount: number;
  totalSizeBytes: number;
  readingOrder: ReadingOrder;
  uploadedAtMs: number;
  lastOpenedAtMs: number;
  coverDataUrl?: string | null;
  coverBlob?: Blob | null;
  hasSavedPages: boolean;
}

export interface LibraryManifestRecord {
  id: string;
  title: string;
  sourceType: LibrarySourceType;
  sourceNames: string[];
  pageCount: number;
  panelCount: number;
  speakerCount: number;
  totalSizeBytes: number;
  readingOrder: ReadingOrder;
  uploadedAt: string;
  lastOpenedAt: string;
  hasSavedPages: boolean;
}

export interface LibraryManifestFile {
  version: 1;
  updatedAt: string;
  comics: LibraryManifestRecord[];
}

interface StoredLibraryPage {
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

interface StoredLibraryPayload {
  id: string;
  pages: StoredLibraryPage[];
  characters: Record<string, CharacterVoiceProfile>;
}

const libraryStore = createStore('panelreel-comic-library-db', 'comics');
const LIBRARY_INDEX_KEY = 'catalog-index-v1';
const payloadKey = (id: string) => `payload-${id}`;

const MAX_LIBRARY_ITEMS = 500;
const MAX_PAYLOAD_BYTES = 80 * 1024 * 1024; // 80 MB cap per comic entry
const MAX_PAYLOAD_PAGES = 180;
const COVER_MAX_WIDTH = 360;

/**
 * Generates a compact, stable ID so re-uploading the same comic updates its entry cleanly.
 */
export function buildLibraryEntryId(
  title: string,
  sourceNames: string[],
  pageCount: number,
  totalSizeBytes: number
): string {
  const seed = `${title.trim().toLowerCase()}|${sourceNames.slice(0, 6).join(',').toLowerCase()}|${pageCount}|${totalSizeBytes}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `comic_${(hash >>> 0).toString(36)}`;
}

export function inferLibrarySourceType(files: File[], isSample = false): LibrarySourceType {
  if (isSample) return 'sample';
  if (files.length === 0) return 'images';
  const hasRelFolder = files.some((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    return rel.replace(/\\/g, '/').includes('/');
  });
  const lowerNames = files.map((f) => f.name.toLowerCase());
  const allPdf = lowerNames.every((n) => n.endsWith('.pdf'));
  const allArchive = lowerNames.every((n) => n.endsWith('.cbz') || n.endsWith('.zip'));
  if (allPdf) return 'pdf';
  if (allArchive) return 'archive';
  if (hasRelFolder) return 'folder';
  return 'images';
}

async function fetchBlobSafe(url: string): Promise<Blob | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

async function createCoverDataUrl(imageUrl: string): Promise<string | null> {
  if (typeof document === 'undefined' || !imageUrl) return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      if (!imageUrl.startsWith('blob:') && !imageUrl.startsWith('data:')) {
        el.crossOrigin = 'anonymous';
      }
      const timer = window.setTimeout(() => {
        el.onload = null;
        el.onerror = null;
        el.src = '';
        reject(new Error('Cover thumbnail timeout'));
      }, 8000);
      el.onload = () => {
        window.clearTimeout(timer);
        el.onload = null;
        el.onerror = null;
        resolve(el);
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        el.onload = null;
        el.onerror = null;
        reject(new Error('Cover thumbnail decode error'));
      };
      el.src = imageUrl;
    });

    if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
    const scale = Math.min(1, COVER_MAX_WIDTH / img.naturalWidth);
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }
    ctx.fillStyle = '#09090B';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    canvas.width = 0;
    canvas.height = 0;
    return dataUrl;
  } catch {
    return null;
  }
}

export function toLibraryManifestFile(items: LibraryComicSummary[]): LibraryManifestFile {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    comics: items.map((item) => ({
      id: item.id,
      title: item.title,
      sourceType: item.sourceType,
      sourceNames: item.sourceNames,
      pageCount: item.pageCount,
      panelCount: item.panelCount,
      speakerCount: item.speakerCount,
      totalSizeBytes: item.totalSizeBytes,
      readingOrder: item.readingOrder,
      uploadedAt: new Date(item.uploadedAtMs).toISOString(),
      lastOpenedAt: new Date(item.lastOpenedAtMs).toISOString(),
      hasSavedPages: item.hasSavedPages,
    })),
  };
}

let syncQueueTail: Promise<void> = Promise.resolve();

/**
 * Syncs the lightweight JSON catalog to `library/comic-library.json` on the server
 * so an always-current library file exists on disk as well as in the browser.
 */
export function syncLibraryManifestToServer(items: LibraryComicSummary[]): void {
  if (typeof window === 'undefined') return;
  const manifest = toLibraryManifestFile(items);
  syncQueueTail = syncQueueTail
    .then(async () => {
      await fetch('/api/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(manifest),
      });
    })
    .catch(() => {
      // Non-fatal if offline or server busy
    });
}

export function downloadLibraryManifestFile(items: LibraryComicSummary[]): void {
  const manifest = toLibraryManifestFile(items);
  const json = JSON.stringify(manifest, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'comic-library.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function loadComicLibraryIndex(): Promise<LibraryComicSummary[]> {
  if (typeof indexedDB === 'undefined') return [];
  try {
    const local = await get<LibraryComicSummary[]>(LIBRARY_INDEX_KEY, libraryStore);
    const items = Array.isArray(local) ? local : [];
    items.sort((a, b) => b.lastOpenedAtMs - a.lastOpenedAtMs);
    return items;
  } catch {
    return [];
  }
}

async function saveComicLibraryIndex(items: LibraryComicSummary[]): Promise<LibraryComicSummary[]> {
  const capped = [...items]
    .sort((a, b) => b.lastOpenedAtMs - a.lastOpenedAtMs)
    .slice(0, MAX_LIBRARY_ITEMS)
    .map((item) => ({ ...item, coverBlob: undefined }));
  if (typeof indexedDB !== 'undefined') {
    try {
      await set(LIBRARY_INDEX_KEY, capped, libraryStore);
    } catch (err) {
      // Fallback: strip cover thumbnails if Safari storage quota is extremely tight
      try {
        const metadataOnly = capped.map((item) => ({ ...item, coverDataUrl: null, coverBlob: undefined }));
        await set(LIBRARY_INDEX_KEY, metadataOnly, libraryStore);
      } catch {
        crashLogger.warn('library.save', 'Could not persist library index to IndexedDB', { err });
      }
    }
  }
  syncLibraryManifestToServer(capped);
  return capped;
}

/**
 * Adds or updates a comic in the persistent Library along with its cover thumbnail
 * and (when within the memory budget) its page blobs & analyzed panels/voices.
 */
export async function upsertComicInLibrary(params: {
  id?: string;
  title: string;
  sourceType: LibrarySourceType;
  sourceNames: string[];
  totalSizeBytes: number;
  readingOrder: ReadingOrder;
  pages?: ComicPage[];
  characters?: Record<string, CharacterVoiceProfile>;
  pageCountOverride?: number;
  panelCountOverride?: number;
  speakerCountOverride?: number;
}): Promise<LibraryComicSummary[]> {
  const pages = params.pages ?? [];
  const pageCount = params.pageCountOverride ?? pages.length;
  const panelCount =
    params.panelCountOverride ?? pages.reduce((sum, p) => sum + (p.panels?.length || 0), 0);
  const speakerCount =
    params.speakerCountOverride ?? Object.keys(params.characters || {}).length;

  const entryId =
    params.id ||
    buildLibraryEntryId(params.title, params.sourceNames, pageCount, params.totalSizeBytes);

  const existingList = await loadComicLibraryIndex();
  const prev = existingList.find((item) => item.id === entryId);

  let coverDataUrl: string | null = prev?.coverDataUrl ?? null;
  if (!coverDataUrl && pages[0]?.imageUrl) {
    coverDataUrl = await createCoverDataUrl(pages[0].imageUrl);
  }

  let hasSavedPages = prev?.hasSavedPages ?? false;

  // Persist page blobs & panels safely when pages are provided
  if (typeof indexedDB !== 'undefined' && pages.length > 0) {
    try {
      const storedPages: StoredLibraryPage[] = [];
      let bytes = 0;
      let capped = false;

      for (let i = 0; i < pages.length && i < MAX_PAYLOAD_PAGES; i++) {
        const pg = pages[i];
        let blob: Blob | null = null;
        if (!capped) {
          const fetched = await fetchBlobSafe(pg.imageUrl);
          if (fetched && fetched.size > 0) {
            if (bytes + fetched.size <= MAX_PAYLOAD_BYTES) {
              blob = fetched;
              bytes += fetched.size;
            } else {
              capped = true;
            }
          }
        }
        if (blob || !pg.imageUrl.startsWith('blob:')) {
          storedPages.push({
            id: pg.id,
            name: pg.name,
            imageBlob: blob,
            fallbackUrl: pg.imageUrl.startsWith('blob:') ? undefined : pg.imageUrl,
            mimeType: pg.mimeType,
            width: pg.width,
            height: pg.height,
            status: pg.status === 'analyzing' ? 'idle' : pg.status,
            errorMessage: pg.errorMessage,
            pageSummary: pg.pageSummary,
            panels: pg.panels || [],
          });
        }
        if (i % 6 === 5) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      if (storedPages.length > 0) {
        const payload: StoredLibraryPayload = {
          id: entryId,
          pages: storedPages,
          characters: params.characters || {},
        };
        await set(payloadKey(entryId), payload, libraryStore);
        hasSavedPages = true;
      }
    } catch (err) {
      crashLogger.warn('library.payload', 'Skipped saving full comic blobs to library', {
        title: params.title,
        err,
      });
    }
  }

  const now = Date.now();
  const nextEntry: LibraryComicSummary = {
    id: entryId,
    title: params.title.trim() || 'Untitled Comic',
    sourceType: params.sourceType,
    sourceNames: params.sourceNames.slice(0, 120),
    pageCount,
    panelCount,
    speakerCount,
    totalSizeBytes: Math.max(0, params.totalSizeBytes),
    readingOrder: params.readingOrder,
    uploadedAtMs: prev?.uploadedAtMs ?? now,
    lastOpenedAtMs: now,
    coverDataUrl,
    hasSavedPages,
  };

  const merged = [nextEntry, ...existingList.filter((item) => item.id !== entryId)];
  return saveComicLibraryIndex(merged);
}

export async function loadComicFromLibrary(entryId: string): Promise<{
  summary: LibraryComicSummary;
  pages: ComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
} | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const items = await loadComicLibraryIndex();
    const summary = items.find((i) => i.id === entryId);
    if (!summary) return null;

    const payload = await get<StoredLibraryPayload>(payloadKey(entryId), libraryStore);
    if (!payload || !Array.isArray(payload.pages) || payload.pages.length === 0) {
      return null;
    }

    const restoredPages: ComicPage[] = [];
    for (const sp of payload.pages) {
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

    // Bump last-opened timestamp
    const touched = items.map((i) =>
      i.id === entryId ? { ...i, lastOpenedAtMs: Date.now() } : i
    );
    void saveComicLibraryIndex(touched);

    return {
      summary,
      pages: restoredPages,
      characters: payload.characters || {},
    };
  } catch (err) {
    crashLogger.warn('library.load', 'Failed to load comic from library', { entryId, err });
    return null;
  }
}

export async function renameComicInLibrary(
  entryId: string,
  newTitle: string
): Promise<LibraryComicSummary[]> {
  const clean = newTitle.trim();
  const items = await loadComicLibraryIndex();
  if (!clean) return items;
  const updated = items.map((i) => (i.id === entryId ? { ...i, title: clean } : i));
  return saveComicLibraryIndex(updated);
}

export async function removeComicFromLibrary(entryId: string): Promise<LibraryComicSummary[]> {
  const items = await loadComicLibraryIndex();
  const updated = items.filter((i) => i.id !== entryId);
  if (typeof indexedDB !== 'undefined') {
    try {
      await del(payloadKey(entryId), libraryStore);
    } catch {
      // ignore
    }
  }
  return saveComicLibraryIndex(updated);
}

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
