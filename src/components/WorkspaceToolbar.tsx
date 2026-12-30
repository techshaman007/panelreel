/**
 * @fileoverview Secondary studio control bar for output aspect ratio (`16:9` / `9:16`),
 * comic reading order (`ltr` / `rtl`), Vision model selection, voice engine selection,
 * and inline page/panel/voice/runtime metrics (`H:MM:SS` for 60+ min films).
 */
import React from 'react';
import { Monitor, Smartphone, ArrowRight, ArrowLeft } from 'lucide-react';
import type { AspectRatio, ReadingOrder, VisionModel, VoiceEngine } from '../types/comic';

interface WorkspaceToolbarProps {
  aspectRatio: AspectRatio;
  onAspectRatioChange: (ratio: AspectRatio) => void;
  readingOrder: ReadingOrder;
  onReadingOrderChange: (order: ReadingOrder) => void;
  visionModel: VisionModel;
  onVisionModelChange: (model: VisionModel) => void;
  voiceEngine: VoiceEngine;
  onVoiceEngineChange: (engine: VoiceEngine) => void;
  pageCount: number;
  panelCount: number;
  speakerCount: number;
  estimatedRuntimeSec: number;
}

function formatRuntime(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const WorkspaceToolbar: React.FC<WorkspaceToolbarProps> = ({
  aspectRatio,
  onAspectRatioChange,
  readingOrder,
  onReadingOrderChange,
  visionModel,
  onVisionModelChange,
  voiceEngine,
  onVoiceEngineChange,
  pageCount,
  panelCount,
  speakerCount,
  estimatedRuntimeSec,
}) => {
  return (
    <div className="border-b border-white/[0.06] bg-[#0D0E12]">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 overflow-x-auto px-4 sm:px-6 py-2.5">
        <div className="flex items-center gap-4 shrink-0">
          {/* Output Aspect Ratio */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[#8C92A4] whitespace-nowrap shrink-0">
              Format
            </span>
            <div
              role="group"
              aria-label="Output video aspect ratio"
              className="flex items-center rounded-lg bg-white/[0.04] p-0.5 border border-white/[0.08]"
            >
              <button
                type="button"
                aria-pressed={aspectRatio === '16:9'}
                onClick={() => onAspectRatioChange('16:9')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer ${
                  aspectRatio === '16:9'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-[#E5E7EB]'
                }`}
              >
                <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                <span>16:9 Cinema</span>
              </button>
              <button
                type="button"
                aria-pressed={aspectRatio === '9:16'}
                onClick={() => onAspectRatioChange('9:16')}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer ${
                  aspectRatio === '9:16'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-[#E5E7EB]'
                }`}
              >
                <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                <span>9:16 Vertical</span>
              </button>
            </div>
          </div>

          <span aria-hidden="true" className="hidden sm:inline text-white/10">
            |
          </span>

          {/* Reading Order */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[#8C92A4] whitespace-nowrap shrink-0">
              Reading Flow
            </span>
            <div
              role="group"
              aria-label="Comic reading direction"
              className="flex items-center rounded-lg bg-white/[0.04] p-0.5 border border-white/[0.08]"
            >
              <button
                type="button"
                aria-pressed={readingOrder === 'ltr'}
                onClick={() => onReadingOrderChange('ltr')}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer ${
                  readingOrder === 'ltr'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-[#E5E7EB]'
                }`}
              >
                <span>Western</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={readingOrder === 'rtl'}
                onClick={() => onReadingOrderChange('rtl')}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer ${
                  readingOrder === 'rtl'
                    ? 'bg-white/[0.14] text-white'
                    : 'text-[#8C92A4] hover:text-[#E5E7EB]'
                }`}
              >
                <ArrowLeft className="h-3 w-3" aria-hidden="true" />
                <span>Manga</span>
              </button>
            </div>
          </div>

          <span aria-hidden="true" className="hidden md:inline text-white/10">
            |
          </span>

          {/* Vision Model */}
          <div className="flex items-center gap-2">
            <label
              htmlFor="vision-model-select"
              className="text-xs font-medium text-[#8C92A4] whitespace-nowrap shrink-0"
            >
              Director AI
            </label>
            <select
              id="vision-model-select"
              value={visionModel}
              onChange={(e) => onVisionModelChange(e.target.value as VisionModel)}
              className="rounded-lg border border-white/[0.08] bg-[#14161B] px-2.5 py-1 text-xs font-medium text-[#E5E7EB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer"
            >
              <option value="gemini-4-hydrogen">Gemini 4 Flash (Recommended)</option>
              <option value="gemini-3.5-flash-lite">Gemini 3.5 Flash Lite (Ultra Fast)</option>
            </select>
          </div>

          <span aria-hidden="true" className="hidden lg:inline text-white/10">
            |
          </span>

          {/* Voice Engine Switcher */}
          <div className="flex items-center gap-2">
            <label
              htmlFor="voice-engine-select"
              className="text-xs font-medium text-[#8C92A4] whitespace-nowrap shrink-0"
            >
              Voices
            </label>
            <select
              id="voice-engine-select"
              value={voiceEngine}
              onChange={(e) => onVoiceEngineChange(e.target.value as VoiceEngine)}
              className="rounded-lg border border-white/[0.08] bg-[#14161B] px-2.5 py-1 text-xs font-medium text-[#E5E7EB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] cursor-pointer"
            >
              <option value="gemini">Cinema Acting (Multi-Speaker)</option>
              <option value="neural">Multilingual HD (Zero Tokens)</option>
              <option value="kokoro">Kokoro 8-bit (Local Offline)</option>
              <option value="webspeech">Browser Speech</option>
            </select>
          </div>
        </div>

        {/* Clean unboxed inline studio metrics */}
        <div className="flex items-center gap-2 text-xs text-[#8C92A4] tabular-nums whitespace-nowrap shrink-0">
          <span>{aspectRatio === '16:9' ? '1920×1080' : '1080×1920'}</span>
          <span aria-hidden="true">·</span>
          <span>
            {pageCount} {pageCount === 1 ? 'page' : 'pages'}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {panelCount} {panelCount === 1 ? 'panel' : 'panels'}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {speakerCount} {speakerCount === 1 ? 'voice' : 'voices'}
          </span>
          {estimatedRuntimeSec > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#D99B43]">~{formatRuntime(estimatedRuntimeSec)} film</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
