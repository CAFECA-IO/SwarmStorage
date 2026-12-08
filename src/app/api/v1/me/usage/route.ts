import { NextRequest } from 'next/server';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { sessionFromHeaders } from '@/lib/auth_session';
import { memberHashFromRequest } from '@/lib/room_access';
import { rememberAccount } from '@/lib/accounts';
import { usageFor } from '@/lib/usage';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) GET /api/v1/me/usage
 * 自己在平台上的用量 (CAFECA 登入，或未登入時這個瀏覽器的身分)
 */
export async function GET(request: NextRequest) {
  try {
    const memberHash = memberHashFromRequest(request.headers);
    if (!memberHash) return jsonFail(ApiCode.UNAUTHORIZED, 'Missing member key');
    const session = sessionFromHeaders(request.headers);
    await rememberAccount(session);
    return jsonOk(await usageFor(memberHash, !!session), 'OK', { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Usage] Failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
