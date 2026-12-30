/**
 * @fileoverview Single source of truth for PanelReel domain types.
 *
 * Key invariants for agents:
 * - {@link BoundingBox}: `[ymin, xmin, ymax, xmax]` normalized to `0..1000`.
 * - {@link FocalPoint}: `[y, x]` normalized to `0..1000` on the source page.
 * - Voice ID unions (`GeminiVoiceName`, `KokoroVoiceName`, `NeuralVoiceName`) must stay
 *   synchronized with allowlists in `server.ts` and option catalogs in `src/utils/voiceCasting.ts`.
 * - `StudioStage` controls top-level navigation in `TopBar.tsx` and `App.tsx`.
 */

export type AspectRatio = '16:9' | '9:16';

export type ResolutionPreset = '1080p' | '720p';

export type ReadingOrder = 'ltr' | 'rtl';

export type VisionModel = 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite';

export type GeminiVoiceName = 'Charon' | 'Fenrir' | 'Puck' | 'Kore' | 'Zephyr';

export type KokoroVoiceName =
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

export type NeuralVoiceName =
  | 'en-US-AndrewMultilingualNeural'
  | 'en-US-BrianMultilingualNeural'
  | 'en-AU-WilliamMultilingualNeural'
  | 'fr-FR-RemyMultilingualNeural'
  | 'de-DE-FlorianMultilingualNeural'
  | 'en-US-ChristopherNeural'
  | 'en-US-RogerNeural'
  | 'en-US-SteffanNeural'
  | 'en-US-AvaMultilingualNeural'
  | 'en-US-EmmaMultilingualNeural'
  | 'fr-FR-VivienneMultilingualNeural'
  | 'de-DE-SeraphinaMultilingualNeural'
  | 'en-US-AriaNeural'
  | 'en-US-MichelleNeural'
  | 'en-GB-HollieNeural'
  | 'en-US-AnaNeural'
  | 'en-US-AndrewNeural'
  | 'en-US-BrianNeural'
  | 'en-US-GuyNeural'
  | 'en-US-EricNeural'
  | 'en-GB-OliverNeural'
  | 'en-US-AvaNeural'
  | 'en-US-EmmaNeural'
  | 'en-US-JennyNeural'
  | 'en-AU-NatashaNeural';

export type VoiceEngine = 'gemini' | 'neural' | 'kokoro' | 'webspeech';

export type StudioStage = 'studio' | 'library' | 'batch' | 'frames' | 'voices' | 'import';

export type TransitionSpeed = 'fast' | 'cinematic' | 'slow';

export type SpeakerGender = 'male' | 'female' | 'neutral';

export type SpeakerAgeBracket =
  | 'child'
  | 'teen'
  | 'young_adult'
  | 'middle_aged'
  | 'older'
  | 'elderly';

export type CameraMotionHint =
  | 'spielberg_dolly_eyes'
  | 'dramatic_zoom_in'
  | 'dutch_angle_tension'
  | 'hero_low_crane_up'
  | 'slow_pan_left'
  | 'slow_pan_right'
  | 'wide_reveal'
  | 'action_punch'
  | 'whip_pan_reveal'
  | 'vertigo_dolly_swell';

export type TransitionStyle =
  | 'auto'
  | 'camera_glide'
  | 'lucas_wipe_right'
  | 'lucas_wipe_left'
  | 'lucas_iris'
  | 'whip_pan'
  | 'dip_black'
  | 'cross_dissolve'
  | 'impact_flash';

export type CinemaLookPreset =
  | 'spielberg_amber'
  | 'lucas_70mm'
  | 'noir_silver'
  | 'vivid_comic'
  | 'raw';

export type FramingMode = 'epic_fill' | 'fit_panel';

export type DirectorStyle = 'spielberg' | 'lucas' | 'action' | 'classic';

export type BoundingBox = [number, number, number, number]; // [ymin, xmin, ymax, xmax] normalized 0..1000
export type FocalPoint = [number, number]; // [y, x] normalized 0..1000 on page

export type LineEmotion =
  | 'auto'
  | 'dramatic'
  | 'urgent'
  | 'angry'
  | 'whisper'
  | 'fearful'
  | 'sarcastic'
  | 'excited'
  | 'sad'
  | 'narrator';

export interface DialogueLine {
  id: string;
  speaker_name: string;
  speaker_gender: SpeakerGender;
  speaker_age_bracket: SpeakerAgeBracket;
  speaker_visual_traits: string;
  speaker_gender_tone: string;
  line_emotion?: LineEmotion;
  line_delivery?: string;
  speaker_face_point?: FocalPoint; // [y, x] 0..1000 normalized eyes/face location of this speaker
  text: string;
}

export type SfxCategory =
  | 'explosion'
  | 'punch'
  | 'laser'
  | 'whoosh'
  | 'slash'
  | 'gunshot'
  | 'thunder'
  | 'shatter'
  | 'footsteps'
  | 'power_up'
  | 'door_slam'
  | 'heartbeat';

