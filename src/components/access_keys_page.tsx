import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import AccountButton from '@/components/account_button';
import ConfirmDialog from '@/components/confirm_dialog';
import { KeyIcon, TrashIcon } from '@/components/icons';
import { ApiCode } from '@/lib/status';
import { memberHeaders } from '@/lib/member';
import { useAuth } from '@/lib/use_auth';
import type { IAccessKeyCreated, IAccessKeyInfo } from '@/lib/access_keys';

/**
 * Info: (20261203 - Luphia)
 * API keys 頁：建立與撤銷存取金鑰 (S3 相容介面與 MCP 介面共用)
 * - 金鑰屬於目前的身分 (CAFECA 帳戶，未登入時為這個瀏覽器)，權限與網頁版相同
 * - Secret 只在建立時顯示一次，並附上 AWS CLI 與 MCP 的設定範例
 */

type TLoad = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; keys: IAccessKeyInfo[] };

function CopyField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Info: (20261203 - Luphia) 無法使用剪貼簿時使用者可自行選取
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-semibold tracking-[0.06em] text-slate-400 uppercase">{label}</span>
      <div className="flex items-stretch gap-2">
        <code className={`min-w-0 flex-1 rounded-lg border border-white/10 bg-slate-950 px-3 py-2 font-mono text-xs break-all ${secret ? 'text-amber-200' : 'text-slate-200'}`}>{value}</code>
        <button type="button" onClick={copy} className="shrink-0 rounded-lg border border-white/15 px-3 text-xs font-semibold text-slate-200 hover:bg-white/5">
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

function CodeBlock({ title, code }: { title: string; code: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold text-slate-300">{title}</span>
      <pre className="overflow-x-auto rounded-xl border border-white/10 bg-slate-950 p-3 font-mono text-[11px] leading-5 text-slate-300">{code}</pre>
    </div>
  );
}

async function fetchKeys(): Promise<TLoad> {
  try {
    const res = await fetch('/api/v1/me/access-keys', { headers: memberHeaders(), cache: 'no-store' });
    const data = await res.json();
    if (data.code !== ApiCode.OK) throw new Error(data.message || 'Could not load your keys');
    return { state: 'ready', keys: data.payload.keys };
  } catch (err) {
    return { state: 'error', message: err instanceof Error ? err.message : 'Could not load your keys' };
  }
}

