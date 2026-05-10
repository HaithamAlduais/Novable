import { FoliateView } from '@/types/view';
import { AppService } from '@/types/system';
import { filterSSMLWithLang, parseSSMLMarks } from '@/utils/ssml';
import { Overlayer } from 'foliate-js/overlayer.js';
import { GeminiTTSPayload } from '@/libs/geminiTTS';
import {
  SpeakerVoiceProfile,
  TTSGranularity,
  TTSHighlightOptions,
  TTSMark,
  TTSPreparedAudioState,
  TTSVoice,
} from './types';
import { createRejectFilter } from '@/utils/node';
import { WebSpeechClient } from './WebSpeechClient';
import { NativeTTSClient } from './NativeTTSClient';
import { EdgeTTSClient } from './EdgeTTSClient';
import { GeminiTTSClient } from './GeminiTTSClient';
import { TTSUtils } from './TTSUtils';
import { TTSClient, TTSMessageEvent } from './TTSClient';
import { isValidLang } from '@/utils/lang';
import {
  collectSectionTTSMarks,
  createGeminiSectionSynthesizer,
  createSectionAudioContext,
  CurrentTocSection,
  deletePreparedSectionAudio,
  extractCurrentTocSection,
  generateSectionAudio,
  getPreparedSectionAudio,
  PreparedAudioSignature,
  PreparedSectionAudio,
} from './preparedSectionAudio';

type TTSControllerOptions = {
  bookHash?: string;
  getCurrentSectionHref?: () => string | undefined;
};

type SectionAudioContext = {
  section: CurrentTocSection;
  marks: TTSMark[];
  speakerVoiceProfiles: SpeakerVoiceProfile[];
  signature: PreparedAudioSignature;
  preparedAudio: PreparedSectionAudio | null;
};

export type TTSSynthesisState = {
  active: boolean;
  engine: string;
  markIndex?: number;
  markTotal?: number;
  textLength?: number;
};

type TTSState =
  | 'stopped'
  | 'playing'
  | 'paused'
  | 'stop-paused'
  | 'backward-paused'
  | 'forward-paused'
  | 'setrate-paused'
  | 'setvoice-paused';

const HIGHLIGHT_KEY = 'tts-highlight';

export class TTSController extends EventTarget {
  appService: AppService | null = null;
  view: FoliateView;
  isAuthenticated: boolean = false;
  preprocessCallback?: (ssml: string) => Promise<string>;
  onSectionChange?: (sectionIndex: number) => Promise<void>;
  #nossmlCnt: number = 0;
  #currentSpeakAbortController: AbortController | null = null;
  #currentSpeakPromise: Promise<void> | null = null;
  #availableClients: TTSClient[] = [];
  #geminiCooldownUntil = 0;
  #bookHash?: string;
  #getCurrentSectionHref?: () => string | undefined;
  #sectionAudioContext: SectionAudioContext | null = null;
  #isPreparingSectionAudio = false;

  #ttsSectionIndex: number = -1;

  state: TTSState = 'stopped';
  ttsLang: string = '';
  ttsRate: number = 1.0;
  ttsClient: TTSClient;
  ttsGeminiClient: TTSClient;
  ttsWebClient: TTSClient;
  ttsEdgeClient: TTSClient;
  ttsNativeClient: TTSClient | null = null;
  ttsGeminiVoices: TTSVoice[] = [];
  ttsWebVoices: TTSVoice[] = [];
  ttsEdgeVoices: TTSVoice[] = [];
  ttsNativeVoices: TTSVoice[] = [];
  ttsTargetLang: string = '';

  options: TTSHighlightOptions = { style: 'highlight', color: 'gray' };

