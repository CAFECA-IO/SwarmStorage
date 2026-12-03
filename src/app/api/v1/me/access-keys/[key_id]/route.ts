import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { memberHashFromRequest } from '@/lib/room_access';
import { revokeAccessKey } from '@/lib/access_keys';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261203 - Luphia) 處理 DELETE /api/v1/me/access-keys/[key_id]：撤銷存取金鑰 (立即失效)
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ key_id: string }> }) {
  const memberHash = memberHashFromRequest(request.headers);
  if (!memberHash) return jsonFail(ApiCode.UNAUTHORIZED, 'Missing member key');
  const { key_id: keyId } = await params;
  if (!(await revokeAccessKey(memberHash, keyId))) return jsonFail(ApiCode.NOT_FOUND, 'Access key not found');
  return jsonOk({ accessKeyId: keyId }, 'Access key revoked');
}
