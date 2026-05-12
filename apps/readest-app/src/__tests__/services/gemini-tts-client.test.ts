import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { TTSMark } from '@/services/tts/types';

let createBehavior: () => Promise<Response> = () =>
  Promise.resolve(
    new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/wav' } }),
  );
let createAudioUrlBehavior: (payload: unknown) => Promise<string> = () =>
  Promise.resolve('blob:gemini-audio');
const createAudioUrlPayloads: unknown[] = [];
let marks: TTSMark[] = [];
let audioInstances: MockAudio[] = [];
let playBehavior: (audio: MockAudio) => Promise<void>;

vi.mock('@/libs/geminiTTS', () => {
  const mockVoices = [
    { id: 'Kore', name: 'Kore', lang: 'multi' },
    { id: 'Puck', name: 'Puck', lang: 'multi' },
    { id: 'Charon', name: 'Charon', lang: 'multi' },
  ];

  return {
    GEMINI_TTS_DEFAULT_VOICE: 'Kore',
    GEMINI_TTS_VOICE_NAMES: ['Kore', 'Puck', 'Charon'],
    GeminiSpeechTTS: class MockGeminiSpeechTTS {
      static voices = mockVoices;
      create = vi.fn().mockImplementation(() => createBehavior());
      createAudioUrl = vi.fn().mockImplementation((payload: unknown) => {
        createAudioUrlPayloads.push(payload);
        return createAudioUrlBehavior(payload);
      });
    },
    isGeminiTTSVoice: (voice: string) => ['Kore', 'Puck', 'Charon'].includes(voice),
    getGeminiVoiceForSpeaker: (speaker: string | undefined, narratorVoice = 'Kore') =>
      speaker ? 'Puck' : narratorVoice,
  };
});

vi.mock('@/utils/ssml', () => ({
  parseSSMLMarks: vi.fn(() => ({ plainText: 'hello', marks })),
}));

vi.mock('@/utils/misc', () => ({
  getUserLocale: vi.fn((lang: string) => (lang === 'en' ? 'en-US' : lang)),
}));

vi.mock('@/services/tts/TTSUtils', () => ({
  TTSUtils: {
    getPreferredVoice: vi.fn(() => null),
    sortVoicesFunc: (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id),
  },
}));

import { GeminiTTSClient } from '@/services/tts/GeminiTTSClient';

class MockAudio {
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  src = '';
  preload = '';
  currentTime = 0;
  playbackRate = 1;

  constructor() {
    audioInstances.push(this);
  }

  setAttribute = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === 'src') {
      this.src = '';
    }
  });
  load = vi.fn();
  pause = vi.fn();
  play = vi.fn().mockImplementation(() => playBehavior(this));
}

