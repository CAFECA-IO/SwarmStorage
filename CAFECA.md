# CAFECA 整合：以 CAFECA 登入與 CAFECA Room

DropHere 以 [CAFECA](https://github.com/CAFECA-IO/CAFECA) 帳戶作為跨裝置的身分。登入是選用的：不登入時照常以瀏覽器的匿名身分使用；登入後，房間、檔案與存取金鑰都跟著帳戶走，並可使用 CAFECA Room 等帳戶才有的功能。外部服務以帳戶的存取金鑰，透過 S3、MCP、REST API 使用檔案，也能加入房間聊天與通話。

- [以 CAFECA 登入](#以-cafeca-登入)
- [CAFECA Room（服務房間）](#cafeca-room服務房間)
- [Room Chat 串接](#room-chat-串接)
- [Video Calls 串接](#video-calls-串接)
- [帳戶層級：未讀數、來電與即時推送](#帳戶層級未讀數來電與即時推送)
- [刪除帳戶與撤銷金鑰](#刪除帳戶與撤銷金鑰)

## 以 CAFECA 登入

依 CAFECA「Sign in with CAFECA」協定 v1：不需要向 CAFECA 註冊或申請 API key。使用者在 CAFECA 錢包以 Passkey 簽署一則綁定本站網域的 EIP-712 訊息，DropHere 透過公開 RPC 呼叫使用者身分合約的 `isValidSignature`（ERC-1271）自行驗證。

<p align="center">
  <img src="documents/images/cafeca-login.svg" alt="以 CAFECA 登入：瀏覽器向 DropHere 取得一次性 nonce，CAFECA 錢包請使用者以 Passkey 簽署綁定本站網域的訊息，DropHere 以身分合約 (ERC-1271) 驗證簽章後發出 30 天的 session，並把這個瀏覽器匿名建立的房間、檔案與金鑰併入帳戶" width="100%" />
</p>

### 流程

1. 瀏覽器呼叫 `POST /api/v1/auth/cafeca/nonce` 取得 nonce。nonce 綁定這個瀏覽器（httpOnly cookie `drophere_login`），5 分鐘內有效，只能使用一次。
2. 瀏覽器開啟 CAFECA 錢包的彈出視窗並送出登入請求：本站網域、nonce，以及要求提供代稱（handle）與實名等級。彈出視窗被瀏覽器擋下時，改為整頁導向錢包。
3. 使用者在錢包以 Passkey 簽署 EIP-712 訊息。
4. 錢包把結果送回：彈出視窗以 `postMessage`（只接受錢包網域、且是本站開啟的視窗），整頁導向時放在網址 `#cafeca=`（不會送到任何伺服器）。
5. 瀏覽器把結果與瀏覽器金鑰（`x-member-key`）送到 `POST /api/v1/auth/cafeca/login`。
6. 伺服器確認訊息的網域在 `PUBLIC_ORIGIN` 名單內、nonce 正確，並以 RPC 呼叫身分合約的 `isValidSignature` 驗證簽章。
7. 驗證通過後發出 session cookie，並回傳帳戶地址、代稱與併入的資料數量。

前端不載入任何第三方 script：`src/lib/cafeca_client.ts` 依協定實作彈出視窗與整頁導向兩種方式；伺服器端驗證程式位於 `src/lib/cafeca/`（取自 CAFECA repo）。

### 登入之後

| 項目 | 說明 |
| --- | --- |
| Session | HMAC 簽章的 cookie `drophere_session`，30 天；httpOnly、SameSite=Lax、HTTPS 時加 Secure。內容只有帳戶地址、代稱、實名等級與到期時間，伺服器不保存 session |
| 成員身分 | `sha256("cafeca:" + 帳戶地址)`。換裝置、換瀏覽器仍是同一個房主與上傳者 |
| 顯示名稱 | 使用者同意提供代稱時，聊天、通話、檔案上傳者顯示 `@代稱`；沒有時使用隨機暱稱 |
| 併入資料 | 第一次在某個瀏覽器登入時，這個瀏覽器匿名建立的房間（房主）、上傳的檔案（上傳者）與存取金鑰都改屬帳戶 |
| 帳戶功能 | CAFECA Room、收費房賣家（需實名等級）、收入頁、用量頁的服務儲存、以 `@代稱` 被授權存取 CAFECA Room |
| 登出 | `DELETE /api/v1/auth/session` 清除 cookie，這個瀏覽器回到匿名身分 |

伺服器把登入過的帳戶記在 `DROPHERE_DATA_DIR/accounts.json`（身分雜湊對應帳戶地址與代稱），用來判斷存取金鑰是否屬於 CAFECA 帳戶，以及用 `@代稱` 找到帳戶。

### API

| API | 說明 |
| --- | --- |
| `POST /api/v1/auth/cafeca/nonce` | 取得一次性 nonce（需 `Origin` 標頭） |
| `POST /api/v1/auth/cafeca/login` | 送出錢包回傳的結果（body 為原文），成功後設定 session cookie |
| `GET /api/v1/auth/session` | 目前狀態：`{ enabled, wallet, user: { account, handle, kyc } \| null }` |
| `DELETE /api/v1/auth/session` | 登出 |

### 伺服器設定

| 環境變數 | 說明 |
| --- | --- |
| `PUBLIC_ORIGIN` | **正式環境必填**，例 `https://drophere.io`（可用逗號列多個）。未設定時只允許 localhost 登入，避免偽造的 Origin 讓仿冒網站的簽章通過 |
| `CAFECA_WALLET` | 錢包網址，預設 `https://cafeca.io`；設為 `off` 停用登入 |
| `CAFECA_RPC_URL` | 選填，驗證簽章用的 RPC |
| `SESSION_SECRET` | 選填（至少 32 字元）。未設定時自動產生並保存在 `DROPHERE_DATA_DIR/session.key`；更換後所有 session 失效 |

## CAFECA Room（服務房間）

CAFECA Room 是給外部服務與應用程式使用的私有儲存空間。外部服務透過 S3 相容介面、MCP 或 REST API 存取；網站上只提供用量查詢與管理，不會把它當成房間顯示。

<p align="center">
  <img src="documents/images/cafeca-room.svg" alt="CAFECA Room：16 字元 hex 房號、沒有期限、不在網站顯示；房主與被授權讀取或寫入的帳戶各用自己的存取金鑰，經 S3、MCP 或 REST API 存取，其他人一律視為不存在；容量算在房主帳戶，檔案以 Reed-Solomon 分片存在 IPFS" width="100%" />
</p>

### 與一般房間的差異

| 項目 | 一般房間 | CAFECA Room |
| --- | --- | --- |
| 房號 | 6 位數字，例 `516478` | 16 字元小寫 hex（8 bytes），例 `a3f09c1e5b7d2048`，可自訂 |
| 誰能建立 | 任何人（含未登入的瀏覽器身分） | 只限 CAFECA 帳戶 |
| 保存期限 | 10 分鐘到 7 天，付費可延長；到期刪除 | 沒有期限，房主主動刪除 |
| 網站顯示 | 房間清單、房間頁、聊天、通話 | 不顯示；只出現在用量頁 |
| 讀取 | 知道房號（與密碼）的人 | 房主，與被授權讀取或寫入的 CAFECA 帳戶 |
| 寫入 | 依房間設定 | 房主，與被授權寫入的 CAFECA 帳戶 |
| 容量 | 每房 10 GB，付費方案可加大 | 每個帳戶所有 CAFECA Room 合計 10 GB |
| 存取方式 | 網站、S3、MCP | S3、MCP、REST API；聊天與通話 API（見下方串接章節） |

### 開始前：存取金鑰

外部服務以存取金鑰代表帳戶。金鑰必須在**以 CAFECA 登入的狀態下**建立；未登入時建立的金鑰屬於瀏覽器身分，不能建立 CAFECA Room。

1. 在 DropHere 網站以 CAFECA 登入。
2. 開啟帳戶選單的「API keys (S3 / MCP)」並建立金鑰。
3. 立即複製 Access key ID、Secret access key 與 MCP token（格式 `<Access key ID>.<Secret>`）；Secret 只顯示這一次。

| 用途 | 端點 | 驗證 |
| --- | --- | --- |
| S3 相容介面 | `https://drophere.io/s3`（路徑式定址，region 任填，例 `us-east-1`） | AWS Signature V4 |
| MCP | `https://drophere.io/api/v1/mcp`（Streamable HTTP） | `Authorization: Bearer <MCP token>` |
| REST API | `https://drophere.io/api/v1/me/service-rooms` | `Authorization: Bearer <MCP token>`，或網站的 CAFECA 登入 |

網址以正式站為例，自架時換成自己的網域。已登入過的舊帳戶若收到「needs an access key of a CAFECA account」，重新登入一次或開啟 API keys 頁即可。

### 操作對照

| 操作 | REST API | S3 | MCP 工具 |
| --- | --- | --- | --- |
| 建立（隨機房號） | `POST /api/v1/me/service-rooms` | 不支援（S3 必須給名稱） | `create_service_room` |
| 建立（指定房號） | 同上，body 帶 `id` | `CreateBucket` | `create_service_room`，帶 `id` |
| 列出 | `GET /api/v1/me/service-rooms` | `ListBuckets`（只列自己的） | `list_rooms`（含別人授權的） |
| 讀寫檔案 | — | `PutObject`、`GetObject`、分段上傳等 | `write_file`、`read_file`、`get_file_url` |
| 授權讀取 / 寫入 | `PATCH /api/v1/me/service-rooms/{id}` | — | `share_room` |
| 刪除 | `DELETE /api/v1/me/service-rooms/{id}`（含檔案） | `DeleteBucket`（須為空房間） | `delete_room`（含檔案） |

### REST API

回應格式與其他 API 相同：`{ success, code, message, payload }`，`code` 為 `OK` 時成功。

```bash
TOKEN='DHXXXXXXXXXXXXXXXXXX.<secret>'   # MCP token
API=https://drophere.io/api/v1/me/service-rooms

# 建立：不帶 id 時隨機產生房號
curl -s -X POST $API -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"Backups"}'
# → payload: { "id": "5f04cc074a8f27f3", "bucket": "5f04cc074a8f27f3" }

# 指定房號
curl -s -X POST $API -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"a3f09c1e5b7d2048","name":"Analytics export"}'

# 列出：自己的房間、別人授權的房間、帳戶用量與配額
curl -s $API -H "Authorization: Bearer $TOKEN"

# 改名、授權讀取或寫入、取消授權（已在名單中的帳戶加到另一邊即改變權限）
curl -s -X PATCH $API/a3f09c1e5b7d2048 -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Analytics","addReaders":["0xc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"],"addWriters":["@bobby"],"removeReaders":["@carol"]}'

# 刪除房間與所有檔案（不可復原）
curl -s -X DELETE $API/a3f09c1e5b7d2048 -H "Authorization: Bearer $TOKEN"
```

| 端點 | 成功回應 payload |
| --- | --- |
| `GET /api/v1/me/service-rooms` | `owned[]`、`shared[]`、`usedBytes`、`quotaBytes`、`maxRooms`、`maxReaders` |
| `GET /api/v1/me/service-rooms/{id}`（只限房主） | `id`、`name`、`access`、`fileCount`、`usedBytes`、`createdAt`、`lastWriteAt`、`readers[]` |
| `PATCH /api/v1/me/service-rooms/{id}` | 更新後的房間（同上） |
| `DELETE /api/v1/me/service-rooms/{id}` | `{ "deleted": true, "files": <刪除的檔案數> }` |

### S3 相容介面

bucket = 房號，key = 房間內的檔案路徑（以 `/` 分資料夾），一律使用路徑式定址。

```bash
aws configure set aws_access_key_id DHXXXXXXXXXXXXXXXXXX --profile drophere
aws configure set aws_secret_access_key <secret> --profile drophere
aws configure set region us-east-1 --profile drophere
S3='aws --profile drophere --endpoint-url https://drophere.io/s3'

$S3 s3 mb s3://a3f09c1e5b7d2048            # 建立（名稱須為 16 字元 hex）
$S3 s3 cp report.csv s3://a3f09c1e5b7d2048/2026/12/report.csv
$S3 s3 sync ./logs s3://a3f09c1e5b7d2048/logs
$S3 s3 ls s3://a3f09c1e5b7d2048 --recursive
$S3 s3 presign s3://a3f09c1e5b7d2048/2026/12/report.csv --expires-in 3600
$S3 s3 rm s3://a3f09c1e5b7d2048 --recursive && $S3 s3 rb s3://a3f09c1e5b7d2048   # 清空後刪除
```

```python
import boto3
from botocore.config import Config

s3 = boto3.client('s3', endpoint_url='https://drophere.io/s3',
                  aws_access_key_id='DHXXXXXXXXXXXXXXXXXX', aws_secret_access_key='<secret>',
                  region_name='us-east-1', config=Config(s3={'addressing_style': 'path'}))

bucket = 'a3f09c1e5b7d2048'
s3.create_bucket(Bucket=bucket)
s3.put_object(Bucket=bucket, Key='data/events.jsonl', Body=b'{"e":1}\n')
body = s3.get_object(Bucket=bucket, Key='data/events.jsonl')['Body'].read()
url = s3.generate_presigned_url('get_object', Params={'Bucket': bucket, 'Key': 'data/events.jsonl'}, ExpiresIn=3600)
```

支援 ListBuckets、CreateBucket、DeleteBucket、HeadBucket、ListObjects（V1/V2）、GetObject（Range、條件請求）、HeadObject、PutObject、CopyObject、DeleteObject、DeleteObjects、分段上傳與預先簽章網址；不支援版本、ACL 與標籤寫入、UploadPartCopy。預先簽章網址以簽發者的權限存取，可用來把單一檔案暫時交給沒有帳戶的人。

### MCP

在 MCP 用戶端（例如 Claude Desktop、Cursor）加入：

```json
{
  "mcpServers": {
    "drophere": {
      "type": "http",
      "url": "https://drophere.io/api/v1/mcp",
      "headers": { "Authorization": "Bearer DHXXXXXXXXXXXXXXXXXX.<secret>" }
    }
  }
}
```

| 工具 | 參數 | 說明 |
| --- | --- | --- |
| `create_service_room` | `id?`、`name?` | 建立；回傳 `room`、`bucket`、`s3` |
| `list_rooms` | `mine?` | `serviceRooms` 列出自己的與別人授權的房間（含 `access`） |
| `get_room` | `room` | 檔案數、用量；房主另有帳戶用量、配額與授權名單 |
| `list_files` / `read_file` | `room`、`prefix?` / `path` | 讀取 |
| `write_file` / `delete_file` | `room`、`path`、`content`、`encoding?` | 房主與授權寫入的帳戶 |
| `get_file_url` | `room`、`path`、`method`（GET / PUT） | 大檔案用的預先簽章網址 |
| `share_room` | `room`、`add?[]`、`access?`（read / write）、`remove?[]` | 授權讀取或寫入、改變權限、取消授權 |
| `delete_room` | `room` | 刪除房間與所有檔案；6 位數房間不能刪 |

### 授權讀取與寫入

房主可讓指定的 CAFECA 帳戶以「讀取」或「寫入」權限使用某個 CAFECA Room，對方用自己帳戶的存取金鑰，不需要知道房主的金鑰。

| 權限 | 可以 | 不可以 |
| --- | --- | --- |
| 讀取 | 列出、下載（S3 `ListObjects` / `GetObject` / `HeadObject`、自己簽的預先簽章 GET 網址；MCP `list_files` / `read_file` / `get_room`） | 上傳、覆寫、刪除檔案 |
| 寫入 | 讀取的全部，加上上傳、覆寫、刪除任何檔案（S3 `PutObject` / `CopyObject` / `DeleteObject` / 分段上傳；MCP `write_file` / `delete_file`） | 刪除房間、變更授權 |
| 房主 | 全部 | — |

- **指定對象**：CAFECA 身分合約地址（`0x` 開頭 40 個 hex，對方不必登入過 DropHere），或 `@代稱`（對方需曾以 CAFECA 登入 DropHere 並提供代稱）。每房最多 50 個帳戶。
- **設定方式**：用量頁每個房間的「Share」（選 Read 或 Write）、REST `PATCH`（`addReaders` / `addWriters` / `removeReaders`），或 MCP `share_room`。已在名單中的帳戶再加入時改為新的權限。
- **權限以目前為準**：改為讀取或移除後立即生效，對方也不能再覆寫或刪除自己先前上傳的檔案。
- **對方看到的位置**：MCP `list_rooms` 的 `serviceRooms`（`owner: false`、`access`、`sharedBy`）、REST `GET /api/v1/me/service-rooms` 的 `shared`，以及用量頁「Shared with you」。S3 `ListBuckets` 只列自己的房間，與 AWS 相同。
- **用量**：寫入的檔案算在房主的配額，並記錄上傳者的 CAFECA 代稱。

### 用量頁

用量頁 `/usage`（帳戶選單 → Usage）顯示帳戶在平台上的所有用量，也是網站上唯一看得到 CAFECA Room 的地方；同樣的資料可由 `GET /api/v1/me/usage` 取得。

| 區塊 | 內容 |
| --- | --- |
| 總覽 | 總用量、檔案數、開啟中的房間數、CAFECA Room 數 / 上限 |
| Open rooms | 自己建立、未到期的一般房間：用量 / 容量、剩餘時間、公開 / 密碼 / 付費 / 方案、在線人數、30 天傳輸量 |
| Service storage | 帳戶配額用量、新增房間（可自訂房號）、各房間的房號、檔案數、大小、最後寫入、30 天傳輸量、授權管理（Read / Write）、刪除（輸入房號前 4 碼確認） |
| Shared with you | 別人授權給你的 CAFECA Room，標示 Read only 或 Can write |
| Data transfer | 最近 30 天：你的房間被傳輸多少、你自己傳輸多少（上傳 / 下載），與每日長條圖 |
| Your uploads in other rooms | 你上傳到別人房間的檔案 |
| Access keys | 金鑰數 / 上限 |

傳輸量計入 S3（含分段上傳與預先簽章網址）、MCP `read_file` / `write_file`，以及網站的分片上傳與下載（含同位分片，所以比檔案大小大）；伺服器內部的 `CopyObject` 不計。以 UTC 日期彙總，保留 90 天。

### 錯誤

沒有權限時一律回應「房間不存在」，不透露房號是否已被使用。

| 情況 | S3 | REST（HTTP / code） | MCP |
| --- | --- | --- | --- |
| 金鑰不屬於 CAFECA 帳戶 | `AccessDenied` | 401 `UNAUTHORIZED` | `isError`，訊息提到 CAFECA |
| 房號格式錯誤 | `InvalidBucketName` | 400 `VALIDATION_ERROR` | `isError` |
| 房號已是自己的 | `BucketAlreadyOwnedByYou` | 409 `CONFLICT` | `isError` |
| 房號已被他人使用 | `BucketAlreadyExists` | 409 `CONFLICT` | `isError` |
| 超過房間數上限 | `TooManyBuckets` | 403 `FORBIDDEN` | `isError` |
| 沒有權限或房間不存在 | `NoSuchBucket` | 404 `NOT_FOUND` | `isError` |
| 讀取權限的帳戶嘗試寫入或刪除檔案 | `AccessDenied` | — | `isError` |
| 超過帳戶配額 | `QuotaExceeded` | — | `isError`，訊息含已用 / 配額 |
| DeleteBucket 時房間還有檔案 | `BucketNotEmpty` | — | —（`delete_room` 可刪非空房間） |
| 授權對象的 `@代稱` 找不到帳戶 | — | 400 `VALIDATION_ERROR` | `isError` |

### 伺服器設定

| 環境變數 | 說明 |
| --- | --- |
| `SERVICE_ROOM_QUOTA_GB` | 每個帳戶所有 CAFECA Room 合計的容量，預設 10 |
| `SERVICE_ROOM_MAX` | 每個帳戶的 CAFECA Room 數量上限，預設 100 |
| `ACCESS_KEY_SECRET` | 存取金鑰的主金鑰（至少 32 字元）；未設定時自動產生於 `DROPHERE_DATA_DIR/access_key.secret`，更換後所有金鑰失效 |
| `S3_HOST` / `S3_PUBLIC_ENDPOINT` | 選填，S3 專用網域 / 對外公告的 S3 端點 |

### 注意事項

- 刪除不可復原。重要資料請另外備份；S3 `DeleteBucket` 要求空房間，可作為防誤刪的保護。
- 自訂房號不影響安全性：存取靠金鑰與授權，不靠房號隱密。
- 金鑰等同帳戶的權限（含一般房間）。每個服務建一把金鑰，洩漏時在 API keys 頁撤銷那一把即可。
- 網站的分片下載 `/api/v1/file/{cid}` 與上傳 `POST /api/v1/file` 都需帶 `?room=` 與房間權限；外部服務請使用 S3 或 MCP，不要直接依賴分片介面。
- 分片並未加密，請勿把房間的檔案 metadata（含 CID）外流；敏感資料請在上傳前自行加密。

## Room Chat 串接

外部服務可以用自己 CAFECA 帳戶的存取金鑰加入房間聊天：接收房間的即時事件（訊息、有人進出、檔案新增或刪除、通話人數），並送出文字或位置訊息。一般房間與 CAFECA Room 都可以使用。

<p align="center">
  <img src="documents/images/cafeca-chat.svg" alt="外部服務串接 Room Chat：以存取金鑰 join 取得聊天 token 與 @代稱，以 Server-Sent Events 接收 ready、message、presence、file、call 等事件，送出文字或位置訊息並往前讀取聊天紀錄；CAFECA Room 只限房主與授權的帳戶" width="100%" />
</p>

### 誰可以加入

| 房間 | 條件 |
| --- | --- |
| 一般房間 | 任何人；有密碼時需帶 `x-room-password`（房主免密碼）。付費房沒買的人看不到也不能送訊息 |
| CAFECA Room | 只有房主與被授權（讀取或寫入皆可）的帳戶；其他人回應 404 |

身分：`Authorization: Bearer <MCP token>` 以金鑰所屬的帳戶加入，暱稱為 `@代稱`，訊息的 `authorId` 固定（重新加入仍認得是自己的訊息）。不帶金鑰時以 `x-member-key`（自行產生的 64 字元 hex）作為匿名身分，只適用一般房間。

### 流程

```bash
TOKEN='DHXXXXXXXXXXXXXXXXXX.<secret>'   # MCP token
BASE=https://drophere.io
ROOM=a3f09c1e5b7d2048                  # CAFECA Room 或 6 位數房號

# 1. 加入：取得聊天 token（有效 24 小時）與暱稱
CHAT=$(curl -s -X POST $BASE/api/v1/room/$ROOM/chat/join -H "Authorization: Bearer $TOKEN" | jq -r .payload.token)

# 2. 接收事件（Server-Sent Events，保持連線）
curl -N "$BASE/api/v1/room/$ROOM/chat/stream?token=$CHAT"

# 3. 送出文字
curl -s -X POST $BASE/api/v1/room/$ROOM/chat -H "Authorization: Bearer $CHAT" -H 'Content-Type: application/json' \
  -d '{"text":"Backup finished: 42 files"}'

# 3'. 送出位置（伺服器附上地圖截圖；text 為選填說明）
curl -s -X POST $BASE/api/v1/room/$ROOM/chat -H "Authorization: Bearer $CHAT" -H 'Content-Type: application/json' \
  -d '{"location":{"lat":25.033964,"lng":121.564468,"accuracy":18},"text":"Truck 7 is here"}'

# 4. 往前讀取 100 則；取得位置訊息的地圖截圖 (JPEG 640 × 400)
curl -s "$BASE/api/v1/room/$ROOM/chat?before=1000" -H "Authorization: Bearer $CHAT"
curl -s "$BASE/api/v1/room/$ROOM/chat/location/<message id>" -H "Authorization: Bearer $CHAT" -o map.jpg
```

Python：收到檔案事件時在聊天回報（重連與 token 到期時重新加入）。

```python
import json, requests

BASE, ROOM = 'https://drophere.io', 'a3f09c1e5b7d2048'
KEY = {'Authorization': 'Bearer DHXXXXXXXXXXXXXXXXXX.<secret>'}

def join():
    res = requests.post(f'{BASE}/api/v1/room/{ROOM}/chat/join', headers=KEY).json()
    if res['code'] != 'OK':
        raise SystemExit(res['message'])  # 金鑰無效、沒有權限或房間已刪除
    return res['payload']['token']

def run():
    last_msg = None
    while True:  # 斷線或聊天 token 到期 (24 小時) 時重新加入
        chat = join()
        params = {'token': chat, **({'msg': last_msg} if last_msg else {})}
        with requests.get(f'{BASE}/api/v1/room/{ROOM}/chat/stream', params=params, stream=True, timeout=90) as res:
            for line in res.iter_lines(decode_unicode=True):
                if not line or not line.startswith('data: '):
                    continue  # event: ping、id:、retry: 等
                event = json.loads(line[6:])
                if event['type'] == 'ready' and event['history']:
                    last_msg = event['history'][-1]['seq']
                elif event['type'] == 'message':
                    last_msg = event['message']['seq']
                elif event['type'] == 'file':
                    name = event['metadata']['filename']
                    requests.post(f'{BASE}/api/v1/room/{ROOM}/chat', headers={'Authorization': f'Bearer {chat}'},
                                  json={'text': f'New file: {name}'})
                elif event['type'] == 'expired':
                    return  # 房間到期或被刪除
                # error（權限被收回）後連線關閉，下一輪 join 會回報原因

run()
```

### 事件

每個事件一行 `data: <JSON>`，以 `type` 區分；房間事件另帶 `id:`（事件序號）。伺服器每 25 秒送一次 `event: ping`，超過 60 秒沒收到任何東西時請重新連線。

| type | 內容 |
| --- | --- |
| `ready` | 連上時第一則：`me`（自己的暱稱）、`members`、`online`、`history`（最新 100 則）、`hasMore`、`chatLocked`（付費房沒買） |
| `message` | 新訊息：`seq`、`id`、`nickname`、`authorId`、`text`、`sentAt`、`location?`（`lat`、`lng`、`accuracy`、`image`） |
| `presence` | 有人加入或離開：`action`、`member`、`online` |
| `file` / `file-removed` | 房間新增或刪除檔案（網站、S3、MCP 皆會送出） |
| `upload` / `upload-removed` | 網站上傳中的進度 |
| `call` | 通話人數改變：`participants` |
| `room-settings` / `pay` | 房間設定或付費狀態改變 |
| `caught-up` / `resync` | 重連補送完畢 / 間隔太久無法補送，請重新讀取檔案清單 |
| `expired` / `error` | 房間到期或刪除 / 權限被收回（CAFECA Room 取消授權），連線隨後關閉 |

重新連線時帶 `msg=<最後收到的訊息 seq>`，伺服器只補送之後的訊息（最多 500 則）；帶 `last=<最後的事件 id>`（或 `Last-Event-ID` 標頭）可補送 2 分鐘內的其他事件。聊天 token 到期（24 小時）時串流會關閉，重新 `join` 即可。

### API 與限制

| API | 說明 |
| --- | --- |
| `POST /api/v1/room/:id/chat/join` | 加入，回傳 `{ token, memberId, nickname, expiresAt, online }`（`Bearer <MCP token>`、`x-room-password` 或 `x-member-key`） |
| `GET /api/v1/room/:id/chat/stream?token=` | 事件串流（Server-Sent Events） |
| `POST /api/v1/room/:id/chat` | 送出 `{ text }` 或 `{ location, text? }`（`Bearer <聊天 token>`） |
| `GET /api/v1/room/:id/chat?before=<seq>` | 往前 100 則（`Bearer <聊天 token>`） |
| `GET /api/v1/room/:id/chat/location/:messageId` | 位置訊息的地圖截圖（`Bearer <聊天 token>`） |

- 每則最多 1,000 字；每人每 5 秒最多 5 則（超過回應 429 `RATE_LIMIT`）。
- 房間保留最新 10,000 則，與地圖截圖一起存在房間目錄（不進 IPFS），房間刪除時一併刪除；伺服器 log 不記錄訊息內容。
- 位置：`lat` −90 到 90、`lng` −180 到 180、`accuracy` 為公尺（選填），否則回應 400。地圖來自 `MAP_TILE_URL`（預設 OpenStreetMap，`off` 不產生截圖）；取不到地圖時訊息仍會送出，`location.image` 為 `null`。
- 錯誤：金鑰或聊天 token 無效 401、沒有權限或房間不存在 404、付費房未解鎖 403。

## Video Calls 串接

通話使用自架的 [LiveKit](https://livekit.io) SFU。外部服務先加入聊天取得聊天 token，再向 DropHere 取得 LiveKit 入場憑證，然後以任何 LiveKit SDK（瀏覽器、Node.js、Python、Go、行動裝置）連線，發布或訂閱音訊、視訊與畫面分享。一般房間與 CAFECA Room 都可以使用。

<p align="center">
  <img src="documents/images/cafeca-call.svg" alt="外部服務串接 Video Calls：以存取金鑰加入聊天取得 token，向 DropHere 取得 LiveKit 入場憑證，以 LiveKit SDK 連線到自架的 LiveKit SFU；LiveKit webhook 回報人數到房間，房主可以靜音或請人離開，CAFECA Room 取消授權時移出通話" width="100%" />
</p>

### 流程

```bash
# 1. 加入聊天（同 Room Chat）
CHAT=$(curl -s -X POST $BASE/api/v1/room/$ROOM/chat/join -H "Authorization: Bearer $TOKEN" | jq -r .payload.token)

# 2. 通話狀態：{ enabled, participants, maxParticipants }
curl -s $BASE/api/v1/room/$ROOM/call -H "Authorization: Bearer $CHAT"

# 3. 入場憑證：{ url, token, identity, maxParticipants }
curl -s -X POST $BASE/api/v1/room/$ROOM/call/token -H "Authorization: Bearer $CHAT"
```

4. 以 LiveKit SDK 連線（`url` 為 `wss://…`，`token` 為上一步的入場憑證）：

```js
// 瀏覽器或 Node.js：npm install livekit-client
import { Room, RoomEvent } from 'livekit-client';

const room = new Room({ adaptiveStream: true, dynacast: true });
room.on(RoomEvent.ParticipantConnected, p => console.log('joined', p.name));
await room.connect(url, token);
await room.localParticipant.setMicrophoneEnabled(true);
await room.localParticipant.setCameraEnabled(true);
```

```python
# Python：pip install livekit
import asyncio
from livekit import rtc

async def main(url: str, token: str):
    room = rtc.Room()
    room.on('participant_connected', lambda p: print('joined', p.name))
    await room.connect(url, token)
    # 發布音訊：rtc.AudioSource + rtc.LocalAudioTrack.create_audio_track(...)，再 room.local_participant.publish_track(...)

asyncio.run(main(URL, TOKEN))
```

### 規則

| 項目 | 說明 |
| --- | --- |
| 誰能加入 | 持有房間聊天 token 的人；CAFECA Room 只有房主與授權（讀取或寫入）的帳戶 |
| LiveKit 房間 | `drophere-<房號>`（`LIVEKIT_ROOM_PREFIX` 可改） |
| 身分 | `identity` 為房內固定代號（與檔案上傳者代號相同），`name` 為 `@代稱` 或聊天暱稱 |
| 權限 | 可發布相機、麥克風、畫面分享（含聲音）；不開放 data channel，文字請用 Room Chat |
| 人數 | 每房最多 50 人（`CALL_MAX_PARTICIPANTS`），人數已滿時入場憑證回應 409 `CONFLICT` |
| 入場憑證 | 最長 6 小時，且不超過房間到期時間；CAFECA Room 沒有期限，以 6 小時為準 |
| 人數回報 | LiveKit webhook（`POST /api/v1/livekit/webhook`）在有人加入或離開時通知 DropHere，房間串流送出 `call` 事件 |
| 房主管理 | `POST /api/v1/room/:id/call/moderate`，body `{ identity, action: "mute" \| "remove" }`；只限房主 |
| 拒接 | `POST /api/v1/room/:id/call/decline`，body `{ callId?, reason? }`；房間串流送出 `call-declined`，見[拒接來電](#拒接來電) |
| 掛斷 | `POST /api/v1/room/:id/call/leave`（聊天 token）：立即移出通話並更新狀態，不等 webhook；見[掛斷與通話結束](#掛斷與通話結束) |
| 結束 | 房間到期或刪除時通話結束；CAFECA Room 取消授權的帳戶立即被移出通話，也無法再取得入場憑證 |

伺服器需設定 `LIVEKIT_URL`、`LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET`（部署方式見 [`deploy/livekit/`](deploy/livekit/)）；未設定時通話狀態回應 `enabled: false`，入場憑證回應 404。

## 帳戶層級：未讀數、來電與即時推送

帳戶層級的 API，讓網頁或外部服務一次掌握「我所在的每一間房」：打開時用摘要顯示每間房的未讀數與進行中的來電，之後用一條串流接收所有房間的新訊息、通話開始與結束，並把讀到哪一則、拒接了哪一通記在 DropHere，換裝置也同步。

<p align="center">
  <img src="documents/images/cafeca-inbox.svg" alt="帳戶層級的收件匣：裝置 A 以摘要 API 取得每間房的未讀數與通話，兩台裝置各連一條事件串流；有新訊息時兩邊都收到 message，裝置 A 記錄已讀後裝置 B 收到 read 而同步歸零，LiveKit webhook 通知通話開始時兩邊都收到 call-started" width="100%" />
</p>

### 驗證與「我的房間」

- **身分**：`Authorization: Bearer <MCP token>`（存取金鑰）；DropHere 網站上也可用 CAFECA 登入或瀏覽器金鑰。同一個帳戶的所有金鑰與登入都看到同一份未讀數。
- **串流**：瀏覽器的 `EventSource` 不能帶標頭，改用摘要 API 回傳的 `streamToken`（一小時有效）：`/api/v1/me/rooms/events?token=<streamToken>`。
- **我的房間**：自己建立的房間、自己的與被授權的 CAFECA Room、以這個身分加入過聊天（`chat/join`）的房間。房間刪除或到期、CAFECA Room 取消授權、加入後房間改了密碼、付費房沒有權限時，房間會從清單移除。

| API | 說明 |
| --- | --- |
| `GET /api/v1/me/rooms/summary` | 每間房的最新訊息序號、已讀位置、未讀數、最後一則訊息與通話；另回傳全部未讀數與 `streamToken` |
| `GET /api/v1/me/rooms/events` | Server-Sent Events：所有房間的新訊息、已讀變化、通話開始 / 更新 / 結束、房間加入 / 移除 |
| `POST /api/v1/room/:id/chat/read` | body `{ seq }`：記錄讀到哪一則（也接受該房間的聊天 token） |
| `POST /api/v1/room/:id/call/decline` | body `{ callId?, reason? }`：拒接來電，所有裝置停止響鈴、發起人看得到（也接受該房間的聊天 token） |

### 摘要

```bash
curl -s https://drophere.io/api/v1/me/rooms/summary -H "Authorization: Bearer $TOKEN"
```

```json
{
  "rooms": [
    {
      "room": "a3f09c1e5b7d2048",
      "type": "cafeca-room",
      "name": "Ops",
      "owner": false,
      "access": "write",
      "expiresAt": null,
      "latestSeq": 42,
      "lastRead": 38,
      "unread": 3,
      "lastMessage": { "seq": 42, "nickname": "@alice", "text": "Deploy done", "sentAt": 1796718000000, "location": false },
      "call": {
        "active": true,
        "id": "5be0c2d19f4a7e63",
        "participants": 2,
        "startedAt": 1796717900000,
        "startedBy": { "identity": "9f2c41d07a3b5e18", "name": "@alice", "me": false },
        "joined": false,
        "declined": false,
        "ringing": true,
        "ringsUntil": 1796717960000,
        "declines": [{ "identity": "07d3a9e2c4b1f856", "name": "@carol", "reason": "busy", "at": 1796717910000 }],
        "answeredAt": 1796717905000,
        "awaiting": 1
      }
    }
  ],
  "unread": 3,
  "streamToken": "…",
  "streamTokenExpiresAt": 1796721600000,
  "serverTime": 1796718005000
}
```

- 回應包在一般的 `{ success, code, message, payload }` 中，上面是 `payload`。
- `type`：`room`（6 位數房間）或 `cafeca-room`；`access`：`owner`、`member`（一般房間的成員）、`read`、`write`。
- `unread`：已讀位置之後、**別人**送的訊息數（只算最新 10,000 則）。房間第一次出現在清單時，已讀位置從當時最新一則開始，之前的訊息不算未讀；自己送出訊息時自動讀到那一則。
- `call`：伺服器未設定通話時為 `null`。`active` 時有這一通的 `id`、人數、開始時間與發起人（最早加入的人）；`startedBy.me` 表示是不是自己發起，`joined` 表示自己是否已在通話中，`declined` 表示自己（任何裝置）是否已拒接，`declines` 是拒接這一通的人。
- `ringing`：該不該對我響鈴（通話中、不是我發起、我還沒加入也沒拒接、還沒超過響鈴時間）。顯示來電只要看這個欄位。
- `ringsUntil`：響鈴截止時間（通話開始後 60 秒）。時間到時伺服器推送 `call-updated`（`ringing: false`、`awaiting: 0`），來電提示依此關閉；通話仍在進行，之後還是可以從房間加入。
- `answeredAt`：接通時間（第二個人加入的時間），還沒有人接時為 `null`；通話時長由此起算。
- `awaiting`：還在響鈴、尚未回應的人數（收件匣在線、沒加入也沒拒接；同一身分多個裝置算一個）；超過響鈴時間為 0。
- 房間依「進行中的通話優先、再依最後一則訊息時間」排序。

### 事件串流

每個事件一行 `data: <JSON>`，以 `type` 區分；每 25 秒送一次 `event: ping`。連上（或重新連上）時第一則一定是 `ready`，內容與摘要相同，因此斷線後不需要補送，以 `ready` 取代本地狀態即可。

| type | 內容 |
| --- | --- |
| `ready` | `rooms`：全部房間的摘要（同 summary） |
| `message` | `room`、`message`（同 Room Chat 的訊息）、`latestSeq`、`unread`（這間房我的未讀數） |
| `read` | `room`、`lastRead`、`unread`：自己在任何裝置記錄了已讀 |
| `call-started` | `room`、`call`（同摘要的 `call`，含發起人） |
| `call-updated` | `room`、`call`：人數改變、有人加入或離開、響鈴逾時（`ringing` 變成 `false`） |
| `call-declined` | `room`、`callId`、`by`（`identity`、`name`、`reason`、`at`、`me`）、`call`：有人拒接；`by.me` 為自己時其他裝置停止響鈴 |
| `call-ended` | `room`、`callId`、`startedAt`、`endedAt`、`startedBy`、`answeredAt`、`duration`（毫秒，沒接通為 `null`）、`outcome`（`answered`、`declined`、`unanswered`） |
| `room-added` | `room`：新的房間摘要（被授權、建立房間、加入聊天） |
| `room-removed` | `room`：房號（取消授權、房間刪除或到期、改了密碼） |
| `revoked` | 連線所用的金鑰已撤銷，或帳戶已刪除；伺服器隨即關閉連線，不要重連 |

`call-started`、`call-updated`、`call-declined` 的 `call` 都是以收到的那個身分計算的（`ringing`、`declined`、`joined` 各自不同），直接取代本地的 `call` 即可。通話的開始與結束由 LiveKit webhook 即時通知，掛斷 API 也會立即更新；通話進行中伺服器另外每 10 秒向 LiveKit 確認名單，webhook 遺失時最慢約 10 秒也會推送 `call-ended`。伺服器剛重新啟動時，摘要會直接向 LiveKit 查詢（快取 15 秒）。

### 記錄已讀

```bash
curl -s -X POST https://drophere.io/api/v1/room/a3f09c1e5b7d2048/chat/read \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"seq":42}'
# → payload: { "lastRead": 42, "unread": 0, "latestSeq": 42 }
```

- 已讀位置存在 DropHere（每個身分一份），換裝置也同步；同一個帳戶的其他連線會收到 `read` 事件。
- 只會往後移動：較舊的裝置送來較小的 `seq` 不會蓋掉新的位置；超過最新一則時取最新一則。
- 沒有加入過聊天的一般房間回應 404（需先 `chat/join`）。

### 拒接來電

```bash
curl -s -X POST https://drophere.io/api/v1/room/a3f09c1e5b7d2048/call/decline \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"callId":"5be0c2d19f4a7e63","reason":"busy"}'
# → payload: { "room": "…", "callId": "5be0c2d19f4a7e63",
#              "decline": { "identity": "…", "name": "@bobby", "reason": "busy", "at": 1796717912000 },
#              "call": { …, "declined": true, "ringing": false } }
```

| 欄位 | 說明 |
| --- | --- |
| `callId` | 選填，摘要或事件中的 `call.id`。帶上時只拒接那一通：響鈴期間那一通已結束、房間又開始了另一通時回 409，不會誤拒新的來電。建議一律帶上 |
| `reason` | 選填，`declined`（預設）或 `busy`；發起人會看到 |

- **所有裝置停止響鈴**：拒接記在 DropHere，同一個身分的其他連線收到 `call-declined`（`by.me: true`、`call.ringing: false`），之後的摘要也是 `declined: true`。
- **發起人知道誰拒接**：房內每個收件匣連線都收到 `call-declined`，`call.declines` 列出所有拒接的人；正在通話或在房間裡的人也從 Room Chat 串流收到 `{ "type": "call-declined", "callId", "by", "awaiting" }`（DropHere 網站會在聊天中顯示「@bobby declined the call」）。
- **發起人自動掛斷**：還沒接通、發起人獨自在通話中，且 `awaiting` 為 0（沒有其他人在響鈴）時，DropHere 網站的發起人會自動掛斷並退出通話畫面，顯示「@bobby declined the call」。群組通話中還有人在響鈴時繼續等待。伺服器本身不結束通話；自己做的通話介面請依同樣條件呼叫掛斷 API。
- **改變心意**：拒接之後仍可加入同一通，加入時拒接自動撤回。重複拒接回傳同樣的結果，不會再推送一次。
- **響鈴逾時**：通話開始 60 秒後所有人停止響鈴（`ringsUntil`，伺服器推送 `call-updated`）。DropHere 網站的發起人若還沒有人接，會自動掛斷並顯示「No answer」，對方收到 `call-ended`（`outcome: "unanswered"`，有人拒接過則為 `declined`）。自己做的介面請以 `ringing` 為準，不要自行另訂響鈴時間。
- **只屬於這一通**：通話結束即清除；下一通重新響鈴。伺服器重新啟動時，進行中通話的拒接紀錄會消失（`call.id` 也會換新）。
- 身分與已讀 API 相同：存取金鑰、這間房的聊天 token、網站登入或瀏覽器金鑰；房間必須在「我的房間」中。

| 狀態 | 情況 |
| --- | --- |
| 200 | 已拒接（或先前已拒接） |
| 400 | `callId` 或 `reason` 格式不對 |
| 404 | 房間不在我的房間中，或伺服器沒有啟用通話 |
| 409 | 沒有通話、`callId` 已不是目前這一通、自己已在通話中（請改為離開）、自己發起的通話；回應的 `payload.call` 為目前的通話狀態，可直接更新畫面 |

### 掛斷與通話結束

```bash
curl -s -X POST https://drophere.io/api/v1/room/a3f09c1e5b7d2048/call/leave -H "Authorization: Bearer $CHAT_TOKEN"
# → payload: { "participants": 0 }   （不在通話中時為 null，仍回 200）
```

- 以房間聊天 token 驗證（與入場憑證相同）。伺服器把自己移出 LiveKit 房間並立即更新狀態，不等 webhook：發起人在對方接起前掛斷時，對方所有裝置馬上收到 `call-ended`（`outcome: "unanswered"`）並停止響鈴。
- 離開 LiveKit 後仍建議呼叫一次；關閉頁面時可用 `fetch(…, { keepalive: true })` 送出。重複呼叫沒有副作用。
- 最後一個人離開時通話結束：收件匣送出 `call-ended`，Room Chat 串流也送出 `{ "type": "call-ended", "callId", "startedBy", "startedAt", "answeredAt", "endedAt", "duration", "outcome" }`。
- `outcome`：`answered` 接通過（`duration` 為接通到結束的毫秒數）；`declined` 沒接通且有人拒接；`unanswered` 沒接通（發起人掛斷，或響鈴逾時沒人接）。
- DropHere 網站：接通後其他人都離開時自動掛斷；結束時通話畫面關閉並顯示「Call ended · 5:23」，聊天中也顯示同樣的通話時長。

### 範例：網頁顯示未讀數與來電

存取金鑰等同帳戶的權限，不能放進瀏覽器的程式碼。做法是由自己的伺服器帶金鑰呼叫摘要與已讀 API，瀏覽器只拿到一小時有效的 `streamToken`，直接連事件串流（以 `?token=` 連線時允許跨網域，不需要 cookie）。

```js
// 自己的伺服器（Node.js）：代為呼叫 DropHere，金鑰只存在伺服器
const DROPHERE = 'https://drophere.io';
const KEY = process.env.DROPHERE_MCP_TOKEN;
const drophere = (path, init = {}) =>
  fetch(DROPHERE + path, { ...init, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } }).then(r => r.json());

app.get('/inbox', async (req, res) => res.json((await drophere('/api/v1/me/rooms/summary')).payload));
app.post('/rooms/:id/read', async (req, res) =>
  res.json((await drophere(`/api/v1/room/${req.params.id}/chat/read`, { method: 'POST', body: JSON.stringify({ seq: req.body.seq }) })).payload));
app.post('/rooms/:id/decline', async (req, res) =>
  res.json(await drophere(`/api/v1/room/${req.params.id}/call/decline`, { method: 'POST', body: JSON.stringify({ callId: req.body.callId, reason: req.body.reason }) })));
```

```js
// 瀏覽器：打開時顯示摘要，之後以串流更新未讀數與來電
const rooms = new Map();
const render = () => {
  const list = [...rooms.values()];
  showUnreadBadge(list.reduce((sum, r) => sum + r.unread, 0));
  showIncomingCalls(list.filter(r => r.call?.ringing));
};

async function connect() {
  const inbox = await fetch('/inbox').then(r => r.json());
  rooms.clear();
  inbox.rooms.forEach(r => rooms.set(r.room, r));
  render();
  const events = new EventSource(`https://drophere.io/api/v1/me/rooms/events?token=${inbox.streamToken}`);
  events.onmessage = e => {
    const ev = JSON.parse(e.data);
    const room = rooms.get(ev.room);
    if (ev.type === 'ready') { rooms.clear(); ev.rooms.forEach(r => rooms.set(r.room, r)); }
    else if (ev.type === 'message' && room) Object.assign(room, { unread: ev.unread, latestSeq: ev.latestSeq, lastMessage: ev.message });
    else if (ev.type === 'read' && room) Object.assign(room, { lastRead: ev.lastRead, unread: ev.unread });
    else if (['call-started', 'call-updated', 'call-declined'].includes(ev.type) && room) room.call = ev.call;
    else if (ev.type === 'call-ended' && room && room.call?.id === ev.callId) room.call = { active: false, id: null, participants: 0, ringing: false, declines: [], answeredAt: null, awaiting: 0 };
    else if (ev.type === 'room-added') rooms.set(ev.room.room, ev.room);
    else if (ev.type === 'room-removed') rooms.delete(ev.room);
    render();
  };
  // streamToken 一小時後失效、伺服器重新啟動時也會失效：連線錯誤時重新取得摘要與 token
  events.onerror = () => { events.close(); setTimeout(connect, 3000); };
}
connect();

// 使用者打開某間房並看到最新一則時
await fetch(`/rooms/${roomId}/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: latestSeq }) });

// 使用者按下拒接：帶上響鈴時的 call.id，避免拒到後來的另一通
const r = await fetch(`/rooms/${roomId}/decline`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ callId: room.call.id, reason: 'declined' }) }).then(r => r.json());
if (r.payload?.call) { rooms.get(roomId).call = r.payload.call; render(); } // 200 或 409 都附上目前的通話狀態
```

在 DropHere 網站上（以 CAFECA 登入）則不需要金鑰：同網域的請求帶有登入 cookie，這些 API 都能直接呼叫。

DropHere 網站本身（以 CAFECA 登入時）就用這些 API：

- **房間按鈕**（帳戶按鈕旁）：顯示全部未讀數，有進行中的通話時亮綠點；點開列出我的房間、最後一則訊息與通話狀態，點選前往房間。開著房間頁面時自動記錄已讀。
- **來電卡片**：任何頁面都會在右上角（手機為頂端）顯示「@alice is calling」，可 **Join**（開啟該房間的通話畫面，再選擇麥克風與相機）、**Decline** 或 **I’m busy**。CAFECA Room 的通話只能在外部服務接聽，網站提供 Decline 與 Dismiss（只在這個分頁停止響鈴，不通知對方）。
- **鈴聲**預設開啟；響鈴 60 秒逾時，時間到時來電卡片、鈴聲與瀏覽器通知一起關閉，發起人那邊自動掛斷並顯示「No answer」；可在房間面板關閉，或開啟「分頁在背景時的瀏覽器通知」。瀏覽器要求使用者先與頁面互動過才能播放聲音，剛打開還沒點過的分頁只會顯示卡片。
- 在任何裝置拒接或接聽後，所有分頁與裝置同步停止響鈴。

## 刪除帳戶與撤銷金鑰

CAFECA 刪除用戶時，DropHere 這邊也要跟著失效。存取金鑰由 CAFECA 代為保管時，CAFECA 只刪掉自己那一份並不夠，金鑰在 DropHere 仍然有效；因此金鑰本身就能撤銷自己，也能刪除整個帳戶。用戶沒有金鑰、或 CAFECA 已無法使用金鑰時，改由 CAFECA 伺服器送出帶簽章的通知。

<p align="center">
  <img src="documents/images/cafeca-deletion.svg" alt="CAFECA 刪除用戶的流程：CAFECA 伺服器先以用戶的金鑰呼叫 DELETE /api/v1/me，收到 200 或 401 後才刪除自己保管的金鑰，失敗則保留並重試；沒有金鑰時改送帶 HMAC 簽章的 account-deleted 通知。DropHere 立即撤銷金鑰、token 與網站登入，刪除用戶的 CAFECA Room 與授權，留在別人房間的訊息與檔案保留但移除代稱" width="100%" />
</p>

### 撤銷金鑰

三個 API 都接受金鑰本身驗證（`Authorization: Bearer <MCP token>`），也接受網站登入；只能撤銷同一個帳戶的金鑰。

| API | 說明 |
| --- | --- |
| `DELETE /api/v1/me/access-keys/current` | 撤銷這次請求所用的金鑰（只接受金鑰驗證）；外部服務只持有金鑰、不知道 ID 時用 |
| `DELETE /api/v1/me/access-keys/{id}` | 撤銷指定的金鑰 |
| `DELETE /api/v1/me/access-keys` | 撤銷這個帳戶的全部金鑰；回傳 `revoked`（金鑰 ID 清單） |

```bash
curl -X DELETE https://drophere.io/api/v1/me/access-keys/current \
  -H "Authorization: Bearer $DROPHERE_MCP_TOKEN"
# → 200 { "accessKeyId": "DH…" }；同一把金鑰再呼叫一次 → 401
```

撤銷之後：

- S3、MCP、REST 每次請求都會重新查金鑰，立即失效；S3 預先簽章網址（最長 7 天）也一併失效。
- 以這把金鑰換到的聊天 token 與收件匣 `streamToken` 一併作廢，正在連線的聊天串流收到 `error`、收件匣串流收到 `revoked` 後關閉；同一個身分在該房間已沒有其他連線時，也會被請出通話。以網站登入取得的 token 不受影響。
- 金鑰紀錄直接移除，不保留「已撤銷」狀態。
- `Authorization` 標頭無效時回 401，不會改用網站登入的身分，避免以為撤銷了其實沒有。

### 刪除帳戶

`DELETE /api/v1/me`，body `{ "confirm": "<帳戶地址 0x…>" }`（防止誤刪）。驗證方式為網站登入或這個帳戶的任一把金鑰。不可復原。

```bash
curl -X DELETE https://drophere.io/api/v1/me \
  -H "Authorization: Bearer $DROPHERE_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "confirm": "0x1234…abcd" }'
# → 200 { "account": "0x…", "keys": 2, "serviceRooms": 3, "sharedRoomsLeft": 1,
#         "ownedRoomsReleased": 1, "files": 12, "messages": 40, "purchases": 0 }
```

| 項目 | 處理方式 |
| --- | --- |
| 存取金鑰、聊天與串流 token | 全部撤銷，正在連線的聊天、收件匣與通話立即中斷 |
| 網站登入 | 刪除前簽發的登入一律拒絕（登入 cookie 不存在伺服器，以刪除時間判斷） |
| 他的 CAFECA Room | 立即刪除，包含檔案、聊天與通話 |
| 別人的 CAFECA Room | 從授權名單移除 |
| 留在其他房間的訊息 | 保留，暱稱改為 `Deleted user` |
| 留在其他房間的檔案 | 保留，上傳者代號換成新的、移除代稱與「最後編輯者」 |
| 他擁有的一般房間 | 不再有房主，到期後照常清除；付費房停止新的銷售（收款地址屬於已刪除的帳戶），已購買的人照常進房 |
| 付費房的帳務 | 銷售紀錄保留，只移除買家代稱；他自己購買的進房權限移除 |
| 收件匣、傳輸量、通知、帳戶紀錄 | 刪除；之後無法再以 `@代稱` 找到這個帳戶 |

同一個地址之後重新登入，視為全新的帳戶：舊房間、舊檔案與舊訊息都不會再對應回來。刪除可以重複執行，已刪除或從未使用過 DropHere 的帳戶也回成功，CAFECA 重試是安全的。

### CAFECA 端的流程

1. 以該用戶的金鑰呼叫 `DELETE /api/v1/me`（或只撤銷金鑰：`DELETE /api/v1/me/access-keys/current`）。
2. 收到 200，或 401（金鑰早已失效）之後，才刪除 CAFECA 保管的金鑰。
3. 逾時或 5xx 時保留金鑰並排入重試；先刪掉金鑰就無法再撤銷。
4. 沒有金鑰的用戶，改送下面的平台通知。

### 平台通知

用戶沒有金鑰、或 CAFECA 已無法使用金鑰時，由 CAFECA 伺服器通知 DropHere：

```
POST /api/v1/integrations/cafeca/account-deleted
Content-Type: application/json
X-Cafeca-Timestamp: 1796722640
X-Cafeca-Signature: sha256=<hex>

{ "account": "0x1234…abcd" }
```

- 簽章：`HMAC-SHA256(CAFECA_WEBHOOK_SECRET, "<X-Cafeca-Timestamp>.<原始 body>")`，以十六進位表示。
- 時間與伺服器相差超過 5 分鐘時回 401。
- 同一個簽章重送時回 200 `{ "duplicate": true }`，但不再執行，避免被重放而刪掉用戶重新登入後的新帳戶。
- 處理內容與 `DELETE /api/v1/me` 相同。

```js
import { createHmac } from 'crypto';
const body = JSON.stringify({ account });
const ts = String(Math.floor(Date.now() / 1000));
const sig = 'sha256=' + createHmac('sha256', process.env.DROPHERE_WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
await fetch('https://drophere.io/api/v1/integrations/cafeca/account-deleted', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Cafeca-Timestamp': ts, 'X-Cafeca-Signature': sig },
  body,
});
```

DropHere 伺服器設定：

| 環境變數 | 說明 |
| --- | --- |
| `CAFECA_WEBHOOK_SECRET` | 與 CAFECA 共用的密鑰（至少 32 字元）；未設定時這個通知回 404 |

已刪除帳戶的紀錄存於 `DROPHERE_DATA_DIR/revoked_accounts.json`（帳戶地址與刪除時間），用來拒絕刪除前簽發的登入；所有登入過期後（31 天）自動清除。
