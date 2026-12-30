/**
 * @fileoverview Voice Cast stage for reviewing detected speakers, switching voice engines,
 * overriding per-character actor/rate/pitch/style settings, previewing lines, merging duplicate
 * speaker labels, displaying quota notices, and recasting all voices.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Volume2,
  Square,
  Loader2,
  Sparkles,
  ArrowRight,
  Check,
  RefreshCw,
  Clock,
} from 'lucide-react';
import type {
  CharacterVoiceProfile,
  ComicPage,
  GeminiVoiceName,
  KokoroVoiceName,
  LineEmotion,
  NeuralVoiceName,
  ProcessingOverlayState,
  TtsQuotaNotice,
  VoiceEngine,
} from '../types/comic';
import {
  GEMINI_VOICE_OPTIONS,
  KOKORO_VOICE_OPTIONS,
  NEURAL_VOICE_OPTIONS,
  formatAgeBracket,
} from '../utils/voiceCasting';
import { audioEngine } from '../utils/audioEngine';
import { ProcessingTheater } from './ProcessingTheater';

interface VoicesStageProps {
  pages: ComicPage[];
  characters: Record<string, CharacterVoiceProfile>;
  voiceEngine: VoiceEngine;
  onVoiceEngineChange: (engine: VoiceEngine) => void;
  browserVoices: SpeechSynthesisVoice[];
  ttsQuotaNotice: TtsQuotaNotice | null;
  onSetTtsQuotaNotice: (notice: TtsQuotaNotice | null) => void;
  onUpdateCharacter: (speakerName: string, patch: Partial<CharacterVoiceProfile>) => void;
  onMergeSpeaker?: (sourceSpeaker: string, targetSpeaker: string) => void;
  onRecastAll: () => void;
  onContinueToPlayer: () => void;
}

export const VoicesStage: React.FC<VoicesStageProps> = ({
  pages,
  characters,
  voiceEngine,
  onVoiceEngineChange,
  browserVoices,
  ttsQuotaNotice,
  onSetTtsQuotaNotice,
  onUpdateCharacter,
  onMergeSpeaker,
  onRecastAll,
  onContinueToPlayer,
}) => {
  const [previewingSpeaker, setPreviewingSpeaker] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [audioVersion, setAudioVersion] = useState(0);
  const cancelSynthRef = useRef(false);
  const [ttsTheater, setTtsTheater] = useState<ProcessingOverlayState>({
    active: false,
    phase: 'tts',
    title: '',
    detail: '',
    completed: 0,
    total: 0,
    elapsedSec: 0,
    etaSec: null,
  });

  useEffect(() => {
    return audioEngine.subscribe(() => setAudioVersion((v) => v + 1));
  }, []);

  const characterList = Object.values(characters);

  const cacheStats = useMemo(
    () => audioEngine.countCachedLines(pages, characters),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pages, characters, audioVersion]
  );

  const allCached = cacheStats.total > 0 && cacheStats.cached >= cacheStats.total;

  const findSampleLineForSpeaker = (
    speakerName: string
  ): { text: string; lineDelivery?: string; lineEmotion?: LineEmotion } => {
    for (const page of pages) {
      for (const panel of page.panels) {
        for (const line of panel.dialogue_sequence) {
          if (line.speaker_name === speakerName && line.text.trim()) {
            return {
              text: line.text.trim(),
              lineDelivery: line.line_delivery,
              lineEmotion: line.line_emotion,
            };
          }
        }
      }
    }
    return {
      text: `This is ${speakerName} testing voice delivery for the motion comic.`,
    };
  };

  const handlePreview = async (profile: CharacterVoiceProfile) => {
    setPreviewError(null);
    if (previewingSpeaker === profile.speakerName) {
      audioEngine.stop();
      setPreviewingSpeaker(null);
      return;
    }

    audioEngine.stop();
    setPreviewingSpeaker(profile.speakerName);
    const sample = findSampleLineForSpeaker(profile.speakerName);

    try {
      await audioEngine.speakLine(sample.text, profile, voiceEngine, {
        fallbackToWebSpeechOnQuota: true,
        lineDelivery: sample.lineDelivery,
        lineEmotion: sample.lineEmotion,
        onQuotaFallback: (retryAfterSec) => {
          onSetTtsQuotaNotice({
            retryAfterSec,
            remainingLines: Math.max(1, cacheStats.total - cacheStats.cached),
          });
        },
      });
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Voice preview failed.');
    } finally {
      setPreviewingSpeaker(null);
    }
  };

  const handleCancelPreRender = () => {
    cancelSynthRef.current = true;
    setTtsTheater((prev) => ({ ...prev, active: false }));
  };

  const handlePreRenderAll = async () => {
    setPreviewError(null);
    cancelSynthRef.current = false;
    const startTime = performance.now();
    const targetEngine: VoiceEngine = voiceEngine === 'webspeech' ? 'gemini' : voiceEngine;
    const isKokoro = targetEngine === 'kokoro';
    const isNeural = targetEngine === 'neural';
    const speedNote = isKokoro
      ? 'Kokoro 8-bit Local · 24kHz · Offline'
      : isNeural
        ? 'Multilingual HD 96kbps · 4× parallel · Zero tokens'
        : 'Multi-Speaker Screenplay · 1 call/scene · HD failover';
    setTtsTheater({
      active: true,
      phase: 'tts',
      title: 'Synthesizing Cast Audio Tracks',
      detail: 'Preparing character dialogue lines...',
      completed: 0,
      total: Math.max(1, cacheStats.total),
      elapsedSec: 0,
      etaSec: null,
      speedNote,
      canCancel: true,
    });

    try {
      const synthRes = await audioEngine.preSynthesizePages(
        pages,
        characters,
        (completed, total, currentLine) => {
          if (cancelSynthRef.current) return;
          const elapsedSec = (performance.now() - startTime) / 1000;
          const avg = completed > 0 ? elapsedSec / completed : isNeural ? 0.45 : isKokoro ? 2.1 : 0.8;
          const remaining = Math.max(0, total - completed);
          setTtsTheater({
            active: true,
            phase: 'tts',
            title: `Synthesizing Cast Audio Tracks (${completed} of ${total})`,
            detail: currentLine || 'Generating expressive narration...',
            completed,
            total: Math.max(1, total),
            elapsedSec,
            etaSec: remaining > 0 ? Math.max(1, Math.round(avg * remaining)) : 0,
            speedNote,
            canCancel: true,
          });
        },
        () => cancelSynthRef.current,
        {
          engine: targetEngine,
          fallbackToNeuralOnQuota: true,
        }
      );
      if (!cancelSynthRef.current) {
        if (synthRes.harmonizedEngine && synthRes.harmonizedEngine !== targetEngine) {
          audioEngine.setActiveEngine(synthRes.harmonizedEngine);
          onVoiceEngineChange(synthRes.harmonizedEngine);
          onSetTtsQuotaNotice({
            retryAfterSec: Math.max(10, synthRes.retryAfterSec || 45),
            remainingLines: 0,
            message:
              'Cinema Acting quota was reached—harmonized the entire cast to 96kbps Multilingual HD so every character keeps one consistent voice from start to finish.',
          });
        } else {
          onSetTtsQuotaNotice(null);
        }
      }
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Failed to synthesize voice audio.');
    } finally {
      setTtsTheater((prev) => ({ ...prev, active: false }));
    }
  };

  return (
    <div className="mx-auto max-w-[1440px] px-6 py-8 space-y-6">
      {ttsTheater.active && (
        <ProcessingTheater state={ttsTheater} onCancel={handleCancelPreRender} />
      )}

      {/* Header & Voice Engine Selector */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-white">
            Automated Visual Voice Cast
          </h1>
          <p className="text-sm text-[#959BA9] max-w-2xl">
            Every speaker is automatically cast from the comic artwork—matching male vs. female voices and differentiating older vs. younger characters. Swap or fine-tune any voice below.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="Speech synthesis engine"
            className="flex flex-wrap items-center rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5"
          >
            <button
              type="button"
              onClick={() => onVoiceEngineChange('gemini')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                voiceEngine === 'gemini'
                  ? 'bg-white/[0.14] text-white'
                  : 'text-[#8C92A4] hover:text-[#E5E7EB]'
              }`}
            >
              Cinema Acting
            </button>
            <button
              type="button"
              onClick={() => onVoiceEngineChange('neural')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                voiceEngine === 'neural'
                  ? 'bg-white/[0.14] text-white'
                  : 'text-[#8C92A4] hover:text-[#E5E7EB]'
              }`}
            >
              Multilingual HD
            </button>
            <button
              type="button"
              onClick={() => onVoiceEngineChange('kokoro')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                voiceEngine === 'kokoro'
                  ? 'bg-white/[0.14] text-white'
                  : 'text-[#8C92A4] hover:text-[#E5E7EB]'
              }`}
            >
              Kokoro 8-bit (Local)
            </button>
            <button
              type="button"
              onClick={() => onVoiceEngineChange('webspeech')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                voiceEngine === 'webspeech'
                  ? 'bg-white/[0.14] text-white'
                  : 'text-[#8C92A4] hover:text-[#E5E7EB]'
              }`}
            >
              Browser Speech
            </button>
          </div>

          {characterList.length > 0 && (
            <button
              type="button"
              onClick={onRecastAll}
              disabled={ttsTheater.active}
              title="Re-run visual gender & age auto-casting across all characters"
              className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-2 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-45 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Auto Re-Cast</span>
            </button>
          )}

          {voiceEngine !== 'webspeech' && characterList.length > 0 && (
            <button
              type="button"
              onClick={() => void handlePreRenderAll()}
              disabled={ttsTheater.active}
              className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-45 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {ttsTheater.active ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D99B43]" aria-hidden="true" />
              ) : allCached ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[#D99B43]" aria-hidden="true" />
              )}
              <span>
                {ttsTheater.active
                  ? `Synthesizing ${ttsTheater.completed}/${ttsTheater.total}`
                  : allCached
                    ? `All ${cacheStats.total} Clips Ready`
                    : `Pre-Render Voices (${cacheStats.cached}/${cacheStats.total})`}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={onContinueToPlayer}
            disabled={pages.every((p) => p.panels.length === 0)}
            className="flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span>Back to Studio</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <p className="text-xs text-[#8C92A4]">
        {voiceEngine === 'gemini'
          ? 'Cinema Acting directs up to 6 lines across 2 characters in a single multi-speaker screenplay call (~3s per scene) with genuine shouting, whispers, and tension—automatically failing over to 96kbps Multilingual HD if quota is reached.'
          : voiceEngine === 'neural'
            ? 'Multilingual HD renders next-gen 96kbps neural voices in 4× parallel (~0.5s per line) with rich human phrasing and zero Gemini token burn.'
            : voiceEngine === 'kokoro'
              ? 'Kokoro 8-bit runs 100% locally at 24kHz with zero cloud API calls and full 48kHz stereo MP4 mastering.'
              : 'Browser Speech plays local system voices for instant offline preview. Exporting .MP4 automatically renders Cinema Acting / HD voices into your video.'}
      </p>

      {ttsQuotaNotice && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#D99B43]/35 bg-[#D99B43]/10 px-4 py-3 text-xs text-[#F5DFB8]">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 shrink-0 text-[#D99B43]" aria-hidden="true" />
            <span>
              {ttsQuotaNotice.retryAfterSec > 0
                ? `Cinema Acting quota cooling down (${ttsQuotaNotice.retryAfterSec}s remaining). Remaining lines automatically render with 96kbps Multilingual HD voices.`
                : 'Cinema Acting quota window refreshed — click Pre-Render Voices to upgrade remaining clips.'}
            </span>
          </div>
        </div>
      )}

      {previewError && (
        <div
          role="alert"
          className="rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200"
        >
          {previewError}
        </div>
      )}

      {/* Character Roster */}
      {characterList.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#111216] px-6 py-12 text-center">
          <p className="text-sm font-medium text-[#E5E7EB]">No dialogue speakers detected yet</p>
          <p className="mt-1 text-xs text-[#8C92A4]">
            Upload a comic PDF in Studio or add dialogue lines in Frame Editor to auto-cast your voices.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#111216]">
          {characterList.map((char) => {
            const isPreviewing = previewingSpeaker === char.speakerName;
            const sampleLine = findSampleLineForSpeaker(char.speakerName);
            const cachedForSpeaker = cacheStats.cachedBySpeaker[char.speakerName] ?? 0;
            const uncachedForSpeaker = cacheStats.uncachedBySpeaker[char.speakerName] ?? 0;
            const totalForSpeaker = cachedForSpeaker + uncachedForSpeaker;
            const genderLabel =
              char.gender === 'male'
                ? 'Male'
                : char.gender === 'female'
                  ? 'Female'
                  : 'Narrator / Neutral';

            return (
              <div
                key={char.speakerName}
                className="grid grid-cols-1 gap-5 p-5 lg:grid-cols-12 lg:items-center"
              >
                {/* Character Identity & Visual Casting Evidence */}
                <div className="lg:col-span-3 space-y-1">
                  <div className="flex items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 rounded-[3px] shrink-0"
                      style={{ backgroundColor: char.color }}
                    />
                    <h2 className="font-display text-base font-semibold text-white truncate">
                      {char.speakerName}
                    </h2>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#D99B43] tabular-nums">
                    <span>{genderLabel}</span>
                    <span aria-hidden="true" className="text-white/25">
                      ·
                    </span>
                    <span>{formatAgeBracket(char.ageBracket)}</span>
                    <span aria-hidden="true" className="text-white/25">
                      ·
                    </span>
                    <span className="text-[#8C92A4]">
                      {char.lineCount} {char.lineCount === 1 ? 'line' : 'lines'}
                    </span>
                    {voiceEngine !== 'webspeech' && totalForSpeaker > 0 && (
                      <>
                        <span aria-hidden="true" className="text-white/25">
                          ·
                        </span>
                        <span
                          className={
                            cachedForSpeaker >= totalForSpeaker
                              ? 'text-emerald-400'
                              : 'text-amber-300'
                          }
                        >
                          {cachedForSpeaker}/{totalForSpeaker} ready
                        </span>
                      </>
                    )}
                  </div>
                  {char.visualTraits && (
                    <p className="line-clamp-1 text-[11px] text-[#8C92A4]">
                      {char.visualTraits}
                    </p>
                  )}
                  <p className="line-clamp-1 pt-0.5 text-xs italic text-[#737887]">
                    "{sampleLine.text}"
                  </p>
                  {onMergeSpeaker && characterList.length > 1 && (
                    <div className="pt-1">
                      <select
                        aria-label={`Merge ${char.speakerName} into another character`}
                        defaultValue=""
                        onChange={(e) => {
                          const target = e.target.value;
                          if (target && target !== char.speakerName) {
                            onMergeSpeaker(char.speakerName, target);
                          }
                          e.target.value = '';
                        }}
                        className="rounded-md border border-white/[0.08] bg-[#0B0C0F] px-2 py-1 text-[11px] text-[#959BA9] hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                      >
                        <option value="">Merge duplicate speaker into…</option>
                        {characterList
                          .filter((other) => other.speakerName !== char.speakerName)
                          .map((other) => (
                            <option key={other.speakerName} value={other.speakerName}>
                              {other.speakerName} ({other.lineCount} lines)
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>

                {/* Voice Selection & Performance Direction */}
                <div className="lg:col-span-4 space-y-2">
                  {voiceEngine === 'kokoro' ? (
                    <>
                      <label className="block space-y-1">
                        <span className="block text-[11px] font-medium text-[#8C92A4]">
                          Kokoro-82M Studio Voice Actor
                        </span>
                        <select
                          value={char.kokoroVoice || 'am_michael'}
                          onChange={(e) =>
                            onUpdateCharacter(char.speakerName, {
                              kokoroVoice: e.target.value as KokoroVoiceName,
                            })
                          }
                          className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                        >
                          {KOKORO_VOICE_OPTIONS.map((opt) => (
                            <option key={opt.name} value={opt.name}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="text-[11px] text-[#7D8394]">
                        {KOKORO_VOICE_OPTIONS.find((v) => v.name === char.kokoroVoice)?.descriptor}
                      </p>
                    </>
                  ) : voiceEngine === 'neural' ? (
                    <>
                      <label className="block space-y-1">
                        <span className="block text-[11px] font-medium text-[#8C92A4]">
                          Multilingual HD Voice Actor (96kbps)
                        </span>
                        <select
                          value={char.neuralVoice || 'en-US-AndrewMultilingualNeural'}
                          onChange={(e) =>
                            onUpdateCharacter(char.speakerName, {
                              neuralVoice: e.target.value as NeuralVoiceName,
                            })
                          }
                          className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                        >
                          {NEURAL_VOICE_OPTIONS.map((opt) => (
                            <option key={opt.name} value={opt.name}>
                              {opt.label} — {opt.ageProfile}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="text-[11px] text-[#7D8394]">
                        {NEURAL_VOICE_OPTIONS.find((v) => v.name === char.neuralVoice)?.descriptor}
                      </p>
                    </>
                  ) : voiceEngine === 'gemini' ? (
                    <>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="space-y-1">
                          <span className="block text-[11px] font-medium text-[#8C92A4]">
                            Gemini Acting Voice
                          </span>
                          <select
                            value={char.geminiVoice}
                            onChange={(e) =>
                              onUpdateCharacter(char.speakerName, {
                                geminiVoice: e.target.value as GeminiVoiceName,
                              })
                            }
                            className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                          >
                            {GEMINI_VOICE_OPTIONS.map((opt) => (
                              <option key={opt.name} value={opt.name}>
                                {opt.label} — {opt.ageProfile}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="space-y-1">
                          <span className="block text-[11px] font-medium text-[#8C92A4]">
                            Acting Direction
                          </span>
                          <input
                            type="text"
                            value={char.stylePrompt}
                            onChange={(e) =>
                              onUpdateCharacter(char.speakerName, { stylePrompt: e.target.value })
                            }
                            placeholder="e.g. Weathered older detective"
                            className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-[#E5E7EB] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                          />
                        </label>
                      </div>
                      <p className="text-[11px] text-[#7D8394]">
                        {GEMINI_VOICE_OPTIONS.find((v) => v.name === char.geminiVoice)?.descriptor}
                      </p>
                    </>
                  ) : (
                    <label className="block space-y-1">
                      <span className="block text-[11px] font-medium text-[#8C92A4]">
                        System Speech Voice
                      </span>
                      <select
                        value={char.webSpeechVoiceURI}
                        onChange={(e) =>
                          onUpdateCharacter(char.speakerName, {
                            webSpeechVoiceURI: e.target.value,
                          })
                        }
                        className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                      >
                        {browserVoices.length === 0 && (
                          <option value="">Default System Voice</option>
                        )}
                        {browserVoices.map((v) => (
                          <option key={v.voiceURI} value={v.voiceURI}>
                            {v.name} ({v.lang})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>

                {/* Rate & Pitch Sliders */}
                <div className="lg:col-span-3 space-y-1.5">
                  <div className="grid grid-cols-2 gap-4">
                    <label className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#8C92A4]">Pace</span>
                        <span className="font-mono text-[#E5E7EB] tabular-nums">
                          {char.rate.toFixed(2)}x
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.7}
                        max={1.4}
                        step={0.05}
                        value={char.rate}
                        onChange={(e) =>
                          onUpdateCharacter(char.speakerName, { rate: Number(e.target.value) })
                        }
                        className="w-full accent-[#D99B43] cursor-pointer"
                      />
                    </label>

                    <label className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#8C92A4]">Pitch</span>
                        <span className="font-mono text-[#E5E7EB] tabular-nums">
                          {char.pitch > 0 ? `+${char.pitch}` : char.pitch} st
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-6}
                        max={6}
                        step={1}
                        value={char.pitch}
                        onChange={(e) =>
                          onUpdateCharacter(char.speakerName, { pitch: Number(e.target.value) })
                        }
                        className="w-full accent-[#D99B43] cursor-pointer"
                      />
                    </label>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[10px] text-[#7D8394]">
                    <span>1.00x / 0 st keeps pure studio voice clarity</span>
                    {(Math.abs(char.rate - 1.0) > 0.01 || char.pitch !== 0) && (
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateCharacter(char.speakerName, { rate: 1.0, pitch: 0 })
                        }
                        className="text-[#D99B43] hover:text-[#F2C77D] cursor-pointer whitespace-nowrap"
                      >
                        Reset 1x/0
                      </button>
                    )}
                  </div>
                </div>

                {/* Preview Action */}
                <div className="lg:col-span-2 flex lg:justify-end">
                  <button
                    type="button"
                    onClick={() => void handlePreview(char)}
                    className={`flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isPreviewing
                        ? 'border-[#D99B43] bg-[#D99B43]/15 text-[#F1C27B]'
                        : 'border-white/[0.1] bg-white/[0.04] text-[#E5E7EB] hover:bg-white/[0.09]'
                    }`}
                  >
                    {isPreviewing ? (
                      <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    ) : (
                      <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{isPreviewing ? 'Stop' : 'Preview Voice'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
