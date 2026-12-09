import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import {
  ROOM_BASE_DIR,
  canReadRoom,
  isRoomOwner,
  isRoomWriter,
  isServiceRoom,
  isStoredRoomId,
  readRoomConfig,
  uploaderIdFor,
  type IRoomConfig,
} from '@/lib/room_access';
import { chatOverview, countUnread, type IStoredMessage } from '@/lib/chat_store';
import { hasContentAccess } from '@/lib/room_paid';
import { getCallConfig, listCallParticipants, type ICallParticipant } from '@/lib/call_service';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';
import { CALL_RING_TIMEOUT_MS } from '@/lib/call_format';

/**
 * Info: (20261208 - Luphia)
 * 帳戶層級的房間收件匣：每個身分 (CAFECA 帳戶或瀏覽器金鑰) 所在的房間、讀到哪一則、通話狀態，並即時推送
 * - 「我的房間」：自己建立的房間、自己的與授權給自己的 CAFECA Room、以這個身分加入過聊天的房間
 *   (房間刪除或到期、取消授權、加入後改了密碼、付費房沒有權限時不列入)
 * - 已讀位置存在 DROPHERE_DATA_DIR/members/<身分雜湊>.json (換裝置也同步)；只會往後移動
 *   房間第一次出現時從當時最新的一則開始算 (之前的訊息不算未讀)；送出訊息時自動讀到自己那一則
 * - 未讀數 = 已讀位置之後、別人送的訊息數
 * - 通話：LiveKit webhook 更新參與者；伺服器重啟後以 LiveKit 查詢補回 (最早加入的人視為發起人)
 * - 狀態掛在 globalThis：S3 (Pages Router) 與 App Router 路由分開打包，需共用同一份
 */

const MEMBERS_DIR = path.join(DROPHERE_DATA_DIR, 'members');
const REFRESH_MS = 60 * 1000;
const STREAM_TOKEN_TTL_MS = 60 * 60 * 1000;
const CALL_QUERY_CACHE_MS = 15 * 1000;
const PREVIEW_LENGTH = 200;

interface IRoomMark {
  lastRead: number;
  addedAt: number;
  // Info: (20261208 - Luphia) 加入聊天時的房間密碼雜湊；之後改了密碼就不再列入 (需重新以新密碼加入)
  pw: string | null;
}

interface IMemberFile {
  rooms: Record<string, IRoomMark>;
}

export interface ICallState {
  room: string;
  // Info: (20261209 - Luphia) 這一通的 ID (開始時產生)：拒接時帶上，避免拒到同一間房後來的另一通
  id: string;
  participants: ICallParticipant[];
  startedAt: number;
  startedBy: { identity: string; name: string };
  // Info: (20261209 - Luphia) 接通時間：第二個人加入的時間 (之前為 null)；通話時長由此起算
  answeredAt: number | null;
  // Info: (20261209 - Luphia) 拒接紀錄 (房內代號 → 誰、原因、時間)；只屬於這一通，結束即清除，之後加入通話會移除
  declines: Map<string, ICallDecline>;
  source: 'webhook' | 'query';
  at: number;
}

export type TDeclineReason = 'declined' | 'busy';
// Info: (20261209 - Luphia) 通話結果：answered = 接通過；declined = 沒人接且被拒接；unanswered = 發起人在接通前掛斷 (或沒人接)
export type TCallOutcome = 'answered' | 'declined' | 'unanswered';

export interface ICallEnded {
  room: string;
  callId: string;
  startedAt: number;
  endedAt: number;
  startedBy: { identity: string; name: string };
  answeredAt: number | null;
  // Info: (20261209 - Luphia) 通話時長 (毫秒，接通到結束)；沒接通為 null
  duration: number | null;
  outcome: TCallOutcome;
}
export const DECLINE_REASONS: TDeclineReason[] = ['declined', 'busy'];

export interface ICallDecline {
  identity: string;
  name: string;
  reason: TDeclineReason;
  at: number;
}

