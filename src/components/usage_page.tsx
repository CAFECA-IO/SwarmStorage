import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import AccountButton from '@/components/account_button';
import { BoxIcon, KeyIcon, PlusIcon, ShareIcon, TrashIcon, UploadIcon, ClockIcon, LockIcon, CoinIcon, ArrowUpIcon, ArrowDownIcon } from '@/components/icons';
import { ApiCode } from '@/lib/status';
import { memberHeaders } from '@/lib/member';
import { useAuth } from '@/lib/use_auth';
import type { ITransfer, IUsageReport, IUsageRoom } from '@/lib/usage';
import type { IServiceRoomSummary } from '@/lib/service_rooms';

/**
 * Info: (20261208 - Luphia)
 * 用量頁：自己在平台上的使用量
 * - 總覽：總用量、檔案數、開啟中的房間、服務房間
 * - 開啟中的房間 (自己建立)：用量 / 容量、到期時間、方案與付費房
 * - 服務房間 (CAFECA 登入)：帳戶配額、各房間明細、授權讀取、刪除；別人授權給自己的房間
 * - 上傳到別人房間的檔案、存取金鑰數量
 * 服務房間不提供開啟的連結 (只給外部服務透過 S3 / MCP / API 使用)
 */

type TLoad = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; report: IUsageReport; at: number };

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
function formatSize(bytes: number): string {
  if (!bytes) return '0 B';
  const i = Math.min(UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[i]}`;
}

const percent = (used: number, total: number) => (total > 0 ? Math.min(100, (used / total) * 100) : 0);

function timeLeft(until: number | null, now: number): string {
  if (until === null) return 'No expiry';
  const ms = until - now;
  if (ms <= 0) return 'Expired';
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h left`;
  return `${Math.round(hours / 24)} days left`;
}

const dateOf = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString() : '—');
const dateTimeOf = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : 'Never');

async function fetchUsage(): Promise<TLoad> {
  try {
    const res = await fetch('/api/v1/me/usage', { headers: memberHeaders(), cache: 'no-store' });
    const data = await res.json();
    if (data.code !== ApiCode.OK) throw new Error(data.message || 'Could not load your usage');
    return { state: 'ready', report: data.payload, at: Date.now() };
  } catch (err) {
    return { state: 'error', message: err instanceof Error ? err.message : 'Could not load your usage' };
  }
}

async function callService(path: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(`/api/v1/me/service-rooms${path}`, { ...init, headers: memberHeaders({ 'Content-Type': 'application/json' }) });
  const data = await res.json();
  if (data.code !== ApiCode.OK) throw new Error(data.message || 'The request failed');
  return data.payload;
}

