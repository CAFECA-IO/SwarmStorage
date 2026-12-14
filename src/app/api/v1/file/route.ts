
import { NextRequest } from 'next/server';
import { jsonOk, jsonFail } from '@/lib/response';
import { ApiCode } from '@/lib/status';
import { IPFS_API_URL } from '@/lib/server_env';
import { canManageFiles, canUpload, checkRoomAccess, clientIdFrom, isServiceRoom, memberHashFromRequest } from '@/lib/room_access';
import { hasContentAccess } from '@/lib/room_paid';
import { recordTraffic } from '@/lib/traffic';
import { IpfsBusyError, withIpfsAddSlot } from '@/lib/ipfs_limit';

// Info: (20261214 - Luphia) 排隊最多 30 秒 + 寫入最多 110 秒，要比前端等回應的 150 秒短，前端才看得到錯誤並重試
const IPFS_QUEUE_WAIT_MS = 30 * 1000;
const IPFS_TIMEOUT_MS = 110 * 1000;

// Info: (20251022 - Luphia) CORS 標頭
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS', // Info: (20251022 - Luphia) 允許 POST 和 OPTIONS
  'Access-Control-Allow-Headers': 'Content-Type, x-member-key, x-room-password', // Info: (20251022 - Luphia) 允許上傳時的 Content-Type 標頭
};

/**
 * Info: (20251022 - Luphia) 處理 OPTIONS 預檢請求
 */
export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

// Info: (20261208 - Luphia) 一個分片最大 4 MB；保留一點餘裕給 multipart 包裝
const MAX_SHARD_BYTES = 4 * 1024 * 1024 + 64 * 1024;

/**
 * Info: (20251022 - Luphia) 處理 POST /api/v1/file 請求
 * Info: (20261208 - Luphia) 必須帶 ?room=房號 (與成員身分、房間密碼)：
 * 能上傳的人 (上傳新檔) 或看得到內容的人 (修復時重新存入遺失的分片)；服務房間只限房主與授權寫入的帳戶。
 * 過去任何人都能把資料存進儲存節點
 */
export async function POST(request: NextRequest) {
  try {
    const memberHash = memberHashFromRequest(request.headers);
    const roomId = request.nextUrl.searchParams.get('room') ?? '';
    const access = await checkRoomAccess(roomId, request.headers.get('x-room-password'), memberHash, clientIdFrom(request.headers), { allowService: true });
    if (!access.ok) return jsonFail(access.code, access.message, { headers: corsHeaders });
    const allowed =
      !!memberHash &&
      (isServiceRoom(access.config)
        ? canManageFiles(access.config, memberHash)
        : canUpload(access.config, memberHash) || (await hasContentAccess(access.roomPath, access.config, memberHash)));
    if (!allowed) return jsonFail(ApiCode.FORBIDDEN, 'You cannot store files in this room', { headers: corsHeaders });
    const declared = Number(request.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_SHARD_BYTES) return jsonFail(ApiCode.VALIDATION_ERROR, 'A shard can be at most 4 MB', { status: 413, headers: corsHeaders });

    // Info: (20251022 - Luphia) 1. 從請求中解析 FormData
    const data = await request.formData();
    const file: File | null = data.get('file') as unknown as File;

    if (!file || typeof file === 'string') {
      return jsonFail(ApiCode.VALIDATION_ERROR, "No file provided", { headers: corsHeaders });
    }
    if (file.size > MAX_SHARD_BYTES) return jsonFail(ApiCode.VALIDATION_ERROR, 'A shard can be at most 4 MB', { status: 413, headers: corsHeaders });

    // Info: (20251022 - Luphia) 2. 建立一個新的 FormData 來轉發到 IPFS
    const ipfsFormData = new FormData();
    ipfsFormData.append('file', file, file.name);

    // Info: (20251022 - Luphia) 3. 將檔案發送到 IPFS 節點的 /api/v0/add
    // Info: (20261110 - Luphia) 儲存節點沒有回應時不要無限等待 (前端會重試)
    let ipfsResponse: Response;
    try {
      // Info: (20261214 - Luphia) 整台伺服器限制同時寫入數量；回應內容在額度內讀完，避免額度釋放後節點仍在處理
      ipfsResponse = await withIpfsAddSlot(async () => {
        const res = await fetch(`${IPFS_API_URL}/api/v0/add?pin=true`, {
          method: 'POST',
          body: ipfsFormData,
          signal: AbortSignal.timeout(IPFS_TIMEOUT_MS),
        });
        const body = await res.arrayBuffer();
        return new Response(body, { status: res.status, statusText: res.statusText });
      }, IPFS_QUEUE_WAIT_MS);
    } catch (err) {
      if (err instanceof IpfsBusyError) {
        console.warn('IPFS add queue full, asking the client to retry');
        return jsonFail(ApiCode.SERVER_ERROR, 'The storage node is busy, please retry', { status: 503, headers: { ...corsHeaders, 'Retry-After': '5' } });
      }
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      console.error('IPFS API unreachable:', err);
      return jsonFail(ApiCode.SERVER_ERROR, timedOut ? 'The storage node did not respond in time' : 'The storage node is unreachable', {
        status: timedOut ? 504 : 502,
        headers: corsHeaders,
      });
    }

    if (!ipfsResponse.ok) {
      const errorText = await ipfsResponse.text();
      console.error('IPFS API Error:', errorText);
      return jsonFail(ApiCode.SERVER_ERROR, 'The storage node could not store the file', { headers: corsHeaders });
    }

    // Info: (20251022 - Luphia) 4. 解析 IPFS 的回應
    const result = await ipfsResponse.json();
    recordTraffic({ memberHash, roomId, ownerHash: access.config.ownerHash ?? null, up: file.size });

    // Info: (20251022 - Luphia) 5. 在成功回應中加入 CORS 標頭
    return jsonOk({
      hash: result.Hash,
      name: result.Name,
      size: result.Size
    }, "OK", { headers: corsHeaders });

  } catch (error: unknown) {
    console.error('Upload API error:', error);
    return jsonFail(ApiCode.SERVER_ERROR, (error as Error).message || 'Internal Server Error', { headers: corsHeaders });
  }
}
