import { promises as fs } from 'fs';
import path from 'path';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261208 - Luphia)
 * 傳輸量統計 (用量頁)：每天的上傳 / 下載位元組，三個角度
 * - members：請求者自己傳了多少 (網頁分片、S3、MCP)
 * - owners：房主的房間 (含服務房間) 被傳了多少 (包含授權帳戶、訪客)
 * - rooms：每個房間
 * 網頁上傳 / 下載以分片計 (含同位分片與補零，為實際傳輸量)；伺服器內部的複製不計
 * 先累積在記憶體 (掛在 globalThis，所有路由共用)，每 30 秒寫入 DROPHERE_DATA_DIR/traffic.json；保留 90 天
 */

const TRAFFIC_FILE = path.join(DROPHERE_DATA_DIR, 'traffic.json');
const FLUSH_MS = 30 * 1000;
export const TRAFFIC_KEEP_DAYS = 90;

type TDayCounts = Record<string, [number, number]>;
type TScope = 'members' | 'owners' | 'rooms';
interface ITrafficFile {
  members: Record<string, TDayCounts>;
  owners: Record<string, TDayCounts>;
  rooms: Record<string, TDayCounts>;
}

interface ITrafficState {
  pending: ITrafficFile;
  timer: ReturnType<typeof setTimeout> | null;
  writing: Promise<unknown>;
}

const empty = (): ITrafficFile => ({ members: {}, owners: {}, rooms: {} });
const globalForTraffic = globalThis as unknown as { dropHereTraffic?: ITrafficState };
const state = (globalForTraffic.dropHereTraffic ??= { pending: empty(), timer: null, writing: Promise.resolve() });

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function add(target: ITrafficFile, scope: TScope, key: string, day: string, up: number, down: number) {
  const days = (target[scope][key] ??= {});
  const counts = (days[day] ??= [0, 0]);
  counts[0] += up;
  counts[1] += down;
}

export function recordTraffic(entry: { memberHash: string | null; roomId: string | null; ownerHash: string | null; up?: number; down?: number }) {
  const up = Math.max(0, Math.round(entry.up ?? 0));
  const down = Math.max(0, Math.round(entry.down ?? 0));
  if (!up && !down) return;
  const day = dayOf(Date.now());
  if (entry.memberHash) add(state.pending, 'members', entry.memberHash, day, up, down);
  if (entry.ownerHash) add(state.pending, 'owners', entry.ownerHash, day, up, down);
  if (entry.roomId) add(state.pending, 'rooms', entry.roomId, day, up, down);
  if (!state.timer) {
    state.timer = setTimeout(() => {
      state.timer = null;
      flushTraffic().catch(err => console.warn('[Traffic] Flush failed:', err instanceof Error ? err.message : err));
    }, FLUSH_MS);
    state.timer.unref?.();
  }
}

async function readFile(): Promise<ITrafficFile> {
  try {
    const parsed = JSON.parse(await fs.readFile(TRAFFIC_FILE, 'utf-8'));
    return { members: parsed.members ?? {}, owners: parsed.owners ?? {}, rooms: parsed.rooms ?? {} };
  } catch {
    return empty();
  }
}

export function flushTraffic(): Promise<void> {
  const task = async () => {
    const pending = state.pending;
    state.pending = empty();
    const hasPending = (['members', 'owners', 'rooms'] as TScope[]).some(s => Object.keys(pending[s]).length > 0);
    if (!hasPending) return;
    const stored = await readFile();
    const oldest = dayOf(Date.now() - TRAFFIC_KEEP_DAYS * 24 * 60 * 60 * 1000);
    for (const scope of ['members', 'owners', 'rooms'] as TScope[]) {
      for (const [key, days] of Object.entries(pending[scope])) for (const [day, [up, down]] of Object.entries(days)) add(stored, scope, key, day, up, down);
      for (const [key, days] of Object.entries(stored[scope])) {
        for (const day of Object.keys(days)) if (day < oldest) delete days[day];
        if (Object.keys(days).length === 0) delete stored[scope][key];
      }
    }
    await fs.mkdir(path.dirname(TRAFFIC_FILE), { recursive: true });
    const tmp = `${TRAFFIC_FILE}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(stored));
    await fs.rename(tmp, TRAFFIC_FILE);
  };
  const next = state.writing.then(task, task);
  state.writing = next.catch(() => undefined);
  return next;
}

// Info: (20261208 - Luphia) 刪除帳戶：移除這個身分的傳輸量 (members / owners)；房間的統計保留
export function forgetTraffic(memberHash: string): Promise<void> {
  delete state.pending.members[memberHash];
  delete state.pending.owners[memberHash];
  const task = async () => {
    const stored = await readFile();
    if (!stored.members[memberHash] && !stored.owners[memberHash]) return;
    delete stored.members[memberHash];
    delete stored.owners[memberHash];
    const tmp = `${TRAFFIC_FILE}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(stored));
    await fs.rename(tmp, TRAFFIC_FILE);
  };
  const next = state.writing.then(task, task);
  state.writing = next.catch(() => undefined);
  return next;
}

export interface ITrafficDay {
  day: string;
  up: number;
  down: number;
}

/**
 * Info: (20261208 - Luphia) 最近 days 天的每日統計 (含今天、尚未寫入的部分)
 */
export async function trafficOf(scope: TScope, keys: string[], days: number): Promise<{ daily: ITrafficDay[]; byKey: Record<string, { up: number; down: number }> }> {
  await flushTraffic();
  const stored = await readFile();
  const now = Date.now();
  const list = Array.from({ length: days }, (_, i) => dayOf(now - (days - 1 - i) * 24 * 60 * 60 * 1000));
  const daily = list.map(day => ({ day, up: 0, down: 0 }));
  const byKey: Record<string, { up: number; down: number }> = {};
  for (const key of keys) {
    const sum = { up: 0, down: 0 };
    const counts = stored[scope][key] ?? {};
    list.forEach((day, i) => {
      const [up, down] = counts[day] ?? [0, 0];
      daily[i].up += up;
      daily[i].down += down;
      sum.up += up;
      sum.down += down;
    });
    byKey[key] = sum;
  }
  return { daily, byKey };
}

// Info: (20261208 - Luphia) 計算串流實際送出的位元組 (下載中斷時只算已送出的部分)
export function countedStream(stream: ReadableStream<Uint8Array>, onDone: (bytes: number) => void): ReadableStream<Uint8Array> {
  let bytes = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onDone(bytes);
  };
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done: end } = await reader.read();
        if (end) {
          finish();
          controller.close();
          return;
        }
        bytes += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}