function Meter({ used, total, label }: { used: number; total: number; label: string }) {
  const value = percent(used, total);
  const tone = value >= 90 ? 'bg-red-400' : value >= 70 ? 'bg-amber-400' : 'bg-blue-500';
  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={used}
        className="h-2 overflow-hidden rounded-full bg-slate-800"
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.max(value, used > 0 ? 1 : 0)}%` }} />
      </div>
      <span className="text-xs text-slate-400">
        {formatSize(used)} of {formatSize(total)} · {value.toFixed(value < 10 && value > 0 ? 1 : 0)}%
      </span>
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-2xl border border-white/10 bg-[#0B1222] p-4">
      <span className="text-[11px] font-semibold tracking-[0.06em] text-slate-400 uppercase">{label}</span>
      <span className="text-2xl font-bold tabular-nums">{value}</span>
      {note && <span className="text-xs text-slate-500">{note}</span>}
    </div>
  );
}

// Info: (20261209 - Luphia) 上傳 / 下載以 SVG 箭頭標示
const transferText = (t: ITransfer) => (
  <span className="inline-flex items-center gap-1">
    <ArrowUpIcon className="h-3 w-3" />
    <span className="sr-only">Uploaded</span>
    {formatSize(t.up)} ·
    <ArrowDownIcon className="h-3 w-3" />
    <span className="sr-only">Downloaded</span>
    {formatSize(t.down)}
  </span>
);

/**
 * Info: (20261208 - Luphia)
 * 每日傳輸量長條圖 (單一數列：自己的房間每天被傳了多少，上傳 + 下載)；滑過顯示當天明細，另附表格給螢幕閱讀器
 */
function TransferChart({ daily }: { daily: IUsageReport['traffic']['daily'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const totals = daily.map(d => d.servedUp + d.servedDown);
  const max = Math.max(...totals, 1);
  const W = 600;
  const H = 120;
  const gap = 2;
  const bar = W / daily.length - gap;
  const active = hover === null ? null : daily[hover];
  const label = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-28 w-full" preserveAspectRatio="none" aria-hidden="true" onMouseLeave={() => setHover(null)}>
          <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} stroke="rgba(148,163,184,0.25)" strokeWidth="1" />
          {daily.map((d, i) => {
            const h = totals[i] > 0 ? Math.max(2, (totals[i] / max) * (H - 4)) : 0;
            const x = i * (bar + gap);
            const r = Math.min(4, bar / 2, h);
            return (
              <g key={d.day} onMouseEnter={() => setHover(i)}>
                <rect x={x - gap / 2} y={0} width={bar + gap} height={H} fill="transparent" />
                {h > 0 && (
                  <path
                    d={`M${x},${H} V${H - h + r} Q${x},${H - h} ${x + r},${H - h} H${x + bar - r} Q${x + bar},${H - h} ${x + bar},${H - h + r} V${H} Z`}
                    fill="#3b82f6"
                    opacity={hover === null || hover === i ? 1 : 0.45}
                  />
                )}
              </g>
            );
          })}
        </svg>
        {active && (
          <div className="pointer-events-none absolute top-0 right-0 rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs text-slate-300 shadow-lg">
            <span className="block font-semibold text-slate-100">{label(active.day)}</span>
            <span className="block tabular-nums">Uploaded {formatSize(active.servedUp)}</span>
            <span className="block tabular-nums">Downloaded {formatSize(active.servedDown)}</span>
          </div>
        )}
      </div>
      <div className="flex justify-between text-[11px] text-slate-500">
        <span>{label(daily[0].day)}</span>
        <span>Peak {formatSize(max === 1 && totals.every(t => t === 0) ? 0 : max)} / day</span>
        <span>Today</span>
      </div>
      <table className="sr-only">
        <caption>Data transferred in your rooms per day</caption>
        <thead>
          <tr>
            <th>Day</th>
            <th>Uploaded</th>
            <th>Downloaded</th>
          </tr>
        </thead>
        <tbody>
          {daily.map(d => (
            <tr key={d.day}>
              <td>{d.day}</td>
              <td>{formatSize(d.servedUp)}</td>
              <td>{formatSize(d.servedDown)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SectionTitle({ id, title, aside }: { id: string; title: string; aside?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id={id} className="text-[11px] font-semibold tracking-[0.08em] text-slate-400 uppercase">
        {title}
      </h2>
      {aside}
    </div>
  );
}

function Badge({ children, tone = 'slate' }: { children: React.ReactNode; tone?: 'slate' | 'amber' | 'emerald' | 'blue' }) {
  const tones = {
    slate: 'border-white/10 text-slate-300',
    amber: 'border-amber-500/30 text-amber-200',
    emerald: 'border-emerald-500/30 text-emerald-200',
    blue: 'border-blue-500/30 text-blue-200',
  };
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${tones[tone]}`}>{children}</span>;
}

