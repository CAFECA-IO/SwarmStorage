<div align="center">
  <img src="public/logo/logo.png" alt="SwarmStorage Logo" width="200" />
  <h1>SwarmStorage</h1>
  <p><strong>Private IPFS Storage Cluster</strong></p>
</div>

## Overview

SwarmStorage is a decentralized, private storage solution designed for secure and redundant data management. It leverages a custom engine named **Laria** to ensure data durability and confidentiality through advanced sharding and encryption techniques.

## Key Features

- **Private & Secure**: Data is encrypted and distributed across a private cluster.
- **High Availability**: Resilient to node failures via Reed-Solomon erasure coding.
- **Distributed Architecture**: Decentralized storage nodes participating in a swarm.
- **Reward System**: Incentive mechanism for nodes verifying and storing data shards.
- **Collaborative Documents**: Write Markdown together in a room, with sections, comments, history and PDF export.
- **Room Chat**: Messages are kept for as long as the room exists and survive dropped connections.
- **Video Calls**: Up to 50 people per room through a self-hosted LiveKit server.

## Laria Engine

Laria ([`src/lib/laria.ts`](src/lib/laria.ts)) is the core storage engine powering SwarmStorage. It encrypts a file, splits it into erasure-coded shards, and rebuilds it from any 5 of the 8 shards. All processing is streamed, so memory use stays constant (one 20 MB stripe plus three 4 MB parity buffers) regardless of file size.

### How it Works

1.  **Encryption**: The file is encrypted with **AES-256-GCM** as a stream. A random 256-bit key is generated per file (or supplied by the caller) and returned to the caller — it is **never** written to the metadata. The 96-bit IV and 128-bit authentication tag are stored in the metadata. The ciphertext has the same length as the original file.
2.  **Striping & Padding**: The ciphertext is cut into **20 MB** stripes (Data Stripe Size). The last stripe is zero-padded to 20 MB; the padding is trimmed on recovery using `originalFileSize`.
3.  **Sharding (Reed-Solomon 8, 5)**:
    - Each stripe is divided into **5 data shards** of **4 MB** (Atomic Shard Size).
    - **3 parity shards** are computed with Reed-Solomon (8, 5) erasure coding over GF(2⁸) ([`src/lib/reed_solomon_erasure.ts`](src/lib/reed_solomon_erasure.ts)). The encoding matrix is derived from a Vandermonde matrix so that data shards stay unchanged and any 5 of the 8 shards are enough to rebuild the rest.
4.  **Shard Files & Distribution**: Shard *i* of every stripe is appended to `shard-i.bin`, and a SHA-256 checksum is computed for each file. The 8 shard files are distributed to different storage nodes in the network.
5.  **Metadata**: `metadata.json` records the file size, stripe count, algorithm parameters, IV, auth tag and each shard's size and SHA-256. It is stored in the warehouse.

<p align="center">
  <img src="documents/images/laria-encode-pipeline.svg" alt="Laria encode pipeline: AES-256-GCM encryption, 20 MB stripes, Reed-Solomon (8, 5) producing 5 data and 3 parity shards" width="100%" />
</p>

<p align="center">
  <img src="documents/images/laria-shard-layout.svg" alt="Shard layout: eight shard files, one per node, each with a SHA-256 checksum, plus metadata.json and the caller-held key" width="100%" />
</p>

> Storage overhead is 8 / 5 = **1.6×** the file size (plus the zero padding of the last stripe).

### Recovery

1.  **Inspect**: Every shard file is checked against the size and SHA-256 recorded in `metadata.json`. A missing or corrupted shard is treated as lost.
2.  **Select**: Any **5** intact shards are enough. Data shards are preferred, so when all 5 are intact no decoding is needed.
3.  **Decode**: Reed-Solomon rebuilds the missing data shards stripe by stripe.
4.  **Reassemble**: Data shards are streamed in order and the last stripe is trimmed to `originalFileSize`.
5.  **Decrypt & Verify**: AES-256-GCM decrypts into a temporary `*.partial` file. Only if the authentication tag verifies is it renamed to the output path; a wrong key or tampered data leaves no output behind.

<p align="center">
  <img src="documents/images/laria-recovery.svg" alt="Recovery: shards 2 and 4 offline and shard 7 corrupted; the remaining 5 shards are decoded, reassembled, decrypted and verified" width="100%" />
</p>