export type TInboxEvent =
  | { type: 'ready'; rooms: IRoomSummary[] }
  | { type: 'message'; room: string; message: IStoredMessage; latestSeq: number; unread: number }
  | { type: 'read'; room: string; lastRead: number; unread: number }
  | { type: 'call-started'; room: string; call: ICallSummary }
  | { type: 'call-updated'; room: string; call: ICallSummary }
  | ({ type: 'call-ended' } & ICallEnded)
  // Info: (20261209 - Luphia) 有人拒接：by.me 為 true 時是自己 (其他裝置停止響鈴)；發起人可據此掛斷
  | { type: 'call-declined'; room: string; callId: string; by: ICallDecline & { me: boolean }; call: ICallSummary }
  | { type: 'room-added'; room: IRoomSummary }
  | { type: 'room-removed'; room: string }
  // Info: (20261208 - Luphia) 金鑰已撤銷或帳戶已刪除：伺服器隨即關閉連線，客戶端不應重連
  | { type: 'revoked' };

interface IListener {
  memberHash: string;
  // Info: (20261208 - Luphia) 以存取金鑰 (或其串流 token) 連線時的金鑰 ID：撤銷金鑰時關閉
  keyId: string | null;
  rooms: Set<string>;
  send: (event: TInboxEvent) => void;
  close: () => void;
}

interface IInboxState {
  files: Map<string, Promise<IMemberFile>>;
  writes: Map<string, Promise<unknown>>;
  listeners: Set<IListener>;
  calls: Map<string, ICallState>;
  // Info: (20261209 - Luphia) 進行中的通話定期向 LiveKit 確認 (webhook 遺失或未設定時仍能結束響鈴)
  callWatches?: Map<string, ReturnType<typeof setInterval>>;
  // Info: (20261209 - Luphia) 響鈴逾時：時間到時推送 call-updated (ringing 變成 false)
  ringTimers?: Map<string, ReturnType<typeof setTimeout>>;
  streamTokens: Map<string, { memberHash: string; keyId: string | null; expiresAt: number }>;
}

const globalForInbox = globalThis as unknown as { dropHereInbox?: IInboxState };
const state: IInboxState = (globalForInbox.dropHereInbox ??= { files: new Map(), writes: new Map(), listeners: new Set(), calls: new Map(), streamTokens: new Map() });

const isMemberHash = (hash: string) => /^[0-9a-f]{64}$/.test(hash);
const fileOf = (hash: string) => path.join(MEMBERS_DIR, `${hash}.json`);

function loadMember(hash: string): Promise<IMemberFile> {
  let loading = state.files.get(hash);
  if (!loading) {
    loading = fs
      .readFile(fileOf(hash), 'utf-8')
      .then(raw => {
        const parsed = JSON.parse(raw);
        return { rooms: parsed && typeof parsed.rooms === 'object' ? parsed.rooms : {} } as IMemberFile;
      })
      .catch(() => ({ rooms: {} }) as IMemberFile);
    state.files.set(hash, loading);
  }
  return loading;
}

