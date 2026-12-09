import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import ToggleSwitch from '@/components/toggle_switch';
import { ChatIcon, PhoneIcon, PhoneOffIcon, VolumeIcon, VolumeOffIcon, XIcon } from '@/components/icons';
import { timeAgo } from '@/components/notification_bell';
import {
  answerCall,
  claimCallHost,
  clearInboxError,
  declineCall,
  isCallHost,
  muteCall,
  releaseCallHost,
  ringingRooms,
  setCallBrowserNotify,
  setCallSound,
  useInbox,
  type IInboxState,
  type TInboxRoom,
} from '@/lib/use_inbox';

/**
 * Info: (20261209 - Luphia)
 * 帳戶層級的收件匣 (以 CAFECA 登入時)：
 * - 按鈕顯示全部未讀數；有進行中的通話時亮起
 * - 面板列出我的房間 (最後一則訊息、未讀數、通話)，點選前往房間；CAFECA Room 只顯示狀態
 * - 來電卡片：接聽 / 拒接 / 忙碌中；鈴聲與瀏覽器通知可在面板中設定
 * - 手機版以底部面板顯示
 */

const roomHref = (r: TInboxRoom) => (r.type === 'room' ? `/room/${r.room}` : null);

function callLine(r: TInboxRoom): string | null {
  const call = r.call;
  if (!call?.active) return null;
  const people = call.participants === 1 ? '1 person' : `${call.participants} people`;
  if (call.joined) return `You're in the call · ${people}`;
  if (call.declined) return `You declined · ${people} in the call`;
  return `${call.startedBy?.me ? 'Your call' : `${call.startedBy?.name ?? 'Someone'} is calling`} · ${people}`;
}

function RoomRow({ room, onNavigate }: { room: TInboxRoom; onNavigate: () => void }) {
  const href = roomHref(room);
  const call = callLine(room);
  const preview = room.lastMessage ? `${room.lastMessage.nickname}: ${room.lastMessage.location ? 'Shared a location' : room.lastMessage.text}` : 'No messages yet';
  const body = (
    <>
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold ${room.call?.active ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-300'}`}>
        {room.call?.active ? <PhoneIcon className="h-4 w-4" /> : (room.name.replace(/^Room\s+/, '')[0] ?? '#').toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className={`truncate ${room.unread > 0 ? 'font-semibold text-white' : 'text-slate-200'}`}>{room.name}</span>
          {room.type === 'cafeca-room' && <span className="shrink-0 rounded bg-slate-800 px-1.5 text-[10px] font-semibold text-slate-400">CAFECA Room</span>}
          {room.lastMessage && <span className="ml-auto shrink-0 text-[11px] text-slate-500">{timeAgo(room.lastMessage.sentAt)}</span>}
        </span>
        {call ? (
          <span className={`block truncate text-xs ${room.call?.ringing ? 'font-semibold text-emerald-300' : 'text-emerald-400/80'}`}>{call}</span>
        ) : (
          <span className={`block truncate text-xs ${room.unread > 0 ? 'text-slate-300' : 'text-slate-500'}`}>{preview}</span>
        )}
      </span>
      {room.unread > 0 && (
        <span className="min-w-[20px] self-center rounded-full bg-blue-500 px-1.5 text-center text-[11px] font-bold leading-5 text-white" aria-label={`${room.unread} unread`}>
          {room.unread > 99 ? '99+' : room.unread}
        </span>
      )}
    </>
  );
  const cls = `flex items-start gap-3 px-4 py-3 text-[13px] ${href ? 'hover:bg-white/5' : ''}`;
  return <li>{href ? <Link href={href} onClick={onNavigate} className={cls}>{body}</Link> : <div className={cls}>{body}</div>}</li>;
}

function InboxPanel({ inbox, onClose }: { inbox: IInboxState; onClose: () => void }) {
  const { permission, prefs } = inbox;
  return (
    <>
      <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3">
        <h2 className="flex-1 text-sm font-semibold text-white">Rooms</h2>
        {inbox.unread > 0 && <span className="text-xs text-slate-400">{inbox.unread} unread</span>}
        <button type="button" onClick={onClose} aria-label="Close rooms" className="rounded-md p-1 text-slate-400 hover:bg-white/5 sm:hidden">
          <XIcon className="h-4 w-4" />
        </button>
      </div>
      <ul className="max-h-[min(420px,55dvh)] divide-y divide-white/5 overflow-y-auto">
        {!inbox.loaded ? (
          <li className="px-4 py-8 text-center text-[13px] text-slate-500">Loading…</li>
        ) : inbox.rooms.length === 0 ? (
          <li className="px-4 py-8 text-center text-[13px] text-slate-500">Rooms you create or join appear here.</li>
        ) : (
          inbox.rooms.map(r => <RoomRow key={r.room} room={r} onNavigate={onClose} />)
        )}
      </ul>
      <div className="flex flex-col gap-1 border-t border-white/10 px-4 py-2.5">
        <ToggleSwitch id="call-sound" label="Ringtone for incoming calls" checked={prefs.sound} onChange={setCallSound} />
        {permission === 'unsupported' ? (
          <p className="rounded-lg bg-slate-800/70 px-3 py-2 text-[11px] leading-4 text-slate-400">This browser can’t show notifications. On iPhone, add Drop Here to your Home Screen first.</p>
        ) : (
          <ToggleSwitch
            id="call-browser"
            label="Browser notifications for calls"
            description={permission === 'denied' ? 'Blocked — allow notifications for this site in your browser settings' : 'When this tab is in the background'}
            checked={prefs.browser && permission === 'granted'}
            disabled={permission === 'denied'}
            onChange={setCallBrowserNotify}
          />
        )}
      </div>
    </>
  );
}

function IncomingCalls({ inbox }: { inbox: IInboxState }) {
  const ringing = ringingRooms(inbox);
  if (ringing.length === 0 && !inbox.error) return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-x-3 top-3 z-[70] flex flex-col gap-2 sm:inset-x-auto sm:right-6 sm:top-6 sm:w-[380px]" aria-live="assertive">
      {ringing.slice(0, 3).map(r => {
        const busy = inbox.busy.includes(r.room);
        const caller = r.call?.startedBy?.name || 'Someone';
        const others = (r.call?.participants ?? 1) - 1;
        const web = r.type === 'room';
        return (
          <div key={r.call!.id} role="alertdialog" aria-label={`Incoming call from ${caller}`} className="pointer-events-auto rounded-2xl border border-emerald-500/50 bg-slate-900 p-4 shadow-2xl shadow-black/70">
            <div className="flex items-start gap-3">
              <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-emerald-950">
                <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/40 motion-reduce:hidden" aria-hidden="true" />
                <PhoneIcon className="relative h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold text-white">{caller} is calling</p>
                <p className="truncate text-xs text-slate-400">
                  {r.name}
                  {others > 0 ? ` · ${others === 1 ? '1 other' : `${others} others`} in the call` : ''}
                </p>
                {r.call!.declines.length > 0 && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-500">Declined: {r.call!.declines.map(d => d.name).join(', ')}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setCallSound(!inbox.prefs.sound)}
                aria-label={inbox.prefs.sound ? 'Turn off ringtone' : 'Turn on ringtone'}
                title={inbox.prefs.sound ? 'Turn off ringtone' : 'Turn on ringtone'}
                className="rounded-md p-1.5 text-slate-400 hover:bg-white/5"
              >
                {inbox.prefs.sound ? <VolumeIcon className="h-4 w-4" /> : <VolumeOffIcon className="h-4 w-4" />}
              </button>
            </div>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => declineCall(r.room, 'declined')}
                className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-xl bg-red-600 text-[13px] font-semibold text-white hover:bg-red-500 disabled:opacity-60"
              >
                <PhoneOffIcon className="h-4 w-4" />
                Decline
              </button>
              {web ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => answerCall(r.room)}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-500 text-[13px] font-semibold text-emerald-950 hover:bg-emerald-400 disabled:opacity-60"
                >
                  <PhoneIcon className="h-4 w-4" />
                  Join
                </button>
              ) : (
                <button type="button" onClick={() => muteCall(r.call!.id!)} className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/15 text-[13px] font-semibold text-slate-200 hover:bg-white/5">
                  Dismiss
                </button>
              )}
            </div>
            <div className="mt-2 flex items-center justify-between text-xs">
              <button type="button" disabled={busy} onClick={() => declineCall(r.room, 'busy')} className="font-semibold text-slate-400 hover:text-slate-200 hover:underline disabled:opacity-60">
                I’m busy
              </button>
              {!web && <span className="text-slate-500">Answer in the app that uses this room</span>}
            </div>
          </div>
        );
      })}
      {inbox.error && (
        <p role="alert" className="pointer-events-auto rounded-xl border border-red-500/40 bg-slate-900 px-3 py-2 text-xs text-red-300 shadow-xl">
          {inbox.error}{' '}
          <button type="button" onClick={clearInboxError} className="font-semibold text-red-200 underline">
            Dismiss
          </button>
        </p>
      )}
    </div>,
    document.body
  );
}

