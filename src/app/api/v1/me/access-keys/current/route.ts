import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { keyOwnerFromRequest, revokeKeys } from '@/lib/key_revocation';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) 處理 DELETE /api/v1/me/access-keys/current
 * 撤銷這次請求所用的金鑰 (Authorization: Bearer <MCP token>)：外部服務只持有金鑰、不知道 ID 時用
 * (CAFECA 刪除用戶時先呼叫這裡，成功或回 401 後才刪除自己保管的那一份)
 */
export async function DELETE(request: NextRequest) {
  if (!request.headers.get('authorization')) return jsonFail(ApiCode.UNAUTHORIZED, 'Use the access key to revoke: Authorization: Bearer <MCP token>');
  const owner = await keyOwnerFromRequest(request);
  if (!owner.ok || !owner.keyId) return jsonFail(ApiCode.UNAUTHORIZED, owner.ok ? 'Invalid or revoked access key' : owner.message);
  const removed = await revokeKeys(owner.memberHash, [owner.keyId]);
  if (removed.length === 0) return jsonFail(ApiCode.UNAUTHORIZED, 'Invalid or revoked access key');
  return jsonOk({ accessKeyId: owner.keyId }, 'Access key revoked');
}
