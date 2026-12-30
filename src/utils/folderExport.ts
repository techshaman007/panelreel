/**
 * @fileoverview Input filtering, natural sorting, nested folder grouping, and output saving utilities.
 *
 * Filters out 0-byte files, hidden/system files, and non-decodable formats (`.heic`, `.tiff`, `.psd`,
 * `.svg`) before canvas decode. Supports both File System Access API direct folder writes and
 * streaming `fflate` ZIP archive fallback.
 */
import { Zip, ZipPassThrough } from 'fflate';
import { crashLogger } from './crashLogger';

export interface OutputFolderDestination {
  mode: 'native_folder' | 'zip_folder';
  folderName: string;
  handle?: FileSystemDirectoryHandle;
  note?: string;
}

const SUPPORTED_EXT_RE = /\.(pdf|cbz|zip|png|jpe?g|webp|gif|avif)$/i;
const DECODABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const IGNORED_SYSTEM_FILES = new Set(['thumbs.db', 'desktop.ini', '.ds_store', 'icon\r']);

/**
 * Checks whether a File is a supported, browser-decodable comic input (PDF, CBZ/ZIP, or PNG/JPG/WebP/GIF/AVIF)
 * while strictly ignoring 0-byte files, hidden macOS/Windows system files, and non-decodable RAW/HEIC/TIFF/PSD/SVG files
 * that crash canvas decoding when uploading a folder full of images.
 */
export function isSupportedComicFile(file: File): boolean {
  const name = (file.name || '').trim();
  if (!name || name.startsWith('.') || name.startsWith('._')) return false;
  const lower = name.toLowerCase();
  if (IGNORED_SYSTEM_FILES.has(lower)) return false;
  if (typeof file.size === 'number' && file.size === 0) return false;

  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
  if (rel.includes('__MACOSX/') || rel.split('/').some((seg) => seg.startsWith('.'))) {
    return false;
  }

  // Always check extension first when present so unsupported formats like .heic/.tiff/.psd/.svg never sneak through
  if (/\.[a-z0-9]{2,6}$/i.test(lower)) {
    return SUPPORTED_EXT_RE.test(lower);
  }

  return (
    file.type === 'application/pdf' ||
    file.type === 'application/zip' ||
    DECODABLE_IMAGE_MIMES.has((file.type || '').toLowerCase())
  );
}

/**
 * Natural alphanumeric sort so "Issue_2.pdf" always precedes "Issue_10.pdf"
 * and nested folder paths stay grouped in exact chapter order.
 */
export function sortFilesNaturally(files: File[]): File[] {
  return [...files].sort((a, b) => {
    const pathA = (a as File & { webkitRelativePath?: string }).webkitRelativePath || a.name;
    const pathB = (b as File & { webkitRelativePath?: string }).webkitRelativePath || b.name;
    return pathA.localeCompare(pathB, undefined, { numeric: true, sensitivity: 'base' });
  });
}

export function filterAndSortComicFiles(files: FileList | File[]): File[] {
  return sortFilesNaturally(Array.from(files).filter(isSupportedComicFile));
}

export function isPdfOrArchiveFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    file.type === 'application/pdf' ||
    lower.endsWith('.pdf') ||
    lower.endsWith('.cbz') ||
    lower.endsWith('.zip')
  );
}

export interface GroupedComicJobInput {
  displayName: string;
  relativePath: string;
  files: File[];
  totalSizeBytes: number;
}

/**
 * Intelligently groups uploaded files for Batch Factory:
 * - Each PDF / CBZ / ZIP remains its own independent production job.
 * - Multiple comic images from the same folder (e.g. `Chapter_01/01.jpg..24.jpg`) are grouped
 *   into ONE cohesive multi-page comic issue job instead of creating 24 separate 1-page videos.
 */
