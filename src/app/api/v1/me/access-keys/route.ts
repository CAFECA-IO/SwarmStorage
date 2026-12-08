import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { memberHashFromRequest } from '@/lib/room_access';
import { sessionFromHeaders } from '@/lib/auth_session';
import { createAccessKey, listAccessKeys } from '@/lib/access_keys';
import { rememberAccount } from '@/lib/accounts';
import { keyOwnerFromRequest, revokeKeys } from '@/lib/key_revocation';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261203 - Luphia) 處理 GET /api/v1/me/access-keys
 * 自己的存取金鑰 (S3 / MCP)；身分為 CAFECA 登入或 x-member-key (瀏覽器金鑰)
 */
export async function GET(request: NextRequest) {
  const memberHash = memberHashFromRequest(request.headers);
  if (!memberHash) return jsonFail(ApiCode.UNAUTHORIZED, 'Missing member key');
  await rememberAccount(sessionFromHeaders(request.headers));
  return jsonOk({ keys: await listAccessKeys(memberHash) }, 'OK', { headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Info: (20261203 - Luphia) 處理 POST /api/v1/me/access-keys
 * body: { name? }；Secret 只在這次回應中提供
 */
export async function POST(request: NextRequest) {
  try {
    const memberHash = memberHashFromRequest(request.headers);
    if (!memberHash) return jsonFail(ApiCode.UNAUTHORIZED, 'Missing member key');
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) ?? {};
    } catch {
      body = {};
    }
    const session = sessionFromHeaders(request.headers);
    await rememberAccount(session);
    const handle = session?.handle ?? null;
    const created = await createAccessKey(memberHash, body.name, handle);
    if ('error' in created) return jsonFail(ApiCode.VALIDATION_ERROR, created.error);
    return jsonOk(created, 'Access key created', { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Access Keys] Create failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}

/**
 * Info: (20261208 - Luphia) 處理 DELETE /api/v1/me/access-keys
 * 撤銷這個身分的全部金鑰 (網站登入，或以其中任一把金鑰驗證)；以金鑰換到的 token 一併作廢
 */
export async function DELETE(request: NextRequest) {
  const owner = await keyOwnerFromRequest(request);
  if (!owner.ok) return jsonFail(ApiCode.UNAUTHORIZED, owner.message);
  const removed = await revokeKeys(owner.memberHash, null);
  return jsonOk({ revoked: removed }, removed.length ? 'Access keys revoked' : 'No access keys');
}