function RoomRow({ room, now }: { room: IUsageRoom; now: number }) {
  const soon = room.expiresAt !== null && room.expiresAt - now < 60 * 60 * 1000;
  return (
    <li className="flex flex-col gap-3 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <Link href={`/room/${room.roomNumber}`} className="block truncate text-sm font-semibold hover:text-blue-300">
          {room.name}
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
          <span className="font-mono">#{room.roomNumber}</span>
          <span>·</span>
          <span>
            {room.fileCount} {room.fileCount === 1 ? 'file' : 'files'}
          </span>
          {room.online > 0 && <Badge tone="emerald">{room.online} online</Badge>}
          <Badge>{room.listed ? 'Public' : 'Unlisted'}</Badge>
          {room.hasPassword && (
            <Badge>
              <LockIcon className="h-3 w-3" />
              Password
            </Badge>
          )}
          {room.paid && (
            <Badge tone="amber">
              <CoinIcon className="h-3 w-3" />
              Paid access
            </Badge>
          )}
          {room.planUntil && <Badge tone="blue">Plan until {dateOf(room.planUntil)}</Badge>}
        </div>
      </div>
      <div className="w-full sm:w-56">
        <Meter used={room.usedBytes} total={room.capacityBytes} label={`Storage used in ${room.name}`} />
      </div>
      <span className="flex shrink-0 flex-col gap-1 text-xs sm:w-32 sm:items-end">
        <span className={`inline-flex items-center gap-1 ${soon ? 'text-amber-300' : 'text-slate-400'}`}>
          <ClockIcon className="h-3.5 w-3.5" />
          {timeLeft(room.expiresAt, now)}
        </span>
        <span className="text-[11px] text-slate-500 tabular-nums" title="Data transferred in the last 30 days">
          {transferText(room.transfer)}
        </span>
      </span>
    </li>
  );
}

