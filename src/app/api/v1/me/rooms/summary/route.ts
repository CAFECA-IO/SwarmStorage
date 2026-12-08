import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { inboxIdentity } from '@/lib/account_http';
import { inboxSummary, issueStreamToken } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) GET /api/v1/me/rooms/summary
 * 我所在的每一間房：最新訊息序號、已讀位置、未讀數、最後一則訊息、通話 (人數、發起人、我是否在通話中)
 * 另回傳 streamToken：給不能帶標頭的 EventSource 連 /api/v1/me/rooms/events?token= 用 (一小時)
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await inboxIdentity(request);
    if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
    const rooms = await inboxSummary(auth.memberHash);
    const stream = issueStreamToken(auth.memberHash, auth.keyId);
    return jsonOk(
      { rooms, unread: rooms.reduce((sum, r) => sum + r.unread, 0), streamToken: stream.token, streamTokenExpiresAt: stream.expiresAt, serverTime: Date.now() },
      'OK',
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[Inbox] Summary failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
