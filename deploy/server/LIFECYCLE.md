# 發布版本生命週期管理

候選工具須經審查及另行核准才可安裝。以 root 在既有維護窗口人工操作，保持 CD 停用。所有管理命令共用 /opt/travel-app/.lifecycle.lock，鎖逾時表示有其他操作，等待完成後重新規劃。

## 操作

使用固定位置的系統 Python 與 root 控制的工具。請先核對程式、政策、備份和歷史來源。以下命令中的變數由管理員填入完整值。

```bash
tool=/usr/local/lib/travel-deploy/release_lifecycle.py
sudo /usr/bin/python3 -E -s -B "$tool" status
sudo /usr/bin/python3 -E -s -B "$tool" plan
sudo /usr/bin/python3 -E -s -B "$tool" archive "$PLAN_SHA256"
sudo /usr/bin/python3 -E -s -B "$tool" verify "$REVISION"
sudo /usr/bin/python3 -E -s -B "$tool" restore "$REVISION"
sudo /usr/bin/python3 -E -s -B "$tool" recover
sudo /usr/bin/python3 -E -s -B "$tool" recover-history
sudo /usr/bin/python3 -E -s -B "$tool" invalidate-db migration
```

status 和 plan 只讀取資料，輸出 JSON，容量單位為 bytes。versions 以完整 commit SHA 為鍵，列出位置、大小、核准、保護原因、資料庫相容性及直接回滾資格。archive_advice 提醒檢查封存增長。plan 額外列出候選、搬移後的 releases 可用額度與剩餘缺口。blockers 非空或 remaining_shortfall 大於零時先排除原因。核准前確認 candidates、manifests、policy_sha256 與證據來源。人工輸入該次 plan_sha256 才會執行。首次搬移前會在鎖內預檢整批版本，包含每份清單的 16 MiB 上限、內容、引用、目的地、主機與 inode 預算。搬移前逐版再核對，已完成的項目會保留單筆事件。

verify 逐檔比對內容 SHA-256、inode、權限、擁有者、時間、大小及連結文字。shared 連結只記錄目標。既有批次依 archive.json 核對，新增批次還會核對獨立事件紀錄。未具建置標記的舊樹可查驗清單，restorable 為 false。restore 檢查原位置、容量、原始套件、樹及現行政策，原子搬回原路徑。相同 SHA 封存期間，Pipeline 會在寫入新快照前拒絕該請求。復原後依原有核准、備份、migration 及健康檢查流程重新發布。

## 初始化及保護

先人工核對可信備份裡的 deployment-state.json、歷史核准政策、已驗證的備份 SHA256SUMS 及當時的服務紀錄。若只能確認 current、previous，請停止封存，等到有三個不同的可信正式啟用版本。勿用檔案時間、Git 順序或核准清單推定曾啟用。管理員將已核對的證據寫入 deployment-state/history-evidence.json，root:root 0600，來源欄應記錄對應的備份識別及驗證摘要。

```json
{
  "source": "verified deployment backup 20261231-190004 SHA256 62eb6514f417b145ef146634e71ddf2f6e88017f791b05aad8fb06c5df668ed3 and state 20270101 SHA256 7aef3029443b843e47bf0db81415cfb4cbaebff7992e4d0a9daa362a9ac84fc6",
  "deployments": [
    "d441736e20afe61ec6898f2cda444a716bf7aa87",
    "0b16c4efd79a764617fe0df8b8a441fba16bfb57",
    "1591b9d0b22025e72e4b294eaa8c380a38b121b3"
  ],
  "pins": [
    "1591b9d0b22025e72e4b294eaa8c380a38b121b3",
    "0b16c4efd79a764617fe0df8b8a441fba16bfb57",
    "d441736e20afe61ec6898f2cda444a716bf7aa87",
    "fe7b74c3ee4d30bfa44cae9b93ee5785bc4431e4",
    "99247df98c4aabf2fde490c98bfb3fa0391cc402",
    "4ee049b494552afa6cd1856e17e13888ed7b61bc"
  ],
  "unapproved": []
}
```

以上為盤點當時的範例，正式使用前須重新核對。只使用已證實的三版初始化。79ab285 已核准且為封存候選，未取得成功啟用證據，因此不列入 deployments。pins 是持續保護名單，請納入所有服務、隔離測試、維護用途中未由工具辨識的引用。unapproved 僅列出經人工確認從未核准且無引用的版本。工具會掃描指定設定目錄、已載入 systemd 服務及程序路徑，動態組合的路徑、外部排程及其他設定需由管理員核對。不能排除未知引用時先停止操作。

