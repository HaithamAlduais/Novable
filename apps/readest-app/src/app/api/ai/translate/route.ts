/**
 * Server-side Gemini translation API route.
 *
 * Keeps the GEMINI_API_KEY secret on the server and provides a simple
 * JSON endpoint that the client-side gemini translator provider calls.
 *
 * Uses the Gemini REST API directly via fetch — no extra package needed.
 *
 * POST /api/ai/translate
 * Body: { texts: string[], sourceLang: string, targetLang: string }
 * Response: { translations: string[] }
 */

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Language code → human-readable name for the prompt
const LANG_NAMES: Record<string, string> = {
  AR: 'Arabic',
  EN: 'English',
  FR: 'French',
  DE: 'German',
  ES: 'Spanish',
  IT: 'Italian',
  PT: 'Portuguese',
  RU: 'Russian',
  ZH: 'Chinese (Simplified)',
  'ZH-TW': 'Chinese (Traditional)',
  JA: 'Japanese',
  KO: 'Korean',
  NL: 'Dutch',
  PL: 'Polish',
  TR: 'Turkish',
  SV: 'Swedish',
  DA: 'Danish',
  FI: 'Finnish',
  NO: 'Norwegian',
  CS: 'Czech',
  HU: 'Hungarian',
  RO: 'Romanian',
  SK: 'Slovak',
  BG: 'Bulgarian',
  HR: 'Croatian',
  UK: 'Ukrainian',
  VI: 'Vietnamese',
  ID: 'Indonesian',
  MS: 'Malay',
  TH: 'Thai',
  HI: 'Hindi',
  FA: 'Persian',
  HE: 'Hebrew',
};

function getLangName(code: string): string {
  const upper = code.toUpperCase();
  return LANG_NAMES[upper] ?? code;
}

function buildSystemPrompt(sourceLang: string, targetLang: string): string {
  const source =
    sourceLang.toUpperCase() === 'AUTO' ? 'the source language' : getLangName(sourceLang);
  const target = getLangName(targetLang);

  return `You are a professional literary translator specializing in translating books and long-form text.
Your task is to translate from ${source} to ${target}.

Rules:
- Translate ONLY the text inside each <seg> tag. Output ONLY the translated text inside the corresponding <out> tag.
- Preserve the original meaning, tone, and literary style — do not paraphrase or summarize.
- ${target === 'Arabic' ? 'Use Modern Standard Arabic (MSA) suitable for literary reading. Preserve proper nouns in transliteration when appropriate.' : `Use natural, fluent phrasing in ${target} appropriate for literary reading.`}
- Never add explanations, footnotes, or extra content outside the XML tags.
- Return ONLY valid XML in this exact format with no extra text before or after:
<translations>
  <out>translated text 1</out>
  <out>translated text 2</out>
</translations>`;
}

function buildUserMessage(texts: string[]): string {
  const segments = texts
    .map((t, i) => `<seg id="${i}">${t.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</seg>`)
    .join('\n');
  return `Translate these segments:\n${segments}`;
}

function parseTranslations(xml: string, count: number): string[] {
  const results: string[] = [];
  const regex = /<out>([\s\S]*?)<\/out>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    results.push(
      (match[1] ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim(),
    );
  }
  // Pad with empty strings if Gemini returned fewer segments than expected
  while (results.length < count) results.push('');
  return results.slice(0, count);
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: { message: string };
}

async function callGemini(
  apiKey: string,
  systemInstruction: string,
  userMessage: string,
): Promise<string> {
  const url = `${GEMINI_API_BASE}/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: userMessage }] }],
    generationConfig: {
      temperature: 0.1, // low temperature = consistent, faithful translations
      maxOutputTokens: 8192,
    },
  };

  let attempt = 0;
  const maxAttempts = 3;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = (await response.json()) as GeminiResponse;

      if (!response.ok) {
        // If we hit rate limits (429) or server errors (5xx), we might want to retry
        if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
          console.warn(`[Gemini translate] API error ${response.status}. Retrying attempt ${attempt}...`);
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt))); // Exponential backoff
          continue;
        }
        throw new Error(data.error?.message ?? `Gemini API error ${response.status}`);
      }

      return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      console.warn(`[Gemini translate] Network error: ${error}. Retrying attempt ${attempt}...`);
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
    }
  }

  return '';
}

export async function POST(req: Request): Promise<Response> {
  try {
    const apiKey = process.env['GEMINI_API_KEY'];
    if (!apiKey) {
      return Response.json({ error: 'Gemini API key not configured on server' }, { status: 503 });
    }

    const { texts, sourceLang = 'AUTO', targetLang = 'EN' } = (await req.json()) as {
      texts: string[];
      sourceLang?: string;
      targetLang?: string;
    };

    if (!texts || !Array.isArray(texts) || texts.length === 0) {
      return Response.json({ error: 'texts array is required' }, { status: 400 });
    }

    // Filter out blank lines — translate only non-empty segments
    const nonEmptyIndices: number[] = [];
    const nonEmptyTexts: string[] = [];
    texts.forEach((t, i) => {
      if (t?.trim()) {
        nonEmptyIndices.push(i);
        nonEmptyTexts.push(t);
      }
    });

    const translations = [...texts]; // blanks stay as-is

    if (nonEmptyTexts.length > 0) {
      const systemPrompt = buildSystemPrompt(sourceLang, targetLang);
      const userMessage = buildUserMessage(nonEmptyTexts);

      const responseText = await callGemini(apiKey, systemPrompt, userMessage);
      const translated = parseTranslations(responseText, nonEmptyTexts.length);

      // Stitch translated segments back into the full array
      nonEmptyIndices.forEach((originalIdx, translatedIdx) => {
        translations[originalIdx] = translated[translatedIdx] || texts[originalIdx] || '';
      });
    }

    return Response.json({ translations });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[Gemini translate] Error:', message);
    return Response.json({ error: `Translation failed: ${message}` }, { status: 500 });
  }
}
