import { randomBytes, randomUUID } from 'crypto';
import type { IPdfFitJob } from '@/lib/pdf_fit_plan';
import type { ICallEnded } from '@/lib/room_inbox';
import { uploaderIdFor } from '@/lib/room_access';
import { appendMessage, forgetRoomMessages, messagesForJoin, saveLocationImage, type IMessageLocation } from '@/lib/chat_store';

/**
 * Info: (20261105 - Luphia)
 * 房間即時聊天的記憶體轉發中心 (單一 Node 程序)
 * - Info: (20261205 - Luphia) 訊息存在房間的聊天紀錄 (chat_store)，房間存在期間保留，進房時可看到；不寫入 IPFS 或 log
 * - 其他事件 (檔案、設定、進出) 只在記憶體保留最近 2 分鐘，供斷線重連時補送
 * - token 只存在記憶體；程序重啟後客戶端會自動重新加入
 * - 若未來改為多程序部署，只需替換 publish / subscribe 的實作 (例如 Redis 或 IPFS pubsub)
 */

export const CHAT_MAX_LENGTH = 1000;
const RATE_WINDOW_MS = 5000;
const RATE_MAX_MESSAGES = 5;
// Info: (20261105 - Luphia) 房間未設定到期時間時，token 最長有效期
const TOKEN_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEMBERS_PER_ROOM = 200;

const ADJECTIVES = ['Blue', 'Swift', 'Quiet', 'Bright', 'Amber', 'Silver', 'Lucky', 'Brave', 'Calm', 'Clever', 'Gentle', 'Misty', 'Sunny', 'Wild', 'Cosmic', 'Jade'];
const ANIMALS = ['Fox', 'Owl', 'Otter', 'Panda', 'Falcon', 'Lynx', 'Koala', 'Heron', 'Tiger', 'Whale', 'Badger', 'Crane', 'Gecko', 'Hare', 'Moth', 'Robin'];

export interface IChatMember {
  memberId: string;
  nickname: string;
}

export interface IChatMessage extends IChatMember {
  id: string;
  text: string;
  sentAt: number;
  // Info: (20261205 - Luphia) 房間內的訊息序號 (保存於房間存在期間)
  seq: number;
  // Info: (20261205 - Luphia) 發訊者在這個房間的固定代號 (重新整理後仍能認出自己的訊息)
  authorId: string | null;
  // Info: (20261208 - Luphia) 位置訊息 (text 為選填的說明)；截圖以 GET /api/v1/room/[id]/chat/location/[message id] 取得
  location?: IMessageLocation;
}

// Info: (20261205 - Luphia) 進房或重連時一次送出的訊息數上限
const HISTORY_ON_JOIN = 100;
const HISTORY_ON_RESUME = 500;

// Info: (20261105 - Luphia) 上傳中的檔案 (僅存在記憶體，供房間內其他人即時看到進度)
export interface IUploadStatus {
  uploadId: string;
  filename: string;
  size: number;
  mimeType: string;
  uploader: IChatMember;
  shardsDone: number;
  shardsTotal: number;
  startedAt: number;
  updatedAt: number;
  status: 'uploading' | 'interrupted';
  // Info: (20261108 - Luphia) 資料夾上傳 (一個上傳包)：filename 為資料夾名稱，進度以 shardsDone / shardsTotal (千分比) 表示
  kind?: 'file' | 'folder';
  filesDone?: number;
  filesTotal?: number;
  // Info: (20261108 - Luphia) 資料夾內第一層項目的進度 (最多 12 項)
  parts?: IUploadPart[];
  // Info: (20261110 - Luphia) 已送出的位元組 (分片存好前也能看到進度)
  bytesDone?: number;
  // Info: (20261110 - Luphia) 上傳者端暫停 (重試仍失敗、等待續傳)；note 為給房間內的人看的簡短說明
  paused?: boolean;
  note?: string;
}

export interface IUploadPart {
  name: string;
  done: number;
  total: number;
}

