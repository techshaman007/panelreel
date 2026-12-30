/**
 * @fileoverview Accessible live progress panel (`role="status"`, `role="progressbar"`) displaying
 * radial completion gauge, elapsed/ETA clock, active page preview, cancel button, and 4-phase
 * production pipeline indicator (`Import Pages -> Direct & Cast -> Synthesize Voices -> Master Video`).
 */
import React from 'react';
import { X, Check } from 'lucide-react';
import type { ProcessingOverlayState } from '../types/comic';

interface ProcessingTheaterProps {
  state: ProcessingOverlayState;
  onCancel?: () => void;
}

const PHASES: Array<{ id: ProcessingOverlayState['phase']; label: string }> = [
  { id: 'pdf', label: 'Import Pages' },
  { id: 'vision', label: 'Direct & Cast' },
  { id: 'tts', label: 'Synthesize Voices' },
  { id: 'recording', label: 'Master Video' },
];

function formatDuration(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const ProcessingTheater: React.FC<ProcessingTheaterProps> = ({ state, onCancel }) => {
  if (!state.active) return null;

  const progress =
    state.total > 0 ? Math.max(0.03, Math.min(1, state.completed / state.total)) : 0.12;
  const percent = Math.round(progress * 100);
  const activePhaseIdx = PHASES.findIndex((p) => p.id === state.phase);

  // SVG circular gauge math
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - progress);

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-xl border border-white/10 bg-[#111216]/95 backdrop-blur-md p-5 sm:p-6 shadow-[0_24px_60px_rgba(0,0,0,0.65)]"
    >
      <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
        {/* Left: Luminous Radial Progress Gauge + Title + Live ETA */}
        <div className="flex items-center gap-5 min-w-0">
          <div className="relative h-20 w-20 shrink-0 flex items-center justify-center">
            <svg className="h-20 w-20 -rotate-90" viewBox="0 0 80 80" aria-hidden="true">
              <circle
                cx="40"
                cy="40"
                r={radius}
                fill="none"
                stroke="rgba(255,255,255,0.08)"
                strokeWidth="4"
              />
              <circle
                cx="40"
                cy="40"
                r={radius}
                fill="none"
                stroke="#D99B43"
                strokeWidth="4"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
                style={{ transition: 'stroke-dashoffset 280ms cubic-bezier(0.16, 1, 0.3, 1)' }}
              />
            </svg>
            <span className="absolute font-mono text-sm font-semibold text-white tabular-nums">
              {percent}%
            </span>
          </div>

          <div className="min-w-0 space-y-1.5">
            <h2 className="font-display text-base font-semibold tracking-tight text-white truncate">
              {state.title}
            </h2>
            <p className="text-xs text-[#9FA5B4] truncate">{state.detail}</p>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#D99B43] font-mono tabular-nums">
              <span>
                {state.etaSec !== null && state.etaSec > 0
                  ? `Est. ${formatDuration(state.etaSec)} remaining`
                  : state.etaSec === 0
                    ? 'Finalizing...'
                    : 'Estimating duration...'}
              </span>
              <span aria-hidden="true" className="text-white/20">
                ·
              </span>
              <span className="text-[#8B91A0]">
                Elapsed {formatDuration(state.elapsedSec)}
              </span>
              {state.total > 0 && (
                <>
                  <span aria-hidden="true" className="text-white/20">
                    ·
                  </span>
                  <span className="text-[#8B91A0]">
                    {state.completed} / {state.total}
                  </span>
                </>
              )}
              {state.speedNote && (
                <>
                  <span aria-hidden="true" className="text-white/20">
                    ·
                  </span>
                  <span className="text-emerald-300/90">{state.speedNote}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right: Active Page Preview Thumbnail + Optional Cancel */}
        <div className="flex items-center gap-4 shrink-0">
          {state.previewImageUrl && (
            <div className="h-16 w-12 overflow-hidden rounded border border-white/15 bg-black shrink-0">
              <img
                src={state.previewImageUrl}
                alt="Currently processing page"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            </div>
          )}

          {state.canCancel && onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/10 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cancel</span>
            </button>
          )}
        </div>
      </div>

      {/* Luminous Optical Progress Bar */}
      <div
        role="progressbar"
        aria-label={state.title || 'Production progress'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-5 relative h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]"
      >
        <div
          className="h-full rounded-full bg-gradient-to-r from-[#B87D2B] to-[#E5B363] relative overflow-hidden"
          style={{
            width: `${percent}%`,
            transition: 'width 240ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        >
          <span
            aria-hidden="true"
            className="animate-cinema-sweep absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-white/45 to-transparent"
          />
        </div>
      </div>

      {/* 4-Stage Studio Pipeline Track */}
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {PHASES.map((phase, idx) => {
          const isComplete = idx < activePhaseIdx;
          const isCurrent = idx === activePhaseIdx;
          return (
            <div
              key={phase.id}
              className={`flex items-center gap-2 text-xs ${
                isCurrent
                  ? 'text-white font-medium'
                  : isComplete
                    ? 'text-[#D99B43]'
                    : 'text-[#686E7D]'
              }`}
            >
              <span className="font-mono text-[11px] tabular-nums">
                {isComplete ? (
                  <Check className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
                ) : (
                  `0${idx + 1}`
                )}
              </span>
              <span className="truncate">{phase.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
