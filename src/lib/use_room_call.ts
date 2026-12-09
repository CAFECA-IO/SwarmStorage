import { useCallback, useEffect, useRef, useState } from 'react';
import { DisconnectReason, Room, RoomEvent, VideoPresets, type RoomOptions } from 'livekit-client';
import { ApiCode } from '@/lib/status';
import type { TChatEvent } from '@/lib/chat_hub';
import { CALL_RING_TIMEOUT_MS } from '@/lib/call_format';

export type TCallState = 'idle' | 'joining' | 'connected' | 'reconnecting';

export interface ICallInfo {
  enabled: boolean;
  participants: number;
  maxParticipants: number;
}

// Info: (20261209 - Luphia) 通話結束後顯示的結果：接通過 (通話時長)、對方拒接、接通前自己掛斷
export type TCallEnd = { kind: 'ended'; duration: number } | { kind: 'declined'; name: string; busy: boolean } | { kind: 'cancelled' } | { kind: 'no-answer' };

const endResultOf = (answeredAt: number | null): TCallEnd => (answeredAt ? { kind: 'ended', duration: Date.now() - answeredAt } : { kind: 'cancelled' });

interface IUseRoomCallOptions {
  roomId: string;
  // Info: (20261106 - Luphia) 房間聊天 token (通過房間存取檢查後才有)
  getChatToken: () => string | null;
  chatReady: boolean;
  // Info: (20261106 - Luphia) 伺服器推送的通話人數 (LiveKit webhook)
  pushedParticipants: number | null;
  // Info: (20261209 - Luphia) 房間聊天串流的原始事件 (call-declined)
  subscribe: (listener: (event: TChatEvent) => void) => () => void;
}

// Info: (20261106 - Luphia) 未收到推送時，每 30 秒更新一次通話人數
const STATUS_POLL_MS = 30000;

/**
 * Info: (20261106 - Luphia)
 * 50 人會議的連線設定：
 * - simulcast：上傳 180p / 360p / 720p 三層，伺服器依每個人的格子大小轉發適合的一層
 * - adaptiveStream：只訂閱畫面上看得到的影像，並依元素大小選擇解析度
 * - dynacast：沒有人觀看的畫質層暫停編碼，節省上傳頻寬與 CPU
 */
