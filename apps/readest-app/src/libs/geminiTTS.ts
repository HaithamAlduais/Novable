import { md5 } from 'js-md5';
import { LRUCache } from '@/utils/lru';
import { getAPIBaseUrl } from '@/services/environment';
import { getAccessToken } from '@/utils/access';
import { GEMINI_TTS_VOICE_NAMES } from './geminiTTSConfig';
export {
  GEMINI_TTS_DEFAULT_VOICE,
  GEMINI_TTS_MODEL,
  GEMINI_TTS_VOICE_NAMES,
  getGeminiVoiceForSpeaker,
  isGeminiTTSVoice,
} from './geminiTTSConfig';

export interface GeminiTTSPayload {
  lang: string;
  text: string;
  voice: string;
  rate: number;
  speaker?: string;
}

export const getGeminiTTSPayloadHash = (payload: GeminiTTSPayload): string => {
  return md5(
    JSON.stringify({
      lang: payload.lang,
      text: payload.text,
      voice: payload.voice,
      speaker: payload.speaker || '',
    }),
  );
};

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

type GeminiAPIErrorBody = {
  error?:
    | string
    | {
        message?: string;
        status?: string;
      };
  message?: string;
};

export class GeminiTTSError extends Error {
  retryAfterMs?: number;
  rateLimited: boolean;

  constructor(message: string, options: { retryAfterMs?: number; rateLimited?: boolean } = {}) {
    super(message);
    this.name = 'GeminiTTSError';
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
    this.rateLimited = !!options.rateLimited;
  }
}

const getErrorMessage = async (response: Response) => {
  const contentType = response.headers.get('Content-Type') || '';
  if (contentType.toLowerCase().includes('application/json')) {
    const data = (await response.json().catch(() => null)) as GeminiAPIErrorBody | null;
    if (typeof data?.error === 'string') return data.error;
    if (data?.error && typeof data.error === 'object' && typeof data.error.message === 'string') {
      return data.error.message;
    }
    if (typeof data?.message === 'string') return data.message;
  }

  const text = await response.text().catch(() => '');
  return text.trim() || response.statusText || `HTTP ${response.status}`;
};

const isRateLimitError = (status: number, message: string) => {
  return (
    status === 429 ||
    /quota/i.test(message) ||
    /rate[\s_-]*limit/i.test(message) ||
    /retry\s+(?:in|after)/i.test(message)
  );
};

const parseRetryAfterMs = (response: Response, message: string) => {
  const retryAfter = response.headers.get('Retry-After');
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }

    const dateTime = Date.parse(retryAfter);
    if (Number.isFinite(dateTime)) {
      return Math.max(0, dateTime - Date.now());
    }
  }

  const retryMatch = message.match(/retry\s+(?:in|after)\s+([\d.]+)\s*s/i);
  if (retryMatch?.[1]) {
    const seconds = Number.parseFloat(retryMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  }

  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
};

export class GeminiSpeechTTS {
  static voices = GEMINI_TTS_VOICE_NAMES.map((voice) => ({
    id: voice,
    name: voice,
    lang: 'multi',
  }));
  static cooldownUntil = 0;

  private static audioCache = new LRUCache<string, Blob>(200);
  private static audioUrlCache = new LRUCache<string, string>(200, (_, url) => {
    if (url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
    }
  });

  static getCooldownMs() {
    return Math.max(0, GeminiSpeechTTS.cooldownUntil - Date.now());
  }

  static isCoolingDown() {
    return GeminiSpeechTTS.getCooldownMs() > 0;
  }

  static startCooldown(retryAfterMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS) {
    GeminiSpeechTTS.cooldownUntil = Date.now() + retryAfterMs;
  }

  async create({ lang, text, voice, rate, speaker }: GeminiTTSPayload): Promise<Response> {
    const cooldownMs = GeminiSpeechTTS.getCooldownMs();
    if (cooldownMs > 0) {
      throw new GeminiTTSError(
        `Gemini TTS is cooling down after a quota or rate-limit response. Retry in ${Math.ceil(
          cooldownMs / 1000,
        )}s.`,
        { retryAfterMs: cooldownMs, rateLimited: true },
      );
    }

    const token = await getAccessToken();
    if (!token) {
      throw new GeminiTTSError('Not authenticated');
    }

    const requestStartedAt = nowMs();
    const response = await fetch(`${getAPIBaseUrl()}/tts/gemini`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        input: text,
        voice,
        rate,
        lang,
        speaker,
      }),
    });
    console.info(
      `[Gemini TTS] app route request completed in ${(nowMs() - requestStartedAt).toFixed(
        0,
      )}ms (status ${response.status}, ${text.length} chars)`,
    );

    if (!response.ok) {
      const message = await getErrorMessage(response);
      const errorMessage = message.startsWith('Gemini TTS')
        ? message
        : `Gemini TTS API error: ${message}`;
      const rateLimited = isRateLimitError(response.status, message);
      if (rateLimited) {
        const retryAfterMs = parseRetryAfterMs(response, message);
        GeminiSpeechTTS.startCooldown(retryAfterMs);
        throw new GeminiTTSError(errorMessage, {
          retryAfterMs,
          rateLimited: true,
        });
      }
      throw new GeminiTTSError(errorMessage);
    }

    return response;
  }

  async createAudioBlob(payload: GeminiTTSPayload): Promise<{ blob: Blob; contentType: string }> {
    const cacheKey = getGeminiTTSPayloadHash(payload);
    const cachedBlob = GeminiSpeechTTS.audioCache.get(cacheKey);
    if (cachedBlob) {
      return { blob: cachedBlob, contentType: cachedBlob.type || 'audio/wav' };
    }

    const createAudioBlobStartedAt = nowMs();
    const response = await this.create(payload);
    const contentType = response.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().startsWith('audio/')) {
      throw new GeminiTTSError(
        `Gemini TTS returned unsupported content type "${contentType || 'missing'}"`,
      );
    }

    const blob = await response.blob();
    if (!blob.size) {
      throw new GeminiTTSError('Gemini TTS returned empty audio data');
    }

    GeminiSpeechTTS.audioCache.set(cacheKey, blob);
    console.info(
      `[Gemini TTS] client audio blob ready in ${(nowMs() - createAudioBlobStartedAt).toFixed(
        0,
      )}ms (${contentType}, ${blob.size} bytes)`,
    );
    return { blob, contentType };
  }

  async createAudioUrl(payload: GeminiTTSPayload): Promise<string> {
    const cacheKey = getGeminiTTSPayloadHash(payload);
    if (GeminiSpeechTTS.audioUrlCache.has(cacheKey)) {
      return GeminiSpeechTTS.audioUrlCache.get(cacheKey)!;
    }

    const createAudioUrlStartedAt = nowMs();
    const { blob, contentType } = await this.createAudioBlob(payload);
    const objectUrl = URL.createObjectURL(blob);
    GeminiSpeechTTS.audioUrlCache.set(cacheKey, objectUrl);
    console.info(
      `[Gemini TTS] client audio URL ready in ${(nowMs() - createAudioUrlStartedAt).toFixed(
        0,
      )}ms (${contentType}, ${blob.size} bytes)`,
    );
    return objectUrl;
  }
}
