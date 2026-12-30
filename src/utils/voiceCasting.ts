/**
 * @fileoverview Voice catalogs, speaker identity continuity, and automated casting engine.
 *
 * Key invariants for agents:
 * - {@link resolveCanonicalSpeakerName} mirrors `resolveSpeakerContinuityServer` in `server.ts`.
 *   Keep `genericTokens` stopword lists in sync across both files.
 * - Female characters and female narrators always draw from female candidate pools across
 *   Kokoro, Neural, and Gemini voice engines.
 * - Manual user voice overrides (`manualVoiceOverride: true`) are preserved during cast syncs.
 */
import type {
  CharacterVoiceProfile,
  ComicPage,
  GeminiVoiceName,
  KokoroVoiceName,
  LineEmotion,
  NeuralVoiceName,
  SpeakerAgeBracket,
  SpeakerGender,
} from '../types/comic';

export const LINE_EMOTION_OPTIONS: Array<{ value: LineEmotion; label: string; cue: string }> = [
  { value: 'auto', label: 'Auto Intonation', cue: '' },
  { value: 'dramatic', label: 'Dramatic', cue: 'intense theatrical conviction and rich vocal inflection' },
  { value: 'urgent', label: 'Urgent', cue: 'breathless urgent tension with crisp forward energy' },
  { value: 'angry', label: 'Angry / Shout', cue: 'fierce forceful projection with gravelly emotional bite' },
  { value: 'whisper', label: 'Whisper', cue: 'hushed close-mic tense whisper with suspenseful breath' },
  { value: 'fearful', label: 'Fearful', cue: 'anxious startled tremor with rising vocal tension' },
  { value: 'sarcastic', label: 'Sarcastic', cue: 'dry wry smirk with playful ironic cadence' },
  { value: 'excited', label: 'Excited', cue: 'bright animated enthusiasm with lively upward pitch' },
  { value: 'sad', label: 'Somber / Sad', cue: 'quiet emotional vulnerability with heavy reflective pauses' },
  { value: 'narrator', label: 'Noir Narrator', cue: 'velvety graphic-novel narration with resonant cinematic weight' },
];

export interface KokoroVoiceOption {
  name: KokoroVoiceName;
  label: string;
  shortLabel: string;
  descriptor: string;
  genderHint: 'male' | 'female' | 'neutral';
  ageProfile: string;
}

export const KOKORO_VOICE_OPTIONS: KokoroVoiceOption[] = [
  // Male Studio Actors (8 distinct Kokoro-82M voices)
  {
    name: 'am_fenrir',
    label: 'Fenrir (US · Gravelly Hero / Villain)',
    shortLabel: 'Fenrir',
    descriptor: 'Deep, intense, rugged baritone — anti-heroes, action leads, and menacing antagonists',
    genderHint: 'male',
    ageProfile: 'Adult / Rugged Male',
  },
  {
    name: 'am_michael',
    label: 'Michael (US · Warm Lead)',
    shortLabel: 'Michael',
    descriptor: 'Natural, resonant leading man — grounded protagonists, detectives, and heartfelt dialogue',
    genderHint: 'male',
    ageProfile: 'Adult Lead Male',
  },
  {
    name: 'am_onyx',
    label: 'Onyx (US · Noir Narrator / Elder)',
    shortLabel: 'Onyx',
    descriptor: 'Rich, velvety low register — graphic-novel narration, grizzled veterans, and mentors',
    genderHint: 'male',
    ageProfile: 'Older / Noir Male',
  },
  {
    name: 'bm_george',
    label: 'George (UK · Distinguished Authority)',
    shortLabel: 'George UK',
    descriptor: 'Classic British gravitas — seasoned commanders, masterminds, and theatrical narrators',
    genderHint: 'male',
    ageProfile: 'Older / British Male',
  },
  {
    name: 'am_echo',
    label: 'Echo (US · Dramatic Rival)',
    shortLabel: 'Echo',
    descriptor: 'Crisp, brooding mid-low voice — intense rivals, tactical operatives, and noir tension',
    genderHint: 'male',
    ageProfile: 'Dramatic Adult Male',
  },
  {
    name: 'am_puck',
    label: 'Puck (US · Energetic Youth)',
    shortLabel: 'Puck',
    descriptor: 'Agile, animated young tenor — quick-witted heroes, teens, and energetic banter',
    genderHint: 'male',
    ageProfile: 'Young Adult / Teen Male',
  },
  {
    name: 'am_liam',
    label: 'Liam (US · Articulated Young Lead)',
    shortLabel: 'Liam',
    descriptor: 'Clear, earnest young male — rising protagonists, sidekicks, and sincere emotional beats',
    genderHint: 'male',
    ageProfile: 'Young Adult Male',
  },
  {
    name: 'bm_daniel',
    label: 'Daniel (UK · Sharp Rogue)',
    shortLabel: 'Daniel UK',
    descriptor: 'Poised, incisive British male — clever schemers, aristocrats, and sharp cast contrast',
    genderHint: 'male',
    ageProfile: 'British Adult Male',
  },
  // Female & Youth Studio Actors (8 distinct Kokoro-82M voices)
  {
    name: 'af_heart',
    label: 'Heart (US · Expressive Heroine)',
    shortLabel: 'Heart',
    descriptor: 'Top-ranked warm expressive female — nuanced emotional acting and natural cinematic cadence',
    genderHint: 'female',
    ageProfile: 'Adult Lead Female',
  },
  {
    name: 'af_bella',
    label: 'Bella (US · Dynamic Lead)',
    shortLabel: 'Bella',
    descriptor: 'Rich, passionate female lead — high-stakes confrontation, wit, and commanding clarity',
    genderHint: 'female',
    ageProfile: 'Expressive Female',
  },
  {
    name: 'af_nicole',
    label: 'Nicole (US · Noir / Intimate)',
    shortLabel: 'Nicole',
    descriptor: 'Breathy, close-mic sultry cadence — noir femme fatales, stealth dialogue, and suspense',
    genderHint: 'female',
    ageProfile: 'Adult / Noir Female',
  },
  {
    name: 'af_aoede',
    label: 'Aoede (US · Poised Mature)',
    shortLabel: 'Aoede',
    descriptor: 'Composed, authoritative alto — queens, commanders, mentors, and measured narration',
    genderHint: 'female',
    ageProfile: 'Mature / Older Female',
  },
  {
    name: 'af_kore',
    label: 'Kore (US · Sharp Tactician)',
    shortLabel: 'Kore',
    descriptor: 'Crisp, decisive female — fierce warriors, scientists, and fearless investigators',
    genderHint: 'female',
    ageProfile: 'Adult Female',
  },
  {
    name: 'af_nova',
    label: 'Nova (US · Spirited Young Woman)',
    shortLabel: 'Nova',
    descriptor: 'Lively, radiant young adult voice — adventurous heroines and punchy comedic timing',
    genderHint: 'female',
    ageProfile: 'Young Adult Female',
  },
  {
    name: 'bf_emma',
    label: 'Emma (UK · Refined Drama)',
    shortLabel: 'Emma UK',
    descriptor: 'Articulate British female — nobles, sorceresses, strategists, and crisp cast contrast',
    genderHint: 'female',
    ageProfile: 'British Female',
  },
  {
    name: 'af_sky',
    label: 'Sky (US · Youth / Teen)',
    shortLabel: 'Sky',
    descriptor: 'Bright, nimble youthful voice — teens, children, and energetic young sidekicks',
    genderHint: 'female',
    ageProfile: 'Child / Teen',
  },
];

