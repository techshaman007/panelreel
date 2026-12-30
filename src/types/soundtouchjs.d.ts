/**
 * @fileoverview Ambient TypeScript declarations for `soundtouchjs`, used by
 * `src/utils/pitchTimeProcessor.ts` for formant-safe pitch/tempo audio processing.
 */
declare module 'soundtouchjs' {
  export class SoundTouch {
    constructor();
    rate: number;
    tempo: number;
    pitch: number;
    pitchOctaves: number;
    pitchSemitones: number;
    rateChange: number;
    tempoChange: number;
    clear(): void;
  }

  export class WebAudioBufferSource {
    constructor(buffer: AudioBuffer);
    readonly dualChannel: boolean;
    position: number;
    extract(target: Float32Array, numFrames?: number, position?: number): number;
  }

  export class SimpleFilter {
    constructor(
      sourceSound: WebAudioBufferSource,
      pipe: SoundTouch,
      callback?: () => void
    );
    position: number;
    sourcePosition: number;
    extract(target: Float32Array, numFrames?: number): number;
  }
}
