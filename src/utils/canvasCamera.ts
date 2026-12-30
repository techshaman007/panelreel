/**
 * @fileoverview HTML5 Canvas camera choreography, transitions, grading, and caption renderer.
 *
 * Key invariants for agents:
 * - Portrait `9:16` subtitle safe-zone bottom padding is `210px` to clear mobile UI overlays.
 * - `wrapCanvasText` splits oversized single tokens by character width so text cannot overflow.
 * - Opening title card auto-scales multi-line titles and anchors the hairline rule above `startY`.
 * - Offscreen LRU caches are strictly bounded (`blurredBackdropLru`: 6, `gradedPageLookLru`: 4).
 *   Call {@link releaseCanvasCaches} when clearing projects or switching batch jobs.
 */
import type {
  AspectRatio,
  BoundingBox,
  CameraMotionHint,
  CinemaLookPreset,
  ComicPage,
  DirectorStyle,
  FocalPoint,
  FramingMode,
  TransitionSpeed,
  TransitionStyle,
} from '../types/comic';

export interface CameraPose {
  cx: number; // image-space center X (pixels)
  cy: number; // image-space center Y (pixels)
  scale: number; // pixels on canvas per image pixel
  rotationDeg?: number; // Dutch tilt / cinematic horizon roll in degrees
  shakeX?: number; // damped impact camera shake X (canvas px)
  shakeY?: number; // damped impact camera shake Y (canvas px)
}

export interface SubtitleOverlay {
  speaker: string;
  speakerColor: string;
  text: string;
}

export interface DirectorPresetConfig {
  id: DirectorStyle;
  label: string;
  tagline: string;
  cinemaLook: CinemaLookPreset;
  framingMode: FramingMode;
  enableScopeBars: boolean;
  enableAnamorphicFlare: boolean;
  enableFilmGrain: boolean;
  defaultPageTransition: TransitionStyle;
}

export const DIRECTOR_STYLE_PRESETS: Record<DirectorStyle, DirectorPresetConfig> = {
  spielberg: {
    id: 'spielberg',
    label: 'Spielberg Epic',
    tagline: 'Eye push-ins · Warm amber optics · Emotional pacing',
    cinemaLook: 'spielberg_amber',
    framingMode: 'epic_fill',
    enableScopeBars: true,
    enableAnamorphicFlare: true,
    enableFilmGrain: true,
    defaultPageTransition: 'dip_black',
  },
  lucas: {
    id: 'lucas',
    label: 'Lucas Space Opera',
    tagline: '70mm contrast · Optical wipes · Blue anamorphic flare',
    cinemaLook: 'lucas_70mm',
    framingMode: 'epic_fill',
    enableScopeBars: true,
    enableAnamorphicFlare: true,
    enableFilmGrain: true,
    defaultPageTransition: 'lucas_wipe_right',
  },
  action: {
    id: 'action',
    label: 'Action Blockbuster',
    tagline: 'Whip cuts · Impact shake · Punchy kinetic framing',
    cinemaLook: 'vivid_comic',
    framingMode: 'epic_fill',
    enableScopeBars: false,
    enableAnamorphicFlare: true,
    enableFilmGrain: false,
    defaultPageTransition: 'whip_pan',
  },
  classic: {
    id: 'classic',
    label: 'Classic Graphic Novel',
    tagline: 'Full panel fit · Faithful ink · Clean dissolves',
    cinemaLook: 'vivid_comic',
    framingMode: 'fit_panel',
    enableScopeBars: false,
    enableAnamorphicFlare: false,
    enableFilmGrain: false,
    defaultPageTransition: 'cross_dissolve',
  },
};

export const CINEMA_LOOK_OPTIONS: Array<{ value: CinemaLookPreset; label: string }> = [
  { value: 'spielberg_amber', label: 'Spielberg Amber & Teal' },
  { value: 'lucas_70mm', label: 'Lucas 70mm Epic' },
  { value: 'noir_silver', label: 'Neo-Noir Silver' },
  { value: 'vivid_comic', label: 'Vivid Comic Ink' },
  { value: 'raw', label: 'Raw Original Scan' },
];

export const TRANSITION_DURATIONS_MS: Record<TransitionSpeed, number> = {
  fast: 520,
  cinematic: 880,
  slow: 1260,
};

export function getCanvasDimensions(aspectRatio: AspectRatio): { width: number; height: number } {
  return aspectRatio === '16:9'
    ? { width: 1920, height: 1080 }
    : { width: 1080, height: 1920 };
}

export function easeInOutCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}

export function easeOutQuint(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - c, 5);
}