  constructor(
    appService: AppService | null,
    view: FoliateView,
    isAuthenticated: boolean = false,
    preprocessCallback?: (ssml: string) => Promise<string>,
    onSectionChange?: (sectionIndex: number) => Promise<void>,
    options: TTSControllerOptions = {},
  ) {
    super();
    this.ttsGeminiClient = new GeminiTTSClient(this);
    this.ttsWebClient = new WebSpeechClient(this);
    this.ttsEdgeClient = new EdgeTTSClient(this, appService);
    // TODO: implement native TTS client for iOS and PC
    if (appService?.isAndroidApp) {
      this.ttsNativeClient = new NativeTTSClient(this);
    }
    this.ttsClient = this.ttsWebClient;
    this.appService = appService;
    this.view = view;
    this.isAuthenticated = isAuthenticated;
    this.preprocessCallback = preprocessCallback;
    this.onSectionChange = onSectionChange;
    this.#bookHash = options.bookHash;
    this.#getCurrentSectionHref = options.getCurrentSectionHref;
  }

  async init() {
    const availableClients = [];
    if (await this.ttsGeminiClient.init()) {
      availableClients.push(this.ttsGeminiClient);
    }
    if (await this.ttsEdgeClient.init()) {
      availableClients.push(this.ttsEdgeClient);
    }
    if (this.ttsNativeClient && (await this.ttsNativeClient.init())) {
      availableClients.push(this.ttsNativeClient);
      this.ttsNativeVoices = await this.ttsNativeClient.getAllVoices();
    }
    if (await this.ttsWebClient.init()) {
      availableClients.push(this.ttsWebClient);
    }
    this.#availableClients = availableClients;
    this.ttsClient = availableClients[0] || this.ttsWebClient;
    const preferredClientName = TTSUtils.getPreferredClient();
    if (preferredClientName) {
      const preferredClient = availableClients.find(
        (client) => client.name === preferredClientName,
      );
      if (preferredClient) {
        this.ttsClient = preferredClient;
      }
    }
    this.ttsWebVoices = await this.ttsWebClient.getAllVoices();
    this.ttsGeminiVoices = await this.ttsGeminiClient.getAllVoices();
    this.ttsEdgeVoices = await this.ttsEdgeClient.getAllVoices();
  }

