import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { accountFromRequest } from '@/lib/account_http';
import { deleteServiceRoom, getOwnedServiceRoom, updateServiceRoom, type TServiceError } from '@/lib/service_rooms';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type TParams = { params: Promise<{ room_id: string }> };
const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

const failOf = (err: TServiceError) =>
  jsonFail(err.code === 'not_found' ? ApiCode.NOT_FOUND : err.code === 'limit' ? ApiCode.FORBIDDEN : err.code === 'not_empty' ? ApiCode.CONFLICT : ApiCode.VALIDATION_ERROR, err.error);

/**
 * Info: (20261208 - Luphia) GET /api/v1/me/service-rooms/[room_id] (只限房主)
 */
export async function GET(request: NextRequest, { params }: TParams) {
  const auth = await accountFromRequest(request);
  if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
  const room = await getOwnedServiceRoom((await params).room_id, auth.memberHash);
  if (!room) return jsonFail(ApiCode.NOT_FOUND, 'Room not found');
  return jsonOk(room, 'OK', NO_STORE);
}

/**
 * Info: (20261208 - Luphia) PATCH /api/v1/me/service-rooms/[room_id]
 * body: { name?, addReaders?: string[], addWriters?: string[], removeReaders?: string[] } (0x 地址或 @代稱)
 * 已在名單中的帳戶加到另一邊即改變權限 (read ↔ write)
 */
export async function PATCH(request: NextRequest, { params }: TParams) {
  const auth = await accountFromRequest(request);
  if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) ?? {};
  } catch {
    return jsonFail(ApiCode.VALIDATION_ERROR, 'Invalid JSON body');
  }
  const updated = await updateServiceRoom((await params).room_id, auth.memberHash, { name: body.name, addReaders: body.addReaders, addWriters: body.addWriters, removeReaders: body.removeReaders });
  if ('error' in updated) return failOf(updated);
  return jsonOk(updated, 'Room updated', NO_STORE);
}

/**
 * Info: (20261208 - Luphia) DELETE /api/v1/me/service-rooms/[room_id]：刪除房間與所有檔案 (不可復原)
 */
export async function DELETE(request: NextRequest, { params }: TParams) {
  const auth = await accountFromRequest(request);
  if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
  const deleted = await deleteServiceRoom((await params).room_id, auth.memberHash);
  if ('error' in deleted) return failOf(deleted);
  return jsonOk({ deleted: true, files: deleted.files }, 'Room deleted', NO_STORE);
}
