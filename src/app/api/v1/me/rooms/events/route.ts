import { NextRequest } from 'next/server';
import { jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { inboxIdentity } from '@/lib/account_http';
import { openInbox, type TInboxEvent } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEARTBEAT_MS = 25000;
// Info: (20261208 - Luphia) 以 ?token= 連線時允許其他網站的網頁直接開 EventSource (不帶 cookie，只靠串流 token)
const CORS = { 'Access-Control-Allow-Origin': '*' };
const MAX_QUEUED = 500;

/**
 * Info: (20261208 - Luphia) GET /api/v1/me/rooms/events (Server-Sent Events)
 * 我所在的每一間房的新訊息、已讀位置 (其他裝置)、通話開始 / 更新 / 結束、房間加入或移除，都從這一條推送
 * 第一則為 ready (全部房間的摘要)；重新連線時同樣先收到 ready，不需要補送
 */
export async function GET(request: NextRequest) {
  const streamToken = request.nextUrl.searchParams.get('token');
  const cors = streamToken ? CORS : {};
  const auth = await inboxIdentity(request, { streamToken });
  if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message, { headers: cors });

  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let close = () => {};
      const timers: { heartbeat?: ReturnType<typeof setInterval> } = {};
      const write = (chunk: string) => {
        if (closed) return;
        if (controller.desiredSize !== null && controller.desiredSize < -MAX_QUEUED) {
          stop();
          return;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          stop();
        }
      };
      stop = () => {
        if (closed) return;
        closed = true;
        if (timers.heartbeat) clearInterval(timers.heartbeat);
        close();
        try {
          controller.close();
        } catch {
          // Info: (20261208 - Luphia) 已關閉
        }
      };
      write('retry: 3000\n\n');
      request.signal.addEventListener('abort', () => stop());
      try {
        close = await openInbox(auth.memberHash, (event: TInboxEvent) => write(`data: ${JSON.stringify(event)}\n\n`), { keyId: auth.keyId, close: () => stop() });
      } catch (err) {
        console.error('[Inbox] Stream failed:', err instanceof Error ? err.message : err);
        stop();
        return;
      }
      if (closed) close();
      timers.heartbeat = setInterval(() => write('event: ping\ndata: {}\n\n'), HEARTBEAT_MS);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...cors,
    },
  });
}
