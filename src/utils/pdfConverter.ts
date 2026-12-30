/**
 * @fileoverview PDF, image, and sample comic conversion utilities powered by `pdfjs-dist`.
 *
 * Provides safe image decoding ({@link loadImageElement} with clean listener teardown, URL scheme
 * diagnostics, and zero-dimension rejection), 2K JPEG normalization, Vision API resizing, and
 * cropped panel thumbnail generation.
 */
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { ComicPage } from '../types/comic';
import { crashLogger } from './crashLogger';
import sampleNoirUrl from '../assets/images/sample_comic_noir_1797266413419.jpg';
import sampleMangaUrl from '../assets/images/sample_comic_manga_1797266415361.jpg';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface SampleComicSpec {
  id: string;
  title: string;
  subtitle: string;
  readingOrder: 'ltr' | 'rtl';
  imageUrl: string;
  pageName: string;
}

export const SAMPLE_COMICS: SampleComicSpec[] = [
  {
    id: 'noir',
    title: 'Sector Seven Noir',
    subtitle: 'Western 4-panel · Left to Right',
    readingOrder: 'ltr',
    imageUrl: sampleNoirUrl,
    pageName: 'Sector_Seven_Page_01.jpg',
  },
  {
    id: 'manga',
    title: 'Bridge of Mist',
    subtitle: 'Shonen Manga · Right to Left',
    readingOrder: 'rtl',
    imageUrl: sampleMangaUrl,
    pageName: 'Bridge_Of_Mist_Ch01.jpg',
  },
];

function createId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadImageElement(src: string, timeoutMs = 25_000): Promise<HTMLImageElement> {
  if (!src || typeof src !== 'string') {
    return Promise.reject(new Error('Image asset URL is missing or expired.'));
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = '';
      reject(new Error('Timed out while decoding image asset.'));
    }, timeoutMs);

    if (!src.startsWith('blob:') && !src.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        reject(new Error('Decoded image has invalid dimensions.'));
        return;
      }
      resolve(img);
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const scheme = src.includes(':') ? src.slice(0, src.indexOf(':') + 1) : 'relative';
      reject(new Error(`Failed to decode image asset (${scheme}).`));
    };
    img.src = src;
  });
}

function canvasToBlobUrl(canvas: HTMLCanvasElement, quality = 0.91): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode PDF page image.'));
          return;
        }
        resolve(URL.createObjectURL(blob));
      },
      'image/jpeg',
      quality
    );
  });
}

const MAX_PAGE_IMAGE_DIMENSION = 2048;
const MAX_PASSTHROUGH_BYTES = 2.2 * 1024 * 1024;

/**
 * Normalizes any raw comic image Blob/File into a memory-safe, cinema-grade (<=2048px)
 * Blob ObjectURL so uploading a folder of 50+ 4K/5K PNGs uses ~15MB instead of 5GB of VRAM.
 * Explicitly disposes ImageBitmap & GPU canvas backing stores immediately after each image.
 */