export function groupFolderFilesIntoComicJobs(files: File[]): GroupedComicJobInput[] {
  const sorted = filterAndSortComicFiles(files);
  const result: GroupedComicJobInput[] = [];
  const imageGroups = new Map<string, { folderLabel: string; files: File[] }>();
  const groupInsertionOrder: Array<{ kind: 'archive'; file: File } | { kind: 'image_group'; key: string }> = [];

  for (const file of sorted) {
    if (isPdfOrArchiveFile(file)) {
      groupInsertionOrder.push({ kind: 'archive', file });
      continue;
    }

    const rel = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || '').replace(/\\/g, '/');
    const parts = rel.split('/').filter(Boolean);
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '__root_images__';
    const folderLabel =
      parts.length > 1
        ? parts[parts.length - 2]
        : deriveCleanMovieTitle(file.name);

    let bucket = imageGroups.get(parentPath);
    if (!bucket) {
      bucket = { folderLabel, files: [] };
      imageGroups.set(parentPath, bucket);
      groupInsertionOrder.push({ kind: 'image_group', key: parentPath });
    }
    bucket.files.push(file);
  }

  for (const token of groupInsertionOrder) {
    if (token.kind === 'archive') {
      const f = token.file;
      result.push({
        displayName: f.name,
        relativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
        files: [f],
        totalSizeBytes: f.size,
      });
    } else {
      const group = imageGroups.get(token.key);
      if (!group || group.files.length === 0) continue;
      const totalSizeBytes = group.files.reduce((sum, f) => sum + f.size, 0);
      const isMulti = group.files.length > 1;
      const name =
        token.key === '__root_images__'
          ? isMulti
            ? `${deriveCleanMovieTitle(group.files[0].name)} (${group.files.length} Pages)`
            : group.files[0].name
          : group.folderLabel;

      result.push({
        displayName: name,
        relativePath:
          token.key === '__root_images__'
            ? isMulti
              ? `${group.files.length} comic page images`
              : group.files[0].name
            : `${token.key}/ (${group.files.length} ${group.files.length === 1 ? 'image' : 'images'})`,
        files: group.files,
        totalSizeBytes,
      });
    }
  }

  return result;
}

interface WebkitFileSystemEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (success: (f: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitFileSystemEntry[]) => void,
      error?: (err: unknown) => void
    ) => void;
  };
}

const MAX_TRAVERSE_DEPTH = 8;
const MAX_TRAVERSE_FILES = 600;

