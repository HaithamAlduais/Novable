import { getAccessToken } from './access';

const getErrorMessage = (errorData: unknown): string | null => {
  if (!errorData || typeof errorData !== 'object') return null;

  const { error, message } = errorData as {
    error?: unknown;
    message?: unknown;
  };

  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const nestedMessage = (error as { message?: unknown }).message;
    if (typeof nestedMessage === 'string') return nestedMessage;
  }
  if (typeof message === 'string') return message;

  return null;
};

export const fetchWithTimeout = (url: string, options: RequestInit = {}, timeout = 10000) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort('Request timed out'), timeout);

  return fetch(url, {
    ...options,
    signal: controller.signal,
  }).finally(() => clearTimeout(id));
};

export const fetchWithAuth = async (url: string, options: RequestInit) => {
  const token = await getAccessToken();
  if (!token) {
    throw new Error('Not authenticated');
  }
  const headers = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };

  const response = await fetch(url, { ...options, headers });

  if (!response.ok) {
    const errorData = await response.json().catch(() => null);
    const errorMessage = getErrorMessage(errorData) || 'Request failed';
    console.warn('Error:', errorMessage);
    throw new Error(errorMessage);
  }

  return response;
};
