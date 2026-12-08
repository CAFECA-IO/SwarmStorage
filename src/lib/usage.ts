import { promises as fs } from 'fs';
import path from 'path';
import { ROOM_BASE_DIR, isRoomOwner, isValidRoomId, readRoomConfig, uploaderIdFor } from '@/lib/room_access';
import { listRoomFiles, roomDisplayName } from '@/lib/room_store';
import { capacityBytes, usedBytesOf } from '@/lib/room_paid';
import { onlineCount } from '@/lib/chat_hub';
import { MAX_ROOM_READERS, SERVICE_ROOM_MAX, listServiceRooms, serviceQuotaBytes, type IServiceRoomSummary } from '@/lib/service_rooms';
import { MAX_KEYS_PER_MEMBER, listAccessKeys } from '@/lib/access_keys';
import { trafficOf } from '@/lib/traffic';

export const TRAFFIC_DAYS = 30;
export interface ITransfer {
  up: number;
  down: number;
}

/**
 * Info: (20261208 - Luphia)
 * 用戶在平台上的用量 (Usage 頁)：
 * - 開啟中的房間 (自己建立、未到期)：檔案數、用量 / 容量、到期時間、方案、付費房
 * - 服務房間：帳戶合計用量 / 配額、房間數 / 上限、各房間明細、授權給自己讀取的房間
 * - 上傳到別人房間的檔案 (未到期的房間)
 * - 存取金鑰數量
 * - 最近 30 天傳輸量：自己傳的、自己的房間被傳的 (每日)，與各房間的合計
 */

// Info: (20261208 - Luphia) 用 interface 讓頁面與 API 共用
export interface IUsageRoom {
  roomNumber: string;
  name: string;
  fileCount: number;
  usedBytes: number;
  capacityBytes: number;
  createdAt: number | null;
  expiresAt: number | null;
  listed: boolean;
  hasPassword: boolean;
  paid: boolean;
  planUntil: number | null;
  online: number;
  transfer: ITransfer;
}

export interface IUsageUpload {
  roomNumber: string;
  name: string;
  fileCount: number;
  usedBytes: number;
  expiresAt: number | null;
}

export interface IUsageReport {
  signedIn: boolean;
  totals: {
    usedBytes: number;
    fileCount: number;
    openRooms: number;
    serviceRooms: number;
  };
  rooms: { count: number; usedBytes: number; fileCount: number; capacityBytes: number; list: IUsageRoom[] };
  service: {
    available: boolean;
    count: number;
    maxRooms: number;
    maxReaders: number;
    usedBytes: number;
    quotaBytes: number;
    fileCount: number;
    owned: IServiceRoomSummary[];
    shared: IServiceRoomSummary[];
  };
  uploads: { rooms: number; fileCount: number; usedBytes: number; list: IUsageUpload[] };
  keys: { count: number; max: number };
  traffic: {
    days: number;
    mine: ITransfer;
    served: ITransfer;
    daily: { day: string; mineUp: number; mineDown: number; servedUp: number; servedDown: number }[];
    serviceRooms: Record<string, ITransfer>;
  };
  serverTime: number;
}

