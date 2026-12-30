/**
 * @fileoverview Timeline sequencing engine converting flattened comic beats and audio durations
 * into a deterministic {@link TimelinePlan} and sampling exact video frames at any timestamp `t`.
 *
 * Shared by both live playback (`UnifiedStudioStage.tsx`) and offline MP4 rendering
 * (`fastMp4Exporter.ts`) so previews and exported videos match frame-for-frame.
 */
import type {
  CameraMotionHint,
  CharacterVoiceProfile,
  CinemaLookPreset,
  DialogueLine,
  DirectorStyle,
  FlattenedBeat,
  FramingMode,
  SfxCategory,
  TransitionSpeed,
  TransitionStyle,
} from '../types/comic';
import { audioEngine, type ScheduledDialogueAudio } from './audioEngine';
import type { ScheduledSfxAudio } from './foleyEngine';
import { resolveCharacterProfile } from './voiceCasting';
import {
  DIRECTOR_STYLE_PRESETS,
  TRANSITION_DURATIONS_MS,
  applyChoreographedDrift,
  computeFullPagePose,
  computePanelPose,
  easeInOutCubic,
  interpolatePose,
  renderMotionComicFrame,
  renderOpeningTitleCard,
  type CameraPose,
  type SubtitleOverlay,
  type TransitionEffectConfig,
} from './canvasCamera';

export interface TimelineDialogueSpan {
  lineIndex: number;
  line: DialogueLine;
  profile: CharacterVoiceProfile;
  startSec: number;
  endSec: number;
}

export interface TimelineBeatSegment {
  beatIndex: number;
  beat: FlattenedBeat;
  isPageChange: boolean;
  startSec: number;
  transitionEndSec: number;
  holdEndSec: number;
  endSec: number;
  dialogueSpans: TimelineDialogueSpan[];
}

export interface TimelinePlan {
  openingTitleDurationSec: number;
  segments: TimelineBeatSegment[];
  audioEvents: ScheduledDialogueAudio[];
  sfxEvents: ScheduledSfxAudio[];
  outroDurationSec: number;
  totalDurationSec: number;
}

export interface TimelineRenderOptions {
  showSubtitles: boolean;
  enableChoreography: boolean;
  dimSurroundings: boolean;
  cinemaGrade?: boolean;
  directorStyle?: DirectorStyle;
  cinemaLook?: CinemaLookPreset;
  framingMode?: FramingMode;
  enableScopeBars?: boolean;
  enableAnamorphicFlare?: boolean;
  enableFilmGrain?: boolean;
  enableOpeningTitle: boolean;
  movieTitle: string;
  pageCount: number;
}

const DEFAULT_INTER_LINE_PAUSE_SEC = 0.2;
const DEFAULT_OUTRO_HOLD_SEC = 0.65;
const OPENING_TITLE_SEC = 2.2;

const IMPACT_SFX_CATEGORIES = new Set<SfxCategory>([
  'explosion',
  'punch',
  'gunshot',
  'thunder',
  'shatter',
  'slash',
  'door_slam',
]);

/**
 * Resolves the concrete cinematic transition for a beat based on its per-panel override,
 * whether it crosses a page boundary, the active Director Style, and the panel's motion hint.
 */
export function resolveEffectiveTransition(
  beatStyle: TransitionStyle | undefined,
  isPageChange: boolean,
  directorStyle: DirectorStyle = 'spielberg',
  motionHint?: CameraMotionHint
): TransitionStyle {
  if (beatStyle && beatStyle !== 'auto') {
    return beatStyle;
  }

  const preset = DIRECTOR_STYLE_PRESETS[directorStyle] ?? DIRECTOR_STYLE_PRESETS.spielberg;
  if (isPageChange) {
    return preset.defaultPageTransition;
  }

  if (motionHint === 'action_punch') {
    return directorStyle === 'action' ? 'impact_flash' : 'camera_glide';
  }

  return 'camera_glide';
}

