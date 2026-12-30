/**
 * @fileoverview Interactive bottom storyboard timeline strip for navigating beats,
 * auditioning dialogue lines, triggering Foley SFX cues, and reordering panels.
 *
 * Accessibility & layout notes:
 * - Timecode ruler supports keyboard seeking (`Enter` / `Space`) with visible focus ring.
 * - Formats runtimes `>= 60m` as `H:MM:SS` and honors `prefers-reduced-motion` on auto-scroll.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Film,
  GripVertical,
  Loader2,
  Mic,
  Plus,
  Trash2,
  Volume2,
  Zap,
} from 'lucide-react';
import type {
  CharacterVoiceProfile,
  FlattenedBeat,
  SfxCue,
  SfxTriggerTiming,
  VoiceEngine,
} from '../types/comic';
import { audioEngine } from '../utils/audioEngine';
import { foleyEngine, SFX_PRESET_MAP } from '../utils/foleyEngine';
import {
  LINE_EMOTION_OPTIONS,
  getKokoroVoiceShortLabel,
  getNeuralVoiceShortLabel,
} from '../utils/voiceCasting';
import type { TimelinePlan } from '../utils/timelineEngine';

interface StoryboardTimelineProps {
  beats: FlattenedBeat[];
  timelinePlan: TimelinePlan;
  characters: Record<string, CharacterVoiceProfile>;
  activeBeatIdx: number;
  activeLineIdx: number | null;
  playheadSec: number;
  isPlaying: boolean;
  isExporting: boolean;
  voiceEngine: VoiceEngine;
  synthesizingLineId: string | null;
  onSelectBeat: (beatIdx: number, lineIdx?: number | null) => void;
  onSeekTime?: (sec: number) => void;
  onPlayLinePreview: (beatIdx: number, lineIdx: number) => void;
  onReorderPanel: (pageId: string, panelId: string, dir: -1 | 1) => void;
  onDragReorderPanel: (pageId: string, sourcePanelId: string, targetPanelId: string) => void;
  onDeletePanel: (pageId: string, panelId: string) => void;
  onOpenFrameEditor: (pageId: string) => void;
  onAddMorePagesClick: () => void;
  onAddSilentBeat?: () => void;
  enableFoleySfx: boolean;
  onPlaySfxCue: (cue: SfxCue) => void;
  onAddSfxCue: (pageId: string, panelId: string) => void;
  onDeleteSfxCue: (pageId: string, panelId: string, cueId: string) => void;
}

const TRIGGER_SHORT_LABEL: Record<SfxTriggerTiming, string> = {
  panel_enter: 'Enter',
  mid_beat: 'Mid',
  late_beat: 'Late',
};

function formatTimecode(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function WaveformBars({
  peaks,
  seed,
  active,
  tone = 'voice',
}: {
  peaks: number[] | null;
  seed: string;
  active: boolean;
  tone?: 'voice' | 'sfx';
}) {
  const isRealAudio = Boolean(peaks && peaks.length > 0);
  const bars = isRealAudio
    ? peaks!.map((p) => Math.max(16, Math.min(100, Math.round(p * 100))))
    : Array.from({ length: 14 }, (_, i) => {
        const code = seed.charCodeAt(i % Math.max(1, seed.length)) || 65;
        return 18 + ((code * (i + 3) * 13) % 34);
      });

  return (
    <div
      className="flex items-end gap-[2px] h-3.5 shrink-0"
      title={
        isRealAudio
          ? tone === 'sfx'
            ? 'Synthesized Foley waveform'
            : 'Acoustic speech waveform'
          : tone === 'sfx'
            ? 'Procedural Foley ready'
            : 'Voice queued'
      }
      aria-hidden="true"
    >
      {bars.map((height, idx) => (
        <span
          key={idx}
          className={`w-[2px] rounded-full transition-colors ${
            active
              ? 'bg-[#D99B43]'
              : tone === 'sfx'
                ? 'bg-amber-400/75'
                : isRealAudio
                  ? 'bg-emerald-400/65'
                  : 'bg-white/20'
          }`}
          style={{ height: `${height}%` }}
        />
      ))}
    </div>
  );
}

export const StoryboardTimeline: React.FC<StoryboardTimelineProps> = ({
  beats,
  timelinePlan,
  characters,
  activeBeatIdx,
  activeLineIdx,
  playheadSec,
  isPlaying,
  isExporting,
  voiceEngine,
  synthesizingLineId,
  onSelectBeat,
  onSeekTime,
  onPlayLinePreview,
  onReorderPanel,
  onDragReorderPanel,
  onDeletePanel,
  onOpenFrameEditor,
  onAddMorePagesClick,
  onAddSilentBeat,
  enableFoleySfx,
  onPlaySfxCue,
  onAddSfxCue,
  onDeleteSfxCue,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const activeCardRef = useRef<HTMLDivElement>(null);
  const [, setAudioVersion] = useState(0);
  const [draggingPanel, setDraggingPanel] = useState<{ pageId: string; panelId: string } | null>(
    null
  );
  const [dragOverPanelId, setDragOverPanelId] = useState<string | null>(null);

  // Re-render timeline durations & ready states whenever a voice clip finishes synthesizing
  useEffect(() => {
    return audioEngine.subscribe(() => {
      setAudioVersion((v) => v + 1);
    });
  }, []);

  // Keep active scene smoothly visible during playback & export (respecting reduced-motion)
  useEffect(() => {
    if ((isPlaying || isExporting) && activeCardRef.current) {
      const prefersReduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      activeCardRef.current.scrollIntoView({
        behavior: prefersReduced ? 'auto' : 'smooth',
        inline: 'center',
        block: 'nearest',
      });
    }
  }, [activeBeatIdx, isPlaying, isExporting]);

  return (
    <section
      aria-label="Storyboard and Voice Timeline"
      className="rounded-xl border border-white/[0.08] bg-[#0F1014] overflow-hidden"
    >
      {/* Timeline Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] bg-[#131419] px-4 py-2.5">
        <div className="flex items-center gap-3">
          <h2 className="font-display text-sm font-semibold text-white">
            Storyboard & Voice Timeline
          </h2>
          <div className="flex items-center gap-2 text-xs text-[#8C92A4] tabular-nums">
            <span>
              {beats.length} {beats.length === 1 ? 'cut scene' : 'cut scenes'}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatTimecode(timelinePlan.totalDurationSec)} total</span>
            {enableFoleySfx && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-amber-300/90">
                  {timelinePlan.sfxEvents.length} SFX {timelinePlan.sfxEvents.length === 1 ? 'cue' : 'cues'}
                </span>
              </>
            )}
            <span className="hidden md:inline text-[#8C92A4]">
              · Drag scenes within a page to reorder
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {onAddSilentBeat && (
            <button
              type="button"
              onClick={onAddSilentBeat}
              disabled={isExporting}
              className="flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] px-2.5 py-1 text-xs font-medium text-[#C5CAD6] hover:bg-white/[0.09] hover:text-white disabled:opacity-40 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add Beat</span>
            </button>
          )}
          <button
            type="button"
            onClick={onAddMorePagesClick}
            disabled={isExporting}
            className="flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-40 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add PDF / CBZ</span>
          </button>
        </div>
      </div>

      {/* Multi-Track Horizontal Timeline */}
      <div className="flex">
        {/* Track Labels Column (Fixed Left) */}
        <div className="hidden sm:flex w-28 shrink-0 flex-col border-r border-white/[0.07] bg-[#111217] text-[11px] font-medium text-[#8C92A4]">
          <div className="h-7 border-b border-white/[0.06] px-3 flex items-center font-mono text-[10px] text-[#8E94A3]">
            TIMECODE
          </div>
          <div className="h-[138px] border-b border-white/[0.06] px-3 flex flex-col justify-center gap-1">
            <div className="flex items-center gap-1.5 text-white/90">
              <Film className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
              <span>Scenes</span>
            </div>
            <span className="text-[10px] text-[#8E94A3]">Drag to reorder</span>
          </div>
          <div className="min-h-[82px] flex-1 px-3 py-3 flex flex-col justify-center gap-1">
            <div className="flex items-center gap-1.5 text-white/90">
              <Mic className="h-3.5 w-3.5 text-[#5B9BD5]" aria-hidden="true" />
              <span>Voices</span>
            </div>
            <span className="text-[10px] text-[#8E94A3]">
              {voiceEngine === 'gemini'
                ? 'Cinema acting'
                : voiceEngine === 'neural'
                  ? 'Multilingual HD'
                  : voiceEngine === 'kokoro'
                    ? 'Kokoro 8-bit'
                    : 'Browser speech'}
            </span>
          </div>
          {enableFoleySfx && (
            <div className="min-h-[70px] border-t border-white/[0.06] px-3 py-2.5 flex flex-col justify-center gap-1 bg-[#101116]">
              <div className="flex items-center gap-1.5 text-white/90">
                <Zap className="h-3.5 w-3.5 text-[#F59E0B]" aria-hidden="true" />
                <span>Foley / SFX</span>
              </div>
              <span className="text-[10px] text-[#8E94A3]">Action audio cues</span>
            </div>
          )}
        </div>

        {/* Scrollable Synchronized Tracks */}
        <div ref={scrollContainerRef} className="flex-1 overflow-x-auto">
          <div className="inline-flex min-w-full items-stretch divide-x divide-white/[0.06]">
            {beats.map((beat, idx) => {
              const seg = timelinePlan.segments[idx];
              const startSec = seg?.startSec ?? 0;
              const endSec = seg?.endSec ?? startSec + 2.5;
              const durationSec = Math.max(0.2, endSec - startSec);
              const isSelected = idx === activeBeatIdx;
              const isDropTarget =
                dragOverPanelId === beat.panelId &&
                draggingPanel?.pageId === beat.pageId &&
                draggingPanel?.panelId !== beat.panelId;
              const isCrossPageDrag =
                draggingPanel !== null && draggingPanel.pageId !== beat.pageId;
              const cardWidthPx = Math.max(204, Math.min(360, Math.round(durationSec * 42)));

              const hasPlayhead = playheadSec >= startSec && playheadSec <= endSec;
              const playheadPct = hasPlayhead
                ? Math.max(0, Math.min(100, ((playheadSec - startSec) / durationSec) * 100))
                : null;

              return (
                <div
                  key={beat.panelId}
                  ref={isSelected ? activeCardRef : undefined}
                  style={{ width: `${cardWidthPx}px` }}
                  onDragOver={(e) => {
                    if (draggingPanel && draggingPanel.pageId === beat.pageId) {
                      e.preventDefault();
                      setDragOverPanelId(beat.panelId);
                    }
                  }}
                  onDragLeave={() => {
                    if (dragOverPanelId === beat.panelId) {
                      setDragOverPanelId(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (
                      draggingPanel &&
                      draggingPanel.pageId === beat.pageId &&
                      draggingPanel.panelId !== beat.panelId
                    ) {
                      onDragReorderPanel(beat.pageId, draggingPanel.panelId, beat.panelId);
                    }
                    setDraggingPanel(null);
                    setDragOverPanelId(null);
                  }}
                  className={`relative flex shrink-0 flex-col transition-colors ${
                    isDropTarget
                      ? 'bg-[#D99B43]/15 ring-2 ring-inset ring-[#D99B43]'
                      : isSelected
                        ? 'bg-white/[0.035]'
                        : 'bg-transparent hover:bg-white/[0.015]'
                  } ${isCrossPageDrag ? 'opacity-50' : ''}`}
                >
                  {/* Live Synchronized Playhead Needle */}
                  {playheadPct !== null && (
                    <div
                      aria-hidden="true"
                      style={{ left: `${playheadPct}%` }}
                      className="pointer-events-none absolute top-0 bottom-0 z-20 w-[2px] bg-[#D99B43] shadow-[0_0_8px_rgba(217,155,67,0.8)]"
                    >
                      <span className="absolute -left-[4px] top-0 h-2.5 w-2.5 rounded-b-sm bg-[#D99B43]" />
                    </div>
                  )}

                  {/* Click-to-Seek Timecode Ruler Cell */}
                  <div
                    role={onSeekTime && !isExporting ? 'button' : undefined}
                    tabIndex={onSeekTime && !isExporting ? 0 : undefined}
                    aria-label={`Jump playhead to scene ${idx + 1} at ${formatTimecode(startSec)}`}
                    onClick={(e) => {
                      if (isExporting || !onSeekTime) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      const ratio = Math.max(
                        0,
                        Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))
                      );
                      onSeekTime(startSec + ratio * durationSec);
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !isExporting && onSeekTime) {
                        e.preventDefault();
                        onSeekTime(startSec);
                      }
                    }}
                    title="Click anywhere on ruler to jump playhead to exact timecode"
                    className={`flex h-7 items-center justify-between border-b border-white/[0.06] px-2.5 font-mono text-[10px] tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#D99B43] ${
                      onSeekTime && !isExporting ? 'cursor-pointer hover:bg-[#D99B43]/20' : ''
                    } ${isSelected ? 'bg-[#D99B43]/15 text-[#F2C77D]' : 'text-[#8E94A3]'}`}
                  >
                    <span>{formatTimecode(startSec)}</span>
                    <span>
                      P{beat.pageIndex + 1} · Scene {idx + 1}
                    </span>
                  </div>

                  {/* Track 1: Cut Visual Scene Card (Draggable) */}
                  <div className="h-[138px] border-b border-white/[0.06] p-2">
                    <div
                      draggable={!isExporting}
                      onDragStart={(e) => {
                        setDraggingPanel({ pageId: beat.pageId, panelId: beat.panelId });
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        setDraggingPanel(null);
                        setDragOverPanelId(null);
                      }}
                      onClick={() => !isExporting && onSelectBeat(idx, null)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if ((e.key === 'Enter' || e.key === ' ') && !isExporting) {
                          e.preventDefault();
                          onSelectBeat(idx, null);
                        }
                      }}
                      className={`group relative h-full w-full overflow-hidden rounded-lg border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D99B43] ${
                        isSelected
                          ? 'border-[#D99B43] ring-1 ring-[#D99B43]/50'
                          : 'border-white/[0.1] hover:border-white/[0.25]'
                      }`}
                    >
                      {beat.thumbnailUrl ? (
                        <img
                          src={beat.thumbnailUrl}
                          alt={`Scene ${idx + 1} from page ${beat.pageIndex + 1}`}
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          draggable={false}
                          className="h-full w-full object-cover bg-black"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-[#15171D] text-xs text-[#737887]">
                          Scene {idx + 1}
                        </div>
                      )}

                      {/* Subtle Drag Grip Indicator */}
                      {!isExporting && (
                        <div
                          className="absolute left-1.5 top-1.5 rounded bg-black/70 p-0.5 text-white/70 opacity-0 group-hover:opacity-100 transition-opacity cursor-grab"
                          title="Drag to reorder scene on this page"
                        >
                          <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
                        </div>
                      )}

                      {/* Bottom gradient scrim with scene meta */}
                      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2.5 pb-1.5 pt-5 flex items-end justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-white tabular-nums">
                          {durationSec.toFixed(1)}s
                        </span>
                        <span className="truncate text-[10px] text-white/75">
                          {beat.dialogue.length > 0
                            ? `${beat.dialogue.length} ${beat.dialogue.length === 1 ? 'voice' : 'voices'}`
                            : 'Visual beat'}
                        </span>
                      </div>

                      {/* Quick hover/active controls */}
                      {!isExporting && (
                        <div className="absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-md bg-black/80 p-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onReorderPanel(beat.pageId, beat.panelId, -1);
                            }}
                            aria-label="Move scene earlier"
                            className="rounded p-1 text-white/75 hover:bg-white/15 hover:text-white cursor-pointer"
                          >
                            <ChevronLeft className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onReorderPanel(beat.pageId, beat.panelId, 1);
                            }}
                            aria-label="Move scene later"
                            className="rounded p-1 text-white/75 hover:bg-white/15 hover:text-white cursor-pointer"
                          >
                            <ChevronRight className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenFrameEditor(beat.pageId);
                            }}
                            aria-label="Adjust scene crop"
                            className="rounded px-1.5 py-0.5 text-[10px] font-medium text-white/80 hover:bg-white/15 hover:text-white cursor-pointer"
                          >
                            Crop
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeletePanel(beat.pageId, beat.panelId);
                            }}
                            aria-label="Delete scene"
                            className="rounded p-1 text-white/70 hover:bg-red-500/30 hover:text-red-300 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Track 2: Synchronized Character Voice Clips */}
                  <div className="min-h-[82px] flex-1 p-2 space-y-1.5 bg-[#0C0D10]">
                    {beat.dialogue.length === 0 ? (
                      <div className="flex h-full min-h-[62px] items-center justify-center rounded-md border border-dashed border-white/[0.09] px-2 text-[11px] text-[#8E94A3] tabular-nums">
                        Silent hold · {beat.holdDurationSec.toFixed(1)}s
                      </div>
                    ) : (
                      beat.dialogue.map((line, lIdx) => {
                        const profile = characters[line.speaker_name];
                        const dur = audioEngine.estimateLineDurationSec(
                          line.text,
                          profile,
                          line.line_delivery,
                          line.line_emotion
                        );
                        const cached = profile
                          ? audioEngine.hasCachedClip(
                              line.text,
                              profile,
                              line.line_delivery,
                              line.line_emotion
                            )
                          : false;
                        const emotionLabel =
                          line.line_emotion && line.line_emotion !== 'auto'
                            ? LINE_EMOTION_OPTIONS.find((o) => o.value === line.line_emotion)
                                ?.label
                            : null;
                        const isLineActive = isSelected && activeLineIdx === lIdx;
                        const isSynthNow = synthesizingLineId === line.id;
                        const accentColor = profile?.color || '#D99B43';

                        return (
                          <div
                            key={line.id}
                            onClick={() => !isExporting && onSelectBeat(idx, lIdx)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if ((e.key === 'Enter' || e.key === ' ') && !isExporting) {
                                e.preventDefault();
                                onSelectBeat(idx, lIdx);
                              }
                            }}
                            className={`group flex flex-col gap-1 rounded-md border px-2 py-1.5 transition-colors cursor-pointer ${
                              isLineActive
                                ? 'border-[#D99B43] bg-[#D99B43]/15'
                                : 'border-white/[0.09] bg-[#15171E] hover:border-white/[0.22]'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  aria-hidden="true"
                                  className="h-2 w-2 rounded-[2px] shrink-0"
                                  style={{ backgroundColor: accentColor }}
                                />
                                <span className="truncate text-[11px] font-semibold text-white">
                                  {line.speaker_name}
                                </span>
                                {profile && voiceEngine !== 'webspeech' && (
                                  <span className="text-[10px] text-[#8C92A4] shrink-0">
                                    ·{' '}
                                    {voiceEngine === 'kokoro'
                                      ? getKokoroVoiceShortLabel(profile.kokoroVoice)
                                      : voiceEngine === 'neural'
                                        ? getNeuralVoiceShortLabel(profile.neuralVoice)
                                        : profile.geminiVoice}
                                  </span>
                                )}
                                {emotionLabel && (
                                  <span className="truncate text-[10px] text-[#D99B43]/90">
                                    · {emotionLabel}
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                <span className="font-mono text-[10px] text-[#959BA9] tabular-nums">
                                  {dur.toFixed(1)}s
                                </span>
                                {isSynthNow ? (
                                  <Loader2
                                    className="h-3 w-3 animate-spin text-[#D99B43]"
                                    aria-label="Synthesizing voice"
                                  />
                                ) : voiceEngine !== 'webspeech' && cached ? (
                                  <Check
                                    className="h-3 w-3 text-emerald-400"
                                    aria-label="Studio audio ready on timeline"
                                  />
                                ) : voiceEngine !== 'webspeech' ? (
                                  <span title="Not yet rendered — click play to synthesize">
                                    <Clock
                                      className="h-3 w-3 text-amber-400/80"
                                      aria-label="Studio voice queued"
                                    />
                                  </span>
                                ) : null}
                                {!isExporting && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onPlayLinePreview(idx, lIdx);
                                    }}
                                    aria-label={`Play ${line.speaker_name} line`}
                                    className="rounded p-0.5 text-[#959BA9] hover:bg-white/15 hover:text-white cursor-pointer"
                                  >
                                    <Volume2 className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-2">
                              <p className="truncate text-[11px] text-[#A8AEBC]">{line.text}</p>
                              <WaveformBars
                                peaks={
                                  profile
                                    ? audioEngine.getClipPeaks(
                                        line.text,
                                        profile,
                                        line.line_delivery,
                                        line.line_emotion
                                      )
                                    : null
                                }
                                seed={line.text}
                                active={isLineActive}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Track 3: Optional Synchronized Foley & SFX Cues */}
                  {enableFoleySfx && (
                    <div className="min-h-[70px] border-t border-white/[0.06] p-2 space-y-1.5 bg-[#0A0B0E]">
                      {beat.sfxCues.length === 0 ? (
                        <button
                          type="button"
                          disabled={isExporting}
                          onClick={() => onAddSfxCue(beat.pageId, beat.panelId)}
                          className="flex h-full min-h-[50px] w-full items-center justify-center gap-1 rounded-md border border-dashed border-white/[0.1] px-2 text-[11px] text-[#8E94A3] hover:border-amber-400/40 hover:text-amber-300 transition-colors cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="h-3 w-3" aria-hidden="true" />
                          <span>Add SFX</span>
                        </button>
                      ) : (
                        <div className="space-y-1.5">
                          {beat.sfxCues.map((cue) => {
                            const preset = SFX_PRESET_MAP[cue.category];
                            const cueColor = preset?.color || '#F59E0B';
                            const peaks = foleyEngine.getCachedPeaks(cue.category, cue.durationSec);
                            return (
                              <div
                                key={cue.id}
                                onClick={() => !isExporting && onSelectBeat(idx, null)}
                                role="button"
                                tabIndex={0}
                                onKeyDown={(e) => {
                                  if ((e.key === 'Enter' || e.key === ' ') && !isExporting) {
                                    e.preventDefault();
                                    onSelectBeat(idx, null);
                                  }
                                }}
                                className="group flex flex-col gap-1 rounded-md border border-amber-400/20 bg-[#151412] px-2 py-1.5 hover:border-amber-400/45 transition-colors cursor-pointer"
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      aria-hidden="true"
                                      className="h-2 w-2 rounded-[2px] shrink-0"
                                      style={{ backgroundColor: cueColor }}
                                    />
                                    <span className="truncate text-[11px] font-semibold text-amber-100">
                                      {cue.label}
                                    </span>
                                  </div>

                                  <div className="flex items-center gap-1 shrink-0">
                                    <span className="font-mono text-[10px] text-[#959BA9] tabular-nums">
                                      {TRIGGER_SHORT_LABEL[cue.trigger]} · {cue.durationSec.toFixed(1)}s
                                    </span>
                                    {!isExporting && (
                                      <>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onPlaySfxCue(cue);
                                          }}
                                          aria-label={`Audition ${cue.label} sound effect`}
                                          className="rounded p-0.5 text-amber-300/80 hover:bg-amber-400/20 hover:text-amber-200 cursor-pointer"
                                        >
                                          <Volume2 className="h-3 w-3" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onDeleteSfxCue(beat.pageId, beat.panelId, cue.id);
                                          }}
                                          aria-label={`Remove ${cue.label} sound effect`}
                                          className="rounded p-0.5 text-[#7D8394] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-red-500/20 hover:text-red-300 cursor-pointer transition-opacity"
                                        >
                                          <Trash2 className="h-3 w-3" />
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-mono text-[10px] text-[#8C92A4] tabular-nums">
                                    {Math.round(cue.intensity * 100)}% gain
                                  </span>
                                  <WaveformBars
                                    peaks={peaks}
                                    seed={`${cue.category}_${cue.label}`}
                                    active={isSelected && isPlaying}
                                    tone="sfx"
                                  />
                                </div>
                              </div>
                            );
                          })}
                          {beat.sfxCues.length < 2 && !isExporting && (
                            <button
                              type="button"
                              onClick={() => onAddSfxCue(beat.pageId, beat.panelId)}
                              className="flex w-full items-center justify-center gap-1 rounded border border-dashed border-white/[0.07] py-0.5 text-[10px] text-[#7D8394] hover:border-amber-400/35 hover:text-amber-300 transition-colors cursor-pointer"
                            >
                              <Plus className="h-2.5 w-2.5" aria-hidden="true" />
                              <span>Add 2nd SFX</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
};
