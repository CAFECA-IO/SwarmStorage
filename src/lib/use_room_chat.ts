import { useCallback, useEffect, useRef, useState } from 'react';
import type { IChatMember, IChatMessage, IUploadStatus, TChatEvent } from '@/lib/chat_hub';
import { ApiCode } from '@/lib/status';
import { memberHeaders } from '@/lib/member';
import { formatCallDuration } from '@/lib/call_format';

/**
 * Info: (20261105 - Luphia)
 * 房間即時聊天 (客戶端)
 * - join 取得 token → EventSource 接收事件 → POST 發送訊息
 * - Info: (20261205 - Luphia) 訊息保存在房間的聊天紀錄 (房間存在期間)：進房時載入最近 100 則，可往前載入更多
 * - 斷線時自動重連 (伺服器重啟後會重新加入並取得新暱稱)
 * Info: (20261205 - Luphia) 連線卡住 (網路切換、休眠、代理伺服器) 時瀏覽器不一定會報錯：
 *   伺服器每 25 秒送心跳，超過 60 秒沒收到任何事件就主動重連；重連時帶上最後的訊息與事件序號，伺服器補送中斷期間的訊息與事件
 * Info: (20261105 - Luphia) 同一條連線也承載房間的即時上傳狀態與檔案新增事件
 */

export type TChatStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized' | 'expired';

export type TChatEntry =
  // Info: (20261205 - Luphia) earlier：進房前的聊天紀錄 (不算未讀)
  | { kind: 'message'; id: string; message: IChatMessage; earlier?: boolean }
  | { kind: 'system'; id: string; text: string; at: number };

export interface IRoomChat {
  status: TChatStatus;
  me: IChatMember | null;
  online: number;
  entries: TChatEntry[];
  sendError: string;
  send: (text: string) => Promise<boolean>;
  // Info: (20261208 - Luphia) 分享位置 (伺服器附上位置截圖)；text 為選填的說明
  sendLocation: (location: IShareLocation, text?: string) => Promise<boolean>;
  // Info: (20261208 - Luphia) 取得位置截圖 (需要聊天 token，回傳 blob 網址；同一則只下載一次)
  locationImage: (messageId: string) => Promise<string | null>;
  // Info: (20261105 - Luphia) 房間中進行中的上傳 (含自己的)
  uploads: IUploadStatus[];
  reportUpload: (report: IUploadReportInput) => Promise<boolean>;
  getToken: () => string | null;
  // Info: (20261205 - Luphia) 自己在這個房間的固定代號 (認出自己以前送的訊息)
  myAuthorId: string | null;
  // Info: (20261205 - Luphia) 還有更早的訊息；往前載入
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => Promise<void>;
  // Info: (20261205 - Luphia) 付費房沒買：看不到也不能送聊天訊息
  chatLocked: boolean;
  // Info: (20261205 - Luphia) 權限改變 (付款解鎖等) 後重新連線，取得聊天紀錄
  refresh: () => void;
  // Info: (20261118 - Luphia) 訂閱原始事件 (文件共筆等)；回傳取消訂閱
  subscribe: (listener: (event: TChatEvent) => void) => () => void;
  // Info: (20261106 - Luphia) 通話人數 (由伺服器推送；尚未收到時為 null)
  callParticipants: number | null;
}

export interface IShareLocation {
  lat: number;
  lng: number;
  accuracy: number | null;
}

export interface IUploadReportInput {
  uploadId: string;
  filename: string;
  size: number;
  mimeType: string;
  shardsDone: number;
  shardsTotal: number;
  status: 'uploading' | 'paused' | 'failed' | 'cancelled' | 'complete';
  kind?: 'file' | 'folder';
  bytesDone?: number;
  note?: string;
  filesDone?: number;
  filesTotal?: number;
  parts?: { name: string; done: number; total: number }[];
}

interface IUseRoomChatOptions {
  roomId: string | null;
  password?: string | null;
  enabled: boolean;
  // Info: (20261105 - Luphia) 房間新增或更新檔案時呼叫 (uploadId 不為 null 表示是新上傳完成)
  onFile?: (metadata: Record<string, unknown>, uploadId: string | null) => void;
  // Info: (20261106 - Luphia) 檔案被刪除、房間設定變更
  onFileRemoved?: (filename: string) => void;
  onRoomSettings?: (settings: Record<string, unknown>) => void;
  // Info: (20261108 - Luphia) 資料夾上傳包完成
  onUploadComplete?: (upload: IUploadStatus) => void;
}

