import { memo, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { QR_MAX_LENGTH, splitChatLinks, uniqueLinkHrefs } from '@/lib/chat_links';
import type { IRoomChat, TChatStatus } from '@/lib/use_room_chat';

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
const ChatBubble = memo(function ChatBubble({ text, mine }: { text: string; mine: boolean }) {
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
      className={`max-w-[85%] rounded-2xl px-3 py-2 text-[13px] leading-5 ${mine ? 'rounded-br-md bg-blue-600 text-white' : 'rounded-bl-md bg-slate-800 text-slate-100'}`}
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
  const { status, me, online, entries, sendError, send, myAuthorId, hasEarlier, loadingEarlier, loadEarlier, chatLocked } = chat;
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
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
                  <ChatBubble text={message.text} mine={mine} />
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
        <div className="flex items-end gap-2">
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
          <span className="text-red-400">{sendError}</span>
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
