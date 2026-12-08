import { NextRequest } from 'next/server';
import { refreshGate } from '@/lib/room_paid';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { checkRoomAccess, clientIdFrom, memberHashFromRequest } from '@/lib/room_access';
import { issueChatToken, onlineCount } from '@/lib/chat_hub';
import { sessionFromHeaders } from '@/lib/auth_session';
import { resolveBearerToken } from '@/lib/access_keys';
import { rememberRoomJoin } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261105 - Luphia) 處理 POST /api/v1/room/[room_id]/chat/join
 * 驗證房間密碼與到期時間後，發給聊天 token 與匿名暱稱
 * (EventSource 無法帶自訂標頭，因此改用 token 連線)
 * Info: (20261208 - Luphia) 外部服務：Authorization: Bearer <MCP token> 以存取金鑰的身分加入 (CAFECA 帳戶的代稱作為暱稱)；
 * CAFECA Room 也可加入 (只限房主與授權的帳戶)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ room_id: string }> }
) {
  try {
    const { room_id: roomId } = await params;
    const auth = request.headers.get('authorization') ?? '';
    let memberHash = memberHashFromRequest(request.headers);
    // Info: (20261108 - Luphia) 以 CAFECA 登入且同意提供代稱時，以代稱作為暱稱
    let handle = sessionFromHeaders(request.headers)?.handle ?? null;
    let keyId: string | null = null;
    if (auth) {
      const key = auth.startsWith('Bearer ') ? await resolveBearerToken(auth.slice(7).trim()) : null;
      if (!key) return jsonFail(ApiCode.UNAUTHORIZED, 'Invalid or revoked access key');
      memberHash = key.memberHash;
      handle = key.handle;
      keyId = key.accessKeyId;
    }
    const access = await checkRoomAccess(roomId, request.headers.get('x-room-password'), memberHash, clientIdFrom(request.headers), { allowService: true });
    if (!access.ok) return jsonFail(access.code, access.message);
    // Info: (20261120 - Luphia) 付費房：更新聊天推送的閘門 (重啟後第一個加入的人會建立)
    await refreshGate(roomId, access.config);
    const { token, member, expiresAt } = issueChatToken(roomId, access.expiresAt, memberHash, handle, keyId);
    // Info: (20261208 - Luphia) 記入這個身分的房間 (收件匣：未讀數、通話與即時推送)
    await rememberRoomJoin(memberHash, roomId, access.config).catch(err => console.warn('[Inbox] Remember join failed:', err instanceof Error ? err.message : err));
    return jsonOk({ token, ...member, expiresAt, online: onlineCount(roomId) }, 'OK', {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[Chat] Join failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