const ROOM_OPTIONS: RoomOptions = {
  adaptiveStream: true,
  dynacast: true,
  videoCaptureDefaults: { resolution: VideoPresets.h720.resolution },
  publishDefaults: {
    simulcast: true,
    videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
    // Info: (20261106 - Luphia) 沒有說話時不送聲音封包
    dtx: true,
    red: true,
  },
  audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

const disconnectMessage = (reason?: DisconnectReason): string => {
  switch (reason) {
    case DisconnectReason.PARTICIPANT_REMOVED:
      return 'The room owner removed you from the call.';
    case DisconnectReason.ROOM_DELETED:
      return 'The call has ended.';
    case DisconnectReason.DUPLICATE_IDENTITY:
      return 'You joined this call from another tab.';
    case DisconnectReason.CLIENT_INITIATED:
    case undefined:
      return '';
    default:
      return 'The call was disconnected.';
  }
};

const mediaErrorMessage = (kind: 'microphone' | 'camera', err: unknown): string => {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError') return `Allow ${kind} access in your browser to use it in the call.`;
  if (name === 'NotFoundError') return `No ${kind} was found.`;
  return `Could not turn on the ${kind}.`;
};

/**
 * Info: (20261106 - Luphia)
 * 房間視訊會議 (共用 LiveKit)：取得入場憑證、連線、離開；Room 只在加入時建立
 */
export function useRoomCall({ roomId, getChatToken, chatReady, pushedParticipants, subscribe }: IUseRoomCallOptions) {
  const [room, setRoom] = useState<Room | null>(null);
  const [state, setState] = useState<TCallState>('idle');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [info, setInfo] = useState<ICallInfo | null>(null);
  const [ended, setEnded] = useState<TCallEnd | null>(null);
  const roomRef = useRef<Room | null>(null);
  // Info: (20261209 - Luphia) 接通時間：加入時已有人或之後第一個人加入時記下 (通話時長由此起算)
  const answeredAtRef = useRef<number | null>(null);
  // Info: (20261209 - Luphia) 響鈴逾時：自己發起 (加入時沒有別人) 且 60 秒內沒人接就掛斷
  const ringTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRingTimer = () => {
    if (ringTimerRef.current) clearTimeout(ringTimerRef.current);
    ringTimerRef.current = null;
  };
  const tokenRef = useRef(getChatToken);
  useEffect(() => {
    tokenRef.current = getChatToken;
  }, [getChatToken]);

  const fetchStatus = useCallback(async () => {
    const token = tokenRef.current();
    if (!token) return;
    try {
      const res = await fetch(`/api/v1/room/${roomId}/call`, { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      if (data.code === ApiCode.OK && data.payload) setInfo(data.payload as ICallInfo);
    } catch {
      // Info: (20261106 - Luphia) 狀態僅供顯示
    }
  }, [roomId]);

  useEffect(() => {
    if (!chatReady) return;
    const first = setTimeout(fetchStatus, 0);
    const timer = setInterval(fetchStatus, STATUS_POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [chatReady, fetchStatus]);

  // Info: (20261209 - Luphia) 通知伺服器掛斷 (不等 LiveKit webhook)：對方立即停止響鈴；keepalive 讓關閉分頁時也送得出去
  const sendLeave = useCallback(() => {
    const token = tokenRef.current();
    if (!token) return;
    fetch(`/api/v1/room/${roomId}/call/leave`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, keepalive: true }).catch(() => undefined);
  }, [roomId]);

  // Info: (20261209 - Luphia) 結束通話並記下結果 (自己掛斷、對方拒接、其他人都離開)
  const finish = useCallback(
    (result: TCallEnd | null) => {
      const current = roomRef.current;
      if (!current) return;
      clearRingTimer();
      roomRef.current = null;
      answeredAtRef.current = null;
      setRoom(null);
      setState('idle');
      current.disconnect();
      sendLeave();
      setEnded(result);
    },
    [sendLeave]
  );

  // Info: (20261106 - Luphia) 離開頁面時結束通話
  useEffect(() => {
    const onPageHide = () => {
      if (roomRef.current) sendLeave();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      clearRingTimer();
      if (roomRef.current) sendLeave();
      roomRef.current?.disconnect();
      roomRef.current = null;
    };
  }, [sendLeave]);

  // Info: (20261209 - Luphia) 有人拒接：還沒接通、只剩自己、也沒有其他人在響鈴時自動掛斷並退出通話畫面
  useEffect(
    () =>
      subscribe(event => {
        if (event.type !== 'call-declined') return;
        const current = roomRef.current;
        if (!current || answeredAtRef.current || current.remoteParticipants.size > 0 || event.awaiting > 0) return;
        finish({ kind: 'declined', name: event.by.name, busy: event.by.reason === 'busy' });
      }),
    [subscribe, finish]
  );

  const join = useCallback(
    async (options: { microphone: boolean; camera: boolean }) => {
      if (roomRef.current) return;
      const chatToken = tokenRef.current();
      if (!chatToken) {
        setError('Still connecting to the room. Try again in a moment.');
        return;
      }
      setState('joining');
      setError('');
      setNotice('');
      setEnded(null);
      answeredAtRef.current = null;
      try {
        const res = await fetch(`/api/v1/room/${roomId}/call/token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${chatToken}` },
        });
        const data = await res.json();
        if (data.code !== ApiCode.OK) throw new Error(data.message || 'Could not join the call');

        const next = new Room(ROOM_OPTIONS);
        roomRef.current = next;
        next
          .on(RoomEvent.Reconnecting, () => setState('reconnecting'))
          .on(RoomEvent.Reconnected, () => setState('connected'))
          .on(RoomEvent.ParticipantConnected, () => {
            if (roomRef.current !== next || answeredAtRef.current) return;
            answeredAtRef.current = Date.now();
            clearRingTimer();
          })
          // Info: (20261209 - Luphia) 接通後其他人都離開：通話結束，自動掛斷並顯示通話時長
          .on(RoomEvent.ParticipantDisconnected, () => {
            if (roomRef.current !== next || !answeredAtRef.current || next.remoteParticipants.size > 0) return;
            finish(endResultOf(answeredAtRef.current));
          })
          .on(RoomEvent.Disconnected, reason => {
            if (roomRef.current !== next) return;
            const result = answeredAtRef.current ? endResultOf(answeredAtRef.current) : null;
            clearRingTimer();
            roomRef.current = null;
            answeredAtRef.current = null;
            setRoom(null);
            setState('idle');
            const message = disconnectMessage(reason);
            if (message) setNotice(message);
            if (result) setEnded(result);
          });
        await next.connect(data.payload.url, data.payload.token);
        if (next.remoteParticipants.size > 0) answeredAtRef.current = Date.now();
        else {
          clearRingTimer();
          ringTimerRef.current = setTimeout(() => {
            ringTimerRef.current = null;
            if (roomRef.current === next && !answeredAtRef.current && next.remoteParticipants.size === 0) finish({ kind: 'no-answer' });
          }, CALL_RING_TIMEOUT_MS);
        }
        setRoom(next);
        setState('connected');

        const problems: string[] = [];
        if (options.microphone) {
          await next.localParticipant.setMicrophoneEnabled(true).catch(err => problems.push(mediaErrorMessage('microphone', err)));
        }
        if (options.camera) {
          await next.localParticipant.setCameraEnabled(true).catch(err => problems.push(mediaErrorMessage('camera', err)));
        }
        if (problems.length) setNotice(problems.join(' '));
      } catch (err) {
        if (roomRef.current) sendLeave();
        roomRef.current?.disconnect();
        roomRef.current = null;
        setRoom(null);
        setState('idle');
        setError(err instanceof Error ? err.message : 'Could not join the call');
      }
    },
    [roomId, finish, sendLeave]
  );

  const leave = useCallback(() => {
    finish(endResultOf(answeredAtRef.current));
    fetchStatus();
  }, [finish, fetchStatus]);

  const moderate = useCallback(
    async (identity: string, action: 'mute' | 'remove') => {
      const chatToken = tokenRef.current();
      if (!chatToken) return false;
      try {
        const res = await fetch(`/api/v1/room/${roomId}/call/moderate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${chatToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ identity, action }),
        });
        const data = await res.json();
        if (data.code !== ApiCode.OK) throw new Error(data.message);
        return true;
      } catch (err) {
        setNotice(err instanceof Error && err.message ? err.message : 'That did not work. Try again.');
        return false;
      }
    },
    [roomId]
  );

  const participants = pushedParticipants ?? info?.participants ?? 0;

  return {
    room,
    state,
    error,
    notice,
    clearNotice: useCallback(() => setNotice(''), []),
    ended,
    clearEnded: useCallback(() => setEnded(null), []),
    enabled: info?.enabled ?? false,
    participants,
    maxParticipants: info?.maxParticipants ?? 0,
    join,
    leave,
    moderate,
  };
}
