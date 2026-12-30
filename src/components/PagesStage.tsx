/**
 * @fileoverview Page management stage for importing PDFs, CBZ/ZIP archives, images, folders,
 * or built-in sample comics, reordering/removing pages, and launching Vision analysis.
 */
import React, { useRef, useState } from 'react';
import {
  Upload,
  ScanSearch,
  Trash2,
  ArrowUp,
  ArrowDown,
  RotateCcw,
  SlidersHorizontal,
  Play,
  FileWarning,
  Loader2,
  BookOpen,
  Clapperboard,
  FolderUp,
} from 'lucide-react';
import type { ComicPage, ProcessingOverlayState, ReadingOrder } from '../types/comic';
import {
  SAMPLE_COMICS,
  convertImageFileToPage,
  convertPdfFileToPages,
  convertUrlToPage,
  type SampleComicSpec,
} from '../utils/pdfConverter';
import { convertComicArchiveToPages } from '../utils/cbzConverter';
import {
  extractFilesFromDataTransfer,
  filterAndSortComicFiles,
  isPdfOrArchiveFile,
  isSupportedComicFile,
} from '../utils/folderExport';
import { crashLogger } from '../utils/crashLogger';
import { ProcessingTheater } from './ProcessingTheater';

interface PagesStageProps {
  pages: ComicPage[];
  readingOrder: ReadingOrder;
  processingState: ProcessingOverlayState;
  onUpdateProcessing: (state: ProcessingOverlayState) => void;
  onCancelProcessing: () => void;
  onAddPages: (
    newPages: ComicPage[],
    suggestedOrder?: ReadingOrder,
    autoProduce?: boolean
  ) => void;
  onRemovePage: (pageId: string) => void;
  onMovePage: (index: number, direction: -1 | 1) => void;
  onAnalyzePage: (pageId: string) => Promise<void>;
  onAnalyzeAll: (autoOpenPlayer?: boolean) => Promise<void>;
  onOpenPanelEditor: (pageId: string) => void;
  onOpenPlayer: () => void;
  isBatchAnalyzing: boolean;
}

