import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { getCallConfig, moderateCall, setCachedParticipantCount } from '@/lib/call_service';
import { resolveCallMember } from '@/lib/call_access';
import { announceCall } from '@/lib/chat_hub';
import { leaveCallPresence } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261209 - Luphia) POST /api/v1/room/[room_id]/call/leave
 * 掛斷 (Authorization: Bearer <chat token>)：把自己移出 LiveKit 房間並立即更新通話狀態，不等 webhook
 * - 發起人在對方接起前掛斷：對方所有裝置立即收到 call-ended (outcome: unanswered) 並停止響鈴
 * - 最後一個人離開：收件匣與 Room Chat 串流收到 call-ended (含 duration 通話時長)
 * - 不在通話中也回 200 (重複掛斷、網頁關閉時以 keepalive 送出)
 * 回傳 { participants }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ room_id: string }> }) {
  try {
    const { room_id: roomId } = await params;
    const config = getCallConfig();
    if (!config) return jsonFail(ApiCode.NOT_FOUND, 'Calls are not enabled on this server');
    const member = await resolveCallMember(roomId, request);
    if (!member) return jsonFail(ApiCode.UNAUTHORIZED, 'Join the room first');
    // Info: (20261209 - Luphia) 先移出 LiveKit 再更新名單，避免之後向 LiveKit 查詢時又把這個人算回來
    await moderateCall(config, roomId, member.identity, 'remove');
    const participants = leaveCallPresence(roomId, member.identity);
    if (participants !== null) {
      setCachedParticipantCount(roomId, participants);
      announceCall(roomId, participants);
    }
    return jsonOk({ participants: participants ?? null }, 'Left the call', { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Call] Leave failed:', error instanceof Error ? error.message : 'unknown');
    return jsonFail(ApiCode.SERVER_ERROR, 'Call service unavailable');
  }
}