export async function usageFor(memberHash: string, signedIn: boolean): Promise<IUsageReport> {
  const now = Date.now();
  let entries: string[] = [];
  try {
    entries = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    entries = [];
  }

  const rooms: IUsageRoom[] = [];
  const uploads: IUsageUpload[] = [];
  for (const roomId of entries) {
    if (!isValidRoomId(roomId)) continue;
    const roomPath = path.join(ROOM_BASE_DIR, roomId);
    const config = await readRoomConfig(roomPath);
    const expiresAt = config.expiration?.expiresAt ?? null;
    if (expiresAt !== null && now > expiresAt) continue;
    const files = await listRoomFiles(roomPath);
    if (isRoomOwner(config, memberHash)) {
      rooms.push({
        roomNumber: roomId,
        name: roomDisplayName(roomId, config),
        fileCount: files.length,
        usedBytes: usedBytesOf(files),
        capacityBytes: capacityBytes(config, now),
        createdAt: config.createdAt ?? null,
        expiresAt,
        listed: !!config.listed,
        hasPassword: !!config.passwordHash,
        paid: !!config.paid?.enabled,
        planUntil: config.plan && config.plan.until > now ? config.plan.until : null,
        online: onlineCount(roomId),
        transfer: { up: 0, down: 0 },
      });
      continue;
    }
    const myId = uploaderIdFor(roomId, memberHash);
    const mine = files.filter(f => f.uploaderId === myId);
    if (mine.length) {
      uploads.push({ roomNumber: roomId, name: roomDisplayName(roomId, config), fileCount: mine.length, usedBytes: usedBytesOf(mine), expiresAt });
    }
  }

  // Info: (20261208 - Luphia) 服務房間只有 CAFECA 帳戶能建立；未登入時仍可看到一般房間的用量
  const service = signedIn ? await listServiceRooms(memberHash) : { owned: [], shared: [] };
  const serviceUsed = service.owned.reduce((sum, r) => sum + r.usedBytes, 0);
  const serviceFiles = service.owned.reduce((sum, r) => sum + r.fileCount, 0);
  const roomsUsed = rooms.reduce((sum, r) => sum + r.usedBytes, 0);
  const roomsFiles = rooms.reduce((sum, r) => sum + r.fileCount, 0);
  const uploadsUsed = uploads.reduce((sum, r) => sum + r.usedBytes, 0);
  const uploadsFiles = uploads.reduce((sum, r) => sum + r.fileCount, 0);

  rooms.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));

  const mine = await trafficOf('members', [memberHash], TRAFFIC_DAYS);
  const served = await trafficOf('owners', [memberHash], TRAFFIC_DAYS);
  const perRoom = await trafficOf('rooms', [...rooms.map(r => r.roomNumber), ...service.owned.map(r => r.id)], TRAFFIC_DAYS);
  rooms.forEach(r => (r.transfer = perRoom.byKey[r.roomNumber] ?? { up: 0, down: 0 }));
  uploads.sort((a, b) => b.usedBytes - a.usedBytes);

  return {
    signedIn,
    totals: {
      usedBytes: roomsUsed + serviceUsed + uploadsUsed,
      fileCount: roomsFiles + serviceFiles + uploadsFiles,
      openRooms: rooms.length,
      serviceRooms: service.owned.length,
    },
    rooms: { count: rooms.length, usedBytes: roomsUsed, fileCount: roomsFiles, capacityBytes: rooms.reduce((sum, r) => sum + r.capacityBytes, 0), list: rooms },
    service: {
      available: signedIn,
      count: service.owned.length,
      maxRooms: SERVICE_ROOM_MAX,
      maxReaders: MAX_ROOM_READERS,
      usedBytes: serviceUsed,
      quotaBytes: serviceQuotaBytes(),
      fileCount: serviceFiles,
      owned: service.owned,
      shared: service.shared,
    },
    uploads: { rooms: uploads.length, fileCount: uploadsFiles, usedBytes: uploadsUsed, list: uploads },
    keys: { count: (await listAccessKeys(memberHash)).length, max: MAX_KEYS_PER_MEMBER },
    traffic: {
      days: TRAFFIC_DAYS,
      mine: mine.byKey[memberHash],
      served: served.byKey[memberHash],
      daily: mine.daily.map((d, i) => ({ day: d.day, mineUp: d.up, mineDown: d.down, servedUp: served.daily[i].up, servedDown: served.daily[i].down })),
      serviceRooms: Object.fromEntries(service.owned.map(r => [r.id, perRoom.byKey[r.id] ?? { up: 0, down: 0 }])),
    },
    serverTime: now,
  };
}
