# Travel Planner｜旅遊行程與記帳管理系統

一個結合旅遊行程規劃與費用管理的全端 Web 應用程式，提供使用者集中安排每日旅遊景點、調整行程順序，以及記錄旅遊支出的功能。

## 專案背景

規劃旅遊時，行程安排與費用紀錄通常分散在不同工具中。當旅遊天數增加，或需要與其他人共同規劃時，容易產生資訊分散、行程修改不便及費用難以統整等問題。

因此，我規劃並開發 Travel Planner，將行程管理與旅遊記帳整合至同一個系統，並採用前後端分離架構，讓功能與系統維護更具彈性。

## 核心功能

- **每日行程管理**：依照旅遊日期分類與管理景點。
- **拖曳式行程排序**：透過 Drag and Drop 調整景點順序。
- **跨日期行程移動**：支援將景點拖曳至不同日期，快速調整旅遊安排。
- **旅遊費用管理**：提供旅遊支出紀錄與管理功能。
- **旅行翻譯**：登入後可直接從旅遊大廳翻譯商品包裝或菜單，無須先建立旅程。
- **邀請碼註冊機制**：透過邀請碼控管使用者註冊。
- **API 存取驗證**：在處理資料庫請求前進行環境金鑰驗證，降低未授權存取與自動化惡意註冊的風險。
- **響應式介面**：支援不同尺寸的裝置畫面。

## 旅行翻譯

選擇「商品」或「菜單」，用相機或相簿加入同一件商品或同一份菜單的 1–3 張照片。
可點縮圖放大、用箭頭排序、替換或刪除。按「開始翻譯」才會送出，結果固定為繁體中文。
商品警語直接顯示，AI 補充與包裝標示分開。菜單保留原價與選項，只有明確單價和支援的外幣才顯示約 NT$。
每種幣別每次最多查一次既有匯率服務。來源保留在回應中，使用舊快取或備用匯率時，結果區統一提示估算風險。

照片會送交 Gemini。免費方案可能依 Google 條款用於改善服務，請勿上傳敏感資訊。
應用程式不建立翻譯歷史或保存照片。上傳過程可能使用框架的暫存檔，請求結束後會關閉。
瀏覽器只在本次登入期間保留照片與結果，重新整理後會消失。登出、換帳號或登入失效時會取消本機等待並釋放預覽網址，
已送出的供應商請求仍可能消耗額度。AI 可能誤讀或遺漏資訊，未標示不代表不含過敏原。用藥與健康資訊請核對原包裝或詢問專業人員。

### 設定與限制

- 沿用 `GEMINI_API_KEY`，翻譯模型由 `GEMINI_TRANSLATION_MODEL` 指定，預設為 `gemini-3.5-flash-lite`。
  收據仍使用 `GEMINI_RECEIPT_MODEL`，兩者可能共用供應商額度。SDK 每次只送一次，應用程式只在上游
  502 或 503 且狀態為 UNAVAILABLE 或缺省時，等待 250 毫秒後最多重試一次。重試會增加上游請求數。
  重試前重新驗證登入狀態。服務紀錄包含功能、狀態碼、已耗用毫秒及重試次數。錯誤採 WARNING，重試成功採 INFO。
- `TRANSLATION_RPM=4` 控制各 worker 內每位使用者 60 秒的操作上限，接受 1–999 的整數。
  每人同時限一筆，圖片驗證失敗也會計次。程序重啟會清空計數，多個 worker 不共享計數。
- `POST /api/translate` 需要有效 JWT，使用 multipart 的 `mode`（`product` 或 `menu`）及依序重複的 `images`。
  回應版本為 1，完整或部分成功分別標為 `complete` 或 `partial`，原文對照的 `image_index` 從 0 開始。
- API 接受靜態 JPEG、PNG、WebP，每張最多 8 MiB、2,000 萬像素，整次請求含表單最多 10 MiB。
  手機 HEIC 請先轉為 JPEG。商品沿用長邊 2,048 像素、起始品質 0.88 的 JPEG。
  菜單長邊最多 2,400 像素，原尺寸可容納時優先用 PNG，否則從 JPEG 品質 0.95 開始。
  每張超過 3 MiB 時逐步降低尺寸和品質，不放大小圖。菜單使用 Gemini 3 的高解析度圖片設定，
  每次仍送出一個請求。菜名、價格與說明依原欄位配對，無法確認時留空並提示核對原圖。