export type TChatEvent =
  | {
      type: 'ready';
      me: IChatMember;
      online: number;
      members: IChatMember[];
      uploads: IUploadStatus[];
      authorId: string | null;
      history: IChatMessage[];
      hasMore: boolean;
      resumed: boolean;
      // Info: (20261205 - Luphia) 付費房沒買：看不到也不能送聊天訊息
      chatLocked: boolean;
    }
  | { type: 'upload'; upload: IUploadStatus }
  | { type: 'upload-removed'; uploadId: string; reason: 'failed' | 'cancelled' | 'interrupted' | 'complete' }
  | { type: 'file'; metadata: Record<string, unknown>; uploadId: string | null; bundleId?: string | null }
  | { type: 'file-removed'; filename: string }
  | { type: 'room-settings'; settings: Record<string, unknown> }
  | { type: 'call'; participants: number }
  // Info: (20261209 - Luphia) 有人拒接 (通話中與房內的人看得到；callId 對應收件匣的 call.id)
  | { type: 'call-declined'; callId: string; by: { identity: string; name: string; reason: 'declined' | 'busy'; at: number }; awaiting: number }
  // Info: (20261209 - Luphia) 通話結束：結果與通話時長 (毫秒；沒接通為 null)
  | {
      type: 'call-ended';
      callId: string;
      startedBy: { identity: string; name: string };
      startedAt: number;
      answeredAt: number | null;
      endedAt: number;
      duration: number | null;
      outcome: 'answered' | 'declined' | 'unanswered';
    }
  | { type: 'message'; message: IChatMessage }
  | { type: 'presence'; action: 'join' | 'leave'; member: IChatMember; online: number }
  | { type: 'expired' }
  // Info: (20261118 - Luphia) 文件共筆 (doc_hub)：payload 依 kind 區分
  | { type: 'doc'; filename: string; payload: Record<string, unknown> }
  // Info: (20261120 - Luphia) PDF 壓縮與分割的背景工作 (pdf_fit_jobs)
  | { type: 'pdf-job'; job: IPdfFitJob }
  // Info: (20261120 - Luphia) 付款：房間延長、付費設定或銷售改變 (各自重新讀取房間設定)
  | { type: 'pay'; change: 'extended' | 'paid-settings' | 'sale' }
  // Info: (20261205 - Luphia) 重新連線時漏掉的事件已超出補送範圍：客戶端提示並重新讀取檔案清單
  | { type: 'resync' }
  // Info: (20261205 - Luphia) 補送完畢 (帶最新的序號，之後再重連就從這裡接續)
  | { type: 'caught-up' }
  | { type: 'error'; message: string };

interface IChatToken extends IChatMember {
  roomId: string;
  // Info: (20261106 - Luphia) 成員身分 (瀏覽器金鑰雜湊)，用於上傳權限判斷；未提供時為 null
  memberHash: string | null;
  // Info: (20261208 - Luphia) 以存取金鑰加入時的金鑰 ID (撤銷金鑰時一併作廢)；網站登入或瀏覽器金鑰為 null
  keyId: string | null;
  expiresAt: number;
  sentAt: number[];
}

interface IChatConnection {
  id: string;
  token: string;
  // Info: (20261205 - Luphia) seq：房間事件序號 (SSE id)，重新連線時用來補送漏掉的事件
  send: (event: TChatEvent, seq?: number) => void;
  close: () => void;
}

// Info: (20261205 - Luphia) 房間最近的事件 (只在記憶體、最多 2 分鐘)：連線短暫中斷後補送，不寫入檔案
interface IRoomLog {
  seq: number;
  floor: number;
  recent: { seq: number; at: number; event: TChatEvent }[];
}
const REPLAY_MS = 2 * 60 * 1000;
const REPLAY_MAX = 200;
// Info: (20261205 - Luphia) 訊息另有保存 (進房與重連時從聊天紀錄送出)，這裡只補送其他事件
const REPLAYABLE = new Set<TChatEvent['type']>(['file', 'file-removed', 'room-settings', 'pay', 'presence']);

// Info: (20261120 - Luphia) 付費房的內容閘門：沒有權限的連線收不到分片 (CID) 與文件內容
export interface IRoomGate {
  owner: string | null;
  members: Set<string>;
  previewNames: boolean;
  previewFiles: Set<string>;
}

interface IChatHubState {
  tokens: Map<string, IChatToken>;
  rooms: Map<string, Map<string, IChatConnection>>;
  uploads: Map<string, Map<string, IUploadStatus>>;
  gates: Map<string, IRoomGate>;
  logs: Map<string, IRoomLog>;
  // Info: (20261211 - Luphia) 已結束的上傳 (房號:uploadId → 到期時間)：之後晚到的進度回報不再重建上傳卡片
  finishedUploads?: Map<string, number>;
  sweeper?: ReturnType<typeof setInterval>;
}

