export const GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview';
export const GEMINI_TTS_DEFAULT_VOICE = 'Kore';

export const GEMINI_TTS_VOICE_NAMES = [
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Leda',
  'Orus',
  'Aoede',
  'Callirrhoe',
  'Autonoe',
  'Enceladus',
  'Iapetus',
  'Umbriel',
  'Algieba',
  'Despina',
  'Erinome',
  'Algenib',
  'Rasalgethi',
  'Laomedeia',
  'Achernar',
  'Alnilam',
  'Schedar',
  'Gacrux',
  'Pulcherrima',
  'Achird',
  'Zubenelgenubi',
  'Vindemiatrix',
  'Sadachbia',
  'Sadaltager',
  'Sulafat',
] as const;

export type GeminiTTSVoiceName = (typeof GEMINI_TTS_VOICE_NAMES)[number];

export const isGeminiTTSVoice = (voice: string): voice is GeminiTTSVoiceName => {
  return (GEMINI_TTS_VOICE_NAMES as readonly string[]).includes(voice);
};

const normalizeSpeaker = (speaker: string) => speaker.trim().toLowerCase();

const hashSpeaker = (speaker: string) => {
  let hash = 0;
  for (const char of normalizeSpeaker(speaker)) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash;
};

export const getGeminiVoiceForSpeaker = (
  speaker: string | undefined,
  narratorVoice = GEMINI_TTS_DEFAULT_VOICE,
) => {
  const normalized = normalizeSpeaker(speaker || '');
  if (!normalized || ['narrator', 'narration', 'default'].includes(normalized)) {
    return isGeminiTTSVoice(narratorVoice) ? narratorVoice : GEMINI_TTS_DEFAULT_VOICE;
  }

  const speakerVoices = GEMINI_TTS_VOICE_NAMES.filter(
    (voice) => voice !== GEMINI_TTS_DEFAULT_VOICE,
  );
  return speakerVoices[hashSpeaker(normalized) % speakerVoices.length]!;
};