- 辨識與重試共用 30 秒，扣除退避後至少剩 5 秒才重試。菜單查匯率另有 10 秒共用預算，
  到期時使用既有舊快取或備用匯率。Gevent 限制網路等待時間，本機執行緒使用各連線逾時。
  翻譯及收據的瀏覽器等候上限為 60 秒。上線前應核對實際 Nginx 的
  `client_max_body_size`、`proxy_read_timeout` 和 Gunicorn 逾時，代理可能提早拒絕請求。

### 自行驗收

先依下方本機啟動說明設定隔離測試環境。以下測試會模擬外部服務，不耗用 Gemini 額度。

```powershell
.\venv\Scripts\python.exe -m pytest -q tests/test_translation.py tests/test_external_services.py --basetemp=".pytest-translation-$([guid]::NewGuid())"
Set-Location frontend
npm.cmd run test -- TranslationPage
```

1. 用沒有旅程的帳號進入「旅遊大廳 → 旅行翻譯」。在 iOS Safari、Android Chrome 各測一次拍照和相簿，確認排序、放大及取消選圖。相機無法開啟時可從相簿選取。
2. 僅在同意傳送照片與使用額度後，用無個資的樣本開始翻譯。等待時返回大廳，再進入翻譯頁，確認狀態保留。另用有旅程的帳號測試切換至行程再返回。
3. 核對警語、完整原文與譯文、複製、菜單分類及各選項價格。試長菜單捲動和橫豎切換，確認不需左右捲動畫面。
4. 斷網後操作，確認照片保留，恢復連線後手動重試。試補拍、取消新翻譯，再登出並換帳號確認舊照片與結果已清除。

## 系統架構

本專案採用前後端分離架構：

```text
             使用者瀏覽器
                   │
                   ▼
            Nginx Reverse Proxy
                   │
          ┌────────┴────────┐
          │                 │
          ▼                 ▼
     React Frontend     Flask API
          │                 │
          │                 ▼
          │            SQLAlchemy
          │                 │
          │                 ▼
          │             PostgreSQL
          │
          ▼
    使用者操作介面
```

### 部署架構

- **Frontend**：React 建置前端介面，透過 Nginx 提供靜態檔案服務。
- **Backend**：Flask 提供 API，使用 Gunicorn 作為應用程式執行服務。
- **Reverse Proxy**：透過 Nginx 處理前端與後端 API 請求。
- **Database**：使用 PostgreSQL 儲存系統資料。
- **Infrastructure**：部署於 OCI Ubuntu Linux 主機。

### Socket.IO 執行設定

`SOCKETIO_ASYNC_MODE` 預設為 `threading`，供本機開發及 CI 使用；正式環境的 Gevent worker 必須設定為 `gevent`。可用值另包含 `eventlet`，但不得讓 worker 類型與模式不一致。`.env.example` 列出其餘必要環境變數；密鑰與資料庫連線資訊應由各環境安全提供。

正式部署使用 Ubuntu / Python 3.10 虛擬環境，安裝 `pip install -r requirements-prod.txt`。此檔引用基本依賴並另外指定 Gunicorn、gevent、gevent-websocket；開發測試依賴則使用 `requirements-dev.txt`。Eventlet 目前保留。

`travel.service` 未來應在 `[Service]` 中加入 `Environment=SOCKETIO_ASYNC_MODE=gevent`，並使用該虛擬環境中的 Gunicorn，例如：

```ini
Environment=SOCKETIO_ASYNC_MODE=gevent
Environment=ALLOWED_ORIGINS=https://bobo-travel-planner.duckdns.org
ExecStart=/path/to/venv/bin/gunicorn -k websocket_worker.OriginCheckedGeventWorker -w 1 -b 127.0.0.1:5001 app:app
```

請依實際路徑與既有 service 設定調整，並確保 Nginx 代理 `/socket.io/` 的 WebSocket upgrade。Gunicorn 的 Socket.IO 部署應維持單 worker；多程序擴充需要相容的負載平衡、sticky sessions 與共享訊息佇列。

### 瀏覽器來源設定