// Info: (20261105 - Luphia) 掛在 globalThis，避免開發模式熱更新時產生多份狀態
const globalForChat = globalThis as unknown as { drophereChatHub?: IChatHubState };
const state: IChatHubState = globalForChat.drophereChatHub ?? { tokens: new Map(), rooms: new Map(), uploads: new Map(), gates: new Map(), logs: new Map() };
if (!state.uploads) state.uploads = new Map();
if (!state.gates) state.gates = new Map();
if (!state.logs) state.logs = new Map();
globalForChat.drophereChatHub = state;

// Info: (20261105 - Luphia) 上傳進度：超過 60 秒沒有更新視為中斷，中斷 30 秒後移除
const UPLOAD_STALE_MS = 60 * 1000;
const UPLOAD_INTERRUPTED_TTL_MS = 30 * 1000;
// Info: (20261110 - Luphia) 上傳者端暫停 (分頁仍開著，可續傳) 保留較久
const UPLOAD_PAUSED_TTL_MS = 15 * 60 * 1000;
const MAX_NOTE_LENGTH = 120;
const UPLOAD_SWEEP_MS = 10 * 1000;
const FINISHED_UPLOAD_TTL_MS = 10 * 60 * 1000;
const MAX_UPLOADS_PER_ROOM = 50;
const MAX_FILENAME_LENGTH = 255;

const pick = <T,>(list: T[]): T => list[Math.floor(Math.random() * list.length)];

const purgeExpiredTokens = () => {
  const now = Date.now();
  state.tokens.forEach((token, key) => {
    if (token.expiresAt <= now) state.tokens.delete(key);
  });
};

const membersOf = (roomId: string): IChatMember[] => {
  const seen = new Map<string, IChatMember>();
  state.rooms.get(roomId)?.forEach(conn => {
    const token = state.tokens.get(conn.token);
    if (token && !seen.has(token.memberId)) seen.set(token.memberId, { memberId: token.memberId, nickname: token.nickname });
  });
  return [...seen.values()];
};

const isMemberOnline = (roomId: string, memberId: string): boolean => {
  for (const conn of state.rooms.get(roomId)?.values() ?? []) {
    if (state.tokens.get(conn.token)?.memberId === memberId) return true;
  }
  return false;
};

export function setRoomGate(roomId: string, gate: IRoomGate | null) {
  if (gate) state.gates.set(roomId, gate);
  else state.gates.delete(roomId);
}

// Info: (20261120 - Luphia) 依閘門決定這個連線收到的事件 (null = 不送)
function gatedEvent(gate: IRoomGate, memberHash: string | null, event: TChatEvent): TChatEvent | null {
  if (event.type !== 'file' && event.type !== 'doc' && event.type !== 'message') return event;
  if (memberHash && (memberHash === gate.owner || gate.members.has(memberHash))) return event;
  // Info: (20261205 - Luphia) 付費房的聊天只給房主與買了的人
  if (event.type === 'doc' || event.type === 'message') return null;
  const filename = String(event.metadata.filename ?? '');
  if (gate.previewFiles.has(filename)) return event;
  return gate.previewNames ? { ...event, metadata: { ...event.metadata, shards: [], locked: true } } : null;
}

function roomLog(roomId: string): IRoomLog {
  let log = state.logs.get(roomId);
  if (!log) {
    log = { seq: 0, floor: 0, recent: [] };
    state.logs.set(roomId, log);
  }
  return log;
}

function pruneLog(log: IRoomLog, now = Date.now()) {
  while (log.recent.length && (log.recent.length > REPLAY_MAX || now - log.recent[0].at > REPLAY_MS)) {
    log.floor = log.recent.shift()!.seq;
  }
}

// Info: (20261205 - Luphia) 能不能看與送聊天訊息 (付費房：房主與買了的人)
function canUseChat(roomId: string, memberHash: string | null): boolean {
  const gate = state.gates.get(roomId);
  return !gate || (!!memberHash && (memberHash === gate.owner || gate.members.has(memberHash)));
}

export function chatReadable(roomId: string, token: string | null): boolean {
  const entry = resolveChatToken(roomId, token);
  return !!entry && canUseChat(roomId, entry.memberHash);
}

const broadcast = (roomId: string, event: TChatEvent) => {
  const log = roomLog(roomId);
  log.seq += 1;
  const seq = log.seq;
  if (REPLAYABLE.has(event.type)) {
    log.recent.push({ seq, at: Date.now(), event });
    pruneLog(log);
  }
  const gate = state.gates.get(roomId);
  state.rooms.get(roomId)?.forEach(conn => {
    try {
      const out = gate ? gatedEvent(gate, state.tokens.get(conn.token)?.memberHash ?? null, event) : event;
      if (out) conn.send(out, seq);
    } catch {
      // Info: (20261105 - Luphia) 連線已關閉，由 unsubscribe 清理
    }
  });
};

