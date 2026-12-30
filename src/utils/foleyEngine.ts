/**
 * @fileoverview Procedural Web Audio Foley & comic sound-effect synthesizer (`foleyEngine`).
 *
 * Exposes 12 {@link SfxCategory} presets (`SFX_PRESETS`, `SFX_PRESET_MAP`), heuristic comic
 * cue inference ({@link inferFoleyCuesForPanel}), and real-time / offline Web Audio scheduling.
 * Keep `SfxCategory` values synchronized with `src/types/comic.ts` and `VALID_SFX_CATEGORIES` in `server.ts`.
 */
import type { ComicPanel, SfxCategory, SfxCue, SfxTriggerTiming } from '../types/comic';
import { computeAudioPeaks } from './pitchTimeProcessor';

export interface SfxPresetMeta {
  category: SfxCategory;
  label: string;
  defaultDurationSec: number;
  color: string;
}

export const SFX_PRESETS: SfxPresetMeta[] = [
  { category: 'explosion', label: 'Explosion', defaultDurationSec: 1.6, color: '#EF6C45' },
  { category: 'punch', label: 'Impact Punch', defaultDurationSec: 0.55, color: '#E05A6D' },
  { category: 'laser', label: 'Laser Blast', defaultDurationSec: 0.7, color: '#38BDF8' },
  { category: 'whoosh', label: 'Fast Whoosh', defaultDurationSec: 0.75, color: '#60A5FA' },
  { category: 'slash', label: 'Blade Slash', defaultDurationSec: 0.65, color: '#C084FC' },
  { category: 'gunshot', label: 'Gunshot', defaultDurationSec: 0.85, color: '#F59E0B' },
  { category: 'thunder', label: 'Thunder Clap', defaultDurationSec: 1.9, color: '#818CF8' },
  { category: 'shatter', label: 'Glass Shatter', defaultDurationSec: 1.0, color: '#2DD4BF' },
  { category: 'footsteps', label: 'Footsteps', defaultDurationSec: 1.1, color: '#A3A8B8' },
  { category: 'power_up', label: 'Energy Surge', defaultDurationSec: 1.35, color: '#F472B6' },
  { category: 'door_slam', label: 'Heavy Slam', defaultDurationSec: 0.8, color: '#FB923C' },
  { category: 'heartbeat', label: 'Tense Heartbeat', defaultDurationSec: 1.4, color: '#F87171' },
];

export const SFX_PRESET_MAP: Record<SfxCategory, SfxPresetMeta> = SFX_PRESETS.reduce(
  (acc, item) => {
    acc[item.category] = item;
    return acc;
  },
  {} as Record<SfxCategory, SfxPresetMeta>
);

export interface ScheduledSfxAudio {
  startTimeSec: number;
  cue: SfxCue;
}

function createNoiseBuffer(ctx: BaseAudioContext, durationSec: number, pink = false): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.max(1, Math.ceil(sampleRate * durationSec));
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;

    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      if (!pink) {
        data[i] = white;
      } else {
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.969 * b2 + white * 0.153852;
        b3 = 0.8665 * b3 + white * 0.3104856;
        b4 = 0.55 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.016898;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.14;
        b6 = white * 0.115926;
      }
    }
  }

  return buffer;
}

function createSoftClipCurve(amount = 24): Float32Array<ArrayBuffer> {
  const samples = 256;
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = Math.tanh(x * amount) / Math.tanh(amount);
  }
  return curve;
}

/**
 * Renders a cinema-grade procedural Foley sound effect directly inside an OfflineAudioContext
 * (zero network latency, 100% deterministic sync for both live monitor and hardware MP4 export).
 */
