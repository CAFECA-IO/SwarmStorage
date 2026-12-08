import { checkRoomAccess } from '@/lib/room_access';
import { cachedRoomFiles, type TFileMetadata } from '@/lib/room_store';
import { hasContentAccess, redactFiles } from '@/lib/room_paid';

/**
 * Info: (20261208 - Luphia)
 * 分片下載的權限：分片以 CID 取得，過去只要知道 CID 就能讀取 (密碼房、付費房、服務房間的內容可能因 CID 外流而被讀取)
 * 現在必須指定房間，且請求者在該房間看得到引用此 CID 的檔案 (與檔案清單 API 回傳的內容一致：
 * 房間密碼或房主、付費房沒買的人只有免費預覽檔、服務房間只有房主與授權帳戶)
 */

const cidSets = new WeakMap<TFileMetadata[], Set<string>>();

function cidsOf(files: TFileMetadata[]): Set<string> {
  const hit = cidSets.get(files);
  if (hit) return hit;
  const set = new Set<string>();
  for (const f of files) if (Array.isArray(f.shards)) for (const c of f.shards) if (typeof c === 'string') set.add(c);
  cidSets.set(files, set);
  return set;
}

export const isValidCid = (cid: string) => /^[A-Za-z0-9]{10,128}$/.test(cid);

export async function canReadShard(
  roomId: string,
  cid: string,
  memberHash: string | null,
  password: string | null,
  client: string | null
): Promise<false | { ownerHash: string | null }> {
  if (!isValidCid(cid)) return false;
  const access = await checkRoomAccess(roomId, password, memberHash, client, { allowService: true });
  if (!access.ok) return false;
  const granted = { ownerHash: access.config.ownerHash ?? null };
  const full = await hasContentAccess(access.roomPath, access.config, memberHash);
  const visible = (files: TFileMetadata[]) => cidsOf(full ? files : redactFiles(files, access.config)).has(cid);
  if (visible(await cachedRoomFiles(access.roomPath))) return granted;
  // Info: (20261208 - Luphia) 快取可能是舊的 (剛上傳、其他程序寫入)：重新讀取一次再拒絕
  return visible(await cachedRoomFiles(access.roomPath, true)) ? granted : false;
}
