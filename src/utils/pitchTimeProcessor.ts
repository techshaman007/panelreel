/**
 * @fileoverview Audio DSP utilities for PanelReel speech processing and timeline waveforms.
 *
 * Includes RMS peak extraction, silence trimming, finite-safe broadcast loudness normalization,
 * emotion gain multipliers, studio vocal EQ chains, and SoundTouch pitch/tempo shifting
 * (output samples are sanitized and clamped to `[-1, 1]`).
 */
import { SimpleFilter, SoundTouch, WebAudioBufferSource } from 'soundtouchjs';
import type { LineEmotion } from '../types/comic';

/**
 * Extracts genuine normalized RMS acoustic waveform peaks (0.14..1.0) from a decoded AudioBuffer
 * so the storyboard timeline renders authentic speech envelopes instead of synthetic hashes.
 */
export function computeAudioPeaks(audioBuffer: AudioBuffer, barCount = 14): number[] {
  const channel = audioBuffer.getChannelData(0);
  const totalSamples = channel.length;
  if (totalSamples === 0 || barCount <= 0) {
    return Array.from({ length: Math.max(1, barCount) }, () => 0.35);
  }

  const windowSize = Math.max(1, Math.floor(totalSamples / barCount));
  const rawRms: number[] = [];
  let maxRms = 0.0001;

  for (let i = 0; i < barCount; i++) {
    const start = i * windowSize;
    const end = i === barCount - 1 ? totalSamples : Math.min(totalSamples, start + windowSize);
    const step = Math.max(1, Math.floor((end - start) / 256));
    let sumSq = 0;
    let count = 0;
    for (let s = start; s < end; s += step) {
      const v = channel[s];
      sumSq += v * v;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rawRms.push(rms);
    if (rms > maxRms) maxRms = rms;
  }

  return rawRms.map((rms) => {
    const norm = Math.pow(rms / maxRms, 0.72);
    return Number(Math.max(0.14, Math.min(1, norm)).toFixed(3));
  });
}

/**
 * Trims excessive leading & trailing dead air from a decoded AudioBuffer (keeping 28ms lead
 * and 55ms natural decay tail with 5ms anti-click micro-fades) so comic bubbles snap cleanly
 * from speaker to speaker with conversational cinema pacing.
 */
export function trimAudioBufferSilence(
  ctx: BaseAudioContext,
  input: AudioBuffer,
  threshold = 0.011,
  leadMs = 28,
  tailMs = 55
): AudioBuffer {
  const ch0 = input.getChannelData(0);
  const len = ch0.length;
  const sr = input.sampleRate;
  if (len < Math.floor(sr * 0.15)) return input;

  let firstActive = -1;
  let lastActive = -1;
  for (let i = 0; i < len; i++) {
    if (Math.abs(ch0[i]) >= threshold) {
      firstActive = i;
      break;
    }
  }
  if (firstActive < 0) return input;

  for (let i = len - 1; i >= firstActive; i--) {
    if (Math.abs(ch0[i]) >= threshold) {
      lastActive = i;
      break;
    }
  }

  const start = Math.max(0, firstActive - Math.round((sr * leadMs) / 1000));
  const end = Math.min(len, lastActive + Math.round((sr * tailMs) / 1000));
  const outLen = end - start;

  // Skip copy if less than 80ms would be trimmed
  if (outLen <= Math.floor(sr * 0.1) || len - outLen < Math.floor(sr * 0.08)) {
    return input;
  }

  const out = ctx.createBuffer(input.numberOfChannels, outLen, sr);
  const fadeSamples = Math.min(Math.floor(sr * 0.005), Math.floor(outLen / 6));
  for (let c = 0; c < input.numberOfChannels; c++) {
    const src = input.getChannelData(c);
    const dst = out.getChannelData(c);
    dst.set(src.subarray(start, end));
    for (let i = 0; i < fadeSamples; i++) {
      const f = i / fadeSamples;
      dst[i] *= f;
      dst[outLen - 1 - i] *= f;
    }
  }
  return out;
}

/**
 * Computes a clean broadcast loudness normalization gain factor targeting ~-17.5 dB active RMS
 * with a -1.2 dBTP peak ceiling so every comic character speaks at balanced, dynamic cinema volume
 * without harsh over-compression.
 */
export function computeBroadcastGain(
  audioBuffer: AudioBuffer,
  targetRmsDb = -17.5,
  peakCeilingDb = -1.2
): number {
  const ch0 = audioBuffer.getChannelData(0);
  const len = ch0.length;
  if (len === 0) return 1.0;

  let peak = 0;
  let sumSq = 0;
  let activeCount = 0;
  const silenceGate = 0.012;

  for (let i = 0; i < len; i++) {
    const abs = Math.abs(ch0[i]);
    if (!Number.isFinite(abs)) continue;
    if (abs > peak) peak = abs;
    if (abs >= silenceGate) {
      sumSq += abs * abs;
      activeCount += 1;
    }
  }

  if (peak < 0.001 || activeCount === 0) return 1.0;

  const activeRms = Math.sqrt(sumSq / activeCount);
  const targetRmsLinear = Math.pow(10, targetRmsDb / 20);
  const ceilingLinear = Math.pow(10, peakCeilingDb / 20);

  const desiredGain = targetRmsLinear / Math.max(0.0005, activeRms);
  const maxSafeGain = ceilingLinear / peak;

  return Math.max(0.68, Math.min(1.65, Math.min(desiredGain, maxSafeGain)));
}

/**
 * Returns subtle ADR/cinema vocal dynamics adjustments per emotion so whispers sound
 * genuinely hushed and intimate while shouts punch through the score with authority.
 */
export function getEmotionGainMultiplier(emotion?: LineEmotion): number {
  switch (emotion) {
    case 'whisper':
      return 0.78;
    case 'sad':
      return 0.9;
    case 'fearful':
      return 0.94;
    case 'angry':
      return 1.1;
    case 'urgent':
    case 'excited':
      return 1.06;
    case 'dramatic':
    case 'narrator':
      return 1.03;
    default:
      return 1.0;
  }
}

/**
 * Creates a transparent, warm Hollywood ADR vocal EQ chain:
 * - Gentle 75Hz high-pass removes low rumble without thinning male chest resonance
 * - Musical low shelf adds subtle cinematic warmth
 * - Wide, silky presence lift enhances clarity without harsh 3kHz fatigue
 * - Subtle de-ess tamer keeps sibilance smooth
 */
export function createStudioVocalEqChain(
  ctx: BaseAudioContext,
  destination: AudioNode,
  emotion?: LineEmotion
): AudioNode {
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = emotion === 'angry' || emotion === 'urgent' ? 92 : 75;
  hp.Q.value = 0.7;

  const warmth = ctx.createBiquadFilter();
  warmth.type = 'lowshelf';
  warmth.frequency.value = emotion === 'whisper' ? 160 : 175;
  warmth.gain.value =
    emotion === 'narrator' || emotion === 'dramatic'
      ? 1.6
      : emotion === 'whisper'
        ? 1.4
        : emotion === 'angry'
          ? 0.4
          : 0.9;

  const presence = ctx.createBiquadFilter();
  presence.type = 'peaking';
  presence.frequency.value = 3200;
  presence.Q.value = 0.7;
  presence.gain.value =
    emotion === 'angry' || emotion === 'urgent'
      ? 1.3
      : emotion === 'whisper'
        ? 0.9
        : emotion === 'sad'
          ? 0.4
          : 0.7;

  const deEss = ctx.createBiquadFilter();
  deEss.type = 'peaking';
  deEss.frequency.value = 6800;
  deEss.Q.value = 1.8;
  deEss.gain.value = emotion === 'whisper' ? 0.6 : -1.0;

  hp.connect(warmth);
  warmth.connect(presence);
  presence.connect(deEss);
  deEss.connect(destination);
  return hp;
}

/**
 * Performs speech-tuned WSOLA pitch-preserving tempo shifting (`tempo`) and independent semitone
 * pitch shifting (`pitchSemitones`) via cutterbl/SoundTouchJS directly on PCM AudioBuffers.
 * Bypassed at zero cost when rate === 1.0 and pitch === 0 (default for all neural voices).
 */
export function processVoicePitchAndTempo(
  ctx: BaseAudioContext,
  inputBuffer: AudioBuffer,
  tempo: number,
  pitchSemitones: number
): AudioBuffer {
  const safeTempo = Math.max(0.65, Math.min(1.5, tempo));
  const safePitch = Math.max(-6, Math.min(6, pitchSemitones));

  if (Math.abs(safeTempo - 1.0) < 0.015 && Math.abs(safePitch) < 0.05) {
    return inputBuffer;
  }

  try {
    const soundTouch = new SoundTouch();
    const stretch = (
      soundTouch as unknown as {
        stretch?: { setParameters?: (sr: number, seq: number, seek: number, ov: number) => void };
      }
    ).stretch;
    if (stretch && typeof stretch.setParameters === 'function') {
      stretch.setParameters(inputBuffer.sampleRate, 40, 15, 8);
    }
    soundTouch.tempo = safeTempo;
    soundTouch.pitchSemitones = safePitch;

    const bufferSource = new WebAudioBufferSource(inputBuffer);
    const filter = new SimpleFilter(bufferSource, soundTouch);

    const chunkFrames = 4096;
    const interleavedChunk = new Float32Array(chunkFrames * 2);
    const leftChunks: Float32Array[] = [];
    const rightChunks: Float32Array[] = [];
    let totalFrames = 0;

    const maxExpectedFrames = Math.ceil((inputBuffer.length / safeTempo) * 1.45) + 8192;

    while (totalFrames < maxExpectedFrames) {
      const framesExtracted = filter.extract(interleavedChunk, chunkFrames);
      if (framesExtracted <= 0) break;

      const l = new Float32Array(framesExtracted);
      const r = new Float32Array(framesExtracted);
      for (let i = 0; i < framesExtracted; i++) {
        const lv = interleavedChunk[i * 2];
        const rv = interleavedChunk[i * 2 + 1];
        l[i] = Number.isFinite(lv) ? Math.max(-1, Math.min(1, lv)) : 0;
        r[i] = Number.isFinite(rv) ? Math.max(-1, Math.min(1, rv)) : 0;
      }
      leftChunks.push(l);
      rightChunks.push(r);
      totalFrames += framesExtracted;
    }

    if (totalFrames === 0) {
      return inputBuffer;
    }

    const outChannels = inputBuffer.numberOfChannels > 1 ? 2 : 1;
    const outBuffer = ctx.createBuffer(outChannels, totalFrames, inputBuffer.sampleRate);
    const outLeft = outBuffer.getChannelData(0);
    const outRight = outChannels > 1 ? outBuffer.getChannelData(1) : null;

    let offset = 0;
    for (let c = 0; c < leftChunks.length; c++) {
      outLeft.set(leftChunks[c], offset);
      if (outRight) {
        outRight.set(rightChunks[c], offset);
      }
      offset += leftChunks[c].length;
    }

    return outBuffer;
  } catch {
    return inputBuffer;
  }
}
