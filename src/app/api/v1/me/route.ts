import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { accountFromRequest } from '@/lib/account_http';
import { SESSION_COOKIE } from '@/lib/auth_session';
import { deleteAccount } from '@/lib/account_deletion';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) 處理 DELETE /api/v1/me：刪除這個 CAFECA 帳戶在 DropHere 的資料 (不可復原)
 * 身分：網站的 CAFECA 登入，或這個帳戶的存取金鑰 (Authorization: Bearer <MCP token>)
 * body: { confirm: "<帳戶地址 0x…>" }：防止誤刪
 * 會撤銷全部金鑰與登入、刪除 CAFECA Room、移出別人的授權名單；留在其他房間的訊息與檔案改為已刪除的使用者
 */
export async function DELETE(request: NextRequest) {
  try {
    const auth = await accountFromRequest(request);
    if (!auth.ok) return jsonFail(ApiCode.UNAUTHORIZED, auth.message);
    if (!auth.account) return jsonFail(ApiCode.UNAUTHORIZED, 'Unknown CAFECA account');
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) ?? {};
    } catch {
      body = {};
    }
    const confirm = typeof body.confirm === 'string' ? body.confirm.trim().toLowerCase() : '';
    if (confirm !== auth.account) {
      return jsonFail(ApiCode.VALIDATION_ERROR, 'To delete this account, send { "confirm": "<your CAFECA account address>" }');
    }
    const result = await deleteAccount(auth.account);
    const response = jsonOk(result, 'Account deleted', { headers: { 'Cache-Control': 'no-store' } });
    response.cookies.set(SESSION_COOKIE, '', { path: '/', maxAge: 0 });
    return response;
  } catch (error) {
    console.error('[Account] Delete failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