`ALLOWED_ORIGINS` 以逗號分隔完整的 HTTP／HTTPS origin，例如本機 `http://localhost:5173,http://127.0.0.1:5173`；正式同源服務則設定 `https://bobo-travel-planner.duckdns.org`。不包含路徑、尾端斜線、帳密、query 或 fragment，也不接受 `*` 或 `null`。未設定或空白時，不允許任何帶 Origin 的跨來源請求；無效設定會使應用程式啟動失敗。沒有 Origin 的非瀏覽器客戶端仍須通過 JWT 與行程授權。CORS 並非身分驗證或 API 存取控制。

REST 與 Socket.IO 使用相同的精確 allowlist；瀏覽器的 Origin 必須包含在設定中，包括正式 HTTPS 同源網址。受保護 REST 使用 bearer token；只有登入與 `/api/auth/` 路徑允許跨來源 cookie credentials。`gevent-websocket` 原生 worker 在執行 Flask 前就送出 HTTP 101，因此部署必須使用上述 `OriginCheckedGeventWorker`，才能在 WebSocket 升級前拒絕不允許的 Origin；它讀取實際 Flask app 的 `ALLOWED_ORIGINS`，未能取得設定時採拒絕策略。變更後重啟服務前，應確認實際 Nginx 設定會轉送原始 `Host`、正確的 `X-Forwarded-Proto` 與 `/socket.io/` 的 Upgrade／Connection headers，並確認公開網址與 allowlist 完全相符。現有程式未啟用 ProxyFix；不要直接信任來自公網的 forwarded headers，若日後需要 ProxyFix，須先確認代理拓撲並限制可信代理數量與直接存取。上述正式 Nginx 設定尚未在本機驗證。

### 本機啟動及資料庫

在獨立本機資料庫測試，先備份既有資料。設定 `.env.local` 的 `DATABASE_URL`、
`ALLOWED_ORIGINS`、必要密鑰與 `AUTH_COOKIE_SECURE=false`；前端開發設定的
`VITE_API_URL` 指向相同主機名稱的後端。例如前端使用 `localhost:5173`，後端也應
使用 `localhost` 而非混用 `127.0.0.1`，以符合 Cookie 與 Origin 規則。實際密鑰不要提交。

Windows 在專案根目錄使用本機啟動工具，工具明確讀取 `.env.local`，並只接受工作區內
檔名包含 `test`、`dev` 或 `local` 的 SQLite 檔案。無法確認時拒絕啟動；若你的本機
測試檔名不符合此規則，請先確認目標並自行調整設定，不要將正式資料庫複製或改名為測試庫。
確認目標確實是獨立本機測試資料後，在 `.env.local` 設定 `LOCAL_SQLITE_TEST_DATABASE=true`；
這是使用者對目標用途的明確宣告，路徑與檔名檢查本身無法證明資料來源。

```powershell
.\venv\Scripts\python.exe scripts\run_local.py
```

另開終端機啟動前端：

```powershell
cd frontend
npm.cmd run dev
```

本機工具強制 threading、僅綁定 `127.0.0.1:5001`，停用 debug 與 reloader；修改後端
Python 程式後需要手動重啟，前端 Vite 熱更新不受影響。工具先建立缺少的基礎資料表，再
使用同一資料庫 engine 執行版本化認證、匯率來源、旅程邀請及地圖解析 migration；不會用 `db.create_all()`
建立認證表。既有正常版本會檢查後保留，新資料庫會
建立版本紀錄。若已存在未版本化或結構不符的認證表，程式會拒絕啟動；請先備份並檢查，
不要刪表或自行補版本號。Gunicorn 正式啟動不會執行本機初始化。