export function getKokoroVoiceShortLabel(voice?: KokoroVoiceName): string {
  const found = KOKORO_VOICE_OPTIONS.find((v) => v.name === voice);
  return found?.shortLabel || 'Michael';
}

export interface NeuralVoiceOption {
  name: NeuralVoiceName;
  label: string;
  shortLabel: string;
  descriptor: string;
  genderHint: 'male' | 'female' | 'neutral';
  ageProfile: string;
}

export const NEURAL_VOICE_OPTIONS: NeuralVoiceOption[] = [
  // Next-Gen Male Multilingual HD & Studio Anchors (8 distinct voices)
  {
    name: 'en-US-AndrewMultilingualNeural',
    label: 'Andrew HD (US · Warm Lead)',
    shortLabel: 'Andrew HD',
    descriptor: 'Next-gen 96kbps Multilingual warm male — natural conversational rhythm and heroic presence',
    genderHint: 'male',
    ageProfile: 'Adult Lead Male',
  },
  {
    name: 'en-US-BrianMultilingualNeural',
    label: 'Brian HD (US · Cinematic Narrator)',
    shortLabel: 'Brian HD',
    descriptor: 'Next-gen 96kbps Multilingual resonant male — velvety storytelling, mentors, and reflective leads',
    genderHint: 'male',
    ageProfile: 'Mature / Narrator Male',
  },
  {
    name: 'en-AU-WilliamMultilingualNeural',
    label: 'William HD (AU · Bold Adventurer)',
    shortLabel: 'William HD',
    descriptor: 'Next-gen 96kbps Multilingual expressive male — spirited rivals, explorers, and sharp banter',
    genderHint: 'male',
    ageProfile: 'Young / Energetic Male',
  },
  {
    name: 'fr-FR-RemyMultilingualNeural',
    label: 'Remy HD (Multilingual · Intense)',
    shortLabel: 'Remy HD',
    descriptor: 'Next-gen 96kbps Multilingual dramatic male — charismatic anti-heroes, tacticians, and intense leads',
    genderHint: 'male',
    ageProfile: 'Dramatic Adult Male',
  },
  {
    name: 'de-DE-FlorianMultilingualNeural',
    label: 'Florian HD (Multilingual · Youth)',
    shortLabel: 'Florian HD',
    descriptor: 'Next-gen 96kbps Multilingual agile male — younger heroes, rookies, and energetic dialogue',
    genderHint: 'male',
    ageProfile: 'Young Adult / Teen Male',
  },
  {
    name: 'en-US-ChristopherNeural',
    label: 'Christopher (US · Gritty Noir)',
    shortLabel: 'Christopher',
    descriptor: 'Deep, gritty baritone — noir detectives, anti-heroes, and hard-boiled narration',
    genderHint: 'male',
    ageProfile: 'Adult / Noir Male',
  },
  {
    name: 'en-US-SteffanNeural',
    label: 'Steffan (US · Dramatic Rival)',
    shortLabel: 'Steffan',
    descriptor: 'Intense, resonant dramatic male — tense rivals, commanders, and thriller dialogue',
    genderHint: 'male',
    ageProfile: 'Dramatic Adult Male',
  },
  {
    name: 'en-US-RogerNeural',
    label: 'Roger (US · Elder / Villain)',
    shortLabel: 'Roger',
    descriptor: 'Distinguished, seasoned older male — elders, mentors, and calculating antagonists',
    genderHint: 'male',
    ageProfile: 'Older / Elderly Male',
  },
  // Next-Gen Female Multilingual HD & Studio Anchors (8 distinct voices)
  {
    name: 'en-US-AvaMultilingualNeural',
    label: 'Ava HD (US · Expressive Heroine)',
    shortLabel: 'Ava HD',
    descriptor: 'Next-gen 96kbps Multilingual warm female — nuanced emotional range and commanding presence',
    genderHint: 'female',
    ageProfile: 'Adult Lead Female',
  },
  {
    name: 'en-US-EmmaMultilingualNeural',
    label: 'Emma HD (US · Spirited Lead)',
    shortLabel: 'Emma HD',
    descriptor: 'Next-gen 96kbps Multilingual bright female — agile heroines, quick wit, and heartfelt acting',
    genderHint: 'female',
    ageProfile: 'Young Adult Female',
  },
  {
    name: 'fr-FR-VivienneMultilingualNeural',
    label: 'Vivienne HD (Multilingual · Noir)',
    shortLabel: 'Vivienne HD',
    descriptor: 'Next-gen 96kbps Multilingual poised female — mysterious leads, commanders, and dramatic contrast',
    genderHint: 'female',
    ageProfile: 'Adult / Noir Female',
  },
  {
    name: 'de-DE-SeraphinaMultilingualNeural',
    label: 'Seraphina HD (Multilingual · Dramatic)',
    shortLabel: 'Seraphina HD',
    descriptor: 'Next-gen 96kbps Multilingual expressive female — sharp tacticians, rivals, and intense scenes',
    genderHint: 'female',
    ageProfile: 'Dramatic Female',
  },
  {
    name: 'en-US-AriaNeural',
    label: 'Aria (US · High Energy)',
    shortLabel: 'Aria',
    descriptor: 'Dynamic, high-energy female — dramatic confrontation, passion, and sharp wit',
    genderHint: 'female',
    ageProfile: 'Expressive Female',
  },
  {
    name: 'en-US-MichelleNeural',
    label: 'Michelle (US · Mature Authority)',
    shortLabel: 'Michelle',
    descriptor: 'Poised, seasoned mature female — authority figures, mentors, and queens',
    genderHint: 'female',
    ageProfile: 'Mature / Older Female',
  },
  {
    name: 'en-GB-HollieNeural',
    label: 'Hollie (UK · Refined)',
    shortLabel: 'Hollie UK',
    descriptor: 'Refined, articulate British female — tacticians, nobles, and crisp cast contrast',
    genderHint: 'female',
    ageProfile: 'British Mature Female',
  },
  {
    name: 'en-US-AnaNeural',
    label: 'Ana (US · Youth)',
    shortLabel: 'Ana',
    descriptor: 'Authentic child / young teen voice — genuine youthful clarity without pitch distortion',
    genderHint: 'female',
    ageProfile: 'Child / Young Teen',
  },
];