describe('GeminiTTSClient', () => {
  let client: GeminiTTSClient;

  beforeEach(() => {
    vi.stubGlobal('Audio', MockAudio);
    createBehavior = () =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/wav' } }),
      );
    createAudioUrlBehavior = () => Promise.resolve('blob:gemini-audio');
    playBehavior = (audio: MockAudio) => {
      setTimeout(() => audio.onended?.(new Event('ended')), 0);
      return Promise.resolve();
    };
    marks = [{ offset: 0, name: '0', text: 'hello', language: 'en' }];
    createAudioUrlPayloads.length = 0;
    audioInstances = [];
    client = new GeminiTTSClient();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('initializes without calling Gemini synthesis', async () => {
    createBehavior = () => Promise.reject(new Error('quota exceeded'));

    await expect(client.init()).resolves.toBe(true);
    expect(client.initialized).toBe(true);
  });

  test('exposes Gemini voices and default voice id', async () => {
    await client.init();

    const groups = await client.getVoices('en');
    expect(groups[0]!.id).toBe('gemini-tts');
    expect(groups[0]!.voices.map((voice) => voice.id)).toEqual(['Charon', 'Kore', 'Puck']);
    expect(client.getVoiceId()).toBe('Kore');
  });

  test('sets selected Gemini voice', async () => {
    await client.setVoice('Charon');
    expect(client.getVoiceId()).toBe('Charon');

    await client.setVoice('unsupported');
    expect(client.getVoiceId()).toBe('Charon');
  });

  test('preloads marks through Gemini audio URLs', async () => {
    await client.init();

    const events = [];
    for await (const event of client.speak(
      '<speak>hello</speak>',
      new AbortController().signal,
      true,
    )) {
      events.push(event);
    }

    expect(events).toEqual([{ code: 'end', message: 'Preload finished' }]);
    expect(createAudioUrlPayloads).toHaveLength(1);
  });

  test('plays synthesized audio and emits boundary/end events', async () => {
    await client.init();

    const events = [];
    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      events.push(event);
    }

    expect(events.map((event) => event.code)).toEqual(['boundary', 'end']);
    expect(audioInstances).toHaveLength(1);
    expect(audioInstances[0]!.play).toHaveBeenCalled();
  });

  test('uses prepared audio lookup without calling Gemini synthesis again', async () => {
    await client.init();
    client.setPreparedAudioLookup(vi.fn(async () => 'blob:prepared-audio'));

    const events = [];
    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      events.push(event);
    }

    expect(events.map((event) => event.code)).toEqual(['boundary', 'end']);
    expect(createAudioUrlPayloads).toHaveLength(0);
    expect(audioInstances[0]!.src).toBe('');
  });

  test('maps speaker metadata to a deterministic Gemini voice per segment', async () => {
    marks = [{ offset: 0, name: '0', text: 'hello', language: 'en', speaker: 'Alice' }];
    await client.init();

    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      expect(event.code).toBeTruthy();
    }

    expect(createAudioUrlPayloads[0]).toMatchObject({ voice: 'Zephyr', speaker: 'Alice' });
  });

  test('emits a normal error event when synthesis fails during playback', async () => {
    createAudioUrlBehavior = () => Promise.reject(new Error('Gemini failed'));
    await client.init();

    const events = [];
    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      events.push(event);
    }

    expect(events).toEqual([{ code: 'error', message: 'Gemini failed' }]);
    expect(audioInstances).toHaveLength(0);
  });

  test('does not create audio or play when Gemini returns non-audio data', async () => {
    createAudioUrlBehavior = () =>
      Promise.reject(new Error('Gemini TTS returned unsupported content type "application/json"'));
    await client.init();

    const events = [];
    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        code: 'error',
        message: 'Gemini TTS returned unsupported content type "application/json"',
      },
    ]);
    expect(audioInstances).toHaveLength(0);
  });

  test('catches pending play interruption during fallback cleanup without calling load', async () => {
    let rejectPlay: (error: unknown) => void = () => {};
    playBehavior = () =>
      new Promise<void>((_, reject) => {
        rejectPlay = reject;
      });
    await client.init();

    const iterator = client
      .speak('<speak>hello</speak>', new AbortController().signal)
      [Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { code: 'boundary' },
      done: false,
    });

    const nextEvent = iterator.next();
    await Promise.resolve();
    expect(audioInstances).toHaveLength(1);
    const cleanupPromise = client.cleanupForFallback();
    rejectPlay(
      new DOMException('The play() request was interrupted by a new load request', 'AbortError'),
    );

    await expect(cleanupPromise).resolves.toBeUndefined();
    await expect(nextEvent).resolves.toMatchObject({
      value: { code: 'error', message: 'Aborted' },
      done: false,
    });
    expect(audioInstances[0]!.removeAttribute).toHaveBeenCalledWith('src');
    expect(audioInstances[0]!.load).not.toHaveBeenCalled();
  });

  test('fallback cleanup is bounded when play remains pending', async () => {
    let rejectPlay: (error: unknown) => void = () => {};
    playBehavior = () =>
      new Promise<void>((_, reject) => {
        rejectPlay = reject;
      });
    await client.init();

    const iterator = client
      .speak('<speak>hello</speak>', new AbortController().signal)
      [Symbol.asyncIterator]();
    await iterator.next();
    const nextEvent = iterator.next();
    await Promise.resolve();

    await expect(client.cleanupForFallback(1)).resolves.toBeUndefined();
    expect(audioInstances[0]!.removeAttribute).toHaveBeenCalledWith('src');
    expect(audioInstances[0]!.load).not.toHaveBeenCalled();

    rejectPlay(
      new DOMException('The play() request was interrupted by a new load request', 'AbortError'),
    );
    await expect(nextEvent).resolves.toMatchObject({
      value: { code: 'error', message: 'Aborted' },
      done: false,
    });
  });

  test('real playback failures still emit a TTS error', async () => {
    playBehavior = () => Promise.reject(new Error('decoder failed'));
    await client.init();

    const events = [];
    for await (const event of client.speak('<speak>hello</speak>', new AbortController().signal)) {
      events.push(event);
    }

    expect(events).toEqual([
      { code: 'boundary', message: 'Start chunk: 0', mark: '0' },
      { code: 'error', message: 'Playback failed: decoder failed' },
    ]);
  });
});