```bash
sudo /usr/bin/python3 -E -s -B "$tool" init-history "$EVIDENCE_SHA256"
```

輸入已獨立核對的證據檔 SHA-256。初始化要求現況吻合最近兩筆且最近三個不同版本都通過驗證。歷史按健康切換順序追加，重用現行版及失敗回滾不新增啟用紀錄。前一次正式啟用及最近兩個不同的已核准歷史版本均受保護。管理員預建會在建置前寫入 prepared-<SHA>.json，啟用成功才解除。中斷或失敗時保留保護紀錄。若預建被放棄，需先核對原始套件與操作紀錄，再由管理員在鎖內另行處理該保護紀錄。

每次成功啟用都在 release-history.json 追加完整 SHA 和唯一 activation_id，並更新 database_generation。初始化會為已核對的當前狀態建立識別碼，舊歷史缺少的識別碼保留為 null。A → B → A 會產生不同的識別碼，重用同版及失敗回滾不會追加紀錄。

database-compatibility.json 為 root:root 0600 的獨立相容性證據。由管理員核對資料庫結構、備份、政策及回滾演練後，填入 status 的現行 SHA、啟用識別碼與資料庫世代，例如

```json
{"current":"完整現行 SHA","activation_id":"當前 32 位識別碼","database_generation":"當前 32 位世代","compatible":["完整目標 SHA"],"evidence":"已核對的 migration 與回滾演練識別"}
```

三項識別值必須同時吻合，舊格式、缺欄或過期證據均回報 unknown。任何資料庫變更前先在排除其他發布的維護窗口執行 invalidate-db，依操作選 migration、restore、schema-change 或 other。確認 status 的 database_generation 已改變且 direct_rollback 為 false，才可執行變更。若變更中途失敗、回退或回復同一 SHA，仍須重新驗證。工具無法觀測外部資料庫操作，維護程序必須在第一筆變更前完成此步驟。若還原部署狀態備份，恢復服務前須重新核對歷史並使資料庫世代失效。

## 容量

releases 上限 3 GiB，未知版本預留 2 × 600 MiB 加 64 MiB，共 1,264 MiB。主機可用空間另計 700 MiB 下限、三份 600 MiB 建置樹、64 MiB 餘裕及 10 MiB 接收上限，合計 2,574 MiB。inode 預算 3 × 100,000 加 4,096。預檢採保守上界，實際建置仍逐階段檢查。搬移與復原在同一檔案系統執行，主機可用磁碟與 inode 幾乎不變。封存總量持續增加時，請規劃獨立備份及儲存空間。

依 2027-01-01 盤點，三個優先候選依序為 9430ee6、794f7b6、79ab285。搬移後估計可用額度 1,417.25 MiB，扣除建置預算約餘 153.25 MiB。檔案時間只用於候選排序。核准政策、保護名單及容量變化後應以最新 plan 為準。

## 中斷及錯誤處理

- 歷史或封存交易未完成時，先停止其他操作。recover 只核對持久紀錄和實際位置，確認已完成或取消未搬移的單筆。它不會繼續封存下一版。若已核准的批次只有部分完成，重新確認保護狀態後可重送原摘要。已完成的項目會先驗證再跳過。
- 兩端都存在、都缺失、清單不符、資料損壞或路徑不可信時，保留原始目錄與紀錄。依備份及事件核對完整 SHA、檔案摘要和 inode，交由管理員確認後再處理。不得直接移除 pending 或手改 current。
- 部署交易的 recover 和 recover-uncertain 仍使用原 Controller。history-pending.json 由生命週期 recover-history 處理。此時正常發布、預建、Builder、Receiver、封存、備份與啟動守門都會拒絕操作。管理員先檢查 current、previous、交易、歷史和服務健康，工具會重新驗證兩版的核准及版本樹。若主機重啟後服務已停止，另用 recover-history --stopped，須證明服務完全停止、無 job、cgroup 為空及 current 符合已完成健康檢查的目標。對帳完成後再依正常管理流程啟動服務並驗證健康。任何不一致都保留 pending。
- 遇到主機空間或 inode 不足時，容量規劃會阻擋封存。先處理儲存資源，再重跑 plan。目錄或設定檔無法讀取時先排除原因。