export function getNeuralVoiceShortLabel(voice?: NeuralVoiceName): string {
  const found = NEURAL_VOICE_OPTIONS.find((v) => v.name === voice);
  return found?.shortLabel || 'Andrew HD';
}

export interface GeminiVoiceOption {
  name: GeminiVoiceName;
  label: string;
  descriptor: string;
  genderHint: 'male' | 'female' | 'neutral';
  ageProfile: string;
}

export const GEMINI_VOICE_OPTIONS: GeminiVoiceOption[] = [
  {
    name: 'Charon',
    label: 'Charon',
    descriptor: 'Deep, seasoned baritone — suited for older males, mentors, detectives, and narrators',
    genderHint: 'male',
    ageProfile: 'Older / Seasoned Male',
  },
  {
    name: 'Fenrir',
    label: 'Fenrir',
    descriptor: 'Gravelly, commanding low voice — suited for rugged adults, anti-heroes, and villains',
    genderHint: 'male',
    ageProfile: 'Adult / Rugged Male',
  },
  {
    name: 'Puck',
    label: 'Puck',
    descriptor: 'Agile, bright tenor — suited for younger males, teens, and quick-witted leads',
    genderHint: 'male',
    ageProfile: 'Young / Teen Male',
  },
  {
    name: 'Kore',
    label: 'Kore',
    descriptor: 'Poised, resonant alto — suited for adult or older female leads and narrators',
    genderHint: 'female',
    ageProfile: 'Adult / Mature Female',
  },
  {
    name: 'Zephyr',
    label: 'Zephyr',
    descriptor: 'Crisp, expressive voice — suited for young women, teens, and spirited characters',
    genderHint: 'female',
    ageProfile: 'Young / Spirited Female',
  },
];

const AGE_LABELS: Record<SpeakerAgeBracket, string> = {
  child: 'Child',
  teen: 'Teen',
  young_adult: 'Young Adult',
  middle_aged: 'Adult',
  older: 'Older',
  elderly: 'Elderly',
};

export function formatAgeBracket(age: SpeakerAgeBracket): string {
  return AGE_LABELS[age] || 'Adult';
}

const SPEAKER_COLORS = [
  '#D99B43',
  '#5B9BD5',
  '#4EB88A',
  '#E07A5F',
  '#C084FC',
  '#F472B6',
  '#38BDF8',
  '#FBBF24',
];

interface CastAllocation {
  kokoroVoice: KokoroVoiceName;
  neuralVoice: NeuralVoiceName;
  geminiVoice: GeminiVoiceName;
  rate: number;
  pitch: number;
  style: string;
}

function pickLeastUsed<T extends string>(
  candidates: T[],
  usedCounts: Record<string, number>
): T {
  let chosen = candidates[0];
  let minUsed = usedCounts[chosen] ?? 0;
  for (const candidate of candidates) {
    const count = usedCounts[candidate] ?? 0;
    if (count < minUsed) {
      chosen = candidate;
      minUsed = count;
    }
  }
  usedCounts[chosen] = (usedCounts[chosen] ?? 0) + 1;
  return chosen;
}

function normalizeLegacyNeuralVoice(voice?: string): NeuralVoiceName | undefined {
  if (!voice) return undefined;
  const upgrades: Record<string, NeuralVoiceName> = {
    'en-GB-RyanNeural': 'en-AU-WilliamMultilingualNeural',
    'en-GB-OliverNeural': 'fr-FR-RemyMultilingualNeural',
    'en-GB-SoniaNeural': 'en-GB-HollieNeural',
    'en-US-AndrewNeural': 'en-US-AndrewMultilingualNeural',
    'en-US-BrianNeural': 'en-US-BrianMultilingualNeural',
    'en-US-AvaNeural': 'en-US-AvaMultilingualNeural',
    'en-US-EmmaNeural': 'en-US-EmmaMultilingualNeural',
    'en-US-GuyNeural': 'de-DE-FlorianMultilingualNeural',
    'en-US-EricNeural': 'en-AU-WilliamMultilingualNeural',
    'en-US-JennyNeural': 'en-US-EmmaMultilingualNeural',
    'en-AU-NatashaNeural': 'de-DE-SeraphinaMultilingualNeural',
  };
  return upgrades[voice] || (voice as NeuralVoiceName);
}

