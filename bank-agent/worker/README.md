# 帳小簿銀行同步：Cloudflare Worker 版（一鍵同步・Cloudflare Queues）

不用開電腦，在帳小簿 App「更多 → 銀行同步」按一下 **「一鍵同步」**，由你自己的 Cloudflare Worker 透過 **Cloudflare Queues** 逐家登入網銀／行動銀行，把近三個月的明細和餘額寫進你的帳小簿雲端資料，頁面會即時顯示各銀行進度並自動刷新。

支援全部 8 家銀行：**玉山銀行（`esun`）**、**星展銀行（`dbs`）**、**中國信託（`ctbc`）**、**永豐銀行（`sinopac`）**、**台新銀行（`taishin`）**、**台北富邦銀行（`fubon`）**、**聯邦銀行（`ubot`，個人網銀 `www.ubot.com.tw`）**、**國泰世華銀行（`cathay`）**。

預設只由 App 手動觸發（`crons: []` 不排程）；`ZXB_BANKS` 留空時，Worker 會自動偵測你在 Cloudflare Secrets 設定了哪幾家銀行，有設的都會在按「一鍵同步」時依序同步。

## 運作方式

```
帳小簿 App「銀行同步」→ 按「一鍵同步」（帶上帳小簿 Supabase 登入 JWT）
   └─ Worker POST /sync → 寫入進度並排入 Cloudflare Queue（立即回傳 202）
        └─ Queue Consumer（max_batch_size=1, max_concurrency=1）
             ├─ 逐家執行：每家獨立配額、兩家瀏覽器型銀行間隔 20 秒、不自動重試失敗登入
             ├─ 遇 Browser Run 429 容量不足：延遲自動重排（最多 3 次）
             └─ 寫入你自己的帳小簿雲端（Supabase，和 App 同一個帳號與 RLS 權限）
```

- 連線程式和電腦版是同一份（`bank-agent/lib/*.mjs`），只是瀏覽器從本機 Edge 換成 Cloudflare Browser Run（`src/browser.mjs`）；中信維持直接呼叫行動銀行 API。
- 每次同步都開全新的雲端瀏覽器，不保存 cookie，讀完就關掉。
- 寫到雲端的只有日期、金額、說明和**帳號末四碼**（說明裡的長串數字最多留末五碼）；Worker 版不會另存銀行原始資料（沒有 `raw-*.json`）。
- 帳號或密碼被銀行拒絕或遇到未知驗證畫面時，會立即**暫停**該銀行（避免網銀被鎖），並在 App 顯示原因與「解除暫停並同步」按鈕。

## 安全須知（請先讀）

- 銀行帳密以 **Cloudflare Secrets** 加密存放在你自己的 Cloudflare 帳號裡，帳小簿前端不會儲存任何銀行密碼。請替 Cloudflare 帳號開啟兩步驟驗證。
- Worker 啟用 `workers_dev: true` 供你的 App 呼叫，並受兩層保護：
  1. **CORS 來源白名單**：預設僅允許 `https://gshihwei.github.io` 與 `localhost`（自架其他網域請設 `ZXB_ALLOWED_ORIGINS`）。
  2. **身分驗證**：自動驗證帳小簿 App 帶上的 **Supabase Access Token（JWT）**，且登入 Email 必須完全符合 `ZXB_EMAIL`（只有你自己能觸發）；亦保留 `ZXB_SYNC_TOKEN` 供命令列使用。
- 從 Cloudflare 機房登入，部分銀行可能因海外 IP 觸發簡訊／Email 驗證或擋連線。`ZXB_BROWSER_LOCATION` 可指定地區（如 `TW`），但需 Cloudflare 帳號具 geoegress 權限，否則會 403，故預設留空。
- 永豐、台新、台北富邦、聯邦在 Worker 端**不使用 AI 辨識驗證碼**（`src/manual-login.mjs`）：開啟網銀並帶入帳密後，會將驗證碼圖片暫存至 KV 傳回帳小簿畫面，由你親手看圖輸入並送出（支援「換一張」與「略過這家」）。一鍵同步全部時會先跑完玉山／星展／中信，再依序顯示需輸入驗證碼的銀行。

## 首次部署步驟

需要 Node.js 22 以上與一個個人 Cloudflare 帳號（免費方案即包含 Workers、KV、Queues、Browser Run 與 Workers AI，每日有免費額度）。

### 方式一：一鍵批次設定（推薦）

`push-secrets.mjs` 會自動檢查並建立 Queue、完成首次部署、從 `js/sync-config.js` 與本機電腦版加密檔（`%APPDATA%\zhangxiaobu-bank\secrets.dat`）帶入已設定的銀行帳密，並透過 `wrangler secret bulk` 的 stdin **一次批次上傳**（不寫明文暫存檔、不印出任何密碼）：

```bash
cd bank-agent/worker
npm install
npx wrangler login
npm run push-secrets
```

### 方式二：手動逐一執行