// Info: (20261118 - Luphia) 供其他模組 (文件共筆) 推送事件給房間內所有人
export const broadcastRoomEvent = (roomId: string, event: TChatEvent) => broadcast(roomId, event);

// Info: (20261118 - Luphia) 線上成員與其身分雜湊 (指派章節負責人時，把聊天成員對應到固定的身分)
export function onlineIdentities(roomId: string): (IChatMember & { memberHash: string | null })[] {
  const seen = new Map<string, IChatMember & { memberHash: string | null }>();
  state.rooms.get(roomId)?.forEach(conn => {
    const token = state.tokens.get(conn.token);
    if (token && !seen.has(token.memberId)) seen.set(token.memberId, { memberId: token.memberId, nickname: token.nickname, memberHash: token.memberHash });
  });
  return [...seen.values()];
}

/**
 * Info: (20261105 - Luphia)
 * 加入房間聊天，取得 token 與系統配發的匿名暱稱
 */
export function issueChatToken(
  roomId: string,
  roomExpiresAt: number | null,
  memberHash: string | null = null,
  preferredNickname: string | null = null,
  keyId: string | null = null
): { token: string; member: IChatMember; expiresAt: number } {
  purgeExpiredTokens();
  const expiresAt = Math.min(roomExpiresAt ?? Number.POSITIVE_INFINITY, Date.now() + TOKEN_MAX_TTL_MS);
  const taken = new Set(membersOf(roomId).map(m => m.nickname));
  let nickname = preferredNickname ? `@${preferredNickname}` : `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
  // Info: (20261108 - Luphia) 代稱可以重複 (同一人開多個分頁)；隨機暱稱才避開重複
  for (let i = 0; !preferredNickname && i < 10 && taken.has(nickname); i++) nickname = `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
  if (!preferredNickname && taken.has(nickname)) nickname = `${nickname} ${Math.floor(Math.random() * 90) + 10}`;

  const token = randomBytes(24).toString('base64url');
  const member: IChatMember = { memberId: randomUUID(), nickname };
  state.tokens.set(token, { ...member, roomId, memberHash, keyId, expiresAt, sentAt: [] });
  return { token, member, expiresAt };
}

export function resolveChatToken(roomId: string, token: string | null): IChatToken | null {
  if (!token) return null;
  const entry = state.tokens.get(token);
  if (!entry || entry.roomId !== roomId) return null;
  if (entry.expiresAt <= Date.now()) {
    state.tokens.delete(token);
    return null;
  }
  return entry;
}

/**
 * Info: (20261105 - Luphia)
 * 延長房間內所有 token 的有效期 (房主延長保存時間後呼叫)
 */
export function updateRoomTokenExpiry(roomId: string, roomExpiresAt: number | null) {
  const cap = Date.now() + TOKEN_MAX_TTL_MS;
  state.tokens.forEach(token => {
    if (token.roomId === roomId) token.expiresAt = Math.min(roomExpiresAt ?? Number.POSITIVE_INFINITY, cap);
  });
}

