import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getAccessToken } from '@/utils/access';
import { GeminiSpeechTTS } from '@/libs/geminiTTS';

vi.mock('@/utils/access', () => ({
  getAccessToken: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: vi.fn(() => '/api'),
}));

const payload = {
  lang: 'en',
  text: 'hello',
  voice: 'Kore',
  rate: 1,
};
const mockFetch = vi.fn();

describe('GeminiSpeechTTS', () => {
  beforeEach(() => {
    GeminiSpeechTTS.cooldownUntil = 0;
    vi.mocked(getAccessToken).mockResolvedValue('token');
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:gemini-audio'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('non-OK JSON response does not create a Blob URL', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: 'Quota exceeded. Please retry in 28.1s.',
          },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    await expect(
      new GeminiSpeechTTS().createAudioUrl({ ...payload, text: 'non-ok' }),
    ).rejects.toThrow('Gemini TTS API error: Quota exceeded. Please retry in 28.1s.');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('empty audio response does not create a Blob URL', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(new Uint8Array(), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      }),
    );

    await expect(
      new GeminiSpeechTTS().createAudioUrl({ ...payload, text: 'empty' }),
    ).rejects.toThrow('Gemini TTS returned empty audio data');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('unsupported MIME response does not create a Blob URL', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'not audio' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      new GeminiSpeechTTS().createAudioUrl({ ...payload, text: 'json' }),
    ).rejects.toThrow('Gemini TTS returned unsupported content type "application/json"');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('quota errors start cooldown and skip the next request', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: 'Quota exceeded. Please retry in 12s.',
          },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const tts = new GeminiSpeechTTS();
    await expect(tts.createAudioUrl({ ...payload, text: 'quota' })).rejects.toThrow(
      'Quota exceeded',
    );
    expect(GeminiSpeechTTS.isCoolingDown()).toBe(true);

    await expect(tts.createAudioUrl({ ...payload, text: 'quota-next' })).rejects.toThrow(
      'Gemini TTS is cooling down',
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('valid audio response creates a Blob URL', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      }),
    );

    await expect(new GeminiSpeechTTS().createAudioUrl({ ...payload, text: 'valid' })).resolves.toBe(
      'blob:gemini-audio',
    );
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
});
