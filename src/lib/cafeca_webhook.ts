import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Info: (20261208 - Luphia)
 * CAFECA 平台通知 (伺服器對伺服器)：用戶已在 CAFECA 刪除帳戶
 * - 共用密鑰：CAFECA_WEBHOOK_SECRET (至少 32 字元)；未設定時此通知不開放
 * - 標頭 X-Cafeca-Timestamp：Unix 秒；與伺服器時間相差超過 5 分鐘時拒絕
 * - 標頭 X-Cafeca-Signature：sha256=<hex>，內容為 HMAC-SHA256(secret, "<timestamp>.<原始 body>")
 * - 同一個簽章在有效時間內只執行一次：重送 (例如網路逾時後重試) 回成功但不再執行，
 *   避免被重放而刪掉用戶之後重新登入的新帳戶
 */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export function webhookSecret(): string | null {
  const secret = process.env.CAFECA_WEBHOOK_SECRET?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

export const signWebhook = (secret: string, timestamp: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

const globalForWebhook = globalThis as unknown as { dropHereWebhookSeen?: Map<string, number> };
const seen = (globalForWebhook.dropHereWebhookSeen ??= new Map<string, number>());

export function verifyWebhook(
  secret: string,
  timestamp: string | null,
  signature: string | null,
  body: string,
  now = Date.now()
): { ok: true; duplicate: boolean } | { ok: false; message: string } {
  if (!timestamp || !/^\d{9,11}$/.test(timestamp)) return { ok: false, message: 'Missing or invalid X-Cafeca-Timestamp' };
  if (Math.abs(now / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return { ok: false, message: 'Timestamp is too old or in the future' };
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return { ok: false, message: 'Missing or invalid X-Cafeca-Signature' };
  const expected = Buffer.from(signWebhook(secret, timestamp, body));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, message: 'Signature does not match' };
  seen.forEach((at, key) => {
    if (at < now - WEBHOOK_TOLERANCE_SECONDS * 2000) seen.delete(key);
  });
  if (seen.has(signature)) return { ok: true, duplicate: true };
  seen.set(signature, now);
  return { ok: true, duplicate: false };
}