function ServiceRoomRow({
  room,
  transfer,
  maxReaders,
  onChanged,
  onDelete,
}: {
  room: IServiceRoomSummary;
  transfer: ITransfer;
  maxReaders: number;
  onChanged: () => void;
  onDelete: (room: IServiceRoomSummary) => void;
}) {
  const [sharing, setSharing] = useState(false);
  const [input, setInput] = useState('');
  const [access, setAccess] = useState<'read' | 'write'>('read');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const readers = room.readers ?? [];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(room.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Info: (20261208 - Luphia) 無法使用剪貼簿時使用者可自行選取
    }
  };

  const change = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      await callService(`/${room.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      setInput('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update sharing');
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex flex-col gap-3 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{room.name}</span>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
            <button type="button" onClick={copy} title="Copy the room ID (S3 bucket name)" className="font-mono text-slate-300 hover:text-blue-300">
              {room.id}
            </button>
            {copied && <span className="text-emerald-300">Copied</span>}
            <span>·</span>
            <span>
              {room.fileCount} {room.fileCount === 1 ? 'file' : 'files'} · {formatSize(room.usedBytes)}
            </span>
            {readers.length > 0 && <Badge tone="blue">Shared with {readers.length}</Badge>}
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            Created {dateOf(room.createdAt)} · last write {dateTimeOf(room.lastWriteAt)} · 30 days {transferText(transfer)}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            aria-expanded={sharing}
            onClick={() => setSharing(v => !v)}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 px-3 text-xs font-semibold text-slate-200 hover:bg-white/5"
          >
            <ShareIcon className="h-3.5 w-3.5" />
            Share
          </button>
          <button
            type="button"
            onClick={() => onDelete(room)}
            aria-label={`Delete ${room.name}`}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-red-500/30 px-3 text-xs font-semibold text-red-300 hover:bg-red-500/10"
          >
            <TrashIcon className="h-3.5 w-3.5" />
            Delete
          </button>
        </div>
      </div>

      {sharing && (
        <div className="flex flex-col gap-3 border-t border-white/10 pt-3">
          <p className="text-xs leading-5 text-slate-400">
            Accounts you add use their own access keys. Read: list and download. Write: also upload, overwrite and delete files. Only you can delete the room or change sharing; their files count against your storage.
          </p>
          {readers.length === 0 && <p className="text-xs text-slate-500">Not shared with anyone.</p>}
          {readers.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {readers.map(r => (
                <li key={r.account} className="flex items-center gap-2 rounded-lg bg-slate-950 px-3 py-2 text-xs">
                  <span className="min-w-0 flex-1">
                    {r.handle && <span className="mr-2 font-semibold text-slate-200">@{r.handle}</span>}
                    <span className="font-mono break-all text-slate-400">{r.account}</span>
                  </span>
                  <label className="sr-only" htmlFor={`access-${room.id}-${r.account}`}>
                    Access for {r.handle ? `@${r.handle}` : r.account}
                  </label>
                  <select
                    id={`access-${room.id}-${r.account}`}
                    value={r.access ?? 'read'}
                    disabled={busy}
                    onChange={e => change(e.target.value === 'write' ? { addWriters: [r.account] } : { addReaders: [r.account] })}
                    className="h-7 shrink-0 rounded-md border border-white/10 bg-[#0B1222] px-1.5 text-xs text-slate-200 disabled:opacity-60"
                  >
                    <option value="read">Read</option>
                    <option value="write">Write</option>
                  </select>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => change({ removeReaders: [r.account] })}
                    className="shrink-0 font-semibold text-red-300 hover:underline disabled:opacity-60"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {readers.length < maxReaders && (
            <form
              onSubmit={e => {
                e.preventDefault();
                if (input.trim()) change(access === 'write' ? { addWriters: [input.trim()] } : { addReaders: [input.trim()] });
              }}
              className="flex flex-col gap-2 sm:flex-row"
            >
              <label htmlFor={`reader-${room.id}`} className="sr-only">
                CAFECA account to share with
              </label>
              <input
                id={`reader-${room.id}`}
                aria-label="CAFECA account to share with"
                value={input}
                onChange={e => setInput(e.target.value)}
                placeholder="0x account address or @handle"
                className="h-9 min-w-0 flex-1 rounded-lg border border-white/10 bg-slate-950 px-3 font-mono text-xs text-slate-100 placeholder:font-sans placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
              />
              <label className="sr-only" htmlFor={`new-access-${room.id}`}>
                Access for the new account
              </label>
              <select
                id={`new-access-${room.id}`}
                value={access}
                onChange={e => setAccess(e.target.value === 'write' ? 'write' : 'read')}
                className="h-9 rounded-lg border border-white/10 bg-slate-950 px-2 text-xs text-slate-200"
              >
                <option value="read">Read</option>
                <option value="write">Write</option>
              </select>
              <button type="submit" disabled={busy || !input.trim()} className="h-9 rounded-lg bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-60">
                {busy ? 'Saving…' : 'Share'}
              </button>
            </form>
          )}
          {error && (
            <p role="alert" className="text-xs text-red-300">
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function DeleteServiceRoomDialog({ room, onCancel, onDeleted }: { room: IServiceRoomSummary | null; onCancel: () => void; onDeleted: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!room) return null;
  const expected = room.id.slice(0, 4);
  const close = () => {
    setTyped('');
    setError('');
    onCancel();
  };
  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      await callService(`/${room.id}`, { method: 'DELETE' });
      setTyped('');
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the room');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={close} aria-hidden="true" />
      <div role="dialog" aria-modal="true" aria-labelledby="delete-room-title" className="relative z-10 flex w-full max-w-sm flex-col gap-4 rounded-3xl border border-white/10 bg-slate-900 p-6 shadow-2xl">
        <h3 id="delete-room-title" className="text-lg font-bold text-red-400">
          Delete this service room?
        </h3>
        <p className="text-sm leading-relaxed text-slate-400">
          {room.name} ({room.id}) and its {room.fileCount} {room.fileCount === 1 ? 'file' : 'files'} ({formatSize(room.usedBytes)}) will be deleted permanently. Services and accounts using it lose access right away. This cannot be undone.
        </p>
        <label className="flex flex-col gap-1.5 text-xs text-slate-300">
          <span>
            Type <span className="font-mono font-semibold text-slate-100">{expected}</span> (the first 4 characters of the ID) to confirm
          </span>
          <input
            aria-label="Confirm the room ID"
            value={typed}
            onChange={e => setTyped(e.target.value)}
            className="h-10 rounded-xl border border-white/10 bg-slate-950 px-3 font-mono text-sm text-slate-100 focus:border-red-400 focus:outline-none"
          />
        </label>
        {error && (
          <p role="alert" className="text-xs text-red-300">
            {error}
          </p>
        )}
        <div className="flex gap-3">
          <button type="button" onClick={close} className="flex-1 rounded-xl border border-white/10 px-4 py-2.5 text-xs font-bold text-slate-300 hover:bg-white/5">
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || typed.trim().toLowerCase() !== expected}
            onClick={confirm}
            className="flex-1 rounded-xl bg-red-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </div>
  );
}

function CreateServiceRoom({ onCreated, disabled }: { onCreated: (id: string) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const created = (await callService('', { method: 'POST', body: JSON.stringify({ name, id: id.trim() || undefined }) })) as { id: string };
      setName('');
      setId('');
      setOpen(false);
      onCreated(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the room');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="inline-flex h-9 items-center gap-1.5 self-start rounded-lg border border-white/15 px-3 text-xs font-semibold text-slate-200 hover:bg-white/5 disabled:opacity-50"
      >
        <PlusIcon className="h-3.5 w-3.5" />
        New service room
      </button>
    );
  }
  return (
    <form onSubmit={create} className="flex flex-col gap-2 rounded-xl border border-white/10 bg-slate-950 p-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          aria-label="Room label"
          value={name}
          onChange={e => setName(e.target.value)}
          maxLength={60}
          placeholder="Label, for example Backup service"
          className="h-9 min-w-0 flex-1 rounded-lg border border-white/10 bg-[#0B1222] px-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
        />
        <input
          aria-label="Room ID (optional)"
          value={id}
          onChange={e => setId(e.target.value.toLowerCase())}
          maxLength={16}
          placeholder="ID (16 hex, optional)"
          className="h-9 rounded-lg border border-white/10 bg-[#0B1222] px-3 font-mono text-xs text-slate-100 placeholder:font-sans placeholder:text-slate-500 focus:border-blue-500 focus:outline-none sm:w-48"
        />
      </div>
      <p className="text-[11px] text-slate-500">Leave the ID empty for a random one. The ID is also the S3 bucket name.</p>
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className="h-9 rounded-lg bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-60">
          {busy ? 'Creating…' : 'Create'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="h-9 rounded-lg px-3 text-xs font-semibold text-slate-300 hover:bg-white/5">
          Cancel
        </button>
      </div>
    </form>
  );
}

export default function UsagePage() {
  const { enabled: signInEnabled, user } = useAuth();
  const [load, setLoad] = useState<TLoad>({ state: 'loading' });
  const [deleting, setDeleting] = useState<IServiceRoomSummary | null>(null);
  const [notice, setNotice] = useState('');
  const origin = useSyncExternalStore(
    () => () => undefined,
    () => window.location.origin,
    () => ''
  );
  const account = user?.account ?? null;

  const refresh = useCallback(async () => setLoad(await fetchUsage()), []);

  // Info: (20261208 - Luphia) 登入或登出後重新讀取 (身分不同)
  useEffect(() => {
    let cancelled = false;
    fetchUsage().then(next => {
      if (!cancelled) setLoad(next);
    });
    return () => {
      cancelled = true;
    };
  }, [account]);

  const report = load.state === 'ready' ? load.report : null;
  const now = report?.serverTime ?? 0;

  return (
    <div className="min-h-dvh bg-slate-950 font-sans text-slate-100">
      <div className="mx-auto flex max-w-4xl flex-col gap-7 px-5 py-7 lg:px-9">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/" className="text-xl font-bold text-blue-400">
            Drop Here
          </Link>
          <AccountButton />
        </header>

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-[26px] font-bold">Usage</h1>
            <p className="mt-1 text-[13px] leading-5 text-slate-400">Your rooms, service storage and uploads on this server.</p>
          </div>
          <button
            type="button"
            onClick={refresh}
            className="h-9 rounded-lg border border-white/15 px-3 text-xs font-semibold text-slate-200 hover:bg-white/5"
          >
            Refresh
          </button>
        </div>

        {signInEnabled && !user && (
          <p className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
            You are not signed in, so this shows what this browser created. Sign in with CAFECA to see your account on every device and to use service rooms.
          </p>
        )}
        {notice && (
          <p role="status" className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-200">
            {notice}
          </p>
        )}

        {load.state === 'loading' && <p className="text-sm text-slate-400">Loading…</p>}
        {load.state === 'error' && <p className="text-sm text-amber-300">{load.message}</p>}

        {report && (
          <>
            <section aria-label="Overview" className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Storage used" value={formatSize(report.totals.usedBytes)} note="Rooms, service rooms and uploads" />
              <Stat label="Files" value={report.totals.fileCount.toLocaleString()} />
              <Stat label="Open rooms" value={String(report.totals.openRooms)} note={`${formatSize(report.rooms.usedBytes)} used`} />
              <Stat
                label="Service rooms"
                value={report.service.available ? `${report.service.count} / ${report.service.maxRooms}` : '—'}
                note={report.service.available ? `${formatSize(report.service.usedBytes)} used` : 'Sign in with CAFECA'}
              />
            </section>

            <section className="flex flex-col gap-3" aria-labelledby="rooms-title">
              <SectionTitle
                id="rooms-title"
                title={`Open rooms (${report.rooms.count})`}
                aside={report.rooms.count > 0 && <span className="text-xs text-slate-500">{formatSize(report.rooms.usedBytes)} in {report.rooms.fileCount} files</span>}
              />
              {report.rooms.count === 0 ? (
                <p className="text-sm text-slate-400">
                  No open rooms.{' '}
                  <Link href="/" className="text-blue-300 hover:underline">
                    Create one
                  </Link>
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {report.rooms.list.map(room => (
                    <RoomRow key={room.roomNumber} room={room} now={now} />
                  ))}
                </ul>
              )}
              <p className="text-[11px] text-slate-500">Each room has its own storage limit. Rooms and their files are deleted when they expire; extend a room from its settings to keep it longer.</p>
            </section>

            <section className="flex flex-col gap-3" aria-labelledby="service-title">
              <SectionTitle id="service-title" title="Service storage" />
              {!report.service.available ? (
                <p className="rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3 text-sm text-slate-400">
                  Service rooms give apps and services private storage that never expires, through S3 or MCP. Sign in with CAFECA to use them.
                </p>
              ) : (
                <div className="flex flex-col gap-4 rounded-2xl border border-white/10 bg-[#0B1222] p-5">
                  <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
                    <div className="flex flex-col gap-2">
                      <span className="text-sm font-semibold">Storage across all service rooms</span>
                      <Meter used={report.service.usedBytes} total={report.service.quotaBytes} label="Service storage used" />
                    </div>
                    <span className="text-xs text-slate-400">
                      {report.service.count} of {report.service.maxRooms} rooms · {report.service.fileCount} files
                    </span>
                  </div>
                  <p className="text-xs leading-5 text-slate-400">
                    Service rooms never expire and are not shown on the site. Use the room ID as the S3 bucket name at{' '}
                    <code className="rounded bg-slate-800 px-1 font-mono">{origin}/s3</code>, or the MCP tools, with an{' '}
                    <Link href="/keys" className="text-blue-300 hover:underline">
                      access key
                    </Link>{' '}
                    created while signed in.
                  </p>
                  <CreateServiceRoom
                    disabled={report.service.count >= report.service.maxRooms}
                    onCreated={id => {
                      setNotice(`Service room ${id} created.`);
                      refresh();
                    }}
                  />
                  {report.service.owned.length > 0 && (
                    <ul className="flex flex-col gap-2">
                      {report.service.owned.map(room => (
                        <ServiceRoomRow
                          key={room.id}
                          room={room}
                          transfer={report.traffic.serviceRooms[room.id] ?? { up: 0, down: 0 }}
                          maxReaders={report.service.maxReaders} onChanged={refresh} onDelete={setDeleting} />
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {report.service.shared.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-semibold text-slate-300">Shared with you</span>
                  <ul className="flex flex-col gap-2">
                    {report.service.shared.map(room => (
                      <li key={room.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3 text-xs text-slate-400">
                        <BoxIcon className="h-4 w-4 text-blue-300" />
                        <span className="text-sm font-semibold text-slate-100">{room.name}</span>
                        <span className="font-mono">{room.id}</span>
                        <span>
                          {room.fileCount} files · {formatSize(room.usedBytes)}
                        </span>
                        {room.ownerName && <span>from @{room.ownerName}</span>}
                        <Badge tone={room.access === 'write' ? 'amber' : 'slate'}>{room.access === 'write' ? 'Can write' : 'Read only'}</Badge>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[11px] text-slate-500">Shared rooms count against their owner&apos;s storage, not yours.</p>
                </div>
              )}
            </section>

            <section className="flex flex-col gap-3" aria-labelledby="traffic-title">
              <SectionTitle id="traffic-title" title={`Data transfer (last ${report.traffic.days} days)`} />
              <div className="flex flex-col gap-4 rounded-2xl border border-white/10 bg-[#0B1222] p-5">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-semibold text-slate-300">In your rooms</span>
                    <span className="text-lg font-bold tabular-nums">{formatSize(report.traffic.served.up + report.traffic.served.down)}</span>
                    <span className="text-xs text-slate-400 tabular-nums">{transferText(report.traffic.served)} · by everyone, including service rooms</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-semibold text-slate-300">By you</span>
                    <span className="text-lg font-bold tabular-nums">{formatSize(report.traffic.mine.up + report.traffic.mine.down)}</span>
                    <span className="text-xs text-slate-400 tabular-nums">{transferText(report.traffic.mine)} · on the site, S3 and MCP</span>
                  </div>
                </div>
                <TransferChart daily={report.traffic.daily} />
                <p className="text-[11px] leading-4 text-slate-500">
                  Downloads and uploads on the site count every stored piece, including the extra recovery pieces, so they are larger than the file sizes.
                </p>
              </div>
            </section>

            <section className="flex flex-col gap-3" aria-labelledby="uploads-title">
              <SectionTitle
                id="uploads-title"
                title={`Your uploads in other rooms (${report.uploads.rooms})`}
                aside={report.uploads.rooms > 0 && <span className="text-xs text-slate-500">{formatSize(report.uploads.usedBytes)} in {report.uploads.fileCount} files</span>}
              />
              {report.uploads.rooms === 0 ? (
                <p className="text-sm text-slate-400">You have no files in rooms you don&apos;t own.</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {report.uploads.list.map(u => (
                    <li key={u.roomNumber} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3 text-xs text-slate-400">
                      <UploadIcon className="h-4 w-4 text-slate-400" />
                      <Link href={`/room/${u.roomNumber}`} className="text-sm font-semibold text-slate-100 hover:text-blue-300">
                        {u.name}
                      </Link>
                      <span className="font-mono">#{u.roomNumber}</span>
                      <span>
                        {u.fileCount} {u.fileCount === 1 ? 'file' : 'files'} · {formatSize(u.usedBytes)}
                      </span>
                      <span className="ml-auto">{timeLeft(u.expiresAt, now)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="flex flex-col gap-3" aria-labelledby="keys-title">
              <SectionTitle id="keys-title" title="Access keys" />
              <Link href="/keys" className="flex items-center gap-3 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3 hover:bg-white/5">
                <KeyIcon className="h-4 w-4 text-amber-300" />
                <span className="flex-1 text-sm">
                  {report.keys.count} of {report.keys.max} keys in use
                </span>
                <span className="text-xs font-semibold text-blue-300">Manage</span>
              </Link>
            </section>

            {load.state === 'ready' && <p className="text-[11px] text-slate-500">Updated {new Date(load.at).toLocaleTimeString()}</p>}
          </>
        )}
      </div>

      <DeleteServiceRoomDialog
        room={deleting}
        onCancel={() => setDeleting(null)}
        onDeleted={() => {
          setNotice(`Service room ${deleting?.id ?? ''} deleted.`);
          setDeleting(null);
          refresh();
        }}
      />
    </div>
  );
}