export default function AccessKeysPage() {
  const { enabled: signInEnabled, user } = useAuth();
  const [load, setLoad] = useState<TLoad>({ state: 'loading' });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<IAccessKeyCreated | null>(null);
  const [revoking, setRevoking] = useState<IAccessKeyInfo | null>(null);
  // Info: (20261203 - Luphia) 網站網址只在瀏覽器取得 (伺服器端繪製時為空字串)
  const origin = useSyncExternalStore(
    () => () => undefined,
    () => window.location.origin,
    () => ''
  );

  const refresh = useCallback(async () => setLoad(await fetchKeys()), []);

  useEffect(() => {
    let cancelled = false;
    fetchKeys().then(next => {
      if (!cancelled) setLoad(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/v1/me/access-keys', {
        method: 'POST',
        headers: memberHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (data.code !== ApiCode.OK) throw new Error(data.message || 'Could not create the key');
      setCreated(data.payload);
      setName('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the key');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    const key = revoking;
    setRevoking(null);
    if (!key) return;
    try {
      const res = await fetch(`/api/v1/me/access-keys/${encodeURIComponent(key.accessKeyId)}`, { method: 'DELETE', headers: memberHeaders() });
      const data = await res.json();
      if (data.code !== ApiCode.OK) throw new Error(data.message || 'Could not revoke the key');
      if (created?.accessKeyId === key.accessKeyId) setCreated(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke the key');
    }
  };

  const s3Endpoint = `${origin}/s3`;
  const mcpUrl = `${origin}/api/v1/mcp`;

  return (
    <div className="min-h-dvh bg-slate-950 font-sans text-slate-100">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-5 py-7 lg:px-9">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <Link href="/" className="text-xl font-bold text-blue-400">
            Drop Here
          </Link>
          <AccountButton />
        </header>

        <div>
          <h1 className="text-[26px] font-bold">API keys</h1>
          <p className="mt-1 text-[13px] leading-5 text-slate-400">
            Use your rooms from S3 tools (AWS CLI, rclone, SDKs) and AI assistants (MCP). A key acts as you: it can do what you can do on this site.
          </p>
          {signInEnabled && !user && (
            <p className="mt-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
              You are not signed in, so keys belong to this browser. Sign in with CAFECA to keep them on every device.
            </p>
          )}
        </div>

        <section className="grid gap-3 rounded-2xl border border-white/10 bg-[#0B1222] p-5 sm:grid-cols-2" aria-label="Connection details">
          <CopyField label="S3 endpoint" value={s3Endpoint} />
          <CopyField label="MCP server" value={mcpUrl} />
          <p className="text-xs leading-5 text-slate-400 sm:col-span-2">
            Bucket = 6-digit room number (or a 16-character service room ID, see Usage), key = file path. Use path-style addressing and any region (for example us-east-1). Password-protected rooms need the
            <code className="mx-1 rounded bg-slate-800 px-1 font-mono">x-room-password</code>header unless you own them.
          </p>
        </section>

        <section className="flex flex-col gap-4 rounded-2xl border border-white/10 bg-[#0B1222] p-5" aria-labelledby="create-title">
          <h2 id="create-title" className="text-base font-semibold">
            Create a key
          </h2>
          <form onSubmit={create} className="flex flex-col gap-2 sm:flex-row">
            <label htmlFor="key-name" className="sr-only">
              Key name
            </label>
            <input
              id="key-name"
              aria-label="Key name"
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={60}
              placeholder="Name, for example Laptop backup"
              className="h-10 min-w-0 flex-1 rounded-xl border border-white/10 bg-slate-950 px-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <button type="submit" disabled={busy} className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-60">
              <KeyIcon className="h-4 w-4" />
              {busy ? 'Creating…' : 'Create key'}
            </button>
          </form>
          {error && (
            <p role="alert" className="text-xs text-red-300">
              {error}
            </p>
          )}

          {created && (
            <div className="flex flex-col gap-4 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4">
              <p className="text-sm font-semibold text-emerald-200">Copy the secret now. It will not be shown again.</p>
              <CopyField label="Access key ID" value={created.accessKeyId} />
              <CopyField label="Secret access key" value={created.secretAccessKey} secret />
              <CopyField label="MCP token" value={created.mcpToken} secret />
              <CodeBlock
                title="AWS CLI"
                code={`aws configure set aws_access_key_id ${created.accessKeyId} --profile drophere
aws configure set aws_secret_access_key ${created.secretAccessKey} --profile drophere
aws configure set region us-east-1 --profile drophere
aws --profile drophere --endpoint-url ${s3Endpoint} s3 ls`}
              />
              <CodeBlock
                title="MCP client (for example Claude Desktop or Cursor)"
                code={JSON.stringify({ mcpServers: { drophere: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${created.mcpToken}` } } } }, null, 2)}
              />
              <button type="button" onClick={() => setCreated(null)} className="self-start text-xs font-semibold text-slate-300 underline">
                I saved it, hide the secret
              </button>
            </div>
          )}
        </section>

        <section className="flex flex-col gap-3" aria-labelledby="keys-title">
          <h2 id="keys-title" className="text-[11px] font-semibold tracking-[0.08em] text-slate-400 uppercase">
            Your keys
          </h2>
          {load.state === 'loading' && <p className="text-sm text-slate-400">Loading…</p>}
          {load.state === 'error' && <p className="text-sm text-amber-300">{load.message}</p>}
          {load.state === 'ready' && load.keys.length === 0 && <p className="text-sm text-slate-400">No keys yet.</p>}
          {load.state === 'ready' &&
            load.keys.map(key => (
              <div key={key.accessKeyId} className="flex items-center gap-3 rounded-xl border border-white/10 bg-[#0B1222] px-4 py-3">
                <KeyIcon className="h-4 w-4 shrink-0 text-amber-300" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{key.name}</span>
                  <span className="block font-mono text-xs text-slate-400">
                    {key.accessKeyId} · created {new Date(key.createdAt).toLocaleDateString()}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setRevoking(key)}
                  aria-label={`Revoke ${key.name}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-red-500/30 px-3 text-xs font-semibold text-red-300 hover:bg-red-500/10"
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                  Revoke
                </button>
              </div>
            ))}
        </section>
      </div>

      <ConfirmDialog
        isOpen={!!revoking}
        title="Revoke this key?"
        description={`Tools using "${revoking?.name ?? ''}" stop working right away. This cannot be undone.`}
        confirmText="Revoke"
        onConfirm={revoke}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}
