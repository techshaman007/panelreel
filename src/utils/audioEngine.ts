/**
 * @fileoverview Client-side multi-engine speech synthesis, caching, and audio mixdown engine.
 *
 * Supports four {@link VoiceEngine} backends:
 * - `gemini`: `/api/tts`, `/api/tts-batch`, and `/api/tts-screenplay` (multi-speaker).
 * - `neural`: `/api/tts-neural` (Edge Multilingual HD Neural, zero Gemini tokens).
 * - `kokoro`: `/api/tts-kokoro` (local ONNX q8 CPU voice actors).
 * - `webspeech`: Browser `window.speechSynthesis` fallback.
 *
 * Caches decoded speech clips in memory + IndexedDB (`idb-keyval`), exposes
 * {@link TtsRateLimitError} for quota notices, and renders live or offline mixed
 * voice + ambience + Foley SFX soundtracks via Web Audio.
 */
import { createStore, get as idbGet, set as idbSet } from 'idb-keyval';
import type {
  CharacterVoiceProfile,
  ComicPage,
  LineEmotion,
  SfxCue,
  VoiceEngine,
} from '../types/comic';
import { foleyEngine, type ScheduledSfxAudio } from './foleyEngine';
import {
  computeAudioPeaks,
  computeBroadcastGain,
  createStudioVocalEqChain,
  getEmotionGainMultiplier,
  processVoicePitchAndTempo,
  trimAudioBufferSilence,
} from './pitchTimeProcessor';
import {
  getKokoroVoiceShortLabel,
  getNeuralVoiceShortLabel,
  resolveCharacterProfile,
} from './voiceCasting';
import { crashLogger } from './crashLogger';

const ttsCacheStore =
  typeof indexedDB !== 'undefined' ? createStore('panelreel-audio-db', 'tts-clips') : null;
const MAX_IN_MEMORY_AUDIO_CLIPS = 240;

interface CachedClip {
  arrayBuffer: ArrayBuffer;
  durationSec: number;
  peaks: number[];
}

export interface SynthesisQueueItem {
  lineId: string;
  text: string;
  profile: CharacterVoiceProfile;
  lineDelivery?: string;
  lineEmotion?: LineEmotion;
  thumb?: string;
}

export interface ScheduledDialogueAudio {
  startTimeSec: number;
  endTimeSec: number;
  text: string;
  profile: CharacterVoiceProfile;
  lineDelivery?: string;
  lineEmotion?: LineEmotion;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function buildCinemaAmbienceNodes(
  ctx: BaseAudioContext,
  targetGain: GainNode,
  startTime = 0,
  stopTime?: number
): OscillatorNode[] {
  // Subtle, warm low-passed cinematic room pad (never drony or competing with vocal formants)
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 185;
  filter.Q.value = 0.65;
  filter.connect(targetGain);

  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  lfo.type = 'sine';
  lfo.frequency.value = 0.06;
  lfoGain.gain.value = 45;
  lfo.connect(lfoGain);
  lfoGain.connect(filter.frequency);
  lfo.start(startTime);
  if (typeof stopTime === 'number') {
    lfo.stop(stopTime);
  }

  const voices: Array<{ freq: number; type: OscillatorType; gain: number; detune: number }> = [
    { freq: 65.41, type: 'sine', gain: 0.36, detune: 0 },
    { freq: 98.0, type: 'sine', gain: 0.16, detune: -3 },
    { freq: 130.81, type: 'sine', gain: 0.08, detune: 4 },
  ];

  const oscillators: OscillatorNode[] = [lfo];
  for (const v of voices) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = v.type;
    osc.frequency.value = v.freq;
    osc.detune.value = v.detune;
    g.gain.value = v.gain;
    osc.connect(g);
    g.connect(filter);
    osc.start(startTime);
    if (typeof stopTime === 'number') {
      osc.stop(stopTime);
    }
    oscillators.push(osc);
  }
  return oscillators;
}

