import { memo, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { IMessageLocation } from '@/lib/chat_store';
import { QRCodeSVG } from 'qrcode.react';
import { QR_MAX_LENGTH, splitChatLinks, uniqueLinkHrefs } from '@/lib/chat_links';
import type { IRoomChat, IShareLocation, TChatStatus } from '@/lib/use_room_chat';

const MAX_LENGTH = 1000;
// Info: (20261130 - Luphia) 單則訊息最多顯示的 QR Code 數量，避免大量連結洗版
const MAX_QR_PER_MESSAGE = 3;

const STATUS_TEXT: Record<TChatStatus, string> = {
  idle: 'Offline',
  connecting: 'Connecting…',
  connected: '',
  reconnecting: 'Reconnecting…',
  unauthorized: 'Enter the room password to chat',
  expired: 'Room expired',
};

const formatTime = (timestamp: number) => new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

const hostOf = (href: string) => {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
};

/**
 * Info: (20261130 - Luphia)
 * 訊息泡泡：偵測到的超連結轉為可點擊連結，並在文字下方附上對應的 QR Code
 */
const ChatBubble = memo(function ChatBubble({ text, mine, flat = false }: { text: string; mine: boolean; flat?: boolean }) {
  const segments = useMemo(() => splitChatLinks(text), [text]);
  const qrHrefs = useMemo(
    () =>
      uniqueLinkHrefs(segments)
        .filter(href => href.length <= QR_MAX_LENGTH)
        .slice(0, MAX_QR_PER_MESSAGE),
    [segments]
  );
  const linkClass = `underline underline-offset-2 break-all ${mine ? 'text-white hover:text-blue-100' : 'text-blue-300 hover:text-blue-200'}`;

  return (
    <div
      className={
        flat
          ? 'px-3 py-2 text-[13px] leading-5'
          : `max-w-[85%] rounded-2xl px-3 py-2 text-[13px] leading-5 ${mine ? 'rounded-br-md bg-blue-600 text-white' : 'rounded-bl-md bg-slate-800 text-slate-100'}`
      }
    >
      <p className="whitespace-pre-wrap break-words">
        {segments.map((segment, index) =>
          segment.kind === 'link' ? (
            <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer nofollow" className={linkClass}>
              {segment.text}
            </a>
          ) : (
            segment.text
          )
        )}
      </p>
      {qrHrefs.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {qrHrefs.map(href => (
            <a
              key={href}
              href={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="flex flex-col items-center gap-1 rounded-xl bg-white p-2"
              aria-label={`Open ${hostOf(href)}`}
            >
              <QRCodeSVG value={href} size={112} level="M" marginSize={0} title={`QR code for ${href}`} />
              <span className="max-w-28 truncate text-[10px] leading-3 text-slate-600">{hostOf(href)}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
});

// Info: (20261208 - Luphia) 位置：座標文字、精確度、地圖連結
const formatCoord = (lat: number, lng: number) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
const formatAccuracy = (meters: number | null) => (meters === null ? '' : meters >= 1000 ? `±${(meters / 1000).toFixed(1)} km` : `±${meters} m`);
const osmLink = (lat: number, lng: number, zoom = 16) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=${zoom}/${lat}/${lng}`;
const googleLink = (lat: number, lng: number) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

function PinIcon({ className }: { className?: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z" />
      <circle cx="12" cy="9.5" r="2.5" />
    </svg>
  );
}

/**
 * Info: (20261208 - Luphia)
 * 位置訊息：伺服器產生的位置截圖 (點擊開啟地圖)、座標與精確度、地圖連結；說明文字顯示在下方
 */
const LocationBubble = memo(function LocationBubble({
  messageId,
  location,
  text,
  mine,
  loadImage,
}: {
  messageId: string;
  location: IMessageLocation;
  text: string;
  mine: boolean;
  loadImage: (messageId: string) => Promise<string | null>;
}) {
  const [image, setImage] = useState<{ id: string; url: string | null } | null>(null);
  useEffect(() => {
    if (!location.image) return;
    let alive = true;
    loadImage(messageId).then(url => {
      if (alive) setImage({ id: messageId, url });
    });
    return () => {
      alive = false;
    };
  }, [messageId, location.image, loadImage]);
  const { lat, lng, accuracy } = location;
  const zoom = location.image?.zoom ?? 16;
  const url = image?.id === messageId ? image.url : undefined;
  return (
    <div className={`w-[85%] max-w-80 overflow-hidden rounded-2xl ${mine ? 'rounded-br-md bg-blue-600 text-white' : 'rounded-bl-md bg-slate-800 text-slate-100'}`}>
      {location.image && (
        <a href={osmLink(lat, lng, zoom)} target="_blank" rel="noopener noreferrer nofollow" className="block bg-slate-700" aria-label="Open this location on OpenStreetMap">
          {url ? (
            // eslint-disable-next-line @next/next/no-img-element -- 位置截圖是需要 token 的 blob 網址，不經過 Next.js 圖片最佳化
            <img src={url} alt={`Map around ${formatCoord(lat, lng)}`} width={location.image.width} height={location.image.height} className="block aspect-[8/5] w-full object-cover" />
          ) : (
            <span className="flex aspect-[8/5] w-full items-center justify-center text-[11px] text-slate-300">{url === null ? 'Map unavailable' : 'Loading map…'}</span>
          )}
        </a>
      )}
      <div className="flex flex-col gap-1 px-3 py-2 text-[13px] leading-5">
        <span className="flex items-center gap-1.5 font-semibold">
          <PinIcon className="h-3.5 w-3.5 shrink-0" />
          Shared location
        </span>
        <span className={`font-mono text-[11px] ${mine ? 'text-blue-100' : 'text-slate-300'}`}>
          {formatCoord(lat, lng)} {formatAccuracy(accuracy)}
        </span>
        {location.image?.attribution && <span className={`text-[10px] ${mine ? 'text-blue-100/80' : 'text-slate-400'}`}>Map {location.image.attribution}</span>}
        <span className="flex gap-3 text-[11px] font-semibold">
          <a href={osmLink(lat, lng, zoom)} target="_blank" rel="noopener noreferrer nofollow" className={`underline underline-offset-2 ${mine ? 'text-white' : 'text-blue-300'}`}>
            OpenStreetMap
          </a>
          <a href={googleLink(lat, lng)} target="_blank" rel="noopener noreferrer nofollow" className={`underline underline-offset-2 ${mine ? 'text-white' : 'text-blue-300'}`}>
            Google Maps
          </a>
        </span>
      </div>
      {text && (
        <div className="border-t border-white/10">
          <ChatBubble text={text} mine={mine} flat />
        </div>
      )}
    </div>
  );
});

// Info: (20261208 - Luphia) 取得目前位置 (需使用者同意；只在 HTTPS 或 localhost 可用)
function currentPosition(): Promise<IShareLocation> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return reject(new Error('This browser cannot share its location'));
    if (typeof window !== 'undefined' && !window.isSecureContext) return reject(new Error('Location sharing needs a secure (https) connection'));
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null }),
      err =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? 'Location access is blocked. Allow it for this site in your browser settings.'
              : err.code === err.TIMEOUT
                ? 'Finding your location took too long. Try again.'
                : 'Your location is not available right now.'
          )
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }
    );
  });
}

interface IRoomChatProps {
  chat: IRoomChat;
  // Info: (20261105 - Luphia) 訊息區高度 (Tailwind class)，預設填滿父層
  listClassName?: string;
  showHeader?: boolean;
}

/**
 * Info: (20261105 - Luphia)
 * 房間聊天面板：訊息列表、成員進出提示、輸入框 (Enter 送出，Shift+Enter 換行)
 */
export default function RoomChat({ chat, listClassName = 'flex-1 min-h-0', showHeader = true }: IRoomChatProps) {
  const { status, me, online, entries, sendError, send, sendLocation, locationImage, myAuthorId, hasEarlier, loadingEarlier, loadEarlier, chatLocked } = chat;
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  // Info: (20261208 - Luphia) 分享位置：先取得位置並讓使用者確認，再送出 (目前輸入的文字作為說明)
  const [locating, setLocating] = useState(false);
  const [pending, setPending] = useState<IShareLocation | null>(null);
  const [locationError, setLocationError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Info: (20261105 - Luphia) 使用者停留在底部時，新訊息自動捲到最下方
  useEffect(() => {
    const list = listRef.current;
    if (list && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [entries.length]);

  // Info: (20261106 - Luphia) 鍵盤開啟等原因使清單變矮時，仍停留在最新訊息
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current) list.scrollTop = list.scrollHeight;
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  // Info: (20261205 - Luphia) 付費房沒買：不能送訊息
  const connected = status === 'connected' && !chatLocked;
  const trimmed = draft.trim();
  const tooLong = draft.length > MAX_LENGTH;

  const submit = async () => {
    if (!connected || !trimmed || tooLong || sending) return;
    setSending(true);
    const ok = await send(trimmed);
    setSending(false);
    if (ok) {
      setDraft('');
      stickToBottom.current = true;
    }
  };

  const findLocation = async () => {
    if (!connected || locating) return;
    setLocating(true);
    setLocationError('');
    setPending(null);
    try {
      setPending(await currentPosition());
    } catch (err) {
      setLocationError(err instanceof Error ? err.message : 'Your location is not available right now.');
    } finally {
      setLocating(false);
    }
  };

  const shareLocation = async () => {
    if (!pending || !connected || sending || tooLong) return;
    setSending(true);
    const ok = await sendLocation(pending, trimmed);
    setSending(false);
    if (ok) {
      setPending(null);
      setDraft('');
      stickToBottom.current = true;
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {showHeader && (
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-100">Room chat</h2>
          <span className="flex items-center gap-1.5 text-xs text-slate-400">
            <span className={`h-2 w-2 rounded-full ${status === 'connected' ? 'bg-emerald-400' : 'bg-slate-500'}`} aria-hidden="true" />
            {status === 'connected' ? `${online} online` : STATUS_TEXT[status]}
          </span>
        </div>
      )}

      <div
        ref={listRef}
        onScroll={e => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className={`${listClassName} overflow-y-auto px-4 py-3`}
        role="log"
        aria-live="polite"
        aria-label="Chat messages"
      >
        {chatLocked ? (
          <p className="mt-6 text-center text-xs leading-5 text-violet-200">
            This is a paid room.
            <br />
            Unlock it to read the chat and join the conversation.
          </p>
        ) : entries.length === 0 ? (
          <p className="mt-6 text-center text-xs leading-5 text-slate-400">
            Messages are kept while this room is open.
            <br />
            Everyone who can open the room can read them.
          </p>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {hasEarlier && (
              <li className="text-center">
                <button
                  type="button"
                  disabled={loadingEarlier}
                  onClick={() => {
                    // Info: (20261205 - Luphia) 往前載入時保持目前的閱讀位置
                    const list = listRef.current;
                    const fromBottom = list ? list.scrollHeight - list.scrollTop : 0;
                    stickToBottom.current = false;
                    loadEarlier().then(() =>
                      requestAnimationFrame(() => {
                        if (list) list.scrollTop = list.scrollHeight - fromBottom;
                      })
                    );
                  }}
                  className="rounded-full border border-white/10 px-3 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/5 disabled:opacity-50"
                >
                  {loadingEarlier ? 'Loading…' : 'Load earlier messages'}
                </button>
              </li>
            )}
            {entries.map(entry => {
              if (entry.kind === 'system') {
                return (
                  <li key={entry.id} className="text-center text-[11px] text-slate-400">
                    {entry.text}
                  </li>
                );
              }
              const { message } = entry;
              const mine = message.memberId === me?.memberId || (!!myAuthorId && message.authorId === myAuthorId);
              return (
                <li key={entry.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                  <span className="mb-0.5 px-1 text-[11px] text-slate-400">
                    {mine ? 'You' : message.nickname} · {formatTime(message.sentAt)}
                  </span>
                  {message.location ? (
                    <LocationBubble messageId={message.id} location={message.location} text={message.text} mine={mine} loadImage={locationImage} />
                  ) : (
                    <ChatBubble text={message.text} mine={mine} />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-white/10 p-3">
        {status !== 'connected' && status !== 'connecting' && (
          <p className="mb-2 text-[11px] text-amber-300">{STATUS_TEXT[status]}</p>
        )}
        {pending && (
          <div className="mb-2 flex flex-col gap-2 rounded-xl border border-blue-500/30 bg-blue-500/10 p-3 text-xs text-slate-200" role="dialog" aria-label="Share your location">
            <span className="flex items-center gap-1.5 font-semibold">
              <PinIcon className="h-3.5 w-3.5 text-blue-300" />
              Share your location with everyone in this room?
            </span>
            <span className="font-mono text-[11px] text-slate-300">
              {formatCoord(pending.lat, pending.lng)} {formatAccuracy(pending.accuracy)}
            </span>
            <span className="text-[11px] text-slate-400">A map picture is attached. {trimmed ? 'Your message is sent with it.' : 'You can type a note first.'}</span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={shareLocation}
                disabled={!connected || sending || tooLong}
                className="h-8 rounded-lg bg-blue-600 px-3 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {sending ? 'Sending…' : 'Send location'}
              </button>
              <button type="button" onClick={() => setPending(null)} className="h-8 rounded-lg px-3 font-semibold text-slate-300 hover:bg-white/5">
                Cancel
              </button>
            </div>
          </div>
        )}
        <div className="flex items-end gap-2">
          <button
            type="button"
            onClick={findLocation}
            disabled={!connected || locating || sending}
            aria-label="Share your location"
            title="Share your location"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-white/10 text-slate-300 hover:bg-white/5 disabled:opacity-40"
          >
            {locating ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-400 border-t-transparent" aria-hidden="true" /> : <PinIcon className="h-4 w-4" />}
          </button>
          <label htmlFor="room-chat-input" className="sr-only">
            Message
          </label>
          <textarea
            id="room-chat-input"
            aria-label="Message"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={Math.min(4, Math.max(1, draft.split('\n').length))}
            placeholder={chatLocked ? 'Unlock the room to chat' : connected ? (me ? `Message as ${me.nickname}` : 'Message') : 'Chat unavailable'}
            disabled={!connected}
            className="min-h-11 flex-1 resize-none rounded-xl border border-white/10 bg-slate-900 px-3 py-2.5 text-[13px] text-slate-100 pointer-coarse:text-base outline-none placeholder:text-slate-500 focus:ring-2 focus:ring-blue-500/40 disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!connected || !trimmed || tooLong || sending}
            className="h-11 shrink-0 rounded-xl bg-blue-600 px-4 text-xs font-bold text-white hover:bg-blue-500 disabled:opacity-40"
          >
            Send
          </button>
        </div>
        <div className="mt-1.5 flex justify-between gap-2 text-[11px]">
          <span className="text-red-400">{locationError || sendError}</span>
          {draft.length > MAX_LENGTH - 100 && (
            <span className={tooLong ? 'text-red-400' : 'text-slate-400'}>
              {draft.length}/{MAX_LENGTH}
            </span>
          )}
        </div>
      </form>
    </div>
  );
}