/**
 * Intelligent visual-to-voice casting engine:
 * - Allocates across Gemini 3.8 Acting voices, 16 next-gen 96kbps Multilingual HD voices, and 16 Kokoro-82M voices
 * - Respects visually detected gender (male vs female vs narrator), age bracket, and archetype
 * - Keeps default rate = 1.0 and pitch = 0 so native voices play completely clean
 *   without metallic WSOLA pitch-shifting artifacts
 */
function allocateVoiceForCharacter(
  speakerName: string,
  gender: SpeakerGender,
  ageBracket: SpeakerAgeBracket,
  tone: string,
  visualTraits: string,
  usedKokoroCounts: Record<string, number>,
  usedNeuralCounts: Record<string, number>,
  usedGeminiCounts: Record<string, number>,
  sameGenderIndex: number
): CastAllocation {
  const lowerName = speakerName.toLowerCase();
  const lowerTone = `${tone} ${visualTraits}`.toLowerCase();
  const isNarrator = lowerName.includes('narrator') || lowerTone.includes('narrator');
  const isVillain = /\b(villain|raspy|menacing|sinister|rival|monster|demon|dark|gruff)\b/.test(lowerTone);
  const isNoir = /\b(noir|detective|shadow|whisper|sultry|mysterious|stealth|spy)\b/.test(lowerTone);

  let kokoroCandidates: KokoroVoiceName[];
  let neuralCandidates: NeuralVoiceName[];
  let geminiCandidates: GeminiVoiceName[];
  let vocalPersona: string;

  const basePitch = 0;
  const baseRate = 1.0;

  if (isNarrator) {
    kokoroCandidates =
      gender === 'female'
        ? ['af_aoede', 'af_nicole', 'bf_emma', 'am_onyx']
        : ['am_onyx', 'bm_george', 'am_michael', 'af_aoede'];
    neuralCandidates =
      gender === 'female'
        ? [
            'en-US-AvaMultilingualNeural',
            'en-US-MichelleNeural',
            'fr-FR-VivienneMultilingualNeural',
            'en-GB-HollieNeural',
          ]
        : [
            'en-US-BrianMultilingualNeural',
            'en-US-ChristopherNeural',
            'en-US-AndrewMultilingualNeural',
            'en-US-RogerNeural',
          ];
    geminiCandidates = gender === 'female' ? ['Kore', 'Zephyr', 'Charon'] : ['Charon', 'Kore', 'Fenrir'];
    vocalPersona =
      'Velvety, authoritative graphic-novel narrator with rich storytelling intonation and measured dramatic pauses';
  } else if (gender === 'female') {
    if (ageBracket === 'child') {
      kokoroCandidates = ['af_sky', 'af_nova', 'af_heart'];
      neuralCandidates = ['en-US-AnaNeural', 'en-US-EmmaMultilingualNeural', 'en-US-AvaMultilingualNeural'];
      geminiCandidates = ['Zephyr', 'Kore'];
      vocalPersona = 'Youthful, bright, expressive young girl voice actor with animated intonation';
    } else if (ageBracket === 'teen' || ageBracket === 'young_adult') {
      kokoroCandidates = isNoir
        ? ['af_nicole', 'af_bella', 'af_nova', 'af_heart', 'af_sky', 'bf_emma']
        : ['af_heart', 'af_nova', 'af_bella', 'af_sky', 'af_kore', 'bf_emma'];
      neuralCandidates = [
        'en-US-EmmaMultilingualNeural',
        'en-US-AvaMultilingualNeural',
        'de-DE-SeraphinaMultilingualNeural',
        'en-US-AriaNeural',
        'fr-FR-VivienneMultilingualNeural',
        'en-GB-HollieNeural',
      ];
      geminiCandidates = ['Zephyr', 'Kore'];
      vocalPersona =
        'Crisp, lively young woman comic voice actor with sharp emotional phrasing and natural energy';
    } else if (ageBracket === 'older' || ageBracket === 'elderly') {
      kokoroCandidates = ['af_aoede', 'bf_emma', 'af_kore', 'af_heart'];
      neuralCandidates = [
        'fr-FR-VivienneMultilingualNeural',
        'en-US-MichelleNeural',
        'en-GB-HollieNeural',
        'en-US-AvaMultilingualNeural',
      ];
      geminiCandidates = ['Kore', 'Zephyr'];
      vocalPersona =
        'Poised, seasoned mature woman voice actor with warm gravitas and commanding theatrical cadence';
    } else {
      kokoroCandidates = isNoir
        ? ['af_nicole', 'af_bella', 'af_heart', 'af_aoede', 'af_kore', 'bf_emma']
        : ['af_heart', 'af_bella', 'af_kore', 'af_aoede', 'af_nicole', 'bf_emma', 'af_nova'];
      neuralCandidates = [
        'en-US-AvaMultilingualNeural',
        'fr-FR-VivienneMultilingualNeural',
        'de-DE-SeraphinaMultilingualNeural',
        'en-US-EmmaMultilingualNeural',
        'en-US-AriaNeural',
        'en-US-MichelleNeural',
        'en-GB-HollieNeural',
      ];
      geminiCandidates = ['Kore', 'Zephyr'];
      vocalPersona =
        'Resonant, expressive adult woman voice actor with natural conversational rhythm and dramatic depth';
    }
  } else if (gender === 'male') {
    if (ageBracket === 'elderly' || ageBracket === 'older') {
      kokoroCandidates = isVillain
        ? ['am_fenrir', 'bm_george', 'am_onyx', 'bm_daniel', 'am_echo']
        : ['am_onyx', 'bm_george', 'am_michael', 'am_fenrir', 'bm_daniel'];
      neuralCandidates = isVillain
        ? [
            'en-US-RogerNeural',
            'en-US-ChristopherNeural',
            'fr-FR-RemyMultilingualNeural',
            'en-US-SteffanNeural',
            'en-US-BrianMultilingualNeural',
          ]
        : [
            'en-US-BrianMultilingualNeural',
            'en-US-RogerNeural',
            'en-US-ChristopherNeural',
            'en-US-AndrewMultilingualNeural',
            'fr-FR-RemyMultilingualNeural',
          ];
      geminiCandidates = isVillain ? ['Fenrir', 'Charon', 'Puck'] : ['Charon', 'Fenrir', 'Puck'];
      vocalPersona = isVillain
        ? 'Gravelly, menacing older male villain with calculating raspy weight and sharp inflection'
        : 'Deep, weathered older male voice actor with seasoned baritone warmth and noir gravitas';
    } else if (ageBracket === 'child') {
      kokoroCandidates = ['af_sky', 'am_puck', 'am_liam'];
      neuralCandidates = ['en-US-AnaNeural', 'de-DE-FlorianMultilingualNeural', 'en-AU-WilliamMultilingualNeural'];
      geminiCandidates = ['Puck', 'Fenrir', 'Charon'];
      vocalPersona = 'Bright, eager young boy comic voice actor with lively rising intonation';
    } else if (ageBracket === 'teen' || ageBracket === 'young_adult') {
      kokoroCandidates = isVillain
        ? ['am_echo', 'bm_daniel', 'am_fenrir', 'am_puck', 'am_liam']
        : ['am_puck', 'am_liam', 'am_michael', 'am_echo', 'bm_daniel', 'am_fenrir'];
      neuralCandidates = isVillain
        ? [
            'fr-FR-RemyMultilingualNeural',
            'en-US-SteffanNeural',
            'en-AU-WilliamMultilingualNeural',
            'de-DE-FlorianMultilingualNeural',
            'en-US-AndrewMultilingualNeural',
          ]
        : [
            'de-DE-FlorianMultilingualNeural',
            'en-AU-WilliamMultilingualNeural',
            'en-US-AndrewMultilingualNeural',
            'fr-FR-RemyMultilingualNeural',
            'en-US-BrianMultilingualNeural',
            'en-US-SteffanNeural',
          ];
      geminiCandidates = isVillain ? ['Fenrir', 'Puck', 'Charon'] : ['Puck', 'Fenrir', 'Charon'];
      vocalPersona =
        'Agile, expressive young adult male hero with quick natural phrasing and vivid emotional range';
    } else {
      kokoroCandidates = isVillain
        ? ['am_fenrir', 'am_echo', 'bm_george', 'bm_daniel', 'am_onyx']
        : isNoir
          ? ['am_onyx', 'am_fenrir', 'am_michael', 'am_echo', 'bm_george']
          : ['am_michael', 'am_fenrir', 'am_echo', 'am_onyx', 'am_liam', 'am_puck', 'bm_daniel', 'bm_george'];
      neuralCandidates = isVillain
        ? [
            'fr-FR-RemyMultilingualNeural',
            'en-US-SteffanNeural',
            'en-US-ChristopherNeural',
            'en-US-RogerNeural',
            'en-US-BrianMultilingualNeural',
          ]
        : isNoir
          ? [
              'en-US-ChristopherNeural',
              'en-US-BrianMultilingualNeural',
              'en-US-AndrewMultilingualNeural',
              'fr-FR-RemyMultilingualNeural',
              'en-US-SteffanNeural',
            ]
          : [
              'en-US-AndrewMultilingualNeural',
              'en-US-BrianMultilingualNeural',
              'fr-FR-RemyMultilingualNeural',
              'en-AU-WilliamMultilingualNeural',
              'de-DE-FlorianMultilingualNeural',
              'en-US-ChristopherNeural',
              'en-US-SteffanNeural',
              'en-US-RogerNeural',
            ];
      geminiCandidates = isVillain ? ['Fenrir', 'Charon', 'Puck'] : ['Charon', 'Fenrir', 'Puck'];
      vocalPersona = isVillain
        ? 'Commanding, gritty male antagonist with dark theatrical intensity and biting delivery'
        : 'Grounded, expressive adult male comic lead with natural conversational nuance and punch';
    }
  } else {
    kokoroCandidates = ['am_onyx', 'af_heart', 'am_michael', 'af_bella', 'bm_george', 'bf_emma'];
    neuralCandidates = [
      'en-US-AndrewMultilingualNeural',
      'en-US-AvaMultilingualNeural',
      'en-US-BrianMultilingualNeural',
      'en-US-EmmaMultilingualNeural',
      'fr-FR-RemyMultilingualNeural',
      'fr-FR-VivienneMultilingualNeural',
    ];
    geminiCandidates = ['Charon', 'Kore', 'Puck', 'Zephyr', 'Fenrir'];
    vocalPersona = 'Expressive cinematic voice actor with natural human cadence and dynamic intonation';
  }

  const chosenKokoro = pickLeastUsed(kokoroCandidates, usedKokoroCounts);
  const chosenNeural = pickLeastUsed(neuralCandidates, usedNeuralCounts);
  const preGeminiCount = usedGeminiCounts[geminiCandidates[0]] ?? 0;
  const chosenGemini = pickLeastUsed(geminiCandidates, usedGeminiCounts);

  let castDistinctFlavor = '';
  if (preGeminiCount > 0) {
    castDistinctFlavor =
      sameGenderIndex % 2 === 0
        ? 'slightly brisker, punchier conversational delivery'
        : 'slightly calmer, deeper, more deliberate cadence';
  }

  const styleParts: string[] = [];
  if (tone.trim()) {
    styleParts.push(tone.trim());
  }
  styleParts.push(vocalPersona);
  if (castDistinctFlavor) {
    styleParts.push(castDistinctFlavor);
  }

  return {
    kokoroVoice: chosenKokoro,
    neuralVoice: chosenNeural,
    geminiVoice: chosenGemini,
    rate: baseRate,
    pitch: basePitch,
    style: styleParts.join('; ').slice(0, 180),
  };
}

