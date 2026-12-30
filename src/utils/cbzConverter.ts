/**
 * @fileoverview Multi-page `.cbz` and `.zip` comic archive extractor using `fflate`.
 *
 * Enforces safety limits (`400` images, `80MB` per entry, `450MB` total uncompressed),
 * skips macOS metadata (`__MACOSX/`, `._*`), sorts naturally (`page_2` before `page_10`),
 * and normalizes each image to a memory-safe 2K JPEG {@link ComicPage} ObjectURL.
 */
import { unzip } from 'fflate';
import type { ComicPage } from '../types/comic';
import { normalizeImageBlobToPage } from './pdfConverter';

export interface ArchiveExtractionProgress {
  currentPage: number;
  totalPages: number;
  elapsedSec: number;
  etaSec: number;
  previewImageUrl?: string;
}

const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|gif|avif)$/i;
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function inferImageMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

function isComicImageEntry(entryPath: string): boolean {
  if (!entryPath || entryPath.endsWith('/')) return false;
  const normalized = entryPath.replace(/\\/g, '/');
  if (normalized.includes('__MACOSX/')) return false;
  const baseName = normalized.split('/').pop() || '';
  if (baseName.startsWith('.') || baseName.startsWith('._')) return false;
  return IMAGE_EXT_REGEX.test(baseName);
}

const MAX_ARCHIVE_IMAGES = 400;
const MAX_SINGLE_ENTRY_BYTES = 80 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 450 * 1024 * 1024;

function unzipArchiveAsync(data: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    let acceptedCount = 0;
    let estimatedTotalBytes = 0;
    unzip(
      data,
      {
        filter: (file) => {
          if (!isComicImageEntry(file.name)) return false;
          if (acceptedCount >= MAX_ARCHIVE_IMAGES) return false;
          const origSize = Number.isFinite(file.originalSize) ? Math.max(0, file.originalSize) : 0;
          if (origSize > MAX_SINGLE_ENTRY_BYTES) return false;
          if (estimatedTotalBytes + origSize > MAX_TOTAL_ARCHIVE_BYTES) return false;
          acceptedCount += 1;
          estimatedTotalBytes += origSize;
          return true;
        },
      },
      (err, unzipped) => {
        if (err) {
          reject(new Error(`Could not unpack comic archive: ${err.message || 'Corrupted ZIP/CBZ file.'}`));
          return;
        }
        resolve(unzipped);
      }
    );
  });
}

/**
 * Extracts multi-page `.cbz` and `.zip` comic book archives off the main thread using
 * 101arrowz/fflate, sorts pages in natural numeric order (page_2 before page_10),
 * normalizes oversized scans to 2K JPEG, and emits memory-safe Blob ObjectURLs with live ETA.
 */
export async function convertComicArchiveToPages(
  file: File,
  onProgress?: (progress: ArchiveExtractionProgress) => void,
  shouldCancel?: () => boolean
): Promise<ComicPage[]> {
  const startTime = performance.now();
  const rawBuffer = await file.arrayBuffer();
  if (shouldCancel?.()) return [];

  const entries = await unzipArchiveAsync(new Uint8Array(rawBuffer));
  if (shouldCancel?.()) return [];

  const sortedNames = Object.keys(entries)
    .filter((name) => entries[name] && entries[name].byteLength > 0 && isComicImageEntry(name))
    .sort((a, b) => NATURAL_COLLATOR.compare(a, b));

  if (sortedNames.length === 0) {
    throw new Error(
      `"${file.name}" does not contain any supported comic page images (PNG, JPG, or WebP).`
    );
  }

  const baseTitle = file.name.replace(/\.(cbz|zip)$/i, '');
  const pages: ComicPage[] = [];

  for (let i = 0; i < sortedNames.length; i++) {
    if (shouldCancel?.()) break;

    const entryName = sortedNames[i];
    const bytes = entries[entryName];
    const mimeType = inferImageMimeType(entryName);
    const cleanBytes = new Uint8Array(bytes.byteLength);
    cleanBytes.set(bytes);
    // Release uncompressed entry reference immediately before decoding
    delete entries[entryName];

    const blob = new Blob([cleanBytes.buffer], { type: mimeType });

    try {
      const page = await normalizeImageBlobToPage(
        blob,
        `${baseTitle} — Page ${String(i + 1).padStart(2, '0')}`,
        mimeType
      );
      pages.push(page);

      const elapsedSec = (performance.now() - startTime) / 1000;
      const done = i + 1;
      const avgPerPage = elapsedSec / done;
      const remaining = sortedNames.length - done;
      onProgress?.({
        currentPage: done,
        totalPages: sortedNames.length,
        elapsedSec,
        etaSec: Math.max(0, Math.round(avgPerPage * remaining)),
        previewImageUrl: page.imageUrl,
      });

      // Yield briefly every 2 pages so UI remains smooth & GC can reclaim temporary buffers
      if (i % 2 === 1) {
        await new Promise((r) => setTimeout(r, 0));
      }
    } catch {
      // Skip individual corrupted archive images cleanly
    }
  }

  if (pages.length === 0 && !shouldCancel?.()) {
    throw new Error(`Could not decode any comic page images from "${file.name}".`);
  }

  return pages;
}
