import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { verifyWebhook, webhookSecret } from '@/lib/cafeca_webhook';
import { deleteAccount } from '@/lib/account_deletion';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Info: (20261208 - Luphia) 處理 POST /api/v1/integrations/cafeca/account-deleted
 * CAFECA 伺服器通知用戶已刪除 (用戶沒有存取金鑰、或 CAFECA 已無法使用金鑰時)
 * body: { account: "0x…" }；簽章見 cafeca_webhook.ts。帳戶從未使用過 DropHere 時也回成功 (清除結果為 0)
 */
export async function POST(request: NextRequest) {
  const secret = webhookSecret();
  if (!secret) return jsonFail(ApiCode.NOT_FOUND, 'Not found');
  const raw = await request.text();
  if (raw.length > 4096) return jsonFail(ApiCode.VALIDATION_ERROR, 'Body is too large');
  const verified = verifyWebhook(secret, request.headers.get('x-cafeca-timestamp'), request.headers.get('x-cafeca-signature'), raw);
  if (!verified.ok) return jsonFail(ApiCode.UNAUTHORIZED, verified.message);
  let account = '';
  try {
    const body = JSON.parse(raw) as { account?: unknown };
    account = typeof body.account === 'string' ? body.account.trim().toLowerCase() : '';
  } catch {
    account = '';
  }
  if (!/^0x[0-9a-f]{40}$/.test(account)) return jsonFail(ApiCode.VALIDATION_ERROR, 'account must be a CAFECA account address (0x…)');
  if (verified.duplicate) return jsonOk({ account, duplicate: true }, 'Already processed');
  try {
    return jsonOk(await deleteAccount(account), 'Account deleted');
  } catch (error) {
    console.error('[Account] Webhook delete failed:', error instanceof Error ? error.message : error);
    return jsonFail(ApiCode.SERVER_ERROR, 'Internal Server Error');
  }
}