const ROBOTIC_VOICE_BLACKLIST =
  /fred|albert|bells|trinoids|zarvox|boing|bubbles|deranged|bahh|jester|organ|cellos|whisper|bad news|good news|wobble|superstar|ralph|kathy|junior|espeak|compact/i;

function scoreBrowserVoiceQuality(v: SpeechSynthesisVoice): number {
  const name = v.name.toLowerCase();
  if (ROBOTIC_VOICE_BLACKLIST.test(name)) return -100;
  let score = 0;
  if (/natural|neural|online/i.test(name)) score += 60;
  if (/premium|enhanced|siri/i.test(name)) score += 45;
  if (/google (us|uk) english/i.test(name)) score += 40;
  if (/aria|jenny|guy|andrew|ava|brian|emma|ryan|sonia|libby|samantha|daniel|serena|zoe|alex/i.test(name)) {
    score += 20;
  }
  if (/en-us|en_us/i.test(v.lang)) score += 8;
  else if (/en-gb|en_gb/i.test(v.lang)) score += 6;
  if (v.localService === false) score += 10;
  return score;
}

function pickWebSpeechVoiceURI(
  gender: SpeakerGender,
  ageBracket: SpeakerAgeBracket,
  index: number,
  availableVoices: SpeechSynthesisVoice[]
): string {
  if (availableVoices.length === 0) return '';
  const enVoices = availableVoices.filter(
    (v) => v.lang.toLowerCase().startsWith('en') && !ROBOTIC_VOICE_BLACKLIST.test(v.name)
  );
  const pool = (enVoices.length > 0 ? enVoices : availableVoices)
    .slice()
    .sort((a, b) => scoreBrowserVoiceQuality(b) - scoreBrowserVoiceQuality(a));

  const femalePool = pool.filter((v) =>
    /aria|jenny|ava|emma|sonia|libby|samantha|victoria|serena|zoe|moira|tessa|karen|google uk english female|female/i.test(
      v.name
    )
  );
  const malePool = pool.filter((v) =>
    /guy|andrew|brian|ryan|daniel|alex|oliver|arthur|aaron|google uk english male|male/i.test(v.name)
  );

  if (gender === 'female' && femalePool.length > 0) {
    return femalePool[index % femalePool.length].voiceURI;
  }
  if (gender === 'male' && malePool.length > 0) {
    if (ageBracket === 'older' || ageBracket === 'elderly') {
      const olderMatch = malePool.find((v) => /brian|daniel|arthur|andrew|alex|google uk english male/i.test(v.name));
      if (olderMatch && index === 0) return olderMatch.voiceURI;
    }
    return malePool[index % malePool.length].voiceURI;
  }

  return pool[index % pool.length]?.voiceURI || '';
}

