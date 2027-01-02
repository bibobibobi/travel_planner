# 認證與分享升級：部署前置作業

本文件是供管理員審查的操作方案，不會執行部署或讀取正式設定。候選版本尚未提交及通過正式 CI。保持 `TRAVEL_CD_ENABLED` 或新增的 `TRAVEL_AUTH_DEPLOY_READY` 非 `true`，禁止合併後自動部署，直到以下阻礙均獲解決。GitHub 的 branch protection 必須將 CI 的 `Frontend checks` 與 `Backend checks` 設為必須通過；Workflow 本身不能替管理員設定 branch protection。

## 必須先解決的回滾阻礙

現有 `deployment_transaction.py` 在新版本健康檢查失敗後會自動切回舊版並啟動服務。`223c000` 不驗證 Session 撤銷，且接受舊式無狀態分享連結；它可能接受使用相同 JWT key 簽發但已撤銷的新版 Access Token。僅在升級前更換一次金鑰不能解決新版運作後的回滾問題。舊連結與角色提升行為亦不能靠新增 schema 阻止。

因此**不得啟用 CD 或允許自動重啟舊版**，直到候選 policy、Controller 與 systemd 守衛完成正式主機同版本隔離環境測試、審查與安裝。不能用手動修改 `current`、刪除 pending transaction 或單純還原舊 `.env` 代替方案。若安全回退無法保證，保持服務停止，使用經驗證的新版修復版本前向恢復。

候選實作以 `/etc/travel-deploy/release-policy.json` 的 root-only 核准清單綁定 revision 與 artifact SHA256，並由 Controller 的切換、restart、transaction rollback、recover 和 forward-repair 檢查。systemd drop-in 在每次啟動前獨立驗證目前 release。缺少、損毀、不安全或不匹配的 policy 均拒絕啟動；未核准的 rollback 會嘗試停止服務並保留 pending transaction。使用者已在隔離環境完成下述 root/systemd 整合測試；這些檔案**尚未在正式機安裝**，不得視為正式防護已生效。

管理員需要安裝經審查、root 所有的 `release_policy.py`、`deployment_controller.py`、`deployment_transaction.py`、`deploy_pipeline.py` 至 `/usr/local/lib/travel-deploy/`（root:root 0644），以及 `travel-release-policy.conf` 至 `/etc/systemd/system/travel.service.d/50-release-policy.conf`（root:root 0644），執行 `systemctl daemon-reload` 並檢查 `ExecStartPre` 已載入。各檔分別安裝，並非整組原子更新；必須在維護窗口停止服務、暫停 CD 並持續排除其他部署後完成及驗證，避免中途載入不一致版本。policy 檔由管理員依經審查的已建置 release `.release-ready` revision／digest 建立，父目錄 root-only、policy 為 root:root 0600；內容格式：`{"version":1,"approved":{"<40位revision>":"<64位artifact SHA256>"}}`。不可將不安全舊版加入清單，也不可將管理權限交給 CI 或服務帳號。執行 migration 或啟動候選版本前，必須完成 Guard 與 policy 的安裝和驗證。

亦須將 `travel-deploy-tmpfiles.conf` 安裝為 `/etc/tmpfiles.d/travel-deploy.conf`（root:root 0644），由 tmpfiles 建立 `/run/travel-deploy`（root:root 0700）。Controller 只在持鎖的受控重啟期間建立短暫 permit；guard 在 pending transaction 時要求 permit 內 PID 與 `/proc` 啟動時間仍相符。主機重開機後 `/run` 的 permit 消失，故 pending transaction 不會自行啟動服務；管理員需調查並用受控 recovery。未能確認 tmpfiles、權限或 systemd 實際載入時停止。

本節下方為歷史升級命令。包含生命週期工具的新版本請先按 [LIFECYCLE.md](LIFECYCLE.md) 完成整組工具更新，包含 release_archive、release_capacity、release_lifecycle、Receiver、Builder、Controller、交易與備份 guard，再核對 Guard 與政策。勿混用歷史命令逐檔覆寫。

僅在隔離驗證通過、來源檔置於已核實 root 擁有且非特權帳號不可寫的 `$TRUSTED_SOURCE`，且維護窗口無其他部署或備份持鎖時，管理員可依序安裝以下候選檔；實際執行前先備份既有檔案並核對 checksum、owner、mode。`deployment_health.py` 不在此更新清單中：