export class TtsRateLimitError extends Error {
  public readonly retryAfterSec: number;
  constructor(message: string, retryAfterSec: number) {
    super(message);
    this.name = 'TtsRateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

class MotionComicAudioEngine {
  private audioCtx: AudioContext | null = null;
  private masterCompressor: DynamicsCompressorNode | null = null;
  private mediaDest: MediaStreamAudioDestinationNode | null = null;
  private keepAliveOsc: OscillatorNode | null = null;
  private keepAliveGain: GainNode | null = null;
  private liveAmbienceOscs: OscillatorNode[] = [];
  private liveAmbienceGain: GainNode | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private cache = new Map<string, CachedClip>();
  private inFlight = new Map<string, Promise<CachedClip>>();
  private listeners = new Set<() => void>();
  private rateLimitedUntilMs = 0;
  private activeEngine: VoiceEngine = 'gemini';
  private aborted = false;

  public setActiveEngine(engine: VoiceEngine): void {
    if (this.activeEngine !== engine) {
      this.activeEngine = engine;
      this.notify();
    }
  }

  public getActiveEngine(): VoiceEngine {
    return this.activeEngine;
  }

  public getCooldownRemainingSec(): number {
    return Math.max(0, Math.ceil((this.rateLimitedUntilMs - Date.now()) / 1000));
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  private ensureContext(): AudioContext {
    if (!this.audioCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtx();
      this.mediaDest = this.audioCtx.createMediaStreamDestination();

      const comp = this.audioCtx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 20;
      comp.ratio.value = 2.4;
      comp.attack.value = 0.008;
      comp.release.value = 0.18;
      comp.connect(this.audioCtx.destination);
      comp.connect(this.mediaDest);
      this.masterCompressor = comp;
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  public startLiveAmbience(): void {
    const ctx = this.ensureContext();
    if (this.liveAmbienceOscs.length > 0) return;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.036, ctx.currentTime + 0.9);
    if (this.masterCompressor) {
      gain.connect(this.masterCompressor);
    } else {
      gain.connect(ctx.destination);
    }

    this.liveAmbienceGain = gain;
    this.liveAmbienceOscs = buildCinemaAmbienceNodes(ctx, gain, ctx.currentTime);
  }

  public setLiveAmbienceDucked(ducked: boolean): void {
    if (!this.audioCtx || !this.liveAmbienceGain) return;
    const now = this.audioCtx.currentTime;
    const target = ducked ? 0.01 : 0.036;
    this.liveAmbienceGain.gain.cancelScheduledValues(now);
    this.liveAmbienceGain.gain.setTargetAtTime(target, now, 0.16);
  }

  public stopLiveAmbience(): void {
    if (this.liveAmbienceOscs.length > 0) {
      for (const osc of this.liveAmbienceOscs) {
        try {
          osc.stop();
          osc.disconnect();
        } catch {
          // ignore
        }
      }
      this.liveAmbienceOscs = [];
    }
    if (this.liveAmbienceGain) {
      try {
        this.liveAmbienceGain.disconnect();
      } catch {
        // ignore
      }
      this.liveAmbienceGain = null;
    }
  }

  public startRecordingAudioBed(): MediaStream {
    const ctx = this.ensureContext();
    if (!this.mediaDest) {
      this.mediaDest = ctx.createMediaStreamDestination();
    }
    if (!this.keepAliveOsc) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 40;
      gain.gain.value = 0.00001;
      osc.connect(gain);
      gain.connect(this.mediaDest);
      osc.start();
      this.keepAliveOsc = osc;
      this.keepAliveGain = gain;
    }
    return this.mediaDest.stream;
  }

  public stopRecordingAudioBed(): void {
    if (this.keepAliveOsc) {
      try {
        this.keepAliveOsc.stop();
        this.keepAliveOsc.disconnect();
      } catch {
        // ignore
      }
      this.keepAliveOsc = null;
    }
    if (this.keepAliveGain) {
      try {
        this.keepAliveGain.disconnect();
      } catch {
        // ignore
      }
      this.keepAliveGain = null;
    }
  }

  public getCacheKey(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion,
    engineOverride?: VoiceEngine
  ): string {
    const eng = engineOverride ?? this.activeEngine;
    const emo = lineEmotion || 'auto';
    const del = (lineDelivery || '').trim();
    if (eng === 'gemini') {
      return `v3::${profile.geminiVoice}::${profile.stylePrompt.trim()}::${emo}::${del}::${text.trim()}`;
    }
    if (eng === 'neural') {
      const nv = profile.neuralVoice || 'en-US-AndrewMultilingualNeural';
      return `neural::v4::${nv}::${emo}::${del}::${text.trim()}`;
    }
    const kv = profile.kokoroVoice || 'am_michael';
    return `kokoro::v2-q8::${kv}::${emo}::${del}::${text.trim()}`;
  }

  /**
   * Strict single-engine cache lookup (never crosses engines).
   */
  public getCachedClipStrict(
    text: string,
    profile: CharacterVoiceProfile,
    engine: VoiceEngine,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): CachedClip | undefined {
    const key = this.getCacheKey(text, profile, lineDelivery, lineEmotion, engine);
    return this.cache.get(key);
  }

  /**
   * Resolves the best available cached clip for a line (checks the active engine first, then
   * checks Multilingual HD Neural / Kokoro fallback caches).
   */
  private getCachedClipAny(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion,
    engineOverride?: VoiceEngine
  ): CachedClip | undefined {
    const primaryKey = this.getCacheKey(text, profile, lineDelivery, lineEmotion, engineOverride);
    const primary = this.cache.get(primaryKey);
    if (primary) return primary;
    if (engineOverride) return undefined;
    const eng = this.activeEngine;
    if (eng === 'gemini') {
      const neuralKey = this.getCacheKey(text, profile, lineDelivery, lineEmotion, 'neural');
      const neuralHit = this.cache.get(neuralKey);
      if (neuralHit) return neuralHit;
      const kokoroKey = this.getCacheKey(text, profile, lineDelivery, lineEmotion, 'kokoro');
      return this.cache.get(kokoroKey);
    }
    return undefined;
  }

  public hasCachedClip(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion,
    engineOverride?: VoiceEngine
  ): boolean {
    if (engineOverride) {
      return Boolean(
        this.getCachedClipStrict(text, profile, engineOverride, lineDelivery, lineEmotion)
      );
    }
    return Boolean(this.getCachedClipAny(text, profile, lineDelivery, lineEmotion));
  }

  public getClipPeaks(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion,
    engineOverride?: VoiceEngine
  ): number[] | null {
    return (
      this.getCachedClipAny(text, profile, lineDelivery, lineEmotion, engineOverride)?.peaks ?? null
    );
  }

  public getCachedDurationSec(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion,
    engineOverride?: VoiceEngine
  ): number | null {
    const clip = this.getCachedClipAny(text, profile, lineDelivery, lineEmotion, engineOverride);
    if (!clip) return null;
    return clip.durationSec / Math.max(0.65, Math.min(1.5, profile.rate));
  }

  public async hydrateFromPersistentCache(
    pages: ComicPage[],
    characters: Record<string, CharacterVoiceProfile>
  ): Promise<number> {
    if (!ttsCacheStore) return 0;
    const keysToCheck = new Set<string>();
    for (const page of pages) {
      for (const panel of page.panels) {
        for (const line of panel.dialogue_sequence) {
          const trimmed = line.text.trim();
          const profile = resolveCharacterProfile(characters, line.speaker_name);
          if (!trimmed || !profile) continue;
          for (const eng of ['gemini', 'neural', 'kokoro'] as const) {
            const key = this.getCacheKey(trimmed, profile, line.line_delivery, line.line_emotion, eng);
            if (!this.cache.has(key)) {
              keysToCheck.add(key);
            }
          }
        }
      }
    }

    if (keysToCheck.size === 0) return 0;

    let hydratedCount = 0;
    await Promise.all(
      Array.from(keysToCheck).map(async (key) => {
        try {
          const stored = await idbGet<CachedClip>(key, ttsCacheStore);
          if (stored && stored.arrayBuffer && typeof stored.durationSec === 'number') {
            this.cache.set(key, {
              arrayBuffer: stored.arrayBuffer,
              durationSec: stored.durationSec,
              peaks:
                Array.isArray(stored.peaks) && stored.peaks.length > 0
                  ? stored.peaks
                  : Array.from({ length: 14 }, () => 0.45),
            });
            hydratedCount += 1;
          }
        } catch {
          // ignore storage read errors
        }
      })
    );

    if (hydratedCount > 0) {
      this.notify();
    }
    return hydratedCount;
  }

  public estimateLineDurationSec(
    text: string,
    profile?: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): number {
    if (profile) {
      const exact = this.getCachedDurationSec(text, profile, lineDelivery, lineEmotion);
      if (exact !== null) return exact;
    }
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    const rate = profile ? Math.max(0.65, Math.min(1.5, profile.rate)) : 1;
    return Math.max(1.1, words / (2.6 * rate));
  }

  private setCacheClip(key: string, clip: CachedClip): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_IN_MEMORY_AUDIO_CLIPS) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, clip);
  }

  private async decodeAndStoreClip(
    key: string,
    base64Audio: string,
    persist = true
  ): Promise<CachedClip> {
    const arrayBuffer = base64ToArrayBuffer(base64Audio);
    const ctx = this.ensureContext();
    const rawDecoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const trimmed = trimAudioBufferSilence(ctx, rawDecoded);
    const peaks = computeAudioPeaks(trimmed, 14);
    const clip: CachedClip = {
      arrayBuffer,
      durationSec: trimmed.duration,
      peaks,
    };
    if (persist) {
      this.setCacheClip(key, clip);
      if (ttsCacheStore) {
        void idbSet(key, clip, ttsCacheStore).catch(() => {});
      }
    }
    return clip;
  }

  /**
   * Local Expressive Kokoro-82M Studio Actor fetch (/api/tts-kokoro):
   * Genuine StyleTTS2 human intonation across 16 voices, 24kHz WAV, zero tokens, zero rate limits!
   */
  public async fetchOrGetKokoroClip(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): Promise<CachedClip> {
    const trimmed = text.trim();
    const key = this.getCacheKey(trimmed, profile, lineDelivery, lineEmotion, 'kokoro');
    const existing = this.cache.get(key);
    if (existing) return existing;

    if (ttsCacheStore) {
      try {
        const stored = await idbGet<CachedClip>(key, ttsCacheStore);
        if (stored && stored.arrayBuffer && typeof stored.durationSec === 'number') {
          const hydrated: CachedClip = {
            arrayBuffer: stored.arrayBuffer,
            durationSec: stored.durationSec,
            peaks:
              Array.isArray(stored.peaks) && stored.peaks.length > 0
                ? stored.peaks
                : Array.from({ length: 14 }, () => 0.45),
          };
          this.cache.set(key, hydrated);
          this.notify();
          return hydrated;
        }
      } catch {
        // ignore IDB read failure
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const requestPromise = (async () => {
      try {
        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 350));
          }
          const res = await fetchWithTimeout(
            '/api/tts-kokoro',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: trimmed,
                voiceName: profile.kokoroVoice || 'am_michael',
                lineDelivery: lineDelivery || '',
                lineEmotion: lineEmotion || 'auto',
              }),
            },
            45_000
          );