function fallbackProfileForLine(line: DialogueLine): CharacterVoiceProfile {
  const gender = line.speaker_gender || 'neutral';
  return {
    speakerName: line.speaker_name,
    gender,
    ageBracket: line.speaker_age_bracket || 'middle_aged',
    visualTraits: line.speaker_visual_traits || '',
    detectedTone: line.speaker_gender_tone,
    lineCount: 1,
    color: '#D99B43',
    kokoroVoice:
      gender === 'female'
        ? 'af_heart'
        : gender === 'male'
          ? 'am_michael'
          : 'am_onyx',
    neuralVoice:
      gender === 'female'
        ? 'en-US-AvaMultilingualNeural'
        : gender === 'male'
          ? 'en-US-AndrewMultilingualNeural'
          : 'en-US-BrianMultilingualNeural',
    geminiVoice: gender === 'female' ? 'Kore' : 'Charon',
    stylePrompt: line.speaker_gender_tone || 'Cinematic narration',
    webSpeechVoiceURI: '',
    rate: 1.0,
    pitch: 0,
  };
}

/**
 * Builds a deterministic, frame-accurate timeline plan across all scenes, camera moves,
 * dialogue clips, silent beat holds, and optional opening title card.
 * Both the live scrubbable monitor and the hardware MP4 exporter read this exact plan.
 */
export function buildTimelinePlan(
  beats: FlattenedBeat[],
  characters: Record<string, CharacterVoiceProfile>,
  transitionSpeed: TransitionSpeed,
  enableOpeningTitle: boolean,
  enableFoleySfx = false
): TimelinePlan {
  if (beats.length === 0) {
    return {
      openingTitleDurationSec: 0,
      segments: [],
      audioEvents: [],
      sfxEvents: [],
      outroDurationSec: 0,
      totalDurationSec: 0,
    };
  }

  const transBaseSec = TRANSITION_DURATIONS_MS[transitionSpeed] / 1000;
  const openingTitleDurationSec = enableOpeningTitle ? OPENING_TITLE_SEC : 0;

  let cursor = openingTitleDurationSec;
  const segments: TimelineBeatSegment[] = [];
  const audioEvents: ScheduledDialogueAudio[] = [];
  const sfxEvents: ScheduledSfxAudio[] = [];

  for (let i = 0; i < beats.length; i++) {
    const beat = beats[i];
    const isPageChange = i === 0 || beats[i - 1].pageId !== beat.pageId;
    const transDur = isPageChange ? transBaseSec * 1.15 : transBaseSec;

    const startSec = cursor;
    const transitionEndSec = startSec + transDur;
    let holdCursor = transitionEndSec;
    const dialogueSpans: TimelineDialogueSpan[] = [];

    if (beat.dialogue.length === 0) {
      const holdDur = Math.max(0.8, Math.min(8, beat.holdDurationSec || 2.2));
      holdCursor += holdDur;
    } else {
      for (let lIdx = 0; lIdx < beat.dialogue.length; lIdx++) {
        const line = beat.dialogue[lIdx];
        const profile =
          resolveCharacterProfile(characters, line.speaker_name) ?? fallbackProfileForLine(line);
        const lineDur = audioEngine.estimateLineDurationSec(
          line.text,
          profile,
          line.line_delivery,
          line.line_emotion
        );
        const lineStart = holdCursor;
        const lineEnd = lineStart + lineDur;

        dialogueSpans.push({
          lineIndex: lIdx,
          line,
          profile,
          startSec: lineStart,
          endSec: lineEnd,
        });

        audioEvents.push({
          startTimeSec: lineStart,
          endTimeSec: lineEnd,
          text: line.text,
          profile,
          lineDelivery: line.line_delivery,
          lineEmotion: line.line_emotion,
        });

        holdCursor = lineEnd + DEFAULT_INTER_LINE_PAUSE_SEC;
      }
    }

    const holdEndSec = holdCursor;

    if (enableFoleySfx && beat.sfxCues.length > 0) {
      const holdSpan = Math.max(0.2, holdEndSec - transitionEndSec);
      for (const cue of beat.sfxCues) {
        let startTimeSec = Math.max(0, transitionEndSec - Math.min(0.06, transDur * 0.15));
        if (cue.trigger === 'mid_beat') {
          startTimeSec = transitionEndSec + holdSpan * 0.42;
        } else if (cue.trigger === 'late_beat') {
          startTimeSec = Math.max(
            transitionEndSec,
            holdEndSec - Math.min(cue.durationSec * 0.7, holdSpan * 0.45)
          );
        }
        sfxEvents.push({ startTimeSec, cue });
      }
    }

    segments.push({
      beatIndex: i,
      beat,
      isPageChange,
      startSec,
      transitionEndSec,
      holdEndSec,
      endSec: holdEndSec,
      dialogueSpans,
    });
    cursor = holdEndSec;
  }

  const totalDurationSec = cursor + DEFAULT_OUTRO_HOLD_SEC;

  return {
    openingTitleDurationSec,
    segments,
    audioEvents,
    sfxEvents,
    outroDurationSec: DEFAULT_OUTRO_HOLD_SEC,
    totalDurationSec,
  };
}

