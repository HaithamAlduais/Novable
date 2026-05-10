import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/libs/geminiTTSApi';

vi.mock('@/utils/access', () => ({
  validateUserAndToken: vi.fn().mockResolvedValue({ user: { id: 'user-1' }, token: 'token-1' }),
}));

const audioResponse = (mimeType: string, bytes = new Uint8Array([0, 0, 1, 0])) => {
  return {
    candidates: [
      {
        content: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: Buffer.from(bytes).toString('base64'),
              },
            },
          ],
        },
      },
    ],
  };
};

const request = (body: Record<string, unknown>) =>
  new NextRequest('http://localhost:3000/api/tts/gemini', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer token-1',
    },
    body: JSON.stringify(body),
  });

describe('/api/tts/gemini', () => {
  const originalGeminiKey = process.env['GEMINI_API_KEY'];
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env['GEMINI_API_KEY'] = 'test-gemini-key';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    if (originalGeminiKey === undefined) {
      delete process.env['GEMINI_API_KEY'];
    } else {
      process.env['GEMINI_API_KEY'] = originalGeminiKey;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('returns a configuration error when GEMINI_API_KEY is missing', async () => {
    delete process.env['GEMINI_API_KEY'];

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const data = await response.json();

    expect(response.status).toBe(500);
    expect(data.error.message).toBe('Missing GEMINI_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects unsupported Gemini voices', async () => {
    const response = await POST(request({ input: 'hello', voice: 'NotARealVoice' }));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data.error.message).toContain('Unsupported Gemini TTS voice');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('wraps PCM inline audio as WAV', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(audioResponse('audio/L16;codec=pcm;rate=24000')), {
        status: 200,
      }),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const bytes = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE');
  });

  test('passes through already browser-playable audio with its content type', async () => {
    const originalBytes = new Uint8Array([1, 2, 3, 4]);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(audioResponse('audio/mpeg', originalBytes)), {
        status: 200,
      }),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const bytes = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(Array.from(bytes)).toEqual(Array.from(originalBytes));
  });

  test('returns a clear error when Gemini omits audio data', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{}] } }] }), {
        status: 200,
      }),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const data = await response.json();

    expect(response.status).toBe(502);
    expect(data.error.type).toBe('no_audio');
  });

  test('returns a clear error for invalid base64 audio data', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/mpeg', data: '%%%invalid%%%' } }],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const data = await response.json();

    expect(response.status).toBe(502);
    expect(data.error.type).toBe('invalid_audio');
  });

  test('returns a clear error for unclear audio MIME types', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(audioResponse('application/octet-stream')), {
        status: 200,
      }),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const data = await response.json();

    expect(response.status).toBe(502);
    expect(data.error.type).toBe('unsupported_audio_format');
  });

  test('returns a clear error for Gemini API failures', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), {
        status: 429,
      }),
    );

    const response = await POST(request({ input: 'hello', voice: 'Kore' }));
    const data = await response.json();

    expect(response.status).toBe(502);
    expect(data.error.message).toContain('quota exceeded');
  });
});