```sh
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/release_policy.py" /usr/local/lib/travel-deploy/release_policy.py
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/deployment_transaction.py" /usr/local/lib/travel-deploy/deployment_transaction.py
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/deployment_controller.py" /usr/local/lib/travel-deploy/deployment_controller.py
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/deploy_pipeline.py" /usr/local/lib/travel-deploy/deploy_pipeline.py
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/travel-deploy-tmpfiles.conf" /etc/tmpfiles.d/travel-deploy.conf
sudo install -o root -g root -m 0644 "$TRUSTED_SOURCE/deploy/server/travel-release-policy.conf" /etc/systemd/system/travel.service.d/50-release-policy.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/travel-deploy.conf
sudo systemctl daemon-reload
sudo systemctl show travel.service -p ExecStartPre
sudo stat -c '%U:%G %a %n' /run/travel-deploy /etc/systemd/system/travel.service.d/50-release-policy.conf
```

目標的父目錄必須事先確認存在、root 擁有且不允許非特權寫入；不得以 `install -d` 盲目改變既有目錄。以 `sha256sum`／`cmp` 核對安裝後每個檔案與已審查來源的位元組；若不符即停止。此順序須搭配完整測試及維護窗口，未通過前不得在正式機執行。

候選首次啟動使用 `sudo /usr/bin/python3 -E -s -B /usr/local/lib/travel-deploy/deployment_controller.py maintenance-activate "$REVISION"`；若部署失敗而無核准的舊版，必須保持服務停止與 pending transaction。管理員可在確認服務停止後，用 `deploy_pipeline.py --prepare-repair` 預建經核准的修復 release，再執行 `sudo /usr/bin/python3 -E -s -B /usr/local/lib/travel-deploy/deployment_controller.py forward-repair "$REPAIR_REVISION"`。Controller 持 lifecycle lock，先持久記錄修復目標，健康檢查通過才清除 pending；不得手動修改 state 或 current。這些命令僅供隔離驗證，尚未批准正式執行。

使用者已在獨立 WSL 2 Ubuntu 22.04.5 LTS、Python 3.10.12，使用真正 root/systemd 完成以下測試：

```sh
python3 tests/test_floor_unittest.py
python3 tests/test_prepare_unittest.py
sudo bash deploy/server/test-floor-systemd.sh "$PWD"
bash deploy/server/test-deployment-linux.sh "$PWD"
bash deploy/server/test-pipeline-linux.sh "$PWD"
bash deploy/server/test-pipeline-linux.sh "$PWD" --recovery-only
```

使用者確認的成功輸出依序為 `FLOOR_SYSTEMD_GUARD_OK`、`DEPLOYMENT_INTEGRATION_OK`、`PIPELINE_INTEGRATION_OK` 和 `RECOVERY_INTEGRATION_OK`。測試在隔離 unit、帳號、bind mount 與複製後改為測試路徑的 guard 中驗證 Controller、回滾、恢復及預建流程；**不可在正式主機執行這些測試**。Migration 部分完成的交接採狀態模擬，並非實際資料庫 migration。真正主機重開機、正式機安裝後的啟動與權限、備份還原演練及正式 migration 交接仍須另行驗證；隔離測試結果不能取代它們。

使用者提供的正式 Validator SHA256 `0b99dd5fe16ea5f296c86257eaae66c97cf687d07783710278cd4ce80a15055c` 與 `223c000` Git blob 換成 CRLF 後相符；Git blob 的 LF SHA256 為 `881dc10f22ee7616a0c1e40e89f6548370b1a857176daca5a19a3506c99245fb`。正式 Extractor 亦與相同 blob 的 CRLF 相符。這只證明位元組吻合該轉換，並不能推定實際安裝過程。Windows 工作目錄 raw SHA 不代表提交後的 LF digest。使用者提供的 `deployment_health.py` digest 與現有 Git 歷史的 LF／CRLF 皆未吻合，須先取得該非秘密程式碼只讀比對，不得直接覆蓋。

候選 `deploy_pipeline.py --prepare` 只供 root 管理員手動操作：它持有原有 lifecycle lock，拒絕 pending transaction，驗證 artifact 後建置 release，不呼叫部署、切換或啟停服務。隔離 Linux root 整合測試已通過；正式機尚未安裝，不應在正式機使用尚未安裝的候選工具。完成審查及正式機安裝驗證後，管理員可從受信任的 artifact 來源提供固定 revision 和 digest，以 stdin 格式執行（`$REVISION`、`$DIGEST` 和 `$ARTIFACT` 由管理員事先確認；不可包含秘密）：