const NARRATOR_ALIAS_REGEX =
  /^(narrator|narration|narrator\s*box|caption|caption\s*box|voice\s*over|voiceover|v\.?o\.?|storyteller|announcer|text\s*box)$/i;

const HONORIFIC_PREFIX_REGEX =
  /^(dr\.?|doctor|det\.?|detective|capt\.?|captain|sgt\.?|sergeant|lt\.?|lieutenant|prof\.?|professor|mr\.?|mrs\.?|ms\.?|miss|sir|lady|lord|king|queen|prince|princess|agent|officer|chief|general|gen\.?|col\.?|colonel|major|inspector)\s+/i;

/**
 * Strips parenthetical stage directions like "(V.O.)" or "(whispering)", trims
 * quotes/punctuation, and unifies all narration aliases to "Narrator".
 */
export function canonicalizeSpeakerName(rawName: string): string {
  const cleaned = (rawName || '')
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

function normalizeSpeakerLookupKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Matches a detected speaker name against known recurring characters so minor
 * casing, punctuation, or honorific drift (e.g. "Vance" -> "Detective Vance")
 * never splits one character into two different voices.
 */
export function resolveCanonicalSpeakerName(
  rawName: string,
  gender: SpeakerGender,
  knownList: Array<{ speakerName: string; gender: SpeakerGender; ageBracket?: SpeakerAgeBracket }>
): {
  speakerName: string;
  matched?: { speakerName: string; gender: SpeakerGender; ageBracket?: SpeakerAgeBracket };
} {
  const canonical = canonicalizeSpeakerName(rawName);
  if (canonical === 'Narrator') {
    return { speakerName: 'Narrator' };
  }

  const key = normalizeSpeakerLookupKey(canonical);
  for (const known of knownList) {
    const knownCanon = canonicalizeSpeakerName(known.speakerName);
    if (knownCanon === 'Narrator') continue;
    if (normalizeSpeakerLookupKey(knownCanon) === key) {
      return { speakerName: knownCanon, matched: known };
    }
  }

  const stripped = normalizeSpeakerLookupKey(canonical.replace(HONORIFIC_PREFIX_REGEX, ''));
  if (stripped.length >= 3) {
    const candidates = knownList.filter((known) => {
      const knownCanon = canonicalizeSpeakerName(known.speakerName);
      if (knownCanon === 'Narrator') return false;
      if (gender !== 'neutral' && known.gender !== 'neutral' && gender !== known.gender) {
        return false;
      }
      const knownStripped = normalizeSpeakerLookupKey(
        knownCanon.replace(HONORIFIC_PREFIX_REGEX, '')
      );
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

    if (candidates.length === 1) {
      const match = candidates[0];
      return { speakerName: canonicalizeSpeakerName(match.speakerName), matched: match };
    }
  }

  return { speakerName: canonical };
}

/**
 * Resilient profile lookup: tries exact key first, then canonicalized key, then
 * case/punctuation-insensitive match so a line never falls back to a wrong voice actor.
 */
export function resolveCharacterProfile(
  characters: Record<string, CharacterVoiceProfile>,
  speakerName: string
): CharacterVoiceProfile | undefined {
  if (!speakerName) return characters['Narrator'];
  if (characters[speakerName]) return characters[speakerName];
  const canonical = canonicalizeSpeakerName(speakerName);
  if (characters[canonical]) return characters[canonical];
  const targetKey = normalizeSpeakerLookupKey(canonical);
  for (const [key, profile] of Object.entries(characters)) {
    if (normalizeSpeakerLookupKey(canonicalizeSpeakerName(key)) === targetKey) {
      return profile;
    }
  }
  return undefined;
}

/**
 * Rewrites every dialogue line spoken by `sourceSpeaker` across all pages so it belongs
 * to `targetSpeaker` (inheriting the target's gender/age/tone), guaranteeing one locked
 * voice across plot reveals or alias labels.
 */
export function mergeSpeakerInPages(
  pages: ComicPage[],
  sourceSpeaker: string,
  targetSpeaker: string,
  targetProfile?: CharacterVoiceProfile
): ComicPage[] {
  const srcKey = normalizeSpeakerLookupKey(canonicalizeSpeakerName(sourceSpeaker));
  const cleanTarget = canonicalizeSpeakerName(targetSpeaker);
  if (!srcKey || !cleanTarget || srcKey === normalizeSpeakerLookupKey(cleanTarget)) {
    return pages;
  }

  return pages.map((page) => {
    let pageChanged = false;
    const nextPanels = page.panels.map((panel) => {
      let panelChanged = false;
      const nextDialogue = panel.dialogue_sequence.map((line) => {
        const lineKey = normalizeSpeakerLookupKey(canonicalizeSpeakerName(line.speaker_name));
        if (lineKey !== srcKey) return line;
        panelChanged = true;
        return {
          ...line,
          speaker_name: cleanTarget,
          speaker_gender: targetProfile?.gender ?? line.speaker_gender,
          speaker_age_bracket: targetProfile?.ageBracket ?? line.speaker_age_bracket,
          speaker_gender_tone: targetProfile?.detectedTone || line.speaker_gender_tone,
        };
      });
      if (!panelChanged) return panel;
      pageChanged = true;
      return { ...panel, dialogue_sequence: nextDialogue };
    });
    return pageChanged ? { ...page, panels: nextPanels } : page;
  });
}

function pickMajorityKey<T extends string>(votes: Record<string, number>, fallback: T): T {
  let bestKey: string = fallback;
  let bestCount = -1;
  for (const [k, count] of Object.entries(votes)) {
    if (count > bestCount) {
      bestCount = count;
      bestKey = k;
    }
  }
  return bestKey as T;
}

/**
 * Reconciles detected speakers across all pages with existing user-edited voice assignments.
 * Automatically assigns distinct gender- and age-matched Neural & Gemini voices to new characters
 * while STRICTLY LOCKING already-assigned voices so characters never change voice halfway
 * through a comic or video.
 */
export function syncCharacterCast(
  pages: ComicPage[],
  existing: Record<string, CharacterVoiceProfile>,
  browserVoices: SpeechSynthesisVoice[]
): Record<string, CharacterVoiceProfile> {
  const detected = new Map<
    string,
    {
      count: number;
      genderVotes: Record<SpeakerGender, number>;
      ageVotes: Record<string, number>;
      visualTraits: string;
      tone: string;
    }
  >();

  // Build case-insensitive index of existing profiles so casing drift never creates a duplicate voice
  const existingByLookup = new Map<string, CharacterVoiceProfile>();
  for (const [name, profile] of Object.entries(existing)) {
    existingByLookup.set(normalizeSpeakerLookupKey(canonicalizeSpeakerName(name)), profile);
  }

  for (const page of pages) {
    for (const panel of page.panels) {
      for (const line of panel.dialogue_sequence) {
        const canonical = canonicalizeSpeakerName(line.speaker_name);
        const lookupKey = normalizeSpeakerLookupKey(canonical);
        const existingMatch = existingByLookup.get(lookupKey);
        const key = existingMatch ? existingMatch.speakerName : canonical;
        const g: SpeakerGender = line.speaker_gender || 'neutral';
        const a: SpeakerAgeBracket = line.speaker_age_bracket || 'middle_aged';
        const prev = detected.get(key);
        if (prev) {
          prev.count += 1;
          prev.genderVotes[g] = (prev.genderVotes[g] ?? 0) + 1;
          prev.ageVotes[a] = (prev.ageVotes[a] ?? 0) + 1;
          if (!prev.visualTraits && line.speaker_visual_traits) {
            prev.visualTraits = line.speaker_visual_traits;
          }
        } else {
          detected.set(key, {
            count: 1,
            genderVotes: {
              male: g === 'male' ? 1 : 0,
              female: g === 'female' ? 1 : 0,
              neutral: g === 'neutral' ? 1 : 0,
            },
            ageVotes: { [a]: 1 },
            visualTraits: line.speaker_visual_traits || '',
            tone: line.speaker_gender_tone || 'Neutral Narrator',
          });
        }
      }
    }
  }

  const usedKokoroCounts: Record<string, number> = {};
  const usedNeuralCounts: Record<string, number> = {};
  const usedGeminiCounts: Record<string, number> = {};

  for (const [name, profile] of Object.entries(existing)) {
    if (detected.has(name)) {
      if (profile.kokoroVoice) {
        usedKokoroCounts[profile.kokoroVoice] = (usedKokoroCounts[profile.kokoroVoice] ?? 0) + 1;
      }
      const normNeural = normalizeLegacyNeuralVoice(profile.neuralVoice);
      if (normNeural) {
        usedNeuralCounts[normNeural] = (usedNeuralCounts[normNeural] ?? 0) + 1;
      }
      if (profile.geminiVoice) {
        usedGeminiCounts[profile.geminiVoice] = (usedGeminiCounts[profile.geminiVoice] ?? 0) + 1;
      }
    }
  }

  const genderCounters: Record<SpeakerGender, number> = { male: 0, female: 0, neutral: 0 };
  const next: Record<string, CharacterVoiceProfile> = {};
  let colorIdx = 0;

  for (const [speakerName, meta] of detected.entries()) {
    const prev =
      existing[speakerName] ??
      existingByLookup.get(normalizeSpeakerLookupKey(canonicalizeSpeakerName(speakerName)));

    // Majority-vote gender (prefer confirmed male/female over neutral silhouettes)
    const resolvedGender: SpeakerGender =
      speakerName === 'Narrator'
        ? 'neutral'
        : meta.genderVotes.male > 0 || meta.genderVotes.female > 0
          ? meta.genderVotes.male >= meta.genderVotes.female
            ? 'male'
            : 'female'
          : 'neutral';
    const resolvedAge: SpeakerAgeBracket = pickMajorityKey<SpeakerAgeBracket>(
      meta.ageVotes,
      prev?.ageBracket ?? 'middle_aged'
    );

    const gIdx = genderCounters[resolvedGender];
    genderCounters[resolvedGender] += 1;

    if (prev) {
      const normalizedPrevNeural = normalizeLegacyNeuralVoice(prev.neuralVoice);
      // VOICE LOCKING RULE: Once a character has been assigned an actor voice, NEVER swap
      // their voice because a later page guessed a slightly different ageBracket or tone.
      // Only auto-upgrade if the character previously had an unconfirmed 'neutral' silhouette
      // and now has a confirmed 'male'/'female' gender (and was not manually overridden).
      const confirmedGenderFromNeutral =
        !prev.manualVoiceOverride &&
        speakerName !== 'Narrator' &&
        prev.gender === 'neutral' &&
        resolvedGender !== 'neutral';
      const missingKokoro = !prev.kokoroVoice;
      const missingNeural = !normalizedPrevNeural;

      if (confirmedGenderFromNeutral || missingKokoro || missingNeural) {
        if (confirmedGenderFromNeutral) {
          if (prev.kokoroVoice && (usedKokoroCounts[prev.kokoroVoice] ?? 0) > 0) {
            usedKokoroCounts[prev.kokoroVoice] -= 1;
          }
          if (normalizedPrevNeural && (usedNeuralCounts[normalizedPrevNeural] ?? 0) > 0) {
            usedNeuralCounts[normalizedPrevNeural] -= 1;
          }
          if (prev.geminiVoice && (usedGeminiCounts[prev.geminiVoice] ?? 0) > 0) {
            usedGeminiCounts[prev.geminiVoice] -= 1;
          }
        }
        const allocation = allocateVoiceForCharacter(
          speakerName,
          resolvedGender,
          resolvedAge,
          meta.tone,
          meta.visualTraits || prev.visualTraits,
          usedKokoroCounts,
          usedNeuralCounts,
          usedGeminiCounts,
          gIdx
        );
        next[speakerName] = {
          ...prev,
          speakerName,
          lineCount: meta.count,
          gender: confirmedGenderFromNeutral ? resolvedGender : prev.gender,
          ageBracket: prev.ageBracket || resolvedAge,
          visualTraits: meta.visualTraits || prev.visualTraits,
          detectedTone: prev.detectedTone || meta.tone,
          kokoroVoice: confirmedGenderFromNeutral
            ? allocation.kokoroVoice
            : prev.kokoroVoice || allocation.kokoroVoice,
          neuralVoice: confirmedGenderFromNeutral
            ? allocation.neuralVoice
            : normalizedPrevNeural || allocation.neuralVoice,
          geminiVoice: confirmedGenderFromNeutral ? allocation.geminiVoice : prev.geminiVoice,
          stylePrompt: confirmedGenderFromNeutral ? allocation.style : prev.stylePrompt,
          rate: confirmedGenderFromNeutral ? allocation.rate : prev.rate,
          pitch: confirmedGenderFromNeutral ? allocation.pitch : prev.pitch,
          webSpeechVoiceURI:
            prev.webSpeechVoiceURI ||
            pickWebSpeechVoiceURI(resolvedGender, resolvedAge, gIdx, browserVoices),
        };
      } else {
        // Keep the exact locked actor voice untouched across all subsequent pages!
        next[speakerName] = {
          ...prev,
          speakerName,
          lineCount: meta.count,
          visualTraits: meta.visualTraits || prev.visualTraits,
          neuralVoice: normalizedPrevNeural || prev.neuralVoice,
          webSpeechVoiceURI:
            prev.webSpeechVoiceURI ||
            pickWebSpeechVoiceURI(prev.gender, prev.ageBracket, gIdx, browserVoices),
        };
      }
    } else {
      const allocation = allocateVoiceForCharacter(
        speakerName,
        resolvedGender,
        resolvedAge,
        meta.tone,
        meta.visualTraits,
        usedKokoroCounts,
        usedNeuralCounts,
        usedGeminiCounts,
        gIdx
      );

      next[speakerName] = {
        speakerName,
        gender: resolvedGender,
        ageBracket: resolvedAge,
        visualTraits: meta.visualTraits,
        detectedTone: meta.tone,
        lineCount: meta.count,
        color: SPEAKER_COLORS[colorIdx % SPEAKER_COLORS.length],
        kokoroVoice: allocation.kokoroVoice,
        neuralVoice: allocation.neuralVoice,
        geminiVoice: allocation.geminiVoice,
        stylePrompt: allocation.style,
        webSpeechVoiceURI: pickWebSpeechVoiceURI(resolvedGender, resolvedAge, gIdx, browserVoices),
        rate: allocation.rate,
        pitch: allocation.pitch,
        manualVoiceOverride: false,
      };
    }
    colorIdx += 1;
  }

  return next;
}

/**
 * Re-runs visual gender & age auto-casting from scratch across all detected speakers,
 * clearing manual voice overrides so every character receives an optimal distinct voice.
 */
export function recastAllCharacters(
  pages: ComicPage[],
  browserVoices: SpeechSynthesisVoice[]
): Record<string, CharacterVoiceProfile> {
  return syncCharacterCast(pages, {}, browserVoices);
}