## 工具安裝與回退

僅限另行核准的維護窗口。先確認現有工具與候選來源的 SHA-256、LF、root 所有權和 mode，保留經驗證的設定備份。確認無待處理交易、預建、備份或發布，限制其他管理員同時操作。root 持有原 lifecycle lock。保持原鎖 inode、執行中的服務、systemd 設定、SSH、sudoers、資料庫及核准政策。整組工具包含新版 release_policy.py，既有 ExecStartPre 路徑維持原值。先核對 /root/travel-release-archive 為 root:root 0700 的實體目錄，且與 releases 位於同一檔案系統。新安裝且確認目錄不存在時才以 root 建立，既有封存須先核對批次與清單。以同一檔案系統的 root 管理目錄暫存完整工具集。依 INSTALL.md 的來源表複製全部 Python 模組，包括三個新增模組與 Backup V6 輔助工具，逐個核對檔案與權限。切換前先在候選目錄執行匯入及 CLI 說明測試。

```bash
/usr/bin/python3 -E -s -B -c 'import deploy_pipeline, deployment_controller, release_builder, release_lifecycle, travel_backup_guard'
/usr/bin/python3 -E -s -B release_lifecycle.py --help
```

使用 Linux renameat2 的 RENAME_EXCHANGE 原子交換兩個完整目錄，保留舊目錄。以下範例僅限已核准的固定目錄，以 root 在持鎖工作階段執行。預先確認兩個目錄的 inode、來源、權限、磁碟與版本，切換後核對結果。

```bash
/usr/bin/python3 -I -B - <<'PY'
import ctypes, os
from pathlib import Path
parent = Path('/usr/local/lib')
a, b = parent / 'travel-deploy', parent / 'travel-deploy.staged'
for p in (parent, a, b):
    st = p.lstat()
    assert p.is_dir() and not p.is_symlink() and st.st_uid == 0 and not st.st_mode & 0o022
    assert st.st_dev == parent.stat().st_dev
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(a), -100, os.fsencode(b), 2):
    raise OSError(ctypes.get_errno(), 'exchange failed')
fd = os.open(parent, os.O_DIRECTORY | os.O_RDONLY)
try:
    os.fsync(fd)
finally:
    os.close(fd)
PY
```

切換後在正式工具目錄重跑匯入測試，核對新版政策守門與備份 guard。比對交換前後的 current、服務 MainPID、工作目錄、deployment-state.json、release-policy.json 及健康檢查。核對資料庫遷移版本及 readiness，僅使用唯讀查詢。若匯入失敗，先確認目前目錄實際版本，再交換回舊目錄並驗證舊工具。若交換結果未知，先核對 inode 與完整檔案摘要。舊工具無法理解封存與歷史紀錄，且不會阻擋未完成的生命週期交易。首次寫入新紀錄前可以原子交換回退。使用新工具後如需回退，須先完成對帳、確認可回滾版本全部可用，並阻止任何已封存 SHA 透過舊流程重建。保留所有事件、備份和原始套件。若無法確認上述條件，保持發布暫停並繼續使用相容的新工具修復。

## 隔離驗收

在 Linux 原生測試目錄與獨立虛擬環境執行。準備可信 1591b9d 基準目錄，另用一份候選工作樹。systemd 測試會建立短期測試帳號、unit 與 bind mount，勿在正式主機執行。

```bash
ruff check .
python -m pytest -q tests
sudo env PATH="$VIRTUAL_ENV/bin:/usr/bin:/bin" bash deploy/server/test-lifecycle-linux.sh "$PWD" "$BASELINE"
bash deploy/server/test-pipeline-linux.sh "$PWD"
bash deploy/server/test-release-linux.sh "$PWD"
bash deploy/server/test-deployment-linux.sh "$PWD"
bash deploy/server/test-receiver-linux.sh "$PWD"
bash deploy/maintenance/test-backup-linux.sh "$PWD"
```

生命週期測試須輸出 TOOL_SWITCH_RECOVERY_OK 與 LIFECYCLE_TEST_OK。完整 Pipeline 測試須輸出 LIFECYCLE_INTEGRATION_OK 與 PIPELINE_INTEGRATION_OK。測試中的系統服務與資料庫均為隔離環境。