export async function normalizeImageBlobToPage(
  blob: Blob,
  name: string,
  mimeHint?: string
): Promise<ComicPage> {
  const mime = (mimeHint || blob.type || 'image/jpeg').toLowerCase();

  // Fast path using createImageBitmap when available (decodes off-thread & allows explicit .close()!)
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(blob);
      const srcW = bitmap.width;
      const srcH = bitmap.height;
      if (!srcW || !srcH) {
        throw new Error(`"${name}" has invalid zero dimensions.`);
      }

      const longest = Math.max(srcW, srcH);
      const isAlreadyCompactJpeg =
        (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/webp') &&
        longest <= MAX_PAGE_IMAGE_DIMENSION &&
        blob.size <= MAX_PASSTHROUGH_BYTES;

      if (isAlreadyCompactJpeg) {
        bitmap.close();
        bitmap = null;
        return {
          id: createId('page'),
          name,
          imageUrl: URL.createObjectURL(blob),
          mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
          width: srcW,
          height: srcH,
          status: 'idle',
          panels: [],
        };
      }

      const scale = longest > MAX_PAGE_IMAGE_DIMENSION ? MAX_PAGE_IMAGE_DIMENSION / longest : 1;
      const targetW = Math.max(16, Math.round(srcW * scale));
      const targetH = Math.max(16, Math.round(srcH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        canvas.width = 0;
        canvas.height = 0;
        throw new Error('Could not allocate 2D canvas for image normalization.');
      }

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      bitmap.close();
      bitmap = null;

      const normalizedUrl = await canvasToBlobUrl(canvas, 0.9);
      canvas.width = 0;
      canvas.height = 0;

      return {
        id: createId('page'),
        name,
        imageUrl: normalizedUrl,
        mimeType: 'image/jpeg',
        width: targetW,
        height: targetH,
        status: 'idle',
        panels: [],
      };
    } catch (bitmapErr) {
      if (bitmap) {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
      }
      // Fall through to HTMLImageElement decode path if createImageBitmap rejected an exotic color profile
      void bitmapErr;
    }
  }

  // Fallback path via HTMLImageElement + canvas downscale
  const rawObjectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(rawObjectUrl);
    const srcW = img.naturalWidth;
    const srcH = img.naturalHeight;
    if (!srcW || !srcH) {
      throw new Error(`"${name}" could not be decoded as a valid image.`);
    }

    const longest = Math.max(srcW, srcH);
    const isAlreadyCompactJpeg =
      (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/webp') &&
      longest <= MAX_PAGE_IMAGE_DIMENSION &&
      blob.size <= MAX_PASSTHROUGH_BYTES;

    if (isAlreadyCompactJpeg) {
      return {
        id: createId('page'),
        name,
        imageUrl: rawObjectUrl,
        mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
        width: srcW,
        height: srcH,
        status: 'idle',
        panels: [],
      };
    }

    const scale = longest > MAX_PAGE_IMAGE_DIMENSION ? MAX_PAGE_IMAGE_DIMENSION / longest : 1;
    const targetW = Math.max(16, Math.round(srcW * scale));
    const targetH = Math.max(16, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      return {
        id: createId('page'),
        name,
        imageUrl: rawObjectUrl,
        mimeType: mime,
        width: srcW,
        height: srcH,
        status: 'idle',
        panels: [],
      };
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const normalizedUrl = await canvasToBlobUrl(canvas, 0.9);
    canvas.width = 0;
    canvas.height = 0;
    URL.revokeObjectURL(rawObjectUrl);

    return {
      id: createId('page'),
      name,
      imageUrl: normalizedUrl,
      mimeType: 'image/jpeg',
      width: targetW,
      height: targetH,
      status: 'idle',
      panels: [],
    };
  } catch (err) {
    URL.revokeObjectURL(rawObjectUrl);
    throw err;
  }
}

export async function convertImageFileToPage(file: File): Promise<ComicPage> {
  if (file.size === 0) {
    throw new Error(`"${file.name}" is an empty (0-byte) file.`);
  }
  return normalizeImageBlobToPage(file, file.name, file.type || 'image/jpeg');
}

export async function convertUrlToPage(url: string, name: string): Promise<ComicPage> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not load sample comic (${response.status}).`);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(objectUrl);
    return {
      id: createId('page'),
      name,
      imageUrl: objectUrl,
      mimeType: blob.type || 'image/jpeg',
      width: img.naturalWidth,
      height: img.naturalHeight,
      status: 'idle',
      panels: [],
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export interface PdfConversionProgress {
  currentPage: number;
  totalPages: number;
  elapsedSec: number;
  etaSec: number | null;
  previewImageUrl?: string;
}

/**
 * Converts multi-page comic book PDFs into crisp ObjectURL-backed JPEG pages with live ETA metrics.
 * Uses Blob ObjectURLs to stay fast and memory-light even for 20+ page graphic novel issues.
 */
export async function convertPdfFileToPages(
  file: File,
  onProgress?: (progress: PdfConversionProgress) => void,
  shouldCancel?: () => boolean
): Promise<ComicPage[]> {
  const startTime = performance.now();
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });

  let pdf: Awaited<typeof loadingTask.promise>;
  try {
    pdf = await loadingTask.promise;
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const msg = err instanceof Error ? err.message : '';
    if (name === 'PasswordException' || /password/i.test(msg)) {
      throw new Error(`"${file.name}" is password-protected. Please unlock the PDF before importing.`);
    }
    throw new Error(`Could not read "${file.name}". The file may be corrupted or not a valid PDF.`);
  }

  const pages: ComicPage[] = [];
  const baseName = file.name.replace(/\.pdf$/i, '');

  try {
    let failedPages = 0;
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      if (shouldCancel?.()) break;

      let pdfPage: Awaited<ReturnType<typeof pdf.getPage>> | null = null;
      let canvas: HTMLCanvasElement | null = null;
      try {
        pdfPage = await pdf.getPage(pageNum);
        const baseViewport = pdfPage.getViewport({ scale: 1 });
        // Target ~2000px longest side so tight panel zooms remain razor sharp at 1080p
        const targetScale = Math.min(
          2.6,
          Math.max(1.4, 2048 / Math.max(1, Math.max(baseViewport.width, baseViewport.height)))
        );
        const viewport = pdfPage.getViewport({ scale: targetScale });

        canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Could not initialize 2D canvas context for PDF conversion.');
        }

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await pdfPage.render({
          canvasContext: ctx,
          viewport,
          canvas,
        }).promise;

        const width = canvas.width;
        const height = canvas.height;
        const imageUrl = await canvasToBlobUrl(canvas, 0.91);

        pages.push({
          id: createId('page'),
          name: `${baseName} — Page ${String(pageNum).padStart(2, '0')}`,
          imageUrl,
          mimeType: 'image/jpeg',
          width,
          height,
          status: 'idle',
          panels: [],
        });

        const elapsedSec = (performance.now() - startTime) / 1000;
        const avgPerPage = elapsedSec / Math.max(1, pages.length);
        const remainingPages = pdf.numPages - pageNum;
        onProgress?.({
          currentPage: pageNum,
          totalPages: pdf.numPages,
          elapsedSec,
          etaSec: remainingPages > 0 ? Math.max(1, Math.round(avgPerPage * remainingPages)) : 0,
          previewImageUrl: imageUrl,
        });
      } catch (pageErr) {
        failedPages += 1;
        crashLogger.warn('import.pdf', `Skipped corrupted page ${pageNum}/${pdf.numPages} in "${file.name}"`, {
          err: pageErr,
        });
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        pdfPage?.cleanup();
      }
    }

    if (pages.length === 0 && !shouldCancel?.()) {
      throw new Error(
        failedPages > 0
          ? `Could not render any pages from "${file.name}".`
          : `"${file.name}" contains no readable comic pages.`
      );
    }
  } finally {
    await pdf.cleanup().catch(() => {});
    await loadingTask.destroy().catch(() => {});
  }

  return pages;
}

/**
 * Produces a clean base64 payload (without data URL prefix) scaled to max 1600px
 * so Gemini Vision receives sharp lettering without oversized HTTP payloads.
 */
export async function prepareImageForVisionApi(
  imageUrl: string
): Promise<{ imageBase64: string; mimeType: string }> {
  const img = await loadImageElement(imageUrl);
  const maxDim = 1600;
  let targetW = img.naturalWidth;
  let targetH = img.naturalHeight;

  if (targetW > maxDim || targetH > maxDim) {
    const scale = maxDim / Math.max(targetW, targetH);
    targetW = Math.round(targetW * scale);
    targetH = Math.round(targetH * scale);
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas unavailable for image encoding.');
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);
  const encoded = canvas.toDataURL('image/jpeg', 0.9);
  canvas.width = 0;
  canvas.height = 0;
  const commaIdx = encoded.indexOf(',');
  return {
    imageBase64: commaIdx >= 0 ? encoded.slice(commaIdx + 1) : encoded,
    mimeType: 'image/jpeg',
  };
}

/**
 * Slices a single panel bounding box [ymin, xmin, ymax, xmax] (0..1000) out of a comic page
 * into a crisp lightweight JPEG thumbnail for the visual Storyboard Timeline.
 */
export async function renderCroppedPanelThumbnails(
  imageUrl: string,
  boxes: Array<[number, number, number, number]>
): Promise<string[]> {
  if (boxes.length === 0) return [];
  const img = await loadImageElement(imageUrl);
  const imgW = img.naturalWidth;
  const imgH = img.naturalHeight;

  return boxes.map(([ymin, xmin, ymax, xmax]) => {
    const sx = Math.max(0, Math.round((xmin / 1000) * imgW));
    const sy = Math.max(0, Math.round((ymin / 1000) * imgH));
    const sw = Math.max(16, Math.min(imgW - sx, Math.round(((xmax - xmin) / 1000) * imgW)));
    const sh = Math.max(16, Math.min(imgH - sy, Math.round(((ymax - ymin) / 1000) * imgH)));

    const maxThumbW = 360;
    const maxThumbH = 240;
    const scale = Math.min(maxThumbW / sw, maxThumbH / sh, 1);
    const dw = Math.max(24, Math.round(sw * scale));
    const dh = Math.max(24, Math.round(sh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return imageUrl;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
    const out = canvas.toDataURL('image/jpeg', 0.84);
    canvas.width = 0;
    canvas.height = 0;
    return out;
  });
}