Flask 對 SQLite 相對路徑使用 instance 目錄，獨立 migration 工具對相對路徑使用目前目錄，
兩者可能指向不同檔案。建議兩者使用相同的**絕對路徑** SQLite URL；獨立工具會拒絕相對
SQLite URL。設定 `AUTH_MIGRATION_DATABASE_URL` 指向受控測試資料庫，執行
`.\venv\Scripts\python.exe scripts\migrate_auth.py` 可手動檢查／執行 migration。
記帳匯率來源另使用同一環境變數執行 `.\venv\Scripts\python.exe scripts\migrate_expense_rates.py`。
旅程邀請另使用相同環境變數執行 `.\venv\Scripts\python.exe scripts\migrate_trip_invitations.py`。
地圖解析另使用相同環境變數執行 `.\venv\Scripts\python.exe scripts\migrate_pending_map.py`。
此工具新增可為 NULL 的 `item.pending_map_token`，保留既有資料，重跑時驗證結構及版本。
新建 SQLite 行程表使用 AUTOINCREMENT，避免刪除後重用 ID。舊 SQLite 表若未使用 AUTOINCREMENT，
新版後端要求背景請求附上 token，舊前端會保留已儲存的短網址。PostgreSQL 與新建 SQLite 表支援舊版網址比對。
新版後端啟動前須先完成 migration。舊後端可以讀寫新增欄位後的資料庫，但缺少手動儲存時清除 token 的保護。
切換版本時應停止舊後端寫入並結束在途解析。若曾回滾至舊後端，再升級前需在停止寫入後
將仍存在的 `pending_map_token` 清為 NULL，避免重用舊任務。發行工具及伺服器端驗證器須使用相同的檔案清單。
新邀請在 24 小時內可供多個帳號使用，成員權限變更或移除會使既有邀請失效；舊式無狀態分享連結不再有效，既有成員不受影響。正式部署前須先審查並執行此 migration，確認新增檔案能隨 artifact 交付。回滾到舊版程式會重新接受尚在舊版有效期內的舊式連結，應先停止分享功能或確保所有舊連結失效後再回滾。
獨立工具需先有對應基礎表，正式環境須經獨立審查與人工執行。

瀏覽器支援 Web Locks 時，各分頁在刷新 Cookie 前取得跨分頁鎖。缺少 Web Locks 時仍支援
單分頁自動 refresh，依單分頁 Promise 合併並發請求；跨分頁不能保證互斥，若同時使用舊
refresh token，後端會視為重放並撤銷 session，可能需要重新登入。BroadcastChannel 和儲存
事件用於登入／登出通知，不是可靠的安全鎖，亦不傳送 token。

## 技術架構

| 項目 | 使用技術 |
|---|---|
| 前端 | React、Vite |
| 拖曳互動 | @hello-pangea/dnd |
| 後端 | Python、Flask |
| ORM | SQLAlchemy |
| 資料庫 | PostgreSQL |
| Web Server | Nginx |
| Application Server | Gunicorn |
| 部署環境 | OCI、Ubuntu Linux |

## 開發重點

### 1. 前後端分離架構

將使用者介面與後端 API 分開開發，前端負責行程及費用管理的互動操作，後端負責資料處理與 API 邏輯，讓系統功能具有更清楚的分工。

### 2. 拖曳式行程管理

使用 `@hello-pangea/dnd` 實作拖曳互動，讓使用者能夠直接調整同一天的景點順序，也能將景點移動至其他日期，提升行程編排的操作效率。

### 3. 使用者註冊與 API 存取控管

設計邀請碼註冊機制，並在後端 API 處理資料庫請求前進行環境金鑰驗證，增加系統的存取控管，降低未授權操作與自動化註冊的風險。

### 4. 資料庫架構調整

將原本用於測試的輕量型資料庫遷移至 PostgreSQL，以支援正式部署環境中的資料管理及多使用者使用情境。

### 5. Linux 雲端部署

將系統部署至 OCI Ubuntu 主機，使用 Nginx 提供前端靜態檔案服務及反向代理，並透過 Gunicorn 執行 Flask 後端服務，完成前後端與資料庫的部署整合。

## 專案開發方式

本專案由我負責需求規劃、系統功能拆解、前後端整合與部署流程，並運用 AI 協助開發及迭代。

開發過程中，從行程拖曳互動、資料庫架構調整，到 Linux 主機部署與 Nginx 反向代理，逐步完成具備實際使用情境的全端應用程式。

## 健康檢查（供未來 CD 使用）

### 認證資料表與維護（尚未完成部署整合）

新版認證需先由管理者在確認備份及資料庫目標後，手動執行獨立的
`scripts/migrate_auth.py`。以環境變數 `AUTH_MIGRATION_DATABASE_URL` 提供目標連線，
再執行 `python scripts/migrate_auth.py`；不要把連線資訊放在命令列或版本庫。正式 Gunicorn
啟動不會自動執行 migration；本機工具的行為見上方說明。候選 Artifact 白名單已加入認證模組及四個 migration，但正式伺服器的 root-owned Validator 尚須由管理員審查更新；部署及回滾前置作業見 [認證與分享升級](deploy/server/AUTH_UPGRADE.md)。

