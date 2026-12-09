import { useEffect, useSyncExternalStore } from 'react';
import { ApiCode } from '@/lib/status';
import { memberHeaders } from '@/lib/member';
import { CALL_RING_TIMEOUT_MS } from '@/lib/call_format';
import type { ICallSummary, IRoomSummary, TDeclineReason, TInboxEvent } from '@/lib/room_inbox';

/**
 * Info: (20261209 - Luphia)
 * 帳戶層級的收件匣 (瀏覽器端，整個分頁共用一份；以 CAFECA 登入時啟用)：
 * - 打開時讀取摘要，之後以 /api/v1/me/rooms/events 接收新訊息、已讀、通話 (同網域，靠登入 cookie)
 * - 來電 (call.ringing)：畫面提示、鈴聲 (預設開啟)；響鈴 60 秒逾時 (伺服器推送 ringing: false，本機也會計時)、分頁在背景時送出瀏覽器通知 (使用者開啟後)
 * - 拒接：POST /api/v1/room/:id/call/decline (帶 callId)；其他裝置與分頁同步停止響鈴
 * - 接聽：一般房間開啟房間的通話畫面 (正在看這間房時直接開啟，否則前往 /room/:id?call=1)；CAFECA Room 只能在外部服務接聽
 */

export type TInboxRoom = IRoomSummary;

export interface IInboxState {
  loaded: boolean;
  rooms: TInboxRoom[];
  unread: number;
  // Info: (20261209 - Luphia) 只在這個分頁略過的來電 (call.id)
  muted: string[];
  prefs: { sound: boolean; browser: boolean };
  permission: NotificationPermission | 'unsupported';
  busy: string[];
  error: string;
}

export const OPEN_CALL_EVENT = 'drophere:open-call';
const PREFS_STORAGE = 'drophere.callAlerts';
const RETRY_MS = 5000;

const EMPTY: IInboxState = { loaded: false, rooms: [], unread: 0, muted: [], prefs: { sound: true, browser: false }, permission: 'unsupported', busy: [], error: '' };

let state: IInboxState = EMPTY;
const listeners = new Set<() => void>();
let users = 0;
let source: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = true;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const byActivity = (a: TInboxRoom, b: TInboxRoom) =>
  Number(b.call?.active ?? false) - Number(a.call?.active ?? false) || (b.lastMessage?.sentAt ?? 0) - (a.lastMessage?.sentAt ?? 0);

function setState(patch: Partial<IInboxState>) {
  const next = { ...state, ...patch };
  if (patch.rooms) {
    next.rooms = [...patch.rooms].sort(byActivity);
    next.unread = next.rooms.reduce((sum, r) => sum + r.unread, 0);
  }
  state = next;
  listeners.forEach(l => l());
  syncAlerts();
}

const currentPermission = (): IInboxState['permission'] => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);

function readPrefs(): IInboxState['prefs'] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PREFS_STORAGE) || '{}') as Partial<IInboxState['prefs']>;
    return { sound: parsed.sound !== false, browser: parsed.browser === true };
  } catch {
    return { sound: true, browser: false };
  }
}

function savePrefs(prefs: IInboxState['prefs']) {
  setState({ prefs });
  try {
    window.localStorage.setItem(PREFS_STORAGE, JSON.stringify(prefs));
  } catch {
    // Info: (20261209 - Luphia) 只保留在記憶體
  }
}

const updateRoom = (roomId: string, patch: (room: TInboxRoom) => TInboxRoom) => {
  if (!state.rooms.some(r => r.room === roomId)) return;
  setState({ rooms: state.rooms.map(r => (r.room === roomId ? patch(r) : r)) });
};

const NO_CALL: ICallSummary = { active: false, id: null, participants: 0, startedAt: null, startedBy: null, joined: false, declined: false, ringing: false, ringsUntil: null, declines: [], answeredAt: null, awaiting: 0 };

function onEvent(event: TInboxEvent) {
  switch (event.type) {
    case 'ready':
      setState({ rooms: event.rooms, loaded: true });
      break;
    case 'message':
      updateRoom(event.room, r => ({
        ...r,
        latestSeq: event.latestSeq,
        unread: event.unread,
        lastMessage: { seq: event.message.seq, nickname: event.message.nickname, text: event.message.text.slice(0, 140), sentAt: event.message.sentAt, location: !!event.message.location },
      }));
      break;
    case 'read':
      updateRoom(event.room, r => ({ ...r, lastRead: event.lastRead, unread: event.unread }));
      break;
    case 'call-started':
    case 'call-updated':
    case 'call-declined':
      updateRoom(event.room, r => ({ ...r, call: event.call }));
      break;
    case 'call-ended':
      updateRoom(event.room, r => (r.call && r.call.id && r.call.id !== event.callId ? r : { ...r, call: r.call ? { ...NO_CALL, declines: [] } : null }));
      break;
    case 'room-added':
      setState({ rooms: [...state.rooms.filter(r => r.room !== event.room.room), event.room] });
      break;
    case 'room-removed':
      setState({ rooms: state.rooms.filter(r => r.room !== event.room) });
      break;
    case 'revoked':
      stopped = true;
      closeStream();
      setState({ ...EMPTY, prefs: state.prefs, permission: state.permission });
      break;
  }
}

