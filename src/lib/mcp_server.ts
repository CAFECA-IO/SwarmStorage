import type { NextRequest } from 'next/server';
import { name as packageName, version as packageVersion } from '@/package';
import { resolveAccessKey, resolveBearerToken, type IAccessKeyRecord } from '@/lib/access_keys';
import { createRoom, getRoomSettings, isValidFilename, listRooms, RETENTION_MINUTES } from '@/lib/room_store';
import { canManageFiles, clientIdFrom, isServiceRoom, isServiceRoomId, isValidRoomId } from '@/lib/room_access';
import { createServiceRoom, deleteServiceRoom, getOwnedServiceRoom, listServiceRooms, serviceQuotaBytes, serviceUsedBytes, updateServiceRoom } from '@/lib/service_rooms';
import { isAccountMember } from '@/lib/accounts';
import { recordTraffic } from '@/lib/traffic';
import { capacityBytes, usedBytesOf } from '@/lib/room_paid';
import {
  bytesIterable,
  checkWrite,
  deleteObject,
  headObject,
  listObjects,
  objectInfoOf,
  openRoom,
  putObject,
  readDenied,
  readObjectBytes,
  type IRoomContext,
} from '@/lib/room_objects';
import { MAX_PRESIGN_SECONDS, presignUrl, uriEncode } from '@/lib/s3_sigv4';

