/**
 * @fileoverview Sticky studio header bar with stage tabs (`StudioStage`), live batch/library
 * count badges, debug log download button (`logs/panelreel-debug.log`), and primary Export CTA.
 */
import React from 'react';
import { FileText } from 'lucide-react';
import type { StudioStage } from '../types/comic';
import { crashLogger } from '../utils/crashLogger';

interface TopBarProps {
  activeStage: StudioStage;
  onSelectStage: (stage: StudioStage) => void;
  canExport: boolean;
  onExportClick: () => void;
  batchCount?: number;
  libraryCount?: number;
}

const NAV_ITEMS: Array<{ id: StudioStage; label: string }> = [
  { id: 'studio', label: 'Studio' },
  { id: 'library', label: 'Library' },
  { id: 'batch', label: 'Batch Factory' },
  { id: 'frames', label: 'Frame Editor' },
  { id: 'voices', label: 'Voice Cast' },
  { id: 'import', label: 'Pages' },
];

export const TopBar: React.FC<TopBarProps> = ({
  activeStage,
  onSelectStage,
  canExport,
  onExportClick,
  batchCount = 0,
  libraryCount = 0,
}) => {
  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#09090B]/92 backdrop-blur-xl">
      <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-4 sm:gap-8 px-4 sm:px-6">
        <button
          type="button"
          onClick={() => onSelectStage('studio')}
          className="font-display text-lg font-semibold tracking-tight text-white hover:text-white/90 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] rounded py-1 cursor-pointer"
        >
          PanelReel
        </button>

        <nav
          aria-label="Studio navigation"
          className="flex items-center gap-5 sm:gap-8 overflow-x-auto no-scrollbar"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = activeStage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onSelectStage(item.id)}
                className={`relative flex min-h-[44px] items-center gap-1.5 py-3 text-sm font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer ${
                  isActive
                    ? 'text-white'
                    : 'text-[#8E94A3] hover:text-[#E5E7EB]'
                }`}
              >
                <span>{item.label}</span>
                {item.id === 'batch' && batchCount > 0 && (
                  <span className="font-mono text-xs text-[#D99B43] tabular-nums">
                    ({batchCount})
                  </span>
                )}
                {item.id === 'library' && libraryCount > 0 && (
                  <span className="font-mono text-xs text-[#D99B43] tabular-nums">
                    ({libraryCount})
                  </span>
                )}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-[2px] bg-[#D99B43]"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void crashLogger.downloadDebugLogFile()}
            title="Download Debug & Crash Log (logs/panelreel-debug.log)"
            aria-label="Download Debug and Crash Log"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-[#8E94A3] hover:border-white/[0.18] hover:text-white transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer"
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={onExportClick}
            disabled={!canExport}
            className={`px-4 py-2 text-xs font-semibold rounded-lg transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] focus-visible:ring-offset-2 focus-visible:ring-offset-[#09090B] ${
              canExport
                ? 'bg-white text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer'
                : 'bg-white/[0.06] text-[#8E94A3] cursor-not-allowed'
            }`}
          >
            Export Video
          </button>
        </div>
      </div>
    </header>
  );
};
