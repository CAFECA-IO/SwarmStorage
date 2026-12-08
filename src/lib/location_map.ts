import { promises as fs } from 'fs';
import path from 'path';
import sharp from 'sharp';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';
import { name as packageName, version as packageVersion } from '@/package';

/**
 * Info: (20261208 - Luphia)
 * 聊天的位置截圖：伺服器以地圖圖磚組成以位置為中心的地圖，標上位置與精確度範圍
 * - 圖磚：MAP_TILE_URL (預設 OpenStreetMap，{z}/{x}/{y})，設為 off 時不產生截圖 (訊息仍附座標)
 * - 圖磚快取於 DROPHERE_DATA_DIR/map-tiles 7 天 (OpenStreetMap 圖磚使用規範要求快取、帶識別的 User-Agent、標示來源)
 * - 地圖右下角標示來源 (MAP_TILE_ATTRIBUTION)
 * - 輸出 JPEG 640 × 400：聊天泡泡約 300 px 寬，等於 2 倍像素；用一般密度的圖磚，路名在泡泡裡仍看得清楚
 *   (2 倍密度的圖磚縮到泡泡大小時文字太小)
 */

const TILE_URL = (process.env.MAP_TILE_URL?.trim() || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png').replace(/\/+$/, '');
const ATTRIBUTION = process.env.MAP_TILE_ATTRIBUTION?.trim() || '© OpenStreetMap contributors';
const TILE_CACHE_DIR = path.join(DROPHERE_DATA_DIR, 'map-tiles');
const TILE_CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const TILE_SIZE = 256;
const TILE_TIMEOUT_MS = 8000;
const USER_AGENT = `${packageName}/${packageVersion} (DropHere room chat location preview)`;

export const MAP_WIDTH = 640;
export const MAP_HEIGHT = 400;
export const mapAttribution = () => ATTRIBUTION;
const MIN_ZOOM = 3;
const MAX_ZOOM = 17;

export const mapImagesEnabled = () => TILE_URL.toLowerCase() !== 'off';

export interface ILocationInput {
  lat: number;
  lng: number;
  // Info: (20261208 - Luphia) 精確度 (公尺，半徑)；未知時為 null
  accuracy: number | null;
}

// Info: (20261208 - Luphia) 驗證並正規化座標 (小數 6 位約 0.1 公尺)
export function parseLocation(value: unknown): ILocationInput | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const acc = raw.accuracy === undefined || raw.accuracy === null ? null : Number(raw.accuracy);
  if (acc !== null && (!Number.isFinite(acc) || acc < 0 || acc > 1_000_000)) return null;
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  return { lat: round(lat), lng: round(lng), accuracy: acc === null ? null : Math.round(acc) };
}

// Info: (20261208 - Luphia) Web Mercator：經緯度 → 全世界像素座標 (縮放 z、圖磚 256)
const MAX_LAT = 85.05112878;
const worldPixel = (lat: number, lng: number, z: number) => {
  const size = TILE_SIZE * 2 ** z;
  const rad = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return { x: ((lng + 180) / 360) * size, y: ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * size };
};
const metersPerPixel = (lat: number, z: number) => (156543.03392 * Math.cos((Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180)) / 2 ** z;

// Info: (20261208 - Luphia) 依精確度選縮放：精確度範圍約佔 1/4 畫面高；未知時用街道等級
export function zoomFor(lat: number, accuracy: number | null): number {
  if (!accuracy) return 16;
  const ideal = Math.log2((156543.03392 * Math.cos((lat * Math.PI) / 180) * (MAP_HEIGHT / 4)) / accuracy);
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.floor(ideal)));
}

async function fetchTile(z: number, x: number, y: number): Promise<Buffer | null> {
  const file = path.join(TILE_CACHE_DIR, String(z), String(x), `${y}.png`);
  try {
    const stat = await fs.stat(file);
    if (Date.now() - stat.mtimeMs < TILE_CACHE_MS) return await fs.readFile(file);
  } catch {
    // Info: (20261208 - Luphia) 尚未快取
  }
  const url = TILE_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TILE_TIMEOUT_MS) });
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes).catch(() => undefined);
    return bytes;
  } catch {
    return null;
  }
}

