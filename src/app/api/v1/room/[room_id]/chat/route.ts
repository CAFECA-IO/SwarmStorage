import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { isStoredRoomId } from '@/lib/room_access';
import { CHAT_MAX_LENGTH, chatReadable, publish, resolveChatToken } from '@/lib/chat_hub';
import { messagesBefore } from '@/lib/chat_store';
import { onMessagePublished } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261105 - Luphia) 處理 POST /api/v1/room/[room_id]/chat
 * Authorization: Bearer <chat token>，body: { text }
 * Info: (20261208 - Luphia) 位置訊息：body: { location: { lat, lng, accuracy? }, text? }，伺服器附上位置截圖
 * 訊息存進房間的聊天紀錄 (房間存在期間保留) 並轉發給在線成員；伺服器 log 不記錄內容
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ room_id: string }> }
) {
  try {
    const { room_id: roomId } = await params;
    if (!isStoredRoomId(roomId)) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid room number');

    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;

    let body: { text?: unknown; location?: unknown } | null = null;
    try {
      body = await request.json();
    } catch {
      return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid JSON body');
    }

    const sender = resolveChatToken(roomId, token)?.memberHash ?? null;
    const result = await publish(roomId, token, body?.text ?? null, body?.location);
    if (!result.ok) {
      if (result.reason === 'token') return jsonFail(ApiCode.UNAUTHORIZED, 'Invalid or expired chat token');
      if (result.reason === 'locked') return jsonFail(ApiCode.FORBIDDEN, 'Unlock this room to join the chat');
      if (result.reason === 'rate') return jsonFail(ApiCode.RATE_LIMIT, 'Too many messages, slow down');
      if (result.reason === 'location') return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid location: lat -90 to 90, lng -180 to 180, accuracy in meters');
      return jsonFail(ApiCode.VALIDATION_ERROR, `Message must be 1-${CHAT_MAX_LENGTH} characters`);
    }

    // Info: (20261208 - Luphia) 收件匣：送出者讀到這一則；推送給這間房的帳戶層級連線
    await onMessagePublished(roomId, result.message, sender).catch(err => console.warn('[Inbox] Notify failed:', err instanceof Error ? err.message : err));
    return jsonOk({ id: result.message.id, sentAt: result.message.sentAt, seq: result.message.seq, location: result.message.location ?? null });
  } catch (error) {
    // Info: (20261105 - Luphia) 只記錄錯誤類型，不記錄訊息內容
    console.error('[Chat] Send failed:', error instanceof Error ? error.name : 'unknown');
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}

const PAGE_SIZE = 100;

/**
 * Info: (20261205 - Luphia) 處理 GET /api/v1/room/[room_id]/chat?before=<seq>
 * Authorization: Bearer <chat token>；讀取更早的聊天紀錄 (每次最多 100 則)
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ room_id: string }> }) {
  const { room_id: roomId } = await params;
  if (!isStoredRoomId(roomId)) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid room number');
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  if (!resolveChatToken(roomId, token)) return jsonFail(ApiCode.UNAUTHORIZED, 'Invalid or expired chat token');
  if (!chatReadable(roomId, token)) return jsonFail(ApiCode.FORBIDDEN, 'Unlock this room to read the chat');
  const before = Number(request.nextUrl.searchParams.get('before'));
  if (!Number.isInteger(before) || before < 1) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid before');
  const page = await messagesBefore(roomId, before, PAGE_SIZE);
  return jsonOk(page, 'OK', { headers: { 'Cache-Control': 'no-store' } });
}