export const PagesStage: React.FC<PagesStageProps> = ({
  pages,
  readingOrder,
  processingState,
  onUpdateProcessing,
  onCancelProcessing,
  onAddPages,
  onRemovePage,
  onMovePage,
  onAnalyzePage,
  onAnalyzeAll,
  onOpenPanelEditor,
  onOpenPlayer,
  isBatchAnalyzing,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const pdfCancelRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [loadingSampleId, setLoadingSampleId] = useState<string | null>(null);
  const [brokenSamples, setBrokenSamples] = useState<Record<string, boolean>>({});
  const [autoProduceOnDrop, setAutoProduceOnDrop] = useState(true);

  const handleCancelLocalOrBatch = () => {
    pdfCancelRef.current = true;
    onCancelProcessing();
  };

  const processFiles = async (fileList: FileList | File[]) => {
    const rawFiles = Array.from(fileList);
    if (rawFiles.length === 0) return;
    const files = filterAndSortComicFiles(rawFiles);
    const rejected = rawFiles.filter((f) => !isSupportedComicFile(f));
    if (files.length === 0) {
      setUploadError(
        `Unsupported file(s) (${rejected
          .slice(0, 2)
          .map((f) => f.name)
          .join(', ')}). Please upload PDF, CBZ, ZIP, PNG, JPG, or WebP comic files.`
      );
      return;
    }

    setUploadError(null);
    pdfCancelRef.current = false;
    const added: ComicPage[] = [];
    const failedNames: string[] = [];
    const totalImages = files.filter((f) => !isPdfOrArchiveFile(f)).length;
    let processedImages = 0;
    const imageStartMs = performance.now();

    crashLogger.info('pages.import.start', `PagesStage importing ${files.length} supported file(s)`);

    try {
      for (const file of files) {
        if (pdfCancelRef.current) break;
        const lower = file.name.toLowerCase();
        try {
          if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
            onUpdateProcessing({
              active: true,
              phase: 'pdf',
              title: `Extracting ${file.name}`,
              detail: 'Preparing high-resolution comic plates for panel framing...',
              completed: 0,
              total: 1,
              elapsedSec: 0,
              etaSec: null,
              canCancel: true,
            });

            const pdfPages = await convertPdfFileToPages(
              file,
              (prog) => {
                onUpdateProcessing({
                  active: true,
                  phase: 'pdf',
                  title: `Extracting ${file.name}`,
                  detail: `Rendering page ${prog.currentPage} of ${prog.totalPages} at cinema resolution`,
                  completed: prog.currentPage,
                  total: prog.totalPages,
                  elapsedSec: prog.elapsedSec,
                  etaSec: prog.etaSec,
                  previewImageUrl: prog.previewImageUrl,
                  canCancel: true,
                });
              },
              () => pdfCancelRef.current
            );
            added.push(...pdfPages);
          } else if (lower.endsWith('.cbz') || lower.endsWith('.zip')) {
            onUpdateProcessing({
              active: true,
              phase: 'pdf',
              title: `Unpacking ${file.name}`,
              detail: 'Decompressing multi-page comic archive off main thread...',
              completed: 0,
              total: 1,
              elapsedSec: 0,
              etaSec: null,
              canCancel: true,
            });

            const archivePages = await convertComicArchiveToPages(
              file,
              (prog) => {
                onUpdateProcessing({
                  active: true,
                  phase: 'pdf',
                  title: `Unpacking ${file.name}`,
                  detail: `Extracted page ${prog.currentPage} of ${prog.totalPages} in natural order`,
                  completed: prog.currentPage,
                  total: prog.totalPages,
                  elapsedSec: prog.elapsedSec,
                  etaSec: prog.etaSec,
                  previewImageUrl: prog.previewImageUrl,
                  canCancel: true,
                });
              },
              () => pdfCancelRef.current
            );
            added.push(...archivePages);
          } else {
            if (totalImages > 1) {
              const elapsedSec = (performance.now() - imageStartMs) / 1000;
              const avg = processedImages > 0 ? elapsedSec / processedImages : 0.12;
              onUpdateProcessing({
                active: true,
                phase: 'pdf',
                title: `Importing Comic Images (${processedImages + 1} of ${totalImages})`,
                detail: `Optimizing "${file.name}" to memory-safe cinema plate...`,
                completed: processedImages,
                total: totalImages,
                elapsedSec,
                etaSec: Math.max(1, Math.round((totalImages - processedImages) * avg)),
                previewImageUrl: added[added.length - 1]?.imageUrl,
                canCancel: true,
              });
            }

            const page = await convertImageFileToPage(file);
            added.push(page);
            processedImages += 1;

            if (processedImages % 2 === 0) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }
        } catch (fileErr) {
          failedNames.push(file.name);
          crashLogger.warn('pages.import.fileError', `Skipped unreadable file "${file.name}"`, {
            err: fileErr,
          });
        }
      }

      if (failedNames.length > 0) {
        setUploadError(
          added.length > 0
            ? `Imported ${added.length} pages cleanly. Skipped ${failedNames.length} unreadable file(s): ${failedNames.slice(0, 3).join(', ')}.`
            : `Could not decode ${failedNames.length} file(s): ${failedNames.slice(0, 3).join(', ')}.`
        );
      }

      if (added.length > 0 && !pdfCancelRef.current) {
        onAddPages(added, undefined, autoProduceOnDrop);
      }
    } catch (err) {
      crashLogger.error('pages.import.fatal', 'PagesStage import failed', { err });
      setUploadError(err instanceof Error ? err.message : 'Failed to import comic files.');
    } finally {
      if (!autoProduceOnDrop || added.length === 0 || pdfCancelRef.current) {
        onUpdateProcessing({
          active: false,
          phase: 'pdf',
          title: '',
          detail: '',
          completed: 0,
          total: 0,
          elapsedSec: 0,
          etaSec: null,
        });
      }
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleLoadSample = async (sample: SampleComicSpec) => {
    setUploadError(null);
    setLoadingSampleId(sample.id);
    try {
      const page = await convertUrlToPage(sample.imageUrl, sample.pageName);
      onAddPages([page], sample.readingOrder, autoProduceOnDrop);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to load sample page.');
    } finally {
      setLoadingSampleId(null);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const extracted = await extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.length > 0) {
      void processFiles(extracted);
    }
  };

  const pendingOrIdleCount = pages.filter((p) => p.status === 'idle' || p.status === 'error').length;
  const totalPanels = pages.reduce((sum, p) => sum + p.panels.length, 0);

  return (
    <div className="mx-auto max-w-[1440px] px-6 py-8 space-y-6">
      {/* Live Processing & ETA Visual Theater */}
      {processingState.active && (
        <ProcessingTheater state={processingState} onCancel={handleCancelLocalOrBatch} />
      )}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 items-start">
        {/* Main Column: Upload & Storyboard */}
        <section className="lg:col-span-8 space-y-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-1.5">
              <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-white text-balance">
                Comic Issue & Page Manager
              </h1>
              <p className="text-sm text-[#959BA9] max-w-2xl">
                Import multi-page comic book PDFs or high-resolution page scans. Every panel is framed in{' '}
                {readingOrder === 'rtl' ? 'Manga right-to-left' : 'Western left-to-right'} reading order, and characters are cast automatically by visual age and gender.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <label className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-xs text-[#C5CAD6] cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoProduceOnDrop}
                  onChange={(e) => setAutoProduceOnDrop(e.target.checked)}
                  className="accent-[#D99B43] cursor-pointer"
                />
                <span>Auto-cut on upload</span>
              </label>

              {pages.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void onAnalyzeAll(true)}
                    disabled={isBatchAnalyzing || processingState.active}
                    className="flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {isBatchAnalyzing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Clapperboard className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {isBatchAnalyzing
                        ? 'Directing Issue...'
                        : pendingOrIdleCount > 0
                          ? `Direct & Watch ${pendingOrIdleCount === pages.length ? 'Issue' : `(${pendingOrIdleCount} Pending)`}`
                          : 'Re-Direct Issue'}
                    </span>
                  </button>

                  {totalPanels > 0 && (
                    <button
                      type="button"
                      onClick={onOpenPlayer}
                      className="flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/[0.09] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      <span>Open Studio</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Apple-Grade Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`group flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-11 text-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] ${
              isDragging
                ? 'border-[#D99B43] bg-[#D99B43]/10'
                : 'border-white/[0.14] bg-[#111216] hover:border-white/[0.28] hover:bg-[#15171D]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,application/pdf,.pdf,.cbz,.zip,application/zip"
              multiple
              onChange={(e) => {
                if (e.target.files) {
                  void processFiles(e.target.files);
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
                  void processFiles(Array.from(e.target.files));
                  e.target.value = '';
                }
              }}
              className="hidden"
            />
            <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-[#D1D5DB] group-hover:text-white transition-colors">
              <Upload className="h-5 w-5" aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-white">
              Drop 1 or multiple PDFs, an entire folder, CBZ archive, or page images here
            </p>
            <p className="mt-1.5 text-xs text-[#8C92A4]">
              Natural chapter ordering · PDFs link seamlessly onto your timeline · Character voices stay consistent across every page
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  fileInputRef.current?.click();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] transition-colors cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add PDFs / Pages</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  folderInputRef.current?.click();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.16] bg-white/[0.06] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-white/[0.12] transition-colors cursor-pointer"
              >
                <FolderUp className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
                <span>Upload Folder</span>
              </button>
            </div>
          </div>

          {uploadError && (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-xl border border-red-500/25 bg-red-950/30 px-4 py-3 text-sm text-red-200"
            >
              <FileWarning className="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
              <span>{uploadError}</span>
            </div>
          )}

          {/* Uploaded Pages Storyboard */}
          {pages.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#111216] px-6 py-10 text-center">
              <p className="text-sm font-medium text-[#E5E7EB]">Your issue timeline is empty</p>
              <p className="mt-1 text-xs text-[#8C92A4]">
                Upload a multi-page PDF comic above, or load a sample page on the right to preview automated direction and voice casting.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#111216]">
              {pages.map((page, index) => {
                const lineCount = page.panels.reduce((acc, p) => acc + p.dialogue_sequence.length, 0);
                return (
                  <div
                    key={page.id}
                    className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex items-start gap-4 min-w-0">
                      <button
                        type="button"
                        onClick={() => onOpenPanelEditor(page.id)}
                        className="relative h-24 w-18 shrink-0 overflow-hidden rounded-md border border-white/[0.12] bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer"
                        title="Open in Frame Editor"
                      >
                        <img
                          src={page.imageUrl}
                          alt={page.name}
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                        <span className="absolute left-1 top-1 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white tabular-nums">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                      </button>

                      <div className="min-w-0 space-y-1">
                        <h2 className="truncate text-sm font-semibold text-white">
                          {page.name}
                        </h2>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-[#8C92A4] tabular-nums">
                          <span>
                            {page.width}×{page.height}px
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              page.status === 'done'
                                ? 'text-[#D99B43]'
                                : page.status === 'error'
                                  ? 'text-red-400'
                                  : ''
                            }
                          >
                            {page.status === 'analyzing' && 'Directing panels & casting characters...'}
                            {page.status === 'idle' && 'Queued for analysis'}
                            {page.status === 'done' &&
                              `${page.panels.length} ${page.panels.length === 1 ? 'panel' : 'panels'} · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`}
                            {page.status === 'error' && 'Analysis failed'}
                          </span>
                        </div>

                        {page.pageSummary && page.status === 'done' && (
                          <p className="line-clamp-2 text-xs text-[#A1A7B6]">{page.pageSummary}</p>
                        )}

                        {page.status === 'error' && page.errorMessage && (
                          <p className="text-xs text-red-400">{page.errorMessage}</p>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void onAnalyzePage(page.id)}
                        disabled={page.status === 'analyzing' || isBatchAnalyzing}
                        className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-45 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {page.status === 'analyzing' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D99B43]" aria-hidden="true" />
                        ) : page.status === 'done' ? (
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {page.status === 'analyzing'
                            ? 'Directing...'
                            : page.status === 'done'
                              ? 'Re-Scan'
                              : 'Analyze Page'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => onOpenPanelEditor(page.id)}
                        className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Frame Editor</span>
                      </button>

                      <div className="flex items-center border-l border-white/[0.08] pl-2 gap-1">
                        <button
                          type="button"
                          onClick={() => onMovePage(index, -1)}
                          disabled={index === 0}
                          aria-label="Move page earlier"
                          className="rounded-md p-1.5 text-[#8C92A4] hover:bg-white/[0.08] hover:text-white disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onMovePage(index, 1)}
                          disabled={index === pages.length - 1}
                          aria-label="Move page later"
                          className="rounded-md p-1.5 text-[#8C92A4] hover:bg-white/[0.08] hover:text-white disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemovePage(page.id)}
                          aria-label={`Remove ${page.name}`}
                          className="rounded-md p-1.5 text-[#8C92A4] hover:bg-red-950/60 hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right Column: Sample Comic Pages & White-Glove Pipeline */}
        <aside className="lg:col-span-4 space-y-6">
          <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-5 space-y-4">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Sample Comic Plates
              </h2>
              <p className="mt-1 text-xs text-[#8C92A4]">
                Load a studio sample to experience automatic gender and age voice casting, camera framing, and video mastering.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {SAMPLE_COMICS.map((sample) => {
                const isLoading = loadingSampleId === sample.id;
                const isBroken = brokenSamples[sample.id];
                return (
                  <button
                    key={sample.id}
                    type="button"
                    onClick={() => void handleLoadSample(sample)}
                    disabled={Boolean(loadingSampleId)}
                    className="group flex flex-col overflow-hidden rounded-lg border border-white/[0.08] bg-[#16181E] text-left hover:border-white/[0.2] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer"
                  >
                    <div className="relative aspect-[3/4] w-full overflow-hidden bg-black">
                      {isBroken ? (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#1B1D24] to-[#0E0F13] p-3 text-center">
                          <BookOpen className="h-6 w-6 text-[#6B7280]" aria-hidden="true" />
                          <span className="text-xs font-medium text-[#9CA3AF]">{sample.title}</span>
                        </div>
                      ) : (
                        <img
                          src={sample.imageUrl}
                          alt={sample.title}
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setBrokenSamples((prev) => ({ ...prev, [sample.id]: true }))
                          }
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      )}
                      {isLoading && (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/70">
                          <Loader2 className="h-5 w-5 animate-spin text-[#D99B43]" aria-hidden="true" />
                        </div>
                      )}
                    </div>
                    <div className="p-2.5 space-y-0.5">
                      <div className="text-xs font-semibold text-white truncate">
                        {sample.title}
                      </div>
                      <div className="text-[11px] text-[#8C92A4] truncate">
                        {sample.subtitle}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-5 space-y-3.5">
            <h2 className="font-display text-sm font-semibold text-white">
              White-Glove Production Flow
            </h2>
            <ol className="space-y-3 text-xs text-[#959BA9]">
              <li className="flex gap-3">
                <span className="font-mono text-[#D99B43] tabular-nums">01</span>
                <span>Drop a full multi-page PDF issue or scans; pages are mastered cleanly at 2K resolution.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-[#D99B43] tabular-nums">02</span>
                <span>AI vision traces speech tails to drawn characters—distinguishing gender and older vs. younger voices across pages.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-[#D99B43] tabular-nums">03</span>
                <span>Refine any panel frame, camera move, or custom voice override in Frame Editor and Voice Cast.</span>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-[#D99B43] tabular-nums">04</span>
                <span>Watch the faster-than-real-time hardware H.264 MP4 encoder master your 1080p or 720p motion comic film.</span>
              </li>
            </ol>
          </div>
        </aside>
      </div>
    </div>
  );
};