async function synthesizeFoleyBuffer(
  category: SfxCategory,
  durationSec: number,
  sampleRate = 48000
): Promise<AudioBuffer> {
  const safeDur = Math.max(0.35, Math.min(3.0, durationSec));
  const ctx = new OfflineAudioContext(2, Math.ceil(safeDur * sampleRate), sampleRate);

  const outGain = ctx.createGain();
  outGain.gain.setValueAtTime(0.9, 0);
  outGain.gain.setValueAtTime(0.9, Math.max(0.05, safeDur - 0.04));
  outGain.gain.linearRampToValueAtTime(0.0001, safeDur);
  outGain.connect(ctx.destination);

  switch (category) {
    case 'explosion': {
      // Sub-bass shockwave pitch drop
      const sub = ctx.createOscillator();
      const subGain = ctx.createGain();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(125, 0);
      sub.frequency.exponentialRampToValueAtTime(26, safeDur * 0.72);
      subGain.gain.setValueAtTime(0.001, 0);
      subGain.gain.linearRampToValueAtTime(0.95, 0.015);
      subGain.gain.exponentialRampToValueAtTime(0.001, safeDur * 0.85);
      sub.connect(subGain);
      subGain.connect(outGain);
      sub.start(0);
      sub.stop(safeDur);

      // Filtered explosive debris roar
      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, safeDur, true);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(2400, 0);
      lp.frequency.exponentialRampToValueAtTime(160, safeDur);
      lp.Q.value = 1.4;

      const shaper = ctx.createWaveShaper();
      shaper.curve = createSoftClipCurve(3.5);

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.001, 0);
      nGain.gain.linearRampToValueAtTime(0.95, 0.01);
      nGain.gain.exponentialRampToValueAtTime(0.001, safeDur);

      noise.connect(lp);
      lp.connect(shaper);
      shaper.connect(nGain);
      nGain.connect(outGain);
      noise.start(0);
      break;
    }

    case 'punch': {
      // Heavy chest-thump body transient
      const body = ctx.createOscillator();
      const bodyGain = ctx.createGain();
      body.type = 'triangle';
      body.frequency.setValueAtTime(185, 0);
      body.frequency.exponentialRampToValueAtTime(38, 0.16);
      bodyGain.gain.setValueAtTime(0.001, 0);
      bodyGain.gain.linearRampToValueAtTime(1.0, 0.006);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, 0.24);
      body.connect(bodyGain);
      bodyGain.connect(outGain);
      body.start(0);
      body.stop(0.28);

      // Crisp slap impact crack
      const crack = ctx.createBufferSource();
      crack.buffer = createNoiseBuffer(ctx, 0.22, false);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1650, 0);
      bp.frequency.exponentialRampToValueAtTime(420, 0.14);
      bp.Q.value = 1.2;
      const cGain = ctx.createGain();
      cGain.gain.setValueAtTime(0.001, 0);
      cGain.gain.linearRampToValueAtTime(0.85, 0.004);
      cGain.gain.exponentialRampToValueAtTime(0.001, 0.16);
      crack.connect(bp);
      bp.connect(cGain);
      cGain.connect(outGain);
      crack.start(0);
      break;
    }

    case 'laser': {
      // Sci-fi downward harmonic sweep
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(2400, 0);
      osc1.frequency.exponentialRampToValueAtTime(210, safeDur * 0.85);
      osc2.frequency.setValueAtTime(3600, 0);
      osc2.frequency.exponentialRampToValueAtTime(315, safeDur * 0.85);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(2800, 0);
      bp.frequency.exponentialRampToValueAtTime(450, safeDur * 0.85);
      bp.Q.value = 3.2;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, 0);
      g.gain.linearRampToValueAtTime(0.65, 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, safeDur);

      osc1.connect(bp);
      osc2.connect(bp);
      bp.connect(g);
      g.connect(outGain);
      osc1.start(0);
      osc2.start(0);
      osc1.stop(safeDur);
      osc2.stop(safeDur);
      break;
    }

    case 'whoosh': {
      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, safeDur, true);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(220, 0);
      bp.frequency.exponentialRampToValueAtTime(2300, safeDur * 0.44);
      bp.frequency.exponentialRampToValueAtTime(280, safeDur);
      bp.Q.value = 2.0;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, 0);
      g.gain.linearRampToValueAtTime(0.85, safeDur * 0.42);
      g.gain.exponentialRampToValueAtTime(0.001, safeDur);

      noise.connect(bp);
      bp.connect(g);
      g.connect(outGain);
      noise.start(0);
      break;
    }

    case 'slash': {
      // Metallic steel blade shimmer + razor air cut
      const freqs = [2450, 3680, 5120];
      freqs.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, 0);
        osc.frequency.exponentialRampToValueAtTime(f * 0.72, safeDur * 0.8);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, 0);
        g.gain.linearRampToValueAtTime(0.24 / (idx + 1), 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, safeDur * 0.78);
        osc.connect(g);
        g.connect(outGain);
        osc.start(0);
        osc.stop(safeDur);
      });

      const slice = ctx.createBufferSource();
      slice.buffer = createNoiseBuffer(ctx, safeDur, false);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(3400, 0);
      hp.frequency.exponentialRampToValueAtTime(1400, safeDur * 0.45);
      const sGain = ctx.createGain();
      sGain.gain.setValueAtTime(0.001, 0);
      sGain.gain.linearRampToValueAtTime(0.65, 0.02);
      sGain.gain.exponentialRampToValueAtTime(0.001, safeDur * 0.5);
      slice.connect(hp);
      hp.connect(sGain);
      sGain.connect(outGain);
      slice.start(0);
      break;
    }

    case 'gunshot': {
      const blast = ctx.createBufferSource();
      blast.buffer = createNoiseBuffer(ctx, safeDur, false);
      const bp = ctx.createBiquadFilter();
      bp.type = 'lowpass';
      bp.frequency.setValueAtTime(5200, 0);
      bp.frequency.exponentialRampToValueAtTime(340, safeDur);

      const shaper = ctx.createWaveShaper();
      shaper.curve = createSoftClipCurve(6.0);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, 0);
      g.gain.linearRampToValueAtTime(1.0, 0.003);
      g.gain.exponentialRampToValueAtTime(0.18, 0.07);
      g.gain.exponentialRampToValueAtTime(0.001, safeDur);

      blast.connect(bp);
      bp.connect(shaper);
      shaper.connect(g);
      g.connect(outGain);
      blast.start(0);

      const punch = ctx.createOscillator();
      const pGain = ctx.createGain();
      punch.frequency.setValueAtTime(220, 0);
      punch.frequency.exponentialRampToValueAtTime(48, 0.08);
      pGain.gain.setValueAtTime(0.8, 0);
      pGain.gain.exponentialRampToValueAtTime(0.001, 0.11);
      punch.connect(pGain);
      pGain.connect(outGain);
      punch.start(0);
      punch.stop(0.13);
      break;
    }

    case 'thunder': {
      const noise = ctx.createBufferSource();
      noise.buffer = createNoiseBuffer(ctx, safeDur, true);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1600, 0);
      lp.frequency.exponentialRampToValueAtTime(110, safeDur);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, 0);
      g.gain.linearRampToValueAtTime(0.95, 0.02);
      g.gain.linearRampToValueAtTime(0.38, 0.22);
      g.gain.linearRampToValueAtTime(0.72, 0.36);
      g.gain.exponentialRampToValueAtTime(0.001, safeDur);

      noise.connect(lp);
      lp.connect(g);
      g.connect(outGain);
      noise.start(0);
      break;
    }

    case 'shatter': {
      // Initial crunch
      const crunch = ctx.createBufferSource();
      crunch.buffer = createNoiseBuffer(ctx, 0.24, false);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 2600;
      const cGain = ctx.createGain();
      cGain.gain.setValueAtTime(0.65, 0);
      cGain.gain.exponentialRampToValueAtTime(0.001, 0.2);
      crunch.connect(hp);
      hp.connect(cGain);
      cGain.connect(outGain);
      crunch.start(0);

      // Cascading crystalline glass shards
      const shardTimes = [0.02, 0.06, 0.11, 0.16, 0.23, 0.31, 0.42, 0.55, 0.68];
      shardTimes.forEach((t, i) => {
        if (t >= safeDur - 0.06) return;
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        const baseFreq = 2600 + ((i * 877) % 4400);
        osc.frequency.setValueAtTime(baseFreq, t);
        osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.92, t + 0.18);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(0.26 * (1 - i * 0.07), t + 0.005);
        g.gain.exponentialRampToValueAtTime(0.001, Math.min(safeDur, t + 0.22));
        osc.connect(g);
        g.connect(outGain);
        osc.start(t);
        osc.stop(Math.min(safeDur, t + 0.24));
      });
      break;
    }

    case 'footsteps': {
      const steps = [0.04, 0.36, 0.68, 0.96];
      steps.forEach((t) => {
        if (t >= safeDur - 0.08) return;
        const noise = ctx.createBufferSource();
        noise.buffer = createNoiseBuffer(ctx, 0.12, true);
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 460;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(0.75, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
        noise.connect(lp);
        lp.connect(g);
        g.connect(outGain);
        noise.start(t);
      });
      break;
    }

    case 'power_up': {
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc2.type = 'triangle';
      osc1.frequency.setValueAtTime(140, 0);
      osc1.frequency.exponentialRampToValueAtTime(880, safeDur * 0.88);
      osc2.frequency.setValueAtTime(210, 0);
      osc2.frequency.exponentialRampToValueAtTime(1320, safeDur * 0.88);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(360, 0);
      lp.frequency.exponentialRampToValueAtTime(4200, safeDur * 0.88);
      lp.Q.value = 3.5;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, 0);
      g.gain.linearRampToValueAtTime(0.52, safeDur * 0.78);
      g.gain.exponentialRampToValueAtTime(0.001, safeDur);

      osc1.connect(lp);
      osc2.connect(lp);
      lp.connect(g);
      g.connect(outGain);
      osc1.start(0);
      osc2.start(0);
      osc1.stop(safeDur);
      osc2.stop(safeDur);
      break;
    }

    case 'door_slam': {
      const thud = ctx.createOscillator();
      const tGain = ctx.createGain();
      thud.type = 'sine';
      thud.frequency.setValueAtTime(115, 0);
      thud.frequency.exponentialRampToValueAtTime(34, 0.24);
      tGain.gain.setValueAtTime(0.95, 0);
      tGain.gain.exponentialRampToValueAtTime(0.001, 0.34);
      thud.connect(tGain);
      tGain.connect(outGain);
      thud.start(0);
      thud.stop(0.36);

      const rattle = ctx.createBufferSource();
      rattle.buffer = createNoiseBuffer(ctx, 0.35, true);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 520;
      bp.Q.value = 1.6;
      const rGain = ctx.createGain();
      rGain.gain.setValueAtTime(0.8, 0);
      rGain.gain.exponentialRampToValueAtTime(0.001, 0.32);
      rattle.connect(bp);
      bp.connect(rGain);
      rGain.connect(outGain);
      rattle.start(0);
      break;
    }

    case 'heartbeat': {
      const beats = [0.05, 0.26, 0.78, 0.99];
      beats.forEach((t, idx) => {
        if (t >= safeDur - 0.1) return;
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(idx % 2 === 0 ? 78 : 66, t);
        osc.frequency.exponentialRampToValueAtTime(32, t + 0.14);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(idx % 2 === 0 ? 0.92 : 0.65, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.17);
        osc.connect(g);
        g.connect(outGain);
        osc.start(t);
        osc.stop(t + 0.19);
      });
      break;
    }
  }

  return ctx.startRendering();
}

