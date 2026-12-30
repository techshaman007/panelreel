/**
 * @fileoverview PanelReel backend Express server (`server.ts`).
 *
 * Responsibilities:
 * - Serves Vite dev middleware (dev) or static `dist/` SPA bundle (prod) on port `3000`.
 * - Applies baseline HTTP security headers and structured JSON `404` responses for `/api/*`.
 * - Proxies Gemini Vision (`/api/analyze-page`) with cooldown failover, caching, and in-flight dedupe.
 * - Provides 3 server-side TTS backends:
 *   - Gemini 3.8 TTS (`/api/tts`, `/api/tts-batch`, `/api/tts-screenplay`)
 *   - Microsoft Edge Multilingual HD Neural TTS (`/api/tts-neural`) with 3-slot single-turn pool & fallback ladder
 *   - Local Kokoro-82M ONNX q8 CPU TTS (`/api/tts-kokoro`) serialized for 2-vCPU safety
 * - Persists the comic library manifest atomically at `library/comic-library.json` (`/api/library`).
 * - Records client & server crash/debug logs at `logs/panelreel-debug.log` (`/api/debug-log`).
 *
 * Full endpoint schemas & payload limits: see `docs/API.md` and `AGENTS.md`.
 */
import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { KokoroTTS } from 'kokoro-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Persistent rotating disk debug & crash log (`logs/panelreel-debug.log`)
const LOGS_DIR = path.join(__dirname, 'logs');
const DEBUG_LOG_PATH = path.join(LOGS_DIR, 'panelreel-debug.log');
const LIBRARY_DIR = path.join(__dirname, 'library');
const LIBRARY_FILE_PATH = path.join(LIBRARY_DIR, 'comic-library.json');
const DEBUG_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MB rotation cap

function ensureLogsDir(): void {
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
  } catch {
    // ignore filesystem permission errors
  }
}

function appendDebugLogLines(lines: string[]): void {
  if (lines.length === 0) return;
  try {
    ensureLogsDir();
    try {
      if (fs.existsSync(DEBUG_LOG_PATH)) {
        const stat = fs.statSync(DEBUG_LOG_PATH);
        if (stat.size > DEBUG_LOG_MAX_BYTES) {
          const prevPath = path.join(LOGS_DIR, 'panelreel-debug.prev.log');
          fs.renameSync(DEBUG_LOG_PATH, prevPath);
        }
      }
    } catch {
      // ignore rotation errors
    }
    fs.appendFileSync(DEBUG_LOG_PATH, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // never crash server on log write failure
  }
}

function logServerEvent(
  level: 'INFO' | 'WARN' | 'ERROR' | 'FATAL',
  scope: string,
  message: string,
  meta?: Record<string, unknown>
): void {
  const ts = new Date().toISOString();
  const memMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const metaStr = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
  appendDebugLogLines([`${ts} [SERVER:${level}] [${scope}] [rss=${memMb}MB] ${message}${metaStr}`]);
}

process.on('uncaughtException', (err) => {
  logServerEvent('FATAL', 'process.uncaughtException', err?.message || String(err), {
    stack: err?.stack?.slice(0, 800),
  });
  console.error('[server] uncaughtException:', err);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  logServerEvent('ERROR', 'process.unhandledRejection', msg, {
    stack: reason instanceof Error ? reason.stack?.slice(0, 800) : undefined,
  });
  console.error('[server] unhandledRejection:', reason);
});

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Shared server-side Gemini clients
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Dedicated v1beta client for Gemini 3.8 TTS (speechMetadata & speechConfig require v1beta)
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ALLOWED_VISION_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
]);

const ALLOWED_TTS_VOICES = new Set([
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Zephyr',
]);

const ALLOWED_KOKORO_VOICES = new Set([
  'am_fenrir',
  'am_michael',
  'am_onyx',
  'bm_george',
  'am_echo',
  'am_puck',
  'am_liam',
  'bm_daniel',
  'af_heart',
  'af_bella',
  'af_nicole',
  'af_aoede',
  'af_kore',
  'af_nova',
  'bf_emma',
  'af_sky',
]);

type KokoroVoiceId =
  | 'am_fenrir'
  | 'am_michael'
  | 'am_onyx'
  | 'bm_george'
  | 'am_echo'
  | 'am_puck'
  | 'am_liam'
  | 'bm_daniel'
  | 'af_heart'
  | 'af_bella'
  | 'af_nicole'
  | 'af_aoede'
  | 'af_kore'
  | 'af_nova'
  | 'bf_emma'
  | 'af_sky';

let kokoroInstance: KokoroTTS | null = null;
let kokoroLoadingPromise: Promise<KokoroTTS> | null = null;
let kokoroQueueTail: Promise<unknown> = Promise.resolve();
const kokoroInFlight = new Map<string, Promise<{ audioBase64: string; mimeType: string }>>();

function ensureKokoroModel(): Promise<KokoroTTS> {
  if (kokoroInstance) return Promise.resolve(kokoroInstance);
  if (kokoroLoadingPromise) return kokoroLoadingPromise;
  const started = Date.now();
  kokoroLoadingPromise = withTimeout(
    KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-ONNX', {
      dtype: 'q8',
      device: 'cpu',
    }),
    90_000,
    'Kokoro-82M model load'
  )
    .then((model) => {
      kokoroInstance = model;
      console.log(`[Kokoro-82M] Local 8-bit voice actors ready in ${Date.now() - started}ms (q8/cpu)`);
      return model;
    })
    .catch((err) => {
      kokoroLoadingPromise = null;
      throw err;
    });
  return kokoroLoadingPromise;
}

/**
 * Serializes local ONNX CPU synthesis so multi-worker HTTP pipelines never cause
 * CPU thread contention across the container's 2 vCPUs.
 */
function runKokoroSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = kokoroQueueTail.then(fn, fn);
  kokoroQueueTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Translates comic emotion, delivery cues, and lettering into expressive Kokoro-82M
 * pacing and punctuation phrasing (StyleTTS2/ISTFTNet responds strongly to natural
 * punctuation cadence and speed envelopes).
 */
function computeKokoroPerformance(
  lineEmotion: string,
  lineDelivery: string,
  wasShouting: boolean,
  sanitizedText: string
): { speed: number; shapedText: string } {
  let speed = 1.0;
  let shapedText = sanitizedText;

  const emo = VALID_LINE_EMOTIONS.has(lineEmotion) ? lineEmotion : 'auto';
  const cue = lineDelivery.toLowerCase();
  const hasExclaim = /!/.test(sanitizedText);
  const hasQuestion = /\?\s*["']?$/.test(sanitizedText);
  const hasEllipsis = /\.{3}|…|—/.test(sanitizedText);

  switch (emo) {
    case 'whisper':
      speed = 0.87;
      break;
    case 'sad':
      speed = 0.88;
      break;
    case 'narrator':
      speed = 0.93;
      break;
    case 'dramatic':
      speed = 0.94;
      break;
    case 'sarcastic':
      speed = 0.96;
      break;
    case 'angry':
      speed = 1.07;
      break;
    case 'urgent':
      speed = 1.1;
      break;
    case 'excited':
      speed = 1.09;
      break;
    case 'fearful':
      speed = 1.08;
      break;
    case 'auto':
    default:
      if (wasShouting || /!{2,}|\?!|!\?/.test(sanitizedText)) {
        speed = 1.08;
      } else if (hasExclaim) {
        speed = 1.04;
      } else if (hasEllipsis) {
        speed = 0.94;
      } else if (hasQuestion) {
        speed = 1.02;
      }
      break;
  }

  // Subtle cue refinements
  if (/\b(whisper|hush|murmur|quiet|soft|slow|somber)\b/.test(cue) && emo !== 'whisper') {
    speed -= 0.05;
  } else if (/\b(shout|yell|roar|scream|panic|frantic|breathless)\b/.test(cue) && emo !== 'urgent') {
    speed += 0.05;
  } else if (/\b(growl|menac|sinister|cold|brood|weary)\b/.test(cue)) {
    speed -= 0.04;
  }

  // Punctuation phrasing for richer StyleTTS2 intonation
  if ((emo === 'angry' || wasShouting) && !/[!?]["']?$/.test(shapedText)) {
    shapedText = shapedText.replace(/\.+$/, '') + '!';
  } else if ((emo === 'dramatic' || emo === 'narrator' || emo === 'sad') && /—|--/.test(shapedText)) {
    shapedText = shapedText.replace(/\s*(?:—|--)\s*/g, '... ');
  }

  const clampedSpeed = Math.max(0.82, Math.min(1.18, Math.round(speed * 100) / 100));
  return { speed: clampedSpeed, shapedText };
}

function float32ToInt16Pcm(audio: Float32Array): Int16Array {
  const len = audio.length;
  let peak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.abs(audio[i]);
    if (a > peak) peak = a;
  }
  const scale = peak > 0.96 ? 0.96 / peak : 1.0;
  const out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const v = Math.max(-1, Math.min(1, audio[i] * scale));
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

const ALLOWED_NEURAL_VOICES = new Set([
  'en-US-AndrewMultilingualNeural',
  'en-US-BrianMultilingualNeural',
  'en-AU-WilliamMultilingualNeural',
  'fr-FR-RemyMultilingualNeural',
  'de-DE-FlorianMultilingualNeural',
  'en-US-ChristopherNeural',
  'en-US-RogerNeural',
  'en-US-SteffanNeural',
  'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'fr-FR-VivienneMultilingualNeural',
  'de-DE-SeraphinaMultilingualNeural',
  'en-US-AriaNeural',
  'en-US-MichelleNeural',
  'en-GB-HollieNeural',
  'en-US-AnaNeural',
  'en-US-AndrewNeural',
  'en-US-BrianNeural',
  'en-US-GuyNeural',
  'en-US-EricNeural',
  'en-GB-OliverNeural',
  'en-GB-RyanNeural',
  'en-US-AvaNeural',
  'en-US-EmmaNeural',
  'en-US-JennyNeural',
  'en-GB-SoniaNeural',
  'en-AU-NatashaNeural',
]);

// Upgrade legacy/retired short names seamlessly to active high-expressiveness Multilingual V2 & UK voices
const NEURAL_VOICE_ALIASES: Record<string, string> = {
  'en-GB-RyanNeural': 'en-AU-WilliamMultilingualNeural',
  'en-GB-SoniaNeural': 'en-GB-HollieNeural',
  'en-US-AndrewNeural': 'en-US-AndrewMultilingualNeural',
  'en-US-BrianNeural': 'en-US-BrianMultilingualNeural',
  'en-US-AvaNeural': 'en-US-AvaMultilingualNeural',
  'en-US-EmmaNeural': 'en-US-EmmaMultilingualNeural',
};

const FEMALE_NEURAL_VOICES = new Set([
  'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'fr-FR-VivienneMultilingualNeural',
  'de-DE-SeraphinaMultilingualNeural',
  'en-US-AvaNeural',
  'en-US-AriaNeural',
  'en-US-EmmaNeural',
  'en-US-JennyNeural',
  'en-US-MichelleNeural',
  'en-GB-HollieNeural',
  'en-GB-SoniaNeural',
  'en-AU-NatashaNeural',
  'en-US-AnaNeural',
]);

// Deterministic 1-to-1 voice timbre pairing so last-resort fallbacks preserve each character's unique vocal persona
const NEURAL_TO_KOKORO_MAP: Record<string, KokoroVoiceId> = {
  'en-US-AndrewMultilingualNeural': 'am_michael',
  'en-US-BrianMultilingualNeural': 'am_fenrir',
  'en-AU-WilliamMultilingualNeural': 'bm_george',
  'fr-FR-RemyMultilingualNeural': 'am_echo',
  'de-DE-FlorianMultilingualNeural': 'bm_daniel',
  'en-US-ChristopherNeural': 'am_onyx',
  'en-US-RogerNeural': 'bm_george',
  'en-US-SteffanNeural': 'am_liam',
  'en-US-GuyNeural': 'am_puck',
  'en-US-EricNeural': 'am_michael',
  'en-GB-OliverNeural': 'bm_daniel',
  'en-US-AvaMultilingualNeural': 'af_heart',
  'en-US-EmmaMultilingualNeural': 'af_bella',
  'fr-FR-VivienneMultilingualNeural': 'af_aoede',
  'de-DE-SeraphinaMultilingualNeural': 'af_kore',
  'en-US-AriaNeural': 'af_nova',
  'en-US-MichelleNeural': 'af_nicole',
  'en-GB-HollieNeural': 'bf_emma',
  'en-US-AnaNeural': 'af_sky',
  'en-US-JennyNeural': 'af_bella',
  'en-AU-NatashaNeural': 'bf_emma',
};

const NEURAL_TO_GEMINI_MAP: Record<string, string> = {
  'en-US-AndrewMultilingualNeural': 'Charon',
  'en-US-BrianMultilingualNeural': 'Fenrir',
  'en-AU-WilliamMultilingualNeural': 'Charon',
  'fr-FR-RemyMultilingualNeural': 'Puck',
  'de-DE-FlorianMultilingualNeural': 'Charon',
  'en-US-ChristopherNeural': 'Fenrir',
  'en-US-RogerNeural': 'Charon',
  'en-US-SteffanNeural': 'Puck',
  'en-US-GuyNeural': 'Puck',
  'en-US-EricNeural': 'Charon',
  'en-GB-OliverNeural': 'Charon',
  'en-US-AvaMultilingualNeural': 'Kore',
  'en-US-EmmaMultilingualNeural': 'Zephyr',
  'fr-FR-VivienneMultilingualNeural': 'Kore',
  'de-DE-SeraphinaMultilingualNeural': 'Kore',
  'en-US-AriaNeural': 'Zephyr',
  'en-US-MichelleNeural': 'Kore',
  'en-GB-HollieNeural': 'Kore',
  'en-US-AnaNeural': 'Zephyr',
  'en-US-JennyNeural': 'Zephyr',
  'en-AU-NatashaNeural': 'Kore',
};

const NARRATOR_ALIAS_REGEX =
  /^(narrator|narration|narrator\s*box|caption|caption\s*box|voice\s*over|voiceover|v\.?o\.?|storyteller|announcer|text\s*box)$/i;

const HONORIFIC_PREFIX_REGEX =
  /^(dr\.?|doctor|det\.?|detective|capt\.?|captain|sgt\.?|sergeant|lt\.?|lieutenant|prof\.?|professor|mr\.?|mrs\.?|ms\.?|miss|sir|lady|lord|king|queen|prince|princess|agent|officer|chief|general|gen\.?|col\.?|colonel|major|inspector)\s+/i;

function canonicalizeSpeakerNameServer(rawName: string): string {
  const cleaned = rawName
    // Strip trailing stage-direction tags like "(V.O.)", "(off-screen)", "(whispering)", "[radio]"
    .replace(/\s*[\(\[][^)\]]{1,40}[\)\]]\s*/g, ' ')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[:\-–—]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || NARRATOR_ALIAS_REGEX.test(cleaned)) {
    return 'Narrator';
  }
  return cleaned.slice(0, 64);
}

function normalizeSpeakerKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveSpeakerContinuityServer(
  rawName: string,
  gender: string,
  ageBracket: string,
  knownList: Array<{
    speakerName: string;
    gender: string;
    ageBracket: string;
    visualTraits?: string;
  }>
): { speakerName: string; gender: string; ageBracket: string } {
  const canonical = canonicalizeSpeakerNameServer(rawName);
  if (canonical === 'Narrator') {
    return { speakerName: 'Narrator', gender: 'neutral', ageBracket: ageBracket || 'middle_aged' };
  }

  const key = normalizeSpeakerKey(canonical);
  const stripped = normalizeSpeakerKey(canonical.replace(HONORIFIC_PREFIX_REGEX, ''));

  // 1. Exact case/punctuation-insensitive match against existing cast
  for (const known of knownList) {
    const knownCanon = canonicalizeSpeakerNameServer(known.speakerName);
    if (knownCanon === 'Narrator') continue;
    const knownKey = normalizeSpeakerKey(knownCanon);
    if (knownKey === key) {
      return {
        speakerName: knownCanon,
        gender: known.gender !== 'neutral' ? known.gender : gender,
        ageBracket: known.ageBracket || ageBracket,
      };
    }
  }

  // 2. Honorific or single-token surname/first-name match (e.g. "Vance" -> "Detective Vance")
  // only when genders do not conflict (male vs female) and match is unambiguous
  if (stripped.length >= 3) {
    const matches = knownList.filter((known) => {
      const knownCanon = canonicalizeSpeakerNameServer(known.speakerName);
      if (knownCanon === 'Narrator') return false;
      if (
        gender !== 'neutral' &&
        known.gender !== 'neutral' &&
        gender !== known.gender
      ) {
        return false;
      }
      const knownKey = normalizeSpeakerKey(knownCanon);
      const knownStripped = normalizeSpeakerKey(knownCanon.replace(HONORIFIC_PREFIX_REGEX, ''));
      if (knownStripped === stripped) return true;
      const knownTokens = knownStripped.split(' ').filter((t) => t.length >= 3);
      const curTokens = stripped.split(' ').filter((t) => t.length >= 3);
      const genericTokens = new Set([
        'the', 'and', 'for', 'old', 'new', 'big', 'red', 'blue', 'dark',
        'man', 'men', 'woman', 'girl', 'boy', 'guy', 'kid', 'one', 'two',
        'not', 'his', 'her', 'who', 'sir', 'mrs', 'bad', 'all', 'young',
        'tall', 'evil', 'guard', 'voice', 'stranger', 'unknown',
      ]);
      if (
        curTokens.length === 1 &&
        !genericTokens.has(curTokens[0]) &&
        knownTokens.includes(curTokens[0])
      ) {
        return true;
      }
      if (
        knownTokens.length === 1 &&
        !genericTokens.has(knownTokens[0]) &&
        curTokens.includes(knownTokens[0])
      ) {
        return true;
      }
      return false;
    });

    if (matches.length === 1) {
      const matched = matches[0];
      const knownCanon = canonicalizeSpeakerNameServer(matched.speakerName);
      return {
        speakerName: knownCanon,
        gender: matched.gender !== 'neutral' ? matched.gender : gender,
        ageBracket: matched.ageBracket || ageBracket,
      };
    }
  }

  return { speakerName: canonical, gender, ageBracket };
}

function resolveOfficialNeuralVoice(requested: string): string {
  const safe = ALLOWED_NEURAL_VOICES.has(requested) ? requested : 'en-US-AndrewMultilingualNeural';
  return NEURAL_VOICE_ALIASES[safe] || safe;
}

function escapeXmlForSsml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Strips XML-illegal control chars, emojis/pictographs, and comic markup symbols
 * (like *gasp* or [STATIC]) that can cause Microsoft Edge TTS to drop WebSockets
 * before sending turn.end.
 */
function sanitizeForNeuralSsml(raw: string): { text: string; hasSpeakableContent: boolean } {
  const cleaned = raw
    // Remove XML 1.0 illegal control characters & C1 control characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    // Remove emojis, pictographs, dingbats, musical symbols, variation selectors, ZWJ
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\u2600-\u27BF\uFE0F\u200D]/gu, ' ')
    // Unwrap comic stage-direction asterisks (*sigh* -> sigh) & brackets ([STATIC] -> STATIC)
    .replace(/\*([^*\n]{1,40})\*/g, '$1')
    .replace(/[[\]{}]/g, ' ')
    .replace(/[*~^`|\\]/g, ' ')
    // Normalize curly quotes and long dashes
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 900);

  const speakable = cleaned.replace(/[^\p{L}\p{N}]/gu, '');
  return {
    text: cleaned,
    hasSpeakableContent: speakable.length > 0,
  };
}

function buildNeuralSsml(
  voiceName: string,
  plainText: string,
  prosody: { rate: string; pitch: string; volume: string } | null
): string {
  const isMultilingual = voiceName.includes('Multilingual');
  const localeMatch = /\b[a-z]{2,}-[A-Z]{2}\b/.exec(voiceName);
  const locale = isMultilingual ? 'en-US' : localeMatch ? localeMatch[0] : 'en-US';
  const escaped = escapeXmlForSsml(plainText);
  if (!prosody) {
    return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}"><voice name="${voiceName}">${escaped}</voice></speak>`;
  }
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${locale}"><voice name="${voiceName}"><prosody pitch="${prosody.pitch}" rate="${prosody.rate}" volume="${prosody.volume}">${escaped}</prosody></voice></speak>`;
}

/**
 * Strips extra punctuation/quotes for last-resort plain-speech Edge synthesis
 * when complex punctuation triggers a premature WebSocket close.
 */
