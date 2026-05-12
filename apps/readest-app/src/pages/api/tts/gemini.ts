import type { NextApiRequest, NextApiResponse } from 'next';
import { NextRequest } from 'next/server';
import { POST } from '@/libs/geminiTTSApi';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4mb',
    },
    responseLimit: false,
  },
};

const getHeaderValue = (value: string | string[] | undefined) => {
  return Array.isArray(value) ? value[0] : value;
};

const getRequestBody = (body: unknown) => {
  return typeof body === 'string' ? body : JSON.stringify(body ?? {});
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      error: {
        message: 'Method not allowed',
        type: 'method_not_allowed',
      },
    });
    return;
  }

  const headers = new Headers({
    'Content-Type': getHeaderValue(req.headers['content-type']) || 'application/json',
  });
  const authorization = getHeaderValue(req.headers.authorization);
  if (authorization) {
    headers.set('Authorization', authorization);
  }

  const routeResponse = await POST(
    new NextRequest('http://localhost/api/tts/gemini', {
      method: 'POST',
      headers,
      body: getRequestBody(req.body),
    }),
  );

  res.status(routeResponse.status);
  routeResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  const responseBody = Buffer.from(await routeResponse.arrayBuffer());
  res.send(responseBody);
}
