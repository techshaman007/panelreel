/**
 * @fileoverview Batch Factory stage for processing multiple PDFs, CBZ/ZIP archives, or nested
 * folders of comic images into separate videos or a linked movie via `batchProductionEngine.ts`.
 * Writes outputs to a user-selected directory (File System Access API) or bundled ZIP archive.
 */
import React, { useCallback, useRef, useState } from 'react';
import {
  FolderUp,
  FolderOutput,
  FilePlus2,
  Play,
  Square,
  Link2,
  Layers,
  Trash2,
  ChevronUp,
  ChevronDown,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Download,
  RefreshCw,
  FileArchive,
  Monitor,
  Smartphone,
  Music,
  Zap,
  Subtitles,
  Type,
  ArrowRight,
  FolderCheck,
} from 'lucide-react';
import type {
  BatchExportFormat,
  BatchPdfJob,
  BatchRunMode,
  DirectorStyle,
  ExportFps,
  ReadingOrder,
  ResolutionPreset,
  TransitionSpeed,
  VisionModel,
  VoiceEngine,
} from '../types/comic';
import { DIRECTOR_STYLE_PRESETS } from '../utils/canvasCamera';
import {
  buildOutputFolderZip,
  chooseDesignatedOutputFolder,
  deriveCleanMovieTitle,
  extractFilesFromDataTransfer,
  filterAndSortComicFiles,
  triggerFileDownload,
  type FolderZipEntry,
  type OutputFolderDestination,
} from '../utils/folderExport';
import {
  produceBatchFileToVideos,
  type BatchProductionSettings,
} from '../utils/batchProductionEngine';
import { crashLogger } from '../utils/crashLogger';

