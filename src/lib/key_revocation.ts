import type { NextRequest } from 'next/server';
import { revokeAccessKeys, resolveBearerToken } from '@/lib/access_keys';
import { revokeChatTokensWhere } from '@/lib/chat_hub';
import { revokeInboxWhere } from '@/lib/room_inbox';
import { getCallConfig, moderateCall } from '@/lib/call_service';
import { memberHashFromRequest, uploaderIdFor } from '@/lib/room_access';

/**
 * Info: (20261208 - Luphia)
 * 撤銷存取金鑰的後續處理：
 * - S3 (含預先簽章網址)、MCP、帳戶 API 每次請求都會重新查金鑰，撤銷後立即失效
 * - 以金鑰換到的聊天 token 與收件匣串流 token 存在記憶體：一併作廢，並關閉其即時連線
 * - 同一身分在該房間已沒有其他有效的聊天 token 時，請他離開通話
 */
export function revokeKeySessions(keyIds: string[]): { chat: number; streams: number } {
  if (keyIds.length === 0) return { chat: 0, streams: 0 };
  const ids = new Set(keyIds);
  const left = revokeChatTokensWhere(token => !!token.keyId && ids.has(token.keyId), 'The access key used to join was revoked');
  const streams = revokeInboxWhere(entry => !!entry.keyId && ids.has(entry.keyId));
  kickFromCalls(left);
  return { chat: left.length, streams };
}

export function kickFromCalls(entries: { roomId: string; memberHash: string }[]) {
  const config = getCallConfig();
  if (!config) return;
  for (const { roomId, memberHash } of entries) {
    const identity = uploaderIdFor(roomId, memberHash);
    if (identity) moderateCall(config, roomId, identity, 'remove').catch(() => undefined);
  }
}

/**
 * Info: (20261208 - Luphia)
 * 金鑰管理 API 的身分：
 * - Authorization: Bearer <MCP token>：金鑰本身 (外部服務、CAFECA 刪除帳戶時)；keyId 為這把金鑰
 * - 網站的 CAFECA 登入 (session cookie) 或瀏覽器金鑰 x-member-key
 * Bearer 無效時不退回 cookie，避免以為撤銷了其實沒有
 */
export type TKeyOwner = { ok: true; memberHash: string; keyId: string | null } | { ok: false; message: string };

export async function keyOwnerFromRequest(request: NextRequest): Promise<TKeyOwner> {
  const auth = request.headers.get('authorization') ?? '';
  if (auth) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const key = token ? await resolveBearerToken(token) : null;
    if (!key) return { ok: false, message: 'Invalid or revoked access key' };
    return { ok: true, memberHash: key.memberHash, keyId: key.accessKeyId };
  }
  const memberHash = memberHashFromRequest(request.headers);
  return memberHash ? { ok: true, memberHash, keyId: null } : { ok: false, message: 'Missing member key' };
}

export async function revokeKeys(memberHash: string, ids: string[] | null): Promise<string[]> {
  const removed = await revokeAccessKeys(memberHash, ids);
  revokeKeySessions(removed);
  if (removed.length) console.log(`[Access Keys] Revoked ${removed.length} key(s): ${removed.join(', ')}`);
  return removed;
}
