import { md5 } from 'js-md5';
import {
  GEMINI_TTS_DEFAULT_VOICE,
  GEMINI_TTS_VOICE_NAMES,
  isGeminiTTSVoice,
} from '@/libs/geminiTTSConfig';
import { SpeakerVoiceProfile, TTSMark } from './types';

const NARRATOR_SPEAKER_ID = 'narrator';

const STRUCTURAL_LABELS = new Set([
  'ACT',
  'SCENE',
  'CHAPTER',
  'BOOK',
  'PART',
  'PROLOGUE',
  'EPILOGUE',
]);
const HEADING_PREFIXES = new Set(['THE', 'A', 'AN']);

const normalizeWhitespace = (text: string) => text.replace(/\s+/g, ' ').trim();

export const normalizeSpeakerId = (speaker: string) =>
  normalizeWhitespace(speaker)
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const normalizeSpeakerDisplayName = (speaker: string) => {
  const text = normalizeWhitespace(speaker).replace(/\.$/, '');
  return text || 'Narrator';
};

export const getNarratorVoice = (selectedVoice?: string) =>
  selectedVoice && isGeminiTTSVoice(selectedVoice) ? selectedVoice : GEMINI_TTS_DEFAULT_VOICE;

export const isNarratorSpeaker = (speaker?: string) => {
  const normalized = normalizeSpeakerId(speaker || '');
  return !normalized || ['narrator', 'narration', 'default'].includes(normalized);
};

export const isStageDirectionText = (text: string) => {
  const trimmed = normalizeWhitespace(text);
  if (!trimmed) return false;
  if (/^[\[(].+[\])]$/.test(trimmed)) return true;
  return /^(enter|exit|exeunt|re-enter|reenter)\b/i.test(trimmed);
};

export const isStructuralScriptLabel = (text: string) => {
  const trimmed = normalizeWhitespace(text).replace(/[.:]$/, '');
  if (!trimmed) return false;
  const firstWord = trimmed.split(/\s+/)[0]?.toUpperCase() || '';
  return STRUCTURAL_LABELS.has(firstWord);
};

export const parseSpeakerFromScriptText = (
  text: string,
): { speakerId: string; displayName: string } | null => {
  const trimmed = normalizeWhitespace(text);
  if (!trimmed || isStageDirectionText(trimmed) || isStructuralScriptLabel(trimmed)) {
    return null;
  }

  const match = trimmed.match(/^([A-Z][A-Z0-9'\u2019 -]{1,42})\.$/);
  if (!match?.[1]) return null;

  const displayName = normalizeSpeakerDisplayName(match[1]);
  const words = displayName.toUpperCase().split(/\s+/).filter(Boolean);
  const speakerId = normalizeSpeakerId(displayName);
  if (
    !speakerId ||
    STRUCTURAL_LABELS.has(displayName.toUpperCase()) ||
    HEADING_PREFIXES.has(words[0] || '') ||
    words.length > 3
  ) {
    return null;
  }

  return { speakerId, displayName };
};

export const parseSpeakerFromMark = (
  mark: TTSMark,
): { speakerId: string; displayName: string } | null => {
  const metadataSpeaker = mark.speakerId || mark.speaker;
  if (!metadataSpeaker || isNarratorSpeaker(metadataSpeaker)) return null;

  const displayName = normalizeSpeakerDisplayName(mark.speaker || metadataSpeaker);
  const speakerId = normalizeSpeakerId(metadataSpeaker);
  if (!speakerId) return null;

  return { speakerId, displayName };
};

export const applySpeakerAttribution = (marks: TTSMark[]): TTSMark[] => {
  let currentScriptSpeaker: { speakerId: string; displayName: string } | null = null;

  return marks.map((mark) => {
    const metadataSpeaker = parseSpeakerFromMark(mark);
    if (metadataSpeaker) {
      currentScriptSpeaker = metadataSpeaker;
      return {
        ...mark,
        speaker: metadataSpeaker.displayName,
        speakerId: metadataSpeaker.speakerId,
        speakerRole: 'character',
      };
    }

    const scriptSpeaker = parseSpeakerFromScriptText(mark.text);
    if (scriptSpeaker) {
      currentScriptSpeaker = scriptSpeaker;
      return {
        ...mark,
        speaker: 'Narrator',
        speakerId: NARRATOR_SPEAKER_ID,
        speakerRole: 'narrator',
      };
    }

    if (isStructuralScriptLabel(mark.text)) {
      currentScriptSpeaker = null;
      return {
        ...mark,
        speaker: 'Narrator',
        speakerId: NARRATOR_SPEAKER_ID,
        speakerRole: 'narrator',
      };
    }

    if (isStageDirectionText(mark.text)) {
      return {
        ...mark,
        speaker: 'Narrator',
        speakerId: NARRATOR_SPEAKER_ID,
        speakerRole: 'narrator',
      };
    }

    if (currentScriptSpeaker) {
      return {
        ...mark,
        speaker: currentScriptSpeaker.displayName,
        speakerId: currentScriptSpeaker.speakerId,
        speakerRole: 'character',
      };
    }

    return {
      ...mark,
      speakerId: NARRATOR_SPEAKER_ID,
      speakerRole: 'narrator',
    };
  });
};

export const buildSpeakerVoiceMap = (
  marks: TTSMark[],
  selectedNarratorVoice?: string,
): SpeakerVoiceProfile[] => {
  const narratorVoice = getNarratorVoice(selectedNarratorVoice);
  const voicesWithoutNarrator = GEMINI_TTS_VOICE_NAMES.filter((voice) => voice !== narratorVoice);
  const characterVoices = voicesWithoutNarrator.length
    ? voicesWithoutNarrator
    : GEMINI_TTS_VOICE_NAMES;
  const characters = new Map<string, string>();

  for (const mark of marks) {
    if (mark.speakerRole !== 'character' || !mark.speakerId) continue;
    if (!characters.has(mark.speakerId)) {
      characters.set(mark.speakerId, mark.speaker || mark.speakerId);
    }
  }

  const profiles: SpeakerVoiceProfile[] = [
    {
      speakerId: NARRATOR_SPEAKER_ID,
      displayName: 'Narrator',
      geminiVoiceName: narratorVoice,
      role: 'narrator',
    },
  ];

  const sortedCharacters = [...characters.entries()].sort(([a], [b]) => a.localeCompare(b));
  sortedCharacters.forEach(([speakerId, displayName], index) => {
    profiles.push({
      speakerId,
      displayName,
      geminiVoiceName: characterVoices[index % characterVoices.length] || narratorVoice,
      role: 'character',
    });
  });

  return profiles;
};

export const getVoiceForSpeaker = (
  mark: TTSMark,
  profiles: SpeakerVoiceProfile[],
  selectedNarratorVoice?: string,
) => {
  const speakerId = mark.speakerRole === 'character' ? mark.speakerId : NARRATOR_SPEAKER_ID;
  const profile = profiles.find((profile) => profile.speakerId === speakerId);
  return profile?.geminiVoiceName || getNarratorVoice(selectedNarratorVoice);
};

export const getSpeakerVoiceProfileHash = (profiles: SpeakerVoiceProfile[]) =>
  md5(
    JSON.stringify(
      profiles.map((profile) => ({
        speakerId: profile.speakerId,
        displayName: profile.displayName,
        geminiVoiceName: profile.geminiVoiceName,
        role: profile.role,
      })),
    ),
  );