`AUTH_COOKIE_SECURE` 正式 HTTPS 必須為 `true`，本機 HTTP 才可設為 `false`；前後端
應使用相同主機名稱，並將前端 origin 加入 `ALLOWED_ORIGINS`。新的 Cookie 登入要求先
透過 `/api/auth/csrf` 取得 CSRF token，前端登入與 refresh 會處理此步驟。
`flask --app app cleanup-auth-sessions` 手動清除絕對到期超過 30 天的 session 及其完整
token family；未到清理期限的已使用 token 保留用來偵測重放。資料庫必須已有 migration。
Rotation 回應永久遺失時，使用舊 token 重試會觸發重放撤銷並需要重新登入。

CNY 的固定備援為 1 CNY = 4.954 TWD，參考 2026-11-28 的 Frankfurter 報價
（[參考頁面](https://www.quarker.net/en/cny-twd/)）；它是可能過時的估算，非即時或實際銀行成交價。
後端保存匯率來源，介面對過期快取與固定備援顯示估算提示；既有歷史金額與來源不會被回填或重算。
其他舊有固定備援也屬估算，並非經即時驗證的報價。

2026-11-29 使用者回報，本機 threading、`debug=False` 且 `use_reloader=False` 時，
Console 未再出現 `Invalid frame header` 或訂閱失敗，多人同步正常。因 debug 與 reloader
同時關閉，此對照無法分辨兩者何者造成先前錯誤。

Socket registry 與鎖僅存在單一程序：撤銷提交完成後，不會再授權新的 Room 操作或
排送受保護事件；撤銷之前已排送或正在網路傳輸的事件無法收回。此保證依賴單一
worker，擴充至多 worker 前須重新設計跨程序撤銷與同步。

- `GET /api/health` 是 liveness check，不需 JWT，也不會連資料庫或外部服務；正常回傳 `200 {"status":"ok"}`。
- `GET /api/ready` 是 readiness check，不需 JWT；以唯讀 `SELECT 1` 探測資料庫連線與基本查詢。成功回傳 `200 {"status":"ready","database":"ok"}`；連線或查詢失敗時回傳 `503 {"status":"not_ready","database":"unavailable"}`。

PostgreSQL 的連線逾時及交易內查詢逾時預設皆為五秒，可用 `HEALTH_CHECK_TIMEOUT_SECONDS`（大於 0 且至多 30）調整。

本機驗證：

```bash
curl -i http://127.0.0.1:5001/api/health
curl -i http://127.0.0.1:5001/api/ready
```

未來 CD 可在程序啟動後輪詢 `/api/health`，再以 `/api/ready` 的 200 作為導流前提；503 應保留或重試。`SELECT 1` 只能確認當下資料庫可執行極小的唯讀 SQL，不能保證所有資料表、遷移狀態、權限、資料內容、外部服務或業務功能正常。

## 建立部署產物

安裝 Git、Node.js 和 npm 後，在專案目錄執行：

```bash
python scripts/package_release.py --ref HEAD --output-dir artifacts
cd artifacts
sha256sum -c travel-app-完整CommitSHA.tar.gz.sha256
```

腳本將 ref 固定解析為 Commit，使用 `git archive` 匯出該版本，在隔離目錄執行 `npm ci` 和 `npm run build`，並將建置程序的 `VITE_API_URL` 設為空字串。未提交的修改不會進入產物。輸出只含後端必要檔案、完整 SHA 的 `REVISION` 與前端 `dist/`，並在封裝前後驗證內容；已存在的同名檔案不會覆蓋。

`dist/` 僅允許 HTML、JavaScript、CSS、SVG、常見圖片及字型等指定副檔名，且不允許隱藏項目或敏感目錄。加入其他靜態資源格式時可能需要更新 `scripts/package_release.py` 的允許清單。檔名及副檔名檢查無法保證檔案內容不含秘密資訊。

壓縮檔及校驗檔無法同時原子發布：若發布第二個檔案失敗，程式會移除本次發布的第一個檔案；若程序或系統在兩次操作之間突然終止，仍可能留下單獨的檔案。遇到這種情況請先人工檢查並移除不完整的一組後再重試。輸出目錄須支援同一檔案系統的 hard link。此腳本只建立產物，不執行部署。

### 伺服器端 Artifact Validator

未來的解壓縮流程前，先在伺服器上驗證上傳產物：

```bash
python scripts/validate_artifact.py \
  --artifact /opt/travel-app/incoming/artifact.tar.gz \
  --revision COMMIT_SHA \
  --sha256 SHA256
```

`COMMIT_SHA` 必須是 40 位小寫十六進位 Commit SHA，`SHA256` 必須是 64 位小寫十六進位摘要。成功時會輸出 `VALIDATION_OK`、revision、摘要、檔案數與未壓縮內容大小；任何拒絕情況均寫入安全的 stderr 訊息並以非零狀態結束。

Validator 是只使用 Python 3.10 以上標準函式庫的獨立腳本。它在 Linux 使用不跟隨最終 symbolic link 的方式開啟來源，拒絕非一般檔案或 hard link，將資料與 SHA256 串流寫入有容量限制的私有快照，並只驗證該快照；不會解壓縮到磁碟，也不會執行 Archive 中任何內容。它僅接受 `scripts/package_release.py` 目前產生的格式：必要後端檔案與 `dist/` 內允許的靜態資源。

限制為：壓縮來源 10 MiB、檔案內容總和 50 MiB、單一檔案 20 MiB、最多 1,000 個 member、路徑最多 512 UTF-8 bytes 與 16 層。完整解壓縮資料流（包含 tar metadata、PAX header 與 padding）另限制為 60 MiB。連結、sparse/特殊 member、路徑穿越、隱藏或敏感 `dist/` 項目、重複或大小寫衝突路徑、損壞 gzip/tar 與 gzip 尾端額外資料都會被拒絕。

SHA256 只證明讀取到的位元組符合提供的摘要，**不驗證發布者身分**。驗證也不會鎖定原始路徑，來源檔案在成功後仍可能被替換；未來部署流程必須對即將解壓縮的同一檔案安全開啟並重新驗證，不能僅信任先前驗證結果。

執行時應使用非 root 帳號，並確保來源檔案的所有父目錄由受信任的管理者控制：`O_NOFOLLOW` 只保護最終路徑元件，不保護可被替換的父目錄。Linux 也使用 `O_NONBLOCK` 避免來源被替換成 FIFO 時開啟阻塞。Validator 逐一檢查 tar 的實體 header、兩個結束零區塊與後續零填充，並限制最多 2,000 個實體 header 及每個 PAX metadata 16 KiB；PAX 僅允許打包所需的 `path` 和 `mtime`。60 MiB 解壓縮資料流限制並不等於程序記憶體上限；正式入口仍須另設執行時間與適當的程序資源限制。

### 安全解壓縮至 staging

```bash
python scripts/extract_artifact.py --artifact /opt/travel-app/incoming/artifact.tar.gz \
  --revision COMMIT_SHA --sha256 SHA256 --staging-dir /opt/travel-app/staging
```

staging 必須預先存在，路徑各層不得是 symbolic link 或 reparse point；Linux 上 staging 必須由有效 UID 擁有，且不允許 group 或 other 存取（正式部署預期 700），不符合時拒絕，不自動更改權限或擁有者。父目錄、執行帳號與同 UID 的其他程序均須受信任：路徑檢查無法消除所有父目錄替換競態，也不防禦任意同 UID 程序。Linux 禁止 root 執行；Windows 依賴受信任的 ACL，工具不修改 ACL。此工具以 Validator 的私有快照完成驗證與解壓縮，兩次使用相同解析及限制，並逐檔核對內容摘要。它在 staging 建立獨立暫存目錄，不採用封存的權限或擁有者，Linux 目錄為 700、檔案為 600；Windows 權限由 ACL 決定，chmod 並不等同 ACL。暫存目錄不是完整安全沙箱。

驗證和寫入完成後，Linux 使用 `renameat2(RENAME_NOREPLACE)` 原子發布為完整 SHA 目錄，Windows 使用不覆寫目標的 rename；不支援的平台或 Linux 核心／檔案系統會安全失敗。並行執行同一版本時只有一個可發布，不會覆寫現有版本。一般失敗會清理本次暫存目錄，但 SIGKILL 或系統突然中止可能留下 `.extract-` 目錄，需由管理者檢查；不自動清理其他版本。此工具不安裝套件、不執行產物或啟動服務。

## 自動化部署

專案透過 GitHub Actions 執行 CI/CD，通過測試並合併至 main 後，
自動建置部署產物並部署至 Oracle Cloud，包含健康檢查與失敗回滾機制。