const escapeXml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] as string);

/**
 * Info: (20261208 - Luphia)
 * 產生位置截圖 (JPEG)；圖磚全部取不到時回傳 null (訊息仍附座標，聊天顯示不含地圖的位置卡片)
 */
export async function renderLocationMap(location: ILocationInput): Promise<{ bytes: Buffer; width: number; height: number; zoom: number } | null> {
  if (!mapImagesEnabled()) return null;
  const zoom = zoomFor(location.lat, location.accuracy);
  const z = zoom;
  const W = MAP_WIDTH;
  const H = MAP_HEIGHT;
  const center = worldPixel(location.lat, location.lng, z);
  const left = Math.round(center.x - W / 2);
  const top = Math.round(center.y - H / 2);
  const n = 2 ** z;
  const tx0 = Math.floor(left / TILE_SIZE);
  const ty0 = Math.floor(top / TILE_SIZE);
  const tx1 = Math.floor((left + W - 1) / TILE_SIZE);
  const ty1 = Math.floor((top + H - 1) / TILE_SIZE);

  const jobs: Promise<{ input: Buffer; left: number; top: number } | null>[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      if (ty < 0 || ty >= n) continue;
      const wrapped = ((tx % n) + n) % n;
      jobs.push(fetchTile(z, wrapped, ty).then(input => (input ? { input, left: tx * TILE_SIZE - left, top: ty * TILE_SIZE - top } : null)));
    }
  }
  const tiles = (await Promise.all(jobs)).filter((t): t is { input: Buffer; left: number; top: number } => !!t);
  if (tiles.length === 0) return null;

  // Info: (20261208 - Luphia) 圖磚可能超出畫面：先裁成畫面內的部分再合成
  const layers: sharp.OverlayOptions[] = [];
  for (const t of tiles) {
    const x0 = Math.max(0, t.left);
    const y0 = Math.max(0, t.top);
    const x1 = Math.min(W, t.left + TILE_SIZE);
    const y1 = Math.min(H, t.top + TILE_SIZE);
    if (x1 <= x0 || y1 <= y0) continue;
    try {
      const piece = await sharp(t.input).extract({ left: x0 - t.left, top: y0 - t.top, width: x1 - x0, height: y1 - y0 }).png().toBuffer();
      layers.push({ input: piece, left: x0, top: y0 });
    } catch {
      // Info: (20261208 - Luphia) 圖磚格式錯誤：略過
    }
  }
  if (layers.length === 0) return null;

  const cx = W / 2;
  const cy = H / 2;
  const radius = location.accuracy ? location.accuracy / metersPerPixel(location.lat, z) : 0;
  const ring = radius >= 14 ? `<circle cx="${cx}" cy="${cy}" r="${Math.min(radius, W)}" fill="rgba(37,99,235,0.14)" stroke="rgba(37,99,235,0.7)" stroke-width="2"/>` : '';
  // Info: (20261208 - Luphia) 標記：藍色圓點加白邊 (與手機地圖的目前位置相同)
  const attribution = escapeXml(ATTRIBUTION);
  // Info: (20261208 - Luphia) 標記在泡泡大小 (約一半) 時仍清楚；來源也另外以文字顯示在聊天泡泡
  const label = attribution.length * 7 + 14;
  const overlay = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${ring}` +
      `<circle cx="${cx}" cy="${cy}" r="17" fill="rgba(15,23,42,0.22)"/>` +
      `<circle cx="${cx}" cy="${cy}" r="13" fill="#ffffff"/>` +
      `<circle cx="${cx}" cy="${cy}" r="9" fill="#2563eb"/>` +
      `<rect x="${W - label}" y="${H - 20}" width="${label}" height="20" fill="rgba(255,255,255,0.85)"/>` +
      `<text x="${W - 7}" y="${H - 6}" font-family="sans-serif" font-size="12" fill="#334155" text-anchor="end">${attribution}</text></svg>`
  );
  const bytes = await sharp({ create: { width: W, height: H, channels: 3, background: '#e5e7eb' } })
    .composite([...layers, { input: overlay, left: 0, top: 0 }])
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
  return { bytes, width: MAP_WIDTH, height: MAP_HEIGHT, zoom };
}