function simplifyTextForNeuralFallback(text: string): string {
  const simplified = text
    .replace(/["'“”‘’()—–]/g, ' ')
    .replace(/[^\p{L}\p{N}\s.,!?-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return simplified.length > 0 ? simplified : text;
}

/**
 * Splits long narration boxes into natural <=240-char sentence chunks so Microsoft Edge
 * never times out or drops the WebSocket before sending turn.end on long monologues.
 */
function splitNeuralTextChunks(text: string, maxChars = 240): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
  const chunks: string[] = [];
  let current = '';

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if ((current + ' ' + sentence).trim().length <= maxChars) {
      current = current ? `${current} ${sentence}` : sentence;
    } else {
      if (current) chunks.push(current);
      if (sentence.length <= maxChars) {
        current = sentence;
      } else {
        // Hard-wrap very long single clauses at word boundaries
        const words = sentence.split(/\s+/);
        let line = '';
        for (const w of words) {
          if ((line + ' ' + w).trim().length <= maxChars) {
            line = line ? `${line} ${w}` : w;
          } else {
            if (line) chunks.push(line);
            line = w;
          }
        }
        current = line;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}

function formatSignedPercent(val: number, maxAbs = 14): string {
  const clamped = Math.max(-maxAbs, Math.min(maxAbs, Math.round(val)));
  return clamped >= 0 ? `+${clamped}%` : `${clamped}%`;
}

function formatSignedHz(val: number, maxAbs = 4): string {
  const clamped = Math.max(-maxAbs, Math.min(maxAbs, Math.round(val)));
  return clamped >= 0 ? `+${clamped}Hz` : `${clamped}Hz`;
}

/**
 * Translates per-line emotion, acting cue keywords, and comic punctuation into natural
 * neural SSML prosody curves (rate, pitch Hz, volume) tightly clamped so vocal timbre
 * and character identity stay 100% consistent across every single line of a video.
 */
function computeNeuralProsody(
  lineEmotion: string,
  lineDelivery: string,
  wasShouting: boolean,
  rawText: string
): { rate: string; pitch: string; volume: string } {
  let ratePct = 0;
  let pitchHz = 0;
  let volumePct = 0;

  const emo = VALID_LINE_EMOTIONS.has(lineEmotion) ? lineEmotion : 'auto';
  const cue = lineDelivery.toLowerCase();
  const hasExclaim = /!/.test(rawText);
  const hasMultiExclaim = /!{2,}|\?!|!\?/.test(rawText);
  const hasQuestion = /\?\s*["']?$/.test(rawText);
  const hasEllipsis = /\.{3}|…|—/.test(rawText);

  switch (emo) {
    case 'angry':
      ratePct = 6;
      pitchHz = 2;
      volumePct = 11;
      break;
    case 'urgent':
      ratePct = 8;
      pitchHz = 3;
      volumePct = 8;
      break;
    case 'whisper':
      ratePct = -6;
      pitchHz = -2;
      volumePct = -14;
      break;
    case 'fearful':
      ratePct = 6;
      pitchHz = 3;
      volumePct = -3;
      break;
    case 'dramatic':
      ratePct = -5;
      pitchHz = -2;
      volumePct = 5;
      break;
    case 'excited':
      ratePct = 8;
      pitchHz = 3;
      volumePct = 8;
      break;
    case 'sad':
      ratePct = -7;
      pitchHz = -3;
      volumePct = -8;
      break;
    case 'sarcastic':
      ratePct = -3;
      pitchHz = -1;
      volumePct = 0;
      break;
    case 'narrator':
      ratePct = -4;
      pitchHz = -2;
      volumePct = 3;
      break;
    case 'auto':
    default:
      if (wasShouting || hasMultiExclaim) {
        ratePct = 6;
        pitchHz = 2;
        volumePct = 9;
      } else if (hasExclaim) {
        ratePct = 4;
        pitchHz = 2;
        volumePct = 5;
      } else if (hasQuestion) {
        ratePct = 1;
        pitchHz = 2;
      } else if (hasEllipsis) {
        ratePct = -4;
        pitchHz = -1;
      }
      break;
  }

  // Subtle acting-direction accents without ever warping the actor's core pitch
  if (/\b(whisper|hush|murmur|quiet|soft)\b/.test(cue) && emo !== 'whisper') {
    ratePct -= 4;
    pitchHz -= 1;
    volumePct -= 10;
  } else if (/\b(shout|yell|roar|scream|bark|command)\b/.test(cue) && emo !== 'angry') {
    ratePct += 4;
    pitchHz += 2;
    volumePct += 8;
  } else if (/\b(growl|menac|sinister|cold|brood|grim|weary)\b/.test(cue)) {
    ratePct -= 3;
    pitchHz -= 2;
  } else if (/\b(gasp|startl|panic|breathless|frantic)\b/.test(cue)) {
    ratePct += 4;
    pitchHz += 2;
  } else if (/\b(mock|smirk|wry|dry|teas)\b/.test(cue)) {
    ratePct -= 2;
    pitchHz -= 1;
  }

  if (wasShouting && emo !== 'whisper' && emo !== 'sad') {
    volumePct = Math.max(volumePct, 8);
    ratePct = Math.max(ratePct, 3);
  }

  return {
    rate: formatSignedPercent(Math.max(-9, Math.min(10, ratePct)), 10),
    pitch: formatSignedHz(Math.max(-4, Math.min(4, pitchHz)), 4),
    volume: formatSignedPercent(Math.max(-14, Math.min(12, volumePct)), 14),
  };
}

interface NeuralSlot {
  busy: boolean;
  lastUsedAt: number;
}

// Microsoft Edge TTS gateways are designed for single-turn WebSockets (reusing a socket
// across turns triggers multi-second stalls and premature disconnects without turn.end).
// We pace up to 3 concurrent slots with a clean single-turn socket per call.
const NEURAL_POOL_SIZE = 3;
const NEURAL_WORKER_MIN_SPACING_MS = 70;

const neuralWorkers: NeuralSlot[] = Array.from({ length: NEURAL_POOL_SIZE }, () => ({
  busy: false,
  lastUsedAt: 0,
}));

const neuralWaitQueue: Array<(slot: NeuralSlot) => void> = [];

function acquireNeuralWorker(): Promise<NeuralSlot> {
  const free = neuralWorkers.find((w) => !w.busy);
  if (free) {
    free.busy = true;
    return Promise.resolve(free);
  }
  return new Promise((resolve) => {
    neuralWaitQueue.push((slot) => {
      slot.busy = true;
      resolve(slot);
    });
  });
}

function releaseNeuralWorker(slot: NeuralSlot): void {
  const next = neuralWaitQueue.shift();
  if (next) {
    next(slot);
  } else {
    slot.busy = false;
  }
}

async function runSingleSsmlOnWorker(
  slot: NeuralSlot,
  voiceName: string,
  ssml: string,
  outputFormat: OUTPUT_FORMAT
): Promise<Buffer> {
  const now = Date.now();
  if (slot.lastUsedAt > 0 && now - slot.lastUsedAt < NEURAL_WORKER_MIN_SPACING_MS) {
    await new Promise((r) =>
      setTimeout(r, NEURAL_WORKER_MIN_SPACING_MS - (now - slot.lastUsedAt))
    );
  }

  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 7000,
    synthesisTimeoutMs: 12000,
  });

  try {
    const combined = await withTimeout(
      (async () => {
        await tts.setMetadata(voiceName, outputFormat);
        const { audioStream } = tts.rawToStream(ssml);
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const done = (err?: Error) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
          };
          audioStream.on('data', (chunk: Buffer) => chunks.push(chunk));
          audioStream.once('end', () => done());
          audioStream.once('error', (err: Error) => done(err));
          audioStream.once('close', () => {
            if (!settled) {
              done(new Error('Edge TTS stream closed before turn.end completed.'));
            }
          });
        });

        const buf = Buffer.concat(chunks);
        if (buf.length < 128) {
          throw new Error('Neural TTS returned empty audio stream.');
        }
        return buf;
      })(),
      24_000,
      `Edge TTS (${voiceName})`
    );
    slot.lastUsedAt = Date.now();
    return combined;
  } finally {
    slot.lastUsedAt = Date.now();
    try {
      tts.close();
    } catch {
      // ignore socket cleanup errors
    }
  }
}

/**
 * Synthesizes a single <=240-char chunk via a 5-stage resilient Edge TTS recovery ladder
 * using fresh single-turn WebSockets while STRICTLY LOCKING the exact requested voiceName
 * across every single retry (never silently swapping actors mid-video):
 *   0. Exact voice + expressive prosody + 96kbps HD
 *   1. Exact voice + NO <prosody> tag + 96kbps HD (guards against prosody rejection)
 *   2. Exact voice + NO <prosody> tag + 48kbps native Edge format
 *   3. Exact voice + simplified punctuation text + 48kbps
 *   4. Exact voice + simplified punctuation text + 48kbps after extended backoff
 */
async function synthesizeNeuralChunkMp3(
  voiceName: string,
  spokenText: string,
  prosody: { rate: string; pitch: string; volume: string }
): Promise<Buffer> {
  const simplifiedText = simplifyTextForNeuralFallback(spokenText);

  const attempts: Array<{
    voice: string;
    text: string;
    prosody: { rate: string; pitch: string; volume: string } | null;
    format: OUTPUT_FORMAT;
    delayMs: number;
  }> = [
    {
      voice: voiceName,
      text: spokenText,
      prosody,
      format: OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3,
      delayMs: 0,
    },
    {
      voice: voiceName,
      text: spokenText,
      prosody: null,
      format: OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3,
      delayMs: 260,
    },
    {
      voice: voiceName,
      text: spokenText,
      prosody: null,
      format: OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      delayMs: 650,
    },
    {
      voice: voiceName,
      text: simplifiedText,
      prosody: null,
      format: OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      delayMs: 1200,
    },
    {
      voice: voiceName,
      text: simplifiedText,
      prosody: null,
      format: OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      delayMs: 2000,
    },
  ];

  let lastError: unknown = null;

  for (let i = 0; i < attempts.length; i++) {
    const plan = attempts[i];
    if (plan.delayMs > 0) {
      const jitter = Math.floor(Math.random() * 140);
      await new Promise((r) => setTimeout(r, plan.delayMs + jitter));
    }
    const slot = await acquireNeuralWorker();
    try {
      const ssml = buildNeuralSsml(plan.voice, plan.text, plan.prosody);
      return await runSingleSsmlOnWorker(slot, plan.voice, ssml, plan.format);
    } catch (err) {
      lastError = err;
    } finally {
      releaseNeuralWorker(slot);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Neural TTS synthesis failed.');
}

async function synthesizeNeuralMp3(
  voiceName: string,
  spokenText: string,
  prosody: { rate: string; pitch: string; volume: string }
): Promise<Buffer> {
  const chunks = splitNeuralTextChunks(spokenText, 240);
  if (chunks.length === 1) {
    return synthesizeNeuralChunkMp3(voiceName, chunks[0], prosody);
  }
  const buffers: Buffer[] = [];
  for (const chunk of chunks) {
    buffers.push(await synthesizeNeuralChunkMp3(voiceName, chunk, prosody));
  }
  return Buffer.concat(buffers);
}

interface NeuralTtsPayload {
  audioBase64: string;
  mimeType: string;
  fallbackUsed?: boolean;
  fallbackEngine?: 'kokoro' | 'gemini';
}

const neuralInFlight = new Map<string, Promise<NeuralTtsPayload>>();

const VALID_GENDERS = new Set(['male', 'female', 'neutral']);
const VALID_AGES = new Set(['child', 'teen', 'young_adult', 'middle_aged', 'older', 'elderly']);
const VALID_MOTIONS = new Set([
  'spielberg_dolly_eyes',
  'dramatic_zoom_in',
  'dutch_angle_tension',
  'hero_low_crane_up',
  'slow_pan_left',
  'slow_pan_right',
  'wide_reveal',
  'action_punch',
  'whip_pan_reveal',
  'vertigo_dolly_swell',
]);
const VALID_TRANSITIONS = new Set([
  'auto',
  'camera_glide',
  'lucas_wipe_right',
  'lucas_wipe_left',
  'lucas_iris',
  'whip_pan',
  'dip_black',
  'cross_dissolve',
  'impact_flash',
]);
const VALID_SFX_CATEGORIES = new Set([
  'explosion',
  'punch',
  'laser',
  'whoosh',
  'slash',
  'gunshot',
  'thunder',
  'shatter',
  'footsteps',
  'power_up',
  'door_slam',
  'heartbeat',
]);
const VALID_SFX_TRIGGERS = new Set(['panel_enter', 'mid_beat', 'late_beat']);

const VALID_LINE_EMOTIONS = new Set([
  'auto',
  'dramatic',
  'urgent',
  'angry',
  'whisper',
  'fearful',
  'sarcastic',
  'excited',
  'sad',
  'narrator',
]);

interface KnownCharacterHint {
  speakerName: string;
  gender: string;
  ageBracket: string;
  visualTraits: string;
}

interface RawDialogue {
  speaker_name?: unknown;
  speaker_gender?: unknown;
  speaker_age_bracket?: unknown;
  speaker_visual_traits?: unknown;
  speaker_gender_tone?: unknown;
  line_emotion?: unknown;
  line_delivery?: unknown;
  speaker_face_point?: unknown;
  text?: unknown;
}

interface RawSfxCue {
  category?: unknown;
  label?: unknown;
  trigger?: unknown;
  intensity?: unknown;
  duration_sec?: unknown;
}

interface RawPanel {
  panel_order?: unknown;
  bounding_box?: unknown;
  camera_focus_note?: unknown;
  camera_motion_hint?: unknown;
  focal_point?: unknown;
  secondary_focal_point?: unknown;
  transition_style?: unknown;
  dramatic_intensity?: unknown;
  dialogue_sequence?: unknown;
  sfx_cues?: unknown;
}

// Server-side TTS cache (avoids spending duplicate quota on previews/exports)
const ttsCache = new Map<string, { audioBase64: string; mimeType: string }>();
const TTS_CACHE_MAX = 320;
const geminiTtsInFlight = new Map<string, Promise<{ audioBase64: string; mimeType: string }>>();

// Server-side Vision cache (avoids re-spending quota when re-scanning identical pages/samples)
const visionCache = new Map<
  string,
  { model: string; page_summary: string; panels: unknown[]; usedFallbackModel?: boolean }
>();
const VISION_CACHE_MAX = 60;
const visionInFlight = new Map<
  string,
  Promise<{ status: number; body: Record<string, unknown>; retryAfterSec?: number }>
>();

// Track per-model cooldown timestamps with reason ('quota' vs transient 503 'overload')
const visionModelCooldown = new Map<string, { until: number; reason: 'quota' | 'overload' }>();
const VISION_MODELS = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;

const ttsModelCooldownUntil = new Map<string, number>();
// Prefer high-reliability fast Gemini 3.8 Lite TTS first (supports multi-speaker + style acting in ~3s),
// seamlessly failing over to flagship Gemini 3.8 Flash TTS on any 429 or 503 spike
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;

const EMOTION_STYLE_DIRECTIVES: Record<string, string> = {
  dramatic: 'intense theatrical conviction, rich dynamic rising-and-falling pitch inflection',
  urgent: 'urgent, breathless, tight pacing with sharp rising vocal tension',
  angry: 'fierce, forceful, emphatic projection with gravelly edge and punchy stress',
  whisper: 'hushed, intimate, close-mic tense whisper with breathy suspense',
  fearful: 'shaky, wide-eyed, anxious vocal tremor with startled inflection',
  sarcastic: 'dry, wry, ironic smirk in the voice with playful downward inflection',
  excited: 'bright, energetic, lively enthusiasm with animated pitch lift',
  sad: 'heavy, quiet vulnerability, somber reflective cadence with soft exhales',
  narrator: 'velvety graphic-novel noir narrator, resonant storytelling cadence with cinematic pauses',
};

/**
 * Normalizes comic book lettering (like ALL-CAPS speech bubbles) into natural spoken English
 * so TTS engines read with expressive human cadence instead of sounding like spelled-out acronyms.
 */
function normalizeComicTextForSpeech(rawText: string): { spoken: string; wasShouting: boolean } {
  const cleaned = rawText.replace(/\s+/g, ' ').trim();
  const letters = cleaned.replace(/[^a-zA-Z]/g, '');
  const upperLetters = cleaned.replace(/[^A-Z]/g, '');
  const upperRatio = letters.length > 0 ? upperLetters.length / letters.length : 0;
  const wasShouting = letters.length >= 4 && upperRatio >= 0.82 && /[!]{1,}/.test(cleaned);

  if (letters.length >= 6 && upperRatio >= 0.82) {
    // Preserve common acronyms (FBI, CIA, NYPD, AI, HQ, SOS, DNA, OK, TV, US, UK) and pronoun "I"
    const acronyms = new Set(['FBI', 'CIA', 'NYPD', 'AI', 'HQ', 'SOS', 'DNA', 'OK', 'TV', 'US', 'UK', 'CEO', 'VIP', 'EMP']);
    let sentence = cleaned.toLowerCase();
    // Capitalize start of sentence and after . ! ?
    sentence = sentence.replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (m) => m.toUpperCase());
    // Restore standalone "I" and "I'm / I'll / I've / I'd"
    sentence = sentence.replace(/\bi\b(?=(?:['’](?:m|ll|ve|d))?)/g, 'I');
    // Restore known acronyms
    sentence = sentence.replace(/\b[a-z]{2,4}\b/g, (w) => {
      const up = w.toUpperCase();
      return acronyms.has(up) ? up : w;
    });
    return { spoken: sentence, wasShouting };
  }

  return { spoken: cleaned, wasShouting };
}

/**
 * Builds a concise, high-impact vocal acting direction for Gemini 3.8 TTS by merging
 * the character's persona, the specific line's emotional delivery, and punctuation cues.
 */
function buildExpressiveActingStyle(
  baseStyle: string,
  lineDelivery?: string,
  lineEmotion?: string,
  wasShouting = false,
  text = ''
): string {
  const parts: string[] = [];
  const cleanBase = baseStyle.trim().slice(0, 85);
  if (cleanBase) {
    parts.push(`Maintain a steady, consistent character voice (${cleanBase})`);
  } else {
    parts.push('Maintain a steady, consistent character voice timbre');
  }

  const cleanDelivery = (lineDelivery || '').trim().slice(0, 75);
  if (cleanDelivery) {
    parts.push(`delivering this line with ${cleanDelivery}`);
  } else if (lineEmotion && EMOTION_STYLE_DIRECTIVES[lineEmotion]) {
    parts.push(EMOTION_STYLE_DIRECTIVES[lineEmotion]);
  } else if (wasShouting || /!!|\?!/.test(text)) {
    parts.push('high-energy urgent comic action projection with strong dramatic inflection');
  } else if (text.trim().endsWith('?')) {
    parts.push('natural inquisitive rising intonation and expressive comic voice acting');
  } else if (text.includes('...')) {
    parts.push('suspenseful dramatic hesitation and expressive cinematic phrasing');
  } else {
    parts.push('expressive animated voice acting with natural human intonation and emotional range');
  }

  return parts.join('; ').slice(0, 230);
}

/**
 * Encodes 16-bit mono PCM samples into a valid RIFF WAV buffer (24kHz default).
 */
function encodeMonoPcm16Wav(samples: Int16Array, sampleRate = 24000): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  Buffer.from(samples.buffer, samples.byteOffset, dataBytes).copy(buf, 44);
  return buf;
}

/**
 * Extracts raw 16-bit PCM + sample rate from a standard WAV buffer.
 */
function parseWavPcm16(wavBuf: Buffer): { samples: Int16Array; sampleRate: number } | null {
  if (
    wavBuf.length < 48 ||
    wavBuf.toString('ascii', 0, 4) !== 'RIFF' ||
    wavBuf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }
  let sampleRate = 24000;
  let audioFormat = 0;
  let numChannels = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  // Locate "fmt " and "data" chunks cleanly (some WAV headers contain extra metadata chunks)
  let offset = 12;
  while (offset + 8 <= wavBuf.length) {
    const chunkId = wavBuf.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= wavBuf.length) {
      audioFormat = wavBuf.readUInt16LE(bodyStart);
      numChannels = wavBuf.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuf.readUInt32LE(bodyStart + 4) || 24000;
      bitsPerSample = wavBuf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, wavBuf.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (
    dataStart < 0 ||
    dataSize < 2 ||
    audioFormat !== 1 ||
    numChannels !== 1 ||
    bitsPerSample !== 16
  ) {
    return null;
  }

  const count = Math.floor(dataSize / 2);
  const aligned = Buffer.allocUnsafe(count * 2);
  wavBuf.copy(aligned, 0, dataStart, dataStart + count * 2);
  return {
    samples: new Int16Array(aligned.buffer, aligned.byteOffset, count),
    sampleRate,
  };
}

/**
 * Trims excessive leading/trailing dead air from a 16-bit mono speech clip while keeping
 * natural breath headroom (35ms lead-in, 60ms natural vocal tail) and soft 8ms anti-click fades.
 */
function trimSpeechPcm(samples: Int16Array, sampleRate: number): Int16Array {
  const len = samples.length;
  if (len < sampleRate * 0.12) return samples;
  const threshold = Math.round(32768 * 0.011); // ~-39 dBFS
  const win = Math.max(64, Math.floor(sampleRate * 0.01)); // 10ms scan
  let firstActive = 0;
  let lastActive = len - 1;

  for (let i = 0; i < len; i += win) {
    let peak = 0;
    const end = Math.min(len, i + win);
    for (let j = i; j < end; j++) {
      const a = Math.abs(samples[j]);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      firstActive = i;
      break;
    }
  }

  for (let i = len - win; i >= 0; i -= win) {
    let peak = 0;
    const end = Math.min(len, i + win);
    for (let j = Math.max(0, i); j < end; j++) {
      const a = Math.abs(samples[j]);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      lastActive = Math.min(len - 1, end);
      break;
    }
  }

  const leadPad = Math.floor(sampleRate * 0.035);
  const tailPad = Math.floor(sampleRate * 0.06);
  const start = Math.max(0, firstActive - leadPad);
  const end = Math.min(len, lastActive + tailPad);
  if (end - start < Math.floor(sampleRate * 0.1)) {
    return samples;
  }

  const out = samples.slice(start, end);
  // Apply crisp 6ms anti-click fade on edges
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.006), Math.floor(out.length / 4));
  for (let i = 0; i < fadeSamples; i++) {
    const g = i / fadeSamples;
    out[i] = Math.round(out[i] * g);
    out[out.length - 1 - i] = Math.round(out[out.length - 1 - i] * g);
  }
  return out;
}

/**
 * Splits a multi-line batched WAV into N individual per-line WAVs by finding the optimal
 * N-1 deep silence valleys closest to the expected character-weighted speech proportions.
 * Returns null if silence boundaries are ambiguous so caller can gracefully fall back.
 */
function splitBatchedWavIntoLines(wavBuf: Buffer, lineTexts: string[]): Buffer[] | null {
  const n = lineTexts.length;
  if (n <= 1) return [wavBuf];

  const parsed = parseWavPcm16(wavBuf);
  if (!parsed) return null;

  // Trim outer leading/trailing dead air FIRST so proportional speech timestamps stay razor-accurate
  const sampleRate = parsed.sampleRate;
  const samples = trimSpeechPcm(parsed.samples, sampleRate);
  const totalSec = samples.length / sampleRate;
  if (totalSec < n * 0.42) return null;

  // Scan 20ms RMS frames to locate candidate low-energy silence valleys
  const win = Math.floor(sampleRate * 0.02);
  const candidates: Array<{ midSec: number; durSec: number; minRms: number }> = [];
  let inSil = false;
  let silStart = 0;
  let silMinRms = 1;

  for (let i = 0; i < samples.length; i += win) {
    const end = Math.min(samples.length, i + win);
    let sumSq = 0;
    for (let j = i; j < end; j++) {
      const v = samples[j] / 32768;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - i));
    if (rms < 0.015) {
      if (!inSil) {
        inSil = true;
        silStart = i / sampleRate;
        silMinRms = rms;
      } else if (rms < silMinRms) {
        silMinRms = rms;
      }
    } else if (inSil) {
      const endSec = i / sampleRate;
      const durSec = endSec - silStart;
      // Require deep >= 200ms inter-line pauses so mid-sentence breaths are never mis-sliced
      if (durSec >= 0.2 && silStart >= 0.28 && endSec <= totalSec - 0.28) {
        candidates.push({ midSec: (silStart + endSec) / 2, durSec, minRms: silMinRms });
      }
      inSil = false;
    }
  }

  if (candidates.length < n - 1) {
    return null;
  }

  // Expected cumulative boundary ratios based on character/word speaking weight
  const weights = lineTexts.map((t) => Math.max(8, t.replace(/\s+/g, ' ').trim().length + 4));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const targetSecs: number[] = [];
  let acc = 0;
  for (let i = 0; i < n - 1; i++) {
    acc += weights[i];
    targetSecs.push((acc / totalWeight) * totalSec);
  }

  // Dynamic programming to choose strictly increasing k = n-1 silence valleys minimizing cost
  const k = n - 1;
  const m = candidates.length;
  const INF = 1e12;
  const dp: number[][] = Array.from({ length: k }, () => Array(m).fill(INF));
  const parent: number[][] = Array.from({ length: k }, () => Array(m).fill(-1));

  const boundaryCost = (bIdx: number, cIdx: number): number => {
    const c = candidates[cIdx];
    const distNorm = Math.abs(c.midSec - targetSecs[bIdx]) / Math.max(1, totalSec);
    // Reject splits far from expected proportional timing so lines never bleed into neighbors
    if (distNorm > 0.22) return INF;
    const pauseBonus = Math.min(0.4, c.durSec * 0.42);
    return distNorm * 2.8 - pauseBonus + c.minRms * 4;
  };

  for (let j = 0; j < m; j++) {
    dp[0][j] = boundaryCost(0, j);
  }

  for (let b = 1; b < k; b++) {
    for (let j = b; j < m; j++) {
      const curCost = boundaryCost(b, j);
      if (curCost >= INF / 2) continue;
      for (let prev = b - 1; prev < j; prev++) {
        // Ensure at least 0.35s of speech between consecutive split points
        if (candidates[j].midSec - candidates[prev].midSec < 0.35) continue;
        const total = dp[b - 1][prev] + curCost;
        if (total < dp[b][j]) {
          dp[b][j] = total;
          parent[b][j] = prev;
        }
      }
    }
  }

  let bestLast = -1;
  let bestScore = INF;
  for (let j = k - 1; j < m; j++) {
    if (dp[k - 1][j] < bestScore) {
      bestScore = dp[k - 1][j];
      bestLast = j;
    }
  }
  if (bestLast < 0 || bestScore >= INF / 2) {
    return null;
  }

  const chosenIndices: number[] = Array(k).fill(0);
  let cur = bestLast;
  for (let b = k - 1; b >= 0; b--) {
    chosenIndices[b] = cur;
    cur = parent[b][cur];
  }

  const splitPointsSec = [0, ...chosenIndices.map((idx) => candidates[idx].midSec), totalSec];
  // Sanity-check every resulting segment has realistic speech duration (>= 0.35s)
  for (let i = 0; i < n; i++) {
    const segDur = splitPointsSec[i + 1] - splitPointsSec[i];
    if (segDur < 0.35) return null;
  }

  const results: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const sStart = Math.max(0, Math.floor(splitPointsSec[i] * sampleRate));
    const sEnd = Math.min(samples.length, Math.floor(splitPointsSec[i + 1] * sampleRate));
    const trimmed = trimSpeechPcm(samples.slice(sStart, sEnd), sampleRate);
    results.push(encodeMonoPcm16Wav(trimmed, sampleRate));
  }
  return results;
}

function parseRetryDelaySec(err: unknown): number | null {
  const raw = (err as { message?: string })?.message || '';
  const jsonDelayMatch = raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (jsonDelayMatch) {
    return Math.max(1, Math.ceil(Number(jsonDelayMatch[1])));
  }
  const hmsMatch = raw.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
  if (hmsMatch) {
    const hours = Number(hmsMatch[1] || 0);
    const mins = Number(hmsMatch[2] || 0);
    const secs = Number(hmsMatch[3] || 0);
    const total = hours * 3600 + mins * 60 + secs;
    if (total > 0) return Math.max(1, Math.ceil(total));
  }
  return null;
}

function formatDurationHuman(seconds: number): string {
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 90) return `${s}s`;
  const mins = Math.ceil(s / 60);
  if (mins < 90) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function isQuotaError(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  return (
    e?.status === 429 ||
    Boolean(e?.message && (e.message.includes('RESOURCE_EXHAUSTED') || e.message.includes('"code":429')))
  );
}

function isTransientUnavailableError(err: unknown): boolean {
  const e = err as { status?: number | string; code?: number | string; message?: string };
  const numStatus = Number(e?.status ?? e?.code);
  const msg = typeof e?.message === 'string' ? e.message : '';
  return (
    numStatus === 503 ||
    numStatus === 502 ||
    numStatus === 504 ||
    numStatus === 500 ||
    e?.status === 'UNAVAILABLE' ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('"code":503') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('temporarily unavailable')
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`) as Error & {
        status?: number;
        noRetry?: boolean;
      };
      err.status = 504;
      err.noRetry = true;
      reject(err);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function sanitizeLogField(value: unknown, maxLen: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

function readLogTailSafe(filePath: string, maxBytes = 256 * 1024): string {
  if (!fs.existsSync(filePath)) return '(No debug events logged yet)';
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return '(No debug events logged yet)';
  const readLen = Math.min(stat.size, maxBytes);
  const offset = Math.max(0, stat.size - readLen);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(readLen);
    fs.readSync(fd, buf, 0, readLen, offset);
    const text = buf.toString('utf8');
    // If we sliced mid-line, drop the partial leading line cleanly
    return offset > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      // Never retry our own local timeout — let the caller fail over immediately instead of stalling 3x longer
      if ((err as { noRetry?: boolean })?.noRetry) {
        throw err;
      }
      const status = Number((err as { status?: number | string; code?: number | string })?.status ?? (err as { code?: number | string })?.code);
      // Never blindly hammer a long 429 rate-limit window; let caller handle failover or retryAfterSec
      if (isQuotaError(err)) {
        const retrySec = parseRetryDelaySec(err);
        if (retrySec !== null && retrySec > 4) {
          throw err;
        }
      }
      const isRetryable =
        status === 429 ||
        (Number.isFinite(status) && status >= 500) ||
        isTransientUnavailableError(err);
      if (!isRetryable || attempt === maxAttempts) {
        throw err;
      }
      const baseDelay = 950 * Math.pow(1.9, attempt - 1);
      const jitter = Math.floor(Math.random() * 350);
      await new Promise((resolve) => setTimeout(resolve, baseDelay + jitter));
    }
  }
  throw lastError;
}

function formatApiError(err: unknown): {
  status: number;
  message: string;
  retryAfterSec?: number;
  dailyQuotaExhausted?: boolean;
  transientUnavailable?: boolean;
} {
  const e = err as { status?: number | string; code?: number | string; message?: string };
  const parsedStatus = Number(e?.status ?? e?.code);
  const status = Number.isFinite(parsedStatus) && parsedStatus >= 400 ? parsedStatus : 500;
  const rawMessage = e?.message || 'An unexpected Gemini API error occurred.';

  if (status === 403 || rawMessage.includes('PERMISSION_DENIED') || rawMessage.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      message: 'Gemini API authentication failed. Please check your GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (isQuotaError(err)) {
    const retryAfterSec = parseRetryDelaySec(err) ?? 45;
    const isDaily =
      rawMessage.includes('RequestsPerDay') || rawMessage.includes('PerDay') || retryAfterSec > 300;
    const waitLabel = formatDurationHuman(retryAfterSec);
    return {
      status: 429,
      retryAfterSec,
      dailyQuotaExhausted: isDaily,
      message: isDaily
        ? `Gemini Free Tier daily quota reached (resets in ${waitLabel}). Select a billing-enabled API key in Settings > Secrets to continue analyzing pages immediately.`
        : `Gemini Free Tier rate limit reached (ready in ${waitLabel}). Select a billing-enabled API key in Settings > Secrets for higher quota.`,
    };
  }
  if (isTransientUnavailableError(err)) {
    return {
      status: 503,
      transientUnavailable: true,
      retryAfterSec: 6,
      message:
        'Gemini Vision is experiencing a brief high-demand spike. PanelReel will automatically retry or fail over to the alternate model.',
    };
  }
  if (status === 404 || rawMessage.includes('NOT_FOUND')) {
    return {
      status: 404,
      message: `Requested Gemini model was not found: ${rawMessage}`,
    };
  }
  return { status, message: rawMessage };
}

function sanitizeBoundingBox(raw: unknown): [number, number, number, number] {
  if (!Array.isArray(raw) || raw.length < 4) {
    return [40, 40, 960, 960];
  }
  const nums = raw.slice(0, 4).map((v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1000, Math.round(n)));
  });
  let [ymin, xmin, ymax, xmax] = nums;
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
  if (ymax - ymin < 25) {
    ymax = Math.min(1000, ymin + 100);
  }
  if (xmax - xmin < 25) {
    xmax = Math.min(1000, xmin + 100);
  }
  return [ymin, xmin, ymax, xmax];
}

function normalizeGender(val: unknown, tone: string, name: string): 'male' | 'female' | 'neutral' {
  const s = typeof val === 'string' ? val.toLowerCase().trim() : '';
  if (VALID_GENDERS.has(s)) return s as 'male' | 'female' | 'neutral';
  const combined = `${name} ${tone}`.toLowerCase();
  if (combined.includes('narrator')) return 'neutral';
  if (/\b(female|woman|girl|mother|sister|she|her|lady|queen)\b/.test(combined)) return 'female';
  if (/\b(male|man|boy|father|brother|he|him|detective|king|hero)\b/.test(combined)) return 'male';
  return 'neutral';
}

function normalizeAge(
  val: unknown,
  tone: string
): 'child' | 'teen' | 'young_adult' | 'middle_aged' | 'older' | 'elderly' {
  const s = typeof val === 'string' ? val.toLowerCase().trim() : '';
  if (VALID_AGES.has(s)) {
    return s as 'child' | 'teen' | 'young_adult' | 'middle_aged' | 'older' | 'elderly';
  }
  const t = tone.toLowerCase();
  if (/\b(elderly|ancient|old man|old woman|aged|grandfather|grandmother)\b/.test(t)) return 'elderly';
  if (/\b(older|weathered|veteran|seasoned|mature|grizzled)\b/.test(t)) return 'older';
  if (/\b(child|kid|little)\b/.test(t)) return 'child';
  if (/\b(teen|adolescent|youth)\b/.test(t)) return 'teen';
  if (/\b(young|energetic)\b/.test(t)) return 'young_adult';
  return 'middle_aged';
}

function normalizeMotion(val: unknown): string {
  const s = typeof val === 'string' ? val.toLowerCase().trim() : '';
  if (VALID_MOTIONS.has(s)) {
    return s;
  }
  return 'dramatic_zoom_in';
}

function normalizeTransition(val: unknown): string {
  const s = typeof val === 'string' ? val.toLowerCase().trim() : '';
  if (VALID_TRANSITIONS.has(s)) {
    return s;
  }
  return 'auto';
}

function sanitizeFocalPoint(
  raw: unknown,
  box: [number, number, number, number]
): [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const y = Number(raw[0]);
  const x = Number(raw[1]);
  if (!Number.isFinite(y) || !Number.isFinite(x)) return undefined;
  const [ymin, xmin, ymax, xmax] = box;
  const clampedY = Math.round(Math.max(ymin + 5, Math.min(ymax - 5, y)));
  const clampedX = Math.round(Math.max(xmin + 5, Math.min(xmax - 5, x)));
  return [clampedY, clampedX];
}

async function startServer() {
  const app = express();
  app.use((_req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  const smallJson = express.json({ limit: '256kb' });
  const mediumJson = express.json({ limit: '1mb' });
  const visionJson = express.json({ limit: '20mb' });

  app.use('/api/debug-log', mediumJson);
  app.use('/api/library', mediumJson);
  app.use('/api/tts', mediumJson);
  app.use('/api/tts-batch', mediumJson);
  app.use('/api/tts-screenplay', mediumJson);
  app.use('/api/tts-neural', mediumJson);
  app.use('/api/tts-kokoro', mediumJson);
  app.use('/api/analyze-page', visionJson);
  app.use(smallJson);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
      kokoroReady: Boolean(kokoroInstance),
      logFile: 'logs/panelreel-debug.log',
    });
  });

  // Persistent client & server crash/debug log endpoints (`logs/panelreel-debug.log`)
  app.post('/api/debug-log', (req: Request, res: Response) => {
    try {
      const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
      const formatted: string[] = [];
      for (const raw of entries.slice(0, 120)) {
        if (!raw || typeof raw !== 'object') continue;
        const ts = sanitizeLogField(raw.ts, 40, new Date().toISOString());
        const level = sanitizeLogField(raw.level, 10, 'INFO').toUpperCase();
        const scope = sanitizeLogField(raw.scope, 60, 'client');
        const message = sanitizeLogField(raw.message, 500, '');
        const heap = typeof raw.heapMb === 'number' && Number.isFinite(raw.heapMb) ? ` [heap=${raw.heapMb}MB]` : '';
        let metaStr = '';
        if (raw.meta && typeof raw.meta === 'object') {
          try {
            const s = JSON.stringify(raw.meta).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ');
            metaStr = ` ${s.length > 600 ? `${s.slice(0, 600)}…` : s}`;
          } catch {
            metaStr = '';
          }
        }
        formatted.push(`${ts} [CLIENT:${level}] [${scope}]${heap} ${message}${metaStr}`);
      }
      appendDebugLogLines(formatted);
      res.json({ ok: true, written: formatted.length });
    } catch {
      res.status(200).json({ ok: false });
    }
  });

  app.get('/api/debug-log', (req: Request, res: Response) => {
    try {
      ensureLogsDir();
      const limit = Math.max(50, Math.min(3000, Number(req.query.limit) || 800));
      const content = readLogTailSafe(DEBUG_LOG_PATH, 256 * 1024);
      const lines = content.split('\n').filter(Boolean);
      const text = lines.length > 0 ? lines.slice(-limit).join('\n') : '(No debug events logged yet)';
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', 'attachment; filename="panelreel-debug.log"');
      }
      res.type('text/plain; charset=utf-8').send(text);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.delete('/api/debug-log', (_req: Request, res: Response) => {
    try {
      if (fs.existsSync(DEBUG_LOG_PATH)) {
        fs.writeFileSync(DEBUG_LOG_PATH, '', 'utf8');
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ ok: false });
    }
  });

  // Persistent Comic Library catalog file (`library/comic-library.json`)
  const readComicLibraryFile = (): { updatedAt: string; version: number; comics: unknown[] } => {
    try {
      if (!fs.existsSync(LIBRARY_FILE_PATH)) {
        return { updatedAt: new Date().toISOString(), version: 1, comics: [] };
      }
      const raw = fs.readFileSync(LIBRARY_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as {
        updatedAt?: string;
        version?: number;
        comics?: unknown[];
      };
      return {
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        comics: Array.isArray(parsed.comics) ? parsed.comics.slice(0, 500) : [],
      };
    } catch {
      return { updatedAt: new Date().toISOString(), version: 1, comics: [] };
    }
  };

  app.get('/api/library', (req: Request, res: Response) => {
    const manifest = readComicLibraryFile();
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="comic-library.json"');
      res.type('application/json; charset=utf-8').send(JSON.stringify(manifest, null, 2));
      return;
    }
    res.json(manifest);
  });

  app.post('/api/library', (req: Request, res: Response) => {
    try {
      const rawComics = Array.isArray(req.body?.comics) ? req.body.comics : [];
      const sanitizedComics = rawComics.slice(0, 500).map((item: unknown) => {
        const c = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const allowedSourceTypes = new Set(['pdf', 'archive', 'folder', 'images', 'sample']);
        const rawSourceType = typeof c.sourceType === 'string' ? c.sourceType : 'images';
        const sourceNames = Array.isArray(c.sourceNames)
          ? c.sourceNames
              .slice(0, 120)
              .map((n) => sanitizeLogField(n, 160, ''))
              .filter(Boolean)
          : [];
        return {
          id: sanitizeLogField(c.id, 120, 'comic'),
          title: sanitizeLogField(c.title, 180, 'Untitled Comic'),
          sourceType: allowedSourceTypes.has(rawSourceType) ? rawSourceType : 'images',
          sourceNames,
          pageCount: Math.max(0, Math.min(5000, Number(c.pageCount) || 0)),
          panelCount: Math.max(0, Math.min(20000, Number(c.panelCount) || 0)),
          speakerCount: Math.max(0, Math.min(500, Number(c.speakerCount) || 0)),
          totalSizeBytes: Math.max(0, Number(c.totalSizeBytes) || 0),
          readingOrder: c.readingOrder === 'rtl' ? 'rtl' : 'ltr',
          uploadedAt: sanitizeLogField(c.uploadedAt, 40, new Date().toISOString()),
          lastOpenedAt: sanitizeLogField(c.lastOpenedAt, 40, new Date().toISOString()),
          hasSavedPages: Boolean(c.hasSavedPages),
        };
      });

      if (!fs.existsSync(LIBRARY_DIR)) {
        fs.mkdirSync(LIBRARY_DIR, { recursive: true });
      }
      const manifest = {
        version: 1,
        updatedAt: new Date().toISOString(),
        comics: sanitizedComics,
      };
      const tmpPath = `${LIBRARY_FILE_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
      fs.renameSync(tmpPath, LIBRARY_FILE_PATH);
      res.json({ ok: true, count: sanitizedComics.length, file: 'library/comic-library.json' });
    } catch (err) {
      logServerEvent('WARN', 'api.library', `Failed writing library file: ${String(err)}`);
      res.status(500).json({ ok: false, error: 'Failed to update comic library file.' });
    }
  });

  app.post('/api/analyze-page', async (req: Request, res: Response) => {
    let finishVisionInFlight:
      | ((status: number, body: Record<string, unknown>, retryAfterSec?: number) => void)
      | null = null;
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets.',
        });
        return;
      }

      const {
        imageBase64,
        mimeType,
        readingOrder = 'ltr',
        model = 'gemini-4-hydrogen',
        knownCharacters = [],
        enableFoleySfx = false,
      } = req.body as {
        imageBase64?: string;
        mimeType?: string;
        readingOrder?: 'ltr' | 'rtl';
        model?: string;
        knownCharacters?: KnownCharacterHint[];
        enableFoleySfx?: boolean;
      };

      if (!imageBase64 || typeof imageBase64 !== 'string') {
        res.status(400).json({ error: 'Missing imageBase64 payload.' });
        return;
      }

      const safeMime =
        mimeType && /^image\/(png|jpeg|jpg|webp)$/i.test(mimeType)
          ? mimeType === 'image/jpg'
            ? 'image/jpeg'
            : mimeType
          : 'image/jpeg';

      const selectedModel = ALLOWED_VISION_MODELS.has(model) ? model : 'gemini-4-hydrogen';
      const isManga = readingOrder === 'rtl';
      const includeFoley = Boolean(enableFoleySfx);

      // Fast SHA-256 cache check (scoped by model, reading order, foley toggle, and full continuity roster)
      const continuityKey = Array.isArray(knownCharacters)
        ? knownCharacters
            .slice(0, 24)
            .map((c) => `${c.speakerName}:${c.gender || ''}:${c.ageBracket || ''}`)
            .sort()
            .join('|')
        : '';
      const visionCacheKey = crypto
        .createHash('sha256')
        .update(
          `cinema-v3::${selectedModel}::${readingOrder}::foley=${includeFoley ? 1 : 0}::${continuityKey}::`
        )
        .update(imageBase64)
        .digest('hex');
      const cachedVision = visionCache.get(visionCacheKey);
      if (cachedVision) {
        res.json(cachedVision);
        return;
      }

      const activeVision = visionInFlight.get(visionCacheKey);
      if (activeVision) {
        const shared = await activeVision;
        if (shared.retryAfterSec) {
          res.setHeader('Retry-After', String(shared.retryAfterSec));
        }
        res.status(shared.status).json(shared.body);
        return;
      }

      let resolveVisionInFlight:
        | ((val: { status: number; body: Record<string, unknown>; retryAfterSec?: number }) => void)
        | undefined;
      let settledVisionInFlight = false;
      const visionPromise = new Promise<{
        status: number;
        body: Record<string, unknown>;
        retryAfterSec?: number;
      }>((resolve) => {
        resolveVisionInFlight = resolve;
      });
      finishVisionInFlight = (
        status: number,
        body: Record<string, unknown>,
        retryAfterSec?: number
      ) => {
        if (settledVisionInFlight) return;
        settledVisionInFlight = true;
        visionInFlight.delete(visionCacheKey);
        resolveVisionInFlight?.({ status, body, retryAfterSec });
      };
      visionInFlight.set(visionCacheKey, visionPromise);

      const sendVisionJson = (
        status: number,
        body: Record<string, unknown>,
        retryAfterSec?: number
      ) => {
        if (retryAfterSec) {
          res.setHeader('Retry-After', String(retryAfterSec));
        }
        finishVisionInFlight?.(status, body, retryAfterSec);
        res.status(status).json(body);
      };

      // Build failover model order: user's preferred model first, then alternate Vision model
      const orderedCandidates = [
        selectedModel,
        ...VISION_MODELS.filter((m) => m !== selectedModel),
      ];
      const now = Date.now();
      const nonQuotaCandidates = orderedCandidates.filter((m) => {
        const entry = visionModelCooldown.get(m);
        return !entry || entry.until <= now || entry.reason !== 'quota';
      });

      if (nonQuotaCandidates.length === 0) {
        const soonestMs = Math.min(
          ...orderedCandidates.map((m) => visionModelCooldown.get(m)?.until ?? now)
        );
        const retryAfterSec = Math.max(1, Math.ceil((soonestMs - now) / 1000));
        const dailyQuotaExhausted = retryAfterSec > 300;
        const waitLabel = formatDurationHuman(retryAfterSec);
        sendVisionJson(
          429,
          {
            quotaExceeded: true,
            retryAfterSec,
            dailyQuotaExhausted,
            error: dailyQuotaExhausted
              ? `Gemini Free Tier daily vision quota reached across available models (resets in ${waitLabel}). Select a billing-enabled API key in Settings > Secrets for higher quota.`
              : `Gemini Free Tier vision rate limit reached (ready in ${waitLabel}). Retrying automatically, or select a billing-enabled API key in Settings > Secrets.`,
          },
          retryAfterSec
        );
        return;
      }

      // Prefer models not currently in a brief 503 overload cooldown first, then try overloaded ones as backup
      const availableModels = [
        ...nonQuotaCandidates.filter((m) => (visionModelCooldown.get(m)?.until ?? 0) <= now),
        ...nonQuotaCandidates.filter((m) => (visionModelCooldown.get(m)?.until ?? 0) > now),
      ];

      const readingOrderInstructions = isManga
        ? `MANGA READING ORDER (RIGHT-TO-LEFT, TOP-TO-BOTTOM):
- Order panels strictly from TOP-RIGHT to TOP-LEFT, then move down to the next row right-to-left.
- Inside each panel, order speech bubbles and captions from RIGHT-TO-LEFT, TOP-TO-BOTTOM.`
        : `WESTERN COMIC READING ORDER (LEFT-TO-RIGHT, TOP-TO-BOTTOM):
- Order panels strictly from TOP-LEFT to TOP-RIGHT, then move down to the next row left-to-right.
- Inside each panel, order speech bubbles and captions from LEFT-TO-RIGHT, TOP-TO-BOTTOM.`;

      const continuityBlock =
        Array.isArray(knownCharacters) && knownCharacters.length > 0
          ? `\nSTRICT ZERO-DRIFT CHARACTER CONTINUITY FROM PREVIOUS PAGES:\nYou MUST reuse the EXACT speaker_name, speaker_gender, and speaker_age_bracket below whenever any of these characters speaks or narrates on this page (DO NOT shorten names, DO NOT change casing, DO NOT add parenthetical tags like "(V.O.)" or "(whispering)", and DO NOT invent aliases for an already-known character):\n${knownCharacters
              .slice(0, 24)
              .map(
                (c) =>
                  `- "${c.speakerName}" (${c.gender}, ${c.ageBracket}): ${c.visualTraits || 'recurring character'}`
              )
              .join('\n')}\n`
          : '';

      const prompt = `You are a legendary blockbuster cinema director and Director of Photography combining Steven Spielberg's emotional face/eye push-ins and George Lucas's epic widescreen adventure framing across graphic novels and manga.
Analyze this comic book page and extract EVERY distinct visual panel, precise eye/face focal coordinates, camera choreography, shot transition, and visually cast dialogue/caption sequence.

${readingOrderInstructions}
${continuityBlock}
CRITICAL BOUNDING BOX RULES:
- Return normalized bounding boxes as [ymin, xmin, ymax, xmax] on a 0 to 1000 integer scale where (0,0) is top-left and (1000,1000) is bottom-right.
- Tightly enclose each panel's artwork frame (including any speech bubbles attached to or overlapping that panel's border).
- Never skip silent splash/action panels—include them with an empty dialogue_sequence so the camera performs a dramatic visual beat.

SPIELBERG & LUCAS CINEMATOGRAPHY RULES (ESSENTIAL):
- Pinpoint exact visual focal points on the 0..1000 page coordinate grid (inside each panel's bounding_box):
  1. focal_point: [y, x] — the EXACT location of the primary character's EYES / FACE (or the main dramatic focal object/impact if no face is visible). This powers Spielberg eye-level push-ins and smart 16:9 / 9:16 reframing!
  2. secondary_focal_point: [y, x] — optional second character's eyes/face or secondary subject in two-shots or panoramic panels for whip-pan/shot-reverse-shot movement.
- For each panel, choose the most cinematic camera_motion_hint:
  - "spielberg_dolly_eyes": intense emotional dialogue, shock, realization, intimate close-up pushing straight into the character's eyes
  - "dutch_angle_tension": villain menace, psychological unease, danger, betrayal, looming threat (adds dramatic tilted horizon)
  - "hero_low_crane_up": heroic entrance, towering figure, skyline/spaceship reveal sweeping upward for epic scale
  - "wide_reveal": establishing vistas, cityscapes, grand splash panels pulling back from focal_point to full scope
  - "slow_pan_left" or "slow_pan_right": wide panoramic panels or sweeping tracking shots across characters
  - "whip_pan_reveal": two-character confrontations or reveal panels swinging from focal_point to secondary_focal_point
  - "vertigo_dolly_swell": dramatic gasp, cliffhanger, supernatural reveal with hypnotic push-in tension
  - "action_punch": impacts, punches, explosions, chases, kinetic speed lines (adds crash-zoom + impact shake)
  - "dramatic_zoom_in": versatile classic cinema push-in toward focal_point
- Choose transition_style into THIS panel:
  - "camera_glide" (seamless camera move across the same page),
  - "lucas_wipe_right" or "lucas_wipe_left" (classic Star Wars optical wipe for major scene shifts / time jumps),
  - "lucas_iris" (dramatic iris reveal onto a key character or ending beat),
  - "whip_pan" (fast kinetic whip cut into an action beat),
  - "dip_black" (solemn Spielberg beat pause between heavy dramatic moments),
  - "impact_flash" (brief kinetic flash cut into an explosion/impact),
  - "cross_dissolve" (dreamy/emotional dissolve), or "auto".
- Set dramatic_intensity from 0.2 (quiet exposition) to 1.0 (climactic shock/explosion).

VISUAL VOICE CASTING & SPEAKER FACE TRACKING RULES:
- Carefully trace each speech bubble's tail to the EXACT drawn character speaking it!
- Return speaker_face_point: [y, x] (0..1000 page coordinates of THIS speaker's eyes/face inside the panel) whenever that speaker is drawn in the panel so the camera smoothly glides from speaker to speaker during multi-character exchanges!
- Visually inspect that character's face, hair, posture, wrinkles, build, and attire to determine:
  1. speaker_gender: "male", "female", or "neutral" (use "neutral" for omniscient Narrator captions unless a specific character narrates).
  2. speaker_age_bracket: "child", "teen", "young_adult", "middle_aged", "older", or "elderly".
  3. speaker_visual_traits: short visual description of the speaker.
  4. speaker_gender_tone: rich voice-acting persona combining gender, age, and vocal texture.
  5. line_emotion: exact acting emotion for THIS specific speech bubble from: "dramatic", "urgent", "angry", "whisper", "fearful", "sarcastic", "excited", "sad", "narrator", or "auto".
  6. line_delivery: concise 3-to-6-word vocal acting direction for THIS exact bubble.
- STRICT VOICE CONSISTENCY: Always use the EXACT same speaker_name across every panel (and use exactly "Narrator" for all omniscient narration/caption boxes, never "Caption" or "Voiceover"). Never append "(V.O.)", "(thinking)", or "(off-screen)" to speaker_name — put delivery notes in line_delivery instead.
- Always give two different speakers in a scene two distinct, consistent speaker_name identifiers.
- Transcribe ALL speech bubbles, thought bubbles, and narrator caption boxes in natural mixed-case English (NOT all-caps!) with expressive punctuation ("...", "—", "!", "?").${
        includeFoley
          ? `\n\nAUTOMATED FOLEY & SFX DETECTION (ENABLED):
- Inspect each panel's artwork, action lines, impacts, weapons, weather, and comic sound-effect lettering (e.g. BOOM, POW, ZAP, CRASH, SLASH, WHOOSH, BANG).
- For panels with clear physical action or visual sound effects, return 1 to 2 entries in sfx_cues (leave sfx_cues empty [] on quiet conversational panels).
- Choose category strictly from: explosion, punch, laser, whoosh, slash, gunshot, thunder, shatter, footsteps, power_up, door_slam, heartbeat.
- Set trigger to "panel_enter" (impact right as camera lands), "mid_beat", or "late_beat", and intensity between 0.4 and 1.0.`
          : ''
      }`;

      const panelProperties: Record<string, unknown> = {
        panel_order: {
          type: Type.INTEGER,
          description: '1-based sequence integer in reading order.',
        },
        bounding_box: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description: '[ymin, xmin, ymax, xmax] normalized from 0 to 1000.',
        },
        focal_point: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description: '[y, x] 0..1000 coordinates of primary character eyes/face or focal centerpiece inside this panel.',
        },
        secondary_focal_point: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description: 'Optional [y, x] 0..1000 coordinates of second character face or secondary subject inside this panel.',
        },
        camera_focus_note: {
          type: Type.STRING,
          description: 'Brief director note describing the shot and visual drama.',
        },
        camera_motion_hint: {
          type: Type.STRING,
          description:
            'One of: spielberg_dolly_eyes, dramatic_zoom_in, dutch_angle_tension, hero_low_crane_up, slow_pan_left, slow_pan_right, wide_reveal, action_punch, whip_pan_reveal, vertigo_dolly_swell',
        },
        transition_style: {
          type: Type.STRING,
          description:
            'One of: auto, camera_glide, lucas_wipe_right, lucas_wipe_left, lucas_iris, whip_pan, dip_black, cross_dissolve, impact_flash',
        },
        dramatic_intensity: {
          type: Type.NUMBER,
          description: 'Shot intensity from 0.2 (calm) to 1.0 (climactic/explosive).',
        },
        dialogue_sequence: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              speaker_name: {
                type: Type.STRING,
                description: 'Consistent character name or "Narrator".',
              },
              speaker_gender: {
                type: Type.STRING,
                description: 'Visual gender of the speaker: male, female, or neutral.',
              },
              speaker_age_bracket: {
                type: Type.STRING,
                description:
                  'Visual age bracket: child, teen, young_adult, middle_aged, older, or elderly.',
              },
              speaker_visual_traits: {
                type: Type.STRING,
                description: 'Brief visual traits of the speaker from the artwork.',
              },
              speaker_gender_tone: {
                type: Type.STRING,
                description:
                  'Voice persona combining gender, age, and vocal texture (e.g. "Deep weathered older male").',
              },
              line_emotion: {
                type: Type.STRING,
                description:
                  'Emotion for this specific line: dramatic, urgent, angry, whisper, fearful, sarcastic, excited, sad, narrator, or auto.',
              },
              line_delivery: {
                type: Type.STRING,
                description:
                  'Concise 3-to-6 word acting delivery cue for this exact line (e.g. "breathless urgent warning").',
              },
              speaker_face_point: {
                type: Type.ARRAY,
                items: { type: Type.INTEGER },
                description:
                  'Optional [y, x] 0..1000 coordinates of THIS speaker eyes/face inside the panel for shot-reverse-shot tracking.',
              },
              text: {
                type: Type.STRING,
                description: 'Exact spoken or captioned dialogue text in natural mixed-case English.',
              },
            },
            required: [
              'speaker_name',
              'speaker_gender',
              'speaker_age_bracket',
              'speaker_gender_tone',
              'text',
            ],
          },
        },
      };

      if (includeFoley) {
        panelProperties.sfx_cues = {
          type: Type.ARRAY,
          description: 'Optional synchronized Foley sound effect cues for action panels.',
          items: {
            type: Type.OBJECT,
            properties: {
              category: {
                type: Type.STRING,
                description:
                  'One of: explosion, punch, laser, whoosh, slash, gunshot, thunder, shatter, footsteps, power_up, door_slam, heartbeat',
              },
              label: {
                type: Type.STRING,
                description: 'Short cue label (e.g. "KRAKOOM Blast", "Heavy Punch", "Laser Beam").',
              },
              trigger: {
                type: Type.STRING,
                description: 'Timing: panel_enter, mid_beat, or late_beat.',
              },
              intensity: {
                type: Type.NUMBER,
                description: 'Intensity from 0.4 to 1.0.',
              },
              duration_sec: {
                type: Type.NUMBER,
                description: 'Cue length in seconds (0.4 to 2.2).',
              },
            },
            required: ['category', 'label', 'trigger'],
          },
        };
      }

      const responseSchema = {
        type: Type.OBJECT,
        properties: {
          page_summary: {
            type: Type.STRING,
            description: 'One-sentence cinematic summary of this comic page.',
          },
          panels: {
            type: Type.ARRAY,
            description: 'Ordered list of comic panels in proper reading order.',
            items: {
              type: Type.OBJECT,
              properties: panelProperties,
              required: ['panel_order', 'bounding_box', 'dialogue_sequence'],
            },
          },
        },
        required: ['panels'],
      };

      let response = null;
      let modelUsed = selectedModel;
      let lastErr: unknown = null;

      // Up to 2 failover passes across available models so transient 503 spikes self-heal automatically
      for (let pass = 0; pass < 2 && !response; pass++) {
        if (pass > 0) {
          await new Promise((resolve) => setTimeout(resolve, 2600 + Math.floor(Math.random() * 600)));
        }
        let sawTransient = false;

        for (const candidateModel of availableModels) {
          // Skip models that hit quota during pass 0
          const cd = visionModelCooldown.get(candidateModel);
          if (cd && cd.reason === 'quota' && cd.until > Date.now()) continue;

          try {
            response = await withRetry(
              () =>
                withTimeout(
                  ai.models.generateContent({
                    model: candidateModel,
                    contents: {
                      parts: [
                        {
                          inlineData: {
                            mimeType: safeMime,
                            data: imageBase64,
                          },
                        },
                        { text: prompt },
                      ],
                    },
                    config: {
                      ...(candidateModel === 'gemini-4-hydrogen'
                        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                        : {}),
                      responseMimeType: 'application/json',
                      responseSchema,
                    },
                  }),
                  75_000,
                  `Gemini Vision (${candidateModel})`
                ),
              pass === 0 ? 3 : 2
            );
            modelUsed = candidateModel;
            visionModelCooldown.delete(candidateModel);
            break;
          } catch (err) {
            lastErr = err;
            if (isQuotaError(err)) {
              const retrySec = parseRetryDelaySec(err) ?? 45;
              visionModelCooldown.set(candidateModel, {
                until: Date.now() + retrySec * 1000,
                reason: 'quota',
              });
              console.warn(
                `[/api/analyze-page] ${candidateModel} quota limited (${formatDurationHuman(retrySec)} cooldown); failing over to alternate vision model if available.`
              );
              continue;
            }
            if (isTransientUnavailableError(err)) {
              sawTransient = true;
              visionModelCooldown.set(candidateModel, {
                until: Date.now() + 6_000,
                reason: 'overload',
              });
              console.warn(
                `[/api/analyze-page] ${candidateModel} temporarily unavailable (503 spike, pass ${pass + 1}); failing over to alternate vision model.`
              );
              continue;
            }
            throw err;
          }
        }

        if (!sawTransient) break;
      }

      if (!response) {
        const formatted = formatApiError(lastErr);
        sendVisionJson(
          formatted.status,
          {
            error: formatted.message,
            quotaExceeded: formatted.status === 429,
            transientUnavailable: Boolean(formatted.transientUnavailable),
            retryAfterSec: formatted.retryAfterSec,
            dailyQuotaExhausted: formatted.dailyQuotaExhausted,
          },
          formatted.retryAfterSec
        );
        return;
      }

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        sendVisionJson(502, {
          error: 'Gemini returned an empty response. Please try analyzing this page again.',
        });
        return;
      }

      let parsed: { page_summary?: string; panels?: RawPanel[] };
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        try {
          parsed = JSON.parse(cleaned);
        } catch {
          sendVisionJson(502, {
            error: 'Gemini returned malformed panel JSON. Please retry analyzing this page.',
            transientUnavailable: true,
          });
          return;
        }
      }

      const rawPanels = Array.isArray(parsed.panels) ? parsed.panels : [];
      if (rawPanels.length === 0) {
        sendVisionJson(422, {
          error:
            'No comic panels were detected on this image. You can retry with Gemini 4 Flash or draw panel boxes manually in the Frame Editor.',
        });
        return;
      }

      const sanitizedPanels = rawPanels
        .map((p, idx) => {
          const orderNum = Number(p.panel_order);
          const rawDialogue = Array.isArray(p.dialogue_sequence) ? (p.dialogue_sequence as RawDialogue[]) : [];
          const rawSfx = Array.isArray(p.sfx_cues) ? (p.sfx_cues as RawSfxCue[]) : [];
          const sanitizedSfx = rawSfx
            .map((cue) => {
              const catRaw = typeof cue.category === 'string' ? cue.category.toLowerCase().trim() : '';
              if (!VALID_SFX_CATEGORIES.has(catRaw)) return null;
              const trigRaw = typeof cue.trigger === 'string' ? cue.trigger.toLowerCase().trim() : '';
              const trigger = VALID_SFX_TRIGGERS.has(trigRaw) ? trigRaw : 'panel_enter';
              const intensityNum = Number(cue.intensity);
              const durNum = Number(cue.duration_sec);
              return {
                category: catRaw,
                label:
                  typeof cue.label === 'string' && cue.label.trim()
                    ? cue.label.trim().slice(0, 32)
                    : catRaw.replace(/_/g, ' '),
                trigger,
                intensity: Number.isFinite(intensityNum)
                  ? Math.max(0.35, Math.min(1.0, Number(intensityNum.toFixed(2))))
                  : 0.8,
                duration_sec: Number.isFinite(durNum)
                  ? Math.max(0.4, Math.min(2.4, Number(durNum.toFixed(2))))
                  : 1.0,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .slice(0, 2);

          const safeBox = sanitizeBoundingBox(p.bounding_box);
          const focalPoint = sanitizeFocalPoint(p.focal_point, safeBox);
          const secondaryFocalPoint = sanitizeFocalPoint(p.secondary_focal_point, safeBox);
          const intensityRaw = Number(p.dramatic_intensity);
          const dramaticIntensity = Number.isFinite(intensityRaw)
            ? Math.max(0.2, Math.min(1.0, Number(intensityRaw.toFixed(2))))
            : 0.65;

          return {
            panel_order: Number.isFinite(orderNum) && orderNum > 0 ? Math.round(orderNum) : idx + 1,
            bounding_box: safeBox,
            ...(focalPoint ? { focal_point: focalPoint } : {}),
            ...(secondaryFocalPoint ? { secondary_focal_point: secondaryFocalPoint } : {}),
            camera_focus_note: typeof p.camera_focus_note === 'string' ? p.camera_focus_note.trim() : '',
            camera_motion_hint: normalizeMotion(p.camera_motion_hint),
            transition_style: normalizeTransition(p.transition_style),
            dramatic_intensity: dramaticIntensity,
            ...(sanitizedSfx.length > 0 ? { sfx_cues: sanitizedSfx } : {}),
            dialogue_sequence: rawDialogue
              .map((d) => {
                const rawSpeakerName =
                  typeof d.speaker_name === 'string' && d.speaker_name.trim()
                    ? d.speaker_name.trim()
                    : 'Narrator';
                const tone =
                  typeof d.speaker_gender_tone === 'string' && d.speaker_gender_tone.trim()
                    ? d.speaker_gender_tone.trim()
                    : 'Neutral Narrator';
                const rawGender = normalizeGender(d.speaker_gender, tone, rawSpeakerName);
                const rawAge = normalizeAge(d.speaker_age_bracket, tone);
                const resolved = resolveSpeakerContinuityServer(
                  rawSpeakerName,
                  rawGender,
                  rawAge,
                  Array.isArray(knownCharacters) ? knownCharacters : []
                );
                const rawEmotion =
                  typeof d.line_emotion === 'string' ? d.line_emotion.toLowerCase().trim() : '';
                const lineEmotion = VALID_LINE_EMOTIONS.has(rawEmotion) ? rawEmotion : 'auto';
                const lineDelivery =
                  typeof d.line_delivery === 'string' ? d.line_delivery.trim().slice(0, 80) : '';
                const facePt = sanitizeFocalPoint(d.speaker_face_point, safeBox);
                return {
                  speaker_name: resolved.speakerName,
                  speaker_gender: resolved.gender,
                  speaker_age_bracket: resolved.ageBracket,
                  speaker_visual_traits:
                    typeof d.speaker_visual_traits === 'string' ? d.speaker_visual_traits.trim() : '',
                  speaker_gender_tone: tone,
                  line_emotion: lineEmotion,
                  line_delivery: lineDelivery,
                  ...(facePt ? { speaker_face_point: facePt } : {}),
                  text: typeof d.text === 'string' ? d.text.trim() : '',
                };
              })
              .filter((d) => d.text.length > 0),
          };
        })
        .sort((a, b) => a.panel_order - b.panel_order)
        .map((p, idx) => ({ ...p, panel_order: idx + 1 }));

      const responsePayload = {
        model: modelUsed,
        usedFallbackModel: modelUsed !== selectedModel,
        page_summary: typeof parsed.page_summary === 'string' ? parsed.page_summary : '',
        panels: sanitizedPanels,
      };

      if (visionCache.size >= VISION_CACHE_MAX) {
        const oldestKey = visionCache.keys().next().value;
        if (oldestKey) visionCache.delete(oldestKey);
      }
      visionCache.set(visionCacheKey, responsePayload);

      finishVisionInFlight(200, responsePayload);
      res.json(responsePayload);
    } catch (err: unknown) {
      const formatted = formatApiError(err);
      if (formatted.status === 429) {
        console.warn(`[/api/analyze-page] rate limit: ${formatted.message}`);
        logServerEvent('WARN', 'api.analyze-page', `Rate limit: ${formatted.message}`);
        if (formatted.retryAfterSec) {
          res.setHeader('Retry-After', String(formatted.retryAfterSec));
        }
      } else {
        console.error('[/api/analyze-page] error:', err);
        logServerEvent('ERROR', 'api.analyze-page', formatted.message, { status: formatted.status });
      }
      const errPayload = {
        error: formatted.message,
        quotaExceeded: formatted.status === 429,
        retryAfterSec: formatted.retryAfterSec,
        dailyQuotaExhausted: formatted.dailyQuotaExhausted,
      };
      finishVisionInFlight?.(formatted.status, errPayload, formatted.retryAfterSec);
      res.status(formatted.status).json(errPayload);
    }
  });

  app.post('/api/tts', async (req: Request, res: Response) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets.',
        });
        return;
      }

      const {
        text,
        voiceName = 'Kore',
        style = 'Natural dramatic comic narration',
        lineDelivery = '',
        lineEmotion = 'auto',
      } = req.body as {
        text?: string;
        voiceName?: string;
        style?: string;
        lineDelivery?: string;
        lineEmotion?: string;
      };

      const trimmedText = typeof text === 'string' ? text.trim() : '';
      if (!trimmedText) {
        res.status(400).json({ error: 'Dialogue text is required for TTS.' });
        return;
      }

      const safeVoice = ALLOWED_TTS_VOICES.has(voiceName) ? voiceName : 'Kore';
      const { spoken, wasShouting } = normalizeComicTextForSpeech(trimmedText);
      const actingStyle = buildExpressiveActingStyle(
        typeof style === 'string' ? style : 'Expressive comic voice actor',
        typeof lineDelivery === 'string' ? lineDelivery : '',
        typeof lineEmotion === 'string' ? lineEmotion : 'auto',
        wasShouting,
        trimmedText
      );

      const cacheKey = `v2::${safeVoice}::${actingStyle}::${spoken}`;
      const cached = ttsCache.get(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      const existingInFlight = geminiTtsInFlight.get(cacheKey);
      if (existingInFlight) {
        const sharedPayload = await existingInFlight;
        res.json(sharedPayload);
        return;
      }

      const now = Date.now();
      const availableModels = TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) ?? 0) <= now);
      if (availableModels.length === 0) {
        const soonestMs = Math.min(...TTS_MODELS.map((m) => ttsModelCooldownUntil.get(m) ?? now));
        const retryAfterSec = Math.max(1, Math.ceil((soonestMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          quotaExceeded: true,
          retryAfterSec,
          error: `Gemini Free Tier TTS rate limit reached. Ready again in ${formatDurationHuman(retryAfterSec)} — or add a billing-enabled API key in Settings > Secrets for higher quota.`,
        });
        return;
      }

      const synthesisPromise = (async (): Promise<{ audioBase64: string; mimeType: string }> => {
        let lastErr: unknown = null;
        let response = null;

        for (const ttsModel of availableModels) {
          try {
            response = await withRetry(() =>
              withTimeout(
                ttsAi.models.generateContent({
                  model: ttsModel,
                  contents: [
                    {
                      role: 'user',
                      parts: [
                        {
                          text: spoken,
                          speechMetadata: {
                            style: actingStyle,
                          },
                        },
                      ],
                    },
                  ],
                  config: {
                    responseModalities: ['AUDIO'],
                    speechConfig: {
                      voiceConfig: {
                        prebuiltVoiceConfig: { voiceName: safeVoice },
                      },
                    },
                  },
                }),
                45_000,
                `Gemini TTS (${ttsModel})`
              )
            );
            break;
          } catch (err) {
            lastErr = err;
            if (isQuotaError(err)) {
              const retrySec = parseRetryDelaySec(err) ?? 45;
              ttsModelCooldownUntil.set(ttsModel, Date.now() + retrySec * 1000);
              console.warn(
                `[/api/tts] ${ttsModel} rate-limited (${formatDurationHuman(retrySec)} cooldown); trying alternate TTS model.`
              );
              continue;
            }
            if (isTransientUnavailableError(err)) {
              ttsModelCooldownUntil.set(ttsModel, Date.now() + 30_000);
              console.warn(
                `[/api/tts] ${ttsModel} temporarily unavailable (503); failing over to alternate TTS model.`
              );
              continue;
            }
            throw err;
          }
        }

        if (!response) {
          throw lastErr ?? new Error('All Gemini TTS models are temporarily unavailable.');
        }

        const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const rawBase64 = inlineData?.data;
        if (!rawBase64) {
          const emptyErr = new Error('Gemini TTS returned no audio data for this line.') as Error & {
            status?: number;
          };
          emptyErr.status = 502;
          throw emptyErr;
        }

        // Trim excessive leading/trailing dead air so dialogue flows naturally on the timeline
        let finalBase64 = rawBase64;
        try {
          const wavBuf = Buffer.from(rawBase64, 'base64');
          const parsed = parseWavPcm16(wavBuf);
          if (parsed) {
            const trimmedPcm = trimSpeechPcm(parsed.samples, parsed.sampleRate);
            finalBase64 = encodeMonoPcm16Wav(trimmedPcm, parsed.sampleRate).toString('base64');
          }
        } catch {
          // Keep raw WAV if trimming fails
        }

        const payload = {
          audioBase64: finalBase64,
          mimeType: inlineData?.mimeType || 'audio/wav',
        };
        if (ttsCache.size >= TTS_CACHE_MAX) {
          const oldestKey = ttsCache.keys().next().value;
          if (oldestKey) ttsCache.delete(oldestKey);
        }
        ttsCache.set(cacheKey, payload);
        return payload;
      })();

      geminiTtsInFlight.set(cacheKey, synthesisPromise);
      try {
        const payload = await synthesisPromise;
        res.json(payload);
      } finally {
        geminiTtsInFlight.delete(cacheKey);
      }
    } catch (err: unknown) {
      const formatted = formatApiError(err);
      if (formatted.status === 429) {
        console.warn(`[/api/tts] rate limit: ${formatted.message}`);
        if (formatted.retryAfterSec) {
          res.setHeader('Retry-After', String(formatted.retryAfterSec));
        }
      } else {
        console.error('[/api/tts] error:', err);
      }
      res.status(formatted.status).json({
        error: formatted.message,
        quotaExceeded: formatted.status === 429,
        retryAfterSec: formatted.retryAfterSec,
      });
    }
  });

  /**
   * Smart Per-Speaker Batched TTS: synthesizes up to 4 lines of the same character in ONE
   * single Gemini TTS call (cutting API quota burn and latency by 3x-4x!) and splits the
   * resulting 24kHz WAV cleanly into individual trimmed per-line clips via DP silence alignment.
   */
  app.post('/api/tts-batch', async (req: Request, res: Response) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets.',
        });
        return;
      }

      const {
        voiceName = 'Kore',
        style = 'Natural dramatic comic voice actor',
        items = [],
      } = req.body as {
        voiceName?: string;
        style?: string;
        items?: Array<{
          id: string;
          text: string;
          lineDelivery?: string;
          lineEmotion?: string;
        }>;
      };

      const validItems = Array.isArray(items)
        ? items
            .filter((it) => it && typeof it.text === 'string' && it.text.trim().length > 0)
            .slice(0, 6)
        : [];

      if (validItems.length === 0) {
        res.status(400).json({ error: 'At least one dialogue line is required for batch TTS.' });
        return;
      }

      const safeVoice = ALLOWED_TTS_VOICES.has(voiceName) ? voiceName : 'Kore';
      const baseStyle = typeof style === 'string' ? style : 'Expressive comic voice actor';

      const prepared = validItems.map((it, idx) => {
        const raw = it.text.trim();
        const { spoken, wasShouting } = normalizeComicTextForSpeech(raw);
        const actingStyle = buildExpressiveActingStyle(
          baseStyle,
          typeof it.lineDelivery === 'string' ? it.lineDelivery : '',
          typeof it.lineEmotion === 'string' ? it.lineEmotion : 'auto',
          wasShouting,
          raw
        );
        const cacheKey = `v2::${safeVoice}::${actingStyle}::${spoken}`;
        return {
          id: typeof it.id === 'string' && it.id.trim() ? it.id : `batch_item_${idx}`,
          raw,
          spoken,
          actingStyle,
          cacheKey,
          cached: ttsCache.get(cacheKey),
        };
      });

      const uncached = prepared.filter((p) => !p.cached);
      if (uncached.length === 0) {
        res.json({
          clips: prepared.map((p) => ({
            id: p.id,
            audioBase64: p.cached!.audioBase64,
            mimeType: p.cached!.mimeType,
          })),
          batched: false,
        });
        return;
      }

      const now = Date.now();
      const availableModels = TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) ?? 0) <= now);
      if (availableModels.length === 0) {
        const soonestMs = Math.min(...TTS_MODELS.map((m) => ttsModelCooldownUntil.get(m) ?? now));
        const retryAfterSec = Math.max(1, Math.ceil((soonestMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          quotaExceeded: true,
          retryAfterSec,
          error: `Gemini Free Tier TTS rate limit reached. Ready again in ${formatDurationHuman(retryAfterSec)}.`,
        });
        return;
      }

      // Build multi-part speech request (distinct per-line acting style + natural pause between lines)
      const parts = uncached.map((p, idx) => ({
        text: idx < uncached.length - 1 ? `${p.spoken}\n\n` : p.spoken,
        speechMetadata: {
          style: p.actingStyle,
        },
      }));

      let lastErr: unknown = null;
      let response = null;

      for (const ttsModel of availableModels) {
        try {
          response = await withRetry(() =>
            withTimeout(
              ttsAi.models.generateContent({
                model: ttsModel,
                contents: [{ role: 'user', parts }],
                config: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: safeVoice },
                    },
                  },
                },
              }),
              55_000,
              `Gemini batch TTS (${ttsModel})`
            )
          );
          break;
        } catch (err) {
          lastErr = err;
          if (isQuotaError(err)) {
            const retrySec = parseRetryDelaySec(err) ?? 45;
            ttsModelCooldownUntil.set(ttsModel, Date.now() + retrySec * 1000);
            console.warn(
              `[/api/tts-batch] ${ttsModel} rate-limited (${formatDurationHuman(retrySec)} cooldown); failing over.`
            );
            continue;
          }
          if (isTransientUnavailableError(err)) {
            ttsModelCooldownUntil.set(ttsModel, Date.now() + 30_000);
            console.warn(
              `[/api/tts-batch] ${ttsModel} temporarily unavailable (503); failing over.`
            );
            continue;
          }
          throw err;
        }
      }

      if (!response) {
        const formatted = formatApiError(lastErr);
        if (formatted.retryAfterSec) {
          res.setHeader('Retry-After', String(formatted.retryAfterSec));
        }
        res.status(formatted.status).json({
          error: formatted.message,
          quotaExceeded: formatted.status === 429,
          retryAfterSec: formatted.retryAfterSec,
        });
        return;
      }

      const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const rawBase64 = inlineData?.data;
      if (!rawBase64) {
        res.status(502).json({ error: 'Gemini batch TTS returned no audio data.' });
        return;
      }

      const batchWav = Buffer.from(rawBase64, 'base64');
      let splitBuffers: Buffer[] | null = null;

      if (uncached.length === 1) {
        const parsed = parseWavPcm16(batchWav);
        splitBuffers = [
          parsed ? encodeMonoPcm16Wav(trimSpeechPcm(parsed.samples, parsed.sampleRate), parsed.sampleRate) : batchWav,
        ];
      } else {
        splitBuffers = splitBatchedWavIntoLines(
          batchWav,
          uncached.map((u) => u.spoken)
        );
      }

      if (!splitBuffers || splitBuffers.length !== uncached.length) {
        // Signal client that this batch had ambiguous pauses so it can safely fetch individually
        res.json({
          clips: prepared
            .filter((p) => p.cached)
            .map((p) => ({
              id: p.id,
              audioBase64: p.cached!.audioBase64,
              mimeType: p.cached!.mimeType,
            })),
          splitFallbackNeeded: true,
        });
        return;
      }

      const newById = new Map<string, { audioBase64: string; mimeType: string }>();
      uncached.forEach((item, idx) => {
        const payload = {
          audioBase64: splitBuffers![idx].toString('base64'),
          mimeType: 'audio/wav',
        };
        if (ttsCache.size >= TTS_CACHE_MAX) {
          const oldestKey = ttsCache.keys().next().value;
          if (oldestKey) ttsCache.delete(oldestKey);
        }
        ttsCache.set(item.cacheKey, payload);
        newById.set(item.id, payload);
      });

      res.json({
        clips: prepared.map((p) => {
          const hit = p.cached ?? newById.get(p.id)!;
          return {
            id: p.id,
            audioBase64: hit.audioBase64,
            mimeType: hit.mimeType,
          };
        }),
        batched: uncached.length > 1,
      });
    } catch (err: unknown) {
      const formatted = formatApiError(err);
      if (formatted.status === 429 && formatted.retryAfterSec) {
        res.setHeader('Retry-After', String(formatted.retryAfterSec));
      }
      res.status(formatted.status).json({
        error: formatted.message,
        quotaExceeded: formatted.status === 429,
        retryAfterSec: formatted.retryAfterSec,
      });
    }
  });

  /**
   * Whole-Scene Multi-Speaker Screenplay TTS (/api/tts-screenplay):
   * Synthesizes up to 8 dialogue lines across 2 distinct comic characters in ONE SINGLE
   * Gemini 3.8 multiSpeakerVoiceConfig call (~3s total = ~0.4s/line, up to 8× fewer tokens/calls!)
   * with per-line emotional acting direction, then splits into individual trimmed 24kHz WAV clips.
   */
  app.post('/api/tts-screenplay', async (req: Request, res: Response) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets.',
        });
        return;
      }

      const { speakers = [], items = [] } = req.body as {
        speakers?: Array<{ speaker: string; voiceName: string }>;
        items?: Array<{
          id: string;
          speaker: string;
          voiceName: string;
          style?: string;
          text: string;
          lineDelivery?: string;
          lineEmotion?: string;
        }>;
      };

      const validItems = Array.isArray(items)
        ? items
            .filter(
              (it) =>
                it &&
                typeof it.text === 'string' &&
                it.text.trim().length > 0 &&
                typeof it.speaker === 'string' &&
                it.speaker.trim().length > 0
            )
            .slice(0, 8)
        : [];

      const validSpeakers = Array.isArray(speakers)
        ? speakers
            .filter((s) => s && typeof s.speaker === 'string' && s.speaker.trim().length > 0)
            .slice(0, 2)
        : [];

      if (validItems.length === 0 || validSpeakers.length !== 2) {
        res.status(400).json({
          error: 'Screenplay TTS requires exactly 2 speakers and at least 1 dialogue line.',
        });
        return;
      }

      const speakerConfigs = validSpeakers.map((s) => ({
        speaker: s.speaker.trim().slice(0, 48),
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: ALLOWED_TTS_VOICES.has(s.voiceName) ? s.voiceName : 'Kore',
          },
        },
      }));
      const voiceBySpeaker = new Map(
        speakerConfigs.map((sc) => [sc.speaker, sc.voiceConfig.prebuiltVoiceConfig.voiceName])
      );

      const prepared = validItems.map((it, idx) => {
        const cleanSpeaker = it.speaker.trim().slice(0, 48);
        const safeVoice =
          voiceBySpeaker.get(cleanSpeaker) ||
          (ALLOWED_TTS_VOICES.has(it.voiceName) ? it.voiceName : 'Kore');
        const raw = it.text.trim();
        const { spoken, wasShouting } = normalizeComicTextForSpeech(raw);
        const actingStyle = buildExpressiveActingStyle(
          typeof it.style === 'string' ? it.style : 'Expressive comic voice actor',
          typeof it.lineDelivery === 'string' ? it.lineDelivery : '',
          typeof it.lineEmotion === 'string' ? it.lineEmotion : 'auto',
          wasShouting,
          raw
        );
        const cacheKey = `v2::${safeVoice}::${actingStyle}::${spoken}`;
        return {
          id: typeof it.id === 'string' && it.id.trim() ? it.id : `sp_item_${idx}`,
          speaker: cleanSpeaker,
          spoken,
          actingStyle,
          cacheKey,
          cached: ttsCache.get(cacheKey),
        };
      });

      const uncached = prepared.filter((p) => !p.cached);
      if (uncached.length === 0) {
        res.json({
          clips: prepared.map((p) => ({
            id: p.id,
            audioBase64: p.cached!.audioBase64,
            mimeType: p.cached!.mimeType,
          })),
          screenplay: true,
        });
        return;
      }

      const now = Date.now();
      const availableModels = TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) ?? 0) <= now);
      if (availableModels.length === 0) {
        const soonestMs = Math.min(...TTS_MODELS.map((m) => ttsModelCooldownUntil.get(m) ?? now));
        const retryAfterSec = Math.max(1, Math.ceil((soonestMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          quotaExceeded: true,
          retryAfterSec,
          error: `Gemini Free Tier TTS rate limit reached. Ready again in ${formatDurationHuman(retryAfterSec)}.`,
        });
        return;
      }

      const parts = uncached.map((p, idx) => ({
        text:
          idx < uncached.length - 1
            ? `${p.speaker}: ${p.spoken}\n\n`
            : `${p.speaker}: ${p.spoken}`,
        speechMetadata: {
          speaker: p.speaker,
          style: p.actingStyle,
        },
      }));

      let lastErr: unknown = null;
      let response = null;

      for (const ttsModel of availableModels) {
        try {
          response = await withRetry(() =>
            withTimeout(
              ttsAi.models.generateContent({
                model: ttsModel,
                contents: [{ role: 'user', parts }],
                config: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    multiSpeakerVoiceConfig: {
                      speakerVoiceConfigs: speakerConfigs,
                    },
                  },
                },
              }),
              55_000,
              `Gemini screenplay TTS (${ttsModel})`
            )
          );
          break;
        } catch (err) {
          lastErr = err;
          if (isQuotaError(err)) {
            const retrySec = parseRetryDelaySec(err) ?? 45;
            ttsModelCooldownUntil.set(ttsModel, Date.now() + retrySec * 1000);
            console.warn(
              `[/api/tts-screenplay] ${ttsModel} rate-limited (${formatDurationHuman(retrySec)} cooldown); failing over.`
            );
            continue;
          }
          if (isTransientUnavailableError(err)) {
            ttsModelCooldownUntil.set(ttsModel, Date.now() + 30_000);
            console.warn(
              `[/api/tts-screenplay] ${ttsModel} temporarily unavailable (503); failing over.`
            );
            continue;
          }
          throw err;
        }
      }

      if (!response) {
        const formatted = formatApiError(lastErr);
        if (formatted.retryAfterSec) {
          res.setHeader('Retry-After', String(formatted.retryAfterSec));
        }
        res.status(formatted.status).json({
          error: formatted.message,
          quotaExceeded: formatted.status === 429,
          retryAfterSec: formatted.retryAfterSec,
        });
        return;
      }

      const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const rawBase64 = inlineData?.data;
      if (!rawBase64) {
        res.status(502).json({ error: 'Gemini screenplay TTS returned no audio data.' });
        return;
      }

      const batchWav = Buffer.from(rawBase64, 'base64');
      let splitBuffers: Buffer[] | null = null;

      if (uncached.length === 1) {
        const parsed = parseWavPcm16(batchWav);
        splitBuffers = [
          parsed
            ? encodeMonoPcm16Wav(trimSpeechPcm(parsed.samples, parsed.sampleRate), parsed.sampleRate)
            : batchWav,
        ];
      } else {
        splitBuffers = splitBatchedWavIntoLines(
          batchWav,
          uncached.map((u) => u.spoken)
        );
      }

      if (!splitBuffers || splitBuffers.length !== uncached.length) {
        res.json({
          clips: prepared
            .filter((p) => p.cached)
            .map((p) => ({
              id: p.id,
              audioBase64: p.cached!.audioBase64,
              mimeType: p.cached!.mimeType,
            })),
          splitFallbackNeeded: true,
        });
        return;
      }

      const newById = new Map<string, { audioBase64: string; mimeType: string }>();
      uncached.forEach((item, idx) => {
        const payload = {
          audioBase64: splitBuffers![idx].toString('base64'),
          mimeType: 'audio/wav',
        };
        if (ttsCache.size >= TTS_CACHE_MAX) {
          const oldestKey = ttsCache.keys().next().value;
          if (oldestKey) ttsCache.delete(oldestKey);
        }
        ttsCache.set(item.cacheKey, payload);
        newById.set(item.id, payload);
      });

      res.json({
        clips: prepared.map((p) => {
          const hit = p.cached ?? newById.get(p.id)!;
          return {
            id: p.id,
            audioBase64: hit.audioBase64,
            mimeType: hit.mimeType,
          };
        }),
        screenplay: true,
      });
    } catch (err: unknown) {
      const formatted = formatApiError(err);
      if (formatted.status === 429 && formatted.retryAfterSec) {
        res.setHeader('Retry-After', String(formatted.retryAfterSec));
      }
      res.status(formatted.status).json({
        error: formatted.message,
        quotaExceeded: formatted.status === 429,
        retryAfterSec: formatted.retryAfterSec,
      });
    }
  });

  /**
   * Zero-Token Multilingual HD Neural TTS (/api/tts-neural):
   * Uses next-gen 24kHz 96kbps Multilingual Neural V2 voices over a 3-slot single-turn WebSocket
   * pool (<=240-char chunking) with emotion-driven prosody, comic SSML sanitization, 5-stage
   * voice-locked retry recovery, and matched Gemini -> Kokoro fallback on total exhaustion.
   */
  app.post('/api/tts-neural', async (req: Request, res: Response) => {
    try {
      const {
        text,
        voiceName = 'en-US-AndrewMultilingualNeural',
        kokoroVoice: requestedKokoroVoice,
        lineDelivery = '',
        lineEmotion = 'auto',
      } = req.body as {
        text?: string;
        voiceName?: string;
        kokoroVoice?: string;
        lineDelivery?: string;
        lineEmotion?: string;
      };

      const trimmedText = typeof text === 'string' ? text.trim() : '';
      if (!trimmedText) {
        res.status(400).json({ error: 'Dialogue text is required for Neural TTS.' });
        return;
      }

      const safeVoice = resolveOfficialNeuralVoice(voiceName);
      const { spoken, wasShouting } = normalizeComicTextForSpeech(trimmedText);
      const sanitized = sanitizeForNeuralSsml(spoken);

      // Punctuation-only comic bubbles ("...", "?!", "—") carry dramatic beat timing
      // without spoken syllables — return a crisp 320ms silent clip instead of failing.
      if (!sanitized.hasSpeakableContent) {
        const silentSamples = new Int16Array(Math.floor(24000 * 0.32));
        const silentWav = encodeMonoPcm16Wav(silentSamples, 24000);
        res.json({
          audioBase64: silentWav.toString('base64'),
          mimeType: 'audio/wav',
        });
        return;
      }

      const prosody = computeNeuralProsody(
        typeof lineEmotion === 'string' ? lineEmotion : 'auto',
        typeof lineDelivery === 'string' ? lineDelivery : '',
        wasShouting,
        trimmedText
      );

      const cacheKey = `neural::v4::${safeVoice}::${prosody.rate}::${prosody.pitch}::${prosody.volume}::${sanitized.text}`;
      const cached = ttsCache.get(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      let pending = neuralInFlight.get(cacheKey);
      if (!pending) {
        pending = (async (): Promise<NeuralTtsPayload> => {
          let payload: NeuralTtsPayload;
          try {
            const mp3Buffer = await synthesizeNeuralMp3(safeVoice, sanitized.text, prosody);
            payload = {
              audioBase64: mp3Buffer.toString('base64'),
              mimeType: 'audio/mpeg',
            };
            // Only cache authentic Edge Neural audio under the neural::v4:: key
            if (ttsCache.size >= TTS_CACHE_MAX) {
              const oldestKey = ttsCache.keys().next().value;
              if (oldestKey) ttsCache.delete(oldestKey);
            }
            ttsCache.set(cacheKey, payload);
            return payload;
          } catch (edgeErr) {
            // Last-resort safety net: if Microsoft Edge drops all 5 retries for this exact actor,
            // fall back using the character's 1-to-1 matched Kokoro/Gemini actor AND flag
            // fallbackUsed: true so neither server nor browser caches cross-engine audio under neural::v4::!
            const edgeMsg = edgeErr instanceof Error ? edgeErr.message : String(edgeErr);
            const isFemale = FEMALE_NEURAL_VOICES.has(safeVoice);
            const matchedKokoroVoice: KokoroVoiceId =
              requestedKokoroVoice && ALLOWED_KOKORO_VOICES.has(requestedKokoroVoice)
                ? (requestedKokoroVoice as KokoroVoiceId)
                : NEURAL_TO_KOKORO_MAP[safeVoice] || (isFemale ? 'af_bella' : 'am_michael');

            const synthesizeViaKokoroFallback = async (): Promise<NeuralTtsPayload> => {
              const perf = computeKokoroPerformance(
                typeof lineEmotion === 'string' ? lineEmotion : 'auto',
                typeof lineDelivery === 'string' ? lineDelivery : '',
                wasShouting,
                sanitized.text
              );
              const wavBuf = await runKokoroSerialized(async () => {
                const tts = await ensureKokoroModel();
                const rawAudio = await tts.generate(perf.shapedText, {
                  voice: matchedKokoroVoice,
                  speed: perf.speed,
                });
                const sr = rawAudio.sampling_rate || 24000;
                const pcm16 = float32ToInt16Pcm(rawAudio.audio);
                const trimmedPcm = trimSpeechPcm(pcm16, sr);
                return encodeMonoPcm16Wav(trimmedPcm, sr);
              });
              return {
                audioBase64: wavBuf.toString('base64'),
                mimeType: 'audio/wav',
                fallbackUsed: true,
                fallbackEngine: 'kokoro',
              };
            };

            let recovered: NeuralTtsPayload | null = null;

            // 1. If local Kokoro-82M is already warm in memory, use it immediately (0 tokens, ~300ms)
            if (kokoroInstance) {
              try {
                console.warn(
                  `[/api/tts-neural] Edge stream closed after 5 retries on ${safeVoice} (${edgeMsg}); failing over to matched Kokoro actor ${matchedKokoroVoice}.`
                );
                recovered = await synthesizeViaKokoroFallback();
              } catch {
                recovered = null;
              }
            }

            // 2. Otherwise try Gemini TTS with 1-to-1 matched voice if API key is present
            if (!recovered && process.env.GEMINI_API_KEY) {
              const now = Date.now();
              const fallbackGeminiModel = TTS_MODELS.find(
                (m) => (ttsModelCooldownUntil.get(m) ?? 0) <= now
              );
              if (fallbackGeminiModel) {
                try {
                  const geminiVoice =
                    NEURAL_TO_GEMINI_MAP[safeVoice] || (isFemale ? 'Kore' : 'Charon');
                  console.warn(
                    `[/api/tts-neural] Edge stream closed after 5 retries on ${safeVoice} (${edgeMsg}); failing over to ${fallbackGeminiModel} (${geminiVoice}).`
                  );
                  const geminiResp = await withTimeout(
                    ttsAi.models.generateContent({
                      model: fallbackGeminiModel,
                      contents: [{ role: 'user', parts: [{ text: sanitized.text }] }],
                      config: {
                        responseModalities: ['AUDIO'],
                        speechConfig: {
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: geminiVoice },
                          },
                        },
                      },
                    }),
                    30_000,
                    `Gemini fallback TTS (${fallbackGeminiModel})`
                  );
                  const inline = geminiResp.candidates?.[0]?.content?.parts?.[0]?.inlineData;
                  if (inline?.data) {
                    const rawBuf = Buffer.from(inline.data, 'base64');
                    const parsed = parseWavPcm16(rawBuf);
                    let wavBuf: Buffer;
                    if (parsed) {
                      wavBuf = encodeMonoPcm16Wav(
                        trimSpeechPcm(parsed.samples, parsed.sampleRate),
                        parsed.sampleRate
                      );
                    } else if (inline.mimeType && inline.mimeType.includes('wav')) {
                      wavBuf = rawBuf;
                    } else {
                      const sampleCount = Math.floor(rawBuf.byteLength / 2);
                      const aligned = Buffer.allocUnsafe(sampleCount * 2);
                      rawBuf.copy(aligned, 0, 0, sampleCount * 2);
                      const pcmView = new Int16Array(
                        aligned.buffer,
                        aligned.byteOffset,
                        sampleCount
                      );
                      wavBuf = encodeMonoPcm16Wav(trimSpeechPcm(pcmView, 24000), 24000);
                    }
                    recovered = {
                      audioBase64: wavBuf.toString('base64'),
                      mimeType: 'audio/wav',
                      fallbackUsed: true,
                      fallbackEngine: 'gemini',
                    };
                  }
                } catch (fbErr) {
                  if (isQuotaError(fbErr)) {
                    const retrySec = parseRetryDelaySec(fbErr) ?? 45;
                    ttsModelCooldownUntil.set(fallbackGeminiModel, Date.now() + retrySec * 1000);
                  } else if (isTransientUnavailableError(fbErr)) {
                    ttsModelCooldownUntil.set(fallbackGeminiModel, Date.now() + 30_000);
                  }
                  recovered = null;
                }
              }
            }

            // 3. Final zero-token safety net: load local Kokoro-82M on demand
            if (!recovered) {
              try {
                console.warn(
                  `[/api/tts-neural] Edge stream closed after 5 retries on ${safeVoice} (${edgeMsg}); loading matched Kokoro actor ${matchedKokoroVoice}.`
                );
                recovered = await synthesizeViaKokoroFallback();
              } catch {
                throw edgeErr;
              }
            }

            // Do NOT store cross-engine fallback audio in ttsCache under neural::v4::!
            return recovered;
          }
        })().finally(() => {
          neuralInFlight.delete(cacheKey);
        });
        neuralInFlight.set(cacheKey, pending);
      }

      const payload = await pending;
      res.json(payload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Neural voice synthesis failed.';
      console.error('[/api/tts-neural] error:', message);
      logServerEvent('ERROR', 'api.tts-neural', message);
      res.status(502).json({ error: message });
    }
  });

  /**
   * Local Expressive Studio Actor TTS (/api/tts-kokoro):
   * Powered by Kokoro-82M (StyleTTS2 / ISTFTNet 24kHz ONNX q8) running 100% locally on CPU.
   * Zero Gemini tokens, zero rate limits, zero external WebSocket drops, genuine human intonation.
   */
  app.post('/api/tts-kokoro', async (req: Request, res: Response) => {
    try {
      const {
        text,
        voiceName = 'am_michael',
        lineDelivery = '',
        lineEmotion = 'auto',
      } = req.body as {
        text?: string;
        voiceName?: string;
        lineDelivery?: string;
        lineEmotion?: string;
      };

      const trimmedText = typeof text === 'string' ? text.trim() : '';
      if (!trimmedText) {
        res.status(400).json({ error: 'Dialogue text is required for Kokoro TTS.' });
        return;
      }

      const safeVoice: KokoroVoiceId = ALLOWED_KOKORO_VOICES.has(voiceName)
        ? (voiceName as KokoroVoiceId)
        : 'am_michael';
      const { spoken, wasShouting } = normalizeComicTextForSpeech(trimmedText);
      const sanitized = sanitizeForNeuralSsml(spoken);

      // Punctuation-only dramatic beat bubbles ("...", "?!", "—") -> clean 320ms silent WAV
      if (!sanitized.hasSpeakableContent) {
        const silentSamples = new Int16Array(Math.floor(24000 * 0.32));
        const silentWav = encodeMonoPcm16Wav(silentSamples, 24000);
        res.json({
          audioBase64: silentWav.toString('base64'),
          mimeType: 'audio/wav',
        });
        return;
      }

      const perf = computeKokoroPerformance(
        typeof lineEmotion === 'string' ? lineEmotion : 'auto',
        typeof lineDelivery === 'string' ? lineDelivery : '',
        wasShouting,
        sanitized.text
      );

      const cacheKey = `kokoro::v2-q8::${safeVoice}::${perf.speed.toFixed(2)}::${perf.shapedText}`;
      const cached = ttsCache.get(cacheKey);
      if (cached) {
        res.json(cached);
        return;
      }

      let pending = kokoroInFlight.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const wavBuf = await runKokoroSerialized(async () => {
            const tts = await ensureKokoroModel();
            const rawAudio = await withTimeout(
              tts.generate(perf.shapedText, {
                voice: safeVoice,
                speed: perf.speed,
              }),
              45_000,
              `Kokoro synthesis (${safeVoice})`
            );
            const sr = rawAudio.sampling_rate || 24000;
            const pcm16 = float32ToInt16Pcm(rawAudio.audio);
            const trimmedPcm = trimSpeechPcm(pcm16, sr);
            return encodeMonoPcm16Wav(trimmedPcm, sr);
          });

          const payload = {
            audioBase64: wavBuf.toString('base64'),
            mimeType: 'audio/wav',
          };
          if (ttsCache.size >= TTS_CACHE_MAX) {
            const oldestKey = ttsCache.keys().next().value;
            if (oldestKey) ttsCache.delete(oldestKey);
          }
          ttsCache.set(cacheKey, payload);
          return payload;
        })().finally(() => {
          kokoroInFlight.delete(cacheKey);
        });
        kokoroInFlight.set(cacheKey, pending);
      }

      const payload = await pending;
      res.json(payload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Kokoro studio voice synthesis failed.';
      console.error('[/api/tts-kokoro] error:', message);
      res.status(502).json({ error: message });
    }
  });

  const httpServer = http.createServer(app);

  app.all('/api/*', (req: Request, res: Response) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`PanelReel server running at http://0.0.0.0:${PORT}`);
    logServerEvent('INFO', 'server.boot', `PanelReel server listening on port ${PORT}`, {
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start PanelReel server:', err);
  process.exit(1);
});