// Info: (20261105 - Luphia) 畫面上最多保留的訊息數 (超過時丟掉最舊的，可再往前載入)
const MAX_ENTRIES = 2000;
// Info: (20261205 - Luphia) 心跳 25 秒一次；60 秒沒有任何事件視為連線卡住
const STALE_MS = 60 * 1000;
// Info: (20261209 - Luphia) 已讀位置合併送出的等待時間
const READ_DELAY_MS = 800;
const WATCHDOG_MS = 10 * 1000;
// Info: (20261205 - Luphia) 回到前景或網路恢復時，超過這段時間沒有事件就立即重連
const RESUME_CHECK_MS = 35 * 1000;

const entryTime = (e: TChatEntry) => (e.kind === 'message' ? e.message.sentAt : e.at);

// Info: (20261205 - Luphia) 合併訊息 (以 id 去重)，依時間排序；超過上限時丟掉最舊的
function mergeEntries(prev: TChatEntry[], incoming: TChatEntry[]): { entries: TChatEntry[]; trimmed: boolean } {
  const seen = new Set(prev.map(e => e.id));
  const added = incoming.filter(e => !seen.has(e.id));
  if (added.length === 0) return { entries: prev, trimmed: false };
  const all = [...prev, ...added].sort((a, b) => entryTime(a) - entryTime(b));
  return { entries: all.slice(-MAX_ENTRIES), trimmed: all.length > MAX_ENTRIES };
}
const asEntry = (message: IChatMessage, earlier = false): TChatEntry => ({ kind: 'message', id: message.id, message, earlier });