function closeStream() {
  source?.close();
  source = null;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function openStream() {
  if (source || stopped) return;
  // Info: (20261209 - Luphia) 同網域：EventSource 會帶登入 cookie；連上時第一則是 ready (完整摘要)，不需另外讀取
  source = new EventSource('/api/v1/me/rooms/events');
  source.onmessage = e => {
    try {
      onEvent(JSON.parse(e.data) as TInboxEvent);
    } catch {
      // Info: (20261209 - Luphia) 格式不符：略過
    }
  };
  source.onerror = () => {
    // Info: (20261209 - Luphia) 伺服器拒絕 (登出、登入過期) 時不會自動重連：稍後再試
    if (source?.readyState !== EventSource.CLOSED) return;
    source = null;
    if (!stopped) retryTimer = setTimeout(openStream, RETRY_MS);
  };
}

const onVisible = () => {
  if (document.visibilityState === 'visible') syncAlerts();
};

function start() {
  users += 1;
  if (users > 1) return;
  stopped = false;
  setState({ prefs: readPrefs(), permission: currentPermission() });
  openStream();
  document.addEventListener('visibilitychange', onVisible);
}

function stop() {
  users -= 1;
  if (users > 0) return;
  stopped = true;
  closeStream();
  document.removeEventListener('visibilitychange', onVisible);
  state = EMPTY;
  syncAlerts();
}

// ---------------------------------------------------------------- 來電提示

// Info: (20261209 - Luphia) 響鈴逾時由伺服器推送 (ringing: false)；本機另以第一次看到的時間起算 60 秒作為保險 (不依賴兩端時鐘一致)
const ringStarted = new Map<string, number>();
const ringFresh = (id: string, now: number) => now - (ringStarted.get(id) ?? now) < CALL_RING_TIMEOUT_MS;

export const ringingRooms = (s: IInboxState) => {
  const now = Date.now();
  return s.rooms.filter(r => r.call?.ringing && r.call.id && !s.muted.includes(r.call.id) && ringFresh(r.call.id, now));
};

const browserNotices = new Map<string, Notification>();
let ringer: { ctx: AudioContext; timer: ReturnType<typeof setInterval> } | null = null;

function ringOnce(ctx: AudioContext) {
  const t = ctx.currentTime;
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  gain.gain.setValueAtTime(0.0001, t);
  // Info: (20261209 - Luphia) 兩短聲 (像電話鈴聲)，每 2.5 秒一次
  [0, 0.45].forEach(offset => {
    gain.gain.exponentialRampToValueAtTime(0.12, t + offset + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.38);
    [480, 620].forEach(freq => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(t + offset);
      osc.stop(t + offset + 0.4);
    });
  });
}

function startRinging() {
  if (ringer) return;
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    // Info: (20261209 - Luphia) 使用者尚未與頁面互動時瀏覽器不允許播放：resume 失敗就安靜地只顯示提示
    ctx.resume().catch(() => undefined);
    ringOnce(ctx);
    ringer = { ctx, timer: setInterval(() => ringOnce(ctx), 2500) };
  } catch {
    ringer = null;
  }
}

function stopRinging() {
  if (!ringer) return;
  clearInterval(ringer.timer);
  ringer.ctx.close().catch(() => undefined);
  ringer = null;
}

const callerOf = (r: TInboxRoom) => r.call?.startedBy?.name || 'Someone';