export function subscribe(
  roomId: string,
  token: string,
  send: (event: TChatEvent, seq?: number) => void,
  close: () => void,
  // Info: (20261205 - Luphia) 重新連線：上次收到的事件序號 (補送之後的事件)
  lastSeq: number | null = null,
  // Info: (20261205 - Luphia) 已經有的最後一則訊息序號 (只送之後的訊息)；需先 loadRoomMessages
  lastMessage: number | null = null
): { unsubscribe: () => void } | { error: string } {
  const entry = resolveChatToken(roomId, token);
  if (!entry) return { error: 'Invalid or expired chat token' };

  let room = state.rooms.get(roomId);
  if (!room) {
    room = new Map();
    state.rooms.set(roomId, room);
  }
  const wasOnline = isMemberOnline(roomId, entry.memberId);
  if (!wasOnline && membersOf(roomId).length >= MAX_MEMBERS_PER_ROOM) return { error: 'Room chat is full' };

  const connection: IChatConnection = { id: randomUUID(), token, send, close };
  room.set(connection.id, connection);

  const me: IChatMember = { memberId: entry.memberId, nickname: entry.nickname };
  const members = membersOf(roomId);
  const log = roomLog(roomId);
  pruneLog(log);
  const chatLocked = !canUseChat(roomId, entry.memberHash);
  const history = chatLocked ? { messages: [], hasMore: false } : messagesForJoin(roomId, lastMessage, lastMessage === null ? HISTORY_ON_JOIN : HISTORY_ON_RESUME);
  send(
    {
      type: 'ready',
      me,
      online: members.length,
      members,
      uploads: uploadsOf(roomId),
      authorId: uploaderIdFor(roomId, entry.memberHash),
      history: history.messages.map(m => ({ ...m })),
      hasMore: history.hasMore,
      resumed: lastMessage !== null,
      chatLocked,
    },
    log.seq
  );
  if (lastSeq !== null && lastSeq <= log.seq) {
    // Info: (20261205 - Luphia) 補送中斷期間的事件；太久以前的已經丟掉，請客戶端提示並重新讀取
    if (lastSeq < log.floor) send({ type: 'resync' });
    const gate = state.gates.get(roomId);
    const missed = log.recent.filter(item => item.seq > lastSeq);
    missed.forEach(item => {
      const out = gate ? gatedEvent(gate, entry.memberHash, item.event) : item.event;
      if (out) send(out, item.seq);
    });
    if (missed.length) send({ type: 'caught-up' }, log.seq);
  }
  if (!wasOnline) broadcast(roomId, { type: 'presence', action: 'join', member: me, online: members.length });

  return {
    unsubscribe: () => {
      const current = state.rooms.get(roomId);
      if (!current?.delete(connection.id)) return;
      if (current.size === 0) state.rooms.delete(roomId);
      if (!isMemberOnline(roomId, entry.memberId)) {
        broadcast(roomId, { type: 'presence', action: 'leave', member: me, online: membersOf(roomId).length });
        // Info: (20261105 - Luphia) 上傳者離開：其未完成的上傳標示為中斷
        markMemberUploadsInterrupted(roomId, entry.memberId);
      }
    },
  };
}

export type TPublishResult = { ok: true; message: IChatMessage } | { ok: false; reason: 'token' | 'rate' | 'length' | 'locked' | 'location' };

/**
 * Info: (20261105 - Luphia)
 * 發送訊息：驗證 token、長度與頻率後存進房間的聊天紀錄並廣播 (房間到期或刪除時一併刪除)
 */
export async function publish(roomId: string, token: string | null, rawText: unknown, rawLocation: unknown = undefined): Promise<TPublishResult> {
  const entry = resolveChatToken(roomId, token);
  if (!entry) return { ok: false, reason: 'token' };
  if (!canUseChat(roomId, entry.memberHash)) return { ok: false, reason: 'locked' };

  // Info: (20261208 - Luphia) 位置訊息：座標必填，文字為選填的說明
  const { mapAttribution, parseLocation, renderLocationMap } = await import('@/lib/location_map');
  const location = rawLocation === undefined || rawLocation === null ? null : parseLocation(rawLocation);
  if (rawLocation !== undefined && rawLocation !== null && !location) return { ok: false, reason: 'location' };
  const text = typeof rawText === 'string' ? rawText.replace(/\r\n?/g, '\n').trim() : '';
  if ((!text && !location) || text.length > CHAT_MAX_LENGTH) return { ok: false, reason: 'length' };

  const now = Date.now();
  entry.sentAt = entry.sentAt.filter(t => now - t < RATE_WINDOW_MS);
  if (entry.sentAt.length >= RATE_MAX_MESSAGES) return { ok: false, reason: 'rate' };
  entry.sentAt.push(now);

  // Info: (20261208 - Luphia) 位置截圖先存好，訊息送出時對方就能讀取；圖磚取不到時只附座標
  const id = randomUUID();
  let stored: IMessageLocation | undefined;
  if (location) {
    const map = await renderLocationMap(location).catch(err => {
      console.warn('[Chat] Location map failed:', err instanceof Error ? err.message : err);
      return null;
    });
    if (map) await saveLocationImage(roomId, id, map.bytes);
    stored = { ...location, image: map ? { width: map.width, height: map.height, zoom: map.zoom, attribution: mapAttribution() } : null };
  }

  // Info: (20261205 - Luphia) 先存進房間的聊天紀錄，再轉發
  const message: IChatMessage = await appendMessage(roomId, {
    id,
    memberId: entry.memberId,
    nickname: entry.nickname,
    authorId: uploaderIdFor(roomId, entry.memberHash),
    text,
    sentAt: now,
    ...(stored ? { location: stored } : {}),
  });
  broadcast(roomId, { type: 'message', message });
  return { ok: true, message };
}

/**
 * Info: (20261105 - Luphia)
 * 房間到期：通知所有連線並關閉，清除 token
 */
