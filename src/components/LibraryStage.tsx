/**
 * @fileoverview Searchable, sortable Comic Library stage backed by `src/utils/comicLibrary.ts`.
 *
 * Supports drag-and-drop uploads (child-safe `onDragLeave`), inline renaming, opening/removing
 * saved comics, `aria-live="polite"` status feedback, and live viewing/copying/downloading of
 * the `library/comic-library.json` manifest.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  Copy,
  Download,
  FileJson,
  FolderOpen,
  Pencil,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  downloadLibraryManifestFile,
  formatLibraryBytes,
  toLibraryManifestFile,
  type LibraryComicSummary,
  type LibrarySourceType,
} from '../utils/comicLibrary';

interface LibraryStageProps {
  items: LibraryComicSummary[];
  isLoading: boolean;
  isOpeningId: string | null;
  onOpenComic: (entryId: string) => void;
  onRenameComic: (entryId: string, newTitle: string) => void;
  onRemoveComic: (entryId: string) => void;
  onUploadFiles: (files: FileList | File[]) => void;
}

type LibrarySort = 'recent' | 'title' | 'pages';

const SOURCE_LABELS: Record<LibrarySourceType, string> = {
  pdf: 'PDF',
  archive: 'CBZ / ZIP',
  folder: 'Folder',
  images: 'Images',
  sample: 'Sample',
};

function formatDateShort(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

export const LibraryStage: React.FC<LibraryStageProps> = ({
  items,
  isLoading,
  isOpeningId,
  onOpenComic,
  onRenameComic,
  onRemoveComic,
  onUploadFiles,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<LibrarySort>('recent');
  const [isDragging, setIsDragging] = useState(false);
  const [showFilePreview, setShowFilePreview] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [coverUrls, setCoverUrls] = useState<Record<string, string>>({});

  // Create and cleanly revoke object URLs for cover thumbnails
  useEffect(() => {
    const next: Record<string, string> = {};
    const created: string[] = [];
    for (const item of items) {
      if (item.coverDataUrl) {
        next[item.id] = item.coverDataUrl;
      } else if (item.coverBlob) {
        const url = URL.createObjectURL(item.coverBlob);
        next[item.id] = url;
        created.push(url);
      }
    }
    setCoverUrls(next);
    return () => {
      created.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [items]);

  const totalPages = useMemo(() => items.reduce((s, i) => s + i.pageCount, 0), [items]);
  const totalBytes = useMemo(() => items.reduce((s, i) => s + i.totalSizeBytes, 0), [items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? items.filter(
          (i) =>
            i.title.toLowerCase().includes(q) ||
            i.sourceNames.some((n) => n.toLowerCase().includes(q)) ||
            SOURCE_LABELS[i.sourceType].toLowerCase().includes(q)
        )
      : [...items];

    if (sortBy === 'title') {
      list.sort((a, b) => a.title.localeCompare(b.title));
    } else if (sortBy === 'pages') {
      list.sort((a, b) => b.pageCount - a.pageCount || b.lastOpenedAtMs - a.lastOpenedAtMs);
    } else {
      list.sort((a, b) => b.lastOpenedAtMs - a.lastOpenedAtMs);
    }
    return list;
  }, [items, query, sortBy]);

  const manifestJson = useMemo(
    () => JSON.stringify(toLibraryManifestFile(items), null, 2),
    [items]
  );

  const announceStatus = (msg: string) => {
    setStatusNotice(msg);
    window.setTimeout(() => {
      setStatusNotice((prev) => (prev === msg ? null : prev));
    }, 2400);
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(manifestJson);
      setCopiedJson(true);
      announceStatus('Copied comic-library.json to clipboard.');
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCommitRename = (entryId: string) => {
    const clean = draftTitle.trim();
    if (clean) {
      onRenameComic(entryId, clean);
      announceStatus(`Renamed comic to "${clean}".`);
    }
    setEditingId(null);
    setDraftTitle('');
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onUploadFiles(e.dataTransfer.files);
    }
  };

  return (
    <section
      className="mx-auto w-full max-w-[1440px] px-4 sm:px-6 py-8"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.cbz,.zip,image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onUploadFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onUploadFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-white/[0.08] pb-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-white">
            Comic Library
          </h1>
          <p className="mt-1 text-sm text-[#8E94A3]">
            {items.length} {items.length === 1 ? 'comic' : 'comics'} · {totalPages} pages ·{' '}
            {formatLibraryBytes(totalBytes)} indexed in{' '}
            <span className="font-mono text-xs text-[#C7CBD4]">library/comic-library.json</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg bg-[#D99B43] px-3.5 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5AA54] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add Files</span>
          </button>

          <button
            type="button"
            onClick={() => folderInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/[0.08] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add Folder</span>
          </button>

          <button
            type="button"
            onClick={() => setShowFilePreview((v) => !v)}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] ${
              showFilePreview
                ? 'border-[#D99B43]/60 bg-[#D99B43]/12 text-[#F3CF94]'
                : 'border-white/[0.12] bg-white/[0.04] text-[#D1D5DB] hover:bg-white/[0.08]'
            }`}
          >
            <FileJson className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Library File</span>
          </button>

          <button
            type="button"
            onClick={() => downloadLibraryManifestFile(items)}
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-[#D1D5DB] hover:bg-white/[0.08] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export JSON</span>
          </button>
        </div>
      </div>

      {/* Optional live Library File (comic-library.json) viewer */}
      {showFilePreview && (
        <div className="mt-5 rounded-xl border border-white/[0.1] bg-[#0F1014] overflow-hidden">
          <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-2.5">
            <div className="flex items-center gap-2 text-xs text-[#C7CBD4]">
              <FileJson className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
              <span className="font-mono">library/comic-library.json</span>
              <span className="text-[#8E94A3]">({items.length} entries)</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyJson()}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] px-2.5 py-1 text-[11px] font-medium text-[#D1D5DB] hover:bg-white/[0.06] cursor-pointer"
              >
                {copiedJson ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setShowFilePreview(false)}
                aria-label="Close library file preview"
                className="rounded-md p-1 text-[#8E94A3] hover:text-white cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
          <pre className="max-h-72 overflow-auto p-4 font-mono text-[11px] leading-relaxed text-[#C7CBD4]">
            {manifestJson}
          </pre>
        </div>
      )}

      {/* Screen-reader & visual live confirmation */}
      <div aria-live="polite" className={statusNotice ? 'mt-4 text-xs text-emerald-300' : 'sr-only'}>
        {statusNotice || ''}
      </div>

      {/* Search & Sort Controls */}
      {items.length > 0 && (
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8E94A3]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title, filename, or format..."
              aria-label="Search comic library"
              className="w-full rounded-lg border border-white/[0.1] bg-[#111216] py-2 pl-9 pr-3 text-xs text-white placeholder-[#8E94A3] focus:border-[#D99B43]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
            />
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#111216] p-1 self-start sm:self-auto">
            {([
              { id: 'recent', label: 'Recent' },
              { id: 'title', label: 'A–Z' },
              { id: 'pages', label: 'Pages' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSortBy(opt.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  sortBy === opt.id
                    ? 'bg-white/[0.1] text-white'
                    : 'text-[#8E94A3] hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Drag highlight banner */}
      {isDragging && (
        <div className="mt-5 rounded-xl border border-dashed border-[#D99B43] bg-[#D99B43]/10 px-6 py-4 text-center text-sm font-medium text-[#F3CF94]">
          Drop PDF, CBZ, ZIP, or image files to add them to your Comic Library
        </div>
      )}

      {/* Content */}
      {isLoading ? (
        <div className="mt-16 text-center text-sm text-[#8E94A3]">Loading comic library…</div>
      ) : items.length === 0 ? (
        <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.12] bg-[#0F1014] px-6 py-20 text-center">
          <BookOpen className="h-9 w-9 text-[#D99B43]/80" aria-hidden="true" />
          <h2 className="mt-4 font-display text-lg font-medium text-white">
            Your comic library is empty
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-[#8E94A3]">
            Every PDF, CBZ, ZIP archive, or comic image folder you upload is automatically cataloged here and written to{' '}
            <span className="font-mono text-xs text-[#C7CBD4]">library/comic-library.json</span>.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] transition-colors cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Upload Comics</span>
            </button>
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] px-4 py-2 text-xs font-medium text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Upload Folder</span>
            </button>
          </div>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="mt-12 rounded-xl border border-white/[0.08] bg-[#0F1014] px-6 py-12 text-center text-sm text-[#8E94A3]">
          No comics match &ldquo;{query}&rdquo;.
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {filteredItems.map((item) => {
            const coverUrl = item.coverDataUrl || coverUrls[item.id];
            const isEditing = editingId === item.id;
            const isOpening = isOpeningId === item.id;

            return (
              <article
                key={item.id}
                className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#101115] transition-colors hover:border-white/[0.18]"
              >
                <div className="relative aspect-[16/10] w-full overflow-hidden bg-[#08090C]">
                  {coverUrl ? (
                    <img
                      src={coverUrl}
                      alt={item.title}
                      className="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.03]"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[#4B505E]">
                      <BookOpen className="h-8 w-8" aria-hidden="true" />
                    </div>
                  )}
                  <span className="absolute left-2.5 top-2.5 rounded bg-[#09090B]/85 px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-[#F3CF94] backdrop-blur-sm">
                    {SOURCE_LABELS[item.sourceType]}
                  </span>
                </div>

                <div className="flex flex-1 flex-col p-4">
                  {isEditing ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={draftTitle}
                        autoFocus
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleCommitRename(item.id);
                          if (e.key === 'Escape') {
                            setEditingId(null);
                            setDraftTitle('');
                          }
                        }}
                        className="w-full rounded border border-[#D99B43]/60 bg-[#09090B] px-2 py-1 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43]"
                      />
                      <button
                        type="button"
                        onClick={() => handleCommitRename(item.id)}
                        aria-label="Save title"
                        className="rounded p-1.5 text-emerald-400 hover:bg-white/[0.06] cursor-pointer"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <h3 className="truncate font-display text-base font-medium text-white" title={item.title}>
                      {item.title}
                    </h3>
                  )}

                  <p className="mt-1 truncate text-xs text-[#8E94A3]" title={item.sourceNames.join(', ')}>
                    {item.sourceNames.length > 1
                      ? `${item.sourceNames[0]} + ${item.sourceNames.length - 1} more`
                      : item.sourceNames[0] || 'Uploaded comic'}
                  </p>

                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[#9CA3AF]">
                    <span>{item.pageCount} pg</span>
                    {item.panelCount > 0 && <span>{item.panelCount} scenes</span>}
                    {item.speakerCount > 0 && <span>{item.speakerCount} cast</span>}
                    <span>{formatLibraryBytes(item.totalSizeBytes)}</span>
                  </div>

                  <div className="mt-1 text-[11px] text-[#8E94A3]">
                    Uploaded {formatDateShort(item.uploadedAtMs)}
                  </div>

                  <div className="mt-auto flex items-center gap-2 pt-4">
                    <button
                      type="button"
                      disabled={!item.hasSavedPages || isOpening}
                      onClick={() => onOpenComic(item.id)}
                      className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] ${
                        item.hasSavedPages && !isOpening
                          ? 'bg-white text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer'
                          : 'bg-white/[0.06] text-[#8E94A3] cursor-not-allowed'
                      }`}
                    >
                      {isOpening
                        ? 'Opening…'
                        : item.hasSavedPages
                          ? 'Open in Studio'
                          : 'Cataloged Only'}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(item.id);
                        setDraftTitle(item.title);
                      }}
                      title="Rename comic"
                      aria-label={`Rename ${item.title}`}
                      className="rounded-lg border border-white/[0.08] p-1.5 text-[#8E94A3] hover:border-white/[0.2] hover:text-white transition-colors cursor-pointer"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onRemoveComic(item.id)}
                      title="Remove from library"
                      aria-label={`Remove ${item.title}`}
                      className="rounded-lg border border-white/[0.08] p-1.5 text-[#8E94A3] hover:border-red-500/40 hover:text-red-400 transition-colors cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