interface BatchFactoryStageProps {
  jobs: BatchPdfJob[];
  onAddFiles: (files: File[]) => void;
  onUpdateJob: (jobId: string, patch: Partial<BatchPdfJob>) => void;
  onRemoveJob: (jobId: string) => void;
  onMoveJob: (index: number, direction: -1 | 1) => void;
  onClearJobs: () => void;
  outputDestination: OutputFolderDestination;
  onOutputDestinationChange: (dest: OutputFolderDestination) => void;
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
  onLinkFilesIntoStudio: (files: File[], autoExportAfterLink: boolean) => Promise<void>;
  onOpenSingleFileInStudio: (fileOrFiles: File | File[], titleOverride?: string) => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

export const BatchFactoryStage: React.FC<BatchFactoryStageProps> = ({
  jobs,
  onAddFiles,
  onUpdateJob,
  onRemoveJob,
  onMoveJob,
  onClearJobs,
  outputDestination,
  onOutputDestinationChange,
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
  onLinkFilesIntoStudio,
  onOpenSingleFileInStudio,
}) => {
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef(false);

  const [isDragging, setIsDragging] = useState(false);
  const [runMode, setRunMode] = useState<BatchRunMode>('separate_videos');
  const [exportFormat, setExportFormat] = useState<BatchExportFormat>('16:9');
  const [directorStyle, setDirectorStyle] = useState<DirectorStyle>('spielberg');
  const [resolutionPreset, setResolutionPreset] = useState<ResolutionPreset>('1080p');
  const [exportFps, setExportFps] = useState<ExportFps>(30);
  const [enableAmbience, setEnableAmbience] = useState(true);
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [enableOpeningTitle, setEnableOpeningTitle] = useState(true);
  const [autoExportLinked, setAutoExportLinked] = useState(true);

  const [isRunningBatch, setIsRunningBatch] = useState(false);
  const [isBundlingZip, setIsBundlingZip] = useState(false);
  const [batchBanner, setBatchBanner] = useState<{
    tone: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const completedOutputs = jobs.flatMap((j) => j.outputs);
  const completedCount = jobs.filter((j) => j.status === 'done').length;
  const failedCount = jobs.filter((j) => j.status === 'error').length;

  const handleChooseOutputFolder = async () => {
    const dest = await chooseDesignatedOutputFolder(outputDestination.folderName);
    if (dest) {
      onOutputDestinationChange(dest);
      setBatchBanner({
        tone: 'info',
        text:
          dest.mode === 'native_folder'
            ? `Output folder connected: "${dest.folderName}". Every finished MP4 & SRT will save straight to disk automatically.`
            : dest.note || `Output folder pack set to "${dest.folderName}.zip".`,
      });
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const extracted = await extractFilesFromDataTransfer(e.dataTransfer);
    if (extracted.length > 0) {
      onAddFiles(extracted);
      setBatchBanner(null);
    } else {
      setBatchBanner({
        tone: 'error',
        text: 'No supported PDF, CBZ, ZIP, or comic image files were found in the dropped items.',
      });
    }
  };

  const handleStopBatch = () => {
    cancelRef.current = true;
    setBatchBanner({
      tone: 'info',
      text: 'Stopping batch production cleanly after the current step...',
    });
  };

  const handleDownloadOutputFolderZip = useCallback(async (overrideEntries?: FolderZipEntry[]) => {
    const entries: FolderZipEntry[] =
      overrideEntries ??
      jobs.flatMap((j) =>
        j.outputs.flatMap((out) => {
          const list: FolderZipEntry[] = [{ filename: out.filename, blob: out.blob }];
          if (out.srtBlob && out.srtFilename) {
            list.push({ filename: out.srtFilename, blob: out.srtBlob });
          }
          return list;
        })
      );

    if (entries.length === 0) return;
    setIsBundlingZip(true);
    try {
      const zipped = await buildOutputFolderZip(outputDestination.folderName, entries);
      triggerFileDownload(zipped.blobUrl, zipped.filename);
      setTimeout(() => URL.revokeObjectURL(zipped.blobUrl), 60_000);
      setBatchBanner({
        tone: 'success',
        text: `Exported "${zipped.filename}" (${formatBytes(zipped.sizeBytes)}) with ${entries.length} finished file${entries.length === 1 ? '' : 's'}.`,
      });
    } catch (err) {
      setBatchBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not bundle the Output Folder ZIP.',
      });
    } finally {
      setIsBundlingZip(false);
    }
  }, [jobs, outputDestination.folderName]);

  const runBatchQueue = async (onlyFailed = false) => {
    const targetJobs = onlyFailed
      ? jobs.filter((j) => j.status === 'error' || j.status === 'cancelled')
      : jobs.filter((j) => j.status !== 'done');

    if (targetJobs.length === 0) {
      setBatchBanner({
        tone: 'info',
        text: 'All queued PDFs are already completed! Add more PDFs or download your Output Folder.',
      });
      return;
    }

    // Mode B: Link & Combine all queued PDFs / image folders into one continuous Studio movie!
    if (runMode === 'link_one_movie' && !onlyFailed) {
      await onLinkFilesIntoStudio(
        jobs.flatMap((j) => j.files ?? [j.file]),
        autoExportLinked
      );
      return;
    }

    // Mode A: 1-Click Unattended Batch Production (1 Finished Video per PDF -> Designated Output Folder)
    cancelRef.current = false;
    setIsRunningBatch(true);
    setBatchBanner(null);

    const settings: BatchProductionSettings = {
      exportFormat,
      readingOrder,
      visionModel,
      voiceEngine,
      directorStyle,
      transitionSpeed,
      resolutionPreset,
      exportFps,
      enableAmbience,
      enableFoleySfx,
      showSubtitles,
      enableOpeningTitle,
      dimSurroundings: true,
      outputDestination,
      autoDownloadEachWhenNoFolder: false,
    };

    const collectedForZip: FolderZipEntry[] = [];
    let succeededNow = 0;
    let failedNow = 0;
    let savedDirectToDisk = 0;

    try {
      for (const job of targetJobs) {
        if (cancelRef.current) {
          onUpdateJob(job.id, { status: 'cancelled', statusDetail: 'Cancelled by user' });
          continue;
        }

        onUpdateJob(job.id, {
          status: 'extracting',
          progressPct: 2,
          statusDetail: 'Starting automated production...',
          errorMessage: undefined,
        });

        try {
          const result = await produceBatchFileToVideos({
            file: job.file,
            files: job.files,
            displayName: job.displayName,
            settings,
            shouldCancel: () => cancelRef.current,
            onProgress: (upd) => {
              onUpdateJob(job.id, {
                status: upd.status,
                progressPct: upd.progressPct,
                statusDetail: upd.statusDetail,
                ...(upd.pageCount !== undefined ? { pageCount: upd.pageCount } : {}),
                ...(upd.panelCount !== undefined ? { panelCount: upd.panelCount } : {}),
                elapsedSec: upd.elapsedSec,
              });
            },
          });

          if (cancelRef.current) {
            onUpdateJob(job.id, {
              status: 'cancelled',
              statusDetail: 'Cancelled',
              elapsedSec: result.elapsedSec,
            });
            break;
          }

          if (result.fatalQuotaError) {
            failedNow += 1;
            onUpdateJob(job.id, {
              status: 'error',
              statusDetail: 'Stopped on Vision quota limit',
              errorMessage: result.fatalQuotaError,
              elapsedSec: result.elapsedSec,
            });
            setBatchBanner({
              tone: 'error',
              text: result.fatalQuotaError,
            });
            break;
          }

          onUpdateJob(job.id, {
            status: 'done',
            progressPct: 100,
            pageCount: result.pageCount,
            panelCount: result.panelCount,
            elapsedSec: result.elapsedSec,
            outputs: result.outputs,
            errorMessage: undefined,
          });

          succeededNow += 1;
          for (const out of result.outputs) {
            if (out.savedToDiskFolder) {
              savedDirectToDisk += 1;
            }
            collectedForZip.push({ filename: out.filename, blob: out.blob });
            if (out.srtBlob && out.srtFilename) {
              collectedForZip.push({ filename: out.srtFilename, blob: out.srtBlob });
            }
          }
        } catch (err) {
          failedNow += 1;
          const msg = err instanceof Error ? err.message : 'Batch production failed for this file.';
          onUpdateJob(job.id, {
            status: 'error',
            statusDetail: 'Failed — click Retry to run again',
            errorMessage: msg,
          });
        }
      }

      if (!cancelRef.current && succeededNow > 0) {
        if (outputDestination.mode === 'native_folder' && savedDirectToDisk > 0) {
          setBatchBanner({
            tone: 'success',
            text: `Batch complete! ${succeededNow} comic${succeededNow === 1 ? '' : 's'} produced and saved straight to "${outputDestination.folderName}"${failedNow > 0 ? ` (${failedNow} failed — click Retry Failed)` : ''}.`,
          });
        } else if (collectedForZip.length > 0) {
          // Auto-package & download all completed MP4s + SRTs into the user's named Output Folder ZIP!
          await handleDownloadOutputFolderZip(collectedForZip);
        }
      }
    } finally {
      setIsRunningBatch(false);
    }
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => void handleDrop(e)}
      className="mx-auto max-w-[1360px] px-6 py-6 space-y-6"
    >
      {/* Hidden Multi-PDF & Recursive Folder Inputs */}
      <input
        ref={pdfInputRef}
        type="file"
        multiple
        accept="application/pdf,.pdf,.cbz,.zip,application/zip,image/png,image/jpeg,image/webp"
        onChange={(e) => {
          if (e.target.files?.length) {
            onAddFiles(filterAndSortComicFiles(e.target.files));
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
            onAddFiles(filterAndSortComicFiles(e.target.files));
            e.target.value = '';
          }
        }}
        className="hidden"
      />

      {/* Header & 1-Click Primary Actions */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-white text-balance">
            Batch Factory & Multi-PDF Linker
          </h1>
          <p className="text-xs sm:text-sm text-[#959BA9] leading-relaxed">
            Upload multiple comic PDFs or an entire folder—link them into one continuous movie or batch-produce every PDF straight into your designated output folder.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isRunningBatch}
            onClick={() => pdfInputRef.current?.click()}
            className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/[0.1] disabled:opacity-40 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FilePlus2 className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
            <span>Add PDFs</span>
          </button>

          <button
            type="button"
            disabled={isRunningBatch}
            onClick={() => folderInputRef.current?.click()}
            className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/[0.1] disabled:opacity-40 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FolderUp className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
            <span>Upload Folder</span>
          </button>

          {isRunningBatch ? (
            <button
              type="button"
              onClick={handleStopBatch}
              className="flex min-h-[38px] items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              <span>Stop Batch</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={jobs.length === 0}
              onClick={() => void runBatchQueue(false)}
              className="flex min-h-[38px] items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-35 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {runMode === 'link_one_movie' ? (
                <>
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    Link {jobs.length} {jobs.length === 1 ? 'File' : 'PDFs'} Into 1 Movie
                  </span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>
                    Produce & Export ({jobs.filter((j) => j.status !== 'done').length || jobs.length})
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Status Banner */}
      {batchBanner && (
        <div
          role="status"
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
            batchBanner.tone === 'error'
              ? 'border-red-500/35 bg-red-950/30 text-red-200'
              : batchBanner.tone === 'success'
                ? 'border-emerald-500/35 bg-emerald-950/30 text-emerald-200'
                : 'border-[#D99B43]/35 bg-[#D99B43]/10 text-[#F5DFB8]'
          }`}
        >
          <div className="flex items-center gap-2">
            {batchBanner.tone === 'error' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            )}
            <span>{batchBanner.text}</span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {batchBanner.tone === 'error' && (
              <button
                type="button"
                onClick={() => void crashLogger.downloadDebugLogFile()}
                className="rounded-md border border-red-400/35 bg-red-500/15 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-500/25 cursor-pointer whitespace-nowrap"
              >
                Download Log
              </button>
            )}
            <button
              type="button"
              onClick={() => setBatchBanner(null)}
              className="text-white/60 hover:text-white cursor-pointer text-[11px]"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Automation Control Deck: Mode + Designated Output Folder + Cinema Settings */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: Mode & Output Folder (7 cols) */}
        <div className="lg:col-span-7 rounded-xl border border-white/[0.08] bg-[#111216] p-5 space-y-4">
          {/* Production Mode Selector */}
          <div className="space-y-2.5">
            <h2 className="font-display text-xs font-semibold text-white">
              Multi-PDF Automation Mode
            </h2>
            <div role="group" aria-label="Multi-PDF automation mode" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                aria-pressed={runMode === 'separate_videos'}
                disabled={isRunningBatch}
                onClick={() => setRunMode('separate_videos')}
                className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-colors duration-150 cursor-pointer ${
                  runMode === 'separate_videos'
                    ? 'border-[#D99B43]/70 bg-[#D99B43]/10'
                    : 'border-white/[0.08] bg-[#0B0C0F] hover:border-white/[0.2]'
                }`}
              >
                <Layers className="mt-0.5 h-4 w-4 shrink-0 text-[#D99B43]" aria-hidden="true" />
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-white">
                    Batch Export Separately
                  </div>
                  <div className="text-[11px] text-[#8C92A4] leading-relaxed">
                    Turns each PDF into its own finished MP4 + SRT and saves directly into your output folder.
                  </div>
                </div>
              </button>

              <button
                type="button"
                aria-pressed={runMode === 'link_one_movie'}
                disabled={isRunningBatch}
                onClick={() => setRunMode('link_one_movie')}
                className={`flex items-start gap-3 rounded-lg border p-3.5 text-left transition-colors duration-150 cursor-pointer ${
                  runMode === 'link_one_movie'
                    ? 'border-[#D99B43]/70 bg-[#D99B43]/10'
                    : 'border-white/[0.08] bg-[#0B0C0F] hover:border-white/[0.2]'
                }`}
              >
                <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-[#D99B43]" aria-hidden="true" />
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-white">
                    Link PDFs Into 1 Movie
                  </div>
                  <div className="text-[11px] text-[#8C92A4] leading-relaxed">
                    Chains all queued PDFs in order into a single continuous movie with shared character voices.
                  </div>
                </div>
              </button>
            </div>
          </div>

          {/* Designated Output Folder Picker */}
          <div className="border-t border-white/[0.07] pt-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {outputDestination.mode === 'native_folder' ? (
                  <FolderCheck className="h-4 w-4 text-emerald-400 shrink-0" aria-hidden="true" />
                ) : (
                  <FolderOutput className="h-4 w-4 text-[#D99B43] shrink-0" aria-hidden="true" />
                )}
                <span className="font-semibold text-white">Designated Output Folder</span>
                <span aria-hidden="true" className="text-white/20">·</span>
                <span className="font-mono text-[11px] text-[#A0A6B4]">
                  {outputDestination.mode === 'native_folder'
                    ? `${outputDestination.folderName}/`
                    : `${outputDestination.folderName}.zip`}
                </span>
              </div>

              <button
                type="button"
                disabled={isRunningBatch}
                onClick={() => void handleChooseOutputFolder()}
                className="flex items-center gap-1.5 rounded-lg border border-[#D99B43]/45 bg-[#D99B43]/12 px-3 py-1.5 text-xs font-medium text-[#F5DFB8] hover:bg-[#D99B43]/22 transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FolderOutput className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Choose Output Folder</span>
              </button>
            </div>

            {outputDestination.mode === 'zip_folder' && (
              <div className="flex flex-wrap items-center gap-2.5 text-xs text-[#8C92A4]">
                <label className="flex items-center gap-2">
                  <span>Folder Name</span>
                  <input
                    type="text"
                    disabled={isRunningBatch}
                    value={outputDestination.folderName}
                    onChange={(e) =>
                      onOutputDestinationChange({
                        ...outputDestination,
                        folderName: e.target.value,
                      })
                    }
                    className="rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1 text-xs text-white focus:border-[#D99B43] w-48"
                  />
                </label>
                <span className="text-[11px] text-[#7D8394]">
                  Packages every finished MP4 & SRT into one clean folder bundle.
                </span>
              </div>
            )}

            {runMode === 'link_one_movie' && (
              <label className="flex items-center gap-2 text-xs text-[#C8CDD8] pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoExportLinked}
                  onChange={(e) => setAutoExportLinked(e.target.checked)}
                  className="accent-[#D99B43] cursor-pointer"
                />
                <span>Automatically export finished MP4 immediately after linking & cutting all PDFs</span>
              </label>
            )}
          </div>
        </div>

        {/* Right: Cinema Batch Spec (5 cols) */}
        <div className="lg:col-span-5 rounded-xl border border-white/[0.08] bg-[#111216] p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-xs font-semibold text-white">
              Cinema Export Settings
            </h2>
            <span className="text-[11px] text-[#8C92A4]">
              Auto-retries high-demand spikes
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1">
              <span className="text-[11px] text-[#8C92A4]">Output Aspect Ratio</span>
              <select
                disabled={isRunningBatch}
                value={exportFormat}
                onChange={(e) => setExportFormat(e.target.value as BatchExportFormat)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer"
              >
                <option value="16:9">16:9 Horizontal Cinema</option>
                <option value="9:16">9:16 Vertical Reels/Shorts</option>
                <option value="both">Both 16:9 + 9:16 (2× MP4)</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] text-[#8C92A4]">Director Style</span>
              <select
                disabled={isRunningBatch}
                value={directorStyle}
                onChange={(e) => setDirectorStyle(e.target.value as DirectorStyle)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-[#F5DFB8] cursor-pointer"
              >
                {Object.values(DIRECTOR_STYLE_PRESETS).map((p) => (
                  <option key={p.id} value={p.id} className="bg-[#111216] text-white">
                    {p.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] text-[#8C92A4]">Voice Engine</span>
              <select
                disabled={isRunningBatch}
                value={voiceEngine}
                onChange={(e) => onVoiceEngineChange(e.target.value as VoiceEngine)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer"
              >
                <option value="gemini">Cinema Acting (HD Failover)</option>
                <option value="neural">Multilingual HD (Zero Tokens)</option>
                <option value="kokoro">Kokoro 8-bit Local</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] text-[#8C92A4]">Quality & Reading Flow</span>
              <div className="flex gap-1.5">
                <select
                  aria-label="Export resolution"
                  disabled={isRunningBatch}
                  value={resolutionPreset}
                  onChange={(e) => setResolutionPreset(e.target.value as ResolutionPreset)}
                  className="flex-1 rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2 py-1.5 text-xs text-white cursor-pointer"
                >
                  <option value="1080p">1080p</option>
                  <option value="720p">720p</option>
                </select>
                <select
                  aria-label="Export frame rate"
                  disabled={isRunningBatch}
                  value={exportFps}
                  onChange={(e) => setExportFps(Number(e.target.value) as ExportFps)}
                  className="w-16 rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-1.5 py-1.5 text-xs text-white cursor-pointer"
                >
                  <option value={30}>30p</option>
                  <option value={60}>60p</option>
                </select>
              </div>
            </label>
          </div>

          {/* Quick Mastering Switches */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              disabled={isRunningBatch}
              onClick={() => onReadingOrderChange(readingOrder === 'ltr' ? 'rtl' : 'ltr')}
              className="rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#E5E7EB] hover:bg-white/[0.09] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {readingOrder === 'ltr' ? 'Western L→R' : 'Manga R→L'}
            </button>

            <button
              type="button"
              disabled={isRunningBatch}
              onClick={() =>
                onVisionModelChange(
                  visionModel === 'gemini-4-hydrogen' ? 'gemini-3.5-flash-lite' : 'gemini-4-hydrogen'
                )
              }
              className="rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#E5E7EB] hover:bg-white/[0.09] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {visionModel === 'gemini-4-hydrogen' ? 'Gemini 4 Flash' : '3.5 Flash Lite'}
            </button>

            <button
              type="button"
              aria-pressed={enableAmbience}
              disabled={isRunningBatch}
              onClick={() => setEnableAmbience((v) => !v)}
              className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                enableAmbience
                  ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                  : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
              }`}
            >
              <Music className="h-3 w-3" aria-hidden="true" />
              <span>Score</span>
            </button>

            <button
              type="button"
              aria-pressed={enableFoleySfx}
              disabled={isRunningBatch}
              onClick={() => onToggleFoleySfx(!enableFoleySfx)}
              className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                enableFoleySfx
                  ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                  : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
              }`}
            >
              <Zap className="h-3 w-3" aria-hidden="true" />
              <span>Foley SFX</span>
            </button>

            <button
              type="button"
              aria-pressed={showSubtitles}
              disabled={isRunningBatch}
              onClick={() => setShowSubtitles((v) => !v)}
              className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                showSubtitles
                  ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                  : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
              }`}
            >
              <Subtitles className="h-3 w-3" aria-hidden="true" />
              <span>Subtitles</span>
            </button>

            <button
              type="button"
              aria-pressed={enableOpeningTitle}
              disabled={isRunningBatch}
              onClick={() => setEnableOpeningTitle((v) => !v)}
              className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                enableOpeningTitle
                  ? 'border-[#D99B43]/60 bg-[#D99B43]/15 text-[#F2C77D]'
                  : 'border-white/[0.08] bg-white/[0.03] text-[#8C92A4] hover:text-white'
              }`}
            >
              <Type className="h-3 w-3" aria-hidden="true" />
              <span>Title</span>
            </button>

            <select
              aria-label="Batch camera pacing"
              disabled={isRunningBatch}
              value={transitionSpeed}
              onChange={(e) => onTransitionSpeedChange(e.target.value as TransitionSpeed)}
              className="rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2 py-1 text-[11px] text-[#E5E7EB] cursor-pointer"
            >
              <option value="fast">Fast</option>
              <option value="cinematic">Cinematic</option>
              <option value="slow">Slow</option>
            </select>
          </div>
        </div>
      </div>

      {/* Dropzone / Queue Workspace */}
      {jobs.length === 0 ? (
        <div
          onClick={() => pdfInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              pdfInputRef.current?.click();
            }
          }}
          className={`rounded-2xl border border-dashed p-12 text-center transition-all cursor-pointer ${
            isDragging
              ? 'border-[#D99B43] bg-[#D99B43]/10'
              : 'border-white/[0.15] bg-[#111216] hover:border-white/[0.28]'
          }`}
        >
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05] text-[#D99B43]">
            <FolderUp className="h-6 w-6" />
          </div>
          <p className="font-display text-base font-semibold text-white">
            Drop multiple comic PDFs or an entire folder here
          </p>
          <p className="mt-1.5 text-xs text-[#8C92A4]">
            Files sort automatically in natural chapter order (Issue 1, Issue 2, Issue 10). Process them into separate MP4s or link them into one feature movie.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                pdfInputRef.current?.click();
              }}
              className="rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer"
            >
              Select Multiple PDFs
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                folderInputRef.current?.click();
              }}
              className="rounded-lg border border-white/[0.14] bg-white/[0.05] px-4 py-2 text-xs font-semibold text-white hover:bg-white/[0.1] cursor-pointer"
            >
              Upload Entire Folder
            </button>
          </div>
        </div>
      ) : (
        <div
          className={`rounded-xl border transition-colors ${
            isDragging ? 'border-[#D99B43] bg-[#D99B43]/5' : 'border-white/[0.08] bg-[#111216]'
          }`}
        >
          {/* Queue Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3">
            <div className="flex items-center gap-3 text-xs">
              <span className="font-display font-semibold text-white">
                Production Queue ({jobs.length} {jobs.length === 1 ? 'item' : 'items'})
              </span>
              {completedCount > 0 && (
                <span className="text-emerald-400 font-medium tabular-nums">
                  {completedCount} finished
                </span>
              )}
              {failedCount > 0 && (
                <span className="text-red-400 font-medium tabular-nums">
                  {failedCount} failed
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {failedCount > 0 && !isRunningBatch && (
                <button
                  type="button"
                  onClick={() => void runBatchQueue(true)}
                  className="flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-500/25 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Retry Failed ({failedCount})</span>
                </button>
              )}

              {completedOutputs.length > 0 && (
                <button
                  type="button"
                  disabled={isBundlingZip}
                  onClick={() => void handleDownloadOutputFolderZip()}
                  className="flex items-center gap-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 cursor-pointer"
                >
                  {isBundlingZip ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FileArchive className="h-3.5 w-3.5" />
                  )}
                  <span>
                    Download "{outputDestination.folderName}.zip" ({completedOutputs.length} MP4)
                  </span>
                </button>
              )}

              {!isRunningBatch && (
                <button
                  type="button"
                  onClick={onClearJobs}
                  className="rounded-lg border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#8C92A4] hover:text-white cursor-pointer"
                >
                  Clear Queue
                </button>
              )}
            </div>
          </div>

          {/* Queue Rows */}
          <div className="divide-y divide-white/[0.06]">
            {jobs.map((job, idx) => {
              const isBusy =
                job.status === 'extracting' ||
                job.status === 'analyzing' ||
                job.status === 'voicing' ||
                job.status === 'encoding' ||
                job.status === 'saving';

              return (
                <div key={job.id} className="px-4 py-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-white/[0.1] bg-[#0B0C0F] font-mono text-[11px] text-[#959BA9]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-sm text-white truncate">
                            {deriveCleanMovieTitle(job.displayName)}
                          </span>
                          <span className="text-[11px] font-mono text-[#6E7484] shrink-0">
                            {formatBytes(job.sizeBytes)}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#8C92A4] truncate">
                          {job.relativePath || job.displayName}
                          {job.pageCount > 0 && ` · ${job.pageCount} pages`}
                          {job.panelCount > 0 && ` · ${job.panelCount} scenes`}
                          {job.elapsedSec > 0 && ` · ${formatDuration(job.elapsedSec)}`}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {/* Clean unboxed semantic status */}
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                          job.status === 'done'
                            ? 'text-emerald-400'
                            : job.status === 'error'
                              ? 'text-red-400'
                              : isBusy
                                ? 'text-[#F2C77D]'
                                : 'text-[#8C92A4]'
                        }`}
                      >
                        {isBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                        {job.status === 'done' && <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                        {job.status === 'error' && <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />}
                        <span className="capitalize">{job.status}</span>
                      </span>

                      {!isRunningBatch && (
                        <>
                          <span aria-hidden="true" className="text-white/15">|</span>
                          <button
                            type="button"
                            onClick={() =>
                              void onOpenSingleFileInStudio(job.files ?? job.file, job.displayName)
                            }
                            title="Open this comic issue in the full Studio editor"
                            className="flex items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#E5E7EB] hover:bg-white/[0.1] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <span>Studio</span>
                            <ArrowRight className="h-3 w-3" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => onMoveJob(idx, -1)}
                            aria-label={`Move ${deriveCleanMovieTitle(job.displayName)} up`}
                            className="rounded p-1.5 text-[#8C92A4] hover:text-white disabled:opacity-25 transition-colors duration-150 cursor-pointer"
                          >
                            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === jobs.length - 1}
                            onClick={() => onMoveJob(idx, 1)}
                            aria-label={`Move ${deriveCleanMovieTitle(job.displayName)} down`}
                            className="rounded p-1.5 text-[#8C92A4] hover:text-white disabled:opacity-25 transition-colors duration-150 cursor-pointer"
                          >
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onRemoveJob(job.id)}
                            aria-label={`Remove ${deriveCleanMovieTitle(job.displayName)} from queue`}
                            className="rounded p-1.5 text-[#8C92A4] hover:text-red-400 transition-colors duration-150 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Live Progress Bar & Detail */}
                  {(isBusy || job.status === 'done' || job.status === 'error') && (
                    <div className="space-y-1.5 pl-9">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className={job.status === 'error' ? 'text-red-300' : 'text-[#A0A6B4]'}>
                          {job.errorMessage || job.statusDetail}
                        </span>
                        <span className="font-mono text-[#959BA9] tabular-nums shrink-0">
                          {job.progressPct}%
                        </span>
                      </div>
                      <div
                        role="progressbar"
                        aria-label={`${deriveCleanMovieTitle(job.displayName)} export progress`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={job.progressPct}
                        className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]"
                      >
                        <div
                          className={`h-full transition-all duration-200 ${
                            job.status === 'error'
                              ? 'bg-red-500'
                              : job.status === 'done'
                                ? 'bg-emerald-400'
                                : 'bg-[#D99B43]'
                          }`}
                          style={{ width: `${Math.max(2, job.progressPct)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {/* Finished Outputs Download Row (clean flat hairline rows, no card-within-card) */}
                  {job.outputs.length > 0 && (
                    <div className="divide-y divide-white/[0.05] pl-9 pt-1">
                      {job.outputs.map((out) => (
                        <div
                          key={out.filename}
                          className="flex flex-wrap items-center justify-between gap-3 py-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            {out.aspectRatio === '16:9' ? (
                              <Monitor className="h-3.5 w-3.5 text-[#D99B43] shrink-0" aria-hidden="true" />
                            ) : (
                              <Smartphone className="h-3.5 w-3.5 text-[#D99B43] shrink-0" aria-hidden="true" />
                            )}
                            <span className="font-medium text-white">{out.aspectRatio} MP4</span>
                            <span aria-hidden="true" className="text-white/20">·</span>
                            <span className="font-mono text-[11px] text-[#8C92A4] tabular-nums">
                              {formatBytes(out.sizeBytes)} · {formatDuration(out.durationSec)}
                            </span>
                            {out.savedToDiskFolder && (
                              <>
                                <span aria-hidden="true" className="text-white/20">·</span>
                                <span className="text-[11px] font-medium text-emerald-400">
                                  Saved to folder
                                </span>
                              </>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => triggerFileDownload(out.blobUrl, out.filename)}
                              className="flex items-center gap-1 rounded-md border border-white/[0.12] bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/[0.14] transition-colors duration-150 whitespace-nowrap cursor-pointer"
                            >
                              <Download className="h-3 w-3" aria-hidden="true" />
                              <span>Download MP4</span>
                            </button>
                            {out.srtBlobUrl && out.srtFilename && (
                              <button
                                type="button"
                                onClick={() => triggerFileDownload(out.srtBlobUrl!, out.srtFilename!)}
                                className="rounded-md border border-white/[0.1] px-2 py-1 text-[11px] font-medium text-[#B4B9C6] hover:text-white hover:border-white/[0.2] transition-colors duration-150 whitespace-nowrap cursor-pointer"
                              >
                                .SRT
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
