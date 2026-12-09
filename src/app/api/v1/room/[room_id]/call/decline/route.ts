import { NextRequest, NextResponse } from 'next/server';
import { fail, jsonFail, jsonOk } from '@/lib/response';
import { ApiCode, HTTP_MAP } from '@/lib/status';
import { isStoredRoomId } from '@/lib/room_access';
import { announceCallDeclined, resolveChatToken } from '@/lib/chat_hub';
import { inboxIdentity } from '@/lib/account_http';
import { accountOf } from '@/lib/accounts';
import { DECLINE_REASONS, declineCall, type TDeclineReason } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const FAILURES = {
  not_found: [ApiCode.NOT_FOUND, 'Room not found'],
  disabled: [ApiCode.NOT_FOUND, 'Calls are not enabled on this server'],
  no_call: [ApiCode.CONFLICT, 'There is no call in this room'],
  stale: [ApiCode.CONFLICT, 'That call has ended; a different call is in progress'],
  joined: [ApiCode.CONFLICT, 'You are in this call; leave it instead of declining'],
  own_call: [ApiCode.CONFLICT, 'You started this call'],
} as const;

/**
 * Info: (20261209 - Luphia) POST /api/v1/room/[room_id]/call/decline
 * 拒接來電。body: { callId?, reason?: "declined" | "busy" }
 * - callId：收件匣 call.id；帶上時只拒接那一通 (已結束或換了另一通回 409)
 * - 身分：存取金鑰、這間房的聊天 token、網站登入或瀏覽器金鑰 (與已讀 API 相同)
 * - 所有裝置停止響鈴 (收件匣 call-declined)；房內與通話中的人收到 call-declined (附 awaiting：還在響鈴的人數)
 * - (20261209 - Luphia) 沒接通、發起人獨自在通話中且 awaiting 為 0 時，DropHere 網頁的發起人自動掛斷
 * - 之後仍可加入這一通 (加入即撤回拒接)
 * 回傳 { room, callId, decline, call }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ room_id: string }> }) {
  try {
    const { room_id: roomId } = await params;
    if (!isStoredRoomId(roomId)) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid room number');
    let chatName: string | null = null;
    const auth = await inboxIdentity(request, {
      chatToken: token => {
        const entry = resolveChatToken(roomId, token);
        chatName = entry?.nickname ?? null;
        return entry?.memberHash ?? null;
      },
    });
    if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
    let body: { callId?: unknown; reason?: unknown } = {};
    try {
      const text = await request.text();
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid JSON body');
    }
    if (body.callId !== undefined && (typeof body.callId !== 'string' || !/^[0-9a-f]{16}$/.test(body.callId))) {
      return jsonFail(ApiCode.VALIDATION_ERROR, 'callId must be the call.id from the summary or events');
    }
    if (body.reason !== undefined && !DECLINE_REASONS.includes(body.reason as TDeclineReason)) {
      return jsonFail(ApiCode.VALIDATION_ERROR, `reason must be one of: ${DECLINE_REASONS.join(', ')}`);
    }
    const handle = (await accountOf(auth.memberHash))?.handle;
    const name = handle ? `@${handle}` : chatName;
    const result = await declineCall(auth.memberHash, roomId, {
      callId: (body.callId as string | undefined) ?? null,
      reason: body.reason as TDeclineReason | undefined,
      name,
    });
    if (!result.ok) {
      const [code, message] = FAILURES[result.reason];
      // Info: (20261209 - Luphia) 409 時附上目前的通話狀態，客戶端可直接更新畫面
      if (!result.call) return jsonFail(code, message);
      return NextResponse.json({ ...fail(code, message), payload: { room: roomId, call: result.call } }, { status: HTTP_MAP[code] });
    }
    if (result.changed) {
      announceCallDeclined(
        roomId,
        result.call.id!,
        { identity: result.decline.identity, name: result.decline.name, reason: result.decline.reason, at: result.decline.at },
        result.call.awaiting
      );
    }
    return jsonOk({ room: roomId, callId: result.call.id, decline: result.decline, call: result.call }, 'Call declined', { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Call] Decline failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