```bash
cd bank-agent/worker
npm install
npx wrangler login

# 1. 建立 Cloudflare Queue（首次部署前必做一次）
npx wrangler queues create zxb-bank-sync

# 2. 先部署一次 Worker，讓 Cloudflare 建立 zxb-bank-agent 與 KV STATE
#    （還沒設 Secrets 前沒有排程、也不會通過驗證，先部署是安全的；未先部署就跑 secret put 會出現 Worker not found）
npx wrangler deploy

# 3. 帳小簿雲端帳號（URL 與 publishableKey 同 js/sync-config.js）
npx wrangler secret put ZXB_SUPABASE_URL
npx wrangler secret put ZXB_SUPABASE_KEY
npx wrangler secret put ZXB_EMAIL
npx wrangler secret put ZXB_PASSWORD

# 4. 設定要同步的銀行帳密（支援全部 8 家；設了哪幾家就自動同步哪幾家）
# 玉山
npx wrangler secret put ZXB_ESUN_USERID
npx wrangler secret put ZXB_ESUN_ACCOUNT
npx wrangler secret put ZXB_ESUN_PASSWORD

# 星展
npx wrangler secret put ZXB_DBS_ACCOUNT
npx wrangler secret put ZXB_DBS_PASSWORD

# 中信
npx wrangler secret put ZXB_CTBC_USERID
npx wrangler secret put ZXB_CTBC_ACCOUNT
npx wrangler secret put ZXB_CTBC_PASSWORD

# 永豐／台新／台北富邦／聯邦／國泰世華（將 <BANK> 換成 SINOPAC、TAISHIN、FUBON、UBOT、CATHAY）
npx wrangler secret put ZXB_<BANK>_USERID
npx wrangler secret put ZXB_<BANK>_ACCOUNT
npx wrangler secret put ZXB_<BANK>_PASSWORD

# （備註：wrangler secret put 會自動生效，不需重複 deploy；若之後有改程式碼或 wrangler.jsonc 再跑 npx wrangler deploy）
```

部署完成後，記下終端機顯示的網址（例如 `https://zxb-bank-agent.<你的子網域>.workers.dev`）。

## 在帳小簿 App 設定「一鍵同步」

1. 確認 App 已登入「設定 → 雲端同步」（與 Worker 的 `ZXB_EMAIL` 相同）。
2. 打開「更多 → 銀行同步」，點右上角 **「一鍵同步」**（或 **「設定」**）。
3. 貼上你的 Worker 網址（存取權杖欄位留空即可，自動使用帳小簿登入驗證），點 **「儲存並測試連線」**。
4. 測試成功後，之後只要按一下 **「一鍵同步」**，Worker 就會透過 Cloudflare Queues 逐家同步所有銀行，頁面即時顯示進度並在每家完成時自動更新明細！
   - 若有開啟「設定 → 偏好 → 偏好同步」，Worker 網址會自動同步到你的手機與其他裝置，不需重複貼上。
   - 每家銀行卡片右上角也可單獨按 **「同步」**，節省 Browser Run 每日額度。

## 中信：核准 Worker 這個裝置（第一次）

中信不開瀏覽器，直接呼叫行動銀行 API；首次登入時中信會要求核准這台虛擬裝置：

- **直接在 App 內核准（推薦）**：在「銀行同步」的中信卡片或「連線設定」點 **「核准中信裝置」**，於手機中信 App 按「確認」；若收到 Email 四位數驗證碼，直接輸入畫面上的驗證碼欄位送出即可。
- **或用命令列**：設定 `ZXB_SYNC_TOKEN` secret 與本資料夾 `.dev.vars` 後執行 `node approve-ctbc.mjs https://<worker 網址>`。

## HTTP 路由一覽

所有路由皆接受 Supabase JWT 或 `Authorization: Bearer <ZXB_SYNC_TOKEN>`：

| 路由 | 用途 |
|---|---|
| `POST /sync` | 排入 Cloudflare Queue 同步全部已設定銀行（回傳 `202` 與 `run` 狀態；若已有同步進行中回傳 `200` `alreadyRunning`） |
| `POST /sync?bank=esun` | 只排入單家銀行（可搭配 `&full=1` 分批回查最久紀錄） |
| `POST /sync?bank=ctbc&approve=1` | 即時等待中信 App 核准或 Email 驗證碼（不進 Queue） |
| `POST /challenge` | 送出使用者手動輸入的圖形驗證碼（`action: submit / refresh / skip`） |
| `POST /cancel` | 停止目前佇列中尚未執行的銀行 |
| `POST /otp?bank=ctbc` | 傳入中信四位數 Email 驗證碼（純文字 body） |
| `POST /resume?bank=<銀行\|all>` | 解除暫停狀態（支援單家或 `all`） |
| `GET /status` | 回傳已設定銀行清單、各銀行暫停／上次結果與目前 Queue 執行進度 |

## 本機開發與檢視記錄

```bash
npx wrangler tail               # 即時檢視線上 Worker 與 Queue 執行記錄
npm run check                   # 打包檢查（--dry-run，不部署）
npx wrangler dev --remote       # 本機遠端開發
```
