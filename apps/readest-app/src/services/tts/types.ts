export type TTSGranularity = 'sentence' | 'word';

export type TTSMediaMetadataMode = 'sentence' | 'paragraph' | 'chapter';

export type TTSHighlightOptions = {
  style: 'highlight' | 'underline' | 'strikethrough' | 'squiggly' | 'outline';
  color: string;
};

export type TTSVoice = {
  id: string;
  name: string;
  lang: string;
  disabled?: boolean;
};

export type TTSVoicesGroup = {
  id: string;
  name: string;
  voices: TTSVoice[];
  disabled?: boolean;
};

export type TTSMark = {
  offset: number;
  name: string;
  text: string;
  language: string;
  speaker?: string;
  speakerId?: string;
  speakerRole?: 'narrator' | 'character';
};

export type SpeakerVoiceProfile = {
  speakerId: string;
  displayName: string;
  geminiVoiceName: string;
  role: 'narrator' | 'character';
};

export type TTSPreparedAudioState = {
  status: 'idle' | 'generating' | 'ready' | 'error';
  sectionLabel?: string;
  generated?: number;
  total?: number;
  error?: string;
};