```sh
{ printf '%s %s\n' "$REVISION" "$DIGEST"; cat -- "$ARTIFACT"; } | sudo /usr/bin/python3 -E -s -B /usr/local/lib/travel-deploy/deploy_pipeline.py --prepare
```

`PREPARE_OK` 只代表驗證及建置完成，並不批准執行 migration、部署或啟動服務；不擴大部署帳號 sudo 權限。現階段安全回退與預建交接仍未完整，繼續保持 CD 停用。

## 伺服器與交付

核對實際服務、部署 controller 狀態、Nginx、Python 3.10 和 PostgreSQL 14；`deploy/server/INSTALL.md` 的歷史 revision 不代表現在正式狀態。檢查 lifecycle lock、排程與部署狀態，不輸出 `.env` 或資料庫連線。保留 root-only 管理工作階段，確認已備份資料庫、uploads、現有 release 與 root 工具，並在隔離環境演練還原。

新版 artifact 的精確白名單增加 `auth_backend.py` 和 `scripts/migrate_auth.py`、`scripts/migrate_expense_rates.py`、`scripts/migrate_trip_invitations.py`、`scripts/migrate_pending_map.py`。本機工具、資料庫與環境檔不在白名單。server-side extractor 從 `/opt/travel-app/tools/` 匯入 validator；現有 root-owned `/opt/travel-app/tools/validate_artifact.py` 必須由管理員用經審查、可追溯到最終 commit 的同名候選檔更新。`extract_artifact.py` API 未變，但應比對已安裝版本並以兩者組合執行隔離驗證。歷史升級當時的 Release Builder 不需更新，生命週期版本則需整組更新；Controller 則必須與前述 Policy、Transaction 及 Pipeline 候選模組一併更新並驗證。若現有檔案不同於已審查基線，停止調查。新的 validator 不再接受缺少新增必要檔的舊 artifact；現有 release 的安全回滾問題也不能靠保留舊 validator 解決。

以下僅供管理員確認備份與授權後，在無部署工作持鎖的維護窗口執行；`<verified-source>` 必須是經獨立審查、校驗並由 root 控制的最終 commit 來源，不可直接使用可被非特權帳號修改的工作目錄：

```sh
sudo sha256sum /opt/travel-app/tools/validate_artifact.py <verified-source>/scripts/validate_artifact.py
sudo stat -c '%U:%G %a %n' /opt/travel-app/tools/validate_artifact.py /opt/travel-app/tools/extract_artifact.py
# 先將原版備份到 root-only 位置，並記錄其 digest、owner、mode。
sudo install -o root -g root -m 0644 <verified-source>/scripts/validate_artifact.py /opt/travel-app/tools/validate_artifact.py
sudo cmp <verified-source>/scripts/validate_artifact.py /opt/travel-app/tools/validate_artifact.py
sudo stat -c '%U:%G %a %n' /opt/travel-app/tools/validate_artifact.py
```

需使用最終 commit 的 artifact、可信來源取得的 SHA256 和 revision，在獨立 staging 以安裝後的 validator／extractor 驗證；SHA256 只證明位元一致，不證明來源身分。不得把 migration 工具設為自動執行或授予部署帳號額外資料庫權限。

## 維護窗口、備份與 migration

停止用戶寫入及 Socket 服務、確認沒有尚在執行的工作，再備份 PostgreSQL 和同一時間點的 uploads；備份須包含 schema、角色所需權限、資料、版本及校驗資訊。使用受限帳號及 root-only 位置，不把密碼放在命令列或日誌。先在獨立資料庫演練 `pg_restore`、抽樣帳號／分享／金額／圖片並確認可讀，不以備份成功訊息代替還原測試。記錄備份完成時刻及寫入停止時間。資料庫與 uploads 的快照不一致會造成圖片遺失或孤兒；還原舊快照也會失去快照後寫入資料。

生命週期版必須在第一筆 migration 前執行 `release_lifecycle.py invalidate-db migration`，資料庫還原前執行 `invalidate-db restore`。依 [LIFECYCLE.md](LIFECYCLE.md) 確認資料庫世代已更新，並持續排除其他部署。若部分 migration 已提交，舊相容性證據仍保持失效。