async function readAllDirectoryEntries(
  reader: NonNullable<WebkitFileSystemEntry['createReader']> extends () => infer R ? R : never
): Promise<WebkitFileSystemEntry[]> {
  const all: WebkitFileSystemEntry[] = [];
  while (all.length < MAX_TRAVERSE_FILES * 2) {
    const batch = await new Promise<WebkitFileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function traverseEntry(
  entry: WebkitFileSystemEntry,
  collected: File[],
  depth = 0
): Promise<void> {
  if (depth > MAX_TRAVERSE_DEPTH || collected.length >= MAX_TRAVERSE_FILES) {
    return;
  }
  if (!entry.name || entry.name.startsWith('.') || entry.name === '__MACOSX') {
    return;
  }
  if (entry.isFile && entry.file) {
    await new Promise<void>((resolve) => {
      entry.file!(
        (file) => {
          if (isSupportedComicFile(file)) {
            try {
              Object.defineProperty(file, 'webkitRelativePath', {
                value: entry.fullPath.replace(/^\/+/, ''),
                configurable: true,
              });
            } catch {
              // ignore readonly property
            }
            collected.push(file);
          }
          resolve();
        },
        () => resolve()
      );
    });
    return;
  }

  if (entry.isDirectory && entry.createReader) {
    try {
      const reader = entry.createReader();
      const children = await readAllDirectoryEntries(reader);
      for (const child of children) {
        if (collected.length >= MAX_TRAVERSE_FILES) break;
        await traverseEntry(child, collected, depth + 1);
      }
    } catch (err) {
      crashLogger.warn('folder.traverse', `Failed reading directory "${entry.fullPath}"`, { err });
    }
  }
}

/**
 * Recursively extracts comic files from BOTH dropped individual files AND dropped folders
 * using DataTransferItem.webkitGetAsEntry(), sorted in natural alphanumeric order.
 */
export async function extractFilesFromDataTransfer(dataTransfer: DataTransfer): Promise<File[]> {
  const items = Array.from(dataTransfer.items || []);
  const entries: WebkitFileSystemEntry[] = [];

  for (const item of items) {
    const withEntry = item as DataTransferItem & {
      webkitGetAsEntry?: () => WebkitFileSystemEntry | null;
    };
    if (typeof withEntry.webkitGetAsEntry === 'function') {
      const entry = withEntry.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }

  if (entries.length > 0) {
    const collected: File[] = [];
    for (const entry of entries) {
      await traverseEntry(entry, collected, 0);
    }
    if (collected.length > 0) {
      crashLogger.info('folder.drop', `Extracted ${collected.length} supported files from dropped folder/items`);
      return sortFilesNaturally(collected);
    }
  }

  const fallback = filterAndSortComicFiles(dataTransfer.files);
  crashLogger.info('folder.drop', `Extracted ${fallback.length} supported files from dataTransfer.files`);
  return fallback;
}

/**
 * Checks whether the File System Access API directory picker is exposed in this browser.
 */
export function hasDirectoryPickerApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

/**
 * Prompts the user to pick a designated local Output Folder on disk via the File System Access API.
 * Gracefully falls back to a named Export Folder ZIP bundle when running inside a cross-origin
 * preview iframe or browser that restricts showDirectoryPicker.
 */
export async function chooseDesignatedOutputFolder(
  fallbackFolderName = 'PanelReel-Exports'
): Promise<OutputFolderDestination | null> {
  const win = window as Window & {
    showDirectoryPicker?: (opts?: {
      id?: string;
      mode?: 'read' | 'readwrite';
      startIn?: string;
    }) => Promise<FileSystemDirectoryHandle>;
  };

  if (typeof win.showDirectoryPicker === 'function') {
    try {
      const handle = await win.showDirectoryPicker({
        id: 'panelreel-output-folder',
        mode: 'readwrite',
      });
      return {
        mode: 'native_folder',
        folderName: handle.name || fallbackFolderName,
        handle,
        note: 'Direct-to-disk write active — videos save straight into this folder with zero popups.',
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      // User explicitly clicked Cancel
      if (name === 'AbortError') {
        return null;
      }
      // Sandboxed iframe / SecurityError -> gracefully activate Named Output Folder ZIP Pack mode!
      return {
        mode: 'zip_folder',
        folderName: fallbackFolderName,
        note: 'Browser preview restricts direct folder writes; videos will auto-bundle inside your named Output Folder ZIP.',
      };
    }
  }

  return {
    mode: 'zip_folder',
    folderName: fallbackFolderName,
    note: 'Videos will auto-bundle inside your named Output Folder ZIP for 1-click saving.',
  };
}

/**
 * Writes a finished Blob (MP4 or SRT) directly into the user's designated local folder.
 */
export async function writeBlobToOutputFolder(
  dirHandle: FileSystemDirectoryHandle,
  filename: string,
  blob: Blob
): Promise<boolean> {
  let writable: FileSystemWritableFileStream | null = null;
  try {
    const safeName = filename.replace(/[<>:"/\\|?*]+/g, '-');
    const fileHandle = await dirHandle.getFileHandle(safeName, { create: true });
    writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    writable = null;
    return true;
  } catch (err) {
    if (writable) {
      await writable.abort?.().catch(() => {});
    }
    console.warn(`Could not write "${filename}" directly to output folder:`, err);
    return false;
  }
}

export interface FolderZipEntry {
  filename: string;
  blob: Blob;
}

/**
 * Bundles multiple exported MP4s + SRTs inside a named root folder inside a fast store-only ZIP
 * (level 0 — zero recompression since H.264 MP4 is already compressed, so packing takes milliseconds).
 */
export async function buildOutputFolderZip(
  folderName: string,
  entries: FolderZipEntry[]
): Promise<{ blobUrl: string; filename: string; sizeBytes: number }> {
  const cleanFolder =
    folderName
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'PanelReel-Exports';

  const chunks: BlobPart[] = [];
  let zipError: Error | null = null;
  let finishResolve: (() => void) | null = null;
  const finishPromise = new Promise<void>((resolve) => {
    finishResolve = resolve;
  });

  const zipStream = new Zip((err, data, final) => {
    if (err) {
      zipError = err;
      finishResolve?.();
      return;
    }
    if (data && data.byteLength > 0) {
      const owned = new Uint8Array(data.byteLength);
      owned.set(data);
      chunks.push(owned);
    }
    if (final) {
      finishResolve?.();
    }
  });

  for (const entry of entries) {
    if (zipError) break;
    const safeFile = entry.filename.replace(/[<>:"/\\|?*]+/g, '-');
    const passFile = new ZipPassThrough(`${cleanFolder}/${safeFile}`);
    zipStream.add(passFile);
    const buf = new Uint8Array(await entry.blob.arrayBuffer());
    passFile.push(buf, true);
    // Yield between entries so large multi-video packs keep the UI responsive
    await new Promise((r) => setTimeout(r, 0));
  }

  zipStream.end();
  await finishPromise;
  if (zipError) {
    throw zipError;
  }

  const blob = new Blob(chunks, { type: 'application/zip' });
  return {
    blobUrl: URL.createObjectURL(blob),
    filename: `${cleanFolder}.zip`,
    sizeBytes: blob.size,
  };
}

export function triggerFileDownload(blobUrl: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

/**
 * Derives a clean, human-readable movie title from a comic filename.
 */
export function deriveCleanMovieTitle(filename: string): string {
  return (
    filename
      .replace(/\.(pdf|cbz|zip|png|jpe?g|webp)$/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Motion Comic'
  );
}
