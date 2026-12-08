import type { NextRequest } from 'next/server';
import { accountMemberHash, sessionFromHeaders } from '@/lib/auth_session';
import { resolveBearerToken } from '@/lib/access_keys';
import { accountOf, isAccountMember, rememberAccount } from '@/lib/accounts';
import { hashMemberKey } from '@/lib/room_access';

/**
 * Info: (20261208 - Luphia)
 * 帳戶 API 的身分 (服務房間)：網站上以 CAFECA 登入 (session cookie)，
 * 或外部服務帶 Authorization: Bearer <MCP token> (必須是 CAFECA 帳戶的存取金鑰)
 */
export type TAccountAuth = { ok: true; memberHash: string; handle: string | null; via: 'session' | 'key'; keyId: string | null; account: string | null } | { ok: false; message: string };

export async function accountFromRequest(request: NextRequest): Promise<TAccountAuth> {
  const auth = request.headers.get('authorization') ?? '';
  if (auth) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const key = token ? await resolveBearerToken(token) : null;
    if (!key) return { ok: false, message: 'Invalid or revoked access key' };
    if (!(await isAccountMember(key.memberHash))) {
      return { ok: false, message: 'Service rooms need an access key of a CAFECA account. Sign in with CAFECA on the website, then create a key on the API keys page.' };
    }
    return { ok: true, memberHash: key.memberHash, handle: key.handle, via: 'key', keyId: key.accessKeyId, account: (await accountOf(key.memberHash))?.account ?? null };
  }
  const session = sessionFromHeaders(request.headers);
  if (!session) return { ok: false, message: 'Sign in with CAFECA' };
  await rememberAccount(session);
  return { ok: true, memberHash: accountMemberHash(session.account), handle: session.handle, via: 'session', keyId: null, account: session.account };
}

/**
 * Info: (20261208 - Luphia)
 * 收件匣 API 的身分 (帳戶層級，任何身分皆可)：
 * 1. Authorization: Bearer <MCP token>：存取金鑰的身分 (外部服務、自己的應用程式)
 * 2. 網站的 CAFECA 登入 (session cookie)，或瀏覽器金鑰 x-member-key
 * 3. 串流專用：?token=<streamToken> (瀏覽器的 EventSource 不能帶標頭；由摘要 API 發出)
 */
export type TInboxAuth = { ok: true; memberHash: string; keyId: string | null } | { ok: false; message: string };

export async function inboxIdentity(request: NextRequest, options: { streamToken?: string | null; chatToken?: (token: string) => string | null } = {}): Promise<TInboxAuth> {
  const auth = request.headers.get('authorization') ?? '';
  if (auth) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    // Info: (20261208 - Luphia) 房間內的 API 也接受聊天 token (網頁在房間裡已持有)
    const fromChat = token && options.chatToken ? options.chatToken(token) : null;
    if (fromChat) return { ok: true, memberHash: fromChat, keyId: null };
    const key = token ? await resolveBearerToken(token) : null;
    if (!key) return { ok: false, message: 'Invalid or revoked access key' };
    return { ok: true, memberHash: key.memberHash, keyId: key.accessKeyId };
  }
  const session = sessionFromHeaders(request.headers);
  if (session) {
    await rememberAccount(session);
    return { ok: true, memberHash: accountMemberHash(session.account), keyId: null };
  }
  const browser = hashMemberKey(request.headers.get('x-member-key'));
  if (browser) return { ok: true, memberHash: browser, keyId: null };
  if (options.streamToken) {
    const { resolveStreamToken } = await import('@/lib/room_inbox');
    const resolved = resolveStreamToken(options.streamToken);
    if (resolved) return { ok: true, memberHash: resolved.memberHash, keyId: resolved.keyId };
    return { ok: false, message: 'Invalid or expired stream token. Get a new one from /api/v1/me/rooms/summary.' };
  }
  return { ok: false, message: 'Use an access key (Authorization: Bearer <MCP token>) or sign in' };
}