export function useRoomChat({ roomId, password, enabled, onFile, onFileRemoved, onRoomSettings, onUploadComplete }: IUseRoomChatOptions): IRoomChat {
  const [status, setStatus] = useState<TChatStatus>('idle');
  const [me, setMe] = useState<IChatMember | null>(null);
  const [online, setOnline] = useState(0);
  const [entries, setEntries] = useState<TChatEntry[]>([]);
  const [myAuthorId, setMyAuthorId] = useState<string | null>(null);
  const [hasEarlier, setHasEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [chatLocked, setChatLocked] = useState(false);
  const reopenRef = useRef<() => void>(() => undefined);
  const entriesRef = useRef<TChatEntry[]>([]);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  const [sendError, setSendError] = useState('');
  const [uploads, setUploads] = useState<Record<string, IUploadStatus>>({});
  const [callParticipants, setCallParticipants] = useState<number | null>(null);

  const onFileRef = useRef(onFile);
  const onFileRemovedRef = useRef(onFileRemoved);
  const onRoomSettingsRef = useRef(onRoomSettings);
  const onUploadCompleteRef = useRef(onUploadComplete);
  useEffect(() => {
    onFileRef.current = onFile;
    onFileRemovedRef.current = onFileRemoved;
    onRoomSettingsRef.current = onRoomSettings;
    onUploadCompleteRef.current = onUploadComplete;
  }, [onFile, onFileRemoved, onRoomSettings, onUploadComplete]);

  const tokenRef = useRef<string | null>(null);
  const listenersRef = useRef(new Set<(event: TChatEvent) => void>());
  const passwordRef = useRef(password);
  useEffect(() => {
    passwordRef.current = password;
  }, [password]);

  useEffect(() => {
    if (!enabled || !roomId) return;

    let cancelled = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let joinedOnce = false;
    let myId = '';
    // Info: (20261205 - Luphia) 最後收到的事件序號與時間 (偵測卡住的連線、重連時補送)
    let lastSeq: string | null = null;
    let lastAlive = Date.now();
    const timers: { watchdog?: ReturnType<typeof setInterval> } = {};
    const knownUploads = new Map<string, IUploadStatus>();

    const push = (entry: TChatEntry) =>
      setEntries(prev => {
        const merged = mergeEntries(prev, [entry]);
        if (merged.trimmed) setHasEarlier(true);
        return merged.entries;
      });
    // Info: (20261205 - Luphia) 已經有的最後一則訊息序號 (重連時只取之後的訊息)
    let lastMessage: number | null = null;
    // Info: (20261209 - Luphia) 已讀位置 (帳戶收件匣)：房間頁面在前景時，讀到最新一則 (稍候合併送出)
    let readSent = 0;
    let readTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRead = () => {
      if (readTimer || lastMessage === null || lastMessage <= readSent || document.visibilityState !== 'visible') return;
      readTimer = setTimeout(() => {
        readTimer = null;
        const token = tokenRef.current;
        const seq = lastMessage;
        if (cancelled || !token || seq === null || seq <= readSent || document.visibilityState !== 'visible') return;
        readSent = seq;
        fetch(`/api/v1/room/${roomId}/chat/read`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ seq }),
        }).catch(() => {
          readSent = 0;
        });
      }, READ_DELAY_MS);
    };
    const noteMessage = (m: IChatMessage) => {
      if (lastMessage === null || m.seq > lastMessage) lastMessage = m.seq;
      scheduleRead();
    };
    const system = (text: string) => push({ kind: 'system', id: `sys-${Date.now()}-${Math.random()}`, text, at: Date.now() });

    const stop = (finalStatus: TChatStatus) => {
      cancelled = true;
      if (timers.watchdog) clearInterval(timers.watchdog);
      source?.close();
      tokenRef.current = null;
      setStatus(finalStatus);
    };

    const handleEvent = (event: TChatEvent) => {
      listenersRef.current.forEach(listener => {
        try {
          listener(event);
        } catch (err) {
          console.error('[Chat] listener failed:', err);
        }
      });
      if (event.type === 'ready') {
        attempts = 0;
        // Info: (20261205 - Luphia) 換了新身分 (伺服器重啟後重新加入)：中斷期間的檔案事件補不回來，讓房間畫面重新讀取檔案清單
        if (joinedOnce && myId && event.me.memberId !== myId) {
          listenersRef.current.forEach(listener => listener({ type: 'resync' }));
        }
        setMyAuthorId(event.authorId);
        setChatLocked(event.chatLocked);
        if (event.chatLocked) {
          lastMessage = null;
          setEntries(prev => prev.filter(e => e.kind === 'system'));
          setHasEarlier(false);
        }
        // Info: (20261205 - Luphia) 聊天紀錄：第一次進房或中間漏太多時以伺服器的為準，否則補上漏掉的
        const history = event.history.map(m => asEntry(m, !event.resumed));
        event.history.forEach(noteMessage);
        if (!event.resumed || event.hasMore) {
          setEntries(prev => mergeEntries(prev.filter(e => e.kind === 'system'), history).entries);
          setHasEarlier(event.hasMore);
        } else if (history.length) {
          setEntries(prev => mergeEntries(prev, history).entries);
        }
        myId = event.me.memberId;
        setMe(event.me);
        setOnline(event.online);
        setStatus('connected');
        if (!joinedOnce) {
          joinedOnce = true;
          system(`You joined as ${event.me.nickname}`);
        }
        knownUploads.clear();
        event.uploads.forEach(u => knownUploads.set(u.uploadId, u));
        setUploads(Object.fromEntries(event.uploads.map(u => [u.uploadId, u])));
      } else if (event.type === 'upload') {
        const { upload } = event;
        const previous = knownUploads.get(upload.uploadId);
        const who = upload.uploader.memberId === myId ? 'You' : upload.uploader.nickname;
        if (!previous) {
          system(
            upload.kind === 'folder'
              ? `${who} started uploading the folder ${upload.filename} (${upload.filesTotal} files)`
              : `${who} started uploading ${upload.filename}`
          );
        }
        else if (previous.status === 'uploading' && upload.status === 'interrupted')
          system(upload.paused ? `Upload of ${upload.filename} paused` : `Upload of ${upload.filename} was interrupted`);
        else if (previous.status === 'interrupted' && previous.paused && upload.status === 'uploading') system(`Upload of ${upload.filename} resumed`);
        knownUploads.set(upload.uploadId, upload);
        setUploads(prev => ({ ...prev, [upload.uploadId]: upload }));
      } else if (event.type === 'upload-removed') {
        const previous = knownUploads.get(event.uploadId);
        knownUploads.delete(event.uploadId);
        if (previous && event.reason === 'complete') {
          system(`${previous.filename} is ready (${previous.filesTotal ?? 0} files)`);
          onUploadCompleteRef.current?.(previous);
        } else if (previous && event.reason === 'cancelled') {
          const who = previous.uploader.memberId === myId ? 'You' : previous.uploader.nickname;
          system(`${who} cancelled the upload of ${previous.filename}`);
        } else if (previous) {
          system(`Upload of ${previous.filename} ${event.reason === 'failed' ? 'failed' : 'stopped'}`);
        }
        setUploads(prev => {
          const next = { ...prev };
          delete next[event.uploadId];
          return next;
        });
      } else if (event.type === 'file') {
        // Info: (20261108 - Luphia) 資料夾中的檔案：上傳包完成時才結束上傳狀態並通知
        if (event.uploadId && !event.bundleId) {
          knownUploads.delete(event.uploadId);
          const id = event.uploadId;
          setUploads(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          if (typeof event.metadata.filename === 'string') system(`${event.metadata.filename} is ready`);
        }
        onFileRef.current?.(event.metadata, event.uploadId);
      } else if (event.type === 'file-removed') {
        onFileRemovedRef.current?.(event.filename);
      } else if (event.type === 'room-settings') {
        onRoomSettingsRef.current?.(event.settings);
      } else if (event.type === 'call') {
        setCallParticipants(event.participants);
      } else if (event.type === 'call-declined') {
        // Info: (20261209 - Luphia) 外部服務或其他裝置拒接來電：在聊天中提示 (沒人可接時發起人的通話畫面自動掛斷，見 use_room_call)
        system(`${event.by.name} ${event.by.reason === 'busy' ? 'is busy and declined the call' : 'declined the call'}`);
      } else if (event.type === 'call-ended') {
        // Info: (20261209 - Luphia) 通話結束：接通過的顯示通話時長；沒接通的顯示未接 (拒接已另外提示)
        if (event.outcome === 'answered' && event.duration !== null) system(`Call ended · ${formatCallDuration(event.duration)}`);
        else if (event.outcome === 'unanswered') system(`${event.startedBy.name}’s call ended before anyone answered`);
      } else if (event.type === 'message') {
        noteMessage(event.message);
        push(asEntry(event.message));
      } else if (event.type === 'presence') {
        setOnline(event.online);
        if (event.member.memberId !== myId) {
          system(`${event.member.nickname} ${event.action === 'join' ? 'joined' : 'left'}`);
        }
      } else if (event.type === 'expired') {
        system('This room has expired.');
        stop('expired');
      } else if (event.type === 'error') {
        system(event.message);
      }
    };

    const retry = () => {
      if (cancelled) return;
      attempts++;
      setStatus('reconnecting');
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempts, 5));
      retryTimer = setTimeout(connect, delay);
    };

    async function connect() {
      if (cancelled) return;
      try {
        const res = await fetch(`/api/v1/room/${roomId}/chat/join`, {
          method: 'POST',
          headers: memberHeaders({}, passwordRef.current),
        });
        const data = await res.json();
        if (cancelled) return;

        if (data.code === ApiCode.UNAUTHORIZED) return stop('unauthorized');
        if (data.code === ApiCode.NOT_FOUND) return stop('expired');
        if (data.code !== ApiCode.OK) return retry();

        const token: string = data.payload.token;
        tokenRef.current = token;
        // Info: (20261205 - Luphia) 新的 token：序號從新的連線開始
        lastSeq = null;
        openStream(token);
      } catch {
        retry();
      }
    }

    function openStream(token: string) {
      source?.close();
      lastAlive = Date.now();
      const since = `${lastSeq !== null ? `&last=${encodeURIComponent(lastSeq)}` : ''}${lastMessage !== null ? `&msg=${lastMessage}` : ''}`;
      const es = new EventSource(`/api/v1/room/${roomId}/chat/stream?token=${encodeURIComponent(token)}${since}`);
      source = es;
      es.onopen = () => {
        lastAlive = Date.now();
      };
      es.addEventListener('ping', () => {
        lastAlive = Date.now();
      });
      es.onmessage = e => {
        lastAlive = Date.now();
        if (e.lastEventId) lastSeq = e.lastEventId;
        try {
          handleEvent(JSON.parse(e.data) as TChatEvent);
        } catch {
          // Info: (20261105 - Luphia) 忽略無法解析的事件
        }
      };
      es.onerror = () => {
        if (cancelled || source !== es) return;
        if (es.readyState === EventSource.CLOSED) {
          // Info: (20261105 - Luphia) token 失效 (例如伺服器重啟)：重新加入
          es.close();
          tokenRef.current = null;
          retry();
        } else {
          setStatus('reconnecting');
        }
      };
    }

    // Info: (20261205 - Luphia) 連線看似正常但太久沒收到任何事件：關掉重連 (同一個 token，伺服器補送漏掉的事件)
    const reconnectIfStale = (limit: number) => {
      if (cancelled || !source || !tokenRef.current) return;
      if (Date.now() - lastAlive < limit) return;
      setStatus('reconnecting');
      openStream(tokenRef.current);
    };
    timers.watchdog = setInterval(() => reconnectIfStale(STALE_MS), WATCHDOG_MS);
    reopenRef.current = () => {
      if (!cancelled && tokenRef.current) openStream(tokenRef.current);
    };
    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      reconnectIfStale(RESUME_CHECK_MS);
      scheduleRead();
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('online', onResume);

    connect();

    return () => {
      cancelled = true;
      if (readTimer) clearTimeout(readTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (timers.watchdog) clearInterval(timers.watchdog);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('online', onResume);
      source?.close();
      tokenRef.current = null;
    };
  }, [enabled, roomId]);

  const post = useCallback(
    async (body: Record<string, unknown>): Promise<boolean> => {
      const token = tokenRef.current;
      if (!token || !roomId) return false;
      setSendError('');
      try {
        const res = await fetch(`/api/v1/room/${roomId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (data.code !== ApiCode.OK) {
          setSendError(data.message || 'Message not sent');
          return false;
        }
        return true;
      } catch {
        setSendError('Network error, message not sent');
        return false;
      }
    },
    [roomId]
  );

  const send = useCallback((text: string) => post({ text }), [post]);
  const sendLocation = useCallback((location: IShareLocation, text = '') => post({ location, text }), [post]);

  // Info: (20261208 - Luphia) 位置截圖快取 (blob 網址)，離開房間時釋放
  const imagesRef = useRef(new Map<string, Promise<string | null>>());
  useEffect(() => {
    const images = imagesRef.current;
    return () => {
      images.forEach(p => p.then(url => url && URL.revokeObjectURL(url)));
      images.clear();
    };
  }, [roomId]);
  const locationImage = useCallback(
    (messageId: string): Promise<string | null> => {
      const cached = imagesRef.current.get(messageId);
      if (cached) return cached;
      const token = tokenRef.current;
      if (!token || !roomId) return Promise.resolve(null);
      const loading = fetch(`/api/v1/room/${roomId}/chat/location/${encodeURIComponent(messageId)}`, { headers: { Authorization: `Bearer ${token}` } })
        .then(async res => (res.ok ? URL.createObjectURL(await res.blob()) : null))
        .catch(() => null);
      imagesRef.current.set(messageId, loading);
      // Info: (20261208 - Luphia) 失敗時不保留，之後 (例如重連取得新 token) 可再試
      loading.then(url => {
        if (!url) imagesRef.current.delete(messageId);
      });
      return loading;
    },
    [roomId]
  );

  const reportUpload = useCallback(
    async (report: IUploadReportInput): Promise<boolean> => {
      const token = tokenRef.current;
      if (!token || !roomId) return false;
      try {
        const res = await fetch(`/api/v1/room/${roomId}/uploads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(report),
          keepalive: report.status !== 'uploading',
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    [roomId]
  );

  // Info: (20261205 - Luphia) 往前載入更早的訊息 (每次 100 則)
  const loadEarlier = useCallback(async () => {
    const token = tokenRef.current;
    const oldest = entriesRef.current.find(e => e.kind === 'message');
    if (!token || !roomId || !oldest || oldest.kind !== 'message') return;
    setLoadingEarlier(true);
    try {
      const res = await fetch(`/api/v1/room/${roomId}/chat?before=${oldest.message.seq}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
      const data = await res.json();
      if (data.code === ApiCode.OK) {
        const page = data.payload as { messages: IChatMessage[]; hasMore: boolean };
        setEntries(prev => {
          const seen = new Set(prev.map(e => e.id));
          return [...page.messages.filter(m => !seen.has(m.id)).map(m => asEntry(m, true)), ...prev];
        });
        setHasEarlier(page.hasMore);
      }
    } catch {
      // Info: (20261205 - Luphia) 稍後再試
    } finally {
      setLoadingEarlier(false);
    }
  }, [roomId]);

  const getToken = useCallback(() => tokenRef.current, []);
  const refresh = useCallback(() => reopenRef.current(), []);
  const subscribe = useCallback((listener: (event: TChatEvent) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  return {
    status: enabled && roomId && status === 'idle' ? 'connecting' : status,
    uploads: Object.values(uploads).sort((a, b) => a.startedAt - b.startedAt),
    reportUpload,
    getToken,
    subscribe,
    callParticipants,
    myAuthorId,
    hasEarlier,
    loadingEarlier,
    loadEarlier,
    chatLocked,
    refresh,
    me,
    online,
    entries,
    sendError,
    send,
    sendLocation,
    locationImage,
  };
}