  #getPrimaryContent() {
    const contents = this.view.renderer.getContents();
    const primaryIndex = this.view.renderer.primaryIndex;
    return (contents.find((x) => x.index === primaryIndex) ?? contents[0]) as
      | {
          doc: Document;
          index?: number;
          overlayer?: Overlayer;
        }
      | undefined;
  }

  #getHighlighter() {
    return (range: Range) => {
      const content = this.#getPrimaryContent();
      if (!content) return;
      const { doc, index, overlayer } = content;
      if (!doc || index === undefined || index !== this.#ttsSectionIndex) {
        return;
      }
      try {
        const cfi = this.view.getCFI(index, range);
        const visibleRange = this.view.resolveCFI(cfi).anchor(doc);
        const { style, color } = this.options;
        overlayer?.remove(HIGHLIGHT_KEY);
        overlayer?.add(HIGHLIGHT_KEY, visibleRange, Overlayer[style], { color });
      } catch (e) {
        console.error('Failed to highlight range', e);
      }
    };
  }

  #clearHighlighter() {
    const content = this.#getPrimaryContent();
    const overlayer = content?.overlayer as Overlayer | undefined;
    overlayer?.remove(HIGHLIGHT_KEY);
  }

  #getGeminiClient() {
    return this.ttsGeminiClient as GeminiTTSClient & {
      setSpeakerVoiceProfiles?: (profiles: SpeakerVoiceProfile[]) => void;
      setSectionSpeakerMarks?: (marks: TTSMark[]) => void;
      setPreparedAudioLookup?: (
        lookup: ((payload: GeminiTTSPayload) => Promise<string | null>) | null,
      ) => void;
    };
  }

  #setGeminiPreparedAudioLookup(preparedAudio: PreparedSectionAudio | null) {
    const geminiClient = this.#getGeminiClient();
    geminiClient.setPreparedAudioLookup?.(
      preparedAudio ? (payload) => preparedAudio.getAudioUrlForPayload(payload) : null,
    );
  }

  #clearSectionAudioContext() {
    this.#sectionAudioContext?.preparedAudio?.dispose();
    this.#sectionAudioContext = null;
    const geminiClient = this.#getGeminiClient();
    geminiClient.setSpeakerVoiceProfiles?.([]);
    geminiClient.setSectionSpeakerMarks?.([]);
    this.#setGeminiPreparedAudioLookup(null);
  }

  async #ensureSectionAudioContext(force = false): Promise<SectionAudioContext | null> {
    if (!this.appService || !this.#bookHash) return null;

    const preferredHref = this.#getCurrentSectionHref?.();
    const section = extractCurrentTocSection(this.view, {
      preferredHref,
      fallbackSectionIndex: this.#ttsSectionIndex >= 0 ? this.#ttsSectionIndex : undefined,
    });
    if (!section) return null;

    if (
      !force &&
      this.#sectionAudioContext?.section.sectionId === section.sectionId &&
      this.#sectionAudioContext?.section.sectionHref === section.sectionHref
    ) {
      return this.#sectionAudioContext;
    }

    this.#clearSectionAudioContext();
    const { marks } = await collectSectionTTSMarks({
      view: this.view,
      sectionIndex: section.sectionIndex,
      primaryLang: this.ttsLang,
      preprocessSSML: (ssml) => this.#preprocessSSML(ssml),
    });
    const selectedNarratorVoice = this.ttsGeminiClient.getVoiceId() || '';
    const language = this.ttsTargetLang || this.ttsLang || marks[0]?.language || 'en';
    const { speakerVoiceProfiles, signature } = createSectionAudioContext({
      bookHash: this.#bookHash,
      section,
      marks,
      language,
      selectedNarratorVoice,
    });
    const geminiClient = this.#getGeminiClient();
    geminiClient.setSpeakerVoiceProfiles?.(speakerVoiceProfiles);
    geminiClient.setSectionSpeakerMarks?.(marks);
    const preparedAudio = await getPreparedSectionAudio(this.appService, signature);
    this.#setGeminiPreparedAudioLookup(preparedAudio);

    this.#sectionAudioContext = {
      section,
      marks,
      speakerVoiceProfiles,
      signature,
      preparedAudio,
    };
    this.dispatchPreparedAudioState({
      status: preparedAudio ? 'ready' : 'idle',
      sectionLabel: section.label,
    });
    return this.#sectionAudioContext;
  }

  updateHighlightOptions(options: TTSHighlightOptions) {
    this.options.style = options.style;
    this.options.color = options.color;
  }

  async initViewTTS(index?: number) {
    if (this.#ttsSectionIndex === -1) {
      const fromSectionIndex = (index || this.#getPrimaryContent()?.index) ?? 0;
      await this.#initTTSForSection(fromSectionIndex);
    }
  }

  async #initTTSForSection(sectionIndex: number): Promise<boolean> {
    const sections = this.view.book.sections;
    if (!sections || sectionIndex < 0 || sectionIndex >= sections.length) {
      return false;
    }

    const section = sections[sectionIndex];
    if (!section?.createDocument) {
      return false;
    }

    if (this.#ttsSectionIndex !== sectionIndex) {
      this.#clearSectionAudioContext();
    }
    this.#ttsSectionIndex = sectionIndex;

    const currentSection = this.#getPrimaryContent();
    if (currentSection?.index !== sectionIndex) {
      await this.onSectionChange?.(sectionIndex);
    }

    let doc: Document;
    if (currentSection?.index === sectionIndex && currentSection?.doc) {
      doc = currentSection.doc;
    } else {
      doc = await section.createDocument();
      const html = doc.querySelector('html');
      const lang = html?.getAttribute('lang') || html?.getAttribute('xml:lang') || '';
      if (html && !isValidLang(lang) && this.ttsLang) {
        html.setAttribute('lang', this.ttsLang);
        html.setAttribute('xml:lang', this.ttsLang);
      }
    }

    if (this.view.tts && this.view.tts.doc === doc) {
      return true;
    }

    const { TTS } = await import('foliate-js/tts.js');
    const { textWalker } = await import('foliate-js/text-walker.js');
    let granularity: TTSGranularity = this.view.language.isCJK ? 'sentence' : 'word';
    const supportedGranularities = this.ttsClient.getGranularities();
    if (!supportedGranularities.includes(granularity)) {
      granularity = supportedGranularities[0]!;
    }

    this.view.tts = new TTS(
      doc,
      textWalker,
      createRejectFilter({
        tags: ['rt', 'canvas', 'br'],
        classes: ['annotationLayer'],
        contents: [{ tag: 'a', content: /^[\[\(]?[\*\d]+[\)\]]?$/ }],
      }),
      this.#getHighlighter(),
      granularity,
    );
    console.log(`[TTS] Initialized TTS for section ${sectionIndex}`);

    return true;
  }

  async #initTTSForNextSection(): Promise<boolean> {
    const nextIndex = this.#ttsSectionIndex + 1;
    const sections = this.view.book.sections;

    if (!sections || nextIndex >= sections.length) {
      return false;
    }

    return await this.#initTTSForSection(nextIndex);
  }

  async #initTTSForPrevSection(): Promise<boolean> {
    const prevIndex = this.#ttsSectionIndex - 1;

    if (prevIndex < 0) {
      return false;
    }

    return await this.#initTTSForSection(prevIndex);
  }

  async #handleNavigationWithSSML(ssml: string | undefined, isPlaying: boolean) {
    if (isPlaying) {
      this.#speak(ssml);
    } else {
      if (ssml) {
        const { marks } = parseSSMLMarks(ssml);
        if (marks.length > 0) {
          this.dispatchSpeakMark(marks[0]);
        }
      }
    }
  }

  async #handleNavigationWithoutSSML(initSection: () => Promise<boolean>, isPlaying: boolean) {
    if (await initSection()) {
      if (isPlaying) {
        this.#speak(this.view.tts?.start());
      } else {
        this.view.tts?.start();
      }
    } else {
      await this.stop();
    }
  }

  async preloadSSML(ssml: string | undefined, signal: AbortSignal) {
    if (!ssml) return;
    if (this.ttsClient === this.ttsGeminiClient) return;
    const iter = await this.ttsClient.speak(ssml, signal, true);
    for await (const _ of iter);
  }

  async preloadNextSSML(count: number = 4) {
    const tts = this.view.tts;
    if (!tts) return;

    // Gather all next SSMLs and rewind synchronously to avoid a race condition:
    // tts.next() replaces TTS.#ranges (used by setMark() during playback).
    // If async gaps exist between next()/prev() calls, a concurrent #speak()
    // can dispatch marks against the wrong #ranges, causing incorrect highlights
    // and accidental page turns.
    const rawSsmls: string[] = [];
    for (let i = 0; i < count; i++) {
      const ssml = tts.next();
      if (!ssml) break;
      rawSsmls.push(ssml);
    }
    for (let i = 0; i < rawSsmls.length; i++) {
      tts.prev();
    }

    const ssmls: string[] = [];
    for (const raw of rawSsmls) {
      const ssml = await this.#preprocessSSML(raw);
      if (!ssml) break;
      ssmls.push(ssml);
    }
    await Promise.all(ssmls.map((ssml) => this.preloadSSML(ssml, new AbortController().signal)));
  }

  #getFallbackClient(client: TTSClient) {
    const index = this.#availableClients.indexOf(client);
    if (index === -1) return null;
    return this.#availableClients[index + 1] || null;
  }

  async #prepareClientForSpeech(client: TTSClient) {
    client.setPrimaryLang(this.ttsLang);
    await client.setRate(this.ttsRate);
  }

  #isGeminiCooldownActive() {
    return Date.now() < this.#geminiCooldownUntil;
  }

  #parseRetryAfterMs(message: string) {
    const retryMatch = message.match(/retry\s+(?:in|after)\s+([\d.]+)\s*s/i);
    if (!retryMatch?.[1]) return 60_000;

    const seconds = Number.parseFloat(retryMatch[1]);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : 60_000;
  }

  #isGeminiRateLimitError(message: string) {
    return /quota/i.test(message) || /rate[\s_-]*limit/i.test(message) || /\b429\b/.test(message);
  }

  #applyGeminiCooldown(client: TTSClient, message: string) {
    if (client !== this.ttsGeminiClient || !this.#isGeminiRateLimitError(message)) return;
    this.#geminiCooldownUntil = Date.now() + this.#parseRetryAfterMs(message);
  }

  #getClientForSpeech(client: TTSClient) {
    if (client !== this.ttsGeminiClient || !this.#isGeminiCooldownActive()) {
      return client;
    }

    const fallbackClient = this.#getFallbackClient(client);
    if (!fallbackClient) return client;

    const retryInSeconds = Math.ceil((this.#geminiCooldownUntil - Date.now()) / 1000);
    console.warn(
      `[TTS] Skipping Gemini TTS during cooldown (${retryInSeconds}s), using ${fallbackClient.name}`,
    );
    return fallbackClient;
  }

  async #cleanupClientForFallback(client: TTSClient) {
    if (client === this.ttsGeminiClient && client.cleanupForFallback) {
      await client.cleanupForFallback().catch((error) => {
        console.warn('[TTS] Gemini fallback cleanup failed:', error);
      });
      return;
    }

    await client.stop().catch(() => {});
  }

  async #preprocessSSML(ssml?: string) {
    if (!ssml) return;
    ssml = ssml
      .replace(/<emphasis[^>]*>([^<]+)<\/emphasis>/g, '$1')
      .replace(/[–—]/g, ',')
      .replace('<break/>', ' ')
      .replace(/\.{3,}/g, '   ')
      .replace(/……/g, '  ')
      .replace(/\*/g, ' ')
      .replace(/·/g, ' ');

    if (this.ttsTargetLang) {
      ssml = filterSSMLWithLang(ssml, this.ttsTargetLang);
    }

    if (this.preprocessCallback) {
      ssml = await this.preprocessCallback(ssml);
    }

    return ssml;
  }

  async #speak(ssml: string | undefined | Promise<string>, oneTime = false) {
    await this.stop();
    this.#currentSpeakAbortController = new AbortController();
    const { signal } = this.#currentSpeakAbortController;

    this.#currentSpeakPromise = new Promise(async (resolve, reject) => {
      try {
        console.log('[TTS] speak');
        this.state = 'playing';

        signal.addEventListener('abort', () => {
          resolve();
        });

        ssml = await this.#preprocessSSML(await ssml);
        if (!ssml) {
          this.#nossmlCnt++;
          // FIXME: in case we are at the end of the book, need a better way to handle this
          if (this.#nossmlCnt < 10 && this.state === 'playing' && !oneTime) {
            resolve();
            if (await this.#initTTSForNextSection()) {
              await this.forward();
            } else {
              await this.stop();
            }
          }
          console.log('[TTS] no SSML, skipping for', this.#nossmlCnt);
          return;
        } else {
          this.#nossmlCnt = 0;
        }

        if (!oneTime) {
          await this.#ensureSectionAudioContext().catch((error) => {
            console.warn('[TTS] Prepared section audio context unavailable:', error);
            this.#clearSectionAudioContext();
          });
        }

        const { plainText, marks } = parseSSMLMarks(ssml);
        if (!oneTime) {
          if (!plainText || marks.length === 0) {
            resolve();
            return await this.forward();
          } else {
            this.dispatchSpeakMark(marks[0]);
          }
          await this.preloadSSML(ssml, signal);
        }

        let activeClient: TTSClient | null = this.#getClientForSpeech(this.ttsClient);
        let lastCode: TTSMessageEvent['code'] | undefined;
        while (activeClient) {
          this.ttsClient = activeClient;
          await this.#prepareClientForSpeech(activeClient);

          const iter = await activeClient.speak(ssml, signal);
          let errorMessage = '';
          for await (const { code, message } of iter) {
            if (signal.aborted) {
              resolve();
              return;
            }
            lastCode = code;
            if (code === 'error') {
              errorMessage = message || `${activeClient.name} failed`;
              break;
            }
          }

          if (!errorMessage) break;

          this.#applyGeminiCooldown(activeClient, errorMessage);
          const fallbackClient = this.#getFallbackClient(activeClient);
          if (!fallbackClient) {
            throw new Error(errorMessage);
          }

          console.warn(
            `[TTS] ${activeClient.name} failed, falling back to ${fallbackClient.name}: ${errorMessage}`,
          );
          await this.#cleanupClientForFallback(activeClient);
          activeClient = fallbackClient;
        }

        if (lastCode === 'end' && this.state === 'playing' && !oneTime) {
          resolve();
          await this.forward();
        }
        resolve();
      } catch (e) {
        if (signal.aborted) {
          resolve();
        } else {
          reject(e);
        }
      } finally {
        if (this.#currentSpeakAbortController) {
          this.#currentSpeakAbortController.abort();
          this.#currentSpeakAbortController = null;
        }
      }
    });

    await this.#currentSpeakPromise.catch((e) => this.error(e));
  }

  async speak(ssml: string | Promise<string>, oneTime = false, oneTimeCallback?: () => void) {
    await this.initViewTTS();
    this.#speak(ssml, oneTime)
      .then(() => {
        if (oneTime && oneTimeCallback) {
          oneTimeCallback();
        }
      })
      .catch((e) => this.error(e));
    if (!oneTime) {
      if (this.ttsClient !== this.ttsGeminiClient) {
        this.preloadNextSSML();
      }
      this.dispatchSpeakMark();
    }
  }

  play() {
    if (this.state !== 'playing') {
      this.start();
    } else {
      this.pause();
    }
  }

  async start() {
    await this.initViewTTS();
    // Always resume from the current list position instead of calling tts.start().
    // tts.start() resets the TTS list to position 0 (section beginning), which is
    // wrong when state transiently becomes 'stopped' during forward()/backward()
    // — a fast play tap in that window would otherwise jump back to section start.
    // tts.resume() falls back to tts.next() on a fresh TTS, so it's safe at init.
    const ssml = this.view.tts?.resume();
    if (this.state.includes('paused')) {
      this.resume();
    }
    this.#speak(ssml);
    this.preloadNextSSML();
  }

  async pause() {
    this.state = 'paused';
    if (!(await this.ttsClient.pause().catch((e) => this.error(e)))) {
      await this.stop();
      this.state = 'stop-paused';
    }
  }

  async resume() {
    this.state = 'playing';
    await this.ttsClient.resume().catch((e) => this.error(e));
  }

  async stop() {
    if (this.#currentSpeakAbortController) {
      this.#currentSpeakAbortController.abort();
    }
    await this.ttsClient.stop().catch((e) => this.error(e));

    if (this.#currentSpeakPromise) {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Stop operation timed out')), 3000),
      );
      await Promise.race([this.#currentSpeakPromise.catch((e) => this.error(e)), timeout]).catch(
        (e) => this.error(e),
      );
      this.#currentSpeakPromise = null;
    }
    this.state = 'stopped';
  }

  // goto previous mark/paragraph
  async backward(byMark = false) {
    await this.initViewTTS();
    const isPlaying = this.state === 'playing';
    await this.stop();
    if (!isPlaying) this.state = 'backward-paused';

    const ssml = byMark ? this.view.tts?.prevMark(!isPlaying) : this.view.tts?.prev(!isPlaying);
    if (!ssml) {
      await this.#handleNavigationWithoutSSML(() => this.#initTTSForPrevSection(), isPlaying);
    } else {
      await this.#handleNavigationWithSSML(ssml, isPlaying);
    }
  }

  // goto next mark/paragraph
  async forward(byMark = false) {
    await this.initViewTTS();
    const isPlaying = this.state === 'playing';
    await this.stop();
    if (!isPlaying) this.state = 'forward-paused';

    const ssml = byMark ? this.view.tts?.nextMark(!isPlaying) : this.view.tts?.next(!isPlaying);
    if (!ssml) {
      await this.#handleNavigationWithoutSSML(() => this.#initTTSForNextSection(), isPlaying);
    } else {
      await this.#handleNavigationWithSSML(ssml, isPlaying);
    }
    if (isPlaying && !byMark) this.preloadNextSSML();
  }

  async setLang(lang: string) {
    if (this.ttsLang !== lang) {
      this.#clearSectionAudioContext();
    }
    this.ttsLang = lang;
    this.setPrimaryLang(lang);
  }

  async setPrimaryLang(lang: string) {
    if (this.ttsGeminiClient.initialized) this.ttsGeminiClient.setPrimaryLang(lang);
    if (this.ttsEdgeClient.initialized) this.ttsEdgeClient.setPrimaryLang(lang);
    if (this.ttsWebClient.initialized) this.ttsWebClient.setPrimaryLang(lang);
    if (this.ttsNativeClient?.initialized) this.ttsNativeClient?.setPrimaryLang(lang);
  }

  async setRate(rate: number) {
    this.state = 'setrate-paused';
    this.ttsRate = rate;
    await this.ttsClient.setRate(this.ttsRate);
  }

  async getVoices(lang: string) {
    const ttsGeminiVoices = await this.ttsGeminiClient.getVoices(lang);
    const ttsWebVoices = await this.ttsWebClient.getVoices(lang);
    const ttsEdgeVoices = await this.ttsEdgeClient.getVoices(lang);
    const ttsNativeVoices = (await this.ttsNativeClient?.getVoices(lang)) ?? [];

    const voicesGroups = [
      ...ttsGeminiVoices,
      ...ttsNativeVoices,
      ...ttsEdgeVoices,
      ...ttsWebVoices,
    ];
    return voicesGroups;
  }

  async setVoice(voiceId: string, lang: string) {
    this.state = 'setvoice-paused';
    const useGeminiTTS = !!this.ttsGeminiVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    const useEdgeTTS = !!this.ttsEdgeVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    const useNativeTTS = !!this.ttsNativeVoices.find(
      (voice) => (voiceId === '' || voice.id === voiceId) && !voice.disabled,
    );
    if (useGeminiTTS) {
      this.ttsClient = this.ttsGeminiClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else if (useEdgeTTS) {
      this.ttsClient = this.ttsEdgeClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else if (useNativeTTS) {
      if (!this.ttsNativeClient) {
        throw new Error('Native TTS client is not available');
      }
      this.ttsClient = this.ttsNativeClient;
      await this.ttsClient.setRate(this.ttsRate);
    } else {
      this.ttsClient = this.ttsWebClient;
      await this.ttsClient.setRate(this.ttsRate);
    }
    TTSUtils.setPreferredClient(this.ttsClient.name);
    TTSUtils.setPreferredVoice(this.ttsClient.name, lang, voiceId);
    await this.ttsClient.setVoice(voiceId);
    this.#clearSectionAudioContext();
  }

  getVoiceId() {
    return this.ttsClient.getVoiceId();
  }

  getSpeakingLang() {
    return this.ttsClient.getSpeakingLang();
  }

  setTargetLang(lang: string) {
    if (this.ttsTargetLang !== lang) {
      this.#clearSectionAudioContext();
    }
    this.ttsTargetLang = lang;
  }

  async prepareCurrentSectionAudio() {
    if (this.#isPreparingSectionAudio) return;
    if (!this.appService) {
      throw new Error('Prepared audio cache is not available in this environment');
    }
    if (!this.#bookHash) {
      throw new Error('Book hash is required to prepare section audio');
    }

    await this.initViewTTS();
    const context = await this.#ensureSectionAudioContext(true);
    if (!context || context.marks.length === 0) {
      throw new Error('No readable TTS text found in the current section');
    }

    this.#isPreparingSectionAudio = true;
    this.dispatchPreparedAudioState({
      status: 'generating',
      sectionLabel: context.section.label,
      generated: 0,
      total: context.marks.length,
    });

    try {
      context.preparedAudio?.dispose();
      context.preparedAudio = null;
      this.#setGeminiPreparedAudioLookup(null);
      const synthesize = createGeminiSectionSynthesizer();
      await generateSectionAudio({
        appService: this.appService,
        signature: context.signature,
        marks: context.marks,
        speakerVoiceProfiles: context.speakerVoiceProfiles,
        selectedNarratorVoice: context.signature.selectedNarratorVoice,
        rate: this.ttsRate,
        synthesizeSegment: async (payload) => synthesize(payload),
        onProgress: ({ generated, total }) => {
          this.dispatchPreparedAudioState({
            status: 'generating',
            sectionLabel: context.section.label,
            generated,
            total,
          });
        },
      });

      const preparedAudio = await getPreparedSectionAudio(this.appService, context.signature);
      if (!preparedAudio) {
        throw new Error('Prepared audio was written but could not be verified');
      }
      context.preparedAudio = preparedAudio;
      this.#setGeminiPreparedAudioLookup(preparedAudio);
      this.dispatchPreparedAudioState({
        status: 'ready',
        sectionLabel: context.section.label,
        generated: context.marks.length,
        total: context.marks.length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.dispatchPreparedAudioState({
        status: 'error',
        sectionLabel: context.section.label,
        error: message,
      });
      throw error;
    } finally {
      this.#isPreparingSectionAudio = false;
    }
  }

  async deletePreparedCurrentSectionAudio() {
    if (!this.appService || !this.#bookHash) return;

    await this.initViewTTS();
    const context = await this.#ensureSectionAudioContext(true);
    if (!context) return;

    await deletePreparedSectionAudio(this.appService, context.signature);
    context.preparedAudio?.dispose();
    context.preparedAudio = null;
    this.#setGeminiPreparedAudioLookup(null);
    this.dispatchPreparedAudioState({
      status: 'idle',
      sectionLabel: context.section.label,
    });
  }

  dispatchSpeakMark(mark?: TTSMark) {
    this.dispatchEvent(new CustomEvent('tts-speak-mark', { detail: mark || { text: '' } }));
    if (mark && mark.name !== '-1') {
      try {
        const range = this.view.tts?.setMark(mark.name);
        const cfi = this.view.getCFI(this.#ttsSectionIndex, range);
        this.dispatchEvent(new CustomEvent('tts-highlight-mark', { detail: { cfi } }));
      } catch {}
    }
  }

  dispatchSynthesisState(state: TTSSynthesisState) {
    this.dispatchEvent(new CustomEvent('tts-synthesis-state', { detail: state }));
  }

  dispatchPreparedAudioState(state: TTSPreparedAudioState) {
    this.dispatchEvent(new CustomEvent('tts-prepared-audio-state', { detail: state }));
  }

  error(e: unknown) {
    // AbortError is expected during normal stop/restart cycles (rate change,
    // forward/backward, voice change) — on iOS especially, the in-flight
    // audio.play() promise rejects with AbortError after audio.src is reset,
    // and that rejection can leak through one of the .catch chains. Letting it
    // flip state to 'stopped' desyncs the state machine: handleSetRate's
    // `state === 'playing'` check then falls through to a no-op, and #speak's
    // auto-forward gate skips advancing to the next paragraph.
    if (e instanceof Error && (e.name === 'AbortError' || e.message === 'Aborted')) {
      return;
    }
    console.error(e);
    this.state = 'stopped';
  }

  async shutdown() {
    await this.stop();
    this.#clearHighlighter();
    this.#clearSectionAudioContext();
    this.#ttsSectionIndex = -1;
    this.view.tts = null;
    if (this.ttsGeminiClient.initialized) {
      await this.ttsGeminiClient.shutdown();
    }
    if (this.ttsWebClient.initialized) {
      await this.ttsWebClient.shutdown();
    }
    if (this.ttsEdgeClient.initialized) {
      await this.ttsEdgeClient.shutdown();
    }
    if (this.ttsNativeClient?.initialized) {
      await this.ttsNativeClient.shutdown();
    }
  }
}