let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function syncAlerts() {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  // Info: (20261209 - Luphia) 記下每一通第一次響鈴的時間；結束的通話移除 (同一通不會重新計時)
  const active = new Set(state.rooms.filter(r => r.call?.ringing && r.call.id).map(r => r.call!.id!));
  active.forEach(id => {
    if (!ringStarted.has(id)) ringStarted.set(id, now);
  });
  [...ringStarted.keys()].forEach(id => {
    if (!active.has(id)) ringStarted.delete(id);
  });
  const ringing = ringingRooms(state);
  const ids = new Set(ringing.map(r => r.call!.id!));
  // Info: (20261209 - Luphia) 響鈴時間到時重新整理 (關閉來電卡片、鈴聲與瀏覽器通知)
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  if (ringing.length) {
    const next = Math.min(...ringing.map(r => (ringStarted.get(r.call!.id!) ?? now) + CALL_RING_TIMEOUT_MS)) - now;
    expiryTimer = setTimeout(() => setState({}), Math.max(0, next) + 100);
  }
  if (ringing.length && state.prefs.sound) startRinging();
  else stopRinging();
  // Info: (20261209 - Luphia) 瀏覽器通知：分頁在背景時；來電結束、拒接或接聽後關閉
  ringing.forEach(r => {
    const id = r.call!.id!;
    if (browserNotices.has(id) || document.visibilityState === 'visible' || !state.prefs.browser || currentPermission() !== 'granted') return;
    try {
      const n = new Notification(`${callerOf(r)} is calling`, { body: r.name, tag: `call-${id}`, requireInteraction: true, icon: '/favicon.svg' });
      n.onclick = () => {
        window.focus();
        answerCall(r.room);
        n.close();
      };
      browserNotices.set(id, n);
    } catch {
      // Info: (20261209 - Luphia) 部分手機瀏覽器只允許從 Service Worker 通知
    }
  });
  browserNotices.forEach((n, id) => {
    if (ids.has(id)) return;
    n.close();
    browserNotices.delete(id);
  });
}

// ---------------------------------------------------------------- 操作

export async function declineCall(roomId: string, reason: TDeclineReason = 'declined') {
  const room = state.rooms.find(r => r.room === roomId);
  const callId = room?.call?.id;
  if (!callId) return;
  setState({ busy: [...state.busy, roomId], error: '' });
  try {
    const res = await fetch(`/api/v1/room/${roomId}/call/decline`, {
      method: 'POST',
      headers: memberHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ callId, reason }),
    });
    const data = await res.json();
    // Info: (20261209 - Luphia) 200 與 409 都附上目前的通話狀態
    if (data.payload?.call) updateRoom(roomId, r => ({ ...r, call: data.payload.call }));
    if (data.code !== ApiCode.OK && data.code !== ApiCode.CONFLICT) setState({ error: data.message || 'Could not decline the call' });
  } catch {
    setState({ error: 'Could not decline the call. Check your connection.' });
  } finally {
    setState({ busy: state.busy.filter(id => id !== roomId) });
  }
}

// Info: (20261209 - Luphia) 接聽：正在看這間房時由房間頁面開啟通話畫面；否則前往房間並開啟
export function answerCall(roomId: string) {
  const room = state.rooms.find(r => r.room === roomId);
  if (!room || room.type !== 'room') return;
  if (room.call?.id) muteCall(room.call.id);
  const detail = { roomId, handled: false };
  window.dispatchEvent(new CustomEvent(OPEN_CALL_EVENT, { detail }));
  if (!detail.handled) window.location.href = `/room/${roomId}?call=1`;
}

// Info: (20261209 - Luphia) 只在這個分頁停止響鈴 (不通知對方)
export function muteCall(callId: string) {
  if (!state.muted.includes(callId)) setState({ muted: [...state.muted.slice(-20), callId] });
}

export function setCallSound(on: boolean) {
  savePrefs({ ...state.prefs, sound: on });
}

export async function setCallBrowserNotify(on: boolean) {
  if (!on) {
    savePrefs({ ...state.prefs, browser: false });
    return;
  }
  if (typeof Notification === 'undefined') return;
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  setState({ permission });
  savePrefs({ ...state.prefs, browser: permission === 'granted' });
}

export function clearInboxError() {
  if (state.error) setState({ error: '' });
}

// Info: (20261209 - Luphia) 來電提示只由一個元件顯示 (頁面上可能同時有桌面版與手機版的帳戶按鈕)
let hosts: number[] = [];
let nextHost = 1;
export function claimCallHost(): number {
  const id = nextHost++;
  hosts = [...hosts, id];
  setState({});
  return id;
}
export function releaseCallHost(id: number) {
  hosts = hosts.filter(h => h !== id);
  setState({});
}
export const isCallHost = (id: number | null) => id !== null && hosts[0] === id;

export function useInbox(enabled: boolean): IInboxState {
  useEffect(() => {
    if (!enabled) return;
    start();
    return stop;
  }, [enabled]);
  const snapshot = useSyncExternalStore(subscribe, () => state, () => EMPTY);
  return enabled ? snapshot : EMPTY;
}
