
import { NextRequest } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { ROOM_BASE_DIR } from '@/lib/room_access';


/**
 * Info: (20261203 - Luphia)
 * 只提供讀取：舊的 POST (任意設定期限) 已移除，可被用來免費延長房間，且沒有房主的房間任何人都能改。
 * 保存時間改由 PATCH /settings (房主，限 10 分鐘 ~ 7 天) 與付款延長設定
 */

/**
 * Info: (20261105 - Luphia) 處理 GET /api/v1/room/[room_id]/expiration
 * 回傳房間到期時間；未設定時 payload 為 { expiresAt: null }
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ room_id: string }> }
) {
  try {
    const { room_id: roomId } = await params;
    if (!/^\d{6}$/.test(roomId)) {
      return jsonFail(ApiCode.VALIDATION_ERROR, "Invalid room number");
    }
    const roomPath = path.join(ROOM_BASE_DIR, roomId);

    try {
      await fs.access(roomPath);
    } catch {
      return jsonFail(ApiCode.NOT_FOUND, "Room not found");
    }

    let expiration: { expiresAt: number; setAt: number; minutes: number } | null = null;
    try {
      const config = JSON.parse(await fs.readFile(path.join(roomPath, '_config.json'), 'utf-8'));
      if (config.expiration && typeof config.expiration.expiresAt === 'number') {
        expiration = config.expiration;
      }
    } catch {
      // Info: (20261105 - Luphia) 沒有設定檔 = 未設定到期時間
    }

    if (expiration && Date.now() > expiration.expiresAt) {
      return jsonFail(ApiCode.NOT_FOUND, "Room expired");
    }

    return jsonOk({
      expiresAt: expiration?.expiresAt ?? null,
      setAt: expiration?.setAt ?? null,
      minutes: expiration?.minutes ?? null,
      serverTime: Date.now(),
    }, "OK");
  } catch (error) {
    console.error('[Room Expiration API] Error reading expiration:', error);
    return jsonFail(ApiCode.SERVER_ERROR, "Internal Server Error");
  }
}