/**
 * Deterministic instant cue detector used ONLY when the user toggles Foley SFX ON after
 * panels have already been analyzed (zero API latency / zero extra Gemini calls).
 */
export function inferFoleyCuesForPanel(panel: ComicPanel): SfxCue[] {
  const haystack = [
    panel.camera_focus_note || '',
    ...panel.dialogue_sequence.map((d) => d.text),
  ]
    .join(' ')
    .toLowerCase();

  const rules: Array<{ regex: RegExp; category: SfxCategory; label: string; trigger: SfxTriggerTiming }> = [
    {
      regex: /\b(boom|kaboom|krakoom|explod|blast|detonat|eruption|fireball)\b/,
      category: 'explosion',
      label: 'Explosion',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(punch|pow|wham|smack|slam|hit|strike|kick|impact|brawl|knockout)\b/,
      category: 'punch',
      label: 'Impact Punch',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(laser|zap|pew|beam|plasma|energy bolt|blaster|photon)\b/,
      category: 'laser',
      label: 'Laser Blast',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(slash|slice|shing|katana|sword|blade|cut|claw)\b/,
      category: 'slash',
      label: 'Blade Slash',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(bang|gunshot|shot|rifle|pistol|trigger|bullet|blam)\b/,
      category: 'gunshot',
      label: 'Gunshot',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(thunder|lightning|storm|krak|rumble)\b/,
      category: 'thunder',
      label: 'Thunder Clap',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(shatter|crash|glass|smash|break|splinter)\b/,
      category: 'shatter',
      label: 'Glass Shatter',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(whoosh|swoosh|leap|dash|fly|zoom|dodge|sprint|speed)\b/,
      category: 'whoosh',
      label: 'Fast Whoosh',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(power|charge|glow|aura|transform|awaken|surge)\b/,
      category: 'power_up',
      label: 'Energy Surge',
      trigger: 'mid_beat',
    },
    {
      regex: /\b(door|gate|hatch|slam|shut|lock)\b/,
      category: 'door_slam',
      label: 'Heavy Slam',
      trigger: 'panel_enter',
    },
    {
      regex: /\b(step|walk|alley|corridor|approach|stalk|footstep)\b/,
      category: 'footsteps',
      label: 'Footsteps',
      trigger: 'mid_beat',
    },
  ];

  const cues: SfxCue[] = [];
  for (const rule of rules) {
    if (rule.regex.test(haystack)) {
      const preset = SFX_PRESET_MAP[rule.category];
      cues.push({
        id: `sfx_${panel.id}_${rule.category}_${Date.now().toString(36)}`,
        category: rule.category,
        label: rule.label,
        trigger: rule.trigger,
        intensity: 0.78,
        durationSec: preset.defaultDurationSec,
      });
      if (cues.length >= 2) break;
    }
  }

  // Action punch camera beats without explicit text still deserve a kinetic impact or whoosh
  if (cues.length === 0 && panel.camera_motion_hint === 'action_punch') {
    const preset = SFX_PRESET_MAP.punch;
    cues.push({
      id: `sfx_${panel.id}_punch_${Date.now().toString(36)}`,
      category: 'punch',
      label: 'Action Impact',
      trigger: 'panel_enter',
      intensity: 0.72,
      durationSec: preset.defaultDurationSec,
    });
  }

  return cues;
}

