# CAFECA 整合：以 CAFECA 登入與 CAFECA Room

DropHere 以 [CAFECA](https://github.com/CAFECA-IO/CAFECA) 帳戶作為跨裝置的身分。登入是選用的：不登入時照常以瀏覽器的匿名身分使用；登入後，房間、檔案與存取金鑰都跟著帳戶走，並可使用 CAFECA Room 等帳戶才有的功能。

- [以 CAFECA 登入](#以-cafeca-登入)
- [CAFECA Room（服務房間）](#cafeca-room服務房間)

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
| 存取方式 | 網站、S3、MCP | S3、MCP、REST API |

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