function saveMember(hash: string): Promise<unknown> {
  const task = async () => {
    const data = await loadMember(hash);
    await fs.mkdir(MEMBERS_DIR, { recursive: true });
    const tmp = `${fileOf(hash)}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data));
    await fs.rename(tmp, fileOf(hash));
  };
  const next = (state.writes.get(hash) ?? Promise.resolve()).then(task, task);
  state.writes.set(hash, next.catch(() => undefined));
  return next;
}

// Info: (20261208 - Luphia) 房間第一次出現：已讀位置從目前最新的一則開始
async function ensureMark(hash: string, roomId: string, pw?: string | null): Promise<IRoomMark> {
  const data = await loadMember(hash);
  let mark = data.rooms[roomId];
  if (!mark) {
    const { latestSeq } = await chatOverview(roomId);
    mark = { lastRead: latestSeq, addedAt: Date.now(), pw: pw ?? null };
    data.rooms[roomId] = mark;
    await saveMember(hash);
  } else if (pw !== undefined && mark.pw !== pw) {
    mark.pw = pw;
    await saveMember(hash);
  }
  return mark;
}

async function dropMark(hash: string, roomId: string) {
  const data = await loadMember(hash);
  if (!data.rooms[roomId]) return;
  delete data.rooms[roomId];
  await saveMember(hash);
}

interface IInboxRoom {
  id: string;
  config: IRoomConfig;
  roomPath: string;
  owner: boolean;
}

// Info: (20261208 - Luphia) 這個身分現在還能不能看這間房的聊天 (null = 不能)
async function accessibleRoom(hash: string, roomId: string, mark: IRoomMark | undefined): Promise<IInboxRoom | null> {
  if (!isStoredRoomId(roomId)) return null;
  const roomPath = path.join(ROOM_BASE_DIR, roomId);
  try {
    await fs.access(roomPath);
  } catch {
    return null;
  }
  const config = await readRoomConfig(roomPath);
  const expiresAt = config.expiration?.expiresAt;
  if (typeof expiresAt === 'number' && Date.now() > expiresAt) return null;
  const owner = isRoomOwner(config, hash);
  if (isServiceRoom(config)) {
    if (!canReadRoom(config, hash)) return null;
  } else if (!owner) {
    if (!mark) return null;
    if (config.passwordHash && mark.pw !== config.passwordHash) return null;
    if (!(await hasContentAccess(roomPath, config, hash))) return null;
  }
  return { id: roomId, config, roomPath, owner };
}

// Info: (20261208 - Luphia) 我的房間 (順便清掉已不存在或沒有權限的紀錄)
async function roomsOf(hash: string): Promise<IInboxRoom[]> {
  const data = await loadMember(hash);
  let entries: string[] = [];
  try {
    entries = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    entries = [];
  }
  const ids = new Set(Object.keys(data.rooms));
  for (const id of entries) {
    if (!isStoredRoomId(id) || ids.has(id)) continue;
    const config = await readRoomConfig(path.join(ROOM_BASE_DIR, id));
    if (isRoomOwner(config, hash) || (isServiceRoom(config) && canReadRoom(config, hash))) ids.add(id);
  }
  const rooms: IInboxRoom[] = [];
  for (const id of ids) {
    const room = await accessibleRoom(hash, id, data.rooms[id]);
    if (room) rooms.push(room);
    else if (data.rooms[id] && !entries.includes(id)) await dropMark(hash, id);
  }
  return rooms;
}

export interface ICallSummary {
  active: boolean;
  // Info: (20261209 - Luphia) 這一通的 ID (沒有通話時為 null)
  id: string | null;
  participants: number;
  startedAt: number | null;
  startedBy: { identity: string; name: string; me: boolean } | null;
  // Info: (20261208 - Luphia) 我是否已在通話中 (以房內固定代號比對)
  joined: boolean;
  // Info: (20261209 - Luphia) 我是否拒接了這一通 (任何裝置)
  declined: boolean;
  // Info: (20261209 - Luphia) 是否該對我響鈴：通話中、不是我發起、我還沒加入也沒拒接、還沒超過響鈴時間
  ringing: boolean;
  // Info: (20261209 - Luphia) 響鈴截止時間 (通話開始 + 60 秒)；之後不再響鈴，仍可從房間加入
  ringsUntil: number | null;
  // Info: (20261209 - Luphia) 拒接這一通的人 (依時間)
  declines: ICallDecline[];
  // Info: (20261209 - Luphia) 接通時間 (第二個人加入)；null = 還沒有人接
  answeredAt: number | null;
  // Info: (20261209 - Luphia) 還在響鈴、尚未回應的人數 (收件匣在線、沒加入也沒拒接)；沒接通且為 0 時發起人可結束
  awaiting: number;
}

export interface IRoomSummary {
  room: string;
  type: 'room' | 'cafeca-room';
  name: string;
  owner: boolean;
  access: 'owner' | 'member' | 'read' | 'write';
  expiresAt: number | null;
  latestSeq: number;
  lastRead: number;
  unread: number;
  lastMessage: { seq: number; nickname: string; text: string; sentAt: number; location: boolean } | null;
  call: ICallSummary | null;
}

const NO_CALL: ICallSummary = {
  active: false,
  id: null,
  participants: 0,
  startedAt: null,
  startedBy: null,
  joined: false,
  declined: false,
  ringing: false,
  ringsUntil: null,
  declines: [],
  answeredAt: null,
  awaiting: 0,
};

const ringsUntilOf = (call: ICallState) => call.startedAt + CALL_RING_TIMEOUT_MS;
const ringOver = (call: ICallState) => Date.now() >= ringsUntilOf(call);

// Info: (20261209 - Luphia) 還在響鈴的人：收件匣在線、這間房的身分，扣掉通話中、發起人與拒接的人 (同一身分多個裝置只算一次)
export const awaitingOf = (call: ICallState): number => {
  if (ringOver(call)) return 0;
  const ids = new Set<string>();
  state.listeners.forEach(l => {
    if (!l.rooms.has(call.room)) return;
    const id = uploaderIdFor(call.room, l.memberHash);
    if (id && id !== call.startedBy.identity && !call.declines.has(id) && !call.participants.some(p => p.identity === id)) ids.add(id);
  });
  return ids.size;
};

export const callSummaryOf = (call: ICallState | undefined, myIdentity: string | null): ICallSummary => {
  if (!call || call.participants.length === 0) return { ...NO_CALL, declines: [] };
  const startedByMe = !!myIdentity && call.startedBy.identity === myIdentity;
  const joined = !!myIdentity && call.participants.some(p => p.identity === myIdentity);
  const declined = !!myIdentity && call.declines.has(myIdentity);
  return {
    active: true,
    id: call.id,
    participants: call.participants.length,
    startedAt: call.startedAt,
    startedBy: { ...call.startedBy, me: startedByMe },
    joined,
    declined,
    ringing: !startedByMe && !joined && !declined && !ringOver(call),
    ringsUntil: ringsUntilOf(call),
    declines: [...call.declines.values()].sort((a, b) => a.at - b.at),
    answeredAt: call.answeredAt,
    awaiting: awaitingOf(call),
  };
};

// Info: (20261208 - Luphia) 沒有 webhook 的狀態 (伺服器重啟、未設定 webhook)：向 LiveKit 查詢，快取 15 秒
async function callStateOf(roomId: string): Promise<ICallState | undefined> {
  const config = getCallConfig();
  if (!config) return undefined;
  const known = state.calls.get(roomId);
  if (known && (known.source === 'webhook' || Date.now() - known.at < CALL_QUERY_CACHE_MS)) return known;
  const participants = await listCallParticipants(config, roomId).catch(() => null);
  if (participants) updateCallPresence(roomId, participants, 'query');
  return state.calls.get(roomId);
}

async function summarize(hash: string, room: IInboxRoom): Promise<IRoomSummary> {
  const mark = await ensureMark(hash, room.id);
  const myId = uploaderIdFor(room.id, hash);
  const { latestSeq, lastMessage } = await chatOverview(room.id);
  const lastRead = Math.min(mark.lastRead, latestSeq);
  const service = isServiceRoom(room.config);
  return {
    room: room.id,
    type: service ? 'cafeca-room' : 'room',
    name: room.config.name?.trim() || (service ? room.id : `Room ${room.id}`),
    owner: room.owner,
    access: room.owner ? 'owner' : service ? (isRoomWriter(room.config, hash) ? 'write' : 'read') : 'member',
    expiresAt: room.config.expiration?.expiresAt ?? null,
    latestSeq,
    lastRead,
    unread: await countUnread(room.id, lastRead, myId),
    lastMessage: lastMessage
      ? { seq: lastMessage.seq, nickname: lastMessage.nickname, text: lastMessage.text.slice(0, PREVIEW_LENGTH), sentAt: lastMessage.sentAt, location: !!lastMessage.location }
      : null,
    call: getCallConfig() ? callSummaryOf(await callStateOf(room.id), myId) : null,
  };
}

const byActivity = (a: IRoomSummary, b: IRoomSummary) =>
  Number(b.call?.active ?? false) - Number(a.call?.active ?? false) || (b.lastMessage?.sentAt ?? 0) - (a.lastMessage?.sentAt ?? 0);

export async function inboxSummary(hash: string): Promise<IRoomSummary[]> {
  if (!isMemberHash(hash)) return [];
  const rooms = await roomsOf(hash);
  const list: IRoomSummary[] = [];
  for (const room of rooms) list.push(await summarize(hash, room));
  return list.sort(byActivity);
}

// ---------------------------------------------------------------- 已讀與加入

/**
 * Info: (20261208 - Luphia)
 * 加入聊天時記下這間房 (密碼房記下當時的密碼雜湊)，並通知這個身分的其他連線
 */
export async function rememberRoomJoin(hash: string | null, roomId: string, config: IRoomConfig) {
  if (!hash || !isMemberHash(hash)) return;
  const data = await loadMember(hash);
  const isNew = !data.rooms[roomId];
  await ensureMark(hash, roomId, config.passwordHash ?? null);
  if (isNew) await refreshMember(hash);
}

/**
 * Info: (20261208 - Luphia)
 * 記錄讀到哪一則：只會往後移動 (多個裝置同時使用時，舊的不會蓋掉新的)，不超過最新一則
 */
export async function markRead(hash: string, roomId: string, seq: number): Promise<{ lastRead: number; unread: number; latestSeq: number } | null> {
  if (!isMemberHash(hash)) return null;
  const data = await loadMember(hash);
  const room = await accessibleRoom(hash, roomId, data.rooms[roomId]);
  if (!room) return null;
  const mark = await ensureMark(hash, roomId);
  const { latestSeq } = await chatOverview(roomId);
  const target = Math.max(0, Math.min(Math.floor(seq), latestSeq));
  if (target > mark.lastRead) {
    mark.lastRead = target;
    await saveMember(hash);
  }
  const lastRead = Math.min(mark.lastRead, latestSeq);
  const unread = await countUnread(roomId, lastRead, uploaderIdFor(roomId, hash));
  sendToMember(hash, roomId, { type: 'read', room: roomId, lastRead, unread });
  return { lastRead, unread, latestSeq };
}

// Info: (20261208 - Luphia) 新訊息：送出者自動讀到這一則；推送給這間房的所有收件匣連線 (各自的未讀數)
export async function onMessagePublished(roomId: string, message: IStoredMessage, senderHash: string | null) {
  if (senderHash && isMemberHash(senderHash)) {
    const data = await loadMember(senderHash);
    const mark = data.rooms[roomId];
    if (mark && message.seq > mark.lastRead) {
      mark.lastRead = message.seq;
      await saveMember(senderHash);
    }
  }
  const targets = [...state.listeners].filter(l => l.rooms.has(roomId));
  const unreadOf = new Map<string, number>();
  for (const l of targets) {
    if (!unreadOf.has(l.memberHash)) {
      const mark = (await loadMember(l.memberHash)).rooms[roomId];
      unreadOf.set(l.memberHash, await countUnread(roomId, mark?.lastRead ?? message.seq, uploaderIdFor(roomId, l.memberHash)));
    }
    l.send({ type: 'message', room: roomId, message, latestSeq: message.seq, unread: unreadOf.get(l.memberHash) ?? 0 });
  }
}

// ---------------------------------------------------------------- 通話

/**
 * Info: (20261208 - Luphia)
 * 更新通話參與者：0 → 有人 = 通話開始 (最早加入的人為發起人)；有人 → 0 = 結束；人數改變 = 更新
 * (20261209 - Luphia) 第二個人加入時記下接通時間；結束時推送結果與通話時長 (收件匣與 Room Chat 串流)
 */
export function updateCallPresence(roomId: string, participants: ICallParticipant[], source: 'webhook' | 'query') {
  const prev = state.calls.get(roomId);
  const now = Date.now();
  if (participants.length === 0) {
    state.calls.set(roomId, { room: roomId, id: '', participants: [], startedAt: 0, startedBy: { identity: '', name: '' }, answeredAt: null, declines: new Map(), source, at: now });
    unwatchCall(roomId);
    clearRingTimer(roomId);
    if (prev && prev.participants.length) {
      const ended: ICallEnded = {
        room: roomId,
        callId: prev.id,
        startedAt: prev.startedAt,
        endedAt: now,
        startedBy: prev.startedBy,
        answeredAt: prev.answeredAt,
        duration: prev.answeredAt ? Math.max(0, now - prev.answeredAt) : null,
        outcome: prev.answeredAt ? 'answered' : prev.declines.size ? 'declined' : 'unanswered',
      };
      sendToRoom(roomId, () => ({ type: 'call-ended', ...ended }));
      // Info: (20261209 - Luphia) chat_hub 會引用本模組：動態載入避免循環引用
      void import('@/lib/chat_hub').then(m => m.announceCallEnded(ended)).catch(() => undefined);
    }
    return;
  }
  if (!prev || prev.participants.length === 0) {
    const starter = [...participants].sort((a, b) => (a.joinedAt ?? now) - (b.joinedAt ?? now))[0];
    const next: ICallState = {
      room: roomId,
      id: randomBytes(8).toString('hex'),
      participants,
      startedAt: starter.joinedAt ?? now,
      startedBy: { identity: starter.identity, name: starter.name },
      // Info: (20261209 - Luphia) 伺服器重啟後才查到、已有兩人以上：以第二個人的加入時間為接通時間
      answeredAt: participants.length > 1 ? secondJoin(participants, now) : null,
      declines: new Map(),
      source,
      at: now,
    };
    state.calls.set(roomId, next);
    watchCall(roomId);
    scheduleRingTimeout(next);
    sendToRoom(roomId, hash => ({ type: 'call-started', room: roomId, call: callSummaryOf(next, uploaderIdFor(roomId, hash)) }));
    return;
  }
  // Info: (20261209 - Luphia) 拒接後又加入通話：撤回拒接
  const declines = new Map(prev.declines);
  participants.forEach(p => declines.delete(p.identity));
  const answeredAt = prev.answeredAt ?? (participants.length > 1 ? now : null);
  const next: ICallState = { ...prev, participants, declines, answeredAt, source, at: now };
  state.calls.set(roomId, next);
  const changed =
    answeredAt !== prev.answeredAt ||
    declines.size !== prev.declines.size ||
    prev.participants.length !== participants.length ||
    prev.participants.some(p => !participants.some(q => q.identity === p.identity));
  if (changed) sendToRoom(roomId, hash => ({ type: 'call-updated', room: roomId, call: callSummaryOf(next, uploaderIdFor(roomId, hash)) }));
}

// Info: (20261209 - Luphia) 響鈴時間到：推送 call-updated，所有裝置的來電提示依 ringing: false 關閉
function scheduleRingTimeout(call: ICallState) {
  clearRingTimer(call.room);
  const timers = (state.ringTimers ??= new Map());
  const timer = setTimeout(() => {
    timers.delete(call.room);
    const current = state.calls.get(call.room);
    if (!current || current.id !== call.id || current.participants.length === 0) return;
    sendToRoom(call.room, hash => ({ type: 'call-updated', room: call.room, call: callSummaryOf(current, uploaderIdFor(call.room, hash)) }));
  }, Math.max(0, ringsUntilOf(call) - Date.now()) + 50);
  timer.unref?.();
  timers.set(call.room, timer);
}

function clearRingTimer(roomId: string) {
  const timer = state.ringTimers?.get(roomId);
  if (timer) clearTimeout(timer);
  state.ringTimers?.delete(roomId);
}

const secondJoin = (participants: ICallParticipant[], now: number) => participants.map(p => p.joinedAt ?? now).sort((a, b) => a - b)[1] ?? now;

// Info: (20261209 - Luphia) 通話期間每 10 秒向 LiveKit 確認名單 (只在 10 秒內沒有更新時查詢)
const CALL_WATCH_MS = 10 * 1000;

function watchCall(roomId: string) {
  const watches = (state.callWatches ??= new Map());
  if (watches.has(roomId)) return;
  const timer = setInterval(async () => {
    const call = state.calls.get(roomId);
    const config = getCallConfig();
    if (!call || call.participants.length === 0 || !config) return unwatchCall(roomId);
    if (Date.now() - call.at < CALL_WATCH_MS) return;
    const participants = await listCallParticipants(config, roomId).catch(() => null);
    if (participants && state.calls.get(roomId) === call) updateCallPresence(roomId, participants, call.source);
  }, CALL_WATCH_MS);
  timer.unref?.();
  watches.set(roomId, timer);
}

function unwatchCall(roomId: string) {
  const timer = state.callWatches?.get(roomId);
  if (timer) clearInterval(timer);
  state.callWatches?.delete(roomId);
}

/**
 * Info: (20261209 - Luphia)
 * 有人掛斷 (POST call/leave)：不等 LiveKit webhook，立即把這個人移出名單；發起人在接通前掛斷時，所有裝置立即停止響鈴
 * 回傳更新後的人數
 */
export function leaveCallPresence(roomId: string, identity: string): number | null {
  const call = state.calls.get(roomId);
  if (!call || !call.participants.some(p => p.identity === identity)) return null;
  const participants = call.participants.filter(p => p.identity !== identity);
  updateCallPresence(roomId, participants, call.source);
  return participants.length;
}

/**
 * Info: (20261209 - Luphia)
 * 拒接來電：記在這一通 (任何裝置拒接，所有裝置都停止響鈴)，推送 call-declined 給這間房的所有收件匣連線
 * - callId：拒接時看到的那一通；已結束或換了另一通時回 stale (不會拒到新的一通)
 * - 已在通話中時回 joined (請改為離開通話)；發起人不能拒接自己的通話
 * - 重複拒接回傳同樣的結果 (不重複推送)
 */
export type TDeclineResult =
  | { ok: true; call: ICallSummary; decline: ICallDecline; changed: boolean }
  | { ok: false; reason: 'not_found' | 'no_call' | 'stale' | 'joined' | 'own_call' | 'disabled'; call: ICallSummary | null };

export async function declineCall(
  hash: string,
  roomId: string,
  options: { callId?: string | null; reason?: TDeclineReason; name?: string | null }
): Promise<TDeclineResult> {
  if (!isMemberHash(hash)) return { ok: false, reason: 'not_found', call: null };
  const data = await loadMember(hash);
  const room = await accessibleRoom(hash, roomId, data.rooms[roomId]);
  if (!room) return { ok: false, reason: 'not_found', call: null };
  if (!getCallConfig()) return { ok: false, reason: 'disabled', call: null };
  const myId = uploaderIdFor(roomId, hash)!;
  const call = await callStateOf(roomId);
  if (!call || call.participants.length === 0) return { ok: false, reason: 'no_call', call: callSummaryOf(undefined, myId) };
  const summary = callSummaryOf(call, myId);
  if (options.callId && options.callId !== call.id) return { ok: false, reason: 'stale', call: summary };
  if (summary.joined) return { ok: false, reason: 'joined', call: summary };
  if (summary.startedBy?.me) return { ok: false, reason: 'own_call', call: summary };
  const existing = call.declines.get(myId);
  const reason = options.reason ?? 'declined';
  if (existing && existing.reason === reason) return { ok: true, call: summary, decline: existing, changed: false };
  const decline: ICallDecline = { identity: myId, name: options.name?.trim() || existing?.name || 'Guest', reason, at: Date.now() };
  call.declines.set(myId, decline);
  // Info: (20261209 - Luphia) 自己的房間清單也記入 (例如只被授權、從未加入聊天的 CAFECA Room)
  await ensureMark(hash, roomId).catch(() => undefined);
  sendToRoom(roomId, memberHash => {
    const id = uploaderIdFor(roomId, memberHash);
    return { type: 'call-declined', room: roomId, callId: call.id, by: { ...decline, me: id === myId }, call: callSummaryOf(call, id) };
  });
  return { ok: true, call: callSummaryOf(call, myId), decline, changed: true };
}

// ---------------------------------------------------------------- 即時推送

function sendToRoom(roomId: string, make: (memberHash: string) => TInboxEvent) {
  state.listeners.forEach(l => {
    if (l.rooms.has(roomId)) l.send(make(l.memberHash));
  });
}

function sendToMember(hash: string, roomId: string, event: TInboxEvent) {
  state.listeners.forEach(l => {
    if (l.memberHash === hash && l.rooms.has(roomId)) l.send(event);
  });
}

// Info: (20261208 - Luphia) 重新計算一個連線的房間：新增的送 room-added，不能再看的送 room-removed
async function refreshListener(l: IListener) {
  const rooms = await roomsOf(l.memberHash);
  const next = new Set(rooms.map(r => r.id));
  for (const id of l.rooms) {
    if (!next.has(id)) l.send({ type: 'room-removed', room: id });
  }
  for (const room of rooms) {
    if (!l.rooms.has(room.id)) l.send({ type: 'room-added', room: await summarize(l.memberHash, room) });
  }
  l.rooms = next;
}

// Info: (20261208 - Luphia) 這個身分的房間改變了 (加入、授權、取消授權、刪除房間)
export async function refreshMember(hash: string) {
  for (const l of [...state.listeners]) if (l.memberHash === hash) await refreshListener(l).catch(() => undefined);
}

export async function refreshRoomMembers(roomId: string, extraHashes: string[] = []) {
  const hashes = new Set(extraHashes);
  state.listeners.forEach(l => {
    if (l.rooms.has(roomId)) hashes.add(l.memberHash);
  });
  for (const hash of hashes) await refreshMember(hash);
}

/**
 * Info: (20261208 - Luphia)
 * 開始一條收件匣連線：先送 ready (全部房間的摘要)，之後推送事件；每分鐘重新確認房間清單
 */
export async function openInbox(
  hash: string,
  send: (event: TInboxEvent) => void,
  options: { keyId?: string | null; close?: () => void } = {}
): Promise<() => void> {
  const rooms = await roomsOf(hash);
  const listener: IListener = { memberHash: hash, keyId: options.keyId ?? null, rooms: new Set(rooms.map(r => r.id)), send, close: options.close ?? (() => undefined) };
  const summaries: IRoomSummary[] = [];
  for (const room of rooms) summaries.push(await summarize(hash, room));
  send({ type: 'ready', rooms: summaries.sort(byActivity) });
  state.listeners.add(listener);
  const timer = setInterval(() => refreshListener(listener).catch(() => undefined), REFRESH_MS);
  return () => {
    clearInterval(timer);
    state.listeners.delete(listener);
  };
}

// Info: (20261208 - Luphia) 瀏覽器的 EventSource 不能帶標頭：摘要 API 發給一小時有效的串流 token
export function issueStreamToken(hash: string, keyId: string | null = null): { token: string; expiresAt: number } {
  const now = Date.now();
  state.streamTokens.forEach((v, k) => {
    if (v.expiresAt <= now) state.streamTokens.delete(k);
  });
  const token = randomBytes(24).toString('base64url');
  const expiresAt = now + STREAM_TOKEN_TTL_MS;
  state.streamTokens.set(token, { memberHash: hash, keyId, expiresAt });
  return { token, expiresAt };
}

export function resolveStreamToken(token: string | null): { memberHash: string; keyId: string | null } | null {
  if (!token) return null;
  const entry = state.streamTokens.get(token);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return { memberHash: entry.memberHash, keyId: entry.keyId };
}

/**
 * Info: (20261208 - Luphia)
 * 撤銷金鑰或刪除帳戶：作廢符合條件的串流 token，並關閉符合條件的即時推送連線
 */
export function revokeInboxWhere(match: (entry: { memberHash: string; keyId: string | null }) => boolean): number {
  let closed = 0;
  state.streamTokens.forEach((v, k) => {
    if (match(v)) state.streamTokens.delete(k);
  });
  [...state.listeners].forEach(listener => {
    if (!match(listener)) return;
    state.listeners.delete(listener);
    closed += 1;
    try {
      listener.send({ type: 'revoked' });
      listener.close();
    } catch {
      // Info: (20261208 - Luphia) 連線已關閉
    }
  });
  return closed;
}

// Info: (20261208 - Luphia) 刪除帳戶：移除收件匣的房間清單與已讀位置
export async function forgetInboxMember(hash: string) {
  if (!isMemberHash(hash)) return;
  await (state.writes.get(hash) ?? Promise.resolve());
  state.files.delete(hash);
  await fs.rm(fileOf(hash), { force: true });
}

// Info: (20261208 - Luphia) 以 CAFECA 登入合併身分時，瀏覽器身分的房間與已讀位置併入帳戶
export async function mergeInbox(fromHash: string, toHash: string) {
  if (!isMemberHash(fromHash) || !isMemberHash(toHash) || fromHash === toHash) return;
  const from = await loadMember(fromHash);
  if (Object.keys(from.rooms).length === 0) return;
  const to = await loadMember(toHash);
  for (const [roomId, mark] of Object.entries(from.rooms)) {
    const existing = to.rooms[roomId];
    to.rooms[roomId] = existing ? { ...existing, lastRead: Math.max(existing.lastRead, mark.lastRead), pw: existing.pw ?? mark.pw } : mark;
  }
  await saveMember(toHash);
}