| Shards lost or corrupted | Shards intact | Result |
|---|---|---|
| 0 | 8 | ✅ Read data shards directly |
| 1 – 3 | 7 – 5 | ✅ Rebuild missing shards from parity |
| 4 or more | 4 or fewer | ❌ Unrecoverable — `recoverFile()` throws |

### Usage

```typescript
import { encodeFile, recoverFile } from '@/lib/laria';

// Encrypt and shard: writes shard-1.bin … shard-8.bin and metadata.json
const { metadata, key } = await encodeFile('./video.mp4', './shards/video');
// Keep `key` (hex) safe — it is not stored in metadata.json

// Rebuild from any 5 intact shards
const result = await recoverFile('./shards/video', './restored.mp4', key);
console.log(result.usedShards, result.missingShards, result.reconstructed);
```

## Working Together in a Room

Besides files, every room has a shared document editor, a chat and a video call. All three use the same identity as uploads (a per-browser key, or a CAFECA account when signed in) and follow the room's access rules: a password-protected room needs the password, and in a paid room only the owner and buyers can open documents and read the chat.

### Collaborative Documents

Any Markdown file in the room can be opened in the editor, and **New document** creates one. Several people can write at once: the document is split into parts (headings, paragraphs, equations, diagrams), and clicking a part gives you an edit lock on it while everyone else sees who is writing. Each change is broadcast to the room in order and auto-saved to the `.md` file (3 seconds after the last change, at most every 15 seconds).

<p align="center">
  <img src="documents/images/collab-docs.svg" alt="Collaborative documents: people in the room lock and commit parts of a Markdown document; the server broadcasts each change in order and auto-saves the .md file plus sections, comments and history" width="100%" />
</p>

- **Sections**: `##` headings can be assigned to people with a status (to write, writing, in review, done), and the room owner or the document's creator can limit editing to each section's assignee.
- **Comments and history**: comment on any part, reply and resolve; every change is recorded (last 300) and can be restored.
- **Rich content**: tables, images from the room, `$$ … $$` equations (KaTeX) and `mermaid` diagrams.
- **PDF**: choose paper, margins and theme, then download the PDF or save it to the room.
- **No lost drafts**: if a lock expires (for example in a background tab) or the server restarts, saving still works as long as nobody else changed that part; if someone did, your version is added right below theirs. Unsaved text is also kept in the browser and offered back the next time the document is opened.

### Room Chat

Messages are stored in the room folder (`.chat/messages.jsonl`, newest 10,000) and deleted together with the room. They are pushed to everyone in the room over Server-Sent Events; message text never appears in the server logs.

<p align="center">
  <img src="documents/images/room-chat.svg" alt="Room chat: a message is checked, appended to the room's chat history and pushed over Server-Sent Events; joining loads the latest 100 messages, reconnecting resumes from the last message, and in paid rooms only the owner and buyers receive messages" width="100%" />
</p>

- **Joining** shows the latest 100 messages; **Load earlier messages** pages back 100 at a time.
- **Dropped connections**: the server sends a heartbeat every 25 seconds. If nothing arrives for 60 seconds, or the tab wakes up after a while, the browser reconnects and the server sends only the messages it missed. Other room events (new or deleted files, settings) are replayed from a 2-minute buffer, and the file list is reloaded if the gap was longer.
- **Limits**: up to 1,000 characters per message and 5 messages per 5 seconds per person.

| API | Description |
|-----|-------------|
| `POST /api/v1/room/:id/chat/join` | Get a chat token and a nickname |
| `GET /api/v1/room/:id/chat/stream?token=` | Event stream: messages, people joining and leaving, uploads, file changes |
| `POST /api/v1/room/:id/chat` | Send a message (`Authorization: Bearer <chat token>`) |
| `GET /api/v1/room/:id/chat?before=<seq>` | 100 earlier messages (`Authorization: Bearer <chat token>`) |

### Video Calls

