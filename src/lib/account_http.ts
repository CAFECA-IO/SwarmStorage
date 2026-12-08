import type { NextRequest } from 'next/server';
import { accountMemberHash, sessionFromHeaders } from '@/lib/auth_session';
import { resolveBearerToken } from '@/lib/access_keys';
import { isAccountMember, rememberAccount } from '@/lib/accounts';

/**
 * Info: (20261208 - Luphia)
 * 帳戶 API 的身分 (服務房間)：網站上以 CAFECA 登入 (session cookie)，
 * 或外部服務帶 Authorization: Bearer <MCP token> (必須是 CAFECA 帳戶的存取金鑰)
 */
export type TAccountAuth = { ok: true; memberHash: string; handle: string | null; via: 'session' | 'key' } | { ok: false; message: string };

export async function accountFromRequest(request: NextRequest): Promise<TAccountAuth> {
  const auth = request.headers.get('authorization') ?? '';
  if (auth) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const key = token ? await resolveBearerToken(token) : null;
    if (!key) return { ok: false, message: 'Invalid or revoked access key' };
    if (!(await isAccountMember(key.memberHash))) {
      return { ok: false, message: 'Service rooms need an access key of a CAFECA account. Sign in with CAFECA on the website, then create a key on the API keys page.' };
    }
    return { ok: true, memberHash: key.memberHash, handle: key.handle, via: 'key' };
  }
  const session = sessionFromHeaders(request.headers);
  if (!session) return { ok: false, message: 'Sign in with CAFECA' };
  await rememberAccount(session);
  return { ok: true, memberHash: accountMemberHash(session.account), handle: session.handle, via: 'session' };
}