class FoleySynthEngine {
  private bufferCache = new Map<string, AudioBuffer>();
  private peaksCache = new Map<string, number[]>();
  private activeNodes = new Set<AudioBufferSourceNode>();
  private liveGeneration = 0;

  private cacheKey(category: SfxCategory, durationSec: number): string {
    return `${category}::${durationSec.toFixed(2)}`;
  }

  public async getBuffer(category: SfxCategory, durationSec: number): Promise<AudioBuffer> {
    const key = this.cacheKey(category, durationSec);
    const existing = this.bufferCache.get(key);
    if (existing) return existing;

    const rendered = await synthesizeFoleyBuffer(category, durationSec, 48000);
    this.bufferCache.set(key, rendered);
    this.peaksCache.set(key, computeAudioPeaks(rendered, 14));
    return rendered;
  }

  public getCachedPeaks(category: SfxCategory, durationSec: number): number[] | null {
    const key = this.cacheKey(category, durationSec);
    return this.peaksCache.get(key) ?? null;
  }

  /**
   * Plays a Foley SFX cue immediately through the provided AudioContext & mastering bus.
   */
  public async playLiveCue(
    ctx: AudioContext,
    destination: AudioNode,
    cue: SfxCue
  ): Promise<void> {
    const gen = this.liveGeneration;
    const buffer = await this.getBuffer(cue.category, cue.durationSec);
    if (gen !== this.liveGeneration) return;

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const gain = ctx.createGain();
    // Balanced cinema Foley level (~0.42–0.65) so punches & explosions thrill without drowning dialogue
    const level = Math.max(0.18, Math.min(0.75, cue.intensity * 0.62));
    gain.gain.setValueAtTime(level, ctx.currentTime);

    src.connect(gain);
    gain.connect(destination);

    this.activeNodes.add(src);
    src.onended = () => {
      this.activeNodes.delete(src);
      try {
        src.disconnect();
        gain.disconnect();
      } catch {
        // ignore disconnect errors
      }
    };
    src.start(0);
  }

  public stopAllLive(): void {
    this.liveGeneration += 1;
    this.activeNodes.forEach((node) => {
      try {
        node.stop();
        node.disconnect();
      } catch {
        // ignore
      }
    });
    this.activeNodes.clear();
  }
}

export const foleyEngine = new FoleySynthEngine();