export function closeRoom(roomId: string) {
  const room = state.rooms.get(roomId);
  room?.forEach(conn => {
    try {
      conn.send({ type: 'expired' });
      conn.close();
    } catch {
      // Info: (20261105 - Luphia) ignore
    }
  });
  state.rooms.delete(roomId);
  state.uploads.delete(roomId);
  state.logs.delete(roomId);
  forgetRoomMessages(roomId);
  state.tokens.forEach((token, key) => {
    if (token.roomId === roomId) state.tokens.delete(key);
  });
}

/**
 * Info: (20261208 - Luphia)
 * 收回不再有權限的成員 (CAFECA Room 取消授權)：作廢其聊天 token 並關閉連線 (通話入場憑證也需要聊天 token)
 */
export function revokeChatMembers(roomId: string, stillAllowed: (memberHash: string | null) => boolean) {
  revokeChatTokensWhere(token => token.roomId === roomId && !stillAllowed(token.memberHash), 'Your access to this room was removed');
}

/**
 * Info: (20261208 - Luphia)
 * 作廢符合條件的聊天 token 並關閉其連線 (撤銷存取金鑰、刪除帳戶)
 * 回傳失去所有 token 的 (房間, 身分)：呼叫端據此請他離開通話 (同一身分還有其他有效 token 時不動)
 */
export function revokeChatTokensWhere(
  match: (token: { roomId: string; memberHash: string | null; keyId: string | null }) => boolean,
  message = 'Your access was revoked'
): { roomId: string; memberHash: string }[] {
  const revoked = new Set<string>();
  const touched = new Map<string, { roomId: string; memberHash: string }>();
  state.tokens.forEach((token, key) => {
    if (!match(token)) return;
    state.tokens.delete(key);
    revoked.add(key);
    if (token.memberHash) touched.set(`${token.roomId}:${token.memberHash}`, { roomId: token.roomId, memberHash: token.memberHash });
  });
  if (revoked.size === 0) return [];
  state.rooms.forEach(conns =>
    conns.forEach(conn => {
      if (!revoked.has(conn.token)) return;
      try {
        conn.send({ type: 'error', message });
        conn.close();
      } catch {
        // Info: (20261208 - Luphia) ignore
      }
    })
  );
  const stillPresent = new Set<string>();
  state.tokens.forEach(token => {
    if (token.memberHash) stillPresent.add(`${token.roomId}:${token.memberHash}`);
  });
  return [...touched.entries()].filter(([k]) => !stillPresent.has(k)).map(([, v]) => v);
}

export function onlineCount(roomId: string): number {
  return membersOf(roomId).length;
}

// --- Info: (20261105 - Luphia) 即時上傳狀態 ---

const uploadsOf = (roomId: string): IUploadStatus[] =>
  [...(state.uploads.get(roomId)?.values() ?? [])].sort((a, b) => a.startedAt - b.startedAt);

function markMemberUploadsInterrupted(roomId: string, memberId: string) {
  state.uploads.get(roomId)?.forEach(upload => {
    if (upload.uploader.memberId === memberId && upload.status === 'uploading') {
      upload.status = 'interrupted';
      upload.updatedAt = Date.now();
      broadcast(roomId, { type: 'upload', upload });
    }
  });
}

const finishedKey = (roomId: string, uploadId: string) => `${roomId}:${uploadId}`;

/**
 * Info: (20261211 - Luphia)
 * 上傳已結束 (存好檔案、完成、失敗、取消)：記住 10 分鐘
 * 進度回報與存檔是同時送出的請求，晚到的「上傳中」回報不可把已完成的上傳重新建立 (否則卡片會停留約 90 秒才因逾時消失)
 * 逾時中斷 (interrupted) 不記：上傳者之後仍可在同一個分頁續傳
 */
function markUploadFinished(roomId: string, uploadId: string) {
  (state.finishedUploads ??= new Map()).set(finishedKey(roomId, uploadId), Date.now() + FINISHED_UPLOAD_TTL_MS);
}

function removeUpload(roomId: string, uploadId: string, reason: 'failed' | 'cancelled' | 'interrupted' | 'complete', notify = true) {
  if (reason !== 'interrupted') markUploadFinished(roomId, uploadId);
  const room = state.uploads.get(roomId);
  if (!room?.delete(uploadId)) return;
  if (room.size === 0) state.uploads.delete(roomId);
  if (notify) broadcast(roomId, { type: 'upload-removed', uploadId, reason });
}

