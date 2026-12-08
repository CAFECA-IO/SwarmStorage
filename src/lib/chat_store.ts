import { promises as fs } from 'fs';
import path from 'path';
import { ROOM_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261205 - Luphia)
 * 房間聊天紀錄：房間存在期間保留，房間到期或刪除時一起刪除
 * - 存在房間目錄的 .chat/messages.jsonl (每行一則，依序號 seq 遞增)；伺服器重啟後仍在
 * - 記憶體保留最近 500 則 (進房與重連時送出)；更早的訊息分頁讀取檔案
 * - 每個房間最多保留 10,000 則：超過的最舊訊息立即不再提供，檔案每多 500 則整理一次 (刪除超過上限的部分)
 */

export interface IStoredMessage {
  seq: number;
  id: string;
  memberId: string;
  nickname: string;
  // Info: (20261205 - Luphia) 發訊者在這個房間的固定代號 (與檔案上傳者代號相同)；重新整理後仍能認出自己的訊息
  authorId: string | null;
  text: string;
  sentAt: number;
  // Info: (20261208 - Luphia) 位置訊息：座標、精確度與位置截圖 (存於 .chat/locations/<id>.jpg；圖磚取不到時為 null)
  location?: IMessageLocation;
}

export interface IMessageLocation {
  lat: number;
  lng: number;
  accuracy: number | null;
  // Info: (20261208 - Luphia) attribution：地圖來源 (顯示在聊天泡泡)
  image: { width: number; height: number; zoom: number; attribution?: string } | null;
}

const CACHE_SIZE = 500;
const MAX_KEEP = 10_000;
const COMPACT_AT = MAX_KEEP + 500;
// Info: (20261205 - Luphia) 只提供最新的 10,000 則 (序號連續，以最新序號往前算)
const visible = (room: { seq: number }, m: IStoredMessage) => m.seq > room.seq - MAX_KEEP;

interface IRoomMessages {
  ready: Promise<void>;
  seq: number;
  count: number;
  recent: IStoredMessage[];
  writing: Promise<void>;
}

const globalForStore = globalThis as unknown as { drophereChatStore?: Map<string, IRoomMessages> };
const rooms = (globalForStore.drophereChatStore ??= new Map<string, IRoomMessages>());

const fileOf = (roomId: string) => path.join(ROOM_DATA_DIR, roomId, '.chat', 'messages.jsonl');

async function readAll(roomId: string): Promise<IStoredMessage[]> {
  let raw = '';
  try {
    raw = await fs.readFile(fileOf(roomId), 'utf-8');
  } catch {
    return [];
  }
  const list: IStoredMessage[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as IStoredMessage;
      if (Number.isInteger(m.seq) && typeof m.text === 'string') list.push(m);
    } catch {
      // Info: (20261205 - Luphia) 寫到一半的行 (伺服器中斷)：略過
    }
  }
  return list;
}

function roomOf(roomId: string): IRoomMessages {
  let room = rooms.get(roomId);
  if (!room) {
    const created: IRoomMessages = { ready: Promise.resolve(), seq: 0, count: 0, recent: [], writing: Promise.resolve() };
    created.ready = readAll(roomId).then(list => {
      created.seq = list.length ? list[list.length - 1].seq : 0;
      created.count = list.length;
      created.recent = list.slice(-CACHE_SIZE);
    });
    rooms.set(roomId, created);
    room = created;
  }
  return room;
}

// Info: (20261205 - Luphia) 載入房間的訊息 (進房前呼叫，之後可同步讀取最近的訊息)
export async function loadRoomMessages(roomId: string): Promise<void> {
  await roomOf(roomId).ready;
}

export async function appendMessage(roomId: string, message: Omit<IStoredMessage, 'seq'>): Promise<IStoredMessage> {
  const room = roomOf(roomId);
  await room.ready;
  room.seq += 1;
  room.count += 1;
  const stored: IStoredMessage = { ...message, seq: room.seq };
  room.recent.push(stored);
  if (room.recent.length > CACHE_SIZE) room.recent.splice(0, room.recent.length - CACHE_SIZE);
  const file = fileOf(roomId);
  const compact = room.count > COMPACT_AT;
  room.writing = room.writing
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, `${JSON.stringify(stored)}\n`);
      if (compact) {
        const kept = (await readAll(roomId)).slice(-MAX_KEEP);
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, kept.map(m => JSON.stringify(m)).join('\n') + '\n');
        await fs.rename(tmp, file);
        room.count = kept.length;
        // Info: (20261208 - Luphia) 不再提供的訊息的位置截圖一併刪除
        const keepImages = new Set(kept.filter(m => m.location?.image).map(m => `${m.id}.jpg`));
        const dir = path.join(path.dirname(file), 'locations');
        const images = await fs.readdir(dir).catch(() => [] as string[]);
        await Promise.all(images.filter(f => !keepImages.has(f)).map(f => fs.rm(path.join(dir, f), { force: true })));
      }
    });
  await room.writing;
  return stored;
}

/**
 * Info: (20261205 - Luphia)
 * 進房或重連時送出的訊息 (需先 loadRoomMessages)：
 * - after 為 null：最近 limit 則
 * - after 有值：之後的訊息 (最多 limit 則，太多時只給最新的並標示 hasMore)
 */
