import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { isStoredRoomId } from '@/lib/room_access';
import { resolveChatToken } from '@/lib/chat_hub';
import { inboxIdentity } from '@/lib/account_http';
import { markRead } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) POST /api/v1/room/[room_id]/chat/read
 * body: { seq }：記錄我讀到哪一則 (存在 DropHere，換裝置也同步；只會往後移動，不超過最新一則)
 * 身分：存取金鑰、這間房的聊天 token、網站登入或瀏覽器金鑰；回傳 { lastRead, unread, latestSeq }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ room_id: string }> }) {
  try {
    const { room_id: roomId } = await params;
    if (!isStoredRoomId(roomId)) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid room number');
    const auth = await inboxIdentity(request, { chatToken: token => resolveChatToken(roomId, token)?.memberHash ?? null });
    if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
    let body: { seq?: unknown } | null = null;
    try {
      body = await request.json();
    } catch {
      return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid JSON body');
    }
    const seq = Number(body?.seq);
    if (!Number.isInteger(seq) || seq < 0) return jsonFail(ApiCode.VALIDATION_ERROR, 'seq must be a message sequence number (integer ≥ 0)');
    const result = await markRead(auth.memberHash, roomId, seq);
    if (!result) return jsonFail(ApiCode.NOT_FOUND, 'Room not found');
    return jsonOk(result, 'OK', { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Inbox] Read failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