export type SfxTriggerTiming = 'panel_enter' | 'mid_beat' | 'late_beat';

export interface SfxCue {
  id: string;
  category: SfxCategory;
  label: string;
  trigger: SfxTriggerTiming;
  intensity: number; // 0.3 to 1.0
  durationSec: number;
}

export interface ComicPanel {
  id: string;
  panel_order: number;
  bounding_box: BoundingBox;
  thumbnailUrl?: string;
  camera_focus_note?: string;
  camera_motion_hint?: CameraMotionHint;
  focal_point?: FocalPoint; // [y, x] 0..1000 primary eyes/face/subject target
  secondary_focal_point?: FocalPoint; // [y, x] 0..1000 secondary subject for whip-pan/reverse shot
  transition_style?: TransitionStyle;
  dutch_tilt_deg?: number; // Optional manual roll override (-10 to +10 deg)
  dramatic_intensity?: number; // 0.2 to 1.0
  holdDurationSec?: number; // Custom hold duration for silent beats (default 2.2s)
  dialogue_sequence: DialogueLine[];
  sfx_cues?: SfxCue[];
}

export type PageAnalysisStatus = 'idle' | 'analyzing' | 'done' | 'error';

export interface ComicPage {
  id: string;
  name: string;
  imageUrl: string; // Object URL or data URL for low-memory multi-page PDF handling
  mimeType: string;
  width: number;
  height: number;
  status: PageAnalysisStatus;
  errorMessage?: string;
  pageSummary?: string;
  panels: ComicPanel[];
}

export interface CharacterVoiceProfile {
  speakerName: string;
  gender: SpeakerGender;
  ageBracket: SpeakerAgeBracket;
  visualTraits: string;
  detectedTone: string;
  lineCount: number;
  color: string;
  kokoroVoice: KokoroVoiceName;
  neuralVoice: NeuralVoiceName;
  geminiVoice: GeminiVoiceName;
  stylePrompt: string;
  webSpeechVoiceURI: string;
  rate: number; // 0.7 to 1.4
  pitch: number; // -6 to +6 semitones
  manualVoiceOverride?: boolean;
}

export interface TtsQuotaNotice {
  retryAfterSec: number;
  remainingLines: number;
  message?: string;
}

export interface FlattenedBeat {
  beatIndex: number;
  pageIndex: number;
  pageId: string;
  pageName: string;
  panelIndex: number;
  panelId: string;
  panelOrder: number;
  boundingBox: BoundingBox;
  thumbnailUrl?: string;
  cameraFocusNote?: string;
  cameraMotionHint: CameraMotionHint;
  focalPoint?: FocalPoint;
  secondaryFocalPoint?: FocalPoint;
  transitionStyle: TransitionStyle;
  dutchTiltDeg?: number;
  dramaticIntensity: number;
  holdDurationSec: number;
  dialogue: DialogueLine[];
  sfxCues: SfxCue[];
}

export type ExportFps = 30 | 60;

export interface ExportResult {
  blobUrl: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  renderElapsedSec?: number;
  encoderUsed?: 'webcodecs-mp4' | 'mediarecorder';
  resolutionPreset?: ResolutionPreset;
  fps?: ExportFps;
  srtBlobUrl?: string;
  srtFilename?: string;
  hasEmbeddedSubtitles?: boolean;
}

export interface ProcessingOverlayState {
  active: boolean;
  phase: 'pdf' | 'vision' | 'tts' | 'recording';
  title: string;
  detail: string;
  completed: number;
  total: number;
  elapsedSec: number;
  etaSec: number | null;
  speedNote?: string;
  previewImageUrl?: string;
  canCancel?: boolean;
}

export type BatchExportFormat = '16:9' | '9:16' | 'both';

export type BatchRunMode = 'separate_videos' | 'link_one_movie';

export type BatchJobStatus =
  | 'queued'
  | 'extracting'
  | 'analyzing'
  | 'voicing'
  | 'encoding'
  | 'saving'
  | 'done'
  | 'error'
  | 'cancelled';

export interface BatchOutputArtifact {
  aspectRatio: AspectRatio;
  filename: string;
  blobUrl: string;
  blob: Blob;
  sizeBytes: number;
  durationSec: number;
  srtFilename?: string;
  srtBlobUrl?: string;
  srtBlob?: Blob;
  savedToDiskFolder: boolean;
}

export interface BatchPdfJob {
  id: string;
  file: File;
  /** When a folder of comic page images is uploaded, holds all sorted image files for this issue. */
  files?: File[];
  displayName: string;
  relativePath?: string;
  sizeBytes: number;
  status: BatchJobStatus;
  progressPct: number; // 0..100
  statusDetail: string;
  pageCount: number;
  panelCount: number;
  elapsedSec: number;
  errorMessage?: string;
  outputs: BatchOutputArtifact[];
}