Calls run on a self-hosted [LiveKit](https://livekit.io) server (an SFU: it forwards each person's audio, video and screen share to the others without mixing). Anyone holding a room chat token can join; DropHere gives them a short-lived LiveKit token for the room `drophere-<number>`.

<p align="center">
  <img src="documents/images/video-call.svg" alt="Room video call: the browser gets a LiveKit token from DropHere, connects to the self-hosted LiveKit SFU over wss on port 443 with TURN as a fallback, and webhooks report the participant count back into the room" width="100%" />
</p>

- **Up to 50 people** per room (`CALL_MAX_PARTICIPANTS`); the number already in the call is shown before joining.
- **Layout**: pages of tiles (phone 4, tablet 6, desktop 9, large screen 16), the current speaker moves to the first page, and screen sharing is shown large. While you open files the call stays in a small bar.
- **Quality**: simulcast, dynacast and adaptive stream, so each viewer receives the resolution their tile and connection need.
- **Moderation**: the room owner can mute or remove participants. The call ends for everyone when the room expires or is cleaned up.

To deploy LiveKit, see [`deploy/livekit/`](deploy/livekit/): it generates its own API keys and gets TLS certificates automatically. Then set `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` (see `.env.example`); calls are hidden while they are unset. Open 80/TCP (certificate challenges), 443/TCP (wss), 7881/TCP and 7882/UDP (media), and 3478/UDP and 5349/TCP (TURN).

## Tech Stack

- **Frontend/Framework**: [Next.js 16](https://nextjs.org/)
- **UI Library**: [React 19](https://react.dev/)
- **Styling**: [Tailwind CSS 4](https://tailwindcss.com/)
- **Blockchain Interaction**: [Ethers.js](https://docs.ethers.org/v6/)
- **Containerization**: Docker

## Getting Started

### Prerequisites
- Docker
- Node.js 24.22.1 (see `.nvmrc`)

### Installation & Run

```shell
# Install dependencies
npm install

# Start IPFS and local services
docker compose up -d

# Run the SwarmStorage service (Production build)
npm run swarm
# OR for development
npm run dev
```

## Sign in with CAFECA

> Full guide with diagrams, in Traditional Chinese — CAFECA sign-in and CAFECA Room (private, non-expiring rooms for external services): [CAFECA.md](CAFECA.md)

Sign-in is optional: without it DropHere works anonymously with a per-browser identity. Signing in with [CAFECA](https://github.com/CAFECA-IO/CAFECA) (Passkey-based digital identity) makes rooms and uploads follow the user across devices and shows their CAFECA handle in chat, calls and the uploader field. Rooms and files created anonymously in the same browser are merged into the account on first sign-in.

No registration with CAFECA or API key is needed. The user signs an EIP-712 message bound to this site's origin in the CAFECA wallet; the server verifies it itself by calling the identity contract's `isValidSignature` (ERC-1271) over the public RPC, then issues an `httpOnly` session cookie (30 days). The verifier in `src/lib/cafeca/` is copied unchanged from the CAFECA repository.

| Variable | Default | Description |
|----------|---------|-------------|
| `PUBLIC_ORIGIN` | (unset) | Site origin(s) users sign in from, comma separated, e.g. `https://drophere.io`. **Required in production**; when unset only `localhost` can sign in |
| `CAFECA_WALLET` | `https://cafeca.io` | CAFECA wallet origin; `off` disables sign-in |
| `CAFECA_RPC_URL` | wallet's public RPC | Optional own Boltchain RPC for signature checks |
| `SESSION_SECRET` | auto-generated | Session cookie signing key (≥ 32 chars). When unset a random key is created in `.drophere/session.key`; replace it to sign everyone out |

| API | Description |
|-----|-------------|
| `POST /api/v1/auth/cafeca/nonce` | One-time nonce bound to the browser (5 minutes) |
| `POST /api/v1/auth/cafeca/login` | Verify the wallet response and start a session |
| `GET /api/v1/auth/session` | Current user `{ account, handle }` or `null` |
| `DELETE /api/v1/auth/session` | Sign out |

## S3-Compatible API

Every room can also be used as an S3 bucket, so existing tools (AWS CLI, rclone, Cyberduck, boto3, the AWS SDKs) can upload, download and sync files. Files written through S3 are split into the same Reed-Solomon (8, 5) shards as browser uploads, so they appear in the room right away, and files uploaded in the browser can be downloaded through S3.

| S3 | DropHere |
|----|----------|
| Endpoint | `https://<your-site>/s3` (path-style addressing) |
| Bucket | 6-digit room number, e.g. `201238` |
| Object key | File path inside the room, e.g. `docs/report.pdf` (folders are part of the path) |
| Region | Any value is accepted (`us-east-1` is a good default) |
| Credentials | An access key from the **API keys** page (`/keys`) |

### Access keys

Open **API keys** (link on the home page, or the account menu when signed in) and create a key. The secret is shown once. A key acts as the identity that created it — the CAFECA account when signed in, otherwise this browser (keys move to the account on first sign-in) — so it has exactly the same rights as on the website: the room owner can do everything in their rooms, other people can upload where the room allows it and can only overwrite or delete their own files, paid rooms must be unlocked first, and files with downloads turned off can only be downloaded by their uploader and the room owner.

| API | Description |
|-----|-------------|
| `GET /api/v1/me/access-keys` | Your keys (ID, name, created) |
| `POST /api/v1/me/access-keys` | Create a key `{ name }`; returns `accessKeyId`, `secretAccessKey` and `mcpToken` once |
| `DELETE /api/v1/me/access-keys/:id` | Revoke a key (takes effect immediately); also accepts the key itself as `Authorization: Bearer <MCP token>` |
| `DELETE /api/v1/me/access-keys/current` | Revoke the key used for this request (Bearer only) |
| `DELETE /api/v1/me/access-keys` | Revoke all keys of this identity |
| `DELETE /api/v1/me` | Delete this CAFECA account's data `{ confirm: "0x…" }` — see [CAFECA.md](CAFECA.md#刪除帳戶與撤銷金鑰) |

Up to 10 keys per identity. Secrets are not stored: they are derived from a server master key (`ACCESS_KEY_SECRET`, or an auto-generated `access_key.secret` in `DROPHERE_DATA_DIR`). Replacing the master key revokes every key.

### Quick start

```shell
# AWS CLI
aws configure set aws_access_key_id DH... --profile drophere
aws configure set aws_secret_access_key ... --profile drophere
aws configure set region us-east-1 --profile drophere

aws --profile drophere --endpoint-url https://drophere.io/s3 s3 ls                    # your rooms
aws --profile drophere --endpoint-url https://drophere.io/s3 s3 sync ./data s3://201238/data/
aws --profile drophere --endpoint-url https://drophere.io/s3 s3 cp s3://201238/data/a.csv .
```

```python
import boto3
from botocore.config import Config

s3 = boto3.client(
    's3',
    endpoint_url='https://drophere.io/s3',
    aws_access_key_id='DH...',
    aws_secret_access_key='...',
    region_name='us-east-1',
    config=Config(signature_version='s3v4', s3={'addressing_style': 'path'}),
)
s3.upload_file('report.pdf', '201238', 'docs/report.pdf')
url = s3.generate_presigned_url('get_object', Params={'Bucket': '201238', 'Key': 'docs/report.pdf'}, ExpiresIn=3600)
```

```ini
# rclone (rclone.conf)
[drophere]
type = s3
provider = Other
access_key_id = DH...
secret_access_key = ...
endpoint = https://drophere.io/s3
force_path_style = true
```

Clients that cannot use an endpoint with a path (`/s3`) can use a dedicated host instead: set `S3_HOST=s3.drophere.io`, point that host at the same server, and use `https://s3.drophere.io` as the endpoint.

### Supported operations

| Area | Operations |
|------|------------|
| Service | `ListBuckets` (rooms you own) |
| Bucket | `HeadBucket`, `GetBucketLocation`, `ListObjects`, `ListObjectsV2` (prefix, delimiter, pagination, `encoding-type=url`), `DeleteObjects`, `ListMultipartUploads`, `GetBucketVersioning` / `GetBucketAcl` (fixed answers) |
| Object | `GetObject` (Range, `If-Match` / `If-None-Match` / `If-Modified-Since` / `If-Unmodified-Since`, `response-*` overrides), `HeadObject`, `PutObject` (up to 5 GB, `Content-MD5`, `x-amz-meta-*`), `CopyObject` (within or across rooms; shards are reused, not copied), `DeleteObject` |
| Multipart | `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `ListParts` |
| Auth | Signature V4 (header, presigned URLs, signed and unsigned `aws-chunked` streaming with checksum trailers); Signature V2 for legacy tools and presigned URLs |

Not supported: creating or deleting buckets (create rooms on the website or with the MCP `create_room` tool; rooms are removed when they expire), versioning, object lock, ACL / tagging / policy writes, `UploadPartCopy` and browser `POST` uploads.

### Notes

- **Room passwords**: send the password in the `x-room-password` header (or the `x-room-password` query parameter for presigned URLs). The owner's key never needs it. With boto3 you can add it with an event hook: `s3.meta.events.register('before-sign.s3', lambda request, **kw: request.headers.__setitem__('x-room-password', 'secret'))`.
- **Password guessing** is limited: after 10 wrong passwords for one room from the same address in 15 minutes, 30 from the same address in an hour, or 100 for one room from anywhere in an hour, new attempts get `SlowDown` (HTTP 503; the web API answers `429`) until the window passes. People who already entered the right password keep working. The limit per address relies on the reverse proxy setting `X-Forwarded-For` (or `X-Real-IP`).
- **Anonymous access**: unsigned requests can read rooms that have no password (the same rooms anyone with the room number can open on the website). Every write needs a key.
- **Keys**: the same rules as the website apply — no empty folder names, no leading `.`, at most 16 folder levels. Keys ending in `/` (folder markers) are accepted and ignored, because folders exist through their files.
- **ETag**: the MD5 of the content for files written through S3 or MCP; files uploaded in the browser get an ETag ending in `-1`, which S3 clients do not treat as an MD5.
- **Deleting** works like the website: the file goes to the room's trash and can be restored there for 10 seconds.
- **Capacity**: uploads are checked against the room's storage (`FREE_ROOM_GB`, or the paid plan) and fail with `QuotaExceeded` when the room is full.
- **Multipart uploads** keep their parts in `DROPHERE_DATA_DIR/s3-multipart/` until they are completed or aborted (unfinished uploads are removed after 7 days), so that directory needs room for the largest upload. Completing a large upload can take a while; the server keeps the connection alive the way S3 does.
- **Reverse proxy**: pass the original `Host` header (or `X-Forwarded-Host`), allow large bodies and turn off request buffering, for example in nginx `client_max_body_size 0; proxy_request_buffering off; proxy_read_timeout 3600s;`.

## MCP Server

DropHere is also a [Model Context Protocol](https://modelcontextprotocol.io) server, so AI assistants can create rooms and read and write files. It uses the Streamable HTTP transport (stateless JSON responses) at:

```
https://<your-site>/api/v1/mcp
```

Authenticate with the **MCP token** shown when you create an access key (`<Access Key ID>.<Secret>`), sent as `Authorization: Bearer <token>`. Without a token the server is read-only for rooms that have no password.

```shell
# Claude Code
claude mcp add --transport http drophere https://drophere.io/api/v1/mcp --header "Authorization: Bearer DH....xxxx"
```

```json
{
  "mcpServers": {
    "drophere": {
      "type": "http",
      "url": "https://drophere.io/api/v1/mcp",
      "headers": { "Authorization": "Bearer DH....xxxx" }
    }
  }
}
```

| Tool | Description |
|------|-------------|
| `list_rooms` | Rooms you own and public rooms (`mine: true` for your own only) |
| `create_room` | New room: `name`, `minutes` (10 / 60 / 1440 / 10080, default 1440), `listed` (default `false`), `uploadPolicy` (default `owner`), `allowDownload`, `password` |
| `get_room` | Settings, expiry, storage used and capacity |
| `list_files` | Files in a room, optionally under a `prefix` |
| `read_file` | Text as text, PNG / JPEG / GIF / WebP as images, other files as base64 (up to 10 MB) |
| `write_file` | Create or replace a file from text or base64 (up to 25 MB) |
| `delete_file` | Delete a file (uploader or room owner) |
| `get_file_url` | Presigned S3 URL to download (`GET`) or upload (`PUT`) a file of any size directly |

Every tool that takes a room also accepts `password` for password-protected rooms. Rights are the same as on the website and through S3.

## Room Passwords

Room passwords are 6 to 128 characters and are stored as salted scrypt hashes (`scrypt$N$r$p$salt$hash` in the room's `_config.json`). Rooms created before this change keep their old unsalted hash until someone next enters the right password, at which point it is rehashed automatically. Wrong passwords are rate limited per address and per room (see the S3 notes above for the numbers), so run the server behind a reverse proxy that sets `X-Forwarded-For`.

Only the room owner can set or remove the password and change how long the room is kept, through `PATCH /api/v1/room/:id/settings` (retention 10 minutes to 7 days). Longer retention comes only from a confirmed payment. The old `POST /api/v1/room/:id/expiration` and `POST` / `DELETE /api/v1/room/:id/password` endpoints were removed; their `GET` forms still report the expiry and whether a password is set.

## API Reference

### Upload File
**POST** `/api/v1/file`

Uploads a file to the swarm. The file will be processed by the Laria engine.

### Download File
**GET** `/api/v1/file/:cid`

Downloads a file or shard by its Content Identifier (CID). If the CID points to an encrypted file metadata, Laria will automatically attempt to fetch shards and reconstruct the original file.