const sweepUploads = () => {
  const now = Date.now();
  state.finishedUploads?.forEach((expiresAt, key) => {
    if (expiresAt <= now) state.finishedUploads?.delete(key);
  });
  state.uploads.forEach((room, roomId) => {
    room.forEach(upload => {
      if (upload.status === 'uploading' && now - upload.updatedAt > UPLOAD_STALE_MS) {
        upload.status = 'interrupted';
        upload.updatedAt = now;
        broadcast(roomId, { type: 'upload', upload });
      } else if (upload.status === 'interrupted' && now - upload.updatedAt > (upload.paused ? UPLOAD_PAUSED_TTL_MS : UPLOAD_INTERRUPTED_TTL_MS)) {
        removeUpload(roomId, upload.uploadId, 'interrupted');
      }
    });
  });
};

if (!state.sweeper) {
  state.sweeper = setInterval(sweepUploads, UPLOAD_SWEEP_MS);
  // Info: (20261105 - Luphia) 不阻止 Node 程序結束
  state.sweeper.unref?.();
}

export interface IUploadReport {
  uploadId?: unknown;
  filename?: unknown;
  size?: unknown;
  mimeType?: unknown;
  shardsDone?: unknown;
  shardsTotal?: unknown;
  status?: unknown;
  kind?: unknown;
  filesDone?: unknown;
  filesTotal?: unknown;
  parts?: unknown;
  bytesDone?: unknown;
  note?: unknown;
}

const MAX_UPLOAD_PARTS = 12;
const MAX_FOLDER_FILES = 5000;

// Info: (20261108 - Luphia) 資料夾上傳的附加欄位：數量與第一層項目進度
const folderFields = (report: IUploadReport): Pick<IUploadStatus, 'filesDone' | 'filesTotal' | 'parts'> | null => {
  const filesTotal = Number(report.filesTotal);
  const filesDone = Number(report.filesDone);
  if (!Number.isInteger(filesTotal) || filesTotal < 1 || filesTotal > MAX_FOLDER_FILES) return null;
  if (!Number.isInteger(filesDone) || filesDone < 0 || filesDone > filesTotal) return null;
  const parts: IUploadPart[] = [];
  if (Array.isArray(report.parts)) {
    for (const raw of report.parts.slice(0, MAX_UPLOAD_PARTS)) {
      const part = raw as { name?: unknown; done?: unknown; total?: unknown };
      const total = Number(part?.total);
      const done = Number(part?.done);
      if (typeof part?.name !== 'string' || !part.name || part.name.length > MAX_FILENAME_LENGTH) continue;
      if (!Number.isInteger(total) || total < 1 || !Number.isInteger(done) || done < 0 || done > total) continue;
      parts.push({ name: part.name, done, total });
    }
  }
  return { filesDone, filesTotal, parts };
};

export type TUploadReportResult = { ok: true } | { ok: false; reason: 'token' | 'invalid' | 'limit' | 'forbidden' };

/**
 * Info: (20261105 - Luphia)
 * 上傳者回報進度：開始 / 進行中 (uploading)、失敗 (failed)、取消 (cancelled)
 * 只有發起上傳的成員可以更新同一個 uploadId
 */