四個工具均使用 SQLAlchemy 獨立交易、結構及版本驗證、可重跑；正式 migration **不使用 `db.create_all()`**。以受信任 artifact 對應的受限環境、經管理員確認只指向目標資料庫的設定，依序人工執行：

1. `scripts/migrate_auth.py`：`auth_schema_version`、`auth_session`、`refresh_token` 及索引。
2. `scripts/migrate_expense_rates.py`：`expense_rate_schema_version` 與 nullable `expense.rate_source`；不重算歷史金額。
3. `scripts/migrate_trip_invitations.py`：`trip_invitation_schema_version`、`trip_invitation` 與索引。
4. `scripts/migrate_pending_map.py`：`pending_map_schema_version` 及可為 NULL 的 `item.pending_map_token`。既有行程保留原值，停止舊版寫入及背景解析後再切換版本。

每個工具讀取 `AUTH_MIGRATION_DATABASE_URL`；由受信任的執行環境注入，不放入指令列或版本庫。失敗即停止，不執行下一步；保留錯誤與 transaction 狀態，檢查已完成的版本及結構。各工具的 transaction 彼此獨立。後續工具失敗不會自動撤銷前面已提交的 migration。維護窗口中可修復後重跑；需要整體還原時，依驗證過的資料庫備份還原至隔離資料庫，評估資料損失後再由管理員決定正式恢復。不可假設 migration 反向刪除安全。

目前正式服務的 `EnvironmentFiles` 查詢沒有輸出，因此不能假設 systemd 使用 `EnvironmentFile` 或直接採用本機 `.env` 啟動方式。管理員應先私下審查 service unit、drop-in 與實際啟動包裝程式，僅回報載入機制、檔案路徑及權限，不輸出任何變數值；確認後才制定並在隔離環境驗證 migration 身分與連線的注入命令。**目前不提供可直接執行的正式 migration 命令。**

上述命令需要 migration 身分具備 PostgreSQL DDL 權限；若正式服務帳號只具備 DML 權限，使用另行審查的短期管理身分與受限環境，不授予服務或 CI 長期 DDL 權限。systemd journal 和備份均需限制存取，不記錄環境變數。現有自動 pipeline 會接續啟動新服務，並無人工 migration 暫停點；候選 release 的安全預建及維護窗口交接必須另行驗證，未確認前不可啟用 CD。

四項 schema 新增是非破壞性，但舊版的認證／分享行為不安全；為取得一致備份和避免雙版本同時寫入，四項均在停止正式服務後執行。新程式部署後舊瀏覽器必須重新登入；舊 JWT 不能當新版 Session 使用。舊分享連結新版一律拒絕。更換金鑰前先規劃所有服務及使用者登出影響，不得輸出或複製實際秘密。

## 正式設定與驗證

`DATABASE_URL` 指向正式 PostgreSQL；`JWT_SECRET_KEY`、`SECRET_KEY` 為不同的高熵持久秘密；`INVITE_CODE`、`GEMINI_API_KEY`、`FXRATES_API_KEY` 依實際功能配置。`AUTH_COOKIE_SECURE=true`，`ALLOWED_ORIGINS` 精確列出 HTTPS 網站 origin（含 scheme／必要 port，不含路徑或 wildcard）；`SOCKETIO_ASYNC_MODE=gevent`，沿用單一 gevent worker 與既有 `OriginCheckedGeventWorker`。前端 build 的 `VITE_API_URL` 必須為空以使用同源 `/api`。Nginx 保持 HTTPS，代理正確 Host／Origin、`/api/`、`/socket.io/` 並支援 Upgrade。Session Access Token 20 分鐘、絕對期限 14 天；Refresh Cookie 為 host-only、HttpOnly、Secure、SameSite=Lax、Path=/api/auth/；CSRF cookie 為 host-only、HttpOnly、Secure、SameSite=Lax、Path=/api/，bootstrap token 與 Origin 均需驗證。實際限制應以程式碼為準。

升級完成後先檢查 loopback `/api/health`、`/api/ready`，再驗證 HTTPS、登入／刷新／登出、既有旅程及圖片、分享權限與 Socket。控制器既有健康探測只檢查固定狀態與首頁，不能證明登入、CSRF 或資料安全。維持維護狀態直到驗收通過；故障時停止服務、保留 controller 狀態及安全日誌，依上述回滾阻礙處理。
