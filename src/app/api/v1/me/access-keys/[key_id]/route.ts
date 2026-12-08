import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { keyOwnerFromRequest, revokeKeys } from '@/lib/key_revocation';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261203 - Luphia) 處理 DELETE /api/v1/me/access-keys/[key_id]：撤銷存取金鑰 (立即失效)
 * Info: (20261208 - Luphia) 也接受金鑰驗證 (Authorization: Bearer <MCP token>)：只能撤銷同一身分的金鑰；
 * 以金鑰換到的聊天 token、收件匣串流 token 一併作廢
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ key_id: string }> }) {
  const owner = await keyOwnerFromRequest(request);
  if (!owner.ok) return jsonFail(ApiCode.UNAUTHORIZED, owner.message);
  const { key_id: keyId } = await params;
  const removed = await revokeKeys(owner.memberHash, [keyId]);
  if (removed.length === 0) return jsonFail(ApiCode.NOT_FOUND, 'Access key not found');
  return jsonOk({ accessKeyId: keyId }, 'Access key revoked');
}
