import { NextRequest, NextResponse } from 'next/server';
import {
  GEMINI_TTS_MODEL,
  GEMINI_TTS_DEFAULT_VOICE,
  isGeminiTTSVoice,
} from '@/libs/geminiTTSConfig';
import { validateUserAndToken } from '@/utils/access';

// Shared Gemini TTS HTTP handler. The public Next API endpoint is implemented
// in pages/api because this project currently serves Pages API routes in dev.
const GEMINI_GENERATE_CONTENT_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent`;
const DEFAULT_PCM_SAMPLE_RATE = 24000;
const DEFAULT_PCM_CHANNELS = 1;
const DEFAULT_PCM_BITS_PER_SAMPLE = 16;

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const BROWSER_PLAYABLE_AUDIO_TYPES = new Set([
  'audio/aac',
  'audio/flac',
  'audio/mp3',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/wave',
  'audio/webm',
  'audio/x-wav',
]);

type GeminiInlineData = {
  data?: string;
  mimeType?: string;
  mime_type?: string;
};

type GeminiPart = {
  inlineData?: GeminiInlineData;
  inline_data?: GeminiInlineData;
};

type GeminiGenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  error?: {
    message?: string;
  };
};

const jsonError = (message: string, status: number, type = 'tts_error') => {
  return NextResponse.json({ error: { message, type } }, { status });
};

const getBaseMimeType = (mimeType: string) => mimeType.split(';')[0]!.trim().toLowerCase();

const parseMimeParam = (mimeType: string, param: string) => {
  const match = mimeType.match(new RegExp(`(?:^|;)\\s*${param}=([^;]+)`, 'i'));
  return match?.[1]?.trim();
};

const isPcmMimeType = (mimeType: string) => {
  const baseType = getBaseMimeType(mimeType);
  const codec = parseMimeParam(mimeType, 'codec')?.toLowerCase();
  return baseType === 'audio/l16' || baseType === 'audio/pcm' || codec === 'pcm';
};

const parsePcmSampleRate = (mimeType: string) => {
  const rate = parseInt(parseMimeParam(mimeType, 'rate') || '', 10);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_PCM_SAMPLE_RATE;
};

const decodeBase64Audio = (data: string) => {
  const normalized = data.replace(/\s/g, '');
  if (!normalized) {
    throw new Error('Gemini TTS response contained empty audio data');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error('Gemini TTS response contained invalid base64 audio data');
  }
  const binary = atob(normalized);
  if (!binary.length) {
    throw new Error('Gemini TTS response contained empty audio bytes');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const writeAscii = (view: DataView, offset: number, value: string) => {
  for (let i = 0; i < value.length; i++) {
    view.setUint8(offset + i, value.charCodeAt(i));
  }
};

const wrapPcmAsWav = (
  pcm: Uint8Array,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
  channels = DEFAULT_PCM_CHANNELS,
  bitsPerSample = DEFAULT_PCM_BITS_PER_SAMPLE,
) => {
  if (!pcm.byteLength) {
    throw new Error('Cannot create WAV from empty PCM data');
  }

  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, pcm.byteLength, true);

  const wav = new Uint8Array(44 + pcm.byteLength);
  wav.set(new Uint8Array(header), 0);
  wav.set(pcm, 44);
  return wav;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

const logConversionTiming = (
  startedAt: number,
  sourceMimeType: string,
  outputMimeType: string,
  bytes: number,
) => {
  console.info(
    `[Gemini TTS] audio conversion completed in ${(nowMs() - startedAt).toFixed(
      0,
    )}ms (${sourceMimeType} -> ${outputMimeType}, ${bytes} bytes)`,
  );
};

const findInlineAudio = (response: GeminiGenerateContentResponse) => {
  for (const candidate of response.candidates || []) {
    for (const part of candidate.content?.parts || []) {
      const inlineData = part.inlineData || part.inline_data;
      if (inlineData?.data) {
        return {
          data: inlineData.data,
          mimeType: inlineData.mimeType || inlineData.mime_type || '',
        };
      }
    }
  }
  return null;
};

export async function POST(request: NextRequest) {
  const { user, token } = await validateUserAndToken(request.headers.get('authorization'));
  if (!user || !token) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 403 });
  }

  const apiKey = process.env['GEMINI_API_KEY'];
  if (!apiKey) {
    return jsonError('Missing GEMINI_API_KEY', 500, 'configuration_error');
  }

  try {
    const body = await request.json();
    const { input: text, voice = GEMINI_TTS_DEFAULT_VOICE } = body;

    if (!text || typeof text !== 'string') {
      return jsonError('Missing or invalid "input" field', 400, 'invalid_request_error');
    }

    if (!voice || typeof voice !== 'string' || !isGeminiTTSVoice(voice)) {
      return jsonError(`Unsupported Gemini TTS voice "${voice}"`, 400, 'invalid_request_error');
    }

    const geminiRequestStartedAt = nowMs();
    const geminiResponse = await fetch(GEMINI_GENERATE_CONTENT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model: GEMINI_TTS_MODEL,
        contents: [
          {
            parts: [{ text }],
          },
        ],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voice,
              },
            },
          },
        },
      }),
    });
    console.info(
      `[Gemini TTS] API request completed in ${(nowMs() - geminiRequestStartedAt).toFixed(
        0,
      )}ms (status ${geminiResponse.status})`,
    );

    if (!geminiResponse.ok) {
      const error = (await geminiResponse
        .json()
        .catch(() => null)) as GeminiGenerateContentResponse | null;
      const message = error?.error?.message || geminiResponse.statusText;
      return jsonError(`Gemini TTS API error: ${message}`, 502, 'upstream_error');
    }

    const result = (await geminiResponse.json()) as GeminiGenerateContentResponse;
    const inlineAudio = findInlineAudio(result);
    if (!inlineAudio) {
      return jsonError('Gemini TTS response did not include inline audio data', 502, 'no_audio');
    }

    if (!inlineAudio.mimeType) {
      return jsonError('Gemini TTS response did not include an audio MIME type', 502, 'no_mime');
    }

    const conversionStartedAt = nowMs();
    let audioBytes: Uint8Array;
    try {
      audioBytes = decodeBase64Audio(inlineAudio.data);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid Gemini TTS audio data';
      return jsonError(message, 502, 'invalid_audio');
    }
    const baseMimeType = getBaseMimeType(inlineAudio.mimeType);

    if (BROWSER_PLAYABLE_AUDIO_TYPES.has(baseMimeType)) {
      logConversionTiming(
        conversionStartedAt,
        inlineAudio.mimeType,
        inlineAudio.mimeType,
        audioBytes.byteLength,
      );
      return new NextResponse(toArrayBuffer(audioBytes), {
        status: 200,
        headers: {
          'Content-Type': inlineAudio.mimeType,
          'Content-Length': audioBytes.byteLength.toString(),
        },
      });
    }

    if (isPcmMimeType(inlineAudio.mimeType)) {
      const wav = wrapPcmAsWav(audioBytes, parsePcmSampleRate(inlineAudio.mimeType));
      logConversionTiming(conversionStartedAt, inlineAudio.mimeType, 'audio/wav', wav.byteLength);
      return new NextResponse(toArrayBuffer(wav), {
        status: 200,
        headers: {
          'Content-Type': 'audio/wav',
          'Content-Length': wav.byteLength.toString(),
        },
      });
    }

    return jsonError(
      `Unsupported Gemini TTS audio MIME type "${inlineAudio.mimeType}"`,
      502,
      'unsupported_audio_format',
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Internal server error';
    return jsonError(message, 500, 'internal_error');
  }
}
