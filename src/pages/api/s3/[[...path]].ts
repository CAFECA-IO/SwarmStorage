import type { IncomingMessage, ServerResponse } from 'http';
import { Readable } from 'stream';
import { handleS3, s3Options } from '@/lib/s3_handler';

/**
 * Info: (20261203 - Luphia)
 * S3 相容介面：對外網址 /s3/<房號>/<檔案路徑> (next.config.ts 改寫到這裡；詳見 src/lib/s3_handler.ts 與 README)
 * 使用 Pages Router 的 API route 直接寫入 Node.js 回應：App Router 的 route handler 會移除 Content-Length，
 * S3 用戶端需要它 (HEAD 取得物件大小、分段下載)
 */

export const config = {
  api: { bodyParser: false, responseLimit: false, externalResolver: true },
};

function toRequest(req: IncomingMessage): Request {
  const host = req.headers.host ?? 'localhost';
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach(v => headers.append(name, v));
    else if (typeof value === 'string') headers.set(name, value);
  }
  const method = (req.method ?? 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(`http://${host}${req.url ?? '/'}`, {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
    // Info: (20261203 - Luphia) 串流請求內容需要 duplex: 'half'
    ...(hasBody ? { duplex: 'half' } : {}),
  } as RequestInit);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const response = req.method === 'OPTIONS' ? s3Options() : await handleS3(toRequest(req));
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body || req.method === 'HEAD') {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as import('stream/web').ReadableStream<Uint8Array>);
  res.on('close', () => body.destroy());
  body.on('error', err => {
    console.error('[S3] Response stream failed:', err instanceof Error ? err.message : err);
    res.destroy();
  });
  body.pipe(res);
}
