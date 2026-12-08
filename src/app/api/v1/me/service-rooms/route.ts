import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { accountFromRequest } from '@/lib/account_http';
import { MAX_ROOM_READERS, SERVICE_ROOM_MAX, createServiceRoom, listServiceRooms, serviceQuotaBytes } from '@/lib/service_rooms';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

/**
 * Info: (20261208 - Luphia) GET /api/v1/me/service-rooms
 * 自己的服務房間、授權給自己讀取的服務房間、帳戶容量
 */
export async function GET(request: NextRequest) {
  const auth = await accountFromRequest(request);
  if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
  const { owned, shared } = await listServiceRooms(auth.memberHash);
  return jsonOk(
    {
      owned,
      shared,
      usedBytes: owned.reduce((sum, r) => sum + r.usedBytes, 0),
      quotaBytes: serviceQuotaBytes(),
      maxRooms: SERVICE_ROOM_MAX,
      maxReaders: MAX_ROOM_READERS,
    },
    'OK',
    NO_STORE
  );
}

/**
 * Info: (20261208 - Luphia) POST /api/v1/me/service-rooms
 * body: { id?: 16 字元 hex (未指定時隨機), name? }
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await accountFromRequest(request);
    if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) ?? {};
    } catch {
      body = {};
    }
    const created = await createServiceRoom({ ownerHash: auth.memberHash, ownerName: auth.handle, id: body.id, name: body.name });
    if ('error' in created) {
      const code = created.code === 'owned' || created.code === 'taken' ? ApiCode.CONFLICT : created.code === 'limit' ? ApiCode.FORBIDDEN : ApiCode.VALIDATION_ERROR;
      return jsonFail(code, created.error);
    }
    console.log(`[Service Room] Created ${created.id}`);
    return jsonOk({ id: created.id, bucket: created.id }, 'Service room created', NO_STORE);
  } catch (error) {
    console.error('[Service Room] Create failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