export default function InboxButton({ enabled, compact = false }: { enabled: boolean; compact?: boolean }) {
  const inbox = useInbox(enabled);
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!enabled) return;
    const id = claimCallHost();
    // Info: (20261209 - Luphia) 掛上後才登記 (伺服器端渲染時沒有 document)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHostId(id);
    return () => releaseCallHost(id);
  }, [enabled]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!enabled) return null;
  const live = inbox.rooms.some(r => r.call?.active);
  const badge = inbox.unread > 99 ? '99+' : String(inbox.unread);
  const label = [inbox.unread > 0 ? `${inbox.unread} unread` : '', live ? 'call in progress' : ''].filter(Boolean).join(', ');

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label ? `Rooms, ${label}` : 'Rooms'}
        onClick={() => setOpen(v => !v)}
        className={`relative inline-flex h-10 w-10 items-center justify-center rounded-xl border transition-colors ${open ? 'border-blue-500/60 bg-blue-500/15 text-blue-100' : 'border-white/15 text-slate-200 hover:bg-white/5'}`}
      >
        <ChatIcon className="h-[18px] w-[18px]" />
        {inbox.unread > 0 && (
          <span className="absolute -right-1.5 -top-1.5 min-w-[18px] rounded-full bg-blue-500 px-1 text-center text-[11px] font-bold leading-[18px] text-white" aria-hidden="true">
            {badge}
          </span>
        )}
        {live && <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-slate-950 bg-emerald-400" aria-hidden="true" />}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40 bg-slate-950/60 sm:hidden" aria-hidden="true" onClick={() => setOpen(false)} />
          <div
            role="dialog"
            aria-label="Rooms"
            className={`fixed inset-x-0 bottom-0 z-50 overflow-hidden rounded-t-2xl border-t border-white/15 bg-slate-900 pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-black/60 sm:inset-x-auto sm:w-[380px] sm:rounded-2xl sm:border sm:pb-0 ${compact ? 'sm:bottom-[112px] sm:left-4' : 'sm:absolute sm:bottom-auto sm:right-0 sm:top-12'}`}
          >
            <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-slate-700 sm:hidden" aria-hidden="true" />
            <InboxPanel inbox={inbox} onClose={() => setOpen(false)} />
          </div>
        </>
      )}
      {isCallHost(hostId) && <IncomingCalls inbox={inbox} />}
    </div>
  );
}
