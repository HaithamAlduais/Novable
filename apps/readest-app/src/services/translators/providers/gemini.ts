import { stubTranslation as _ } from '@/utils/misc';
import { getAPIBaseUrl } from '@/services/environment';
import { TranslationProvider } from '../types';

const GEMINI_TRANSLATE_ENDPOINT = getAPIBaseUrl() + '/ai/translate';

export const geminiProvider: TranslationProvider = {
  name: 'gemini',
  label: _('Gemini AI'),
  // No auth required — the API key lives server-side only
  authRequired: false,
  translate: async (
    texts: string[],
    sourceLang: string,
    targetLang: string,
  ): Promise<string[]> => {
    if (!texts.length) return [];

    const response = await fetch(GEMINI_TRANSLATE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts, sourceLang, targetLang }),
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error ?? `Gemini translation failed: ${response.status}`);
    }

    const data = (await response.json()) as { translations: string[] };

    if (!data.translations || !Array.isArray(data.translations)) {
      throw new Error('Invalid response from Gemini translation service');
    }

    // Fall back to original text for any empty/missing translation slot
    return texts.map((original, i) => data.translations[i] || original);
  },
};