export function easeInOutQuint(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c < 0.5 ? 16 * c * c * c * c * c : 1 - Math.pow(-2 * c + 2, 5) / 2;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function interpolatePose(from: CameraPose, to: CameraPose, rawT: number): CameraPose {
  const t = easeInOutCubic(rawT);
  const logScale = lerp(
    Math.log(Math.max(0.001, from.scale)),
    Math.log(Math.max(0.001, to.scale)),
    t
  );
  return {
    cx: lerp(from.cx, to.cx, t),
    cy: lerp(from.cy, to.cy, t),
    scale: Math.exp(logScale),
    rotationDeg: lerp(from.rotationDeg ?? 0, to.rotationDeg ?? 0, t),
    shakeX: 0,
    shakeY: 0,
  };
}

/**
 * Estimates total rendered video duration in seconds from real panel transitions,
 * word-count spoken delivery (~2.6 words/sec), silent action beats, and inter-line pauses.
 */
export function estimateMotionComicDurationSec(
  pages: ComicPage[],
  transitionSpeed: TransitionSpeed
): number {
  const transSec = TRANSITION_DURATIONS_MS[transitionSpeed] / 1000;
  let totalSec = 0;

  for (const page of pages) {
    if (page.panels.length === 0) continue;
    page.panels.forEach((panel, idx) => {
      totalSec += idx === 0 ? transSec * 1.15 : transSec;
      if (panel.dialogue_sequence.length === 0) {
        totalSec += Math.max(0.8, panel.holdDurationSec ?? 2.2);
      } else {
        for (const line of panel.dialogue_sequence) {
          const words = line.text.trim().split(/\s+/).filter(Boolean).length;
          const spokenSec = Math.max(1.15, words / 2.6);
          totalSec += spokenSec + 0.2;
        }
      }
    });
  }

  return totalSec > 0 ? Math.round(totalSec + 0.7) : 0;
}

/**
 * Resolves the pixel-space focal point (character eyes/face or dramatic centerpiece) inside a panel.
 * Falls back to cinematic Rule-of-Thirds upper center when legacy panels lack AI focal coords.
 */
export function resolvePanelFocalPixel(
  imgWidth: number,
  imgHeight: number,
  box: BoundingBox,
  focalPoint?: FocalPoint
): { x: number; y: number } {
  const [ymin, xmin, ymax, xmax] = box;
  const pxX1 = (xmin / 1000) * imgWidth;
  const pxY1 = (ymin / 1000) * imgHeight;
  const pxX2 = (xmax / 1000) * imgWidth;
  const pxY2 = (ymax / 1000) * imgHeight;

  if (focalPoint && Number.isFinite(focalPoint[0]) && Number.isFinite(focalPoint[1])) {
    const fx = (focalPoint[1] / 1000) * imgWidth;
    const fy = (focalPoint[0] / 1000) * imgHeight;
    return {
      x: Math.max(pxX1 + 6, Math.min(pxX2 - 6, fx)),
      y: Math.max(pxY1 + 6, Math.min(pxY2 - 6, fy)),
    };
  }

  // Rule-of-thirds upper-center heuristic (where comic character eyes naturally sit)
  return {
    x: (pxX1 + pxX2) * 0.5,
    y: pxY1 + (pxY2 - pxY1) * 0.36,
  };
}

/**
 * Computes an aspect-aware framing pose for BOTH 16:9 Horizontal Widescreen AND 9:16 Vertical Cinema.
 * - 'fit_panel': cleanly shows the full comic panel inside the frame.
 * - 'epic_fill': intelligently fills the screen on aspect-ratio mismatches (e.g. wide panels in 9:16
 *   vertical or tall panels in 16:9 widescreen) anchored cleanly on the character's eyes/focal point!
 */
export function computePanelPose(
  imgWidth: number,
  imgHeight: number,
  box: BoundingBox,
  canvasWidth: number,
  canvasHeight: number,
  reserveSubtitleSpace: boolean,
  options?: {
    framingMode?: FramingMode;
    focalPoint?: FocalPoint;
    enableScopeBars?: boolean;
  }
): CameraPose {
  const [ymin, xmin, ymax, xmax] = box;
  const pxX1 = (xmin / 1000) * imgWidth;
  const pxY1 = (ymin / 1000) * imgHeight;
  const pxX2 = (xmax / 1000) * imgWidth;
  const pxY2 = (ymax / 1000) * imgHeight;

  const boxW = Math.max(20, pxX2 - pxX1);
  const boxH = Math.max(20, pxY2 - pxY1);

  const isPortrait = canvasHeight > canvasWidth;
  const scopeBarPx = !isPortrait && options?.enableScopeBars ? canvasHeight * 0.088 : 0;

  const horizontalMargin = canvasWidth * (options?.framingMode === 'epic_fill' ? 0.025 : 0.048);
  const topMargin = Math.max(canvasHeight * 0.035, scopeBarPx + 14);
  const bottomMargin = Math.max(
    reserveSubtitleSpace ? canvasHeight * (isPortrait ? 0.145 : 0.14) : canvasHeight * 0.045,
    scopeBarPx + 14
  );

  const availW = Math.max(100, canvasWidth - horizontalMargin * 2);
  const availH = Math.max(100, canvasHeight - topMargin - bottomMargin);

  const fitScale = Math.min(availW / boxW, availH / boxH);
  const coverScale = Math.max(availW / boxW, availH / boxH);

  let scale = fitScale;
  const framingMode = options?.framingMode ?? 'epic_fill';
  if (framingMode === 'epic_fill') {
    const mismatchRatio = coverScale / Math.max(0.0001, fitScale);
    if (mismatchRatio > 1.12) {
      // Blend toward immersive cinema fill while capping magnification so faces & ink stay razor sharp
      const targetFill = fitScale * Math.min(isPortrait ? 1.56 : 1.42, 1 + (mismatchRatio - 1) * 0.52);
      scale = Math.min(coverScale * 0.96, targetFill);
    } else {
      scale = fitScale * 1.04;
    }
  }

  const verticalShiftCanvasPx = (bottomMargin - topMargin) * 0.34;
  let cx = (pxX1 + pxX2) / 2;
  let cy = (pxY1 + pxY2) / 2 + verticalShiftCanvasPx / scale;

  // In Epic Fill mode, bias camera gently toward character eyes/focal point while clamping inside panel bounds
  if (framingMode === 'epic_fill' && scale > fitScale * 1.04) {
    const focal = resolvePanelFocalPixel(imgWidth, imgHeight, box, options?.focalPoint);
    const halfViewW = (availW * 0.5) / scale;
    const halfViewH = (availH * 0.5) / scale;

    if (boxW > halfViewW * 2) {
      const minCx = pxX1 + halfViewW;
      const maxCx = pxX2 - halfViewW;
      const desiredCx = lerp(cx, focal.x, 0.72);
      cx = Math.max(minCx, Math.min(maxCx, desiredCx));
    }
    if (boxH > halfViewH * 2) {
      const minCy = pxY1 + halfViewH;
      const maxCy = pxY2 - halfViewH;
      const desiredCy = lerp(cy, focal.y + verticalShiftCanvasPx / scale, 0.72);
      cy = Math.max(minCy, Math.min(maxCy, desiredCy));
    }
  }

  return { cx, cy, scale, rotationDeg: 0, shakeX: 0, shakeY: 0 };
}

export interface ChoreographyContext {
  imgHeight?: number;
  holdDurationSec?: number;
  focalPoint?: FocalPoint;
  secondaryFocalPoint?: FocalPoint;
  activeSpeakerFacePoint?: FocalPoint;
  speakerTransitionProgress?: number; // 0..1 smooth glide onto current speaker's face
  dutchTiltDeg?: number;
  dramaticIntensity?: number;
  impactAgeSec?: number | null; // Time since latest impact/punch/SFX hit (0..0.55s)
  impactStrength?: number; // 0.3..1.0
  canvasWidth?: number;
  canvasHeight?: number;
}

/**
 * Deterministic damped harmonic impact shake (zero Math.random so live playback, scrub,
 * and offline 60fps MP4 encoding match frame-for-frame).
 */
function computeImpactShake(
  ageSec: number | null | undefined,
  strength = 0.85,
  canvasWidth = 1920
): { shakeX: number; shakeY: number; shakeRot: number } {
  if (ageSec === null || ageSec === undefined || ageSec < 0 || ageSec > 0.52) {
    return { shakeX: 0, shakeY: 0, shakeRot: 0 };
  }
  const decay = Math.exp(-ageSec * 7.8) * strength;
  const amp = (canvasWidth / 1920) * 18 * decay;
  const shakeX = Math.sin(ageSec * 68) * amp + Math.cos(ageSec * 41) * amp * 0.45;
  const shakeY = Math.cos(ageSec * 59) * amp * 0.8 + Math.sin(ageSec * 33) * amp * 0.35;
  const shakeRot = Math.sin(ageSec * 52) * 1.45 * decay;
  return { shakeX, shakeY, shakeRot };
}

/**
 * Computes blockbuster Spielberg/Lucas camera choreography during a panel hold:
 * - Eye/Face Spielberg dolly push-ins
 * - Multi-speaker face-to-face tracking within the same panel
 * - Dutch angle tension tilts
 * - Hero low-angle crane reveals
 * - Whip-pan focus shifts between primary & secondary subjects
 * - Action crash-zooms + deterministic damped spring impact shake
 */
export function applyChoreographedDrift(
  basePose: CameraPose,
  imgWidth: number,
  box: BoundingBox,
  elapsedSec: number,
  motionHint: CameraMotionHint,
  enabled: boolean,
  extra?: ChoreographyContext
): CameraPose {
  if (!enabled) return basePose;

  const imgHeight = extra?.imgHeight ?? imgWidth * 1.45;
  const holdDur = Math.max(1.8, extra?.holdDurationSec ?? 4.8);
  const progress = Math.max(0, Math.min(1, elapsedSec / holdDur));
  const eased = easeInOutCubic(progress);
  const intensity = Math.max(0.25, Math.min(1, extra?.dramaticIntensity ?? 0.68));

  const boxPxW = Math.max(40, ((box[3] - box[1]) / 1000) * imgWidth);
  const boxPxH = Math.max(40, ((box[2] - box[0]) / 1000) * imgHeight);
  const focal = resolvePanelFocalPixel(imgWidth, imgHeight, box, extra?.focalPoint);
  const secondary = extra?.secondaryFocalPoint
    ? resolvePanelFocalPixel(imgWidth, imgHeight, box, extra.secondaryFocalPoint)
    : null;

  // Organic cinema breathing handheld float (subtle, never nauseating)
  const microX =
    (Math.sin(elapsedSec * 0.78) * 0.6 + Math.sin(elapsedSec * 1.32) * 0.4) * (boxPxW * 0.0042);
  const microY =
    (Math.cos(elapsedSec * 0.64) * 0.65 + Math.cos(elapsedSec * 1.08) * 0.35) * (boxPxH * 0.0036);

  let cx = basePose.cx;
  let cy = basePose.cy;
  let scale = basePose.scale;
  let rotationDeg = extra?.dutchTiltDeg ?? 0;

  switch (motionHint) {
    case 'spielberg_dolly_eyes': {
      // Iconic Spielberg accelerating push straight into the character's eyes
      const pushEased = easeInOutCubic(Math.min(1, progress * 1.05));
      const zoomGain = 0.24 + intensity * 0.16; // 1.28x .. 1.40x push into the eyes!
      scale = basePose.scale * (1 + zoomGain * pushEased);
      cx = lerp(basePose.cx, focal.x, 0.78 * pushEased) + microX * 0.65;
      cy = lerp(basePose.cy, focal.y, 0.78 * pushEased) + microY * 0.65;
      rotationDeg += lerp(-0.6, 0.4, pushEased);
      break;
    }

    case 'dutch_angle_tension': {
      // Dramatic tilted horizon for villain reveals, danger, and psychological unease
      const baseTilt = extra?.dutchTiltDeg ?? -4.8;
      rotationDeg = lerp(baseTilt * 1.15, baseTilt * 0.55, eased);
      const zoomGain = 0.16 + intensity * 0.1;
      scale = basePose.scale * (1.07 + zoomGain * eased);
      cx = lerp(basePose.cx, focal.x, 0.55 * eased) + microX;
      cy = lerp(basePose.cy, focal.y, 0.55 * eased) + microY;
      break;
    }

    case 'hero_low_crane_up': {
      // Monumental Lucas/Spielberg crane sweep rising from lower panel up to the hero's face/skyline
      const lowY = Math.min(((box[2] / 1000) * imgHeight) - boxPxH * 0.18, focal.y + boxPxH * 0.18);
      const highY = Math.max(((box[0] / 1000) * imgHeight) + boxPxH * 0.16, focal.y - boxPxH * 0.04);
      cx = lerp(basePose.cx, focal.x, 0.52 * eased) + microX * 0.8;
      cy = lerp(lowY, highY, eased) + microY * 0.5;
      scale = basePose.scale * lerp(1.22, 1.04, eased);
      rotationDeg += lerp(1.2, 0, eased);
      break;
    }

    case 'wide_reveal': {
      // Starts tight on character/focal anchor and pulls grandly back to reveal the epic vista
      const startZoom = 1.26 + intensity * 0.12;
      scale = basePose.scale * lerp(startZoom, 1.0, eased);
      cx = lerp(focal.x, basePose.cx, Math.min(1, eased * 1.1)) + microX;
      cy = lerp(focal.y, basePose.cy, Math.min(1, eased * 1.1)) + microY;
      break;
    }

    case 'slow_pan_left': {
      const span = boxPxW * 0.085;
      const shiftX = lerp(span, -span, eased);
      cx = basePose.cx + shiftX;
      cy = lerp(basePose.cy, focal.y, 0.35) + microY;
      scale = basePose.scale * lerp(1.12, 1.16, eased);
      break;
    }

    case 'slow_pan_right': {
      const span = boxPxW * 0.085;
      const shiftX = lerp(-span, span, eased);
      cx = basePose.cx + shiftX;
      cy = lerp(basePose.cy, focal.y, 0.35) + microY;
      scale = basePose.scale * lerp(1.12, 1.16, eased);
      break;
    }

    case 'whip_pan_reveal': {
      // Holds on primary focal eyes, then executes a crisp S-curve whip to secondary focal subject
      const dest = secondary ?? {
        x: ((box[1] + box[3]) / 2000) * imgWidth + (focal.x > basePose.cx ? -boxPxW * 0.22 : boxPxW * 0.22),
        y: focal.y,
      };
      const whipWindow = Math.max(0, Math.min(1, (progress - 0.34) / 0.26));
      const whipT = easeInOutQuint(whipWindow);
      cx = lerp(focal.x, dest.x, whipT) + microX * 0.6;
      cy = lerp(focal.y, dest.y, whipT) + microY * 0.6;
      // Subtle punch-in on landing
      const midBlurZoom = Math.sin(whipWindow * Math.PI) * 0.06;
      scale = basePose.scale * (1.18 + midBlurZoom + progress * 0.06);
      break;
    }

    case 'vertigo_dolly_swell': {
      // Dramatic Spielberg/Hitchcock tension swell into the eyes with subtle hypnotic roll
      const swell = easeInOutCubic(progress);
      scale = basePose.scale * (1.02 + (0.28 + intensity * 0.1) * swell);
      cx = lerp(basePose.cx, focal.x, 0.82 * swell) + microX * 0.45;
      cy = lerp(basePose.cy, focal.y, 0.82 * swell) + microY * 0.45;
      rotationDeg += lerp(0, 2.8 * (intensity + 0.2), swell);
      break;
    }

    case 'action_punch': {
      // Explosive crash-zoom punch-in right on landing + aggressive kinetic surge
      const impactSnap =
        elapsedSec < 0.28
          ? lerp(1.3, 1.14, easeOutQuint(elapsedSec / 0.28))
          : 1.14 + progress * 0.1;
      scale = basePose.scale * impactSnap;
      cx = lerp(basePose.cx, focal.x, 0.55) + microX * 0.6;
      cy = lerp(basePose.cy, focal.y, 0.55) + microY * 0.6;
      rotationDeg += lerp(-2.2, 0.8, eased);
      break;
    }

    case 'dramatic_zoom_in':
    default: {
      const zoomGain = 0.16 + intensity * 0.1;
      scale = basePose.scale * (1 + zoomGain * eased);
      cx = lerp(basePose.cx, focal.x, 0.6 * eased) + microX;
      cy = lerp(basePose.cy, focal.y, 0.6 * eased) + microY;
      break;
    }
  }

  // Multi-speaker shot-reverse-shot face glide inside the same panel!
  if (extra?.activeSpeakerFacePoint) {
    const face = resolvePanelFocalPixel(imgWidth, imgHeight, box, extra.activeSpeakerFacePoint);
    const glide = easeInOutCubic(Math.max(0, Math.min(1, extra.speakerTransitionProgress ?? 1)));
    cx = lerp(cx, face.x, 0.56 * glide);
    cy = lerp(cy, face.y, 0.56 * glide);
    scale *= 1 + 0.065 * glide;
  }

  // Automatic camera shake on action_punch landings OR synchronized Foley SFX impacts
  const autoActionAge = motionHint === 'action_punch' && elapsedSec < 0.48 ? elapsedSec : null;
  const effectiveImpactAge =
    extra?.impactAgeSec !== undefined && extra?.impactAgeSec !== null
      ? extra.impactAgeSec
      : autoActionAge;
  const shake = computeImpactShake(
    effectiveImpactAge,
    extra?.impactStrength ?? (motionHint === 'action_punch' ? 0.92 : 0.78),
    extra?.canvasWidth ?? 1920
  );

  return {
    cx,
    cy,
    scale,
    rotationDeg: rotationDeg + shake.shakeRot,
    shakeX: shake.shakeX,
    shakeY: shake.shakeY,
  };
}

/**
 * Computes a full-page establishing pose (used before zooming into panel 1 of each page).
 */
export function computeFullPagePose(
  imgWidth: number,
  imgHeight: number,
  canvasWidth: number,
  canvasHeight: number
): CameraPose {
  const scale = Math.min((canvasWidth * 0.92) / imgWidth, (canvasHeight * 0.92) / imgHeight);
  return {
    cx: imgWidth / 2,
    cy: imgHeight / 2,
    scale,
    rotationDeg: 0,
    shakeX: 0,
    shakeY: 0,
  };
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  const splitLongToken = (token: string): string[] => {
    const parts: string[] = [];
    let chunk = '';
    for (const ch of token) {
      const next = chunk + ch;
      if (chunk && ctx.measureText(next).width > maxWidth) {
        parts.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    if (chunk) parts.push(chunk);
    return parts;
  };

  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth) {
      current = test;
    } else {
      if (current) lines.push(current);
      if (ctx.measureText(word).width > maxWidth) {
        const pieces = splitLongToken(word);
        lines.push(...pieces.slice(0, -1));
        current = pieces[pieces.length - 1] || '';
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

export interface TransitionEffectConfig {
  style: TransitionStyle;
  progress: number; // 0..1
  outgoingImage?: HTMLImageElement;
  outgoingPose?: CameraPose;
  outgoingBox?: BoundingBox;
}

export interface RenderFrameOptions {
  ctx: CanvasRenderingContext2D;
  canvasWidth: number;
  canvasHeight: number;
  image: HTMLImageElement;
  pose: CameraPose;
  activeBox: BoundingBox;
  focalPoint?: FocalPoint;
  dimSurroundings?: boolean;
  cinemaGrade?: boolean;
  cinemaLook?: CinemaLookPreset;
  enableScopeBars?: boolean;
  enableAnamorphicFlare?: boolean;
  enableFilmGrain?: boolean;
  timeSec?: number;
  fadeAlpha?: number;
  subtitle?: SubtitleOverlay | null;
  subtitleAlpha?: number;
  outgoingLayer?: {
    image: HTMLImageElement;
    pose: CameraPose;
    activeBox: BoundingBox;
    alpha: number;
  } | null;
  transitionEffect?: TransitionEffectConfig | null;
}

const MAX_BLUR_CACHE_ENTRIES = 6;
const MAX_GRADED_CACHE_ENTRIES = 4;
const MAX_GRADED_CANVAS_SIDE = 1920;

const blurredBackdropLru = new Map<string, HTMLCanvasElement>();
const gradedPageLookLru = new Map<string, HTMLCanvasElement>();
let cachedFilmGrainTile: HTMLCanvasElement | null = null;

function disposeOffscreenCanvas(canvas: HTMLCanvasElement | undefined): void {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore
  }
}

/**
 * Releases all offscreen GPU color-grade and blurred backdrop canvases immediately.
 * Call after exports or project clear to keep Chromium VRAM flat across huge image folders.
 */
export function releaseCanvasCaches(): void {
  blurredBackdropLru.forEach((c) => disposeOffscreenCanvas(c));
  blurredBackdropLru.clear();
  gradedPageLookLru.forEach((c) => disposeOffscreenCanvas(c));
  gradedPageLookLru.clear();
}

function getImageCacheKey(image: HTMLImageElement): string {
  return `${image.currentSrc || image.src}::${image.naturalWidth}x${image.naturalHeight}`;
}

function getLookCssFilter(look: CinemaLookPreset): string {
  switch (look) {
    case 'spielberg_amber':
      return 'contrast(1.09) saturate(1.12) brightness(1.01) sepia(0.08)';
    case 'lucas_70mm':
      return 'contrast(1.14) saturate(1.18) brightness(1.02)';
    case 'noir_silver':
      return 'contrast(1.24) saturate(0.32) brightness(0.98)';
    case 'vivid_comic':
      return 'contrast(1.07) saturate(1.16) brightness(1.03)';
    case 'raw':
    default:
      return 'none';
  }
}

/**
 * Pre-renders a compact 240px blurred ambient version of a comic page inside a bounded LRU cache.
 */
function getCachedBlurredBackdrop(image: HTMLImageElement): HTMLCanvasElement | null {
  const key = getImageCacheKey(image);
  const existing = blurredBackdropLru.get(key);
  if (existing) {
    // Refresh LRU order
    blurredBackdropLru.delete(key);
    blurredBackdropLru.set(key, existing);
    return existing;
  }

  const imgW = image.naturalWidth;
  const imgH = image.naturalHeight;
  if (!imgW || !imgH || typeof document === 'undefined') return null;

  const maxSide = 240;
  const scale = Math.min(1, maxSide / Math.max(imgW, imgH));
  const w = Math.max(32, Math.round(imgW * scale));
  const h = Math.max(32, Math.round(imgH * scale));

  const offscreen = document.createElement('canvas');
  offscreen.width = w;
  offscreen.height = h;
  const octx = offscreen.getContext('2d');
  if (!octx) {
    disposeOffscreenCanvas(offscreen);
    return null;
  }

  octx.filter = 'blur(12px) saturate(0.88) brightness(0.72)';
  octx.drawImage(image, -14, -14, w + 28, h + 28);
  octx.filter = 'none';

  if (blurredBackdropLru.size >= MAX_BLUR_CACHE_ENTRIES) {
    const oldestKey = blurredBackdropLru.keys().next().value;
    if (oldestKey !== undefined) {
      disposeOffscreenCanvas(blurredBackdropLru.get(oldestKey));
      blurredBackdropLru.delete(oldestKey);
    }
  }
  blurredBackdropLru.set(key, offscreen);
  return offscreen;
}

/**
 * Pre-applies the active Cinema Look color grade ONCE per comic page image into a bounded
 * GPU-safe offscreen canvas (capped at 1920px & max 4 active pages) with explicit VRAM disposal on eviction.
 */
function getCachedGradedPage(
  image: HTMLImageElement,
  look: CinemaLookPreset
): HTMLCanvasElement | null {
  if (look === 'raw') return null;
  const key = `${getImageCacheKey(image)}::${look}`;
  const existing = gradedPageLookLru.get(key);
  if (existing) {
    gradedPageLookLru.delete(key);
    gradedPageLookLru.set(key, existing);
    return existing;
  }

  const imgW = image.naturalWidth;
  const imgH = image.naturalHeight;
  if (!imgW || !imgH || typeof document === 'undefined') return null;

  const scale = Math.min(1, MAX_GRADED_CANVAS_SIDE / Math.max(imgW, imgH));
  const targetW = Math.max(32, Math.round(imgW * scale));
  const targetH = Math.max(32, Math.round(imgH * scale));

  const offscreen = document.createElement('canvas');
  offscreen.width = targetW;
  offscreen.height = targetH;
  const octx = offscreen.getContext('2d', { alpha: false });
  if (!octx) {
    disposeOffscreenCanvas(offscreen);
    return null;
  }

  octx.filter = getLookCssFilter(look);
  octx.drawImage(image, 0, 0, targetW, targetH);
  octx.filter = 'none';

  if (gradedPageLookLru.size >= MAX_GRADED_CACHE_ENTRIES) {
    const oldestKey = gradedPageLookLru.keys().next().value;
    if (oldestKey !== undefined) {
      disposeOffscreenCanvas(gradedPageLookLru.get(oldestKey));
      gradedPageLookLru.delete(oldestKey);
    }
  }
  gradedPageLookLru.set(key, offscreen);
  return offscreen;
}

/**
 * Generates a tiny deterministic 128x128 35mm monochrome film grain tile once per session.
 */
function getFilmGrainTile(): HTMLCanvasElement | null {
  if (cachedFilmGrainTile) return cachedFilmGrainTile;
  if (typeof document === 'undefined') return null;

  const size = 128;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const gctx = tile.getContext('2d');
  if (!gctx) return null;

  const imgData = gctx.createImageData(size, size);
  const data = imgData.data;
  let seed = 133791;
  for (let i = 0; i < data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = (seed >>> 24) & 255;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
  gctx.putImageData(imgData, 0, 0);
  cachedFilmGrainTile = tile;
  return tile;
}

function drawComicPageLayer(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  image: HTMLImageElement,
  pose: CameraPose,
  activeBox: BoundingBox,
  dimSurroundings: boolean,
  alpha: number,
  look: CinemaLookPreset,
  extraOffsetX = 0
): void {
  if (alpha <= 0.002) return;
  const imgW = image.naturalWidth;
  const imgH = image.naturalHeight;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(
    canvasWidth / 2 + (pose.shakeX ?? 0) + extraOffsetX,
    canvasHeight / 2 + (pose.shakeY ?? 0)
  );
  if (pose.rotationDeg && Math.abs(pose.rotationDeg) > 0.01) {
    ctx.rotate((pose.rotationDeg * Math.PI) / 180);
  }
  ctx.scale(pose.scale, pose.scale);
  ctx.translate(-pose.cx, -pose.cy);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const source: CanvasImageSource = look !== 'raw' ? (getCachedGradedPage(image, look) ?? image) : image;
  ctx.drawImage(source, 0, 0, imgW, imgH);

  if (dimSurroundings) {
    const [ymin, xmin, ymax, xmax] = activeBox;
    const bx = (xmin / 1000) * imgW;
    const by = (ymin / 1000) * imgH;
    const bw = ((xmax - xmin) / 1000) * imgW;
    const bh = ((ymax - ymin) / 1000) * imgH;

    ctx.save();
    ctx.fillStyle = 'rgba(5, 6, 9, 0.8)';
    ctx.beginPath();
    ctx.rect(-imgW * 2, -imgH * 2, imgW * 5, imgH * 5);
    ctx.rect(bx, by, bw, bh);
    ctx.fill('evenodd');

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = Math.max(1.4, 2.0 / pose.scale);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Maps an image-space focal point into screen-space canvas coordinates for focal-centered
 * Spielberg lighting, iris reveals, and optical depth vignette.
 */
function projectFocalToCanvas(
  imgWidth: number,
  imgHeight: number,
  box: BoundingBox,
  pose: CameraPose,
  canvasWidth: number,
  canvasHeight: number,
  focalPoint?: FocalPoint
): { x: number; y: number } {
  const fp = resolvePanelFocalPixel(imgWidth, imgHeight, box, focalPoint);
  const dx = (fp.x - pose.cx) * pose.scale;
  const dy = (fp.y - pose.cy) * pose.scale;
  const rad = ((pose.rotationDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return {
    x: Math.max(canvasWidth * 0.1, Math.min(canvasWidth * 0.9, canvasWidth * 0.5 + rx)),
    y: Math.max(canvasHeight * 0.1, Math.min(canvasHeight * 0.9, canvasHeight * 0.5 + ry)),
  };
}

/**
 * Renders subtle Spielberg/Lucas anamorphic lens flare + volumetric key light + 35mm grain.
 */
function drawBlockbusterOptics({
  ctx,
  canvasWidth,
  canvasHeight,
  look,
  focalScreen,
  enableAnamorphicFlare,
  enableFilmGrain,
  timeSec,
}: {
  ctx: CanvasRenderingContext2D;
  canvasWidth: number;
  canvasHeight: number;
  look: CinemaLookPreset;
  focalScreen: { x: number; y: number };
  enableAnamorphicFlare: boolean;
  enableFilmGrain: boolean;
  timeSec: number;
}): void {
  // 1. Color-grade atmospheric tint & focal rim sheen
  if (look === 'spielberg_amber') {
    const keyLight = ctx.createRadialGradient(
      focalScreen.x,
      focalScreen.y * 0.82,
      0,
      focalScreen.x,
      focalScreen.y,
      Math.max(canvasWidth, canvasHeight) * 0.72
    );
    keyLight.addColorStop(0, 'rgba(255, 214, 152, 0.085)');
    keyLight.addColorStop(0.55, 'rgba(18, 34, 48, 0.04)');
    keyLight.addColorStop(1, 'rgba(8, 22, 34, 0.16)');
    ctx.fillStyle = keyLight;
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  } else if (look === 'lucas_70mm') {
    const keyLight = ctx.createRadialGradient(
      focalScreen.x,
      focalScreen.y * 0.78,
      0,
      canvasWidth * 0.5,
      canvasHeight * 0.5,
      Math.max(canvasWidth, canvasHeight) * 0.72
    );
    keyLight.addColorStop(0, 'rgba(195, 225, 255, 0.07)');
    keyLight.addColorStop(0.6, 'rgba(255, 218, 165, 0.03)');
    keyLight.addColorStop(1, 'rgba(6, 10, 22, 0.18)');
    ctx.fillStyle = keyLight;
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  } else if (look === 'noir_silver') {
    const noirLight = ctx.createRadialGradient(
      focalScreen.x,
      focalScreen.y,
      0,
      focalScreen.x,
      focalScreen.y,
      Math.max(canvasWidth, canvasHeight) * 0.62
    );
    noirLight.addColorStop(0, 'rgba(235, 240, 248, 0.06)');
    noirLight.addColorStop(1, 'rgba(2, 3, 6, 0.28)');
    ctx.fillStyle = noirLight;
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  } else if (look === 'vivid_comic') {
    const sheen = ctx.createRadialGradient(
      focalScreen.x,
      focalScreen.y * 0.85,
      0,
      canvasWidth * 0.5,
      canvasHeight * 0.5,
      Math.max(canvasWidth, canvasHeight) * 0.68
    );
    sheen.addColorStop(0, 'rgba(255, 240, 210, 0.045)');
    sheen.addColorStop(1, 'rgba(10, 14, 24, 0.08)');
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  }

  // 2. Subtle Spielberg/Lucas Horizontal Anamorphic Optical Streak
  if (enableAnamorphicFlare) {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    const flareY = Math.max(
      canvasHeight * 0.14,
      Math.min(canvasHeight * 0.42, focalScreen.y * 0.62 + Math.sin(timeSec * 0.7) * 18)
    );
    const flareX = canvasWidth * (0.28 + 0.44 * (0.5 + 0.5 * Math.sin(timeSec * 0.38)));
    const isBlueStreak = look === 'lucas_70mm' || look === 'noir_silver';
    const streakColor = isBlueStreak ? '120, 195, 255' : '255, 206, 132';

    const streakGrad = ctx.createLinearGradient(0, flareY, canvasWidth, flareY);
    streakGrad.addColorStop(0, `rgba(${streakColor}, 0)`);
    streakGrad.addColorStop(Math.max(0.05, flareX / canvasWidth - 0.22), `rgba(${streakColor}, 0.03)`);
    streakGrad.addColorStop(Math.max(0.1, Math.min(0.9, flareX / canvasWidth)), `rgba(${streakColor}, 0.14)`);
    streakGrad.addColorStop(Math.min(0.95, flareX / canvasWidth + 0.22), `rgba(${streakColor}, 0.03)`);
    streakGrad.addColorStop(1, `rgba(${streakColor}, 0)`);

    ctx.fillStyle = streakGrad;
    ctx.fillRect(0, flareY - 2.5, canvasWidth, 5);

    const halo = ctx.createRadialGradient(
      flareX,
      flareY,
      0,
      flareX,
      flareY,
      canvasWidth * 0.14
    );
    halo.addColorStop(0, `rgba(${streakColor}, 0.11)`);
    halo.addColorStop(0.45, `rgba(${streakColor}, 0.03)`);
    halo.addColorStop(1, `rgba(${streakColor}, 0)`);
    ctx.fillStyle = halo;
    ctx.fillRect(flareX - canvasWidth * 0.15, flareY - canvasWidth * 0.15, canvasWidth * 0.3, canvasWidth * 0.3);
    ctx.restore();
  }

  // 3. Focal-centered theatrical edge depth-of-field vignette
  const vig = ctx.createRadialGradient(
    lerp(canvasWidth * 0.5, focalScreen.x, 0.38),
    lerp(canvasHeight * 0.5, focalScreen.y, 0.38),
    Math.min(canvasWidth, canvasHeight) * 0.32,
    canvasWidth * 0.5,
    canvasHeight * 0.5,
    Math.max(canvasWidth, canvasHeight) * 0.76
  );
  vig.addColorStop(0, 'rgba(0, 0, 0, 0)');
  vig.addColorStop(1, look === 'raw' ? 'rgba(0, 0, 0, 0.26)' : 'rgba(0, 0, 0, 0.46)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // 4. Ultra-fast cached 35mm film grain overlay
  if (enableFilmGrain) {
    const tile = getFilmGrainTile();
    if (tile) {
      ctx.save();
      ctx.globalAlpha = 0.032;
      ctx.globalCompositeOperation = 'overlay';
      const frameIndex = Math.floor(timeSec * 24);
      const ox = -((frameIndex * 37) % 128);
      const oy = -((frameIndex * 61) % 128);
      const pattern = ctx.createPattern(tile, 'repeat');
      if (pattern) {
        ctx.translate(ox, oy);
        ctx.fillStyle = pattern;
        ctx.fillRect(-ox, -oy, canvasWidth, canvasHeight);
      }
      ctx.restore();
    }
  }
}

/**
 * Renders 2.39:1 Panavision anamorphic letterbox matte bars in 16:9 widescreen mode.
 * Automatically skipped in 9:16 vertical mode so mobile reels remain full-bleed.
 */
function drawAnamorphicScopeBars(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  openProgress = 1
): void {
  if (canvasHeight >= canvasWidth) return; // Keep 9:16 vertical full-bleed!
  const targetBarH = Math.round(canvasHeight * 0.082);
  const barH = Math.round(targetBarH * Math.max(0, Math.min(1, openProgress)));
  if (barH <= 0) return;

  ctx.save();
  ctx.fillStyle = '#040406';
  ctx.fillRect(0, 0, canvasWidth, barH);
  ctx.fillRect(0, canvasHeight - barH, canvasWidth, barH);

  // Hairline matte edge catch
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fillRect(0, barH, canvasWidth, 1);
  ctx.fillRect(0, canvasHeight - barH - 1, canvasWidth, 1);
  ctx.restore();
}

/**
 * Renders a single high-resolution Spielberg/Lucas motion-comic frame onto the HTML5 <canvas>,
 * supporting Lucas optical wipes, iris reveals, whip cuts, dip-to-black, focal eye lighting,
 * anamorphic lens flare, 2.39:1 scope bars, 35mm film grain, and editorial subtitles.
 */
export function renderMotionComicFrame({
  ctx,
  canvasWidth,
  canvasHeight,
  image,
  pose,
  activeBox,
  focalPoint,
  dimSurroundings = true,
  cinemaGrade = true,
  cinemaLook,
  enableScopeBars = false,
  enableAnamorphicFlare = false,
  enableFilmGrain = false,
  timeSec = 0,
  fadeAlpha = 1,
  subtitle = null,
  subtitleAlpha = 1,
  outgoingLayer = null,
  transitionEffect = null,
}: RenderFrameOptions): void {
  const effectiveLook: CinemaLookPreset = cinemaLook
    ? cinemaLook
    : cinemaGrade
      ? 'spielberg_amber'
      : 'raw';

  ctx.save();

  // 1. Deep obsidian cinema darkroom base
  ctx.fillStyle = '#06070A';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  const imgW = image.naturalWidth;
  const imgH = image.naturalHeight;

  // 2. Ambient soft-focus artwork bleed using cached offscreen blur
  ctx.save();
  ctx.globalAlpha = 0.24 * fadeAlpha;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  const bgScale = Math.max(canvasWidth / imgW, canvasHeight / imgH) * 1.12;
  const bgW = imgW * bgScale;
  const bgH = imgH * bgScale;
  const cachedBlur = getCachedBlurredBackdrop(image);
  if (cachedBlur) {
    ctx.drawImage(cachedBlur, (canvasWidth - bgW) / 2, (canvasHeight - bgH) / 2, bgW, bgH);
  } else {
    ctx.filter = 'blur(42px) saturate(0.85) brightness(0.75)';
    ctx.drawImage(image, (canvasWidth - bgW) / 2, (canvasHeight - bgH) / 2, bgW, bgH);
  }
  ctx.restore();

  const focalScreen = projectFocalToCanvas(
    imgW,
    imgH,
    activeBox,
    pose,
    canvasWidth,
    canvasHeight,
    focalPoint
  );

  // 3. Scene Layers + Lucas / Spielberg Optical Transitions
  const txStyle = transitionEffect?.style;
  const txP = transitionEffect ? Math.max(0, Math.min(1, transitionEffect.progress)) : 1;
  const hasOutgoing = Boolean(transitionEffect?.outgoingImage && transitionEffect?.outgoingPose && transitionEffect?.outgoingBox);

  if (
    transitionEffect &&
    hasOutgoing &&
    (txStyle === 'lucas_wipe_right' || txStyle === 'lucas_wipe_left') &&
    txP < 0.999
  ) {
    // Draw outgoing scene first
    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      transitionEffect.outgoingImage!,
      transitionEffect.outgoingPose!,
      transitionEffect.outgoingBox!,
      dimSurroundings,
      1,
      effectiveLook
    );

    // Classic George Lucas diagonal optical wipe clipping mask!
    const wipeT = easeInOutCubic(txP);
    const slant = canvasWidth * 0.08;
    const edgeX =
      txStyle === 'lucas_wipe_right'
        ? lerp(-slant, canvasWidth + slant, wipeT)
        : lerp(canvasWidth + slant, -slant, wipeT);

    ctx.save();
    ctx.beginPath();
    if (txStyle === 'lucas_wipe_right') {
      ctx.moveTo(0, 0);
      ctx.lineTo(edgeX + slant * 0.5, 0);
      ctx.lineTo(edgeX - slant * 0.5, canvasHeight);
      ctx.lineTo(0, canvasHeight);
    } else {
      ctx.moveTo(canvasWidth, 0);
      ctx.lineTo(edgeX + slant * 0.5, 0);
      ctx.lineTo(edgeX - slant * 0.5, canvasHeight);
      ctx.lineTo(canvasWidth, canvasHeight);
    }
    ctx.closePath();
    ctx.clip();

    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      image,
      pose,
      activeBox,
      dimSurroundings,
      1,
      effectiveLook
    );
    ctx.restore();

    // Soft feathered optical cinema wipe edge sheen
    ctx.save();
    const featherW = Math.max(36, canvasWidth * 0.04);
    const wipeGrad = ctx.createLinearGradient(edgeX - featherW, 0, edgeX + featherW, 0);
    wipeGrad.addColorStop(0, 'rgba(6, 7, 10, 0)');
    wipeGrad.addColorStop(0.5, 'rgba(217, 155, 67, 0.22)');
    wipeGrad.addColorStop(1, 'rgba(6, 7, 10, 0)');
    ctx.strokeStyle = wipeGrad;
    ctx.lineWidth = featherW;
    ctx.beginPath();
    ctx.moveTo(edgeX + slant * 0.5, -20);
    ctx.lineTo(edgeX - slant * 0.5, canvasHeight + 20);
    ctx.stroke();
    ctx.restore();
  } else if (transitionEffect && hasOutgoing && txStyle === 'lucas_iris' && txP < 0.999) {
    // Classic expanding Lucas Iris Reveal centered on the incoming scene's eyes/focal point!
    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      transitionEffect.outgoingImage!,
      transitionEffect.outgoingPose!,
      transitionEffect.outgoingBox!,
      dimSurroundings,
      1,
      effectiveLook
    );

    const maxR = Math.hypot(canvasWidth, canvasHeight) * 0.95;
    const radius = Math.max(4, easeInOutCubic(txP) * maxR);

    ctx.save();
    ctx.beginPath();
    ctx.arc(focalScreen.x, focalScreen.y, radius, 0, Math.PI * 2);
    ctx.clip();
    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      image,
      pose,
      activeBox,
      dimSurroundings,
      1,
      effectiveLook
    );
    ctx.restore();

    // Subtle iris optical ring
    ctx.save();
    ctx.strokeStyle = 'rgba(6, 7, 10, 0.65)';
    ctx.lineWidth = 18;
    ctx.beginPath();
    ctx.arc(focalScreen.x, focalScreen.y, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  } else if (transitionEffect && hasOutgoing && txStyle === 'whip_pan' && txP < 0.999) {
    // Kinetic high-velocity horizontal whip pan cut!
    const whipT = easeInOutQuint(txP);
    const outOffset = -whipT * canvasWidth * 0.95;
    const inOffset = (1 - whipT) * canvasWidth * 0.95;

    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      transitionEffect.outgoingImage!,
      transitionEffect.outgoingPose!,
      transitionEffect.outgoingBox!,
      dimSurroundings,
      Math.max(0, 1 - whipT * 1.15),
      effectiveLook,
      outOffset
    );
    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      image,
      pose,
      activeBox,
      dimSurroundings,
      Math.min(1, whipT * 1.3),
      effectiveLook,
      inOffset
    );

    // Subtle horizontal speed-streak blur veil at peak whip velocity
    const velocity = Math.sin(whipT * Math.PI);
    if (velocity > 0.15) {
      ctx.save();
      ctx.fillStyle = `rgba(255, 255, 255, ${velocity * 0.08})`;
      ctx.fillRect(0, 0, canvasWidth, canvasHeight);
      ctx.restore();
    }
  } else if (transitionEffect && hasOutgoing && txStyle === 'dip_black' && txP < 0.999) {
    // Spielberg dramatic dip to black
    if (txP < 0.45) {
      const a = easeInOutCubic(1 - txP / 0.45);
      drawComicPageLayer(
        ctx,
        canvasWidth,
        canvasHeight,
        transitionEffect.outgoingImage!,
        transitionEffect.outgoingPose!,
        transitionEffect.outgoingBox!,
        dimSurroundings,
        a,
        effectiveLook
      );
    } else {
      const a = easeInOutCubic((txP - 0.45) / 0.55);
      drawComicPageLayer(
        ctx,
        canvasWidth,
        canvasHeight,
        image,
        pose,
        activeBox,
        dimSurroundings,
        a,
        effectiveLook
      );
    }
  } else {
    // Standard cross-dissolve or seamless camera glide
    if (outgoingLayer && outgoingLayer.alpha > 0.01) {
      drawComicPageLayer(
        ctx,
        canvasWidth,
        canvasHeight,
        outgoingLayer.image,
        outgoingLayer.pose,
        outgoingLayer.activeBox,
        dimSurroundings,
        outgoingLayer.alpha,
        effectiveLook
      );
    }

    drawComicPageLayer(
      ctx,
      canvasWidth,
      canvasHeight,
      image,
      pose,
      activeBox,
      dimSurroundings,
      fadeAlpha,
      effectiveLook
    );

    // Optional kinetic impact flash burst on action cuts
    if (txStyle === 'impact_flash' && txP < 0.45) {
      const flashAlpha = Math.pow(1 - txP / 0.45, 1.8) * 0.65;
      ctx.save();
      ctx.fillStyle = `rgba(255, 245, 224, ${flashAlpha})`;
      ctx.fillRect(0, 0, canvasWidth, canvasHeight);
      ctx.restore();
    }
  }

  // 4. Spielberg/Lucas Anamorphic Optics, Color Atmosphere, Focal Vignette & 35mm Grain
  drawBlockbusterOptics({
    ctx,
    canvasWidth,
    canvasHeight,
    look: effectiveLook,
    focalScreen,
    enableAnamorphicFlare: Boolean(enableAnamorphicFlare && effectiveLook !== 'raw'),
    enableFilmGrain: Boolean(enableFilmGrain && effectiveLook !== 'raw'),
    timeSec,
  });

  // 5. Optional 2.39:1 Cinema Scope Letterbox Bars (16:9 horizontal only)
  if (enableScopeBars) {
    drawAnamorphicScopeBars(ctx, canvasWidth, canvasHeight, 1);
  }

  // 6. Editorial cinema subtitle overlay with WCAG 4.5:1+ measured scrim
  if (subtitle && subtitle.text.trim() && subtitleAlpha > 0.01) {
    const isPortrait = canvasHeight > canvasWidth;
    const scopePad = !isPortrait && enableScopeBars ? Math.round(canvasHeight * 0.092) : 0;
    // Keep 9:16 vertical captions clear of Reels / TikTok / Shorts bottom UI chrome
    const bottomPad = isPortrait ? 210 : Math.max(44, scopePad + 14);
    const maxTextWidth = canvasWidth * (isPortrait ? 0.84 : 0.72);
    let fontSize = isPortrait ? 38 : 32;
    const speakerSize = isPortrait ? 23 : 19;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, subtitleAlpha));

    ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
    let lines = wrapCanvasText(ctx, subtitle.text.trim(), maxTextWidth);
    if (lines.length >= 5) {
      fontSize = isPortrait ? 28 : 24;
      ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
      lines = wrapCanvasText(ctx, subtitle.text.trim(), maxTextWidth);
    } else if (lines.length === 4) {
      fontSize = isPortrait ? 32 : 27;
      ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
      lines = wrapCanvasText(ctx, subtitle.text.trim(), maxTextWidth);
    }
    const lineHeight = Math.round(fontSize * 1.32);

    const boxPaddingX = 38;
    const boxPaddingY = 20;
    const speakerGap = 9;
    const textBlockHeight = lines.length * lineHeight;
    const totalBoxHeight = boxPaddingY * 2 + speakerSize + speakerGap + textBlockHeight;

    let widestLine = 0;
    for (const line of lines) {
      widestLine = Math.max(widestLine, ctx.measureText(line).width);
    }
    ctx.font = `600 ${speakerSize}px "Bricolage Grotesque", system-ui, sans-serif`;
    widestLine = Math.max(widestLine, ctx.measureText(subtitle.speaker).width + 32);

    const boxW = Math.min(canvasWidth * 0.9, Math.max(360, widestLine + boxPaddingX * 2));
    const boxX = (canvasWidth - boxW) / 2;
    const boxY = canvasHeight - bottomPad - totalBoxHeight;

    // Bottom contrast scrim
    const grad = ctx.createLinearGradient(0, boxY - 64, 0, canvasHeight);
    grad.addColorStop(0, 'rgba(7, 8, 11, 0)');
    grad.addColorStop(0.55, 'rgba(7, 8, 11, 0.78)');
    grad.addColorStop(1, 'rgba(7, 8, 11, 0.94)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, boxY - 64, canvasWidth, canvasHeight - (boxY - 64));

    // Translucent obsidian subtitle plate
    ctx.fillStyle = 'rgba(13, 14, 18, 0.88)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, totalBoxHeight, 14);
    ctx.fill();
    ctx.stroke();

    // Speaker name
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = `600 ${speakerSize}px "Bricolage Grotesque", system-ui, sans-serif`;
    ctx.fillStyle = subtitle.speakerColor || '#D99B43';
    ctx.fillText(subtitle.speaker, canvasWidth / 2, boxY + boxPaddingY);

    // Dialogue copy
    ctx.font = `500 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
    ctx.fillStyle = '#F8FAFC';
    const textStartY = boxY + boxPaddingY + speakerSize + speakerGap;
    lines.forEach((line, idx) => {
      ctx.fillText(line, canvasWidth / 2, textStartY + idx * lineHeight);
    });
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Renders a Spielberg/Lucas theatrical opening title sequence over a slow-pushing atmospheric
 * backdrop with sweeping anamorphic light flare, floating dust motes, and animated cinema scope bars.
 */
export function renderOpeningTitleCard({
  ctx,
  canvasWidth,
  canvasHeight,
  backdropImage,
  title,
  subtitle,
  progress, // 0..1 over the ~2.2s opening title duration
  enableScopeBars = true,
  cinemaLook = 'spielberg_amber',
}: {
  ctx: CanvasRenderingContext2D;
  canvasWidth: number;
  canvasHeight: number;
  backdropImage: HTMLImageElement | null;
  title: string;
  subtitle: string;
  progress: number;
  enableScopeBars?: boolean;
  cinemaLook?: CinemaLookPreset;
}): void {
  const p = Math.max(0, Math.min(1, progress));
  const fadeIn = Math.min(1, p / 0.24);
  const fadeOut = p > 0.76 ? Math.max(0, 1 - (p - 0.76) / 0.24) : 1;
  const textAlpha = easeInOutCubic(fadeIn) * easeInOutCubic(fadeOut);

  ctx.save();
  ctx.fillStyle = '#06070A';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  if (backdropImage && backdropImage.naturalWidth > 0 && backdropImage.naturalHeight > 0) {
    const imgW = backdropImage.naturalWidth;
    const imgH = backdropImage.naturalHeight;
    const zoom = 1.05 + p * 0.09;
    const bgScale = Math.max(canvasWidth / imgW, canvasHeight / imgH) * zoom;
    const bgW = imgW * bgScale;
    const bgH = imgH * bgScale;
    const cachedBlur = getCachedBlurredBackdrop(backdropImage);
    ctx.save();
    ctx.globalAlpha = 0.3 * (0.4 + 0.6 * fadeOut);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    if (cachedBlur) {
      ctx.drawImage(cachedBlur, (canvasWidth - bgW) / 2, (canvasHeight - bgH) / 2, bgW, bgH);
    } else {
      ctx.filter = 'blur(26px) saturate(0.8) brightness(0.65)';
      ctx.drawImage(backdropImage, (canvasWidth - bgW) / 2, (canvasHeight - bgH) / 2, bgW, bgH);
    }
    ctx.restore();
  }

  // Deep theatrical radial vignette
  const vig = ctx.createRadialGradient(
    canvasWidth / 2,
    canvasHeight / 2,
    Math.min(canvasWidth, canvasHeight) * 0.14,
    canvasWidth / 2,
    canvasHeight / 2,
    Math.max(canvasWidth, canvasHeight) * 0.74
  );
  vig.addColorStop(0, 'rgba(6, 7, 10, 0.22)');
  vig.addColorStop(1, 'rgba(6, 7, 10, 0.94)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // Subtle drifting atmospheric dust motes (deterministic positions)
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  for (let i = 0; i < 18; i++) {
    const seedX = ((i * 197 + 43) % 100) / 100;
    const seedY = ((i * 313 + 19) % 100) / 100;
    const mx = (seedX + p * 0.04 * (i % 2 === 0 ? 1 : -1)) * canvasWidth;
    const my = (seedY - p * 0.06) * canvasHeight;
    const r = 1.2 + (i % 3) * 1.1;
    ctx.fillStyle = `rgba(255, 224, 178, ${0.14 * textAlpha * (0.4 + 0.6 * Math.sin(p * 6 + i))})`;
    ctx.beginPath();
    ctx.arc(mx, my, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Sweeping Spielberg/Lucas anamorphic lens flare across the title!
  const flareX = lerp(canvasWidth * 0.12, canvasWidth * 0.88, easeInOutCubic(p));
  const flareY = canvasHeight * 0.5;
  const flareRgb = cinemaLook === 'lucas_70mm' ? '125, 200, 255' : '255, 205, 128';
  const streak = ctx.createLinearGradient(0, flareY, canvasWidth, flareY);
  streak.addColorStop(0, `rgba(${flareRgb}, 0)`);
  streak.addColorStop(Math.max(0.05, flareX / canvasWidth - 0.18), `rgba(${flareRgb}, 0.04)`);
  streak.addColorStop(Math.max(0.1, Math.min(0.9, flareX / canvasWidth)), `rgba(${flareRgb}, ${0.32 * textAlpha})`);
  streak.addColorStop(Math.min(0.95, flareX / canvasWidth + 0.18), `rgba(${flareRgb}, 0.04)`);
  streak.addColorStop(1, `rgba(${flareRgb}, 0)`);
  ctx.fillStyle = streak;
  ctx.fillRect(0, flareY - 3, canvasWidth, 6);
  ctx.restore();

  // Epic Cinema Typography with subtle scale push & balanced multi-line scaling
  const isPortrait = canvasHeight > canvasWidth;
  let titleSize = isPortrait ? 66 : 84;
  const subSize = isPortrait ? 22 : 24;
  const liftY = lerp(18, 0, easeInOutCubic(fadeIn));
  const titleScale = lerp(0.97, 1.03, p);

  ctx.save();
  ctx.globalAlpha = textAlpha;
  ctx.translate(canvasWidth / 2, canvasHeight / 2 + liftY);
  ctx.scale(titleScale, titleScale);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Main title (auto-scaled cleanly if long so it never collides with rule/subtitle)
  const cleanTitle = title.trim() || 'Motion Comic';
  ctx.font = `600 ${titleSize}px "Bricolage Grotesque", system-ui, sans-serif`;
  let wrapped = wrapCanvasText(ctx, cleanTitle, canvasWidth * 0.8);
  if (wrapped.length >= 4) {
    titleSize = isPortrait ? 46 : 56;
    ctx.font = `600 ${titleSize}px "Bricolage Grotesque", system-ui, sans-serif`;
    wrapped = wrapCanvasText(ctx, cleanTitle, canvasWidth * 0.82);
  } else if (wrapped.length === 3) {
    titleSize = isPortrait ? 54 : 68;
    ctx.font = `600 ${titleSize}px "Bricolage Grotesque", system-ui, sans-serif`;
    wrapped = wrapCanvasText(ctx, cleanTitle, canvasWidth * 0.82);
  }
  const lineStep = titleSize * 1.15;
  const startY = -((wrapped.length - 1) * lineStep) / 2;

  // Champagne hairline rule anchored cleanly above the first wrapped line
  const ruleW = lerp(36, 150, easeInOutCubic(fadeIn));
  ctx.fillStyle = cinemaLook === 'lucas_70mm' ? '#8EC5FC' : '#D99B43';
  ctx.fillRect(-ruleW / 2, startY - titleSize * 0.86, ruleW, 2.5);

  ctx.fillStyle = '#FFFFFF';
  wrapped.forEach((line, idx) => {
    ctx.fillText(line, 0, startY + idx * lineStep);
  });

  // Clean subtitle anchored safely below the final wrapped line
  if (subtitle.trim()) {
    ctx.font = `500 ${subSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
    ctx.fillStyle = cinemaLook === 'lucas_70mm' ? 'rgba(154, 206, 255, 0.92)' : 'rgba(217, 155, 67, 0.92)';
    const lastLineY = startY + (wrapped.length - 1) * lineStep;
    ctx.fillText(
      subtitle.toUpperCase(),
      0,
      lastLineY + titleSize * 0.82 + 18
    );
  }
  ctx.restore();

  // Animated 2.39:1 scope bars sliding cleanly into place on 16:9 widescreen
  if (enableScopeBars) {
    drawAnamorphicScopeBars(ctx, canvasWidth, canvasHeight, easeOutQuint(Math.min(1, p * 2.2)));
  }

  ctx.restore();
}
