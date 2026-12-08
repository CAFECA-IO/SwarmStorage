import { NextRequest, NextResponse } from 'next/server';
import { announceCall } from '@/lib/chat_hub';
import { getCallConfig, invalidateParticipantCount, listCallParticipants, receiveWebhook, roomIdFromCallRoom, setCachedParticipantCount } from '@/lib/call_service';
import { updateCallPresence } from '@/lib/room_inbox';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261106 - Luphia) 處理 POST /api/v1/livekit/webhook
 * LiveKit 事件 (以 API secret 驗證簽章)：通話人數變更時即時通知房間成員
 * 共用 LiveKit 時會收到其他服務 (Hills) 的事件，依房間名稱前綴略過
 */
export async function POST(request: NextRequest) {
  const config = getCallConfig();
  if (!config) return new NextResponse(null, { status: 404 });
  let event;
  try {
    event = await receiveWebhook(config, await request.text(), request.headers.get('authorization'));
  } catch {
    return new NextResponse(null, { status: 401 });
  }

  const roomId = roomIdFromCallRoom(config, event.room?.name);
  if (!roomId) return new NextResponse(null, { status: 204 });

  if (event.event === 'room_finished') {
    setCachedParticipantCount(roomId, 0);
    announceCall(roomId, 0);
    // Info: (20261208 - Luphia) 收件匣：通話結束
    updateCallPresence(roomId, [], 'webhook');
  } else if (event.event === 'participant_joined' || event.event === 'participant_left') {
    // Info: (20261106 - Luphia) 事件附帶的房間人數可能尚未更新，改以 LiveKit API 查詢；離開事件需排除離開者
    invalidateParticipantCount(roomId);
    const leaving = event.event === 'participant_left' ? event.participant?.identity : undefined;
    const list = await listCallParticipants(config, roomId).catch(() => null);
    if (list) {
      const present = list.filter(p => p.identity !== leaving);
      // Info: (20261208 - Luphia) 加入事件時 LiveKit 的名單可能還沒有這個人：補上
      const joining = event.event === 'participant_joined' ? event.participant : undefined;
      if (joining?.identity && !present.some(p => p.identity === joining.identity)) {
        present.push({ identity: joining.identity, name: joining.name, joinedAt: Number(joining.joinedAt ?? 0) * 1000 || Date.now() });
      }
      const count = present.length;
      setCachedParticipantCount(roomId, count);
      announceCall(roomId, count);
      // Info: (20261208 - Luphia) 收件匣：通話開始、人數改變或結束 (含發起人)
      updateCallPresence(roomId, present, 'webhook');
    }
  }
  return new NextResponse(null, { status: 204 });
}
