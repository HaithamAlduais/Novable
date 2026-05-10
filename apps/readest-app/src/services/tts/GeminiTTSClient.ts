import { getUserLocale } from '@/utils/misc';
import { parseSSMLMarks } from '@/utils/ssml';
import {
  GeminiSpeechTTS,
  GeminiTTSPayload,
  GEMINI_TTS_DEFAULT_VOICE,
  isGeminiTTSVoice,
} from '@/libs/geminiTTS';
import { TTSClient, TTSMessageEvent } from './TTSClient';
import { SpeakerVoiceProfile, TTSGranularity, TTSMark, TTSVoice, TTSVoicesGroup } from './types';
import { TTSController } from './TTSController';
import { TTSUtils } from './TTSUtils';
import { applySpeakerAttribution, buildSpeakerVoiceMap, getVoiceForSpeaker } from './speaker';

const FALLBACK_CLEANUP_TIMEOUT_MS = 250;
const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class GeminiTTSClient implements TTSClient {
  name = 'gemini-tts';
  initialized = false;
  controller?: TTSController;

  #voices: TTSVoice[] = GeminiSpeechTTS.voices.map((voice) => ({ ...voice }));
  #primaryLang = 'en';
  #speakingLang = '';
  #currentVoiceId = GEMINI_TTS_DEFAULT_VOICE;
  #rate = 1.0;
  #speakerVoiceProfiles: SpeakerVoiceProfile[] = [];
  #sectionSpeakerMarks: TTSMark[] = [];
  #sectionSpeakerCursor = 0;
  #preparedAudioLookup: ((payload: GeminiTTSPayload) => Promise<string | null>) | null = null;

  #geminiTTS: GeminiSpeechTTS | null = null;
  #audioElement: HTMLAudioElement | null = null;
  #pendingPlayPromise: Promise<void> | null = null;
  #pendingPlayToken: object | null = null;
  #isPlaying = false;
  #isStopping = false;
  #isCancelling = false;
  #isFallingBack = false;
  #expectingPlayInterruption = false;
  #pausedAt = 0;
  #startedAt = 0;
  #fadeCompensation: number | null = null;

  constructor(controller?: TTSController) {
    this.controller = controller;
  }

  async init() {
    this.#geminiTTS = new GeminiSpeechTTS();
    this.#voices = GeminiSpeechTTS.voices.map((voice) => ({ ...voice }));
    this.initialized = true;
    return this.initialized;
  }

  getPayload = (lang: string, text: string, voice: string, speaker?: string) => {
    return {
      lang,
      text,
      voice,
      rate: this.#rate,
      speaker,
    } as GeminiTTSPayload;
  };

  getVoiceIdFromMark = async (mark: TTSMark, profiles = this.#speakerVoiceProfiles) => {
    if (profiles.length) {
      return getVoiceForSpeaker(mark, profiles, this.#currentVoiceId);
    }

    const preferredVoiceId = TTSUtils.getPreferredVoice(this.name, mark.language);
    const preferredVoice = this.#voices.find((voice) => voice.id === preferredVoiceId);
    if (preferredVoice) return preferredVoice.id;

    return this.#currentVoiceId || GEMINI_TTS_DEFAULT_VOICE;
  };

  setSpeakerVoiceProfiles(profiles: SpeakerVoiceProfile[]) {
    this.#speakerVoiceProfiles = profiles.map((profile) => ({ ...profile }));
  }

  setSectionSpeakerMarks(marks: TTSMark[]) {
    this.#sectionSpeakerMarks = marks.map((mark) => ({ ...mark }));
    this.#sectionSpeakerCursor = 0;
  }

  setPreparedAudioLookup(
    lookup: ((payload: GeminiTTSPayload) => Promise<string | null>) | null | undefined,
  ) {
    this.#preparedAudioLookup = lookup || null;
  }

  #applySectionSpeakerMarks(marks: TTSMark[]) {
    if (!this.#sectionSpeakerMarks.length) return marks;

    let cursor = this.#sectionSpeakerCursor;
    const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
    const matchedMarks = marks.map((mark) => {
      const text = normalize(mark.text);
      let matchIndex = this.#sectionSpeakerMarks.findIndex(
        (sectionMark, index) => index >= cursor && normalize(sectionMark.text) === text,
      );
      if (matchIndex < 0) {
        matchIndex = this.#sectionSpeakerMarks.findIndex(
          (sectionMark) => normalize(sectionMark.text) === text,
        );
      }
      if (matchIndex < 0) return mark;

      const sectionMark = this.#sectionSpeakerMarks[matchIndex]!;
      cursor = matchIndex + 1;
      return {
        ...mark,
        speaker: sectionMark.speaker,
        speakerId: sectionMark.speakerId,
        speakerRole: sectionMark.speakerRole,
      };
    });
    this.#sectionSpeakerCursor = cursor;
    return matchedMarks;
  }

  #getErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  #isExpectedPlayInterruption(error: unknown) {
    if (
      !this.#isStopping &&
      !this.#isCancelling &&
      !this.#isFallingBack &&
      !this.#expectingPlayInterruption
    ) {
      return false;
    }

    const name = error instanceof Error ? error.name : '';
    const message = this.#getErrorMessage(error);
    return (
      name === 'AbortError' ||
      /abort/i.test(message) ||
      /interrupted/i.test(message) ||
      /new load request/i.test(message) ||
      /media was removed/i.test(message)
    );
  }

  async #waitForPendingPlay(timeoutMs = FALLBACK_CLEANUP_TIMEOUT_MS) {
    const pendingPlayPromise = this.#pendingPlayPromise;
    if (!pendingPlayPromise) return;

    await Promise.race([
      pendingPlayPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  #clearAudioElement(audio: HTMLAudioElement) {
    this.#isPlaying = false;
    this.#pausedAt = 0;
    this.#startedAt = 0;
    audio.onended = null;
    audio.onerror = null;
    audio.removeAttribute('src');
    if (this.#audioElement === audio) {
      this.#audioElement = null;
    }
  }

  async #cleanupAudio({
    stopping = false,
    cancelling = false,
    fallingBack = false,
    timeoutMs = FALLBACK_CLEANUP_TIMEOUT_MS,
  }: {
    stopping?: boolean;
    cancelling?: boolean;
    fallingBack?: boolean;
    timeoutMs?: number;
  } = {}) {
    const audio = this.#audioElement;
    if (!audio) return;

    this.#isStopping = this.#isStopping || stopping;
    this.#isCancelling = this.#isCancelling || cancelling;
    this.#isFallingBack = this.#isFallingBack || fallingBack;
    this.#expectingPlayInterruption = this.#expectingPlayInterruption || !!this.#pendingPlayPromise;
    this.#isPlaying = false;
    this.#pausedAt = 0;
    this.#startedAt = 0;

    try {
      audio.pause();
      await this.#waitForPendingPlay(timeoutMs);
    } catch (error) {
      if (!this.#isExpectedPlayInterruption(error)) {
        console.warn('Gemini TTS cleanup failed while waiting for playback:', error);
      }
    } finally {
      this.#clearAudioElement(audio);
      this.#isStopping = false;
      this.#isCancelling = false;
      this.#isFallingBack = false;
      if (!this.#pendingPlayPromise) {
        this.#expectingPlayInterruption = false;
      }
    }
  }

  async cleanupForFallback(timeoutMs = FALLBACK_CLEANUP_TIMEOUT_MS) {
    await this.#cleanupAudio({ fallingBack: true, timeoutMs });
  }

  #dispatchSynthesisState(state: {
    active: boolean;
    markIndex?: number;
    markTotal?: number;
    textLength?: number;
  }) {
    this.controller?.dispatchSynthesisState({
      engine: this.name,
      ...state,
    });
  }

  async *speak(ssml: string, signal: AbortSignal, preload = false) {
    const { marks: parsedMarks } = parseSSMLMarks(ssml, this.#primaryLang);
    const marks = this.#applySectionSpeakerMarks(applySpeakerAttribution(parsedMarks));
    const voiceProfiles = this.#speakerVoiceProfiles.length
      ? this.#speakerVoiceProfiles
      : buildSpeakerVoiceMap(marks, this.#currentVoiceId);

    if (preload) {
      const maxImmediate = 2;
      for (let i = 0; i < Math.min(maxImmediate, marks.length); i++) {
        if (signal.aborted) break;
        const mark = marks[i]!;
        const voiceId = await this.getVoiceIdFromMark(mark, voiceProfiles);
        const payload = this.getPayload(mark.language, mark.text, voiceId, mark.speaker);
        await this.#geminiTTS?.createAudioUrl(payload).catch((err) => {
          console.warn('Error preloading Gemini TTS mark', i, err);
        });
      }
      if (marks.length > maxImmediate) {
        (async () => {
          for (let i = maxImmediate; i < marks.length; i++) {
            try {
              if (signal.aborted) break;
              const mark = marks[i]!;
              const voiceId = await this.getVoiceIdFromMark(mark, voiceProfiles);
              const payload = this.getPayload(mark.language, mark.text, voiceId, mark.speaker);
              await this.#geminiTTS?.createAudioUrl(payload);
            } catch (err) {
              console.warn('Error preloading Gemini TTS mark (bg)', i, err);
            }
          }
        })();
      }

      yield {
        code: 'end',
        message: 'Preload finished',
      } as TTSMessageEvent;

      return;
    }

    await this.stopInternal();

    for (let markIndex = 0; markIndex < marks.length; markIndex++) {
      const mark = marks[markIndex]!;
      this.controller?.dispatchSpeakMark(mark);
      let abortHandler: null | (() => void) = null;
      try {
        const voiceId = await this.getVoiceIdFromMark(mark, voiceProfiles);
        this.#speakingLang = mark.language;
        const payload = this.getPayload(mark.language, mark.text, voiceId, mark.speaker);
        const synthesisStartedAt = nowMs();
        this.#dispatchSynthesisState({
          active: true,
          markIndex: markIndex + 1,
          markTotal: marks.length,
          textLength: mark.text.length,
        });
        let audioUrl = await this.#preparedAudioLookup?.(payload).catch((error) => {
          console.warn('[Gemini TTS] Prepared audio lookup failed:', error);
          return null;
        });
        if (!audioUrl) {
          audioUrl = await this.#geminiTTS?.createAudioUrl(payload);
        }
        this.#dispatchSynthesisState({
          active: false,
          markIndex: markIndex + 1,
          markTotal: marks.length,
          textLength: mark.text.length,
        });
        console.info(
          `[Gemini TTS] synthesis ready in ${(nowMs() - synthesisStartedAt).toFixed(0)}ms (mark ${
            markIndex + 1
          }/${marks.length}, ${mark.text.length} chars)`,
        );
        if (signal.aborted) {
          yield { code: 'error', message: 'Aborted' } as TTSMessageEvent;
          break;
        }
        if (!audioUrl) {
          throw new Error('Gemini TTS did not return an audio URL');
        }

        yield {
          code: 'boundary',
          message: `Start chunk: ${mark.name}`,
          mark: mark.name,
        } as TTSMessageEvent;

        if (!this.#audioElement) {
          this.#audioElement = new Audio();
        }
        const audio = this.#audioElement;
        audio.setAttribute('x-webkit-airplay', 'deny');
        audio.preload = 'auto';

        const result = await new Promise<TTSMessageEvent>((resolve) => {
          let resolved = false;
          const resolveOnce = (event: TTSMessageEvent) => {
            if (resolved) return;
            resolved = true;
            resolve(event);
          };
          const cleanUp = () => {
            this.#clearAudioElement(audio);
          };
          const handleEnded = () => {
            cleanUp();
            resolveOnce({ code: 'end', message: `Chunk finished: ${mark.name}` });
          };

          abortHandler = () => {
            this.#isCancelling = true;
            void this.#cleanupAudio({ cancelling: true });
            resolveOnce({ code: 'error', message: 'Aborted' });
          };
          if (signal.aborted) {
            abortHandler();
            return;
          } else {
            signal.addEventListener('abort', abortHandler);
          }
          audio.onended = handleEnded;
          audio.onerror = (e) => {
            cleanUp();
            console.warn('Gemini TTS audio playback error:', e);
            resolveOnce({ code: 'error', message: 'Audio playback error' });
          };
          this.#isPlaying = true;
          audio.src = audioUrl || '';
          audio.playbackRate = this.#rate;
          const playToken = {};
          this.#pendingPlayToken = playToken;
          const playbackStartedAt = nowMs();
          const playPromise = audio
            .play()
            .then(() => {
              console.info(
                `[Gemini TTS] client playback started in ${(nowMs() - playbackStartedAt).toFixed(
                  0,
                )}ms`,
              );
            })
            .catch((err) => {
              if (this.#isExpectedPlayInterruption(err)) {
                resolveOnce({ code: 'error', message: 'Aborted' });
                return;
              }

              cleanUp();
              const message = this.#getErrorMessage(err);
              console.warn('Failed to play Gemini TTS audio:', err);
              resolveOnce({ code: 'error', message: 'Playback failed: ' + message });
            })
            .finally(() => {
              if (this.#pendingPlayToken === playToken) {
                this.#pendingPlayPromise = null;
                this.#pendingPlayToken = null;
              }
              if (!this.#pendingPlayPromise) {
                this.#expectingPlayInterruption = false;
              }
            });
          this.#pendingPlayPromise = playPromise;
        });
        yield result;
      } catch (error) {
        this.#dispatchSynthesisState({
          active: false,
          markIndex: markIndex + 1,
          markTotal: marks.length,
          textLength: mark.text.length,
        });
        const message = error instanceof Error ? error.message : String(error);
        console.warn('Gemini TTS error for mark:', mark.text, message);
        yield { code: 'error', message } as TTSMessageEvent;
        break;
      } finally {
        if (abortHandler) {
          signal.removeEventListener('abort', abortHandler);
        }
      }
    }
    await this.stopInternal();
  }

  async pause() {
    if (!this.#isPlaying || !this.#audioElement) return true;
    this.#pausedAt = this.#audioElement.currentTime - this.#startedAt;
    await this.#audioElement.pause();
    this.#isPlaying = false;
    return true;
  }

  #getFadeCompensation() {
    if (this.#fadeCompensation !== null) return this.#fadeCompensation;

    const userAgent = navigator.userAgent;
    const isSafari = /Safari/.test(userAgent) && !/Chrome/.test(userAgent);
    const isIOS = /iPad|iPhone|iPod/.test(userAgent);
    this.#fadeCompensation = isSafari || isIOS ? 0.2 : 0.0;
    return this.#fadeCompensation;
  }

  async resume() {
    if (this.#isPlaying || !this.#audioElement) return true;
    const fadeCompensation = this.#getFadeCompensation();
    this.#audioElement.currentTime = Math.max(0, this.#audioElement.currentTime - fadeCompensation);
    const playToken = {};
    this.#pendingPlayToken = playToken;
    const playPromise = this.#audioElement
      .play()
      .catch((error) => {
        if (this.#isExpectedPlayInterruption(error)) return;
        throw error;
      })
      .finally(() => {
        if (this.#pendingPlayToken === playToken) {
          this.#pendingPlayPromise = null;
          this.#pendingPlayToken = null;
        }
        if (!this.#pendingPlayPromise) {
          this.#expectingPlayInterruption = false;
        }
      });
    this.#pendingPlayPromise = playPromise;
    await playPromise;
    this.#isPlaying = true;
    this.#startedAt = this.#audioElement.currentTime - this.#pausedAt;
    return true;
  }

  async stop() {
    await this.stopInternal();
  }

  private async stopInternal() {
    await this.#cleanupAudio({ stopping: true });
  }

  async setRate(rate: number) {
    this.#rate = rate;
  }

  async setPitch(_pitch: number) {
    // Gemini TTS voice pitch is controlled by the selected voice/prompt, not this client.
  }

  async setVoice(voice: string) {
    if (isGeminiTTSVoice(voice)) {
      this.#currentVoiceId = voice;
      this.#speakerVoiceProfiles = [];
      this.#sectionSpeakerMarks = [];
      this.#sectionSpeakerCursor = 0;
      this.#preparedAudioLookup = null;
    }
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    return this.#voices.map((voice) => ({
      ...voice,
      disabled: !this.initialized,
    }));
  }

  async getVoices(lang: string) {
    const locale = lang === 'en' ? getUserLocale(lang) || lang : lang;
    const voices = this.#voices.map((voice) => ({
      ...voice,
      lang: locale,
      disabled: !this.initialized,
    }));

    const voicesGroup: TTSVoicesGroup = {
      id: 'gemini-tts',
      name: 'Gemini TTS',
      voices: voices.sort(TTSUtils.sortVoicesFunc),
      disabled: !this.initialized || voices.length === 0,
    };

    return [voicesGroup];
  }

  setPrimaryLang(lang: string) {
    this.#primaryLang = lang;
  }

  getGranularities(): TTSGranularity[] {
    return ['sentence'];
  }

  getVoiceId(): string {
    return this.#currentVoiceId;
  }

  getSpeakingLang(): string {
    return this.#speakingLang;
  }

  async shutdown(): Promise<void> {
    await this.stopInternal();
    this.initialized = false;
    this.#audioElement = null;
    this.#voices = [];
  }
}