export function messagesForJoin(roomId: string, after: number | null, limit: number): { messages: IStoredMessage[]; hasMore: boolean } {
  const room = rooms.get(roomId);
  if (!room) return { messages: [], hasMore: false };
  const newer = (after === null ? room.recent : room.recent.filter(m => m.seq > after)).filter(m => visible(room, m));
  const messages = newer.slice(-limit);
  const firstSeq = messages[0]?.seq ?? room.seq + 1;
  const oldestKept = Math.max(1, room.seq - MAX_KEEP + 1);
  // Info: (20261205 - Luphia) after 為 null：還有更早的訊息；after 有值：中間有一段沒送 (訊息太多)
  return { messages, hasMore: after === null ? firstSeq > oldestKept && room.count > messages.length : firstSeq > Math.max(after, oldestKept - 1) + 1 };
}

// Info: (20261205 - Luphia) 往前讀取更早的訊息 (載入更多)
export async function messagesBefore(roomId: string, before: number, limit: number): Promise<{ messages: IStoredMessage[]; hasMore: boolean }> {
  const room = roomOf(roomId);
  await room.ready;
  const cached = room.recent.filter(m => m.seq < before && visible(room, m));
  // Info: (20261205 - Luphia) 記憶體裡已經有最舊的可見訊息，就不用讀檔
  const fromCache = cached.length >= limit || (room.recent.length > 0 && room.recent[0].seq <= Math.max(1, room.seq - MAX_KEEP + 1));
  const source = fromCache ? cached : (await readAll(roomId)).filter(m => m.seq < before && visible(room, m));
  const messages = source.slice(-limit);
  // Info: (20261205 - Luphia) 序號連續：最舊一則之前還有可見的訊息就還能再載入
  const oldestKept = Math.max(1, room.seq - MAX_KEEP + 1);
  return { messages, hasMore: messages.length > 0 && messages[0].seq > oldestKept };
}

/**
 * Info: (20261208 - Luphia)
 * 刪除帳戶：這個身分在房間裡的訊息保留，但改為已刪除的使用者 (暱稱與代號都換掉，無法再對應回帳戶)
 */
export async function anonymizeAuthor(roomId: string, authorId: string, replacement: { authorId: string; nickname: string }): Promise<number> {
  const room = roomOf(roomId);
  await room.ready;
  let changed = 0;
  const swap = (m: IStoredMessage) => (m.authorId === authorId ? { ...m, authorId: replacement.authorId, nickname: replacement.nickname } : m);
  room.recent = room.recent.map(swap);
  room.writing = room.writing
    .catch(() => undefined)
    .then(async () => {
      const file = fileOf(roomId);
      const all = await readAll(roomId);
      if (!all.some(m => m.authorId === authorId)) return;
      const next = all.map(m => {
        if (m.authorId !== authorId) return m;
        changed += 1;
        return swap(m);
      });
      const tmp = `${file}.${process.pid}.anon.tmp`;
      await fs.writeFile(tmp, next.map(m => JSON.stringify(m)).join('\n') + '\n');
      await fs.rename(tmp, file);
    });
  await room.writing;
  return changed;
}

// Info: (20261205 - Luphia) 房間到期或刪除：清掉記憶體 (檔案隨房間目錄一起刪除)
export function forgetRoomMessages(roomId: string) {
  rooms.delete(roomId);
}

// Info: (20261208 - Luphia) 位置截圖：與聊天紀錄放在同一個目錄 (不進 IPFS)，房間刪除時一起刪除
const locationImageOf = (roomId: string, id: string) => path.join(ROOM_DATA_DIR, roomId, '.chat', 'locations', `${id}.jpg`);
const isMessageId = (id: string) => /^[0-9a-f-]{36}$/.test(id);

export async function saveLocationImage(roomId: string, id: string, bytes: Buffer): Promise<void> {
  if (!isMessageId(id)) throw new Error('Invalid message id');
  const file = locationImageOf(roomId, id);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
}

/**
 * Info: (20261208 - Luphia)
 * 讀取位置截圖：訊息必須仍在可提供的範圍內 (最新 10,000 則)
 */
export async function readLocationImage(roomId: string, id: string): Promise<Buffer | null> {
  if (!isMessageId(id)) return null;
  const room = roomOf(roomId);
  await room.ready;
  const cached = room.recent.find(m => m.id === id);
  const message = cached ?? (await readAll(roomId)).find(m => m.id === id);
  if (!message || !message.location?.image || !visible(room, message)) return null;
  try {
    return await fs.readFile(locationImageOf(roomId, id));
  } catch {
    return null;
  }
}

/**
 * Info: (20261208 - Luphia)
 * 帳戶層級的房間摘要 (未讀數)：最新序號、最後一則訊息、某個序號之後「別人」送的訊息數
 * 只計算可提供的範圍 (最新 10,000 則)；需要時才讀檔
 */
export async function chatOverview(roomId: string): Promise<{ latestSeq: number; lastMessage: IStoredMessage | null }> {
  const room = roomOf(roomId);
  await room.ready;
  return { latestSeq: room.seq, lastMessage: room.recent.length ? room.recent[room.recent.length - 1] : null };
}

export async function countUnread(roomId: string, afterSeq: number, myAuthorId: string | null): Promise<number> {
  const room = roomOf(roomId);
  await room.ready;
  if (afterSeq >= room.seq) return 0;
  const counts = (list: IStoredMessage[]) => list.filter(m => m.seq > afterSeq && visible(room, m) && (!myAuthorId || m.authorId !== myAuthorId)).length;
  // Info: (20261208 - Luphia) 記憶體的最近 500 則已涵蓋就不讀檔
  if (room.recent.length && room.recent[0].seq <= afterSeq + 1) return counts(room.recent);
  return counts(await readAll(roomId));
}