export function reportUpload(roomId: string, token: string | null, report: IUploadReport): TUploadReportResult {
  const entry = resolveChatToken(roomId, token);
  if (!entry) return { ok: false, reason: 'token' };

  const uploadId = typeof report.uploadId === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(report.uploadId) ? report.uploadId : null;
  if (!uploadId) return { ok: false, reason: 'invalid' };

  let room = state.uploads.get(roomId);
  const existing = room?.get(uploadId);
  if (existing && existing.uploader.memberId !== entry.memberId) return { ok: false, reason: 'forbidden' };

  if (report.status === 'failed' || report.status === 'cancelled' || report.status === 'complete') {
    if (existing) removeUpload(roomId, uploadId, report.status);
    else markUploadFinished(roomId, uploadId);
    return { ok: true };
  }
  if (report.status !== 'uploading' && report.status !== 'paused') return { ok: false, reason: 'invalid' };
  // Info: (20261211 - Luphia) 已結束的上傳：忽略晚到的進度回報 (回應成功，客戶端不需處理)
  if (!existing && state.finishedUploads?.has(finishedKey(roomId, uploadId))) return { ok: true };
  const paused = report.status === 'paused';
  const note = typeof report.note === 'string' && report.note.trim() ? report.note.trim().slice(0, MAX_NOTE_LENGTH) : undefined;

  const filename = typeof report.filename === 'string' ? report.filename.trim() : '';
  const size = Number(report.size);
  const shardsTotal = Number(report.shardsTotal);
  const shardsDone = Number(report.shardsDone);
  if (
    !filename ||
    filename.length > MAX_FILENAME_LENGTH ||
    !Number.isFinite(size) ||
    size < 0 ||
    !Number.isInteger(shardsTotal) ||
    shardsTotal < 0 ||
    !Number.isInteger(shardsDone) ||
    shardsDone < 0 ||
    shardsDone > shardsTotal
  ) {
    return { ok: false, reason: 'invalid' };
  }

  const bytesRaw = Number(report.bytesDone);
  const bytesDone = report.bytesDone === undefined || !Number.isFinite(bytesRaw) ? undefined : Math.max(0, Math.min(size, bytesRaw));

  const isFolder = report.kind === 'folder';
  const folder = isFolder ? folderFields(report) : null;
  if (isFolder && !folder) return { ok: false, reason: 'invalid' };

  const now = Date.now();
  if (existing) {
    // Info: (20261105 - Luphia) 進度只增不減
    existing.shardsDone = Math.max(existing.shardsDone, shardsDone);
    if (folder && existing.kind === 'folder') {
      existing.filesDone = Math.max(existing.filesDone ?? 0, folder.filesDone ?? 0);
      existing.parts = folder.parts;
    }
    if (bytesDone !== undefined) existing.bytesDone = bytesDone;
    existing.updatedAt = now;
    existing.status = paused ? 'interrupted' : 'uploading';
    existing.paused = paused || undefined;
    existing.note = note;
    broadcast(roomId, { type: 'upload', upload: existing });
    return { ok: true };
  }

  if (!room) {
    room = new Map();
    state.uploads.set(roomId, room);
  }
  if (room.size >= MAX_UPLOADS_PER_ROOM) return { ok: false, reason: 'limit' };

  const upload: IUploadStatus = {
    uploadId,
    filename,
    size,
    mimeType: typeof report.mimeType === 'string' ? report.mimeType.slice(0, 127) : '',
    uploader: { memberId: entry.memberId, nickname: entry.nickname },
    shardsDone,
    shardsTotal,
    startedAt: now,
    updatedAt: now,
    status: paused ? 'interrupted' : 'uploading',
    ...(paused ? { paused: true } : {}),
    ...(note ? { note } : {}),
    ...(bytesDone !== undefined ? { bytesDone } : {}),
    ...(folder ? { kind: 'folder' as const, ...folder } : {}),
  };
  room.set(uploadId, upload);
  broadcast(roomId, { type: 'upload', upload });
  return { ok: true };
}

/**
 * Info: (20261105 - Luphia)
 * 房間新增或更新檔案 metadata 時通知在線成員；若對應某個上傳則一併結束該上傳
 */
export function announceFile(roomId: string, metadata: Record<string, unknown>, uploadId: string | null, bundleId: string | null = null) {
  if (uploadId) removeUpload(roomId, uploadId, 'cancelled', false);
  // Info: (20261108 - Luphia) 資料夾中的檔案：上傳包的狀態由上傳者回報 complete 時才移除
  broadcast(roomId, { type: 'file', metadata, uploadId, bundleId });
}

/**
 * Info: (20261106 - Luphia)
 * 檔案被移除 (或移入待刪除區) 時通知在線成員
 */
export function announceFileRemoved(roomId: string, filename: string) {
  broadcast(roomId, { type: 'file-removed', filename });
}

/**
 * Info: (20261106 - Luphia)
 * 房間設定變更 (名稱、公開、上傳權限、密碼、到期) 時通知在線成員
 */
export function announceRoomSettings(roomId: string, settings: Record<string, unknown>) {
  broadcast(roomId, { type: 'room-settings', settings });
}

// Info: (20261106 - Luphia) 通話人數變更 (由 LiveKit webhook 或入場時更新)
export function announceCall(roomId: string, participants: number) {
  broadcast(roomId, { type: 'call', participants });
}

// Info: (20261209 - Luphia) awaiting：還在響鈴的人數；沒接通且為 0 時發起人的網頁自動掛斷
export function announceCallDeclined(roomId: string, callId: string, by: { identity: string; name: string; reason: 'declined' | 'busy'; at: number }, awaiting: number) {
  broadcast(roomId, { type: 'call-declined', callId, by, awaiting });
}

export function announceCallEnded(ended: ICallEnded) {
  const { room, ...rest } = ended;
  broadcast(room, { type: 'call-ended', ...rest });
}

export function uploadingCount(roomId: string): number {
  return [...(state.uploads.get(roomId)?.values() ?? [])].filter(u => u.status === 'uploading').length;
}
