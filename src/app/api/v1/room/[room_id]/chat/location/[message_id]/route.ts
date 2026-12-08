import { NextRequest } from 'next/server';
import { jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { isStoredRoomId } from '@/lib/room_access';
import { chatReadable, resolveChatToken } from '@/lib/chat_hub';
import { readLocationImage } from '@/lib/chat_store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) 處理 GET /api/v1/room/[room_id]/chat/location/[message_id]
 * Authorization: Bearer <chat token>；位置訊息的截圖 (JPEG)。權限與讀聊天紀錄相同 (付費房需解鎖)
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ room_id: string; message_id: string }> }) {
  const { room_id: roomId, message_id: messageId } = await params;
  if (!isStoredRoomId(roomId)) return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid room number');
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  if (!resolveChatToken(roomId, token)) return jsonFail(ApiCode.UNAUTHORIZED, 'Invalid or expired chat token');
  if (!chatReadable(roomId, token)) return jsonFail(ApiCode.FORBIDDEN, 'Unlock this room to read the chat');
  const image = await readLocationImage(roomId, messageId);
  if (!image) return jsonFail(ApiCode.NOT_FOUND, 'Location image not found');
  return new Response(new Uint8Array(image), {
    headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(image.length), 'Cache-Control': 'private, max-age=86400, immutable' },
  });
}
