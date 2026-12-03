
import { NextRequest } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { ROOM_BASE_DIR, isValidRoomId } from '@/lib/room_access';

/**
 * Info: (20261203 - Luphia)
 * 只提供讀取 (是否有密碼)：舊的 POST / DELETE 已移除，密碼改由 PATCH /settings (房主) 設定
 */


export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ room_id: string }> }
) {
  try {
    const { room_id: roomId } = await params;
    if (!isValidRoomId(roomId)) {
      return jsonFail(ApiCode.VALIDATION_ERROR, "Invalid room number");
    }
    const roomPath = path.join(ROOM_BASE_DIR, roomId);
    const configPath = path.join(roomPath, '_config.json');

    try {
      const existing = await fs.readFile(configPath, 'utf-8');
      const config = JSON.parse(existing);
      return jsonOk({ hasPassword: !!config.passwordHash }, "OK");
    } catch {
      return jsonOk({ hasPassword: false }, "OK");
    }
  } catch (error) {
    console.error('[Room Password API] Error checking password:', error);
    return jsonFail(ApiCode.SERVER_ERROR, "Internal Server Error");
  }
}