/**
 * Info: (20261203 - Luphia)
 * MCP 介面 (Model Context Protocol，Streamable HTTP，無狀態)：POST /api/v1/mcp
 * - 驗證：Authorization: Bearer <Access Key ID>.<Secret> (網站的 API keys 頁面建立，與 S3 金鑰相同)；
 *   未帶 token 視為匿名，只能讀取公開、無密碼的房間
 * - 工具：list_rooms、create_room、get_room、list_files、read_file、write_file、delete_file、get_file_url
 * Info: (20261208 - Luphia) 服務房間：create_service_room、share_room、delete_room (只限 CAFECA 帳戶的金鑰)
 * - 大檔案以 get_file_url 取得 S3 預先簽章網址直接上傳或下載，不經過 MCP 訊息
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const READ_LIMIT = 10 * 1024 * 1024;
const IMAGE_LIMIT = 5 * 1024 * 1024;
const WRITE_LIMIT = 25 * 1024 * 1024;
const MAX_LIST = 2000;

interface IJsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface IToolContext {
  key: IAccessKeyRecord | null;
  origin: string;
  client: string | null;
}

type TContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; text?: string; blob?: string } };

interface IToolResult {
  content: TContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

class ToolError extends Error {}

const roomProp = { type: 'string', pattern: '^(\\d{6}|[0-9a-f]{16})$', description: '6-digit room number, or 16-character service room ID' };
const serviceRoomProp = { type: 'string', pattern: '^[0-9a-f]{16}$', description: '16-character service room ID' };
const accountsProp = { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'CAFECA accounts: 0x account addresses, or @handles of people who have signed in to DropHere' };
const passwordProp = { type: 'string', description: 'Room password, if the room has one and you are not its owner' };
const pathProp = { type: 'string', description: 'File path inside the room, folders separated by / (for example docs/report.md)' };

export const TOOLS = [
  {
    name: 'list_rooms',
    title: 'List rooms',
    description: 'List the rooms you own and the public rooms on this DropHere server, plus your service rooms and service rooms shared with you.',
    inputSchema: { type: 'object', properties: { mine: { type: 'boolean', description: 'Only rooms you own' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_room',
    title: 'Create a room',
    description: 'Create a new room (the room number is also its S3 bucket name). Needs an access key.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Room name (up to 60 characters)' },
        minutes: { type: 'integer', enum: RETENTION_MINUTES, description: 'How long the room is kept: 10, 60, 1440 (1 day) or 10080 (7 days). Default 1440' },
        listed: { type: 'boolean', description: 'Show the room on the public room list. Default false' },
        uploadPolicy: { type: 'string', enum: ['owner', 'everyone'], description: 'Who can upload. Default owner' },
        allowDownload: { type: 'boolean', description: 'Allow others to download new files. Default true' },
        password: { type: 'string', minLength: 6, maxLength: 128, description: 'Optional room password (6 to 128 characters)' },
      },
    },
  },
  {
    name: 'create_service_room',
    title: 'Create a service room',
    description:
      'Create a service room for an external service: no expiry, not shown on the website, only you can write and only accounts you share it with can read. ' +
      'Storage counts against your account quota for all service rooms. Needs an access key of a CAFECA account.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[0-9a-f]{16}$', description: 'Room ID (16 hexadecimal characters, also the S3 bucket name). Random when omitted' },
        name: { type: 'string', description: 'Label for the room (up to 60 characters)' },
      },
    },
  },
  {
    name: 'share_room',
    title: 'Share a service room',
    description:
      'Let other CAFECA accounts use one of your service rooms with their own access keys, or stop sharing. ' +
      'access "read" lets them list and download; "write" also lets them upload, overwrite and delete files (not delete the room or change sharing). ' +
      'Adding an account that is already shared changes its access. Returns the current list.',
    inputSchema: {
      type: 'object',
      properties: {
        room: serviceRoomProp,
        add: accountsProp,
        access: { type: 'string', enum: ['read', 'write'], description: 'Access for the accounts in add. Default read' },
        remove: accountsProp,
      },
      required: ['room'],
    },
  },
  {
    name: 'delete_room',
    title: 'Delete a service room',
    description: 'Permanently delete one of your service rooms and every file in it. This cannot be undone. Rooms with 6-digit numbers cannot be deleted; they expire.',
    inputSchema: { type: 'object', properties: { room: serviceRoomProp }, required: ['room'] },
    annotations: { destructiveHint: true },
  },
  {
    name: 'get_room',
    title: 'Get room details',
    description: 'Room settings, expiry, storage used and capacity.',
    inputSchema: { type: 'object', properties: { room: roomProp, password: passwordProp }, required: ['room'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_files',
    title: 'List files',
    description: 'List the files in a room, optionally under a folder prefix.',
    inputSchema: {
      type: 'object',
      properties: { room: roomProp, prefix: { type: 'string', description: 'Only paths starting with this prefix (for example docs/)' }, password: passwordProp },
      required: ['room'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_file',
    title: 'Read a file',
    description: `Read a file. Text is returned as text, images as images, other files as base64 (up to ${READ_LIMIT / 1024 / 1024} MB; use get_file_url for larger files).`,
    inputSchema: { type: 'object', properties: { room: roomProp, path: pathProp, password: passwordProp }, required: ['room', 'path'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_file',
    title: 'Write a file',
    description: `Create or replace a file (up to ${WRITE_LIMIT / 1024 / 1024} MB; use get_file_url with method PUT for larger files). Needs an access key.`,
    inputSchema: {
      type: 'object',
      properties: {
        room: roomProp,
        path: pathProp,
        content: { type: 'string', description: 'File content' },
        encoding: { type: 'string', enum: ['utf-8', 'base64'], description: 'How content is encoded. Default utf-8' },
        contentType: { type: 'string', description: 'MIME type. Guessed from the file name when omitted' },
        password: passwordProp,
      },
      required: ['room', 'path', 'content'],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'delete_file',
    title: 'Delete a file',
    description: 'Delete a file (only its uploader or the room owner). It can be restored on the website for 10 seconds.',
    inputSchema: { type: 'object', properties: { room: roomProp, path: pathProp, password: passwordProp }, required: ['room', 'path'] },
    annotations: { destructiveHint: true },
  },
  {
    name: 'get_file_url',
    title: 'Get a download or upload URL',
    description: 'A presigned S3 URL to download (GET) or upload (PUT) a file directly, for files of any size.',
    inputSchema: {
      type: 'object',
      properties: {
        room: roomProp,
        path: pathProp,
        method: { type: 'string', enum: ['GET', 'PUT'], description: 'GET to download, PUT to upload. Default GET' },
        expiresInSeconds: { type: 'integer', minimum: 1, maximum: MAX_PRESIGN_SECONDS, description: 'Default 3600' },
        password: passwordProp,
      },
      required: ['room', 'path'],
    },
    annotations: { readOnlyHint: true },
  },
] as const;

const str = (value: unknown, field: string, required = true): string => {
  if (typeof value === 'string') return value;
  if (!required && (value === undefined || value === null)) return '';
  throw new ToolError(`${field} must be a string`);
};

const roomArg = (args: Record<string, unknown>) => {
  const room = str(args.room, 'room');
  if (!isValidRoomId(room) && !isServiceRoomId(room)) throw new ToolError('room must be a 6-digit room number or a 16-character service room ID');
  return room;
};

const pathArg = (args: Record<string, unknown>) => {
  const path = str(args.path, 'path').replace(/^\/+/, '');
  if (!isValidFilename(path)) throw new ToolError('Invalid path: use folders separated by /, no empty segments, no leading dot');
  return path;
};

const passwordArg = (args: Record<string, unknown>) => (typeof args.password === 'string' && args.password ? args.password : null);

async function room(ctx: IToolContext, args: Record<string, unknown>): Promise<IRoomContext> {
  const opened = await openRoom(roomArg(args), ctx.key?.memberHash ?? null, passwordArg(args), ctx.key?.handle ?? null, ctx.client);
  if (!opened.ok) throw new ToolError(opened.message);
  return opened.ctx;
}

const requireKey = (ctx: IToolContext): IAccessKeyRecord => {
  if (!ctx.key) throw new ToolError('This tool needs an access key. Create one on the API keys page and send it as "Authorization: Bearer <token>".');
  return ctx.key;
};

const requireAccountKey = async (ctx: IToolContext): Promise<IAccessKeyRecord> => {
  const key = requireKey(ctx);
  if (!(await isAccountMember(key.memberHash))) {
    throw new ToolError('Service rooms need an access key of a CAFECA account. Sign in with CAFECA on the website, then create a key on the API keys page.');
  }
  return key;
};

const serviceRoomArg = (args: Record<string, unknown>) => {
  const room = str(args.room, 'room');
  if (!isServiceRoomId(room)) throw new ToolError('room must be a 16-character service room ID');
  return room;
};

const s3Endpoint = (ctx: IToolContext) => (process.env.S3_PUBLIC_ENDPOINT?.trim().replace(/\/+$/, '') || `${ctx.origin}/s3`);
const iso = (ms: number | null | undefined) => (typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : null);

const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|x-sh|sql|graphql|ld\+json)|image\/svg\+xml)/;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;

function asText(bytes: Uint8Array, mimeType: string): string | null {
  if (!TEXT_TYPES.test(mimeType) && bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const result = (data: Record<string, unknown>, extra: TContent[] = []): IToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }, ...extra],
  structuredContent: data,
});

async function runTool(name: string, args: Record<string, unknown>, ctx: IToolContext): Promise<IToolResult> {
  const memberHash = ctx.key?.memberHash ?? null;
  switch (name) {
    case 'list_rooms': {
      const rooms = (await listRooms(memberHash, [])).filter(r => !args.mine || r.isOwner);
      const service = await listServiceRooms(memberHash);
      const serviceRooms = [...service.owned, ...(args.mine ? [] : service.shared)].map(r => ({
        room: r.id,
        name: r.name,
        service: true,
        owner: r.owner,
        sharedBy: r.owner ? null : r.ownerName,
        access: r.access,
        fileCount: r.fileCount,
        totalBytes: r.usedBytes,
        expiresAt: null,
        s3: `${s3Endpoint(ctx)}/${r.id}`,
      }));
      return result({
        serviceRooms,
        rooms: rooms.map(r => ({
          room: r.roomNumber,
          name: r.name,
          owner: r.isOwner,
          listed: r.listed,
          hasPassword: r.hasPassword,
          uploadPolicy: r.uploadPolicy,
          fileCount: r.fileCount,
          totalBytes: r.totalSize,
          expiresAt: iso(r.expiresAt),
          url: `${ctx.origin}/room/${r.roomNumber}`,
        })),
      });
    }
    case 'create_room': {
      const key = requireKey(ctx);
      const created = await createRoom({
        name: args.name,
        listed: args.listed === true,
        uploadPolicy: args.uploadPolicy === 'everyone' ? 'everyone' : 'owner',
        allowDownload: args.allowDownload !== false,
        password: typeof args.password === 'string' && args.password ? args.password : undefined,
        minutes: args.minutes ?? 1440,
        ownerHash: key.memberHash,
      });
      if ('error' in created) throw new ToolError(created.error);
      return result({ room: created.roomNumber, bucket: created.roomNumber, url: `${ctx.origin}/room/${created.roomNumber}`, s3: `${s3Endpoint(ctx)}/${created.roomNumber}` });
    }
    case 'create_service_room': {
      const key = await requireAccountKey(ctx);
      const created = await createServiceRoom({ ownerHash: key.memberHash, ownerName: key.handle, name: args.name, id: args.id });
      if ('error' in created) throw new ToolError(created.error);
      return result({ room: created.id, bucket: created.id, s3: `${s3Endpoint(ctx)}/${created.id}`, expiresAt: null });
    }
    case 'share_room': {
      const key = await requireAccountKey(ctx);
      const write = args.access === 'write';
      const updated = await updateServiceRoom(serviceRoomArg(args), key.memberHash, {
        addReaders: write ? undefined : args.add,
        addWriters: write ? args.add : undefined,
        removeReaders: args.remove,
      });
      if ('error' in updated) throw new ToolError(updated.error);
      return result({ room: updated.id, readers: (updated.readers ?? []).map(r => ({ account: r.account, handle: r.handle, access: r.access ?? 'read', addedAt: iso(r.addedAt) })) });
    }
    case 'delete_room': {
      const key = requireKey(ctx);
      const id = serviceRoomArg(args);
      const deleted = await deleteServiceRoom(id, key.memberHash);
      if ('error' in deleted) throw new ToolError(deleted.error);
      return result({ room: id, deleted: true, files: deleted.files });
    }
    case 'get_room': {
      const r = await room(ctx, args);
      if (isServiceRoom(r.config)) {
        const files = await listObjects(r);
        const mine = r.isOwner && memberHash ? await getOwnedServiceRoom(r.roomId, memberHash) : null;
        const account = r.isOwner ? await serviceUsedBytes(r.config.ownerHash ?? '') : null;
        return result({
          room: r.roomId,
          name: r.config.name?.trim() || r.roomId,
          service: true,
          owner: r.isOwner,
          sharedBy: r.isOwner ? null : (r.config.ownerName ?? null),
          canUpload: canManageFiles(r.config, memberHash),
          expiresAt: null,
          fileCount: files.length,
          usedBytes: usedBytesOf(files),
          accountUsedBytes: account?.usedBytes ?? null,
          accountQuotaBytes: r.isOwner ? serviceQuotaBytes() : null,
          readers: mine ? (mine.readers ?? []).map(x => ({ account: x.account, handle: x.handle, access: x.access ?? 'read', addedAt: iso(x.addedAt) })) : null,
          s3: `${s3Endpoint(ctx)}/${r.roomId}`,
        });
      }
      const settings = getRoomSettings(r.roomId, r.config, memberHash);
      const files = await listObjects(r);
      return result({
        room: r.roomId,
        name: settings.name,
        owner: settings.isOwner,
        listed: settings.listed,
        hasPassword: settings.hasPassword,
        uploadPolicy: settings.uploadPolicy,
        canUpload: settings.canUpload && !!memberHash,
        allowDownload: settings.allowDownload,
        paid: !!r.config.paid?.enabled,
        unlocked: r.contentAccess,
        expiresAt: iso(settings.expiresAt),
        fileCount: files.length,
        usedBytes: usedBytesOf(files),
        capacityBytes: capacityBytes(r.config),
        url: `${ctx.origin}/room/${r.roomId}`,
        s3: `${s3Endpoint(ctx)}/${r.roomId}`,
      });
    }
    case 'list_files': {
      const r = await room(ctx, args);
      const prefix = str(args.prefix, 'prefix', false);
      const files = (await listObjects(r)).filter(f => f.filename.startsWith(prefix)).sort((a, b) => (a.filename < b.filename ? -1 : 1));
      return result({
        room: r.roomId,
        truncated: files.length > MAX_LIST,
        files: files.slice(0, MAX_LIST).map(f => {
          const info = objectInfoOf(f);
          return {
            path: info.key,
            size: info.size,
            contentType: info.contentType,
            lastModified: iso(info.lastModified),
            allowDownload: f.allowDownload !== false,
            uploader: typeof f.uploaderName === 'string' ? f.uploaderName : null,
            locked: info.locked,
          };
        }),
      });
    }
    case 'read_file': {
      const r = await room(ctx, args);
      const path = pathArg(args);
      const head = await headObject(r, path);
      if (!head.ok) throw new ToolError(head.message);
      const meta = head.meta;
      const denied = readDenied(r, meta);
      if (denied) throw new ToolError(denied);
      const info = objectInfoOf(meta);
      if (info.size > READ_LIMIT) {
        throw new ToolError(`The file is ${info.size} bytes; read_file returns up to ${READ_LIMIT} bytes. Use get_file_url to download it.`);
      }
      const bytes = await readObjectBytes(meta);
      recordTraffic({ memberHash, roomId: r.roomId, ownerHash: r.config.ownerHash ?? null, down: bytes.length });
      const summary = { room: r.roomId, path, size: info.size, contentType: info.contentType, lastModified: iso(info.lastModified) };
      const uri = `${s3Endpoint(ctx)}/${r.roomId}/${uriEncode(path, true)}`;
      const text = asText(bytes, info.contentType);
      if (text !== null) return { content: [{ type: 'text', text }], structuredContent: { ...summary, encoding: 'utf-8', content: text } };
      const base64 = Buffer.from(bytes).toString('base64');
      if (IMAGE_TYPES.test(info.contentType) && info.size <= IMAGE_LIMIT) {
        return { content: [{ type: 'image', data: base64, mimeType: info.contentType }, { type: 'text', text: JSON.stringify(summary) }] };
      }
      return { content: [{ type: 'resource', resource: { uri, mimeType: info.contentType, blob: base64 } }, { type: 'text', text: JSON.stringify(summary) }] };
    }
    case 'write_file': {
      requireKey(ctx);
      const r = await room(ctx, args);
      const path = pathArg(args);
      const content = str(args.content, 'content');
      const encoding = args.encoding === 'base64' ? 'base64' : 'utf-8';
      if (encoding === 'base64' && !/^[A-Za-z0-9+/=\s_-]*$/.test(content)) throw new ToolError('content is not valid base64');
      const bytes = encoding === 'base64' ? new Uint8Array(Buffer.from(content, 'base64')) : new TextEncoder().encode(content);
      if (bytes.length > WRITE_LIMIT) throw new ToolError(`write_file accepts up to ${WRITE_LIMIT} bytes. Use get_file_url with method PUT for larger files.`);
      const written = await putObject(r, path, bytes.length, bytesIterable(bytes), { contentType: typeof args.contentType === 'string' ? args.contentType : null });
      if (!written.ok) throw new ToolError(written.message);
      recordTraffic({ memberHash, roomId: r.roomId, ownerHash: r.config.ownerHash ?? null, up: bytes.length });
      const info = objectInfoOf(written.meta);
      return result({ room: r.roomId, path, size: info.size, contentType: info.contentType, etag: info.etag });
    }
    case 'delete_file': {
      requireKey(ctx);
      const r = await room(ctx, args);
      const path = pathArg(args);
      const deleted = await deleteObject(r, path);
      if (!deleted.ok) throw new ToolError(deleted.message);
      if (!deleted.deleted) throw new ToolError('File not found');
      return result({ room: r.roomId, path, deleted: true, undoSeconds: 10 });
    }
    case 'get_file_url': {
      const r = await room(ctx, args);
      const path = pathArg(args);
      const method = args.method === 'PUT' ? 'PUT' : 'GET';
      const expiresIn = Math.min(MAX_PRESIGN_SECONDS, Math.max(1, Number(args.expiresInSeconds) || 3600));
      if (method === 'GET') {
        const head = await headObject(r, path);
        if (!head.ok) throw new ToolError(head.message);
        const denied = readDenied(r, head.meta);
        if (denied) throw new ToolError(denied);
      } else {
        const check = await checkWrite(r, path, 0);
        if (!check.ok) throw new ToolError(check.message);
      }
      const objectPath = `/${r.roomId}/${path}`;
      const endpoint = s3Endpoint(ctx);
      if (!ctx.key) {
        return result({ method, url: `${endpoint}${uriEncode(objectPath, true)}`, expiresAt: null });
      }
      const resolved = await resolveAccessKey(ctx.key.accessKeyId);
      if (!resolved) throw new ToolError('The access key was revoked');
      const password = passwordArg(args);
      const url = presignUrl({
        method,
        endpoint,
        objectPath,
        accessKeyId: ctx.key.accessKeyId,
        secret: resolved.secret,
        expiresIn,
        extraQuery: password && !r.isOwner ? [['x-room-password', password]] : [],
      });
      return result({ method, url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), note: method === 'PUT' ? 'Upload with: curl -T <file> "<url>"' : undefined });
    }
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}

const rpcError = (id: IJsonRpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id: IJsonRpcMessage['id'], value: unknown) => ({ jsonrpc: '2.0', id, result: value });

const INSTRUCTIONS =
  'DropHere stores files in rooms. A room is identified by its 6-digit room number, which is also its S3 bucket name. ' +
  'Use list_rooms or create_room to find a room, list_files and read_file to read, write_file and delete_file to change files, ' +
  'and get_file_url for large files. Rooms expire; get_room shows when. ' +
  'For storage used by a service or app, create_service_room makes a room with a 16-character ID that never expires and is private to your account; ' +
  'share it with other accounts for reading or writing with share_room and remove it with delete_room.';

async function handleMessage(message: IJsonRpcMessage, ctx: IToolContext): Promise<object | null> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return message && 'id' in message ? rpcError(message.id, -32600, 'Invalid Request') : null;
  }
  const isRequest = message.id !== undefined && message.id !== null;
  if (!isRequest) return null;
  const params = message.params ?? {};
  switch (message.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return rpcResult(message.id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: packageName, title: 'DropHere', version: packageVersion },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(message.id, {});
    case 'tools/list':
      return rpcResult(message.id, { tools: TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      if (!TOOLS.some(t => t.name === name)) return rpcError(message.id, -32602, `Unknown tool: ${name}`);
      const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
      try {
        return rpcResult(message.id, await runTool(name, args, ctx));
      } catch (err) {
        if (!(err instanceof ToolError)) console.error(`[MCP] ${name} failed:`, err instanceof Error ? err.message : err);
        const text = err instanceof ToolError ? err.message : 'The tool failed. Please try again.';
        return rpcResult(message.id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return rpcError(message.id, -32601, `Method not found: ${message.method}`);
  }
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });

export function publicOrigin(request: NextRequest): string {
  const configured = (process.env.PUBLIC_ORIGIN ?? '').split(',')[0]?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0].trim();
  const host = request.headers.get('x-forwarded-host')?.split(',')[0].trim() || request.headers.get('host');
  return host ? `${proto || request.nextUrl.protocol.replace(':', '')}://${host}` : request.nextUrl.origin;
}

export async function handleMcpPost(request: NextRequest): Promise<Response> {
  const auth = request.headers.get('authorization') ?? '';
  let key: IAccessKeyRecord | null = null;
  if (auth) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    key = token ? await resolveBearerToken(token) : null;
    if (!key) {
      return json(rpcError(null, -32001, 'Invalid or revoked access key'), 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    }
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }
  const ctx: IToolContext = { key, origin: publicOrigin(request), client: clientIdFrom(request.headers) };
  if (Array.isArray(body)) {
    if (body.length === 0) return json(rpcError(null, -32600, 'Invalid Request'), 400);
    const responses = (await Promise.all(body.map(m => handleMessage(m as IJsonRpcMessage, ctx)))).filter(Boolean);
    return responses.length ? json(responses) : new Response(null, { status: 202 });
  }
  const response = await handleMessage(body as IJsonRpcMessage, ctx);
  return response ? json(response) : new Response(null, { status: 202 });
}