export interface TimelineSampleResult {
  beatIndex: number;
  lineIndex: number | null;
}

/**
 * Deterministically renders the exact Spielberg/Lucas motion-comic frame at timestamp `t` (in seconds).
 * Supports 16:9 horizontal & 9:16 vertical dual framing, eye/face push-ins, multi-speaker face glides,
 * Lucas optical wipes & iris reveals, whip cuts, dip-to-black, SFX-synced camera shake, and 35mm optics.
 */
export function renderTimelineAtTime({
  ctx,
  t,
  plan,
  imagesByPageId,
  canvasWidth,
  canvasHeight,
  options,
}: {
  ctx: CanvasRenderingContext2D;
  t: number;
  plan: TimelinePlan;
  imagesByPageId: Map<string, HTMLImageElement>;
  canvasWidth: number;
  canvasHeight: number;
  options: TimelineRenderOptions;
}): TimelineSampleResult {
  if (plan.segments.length === 0) {
    ctx.fillStyle = '#07080B';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
    return { beatIndex: 0, lineIndex: null };
  }

  const directorStyle: DirectorStyle = options.directorStyle ?? 'spielberg';
  const preset = DIRECTOR_STYLE_PRESETS[directorStyle] ?? DIRECTOR_STYLE_PRESETS.spielberg;
  const cinemaLook: CinemaLookPreset =
    options.cinemaLook ?? (options.cinemaGrade === false ? 'raw' : preset.cinemaLook);
  const framingMode: FramingMode = options.framingMode ?? preset.framingMode;
  const enableScopeBars = options.enableScopeBars ?? preset.enableScopeBars;
  const enableAnamorphicFlare = options.enableAnamorphicFlare ?? preset.enableAnamorphicFlare;
  const enableFilmGrain = options.enableFilmGrain ?? preset.enableFilmGrain;

  const clampedT = Math.max(0, Math.min(plan.totalDurationSec, t));

  // 1. Opening Title Card phase
  if (plan.openingTitleDurationSec > 0 && clampedT < plan.openingTitleDurationSec) {
    const firstImg = imagesByPageId.get(plan.segments[0].beat.pageId) ?? null;
    renderOpeningTitleCard({
      ctx,
      canvasWidth,
      canvasHeight,
      backdropImage: firstImg,
      title: options.movieTitle,
      subtitle: `${options.pageCount} ${options.pageCount === 1 ? 'Page' : 'Pages'} · Motion Comic`,
      progress: clampedT / plan.openingTitleDurationSec,
      enableScopeBars,
      cinemaLook,
    });
    return { beatIndex: 0, lineIndex: null };
  }

  // 2. Locate active beat segment
  let segIdx = plan.segments.length - 1;
  for (let i = 0; i < plan.segments.length; i++) {
    if (clampedT < plan.segments[i].endSec) {
      segIdx = i;
      break;
    }
  }

  const seg = plan.segments[segIdx];
  const img = imagesByPageId.get(seg.beat.pageId);
  if (!img || !img.naturalWidth || !img.naturalHeight) {
    ctx.fillStyle = '#07080B';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
    return { beatIndex: seg.beatIndex, lineIndex: null };
  }

  const targetPose = computePanelPose(
    img.naturalWidth,
    img.naturalHeight,
    seg.beat.boundingBox,
    canvasWidth,
    canvasHeight,
    options.showSubtitles,
    {
      framingMode,
      focalPoint: seg.beat.focalPoint,
      enableScopeBars,
    }
  );

  // Compute previous beat's end pose for continuous same-page pans or optical transitions
  let prevPose: CameraPose | null = null;
  let prevImg: HTMLImageElement | null = null;
  let prevBox = seg.beat.boundingBox;

  if (segIdx > 0) {
    const prevSeg = plan.segments[segIdx - 1];
    prevImg = imagesByPageId.get(prevSeg.beat.pageId) ?? null;
    prevBox = prevSeg.beat.boundingBox;
    if (prevImg && prevImg.naturalWidth > 0 && prevImg.naturalHeight > 0) {
      const prevBase = computePanelPose(
        prevImg.naturalWidth,
        prevImg.naturalHeight,
        prevSeg.beat.boundingBox,
        canvasWidth,
        canvasHeight,
        options.showSubtitles,
        {
          framingMode,
          focalPoint: prevSeg.beat.focalPoint,
          enableScopeBars,
        }
      );
      const prevHoldDur = Math.max(0.2, prevSeg.holdEndSec - prevSeg.transitionEndSec);
      const prevLastSpan =
        prevSeg.dialogueSpans.length > 0
          ? prevSeg.dialogueSpans[prevSeg.dialogueSpans.length - 1]
          : null;

      prevPose = applyChoreographedDrift(
        prevBase,
        prevImg.naturalWidth,
        prevSeg.beat.boundingBox,
        prevHoldDur,
        prevSeg.beat.cameraMotionHint,
        options.enableChoreography,
        {
          imgHeight: prevImg.naturalHeight,
          holdDurationSec: prevHoldDur,
          focalPoint: prevSeg.beat.focalPoint,
          secondaryFocalPoint: prevSeg.beat.secondaryFocalPoint,
          activeSpeakerFacePoint: prevLastSpan?.line.speaker_face_point,
          speakerTransitionProgress: 1,
          dutchTiltDeg: prevSeg.beat.dutchTiltDeg,
          dramaticIntensity: prevSeg.beat.dramaticIntensity,
          canvasWidth,
          canvasHeight,
        }
      );
    }
  }

  const resolvedTransition = resolveEffectiveTransition(
    seg.beat.transitionStyle,
    seg.isPageChange,
    directorStyle,
    seg.beat.cameraMotionHint
  );

  // 3. Camera Transition vs Hold
  let pose: CameraPose;
  let fadeAlpha = 1;
  let outgoingLayer:
    | {
        image: HTMLImageElement;
        pose: CameraPose;
        activeBox: FlattenedBeat['boundingBox'];
        alpha: number;
      }
    | null = null;
  let transitionEffect: TransitionEffectConfig | null = null;
  let subtitle: SubtitleOverlay | null = null;
  let subtitleAlpha = 1;
  let activeLineIdx: number | null = null;

  if (clampedT < seg.transitionEndSec) {
    const transDur = Math.max(0.001, seg.transitionEndSec - seg.startSec);
    const rawT = Math.max(0, Math.min(1, (clampedT - seg.startSec) / transDur));

    const isOpticalCut =
      segIdx > 0 &&
      prevImg !== null &&
      prevPose !== null &&
      (resolvedTransition === 'lucas_wipe_right' ||
        resolvedTransition === 'lucas_wipe_left' ||
        resolvedTransition === 'lucas_iris' ||
        resolvedTransition === 'whip_pan' ||
        resolvedTransition === 'dip_black');

    if (isOpticalCut && prevImg && prevPose) {
      // During optical wipes/irises/whip-cuts/dips, the incoming panel gently settles into place
      const subtleStart: CameraPose = {
        ...targetPose,
        scale: targetPose.scale * (resolvedTransition === 'whip_pan' ? 1.06 : 1.03),
      };
      pose = interpolatePose(subtleStart, targetPose, rawT);
      transitionEffect = {
        style: resolvedTransition,
        progress: rawT,
        outgoingImage: prevImg,
        outgoingPose: prevPose,
        outgoingBox: prevBox,
      };
    } else {
      const startPose = seg.isPageChange
        ? computeFullPagePose(img.naturalWidth, img.naturalHeight, canvasWidth, canvasHeight)
        : prevPose || targetPose;

      pose = interpolatePose(startPose, targetPose, rawT);

      if (seg.isPageChange || resolvedTransition === 'cross_dissolve') {
        const dissolve = easeInOutCubic(Math.min(1, rawT * 1.4));
        fadeAlpha = dissolve;
        if (prevImg && prevPose && segIdx > 0) {
          outgoingLayer = {
            image: prevImg,
            pose: prevPose,
            activeBox: prevBox,
            alpha: Math.max(0, 1 - dissolve),
          };
        }
      }

      if (resolvedTransition === 'impact_flash') {
        transitionEffect = {
          style: 'impact_flash',
          progress: rawT,
        };
      }
    }
  } else {
    const elapsedHold = Math.max(0, clampedT - seg.transitionEndSec);
    const holdDur = Math.max(0.8, seg.holdEndSec - seg.transitionEndSec);

    // Find active speaker for multi-speaker face-to-face shot-reverse-shot glide + subtitles
    let activeSpeakerFacePoint: FlattenedBeat['focalPoint'] | undefined;
    let speakerTransitionProgress = 1;

    for (const span of seg.dialogueSpans) {
      if (clampedT >= span.startSec && clampedT <= span.endSec + 0.16) {
        activeLineIdx = span.lineIndex;
        if (span.line.speaker_face_point) {
          activeSpeakerFacePoint = span.line.speaker_face_point;
          speakerTransitionProgress = Math.max(0, Math.min(1, (clampedT - span.startSec) / 0.55));
        }

        if (options.showSubtitles) {
          subtitle = {
            speaker: span.line.speaker_name,
            speakerColor: span.profile.color,
            text: span.line.text,
          };
          const inFade = Math.min(1, (clampedT - span.startSec) / 0.14);
          const outFade =
            clampedT > span.endSec ? Math.max(0, 1 - (clampedT - span.endSec) / 0.16) : 1;
          subtitleAlpha = Math.min(inFade, outFade);
        }
        break;
      }
    }

    // Check if an impact Foley SFX just fired so camera shakes in lockstep with the punch/explosion!
    let impactAgeSec: number | null = null;
    let impactStrength = 0.85;
    for (const sfx of plan.sfxEvents) {
      if (!IMPACT_SFX_CATEGORIES.has(sfx.cue.category)) continue;
      const age = clampedT - sfx.startTimeSec;
      if (age >= 0 && age <= 0.52) {
        if (impactAgeSec === null || age < impactAgeSec) {
          impactAgeSec = age;
          impactStrength = Math.max(0.45, Math.min(1, sfx.cue.intensity));
        }
      }
    }

    pose = applyChoreographedDrift(
      targetPose,
      img.naturalWidth,
      seg.beat.boundingBox,
      elapsedHold,
      seg.beat.cameraMotionHint,
      options.enableChoreography,
      {
        imgHeight: img.naturalHeight,
        holdDurationSec: holdDur,
        focalPoint: seg.beat.focalPoint,
        secondaryFocalPoint: seg.beat.secondaryFocalPoint,
        activeSpeakerFacePoint,
        speakerTransitionProgress,
        dutchTiltDeg: seg.beat.dutchTiltDeg,
        dramaticIntensity: seg.beat.dramaticIntensity,
        impactAgeSec,
        impactStrength,
        canvasWidth,
        canvasHeight,
      }
    );

    // Subtle cinematic fade-out on final 0.45s of outro
    const outroRemaining = plan.totalDurationSec - clampedT;
    if (outroRemaining < 0.45) {
      fadeAlpha = easeInOutCubic(Math.max(0, outroRemaining / 0.45));
    }
  }

  renderMotionComicFrame({
    ctx,
    canvasWidth,
    canvasHeight,
    image: img,
    pose,
    activeBox: seg.beat.boundingBox,
    focalPoint: seg.beat.focalPoint,
    dimSurroundings: options.dimSurroundings,
    cinemaGrade: options.cinemaGrade ?? true,
    cinemaLook,
    enableScopeBars,
    enableAnamorphicFlare,
    enableFilmGrain,
    timeSec: clampedT,
    fadeAlpha,
    subtitle,
    subtitleAlpha,
    outgoingLayer,
    transitionEffect,
  });

  return { beatIndex: seg.beatIndex, lineIndex: activeLineIdx };
}