          const data = (await res.json()) as { audioBase64?: string; error?: string };
          if (res.ok && data.audioBase64) {
            const clip = await this.decodeAndStoreClip(key, data.audioBase64);
            this.notify();
            return clip;
          }
          lastErr = new Error(data.error || `Kokoro voice synthesis failed (${res.status}).`);
          if (res.status < 500) {
            throw lastErr;
          }
        }
        throw lastErr ?? new Error('Kokoro voice synthesis failed.');
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, requestPromise);
    return requestPromise;
  }

  /**
   * Zero-Token Edge Express Neural TTS fetch (/api/tts-neural):
   * Fast (~500ms), unlimited cloud alternative with emotion prosody.
   */
  public async fetchOrGetNeuralClip(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): Promise<CachedClip> {
    const trimmed = text.trim();
    const key = this.getCacheKey(trimmed, profile, lineDelivery, lineEmotion, 'neural');
    const existing = this.cache.get(key);
    if (existing) return existing;

    if (ttsCacheStore) {
      try {
        const stored = await idbGet<CachedClip>(key, ttsCacheStore);
        if (stored && stored.arrayBuffer && typeof stored.durationSec === 'number') {
          const hydrated: CachedClip = {
            arrayBuffer: stored.arrayBuffer,
            durationSec: stored.durationSec,
            peaks:
              Array.isArray(stored.peaks) && stored.peaks.length > 0
                ? stored.peaks
                : Array.from({ length: 14 }, () => 0.45),
          };
          this.cache.set(key, hydrated);
          this.notify();
          return hydrated;
        }
      } catch {
        // ignore IDB read failure
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const requestPromise = (async () => {
      try {
        let lastErr: Error | null = null;
        const backoffMs = [0, 500, 1400];
        for (let attempt = 0; attempt < backoffMs.length; attempt++) {
          if (backoffMs[attempt] > 0) {
            const jitter = Math.floor(Math.random() * 250);
            await new Promise((r) => setTimeout(r, backoffMs[attempt] + jitter));
          }
          const res = await fetchWithTimeout(
            '/api/tts-neural',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: trimmed,
                voiceName: profile.neuralVoice || 'en-US-AndrewMultilingualNeural',
                kokoroVoice: profile.kokoroVoice || 'am_michael',
                lineDelivery: lineDelivery || '',
                lineEmotion: lineEmotion || 'auto',
              }),
            },
            35_000
          );

          const data = (await res.json().catch(() => ({}))) as {
            audioBase64?: string;
            error?: string;
            fallbackUsed?: boolean;
            fallbackEngine?: 'kokoro' | 'gemini';
          };
          if (res.ok && data.audioBase64) {
            // Never poison the neural::v4:: IndexedDB cache with cross-engine fallback audio!
            const persistUnderNeuralKey = !data.fallbackUsed;
            const targetKey = data.fallbackUsed && data.fallbackEngine
              ? this.getCacheKey(trimmed, profile, lineDelivery, lineEmotion, data.fallbackEngine)
              : key;
            const clip = await this.decodeAndStoreClip(
              targetKey,
              data.audioBase64,
              persistUnderNeuralKey || Boolean(data.fallbackEngine)
            );
            this.notify();
            return clip;
          }
          lastErr = new Error(data.error || `Neural voice synthesis failed (${res.status}).`);
          if (res.status < 500) {
            throw lastErr;
          }
        }
        throw lastErr ?? new Error('Neural voice synthesis failed.');
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, requestPromise);
    return requestPromise;
  }

  public async fetchOrGetGeminiClip(
    text: string,
    profile: CharacterVoiceProfile,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): Promise<CachedClip> {
    const trimmed = text.trim();
    const key = this.getCacheKey(trimmed, profile, lineDelivery, lineEmotion, 'gemini');
    const existing = this.cache.get(key);
    if (existing) return existing;

    if (ttsCacheStore) {
      try {
        const stored = await idbGet<CachedClip>(key, ttsCacheStore);
        if (stored && stored.arrayBuffer && typeof stored.durationSec === 'number') {
          const hydrated: CachedClip = {
            arrayBuffer: stored.arrayBuffer,
            durationSec: stored.durationSec,
            peaks:
              Array.isArray(stored.peaks) && stored.peaks.length > 0
                ? stored.peaks
                : Array.from({ length: 14 }, () => 0.45),
          };
          this.cache.set(key, hydrated);
          this.notify();
          return hydrated;
        }
      } catch {
        // ignore IDB read failure
      }
    }

    const cooldownSec = this.getCooldownRemainingSec();
    if (cooldownSec > 0) {
      throw new TtsRateLimitError(
        `Gemini Free Tier TTS quota cooling down (${cooldownSec}s remaining).`,
        cooldownSec
      );
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const requestPromise = (async () => {
      try {
        const res = await fetchWithTimeout(
          '/api/tts',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: trimmed,
              voiceName: profile.geminiVoice,
              style: profile.stylePrompt || profile.detectedTone,
              lineDelivery: lineDelivery || '',
              lineEmotion: lineEmotion || 'auto',
            }),
          },
          50_000
        );

        const data = (await res.json()) as {
          audioBase64?: string;
          error?: string;
          quotaExceeded?: boolean;
          retryAfterSec?: number;
        };

        if (res.status === 429 || data.quotaExceeded) {
          const retrySec = Math.max(1, data.retryAfterSec ?? 45);
          this.rateLimitedUntilMs = Date.now() + retrySec * 1000;
          this.notify();
          throw new TtsRateLimitError(
            data.error ||
              `Gemini Free Tier TTS rate limit reached. Ready again in ${retrySec}s.`,
            retrySec
          );
        }

        if (!res.ok || !data.audioBase64) {
          throw new Error(data.error || `Voice synthesis failed (${res.status}).`);
        }

        const clip = await this.decodeAndStoreClip(key, data.audioBase64);
        this.notify();
        return clip;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, requestPromise);
    return requestPromise;
  }

  /**
   * Unified single-line fetch honoring the active voice engine ('gemini', 'neural', or 'kokoro')
   * with automatic zero-token failover to 96kbps Multilingual HD Neural voices if Gemini hits 429 quota.
   */
  public async fetchOrGetClipForEngine(
    text: string,
    profile: CharacterVoiceProfile,
    engine: VoiceEngine,
    lineDelivery?: string,
    lineEmotion?: LineEmotion
  ): Promise<CachedClip> {
    if (engine === 'gemini') {
      try {
        return await this.fetchOrGetGeminiClip(text, profile, lineDelivery, lineEmotion);
      } catch (err) {
        if (err instanceof TtsRateLimitError) {
          return this.fetchOrGetNeuralClip(text, profile, lineDelivery, lineEmotion);
        }
        throw err;
      }
    }
    if (engine === 'neural') {
      return this.fetchOrGetNeuralClip(text, profile, lineDelivery, lineEmotion);
    }
    return this.fetchOrGetKokoroClip(text, profile, lineDelivery, lineEmotion);
  }

  /**
   * Multi-Speaker Screenplay batch (/api/tts-screenplay):
   * Performs up to 8 dramatic lines across 2 distinct studio actors in ONE single Gemini 3.8 call
   * (~3s total for an entire scene) with true human intonation and conversation chemistry!
   */
  private async fetchScreenplayBatch(batch: SynthesisQueueItem[]): Promise<boolean> {
    const cooldownSec = this.getCooldownRemainingSec();
    if (cooldownSec > 0) {
      throw new TtsRateLimitError(
        `Gemini Free Tier TTS quota cooling down (${cooldownSec}s remaining).`,
        cooldownSec
      );
    }

    // Build speaker list (2 distinct Gemini voices)
    const speakerByVoice = new Map<string, { speaker: string; voiceName: string; style: string }>();
    const itemsPayload: Array<{
      id: string;
      speaker: string;
      voiceName: string;
      text: string;
      lineDelivery: string;
      lineEmotion: LineEmotion;
      style: string;
    }> = [];

    for (const it of batch) {
      const voice = it.profile.geminiVoice;
      let sp = speakerByVoice.get(voice);
      if (!sp) {
        const cleanLabel =
          it.profile.speakerName.replace(/[^a-zA-Z0-9 ]/g, '').trim() || `Actor${speakerByVoice.size + 1}`;
        // Ensure unique speaker label even if two profiles share a normalized name
        const usedLabels = new Set(Array.from(speakerByVoice.values()).map((s) => s.speaker));
        const label = usedLabels.has(cleanLabel) ? `${cleanLabel}${speakerByVoice.size + 1}` : cleanLabel;
        sp = {
          speaker: label,
          voiceName: voice,
          style: it.profile.stylePrompt || it.profile.detectedTone || 'natural dramatic voice acting',
        };
        speakerByVoice.set(voice, sp);
      }
      itemsPayload.push({
        id: it.lineId,
        speaker: sp.speaker,
        voiceName: sp.voiceName,
        text: it.text.trim(),
        lineDelivery: it.lineDelivery || '',
        lineEmotion: it.lineEmotion || 'auto',
        style: it.profile.stylePrompt || it.profile.detectedTone || '',
      });
    }

    const speakers = Array.from(speakerByVoice.values());
    if (speakers.length !== 2) {
      return this.fetchSpeakerBatch(batch);
    }

    const res = await fetchWithTimeout(
      '/api/tts-screenplay',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          speakers,
          items: itemsPayload,
        }),
      },
      60_000
    );

    const data = (await res.json()) as {
      clips?: Array<{ id: string; audioBase64: string }>;
      splitFallbackNeeded?: boolean;
      error?: string;
      quotaExceeded?: boolean;
      retryAfterSec?: number;
    };

    if (res.status === 429 || data.quotaExceeded) {
      const retrySec = Math.max(1, data.retryAfterSec ?? 45);
      this.rateLimitedUntilMs = Date.now() + retrySec * 1000;
      this.notify();
      throw new TtsRateLimitError(
        data.error || `Gemini Free Tier TTS rate limit reached. Ready again in ${retrySec}s.`,
        retrySec
      );
    }

    if (!res.ok) {
      throw new Error(data.error || `Screenplay voice synthesis failed (${res.status}).`);
    }

    const byId = new Map((data.clips || []).map((c) => [c.id, c.audioBase64]));
    let storedAny = false;
    for (const item of batch) {
      const b64 = byId.get(item.lineId);
      if (b64) {
        const key = this.getCacheKey(
          item.text,
          item.profile,
          item.lineDelivery,
          item.lineEmotion,
          'gemini'
        );
        await this.decodeAndStoreClip(key, b64);
        storedAny = true;
      }
    }
    if (storedAny) {
      this.notify();
    }

    return (
      !data.splitFallbackNeeded &&
      batch.every((it) =>
        this.hasCachedClip(it.text, it.profile, it.lineDelivery, it.lineEmotion, 'gemini')
      )
    );
  }

  private async fetchSpeakerBatch(batch: SynthesisQueueItem[]): Promise<boolean> {
    if (batch.length <= 1) {
      if (batch.length === 1) {
        await this.fetchOrGetGeminiClip(
          batch[0].text,
          batch[0].profile,
          batch[0].lineDelivery,
          batch[0].lineEmotion
        );
      }
      return true;
    }

    const cooldownSec = this.getCooldownRemainingSec();
    if (cooldownSec > 0) {
      throw new TtsRateLimitError(
        `Gemini Free Tier TTS quota cooling down (${cooldownSec}s remaining).`,
        cooldownSec
      );
    }

    const first = batch[0];
    const res = await fetchWithTimeout(
      '/api/tts-batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceName: first.profile.geminiVoice,
          style: first.profile.stylePrompt || first.profile.detectedTone,
          items: batch.map((it) => ({
            id: it.lineId,
            text: it.text.trim(),
            lineDelivery: it.lineDelivery || '',
            lineEmotion: it.lineEmotion || 'auto',
          })),
        }),
      },
      60_000
    );

    const data = (await res.json()) as {
      clips?: Array<{ id: string; audioBase64: string }>;
      splitFallbackNeeded?: boolean;
      error?: string;
      quotaExceeded?: boolean;
      retryAfterSec?: number;
    };

    if (res.status === 429 || data.quotaExceeded) {
      const retrySec = Math.max(1, data.retryAfterSec ?? 45);
      this.rateLimitedUntilMs = Date.now() + retrySec * 1000;
      this.notify();
      throw new TtsRateLimitError(
        data.error || `Gemini Free Tier TTS rate limit reached. Ready again in ${retrySec}s.`,
        retrySec
      );
    }

    if (!res.ok) {
      throw new Error(data.error || `Batch voice synthesis failed (${res.status}).`);
    }

    const byId = new Map((data.clips || []).map((c) => [c.id, c.audioBase64]));
    let storedAny = false;
    for (const item of batch) {
      const b64 = byId.get(item.lineId);
      if (b64) {
        const key = this.getCacheKey(
          item.text,
          item.profile,
          item.lineDelivery,
          item.lineEmotion,
          'gemini'
        );
        await this.decodeAndStoreClip(key, b64);
        storedAny = true;
      }
    }
    if (storedAny) {
      this.notify();
    }

    return (
      !data.splitFallbackNeeded &&
      batch.every((it) =>
        this.hasCachedClip(it.text, it.profile, it.lineDelivery, it.lineEmotion, 'gemini')
      )
    );
  }

  /**
   * Parallel synthesis queue:
   * - On 'neural' (default): 4× parallel zero-quota Expressive Neural Studio synthesis (~300ms/line!)
   * - On 'gemini': Batched per-speaker synthesis (up to 4 lines/call) with automatic failover to
   *   Expressive Neural Studio if Gemini Free Tier hits a 429 quota wall (NEVER stalls for hours
   *   and NEVER leaves MP4 exports silent!)
   */
  public async preSynthesizeItemsParallel(
    items: SynthesisQueueItem[],
    options?: {
      engine?: VoiceEngine;
      concurrency?: number;
      waitForQuotaReset?: boolean;
      fallbackToNeuralOnQuota?: boolean;
      shouldCancel?: () => boolean;
      onItemStart?: (item: SynthesisQueueItem) => void;
      onProgress?: (completed: number, total: number, currentItem: SynthesisQueueItem) => void;
      onCooldownTick?: (remainingSec: number, completed: number, total: number) => void;
    }
  ): Promise<{
    completed: number;
    total: number;
    failed: number;
    rateLimited: boolean;
    usedNeuralFallback: boolean;
    harmonizedEngine?: VoiceEngine;
    retryAfterSec: number;
  }> {
    const total = items.length;
    if (total === 0) {
      return {
        completed: 0,
        total: 0,
        failed: 0,
        rateLimited: false,
        usedNeuralFallback: false,
        retryAfterSec: 0,
      };
    }

    const engine = options?.engine ?? this.activeEngine;
    const effectiveEngine: 'kokoro' | 'neural' | 'gemini' =
      engine === 'gemini' ? 'gemini' : engine === 'neural' ? 'neural' : 'kokoro';

    // Local Kokoro-82M (2x pipelined into serialized CPU worker) or Edge Express (4x parallel)
    if (effectiveEngine === 'kokoro' || effectiveEngine === 'neural') {
      const uncached: SynthesisQueueItem[] = [];
      let completed = 0;
      let failed = 0;

      for (const item of items) {
        if (
          this.hasCachedClip(
            item.text,
            item.profile,
            item.lineDelivery,
            item.lineEmotion,
            effectiveEngine
          )
        ) {
          completed += 1;
        } else {
          uncached.push(item);
        }
      }

      if (completed > 0) {
        options?.onProgress?.(completed, total, items[0]);
      }
      if (uncached.length === 0) {
        return {
          completed,
          total,
          failed: 0,
          rateLimited: false,
          usedNeuralFallback: false,
          harmonizedEngine: effectiveEngine,
          retryAfterSec: 0,
        };
      }

      const defaultConc = effectiveEngine === 'kokoro' ? 2 : 4;
      const concurrency = Math.max(1, Math.min(options?.concurrency ?? defaultConc, uncached.length));
      let nextIdx = 0;

      const worker = async () => {
        while (true) {
          if (options?.shouldCancel?.()) return;
          const idx = nextIdx++;
          if (idx >= uncached.length) return;
          const item = uncached[idx];
          options?.onItemStart?.(item);
          try {
            if (effectiveEngine === 'kokoro') {
              await this.fetchOrGetKokoroClip(
                item.text,
                item.profile,
                item.lineDelivery,
                item.lineEmotion
              );
            } else {
              await this.fetchOrGetNeuralClip(
                item.text,
                item.profile,
                item.lineDelivery,
                item.lineEmotion
              );
            }
          } catch {
            failed += 1;
          }
          completed += 1;
          options?.onProgress?.(completed, total, item);
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      return {
        completed,
        total,
        failed,
        rateLimited: false,
        usedNeuralFallback: false,
        harmonizedEngine: effectiveEngine,
        retryAfterSec: 0,
      };
    }

    // Gemini Cinema Acting mode with STRICT SINGLE-SPEAKER BATCHING & FULL-CAST HARMONIZATION:
    // 1. Never combine 2 different speakers into a silence-sliced WAV (eliminates cross-speaker voice bleed!)
    // 2. Only batch up to 3 clean single-sentence lines of the EXACT same speaker without ellipses/dashes;
    //    render multi-sentence/dramatic lines individually via /api/tts for 100% pure character timbre.
    // 3. If Gemini hits a 429 quota wall mid-video, harmonize the ENTIRE cast to 'neural' (4x parallel)
    //    so ZERO characters change voice halfway through the video!
    const fallbackToNeuralOnQuota = options?.fallbackToNeuralOnQuota !== false;
    const uncachedItems: SynthesisQueueItem[] = [];
    const alreadyCached: SynthesisQueueItem[] = [];

    for (const item of items) {
      if (this.hasCachedClip(item.text, item.profile, item.lineDelivery, item.lineEmotion, 'gemini')) {
        alreadyCached.push(item);
      } else {
        uncachedItems.push(item);
      }
    }

    // Check if a line is safe to group into a single-speaker batch (short, single sentence, no dramatic ellipsis/dash breaks)
    const isSafeForSameSpeakerBatch = (text: string): boolean => {
      const t = text.trim();
      if (t.length === 0 || t.length > 110) return false;
      if (/\.{3}|…|—|--/.test(t)) return false;
      // Avoid multi-sentence lines whose internal periods can confuse silence-valley splitting
      if (/[.!?]\s+[A-Z"']/.test(t)) return false;
      return true;
    };

    const batches: Array<{ items: SynthesisQueueItem[]; singleLineOnly: boolean }> = [];
    let currentChunk: SynthesisQueueItem[] = [];
    let currentSpeakerKey = '';

    const flushChunk = () => {
      if (currentChunk.length === 0) return;
      batches.push({
        items: currentChunk,
        singleLineOnly: currentChunk.length === 1,
      });
      currentChunk = [];
      currentSpeakerKey = '';
    };

    for (const item of uncachedItems) {
      const speakerKey = `${item.profile.speakerName}::${item.profile.geminiVoice}`;
      if (!isSafeForSameSpeakerBatch(item.text)) {
        flushChunk();
        batches.push({ items: [item], singleLineOnly: true });
        continue;
      }
      if (
        currentChunk.length > 0 &&
        (speakerKey !== currentSpeakerKey || currentChunk.length >= 3)
      ) {
        flushChunk();
      }
      currentSpeakerKey = speakerKey;
      currentChunk.push(item);
    }
    flushChunk();

    let completed = alreadyCached.length;
    let failed = 0;
    let rateLimited = false;
    let usedNeuralFallback = false;
    let retryAfterSec = 0;

    if (alreadyCached.length > 0) {
      options?.onProgress?.(completed, total, alreadyCached[alreadyCached.length - 1]);
    }
    if (batches.length === 0) {
      return {
        completed,
        total,
        failed: 0,
        rateLimited: false,
        usedNeuralFallback: false,
        harmonizedEngine: 'gemini',
        retryAfterSec: 0,
      };
    }

    // Fast 4x parallel 96kbps Multilingual HD fallback when Gemini hits 429 quota
    const synthesizeHdNeuralFallbackBatch = async (batchItems: SynthesisQueueItem[]) => {
      usedNeuralFallback = true;
      await Promise.all(
        batchItems.map(async (item) => {
          if (options?.shouldCancel?.()) return;
          try {
            await this.fetchOrGetNeuralClip(
              item.text,
              item.profile,
              item.lineDelivery,
              item.lineEmotion
            );
          } catch {
            failed += 1;
          }
          completed += 1;
          options?.onProgress?.(completed, total, item);
        })
      );
    };

    const concurrency = Math.max(1, Math.min(options?.concurrency ?? 2, batches.length));
    let nextBatchIdx = 0;

    const worker = async () => {
      while (true) {
        if (options?.shouldCancel?.()) return;
        const bIdx = nextBatchIdx++;
        if (bIdx >= batches.length) return;
        const batchObj = batches[bIdx];
        const batch = batchObj.items;
        options?.onItemStart?.(batch[0]);

        // Once ANY batch trips neural failover, immediately route remaining batches to neural
        // so we never oscillate back and forth between Gemini and Neural!
        if (
          (usedNeuralFallback || this.getCooldownRemainingSec() > 0) &&
          fallbackToNeuralOnQuota
        ) {
          if (this.getCooldownRemainingSec() > 0) {
            rateLimited = true;
            retryAfterSec = Math.max(retryAfterSec, this.getCooldownRemainingSec());
          }
          await synthesizeHdNeuralFallbackBatch(batch);
          continue;
        }

        try {
          if (batchObj.singleLineOnly) {
            const item = batch[0];
            await this.fetchOrGetGeminiClip(
              item.text,
              item.profile,
              item.lineDelivery,
              item.lineEmotion
            );
            completed += 1;
            options?.onProgress?.(completed, total, item);
          } else {
            const allSplitOk = await this.fetchSpeakerBatch(batch);
            if (allSplitOk) {
              completed += batch.length;
              options?.onProgress?.(completed, total, batch[batch.length - 1]);
            } else {
              for (const item of batch) {
                if (options?.shouldCancel?.()) return;
                if (
                  this.hasCachedClip(
                    item.text,
                    item.profile,
                    item.lineDelivery,
                    item.lineEmotion,
                    'gemini'
                  )
                ) {
                  completed += 1;
                  options?.onProgress?.(completed, total, item);
                } else {
                  try {
                    await this.fetchOrGetGeminiClip(
                      item.text,
                      item.profile,
                      item.lineDelivery,
                      item.lineEmotion
                    );
                  } catch (err) {
                    if (err instanceof TtsRateLimitError && fallbackToNeuralOnQuota) {
                      rateLimited = true;
                      usedNeuralFallback = true;
                      retryAfterSec = Math.max(retryAfterSec, err.retryAfterSec);
                      await this.fetchOrGetNeuralClip(
                        item.text,
                        item.profile,
                        item.lineDelivery,
                        item.lineEmotion
                      ).catch(() => {
                        failed += 1;
                      });
                    } else if (fallbackToNeuralOnQuota) {
                      usedNeuralFallback = true;
                      await this.fetchOrGetNeuralClip(
                        item.text,
                        item.profile,
                        item.lineDelivery,
                        item.lineEmotion
                      ).catch(() => {
                        failed += 1;
                      });
                    } else {
                      failed += 1;
                    }
                  }
                  completed += 1;
                  options?.onProgress?.(completed, total, item);
                }
              }
            }
          }
        } catch (err) {
          if (err instanceof TtsRateLimitError) {
            rateLimited = true;
            retryAfterSec = Math.max(retryAfterSec, err.retryAfterSec);
            if (fallbackToNeuralOnQuota) {
              await synthesizeHdNeuralFallbackBatch(batch);
              continue;
            }
            return;
          }
          if (fallbackToNeuralOnQuota) {
            await synthesizeHdNeuralFallbackBatch(batch);
          } else {
            failed += batch.length;
            completed += batch.length;
          }
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // SINGLE-ENGINE CAST HARMONIZATION:
    // If Gemini hit quota/failover halfway through the video, automatically render any earlier
    // Gemini-only lines in 96kbps Multilingual HD Neural (4x parallel, ~300ms/line, 0 tokens)
    // so 100% of every character's lines across the entire video share the EXACT SAME voice!
    if (usedNeuralFallback && !options?.shouldCancel?.()) {
      const needsNeuralBackfill = items.filter(
        (item) =>
          !this.hasCachedClip(
            item.text,
            item.profile,
            item.lineDelivery,
            item.lineEmotion,
            'neural'
          )
      );
      if (needsNeuralBackfill.length > 0) {
        crashLogger.info(
          'audio.harmonize',
          `Harmonizing ${needsNeuralBackfill.length} earlier line(s) to Multilingual HD Neural for 100% consistent character voices`
        );
        let backfillIdx = 0;
        const backfillConc = Math.min(4, needsNeuralBackfill.length);
        const backfillWorker = async () => {
          while (true) {
            if (options?.shouldCancel?.()) return;
            const i = backfillIdx++;
            if (i >= needsNeuralBackfill.length) return;
            const item = needsNeuralBackfill[i];
            options?.onItemStart?.(item);
            try {
              await this.fetchOrGetNeuralClip(
                item.text,
                item.profile,
                item.lineDelivery,
                item.lineEmotion
              );
            } catch {
              failed += 1;
            }
            options?.onProgress?.(total, total, item);
          }
        };
        await Promise.all(Array.from({ length: backfillConc }, () => backfillWorker()));
      }
    }

    return {
      completed,
      total,
      failed,
      rateLimited,
      usedNeuralFallback,
      harmonizedEngine: usedNeuralFallback ? 'neural' : 'gemini',
      retryAfterSec,
    };
  }

  public async preSynthesizePages(
    pages: ComicPage[],
    characters: Record<string, CharacterVoiceProfile>,
    onProgress?: (completed: number, total: number, currentLine: string) => void,
    shouldCancel?: () => boolean,
    options?: {
      engine?: VoiceEngine;
      waitForQuotaReset?: boolean;
      fallbackToNeuralOnQuota?: boolean;
      onCooldownTick?: (remainingSec: number, completed: number, total: number) => void;
    }
  ): Promise<{
    completed: number;
    total: number;
    rateLimited: boolean;
    usedNeuralFallback: boolean;
    harmonizedEngine?: VoiceEngine;
    retryAfterSec: number;
  }> {
    const engine = options?.engine ?? this.activeEngine;
    const queue: SynthesisQueueItem[] = [];
    for (const page of pages) {
      for (const panel of page.panels) {
        for (const line of panel.dialogue_sequence) {
          const profile = resolveCharacterProfile(characters, line.speaker_name);
          if (profile && line.text.trim()) {
            queue.push({
              lineId: line.id,
              text: line.text,
              profile,
              lineDelivery: line.line_delivery,
              lineEmotion: line.line_emotion,
              thumb: panel.thumbnailUrl || page.imageUrl,
            });
          }
        }
      }
    }

    onProgress?.(0, queue.length, '');
    const res = await this.preSynthesizeItemsParallel(queue, {
      engine,
      concurrency: engine === 'neural' ? 4 : 2,
      waitForQuotaReset: options?.waitForQuotaReset,
      fallbackToNeuralOnQuota: options?.fallbackToNeuralOnQuota !== false,
      shouldCancel,
      onCooldownTick: options?.onCooldownTick,
      onProgress: (done, total, item) => {
        const actorLabel =
          engine === 'gemini'
            ? item.profile.geminiVoice
            : engine === 'neural'
              ? getNeuralVoiceShortLabel(item.profile.neuralVoice)
              : getKokoroVoiceShortLabel(item.profile.kokoroVoice);
        onProgress?.(
          done,
          total,
          `${item.profile.speakerName} (${actorLabel}): "${item.text.slice(0, 44)}"`
        );
      },
    });
    return {
      completed: res.completed,
      total: res.total,
      rateLimited: res.rateLimited,
      usedNeuralFallback: res.usedNeuralFallback,
      harmonizedEngine: res.harmonizedEngine,
      retryAfterSec: res.retryAfterSec,
    };
  }

  /**
   * Renders the complete, sample-accurate 48kHz stereo motion-comic soundtrack offline via
   * OfflineAudioContext — with dead-air silence trimming, emotion-aware Studio Vocal EQ,
   * broadcast loudness leveling, Foley SFX, and sidechain-ducked cinema ambience bed!
   */
  public async renderMasteredAudioTrack(
    events: ScheduledDialogueAudio[],
    totalDurationSec: number,
    options?: { enableAmbience?: boolean; sfxEvents?: ScheduledSfxAudio[] }
  ): Promise<AudioBuffer> {
    const safeDuration = Math.max(0.5, totalDurationSec);
    // Adaptive sample rate keeps OfflineAudioContext RAM bounded on marathon 10-30 min folder movies
    const sampleRate = safeDuration > 900 ? 32000 : safeDuration > 480 ? 44100 : 48000;
    const frameCount = Math.ceil(safeDuration * sampleRate);
    const offlineCtx = new OfflineAudioContext(2, frameCount, sampleRate);

    const masterComp = offlineCtx.createDynamicsCompressor();
    masterComp.threshold.value = -14;
    masterComp.knee.value = 20;
    masterComp.ratio.value = 2.4;
    masterComp.attack.value = 0.008;
    masterComp.release.value = 0.18;

    const masterGain = offlineCtx.createGain();
    masterGain.gain.value = 0.96;
    masterComp.connect(masterGain);
    masterGain.connect(offlineCtx.destination);

    // Emotion-keyed vocal EQ buses so whispers, shouts, and narrators each get tailored ADR EQ
    const eqBusByEmotion = new Map<string, AudioNode>();
    const getOfflineVocalEq = (emotion?: LineEmotion): AudioNode => {
      const key = emotion || 'auto';
      let node = eqBusByEmotion.get(key);
      if (!node) {
        node = createStudioVocalEqChain(offlineCtx, masterComp, emotion);
        eqBusByEmotion.set(key, node);
      }
      return node;
    };

    if (options?.enableAmbience) {
      const ambGain = offlineCtx.createGain();
      const baseLevel = 0.036;
      const duckedLevel = 0.01;

      ambGain.gain.setValueAtTime(0.0001, 0);
      ambGain.gain.linearRampToValueAtTime(baseLevel, Math.min(0.85, safeDuration * 0.25));

      // Sort & merge overlapping ducking intervals so the ambience bed never pumps upward
      // during tight 0.2s conversational gaps between consecutive speakers.
      const rawWindows = events
        .map((ev) => ({
          start: Math.max(0.05, ev.startTimeSec - 0.14),
          end: Math.min(safeDuration - 0.1, ev.endTimeSec + 0.18),
        }))
        .filter((w) => w.end > w.start)
        .sort((a, b) => a.start - b.start);

      const mergedWindows: Array<{ start: number; end: number }> = [];
      for (const w of rawWindows) {
        const last = mergedWindows[mergedWindows.length - 1];
        if (last && w.start <= last.end + 0.12) {
          last.end = Math.max(last.end, w.end);
        } else {
          mergedWindows.push({ start: w.start, end: w.end });
        }
      }

      for (const w of mergedWindows) {
        ambGain.gain.setTargetAtTime(duckedLevel, w.start, 0.08);
        ambGain.gain.setTargetAtTime(baseLevel, w.end, 0.18);
      }

      const fadeStart = Math.max(0, safeDuration - 0.75);
      ambGain.gain.setTargetAtTime(0.0001, fadeStart, 0.22);

      ambGain.connect(masterComp);
      buildCinemaAmbienceNodes(offlineCtx, ambGain, 0, safeDuration);
    }

    const processedByRenderKey = new Map<string, { buffer: AudioBuffer; gain: number }>();
    let skippedClips = 0;

    // SINGLE-ENGINE CONSISTENCY LOCK FOR MP4 MASTERING:
    // Determine which engine has full coverage for each speaker so NO character ever switches
    // voice engine halfway through the rendered MP4 video!
    const candidateEngines: Array<'gemini' | 'neural' | 'kokoro'> =
      this.activeEngine === 'neural'
        ? ['neural', 'gemini', 'kokoro']
        : this.activeEngine === 'kokoro'
          ? ['kokoro', 'neural', 'gemini']
          : ['gemini', 'neural', 'kokoro'];

    const clipMemo = new Map<string, CachedClip | null>();
    const loadClipForEngine = async (
      ev: ScheduledDialogueAudio,
      eng: 'gemini' | 'neural' | 'kokoro'
    ): Promise<CachedClip | undefined> => {
      const k = this.getCacheKey(ev.text, ev.profile, ev.lineDelivery, ev.lineEmotion, eng);
      if (clipMemo.has(k)) {
        return clipMemo.get(k) ?? undefined;
      }
      const mem = this.getCachedClipStrict(
        ev.text,
        ev.profile,
        eng,
        ev.lineDelivery,
        ev.lineEmotion
      );
      if (mem) {
        clipMemo.set(k, mem);
        return mem;
      }
      if (ttsCacheStore) {
        try {
          const stored = await idbGet<CachedClip>(k, ttsCacheStore);
          if (stored && stored.arrayBuffer) {
            clipMemo.set(k, stored);
            return stored;
          }
        } catch {
          // ignore storage read error
        }
      }
      clipMemo.set(k, null);
      return undefined;
    };

    const speakerEventsMap = new Map<string, ScheduledDialogueAudio[]>();
    for (const ev of events) {
      const spk = ev.profile.speakerName;
      const list = speakerEventsMap.get(spk) ?? [];
      list.push(ev);
      speakerEventsMap.set(spk, list);
    }

    const lockedEngineBySpeaker = new Map<string, 'gemini' | 'neural' | 'kokoro'>();
    for (const [spk, spkEvents] of speakerEventsMap.entries()) {
      let bestEng: 'gemini' | 'neural' | 'kokoro' = candidateEngines[0];
      let bestCount = -1;
      for (const eng of candidateEngines) {
        let count = 0;
        for (const ev of spkEvents) {
          const hit = await loadClipForEngine(ev, eng);
          if (hit) count += 1;
        }
        if (count === spkEvents.length) {
          bestEng = eng;
          bestCount = count;
          break;
        }
        if (count > bestCount) {
          bestCount = count;
          bestEng = eng;
        }
      }
      lockedEngineBySpeaker.set(spk, bestEng);
    }

    crashLogger.info('audio.consistency', 'Locked single engine per character for MP4 mastering', {
      speakers: Object.fromEntries(lockedEngineBySpeaker.entries()),
      totalEvents: events.length,
    });

    try {
      for (const ev of events) {
        const lockedEng = lockedEngineBySpeaker.get(ev.profile.speakerName) ?? candidateEngines[0];
        let usedEng: 'gemini' | 'neural' | 'kokoro' = lockedEng;
        let cached = await loadClipForEngine(ev, lockedEng);
        if (!cached) {
          // Last-resort fallback only if a specific line failed synthesis on the locked engine
          for (const altEng of candidateEngines) {
            if (altEng === lockedEng) continue;
            const altClip = await loadClipForEngine(ev, altEng);
            if (altClip) {
              cached = altClip;
              usedEng = altEng;
              break;
            }
          }
        }
        if (!cached) continue;

        const rate = Math.max(0.65, Math.min(1.5, ev.profile.rate));
        const pitch = Math.max(-6, Math.min(6, ev.profile.pitch));
        const baseKey = this.getCacheKey(
          ev.text,
          ev.profile,
          ev.lineDelivery,
          ev.lineEmotion,
          usedEng
        );
        const renderKey = `${baseKey}::${rate.toFixed(2)}::${pitch.toFixed(1)}`;

        let entry = processedByRenderKey.get(renderKey);
        if (!entry) {
          try {
            const rawDecoded = await offlineCtx.decodeAudioData(cached.arrayBuffer.slice(0));
            const trimmed = trimAudioBufferSilence(offlineCtx, rawDecoded);
            const dspBuffer = processVoicePitchAndTempo(offlineCtx, trimmed, rate, pitch);
            const broadcastGain = computeBroadcastGain(dspBuffer, -17.5, -1.2);
            entry = { buffer: dspBuffer, gain: broadcastGain };
            processedByRenderKey.set(renderKey, entry);
          } catch (decodeErr) {
            skippedClips += 1;
            crashLogger.warn('audio.master', `Skipped undecodable voice clip for ${ev.profile.speakerName}`, {
              err: decodeErr,
              textPreview: ev.text.slice(0, 60),
            });
            continue;
          }
        }

        const source = offlineCtx.createBufferSource();
        source.buffer = entry.buffer;

        const clipGain = offlineCtx.createGain();
        const clipDur = entry.buffer.duration;
        const start = Math.max(0, ev.startTimeSec);
        const end = Math.min(safeDuration, start + clipDur);
        const targetGain = entry.gain * getEmotionGainMultiplier(ev.lineEmotion);

        clipGain.gain.setValueAtTime(0.0001, start);
        clipGain.gain.linearRampToValueAtTime(targetGain, Math.min(end, start + 0.009));
        clipGain.gain.setValueAtTime(targetGain, Math.max(start, end - 0.012));
        clipGain.gain.linearRampToValueAtTime(0.0001, end);

        source.connect(clipGain);
        clipGain.connect(getOfflineVocalEq(ev.lineEmotion));
        source.start(start);
      }

      if (options?.sfxEvents && options.sfxEvents.length > 0) {
        for (const ev of options.sfxEvents) {
          try {
            const sfxBuffer = await foleyEngine.getBuffer(ev.cue.category, ev.cue.durationSec);
            const sfxSource = offlineCtx.createBufferSource();
            sfxSource.buffer = sfxBuffer;

            const sfxGain = offlineCtx.createGain();
            const level = Math.max(0.18, Math.min(0.75, ev.cue.intensity * 0.62));
            const start = Math.max(0, Math.min(safeDuration - 0.05, ev.startTimeSec));
            const end = Math.min(safeDuration, start + sfxBuffer.duration);

            sfxGain.gain.setValueAtTime(0.0001, start);
            sfxGain.gain.linearRampToValueAtTime(level, Math.min(end, start + 0.008));
            sfxGain.gain.setValueAtTime(level, Math.max(start, end - 0.025));
            sfxGain.gain.linearRampToValueAtTime(0.0001, end);

            sfxSource.connect(sfxGain);
            sfxGain.connect(masterComp);
            sfxSource.start(start);
          } catch (sfxErr) {
            crashLogger.warn('audio.master', `Skipped SFX cue ${ev.cue.category}`, { err: sfxErr });
          }
        }
      }

      if (skippedClips > 0) {
        crashLogger.warn('audio.master', `Audio track rendered with ${skippedClips} skipped clip(s)`);
      }

      return await offlineCtx.startRendering();
    } finally {
      processedByRenderKey.clear();
    }
  }

  public async playSfxCue(cue: SfxCue, options?: { muteSpeakers?: boolean }): Promise<void> {
    const ctx = this.ensureContext();
    const dest =
      !options?.muteSpeakers && this.masterCompressor
        ? this.masterCompressor
        : this.mediaDest ?? ctx.destination;
    await foleyEngine.playLiveCue(ctx, dest, cue);
  }

  public stop(): void {
    this.aborted = true;
    this.stopLiveAmbience();
    foleyEngine.stopAllLive();
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // ignore
      }
      this.activeSource = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  public countCachedLines(
    pages: ComicPage[],
    characters: Record<string, CharacterVoiceProfile>
  ): {
    cached: number;
    total: number;
    uncachedBySpeaker: Record<string, number>;
    cachedBySpeaker: Record<string, number>;
  } {
    let cached = 0;
    let total = 0;
    const uncachedBySpeaker: Record<string, number> = {};
    const cachedBySpeaker: Record<string, number> = {};
    const strictEng = this.activeEngine === 'webspeech' ? undefined : this.activeEngine;

    for (const page of pages) {
      for (const panel of page.panels) {
        for (const line of panel.dialogue_sequence) {
          const trimmed = line.text.trim();
          if (!trimmed) continue;
          const profile = resolveCharacterProfile(characters, line.speaker_name);
          if (!profile) continue;
          total += 1;
          const isReady = strictEng
            ? Boolean(
                this.getCachedClipStrict(
                  trimmed,
                  profile,
                  strictEng,
                  line.line_delivery,
                  line.line_emotion
                )
              )
            : this.hasCachedClip(trimmed, profile, line.line_delivery, line.line_emotion);
          if (isReady) {
            cached += 1;
            cachedBySpeaker[profile.speakerName] = (cachedBySpeaker[profile.speakerName] ?? 0) + 1;
          } else {
            uncachedBySpeaker[profile.speakerName] =
              (uncachedBySpeaker[profile.speakerName] ?? 0) + 1;
          }
        }
      }
    }

    return { cached, total, uncachedBySpeaker, cachedBySpeaker };
  }

  public async speakLine(
    text: string,
    profile: CharacterVoiceProfile,
    engine: VoiceEngine,
    options?: {
      muteSpeakers?: boolean;
      lineDelivery?: string;
      lineEmotion?: LineEmotion;
      fallbackToWebSpeechOnQuota?: boolean;
      onQuotaFallback?: (retryAfterSec: number) => void;
    }
  ): Promise<void> {
    this.aborted = false;
    const trimmed = text.trim();
    if (!trimmed) return;

    if (engine === 'webspeech') {
      this.setLiveAmbienceDucked(true);
      try {
        await this.speakViaWebSpeech(trimmed, profile, options?.lineEmotion);
      } finally {
        this.setLiveAmbienceDucked(false);
      }
      return;
    }

    let clip: CachedClip | null = null;
    if (engine === 'kokoro') {
      try {
        clip = await this.fetchOrGetKokoroClip(
          trimmed,
          profile,
          options?.lineDelivery,
          options?.lineEmotion
        );
      } catch (err) {
        if (options?.fallbackToWebSpeechOnQuota !== false) {
          if (this.aborted) return;
          try {
            clip = await this.fetchOrGetNeuralClip(
              trimmed,
              profile,
              options?.lineDelivery,
              options?.lineEmotion
            );
          } catch {
            if (this.aborted) return;
            this.setLiveAmbienceDucked(true);
            try {
              await this.speakViaWebSpeech(trimmed, profile, options?.lineEmotion);
            } finally {
              this.setLiveAmbienceDucked(false);
            }
            return;
          }
        } else {
          throw err;
        }
      }
    } else if (engine === 'neural') {
      try {
        clip = await this.fetchOrGetNeuralClip(
          trimmed,
          profile,
          options?.lineDelivery,
          options?.lineEmotion
        );
      } catch (err) {
        if (options?.fallbackToWebSpeechOnQuota !== false) {
          if (this.aborted) return;
          this.setLiveAmbienceDucked(true);
          try {
            await this.speakViaWebSpeech(trimmed, profile, options?.lineEmotion);
          } finally {
            this.setLiveAmbienceDucked(false);
          }
          return;
        }
        throw err;
      }
    } else {
      // Gemini Cinema Acting mode: automatically fail over to 96kbps Multilingual HD Neural voices
      // on 429 quota so voices stay expressive and NEVER degrade to robotic OS speech.
      try {
        clip = await this.fetchOrGetGeminiClip(
          trimmed,
          profile,
          options?.lineDelivery,
          options?.lineEmotion
        );
      } catch (err) {
        if (options?.fallbackToWebSpeechOnQuota !== false) {
          if (err instanceof TtsRateLimitError) {
            options?.onQuotaFallback?.(err.retryAfterSec);
          }
          if (this.aborted) return;
          try {
            clip = await this.fetchOrGetNeuralClip(
              trimmed,
              profile,
              options?.lineDelivery,
              options?.lineEmotion
            );
          } catch {
            if (this.aborted) return;
            try {
              clip = await this.fetchOrGetKokoroClip(
                trimmed,
                profile,
                options?.lineDelivery,
                options?.lineEmotion
              );
            } catch {
              if (this.aborted) return;
              this.setLiveAmbienceDucked(true);
              try {
                await this.speakViaWebSpeech(trimmed, profile, options?.lineEmotion);
              } finally {
                this.setLiveAmbienceDucked(false);
              }
              return;
            }
          }
        } else {
          throw err;
        }
      }
    }

    if (this.aborted || !clip) return;

    const ctx = this.ensureContext();
    const rawBuffer = await ctx.decodeAudioData(clip.arrayBuffer.slice(0));
    if (this.aborted) return;

    const trimmedBuffer = trimAudioBufferSilence(ctx, rawBuffer);
    const rate = Math.max(0.65, Math.min(1.5, profile.rate));
    const pitch = Math.max(-6, Math.min(6, profile.pitch));
    const processedBuffer = processVoicePitchAndTempo(ctx, trimmedBuffer, rate, pitch);
    const broadcastGain =
      computeBroadcastGain(processedBuffer, -17.5, -1.2) *
      getEmotionGainMultiplier(options?.lineEmotion);

    this.setLiveAmbienceDucked(true);

    await new Promise<void>((resolve) => {
      const source = ctx.createBufferSource();
      source.buffer = processedBuffer;

      const envGain = ctx.createGain();
      const now = ctx.currentTime;
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(broadcastGain, now + 0.008);

      source.connect(envGain);

      if (!options?.muteSpeakers && this.masterCompressor) {
        const emotionEq = createStudioVocalEqChain(
          ctx,
          this.masterCompressor,
          options?.lineEmotion
        );
        envGain.connect(emotionEq);
      } else if (this.mediaDest) {
        envGain.connect(this.mediaDest);
      }

      this.activeSource = source;
      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
        }
        this.setLiveAmbienceDucked(false);
        resolve();
      };
      source.start(0);
    });
  }

  private speakViaWebSpeech(
    text: string,
    profile: CharacterVoiceProfile,
    lineEmotion?: LineEmotion
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        reject(new Error('Web Speech API is not supported in this browser.'));
        return;
      }

      window.speechSynthesis.cancel();
      const letters = text.replace(/[^a-zA-Z]/g, '');
      const upper = text.replace(/[^A-Z]/g, '');
      let spoken = text;
      if (letters.length >= 6 && upper.length / letters.length > 0.82) {
        spoken = text
          .toLowerCase()
          .replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (m) => m.toUpperCase())
          .replace(/\bi\b/g, 'I');
      }

      const utterance = new SpeechSynthesisUtterance(spoken);
      const voices = window.speechSynthesis.getVoices();
      const matched = voices.find((v) => v.voiceURI === profile.webSpeechVoiceURI);
      if (matched) {
        utterance.voice = matched;
      }

      let emoRateOffset = 0;
      let emoPitchOffset = 0;
      const emo = lineEmotion || 'auto';
      if (emo === 'urgent' || emo === 'excited' || /!!/.test(text)) {
        emoRateOffset = 0.09;
        emoPitchOffset = 0.08;
      } else if (emo === 'angry') {
        emoRateOffset = 0.06;
        emoPitchOffset = -0.06;
      } else if (emo === 'whisper' || emo === 'sad') {
        emoRateOffset = -0.11;
        emoPitchOffset = -0.08;
      } else if (emo === 'fearful') {
        emoRateOffset = 0.08;
        emoPitchOffset = 0.14;
      } else if (emo === 'narrator') {
        emoRateOffset = -0.06;
        emoPitchOffset = -0.1;
      } else if (emo === 'sarcastic') {
        emoRateOffset = -0.04;
        emoPitchOffset = 0.04;
      } else if (text.trim().endsWith('?')) {
        emoPitchOffset = 0.07;
      }

      utterance.rate = Math.max(0.65, Math.min(1.45, profile.rate + emoRateOffset));
      utterance.pitch = Math.max(0.65, Math.min(1.45, 1 + profile.pitch * 0.07 + emoPitchOffset));

      utterance.onend = () => resolve();
      utterance.onerror = (ev) => {
        if (ev.error === 'interrupted' || ev.error === 'canceled') {
          resolve();
        } else {
          reject(new Error(`Web Speech synthesis error: ${ev.error}`));
        }
      };

      window.speechSynthesis.speak(utterance);
    });
  }
}

export const audioEngine = new MotionComicAudioEngine();
