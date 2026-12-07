# 帳小簿銀行同步：Cloudflare Worker 版（玉山、星展、中信）

不用開電腦，每天由 Cloudflare 自動登入**玉山銀行**、**星展銀行**與**中國信託**，把近三個月的明細和餘額寫進你的帳小簿雲端資料。App 的「更多 → 銀行同步」和電腦版看到的一樣，App 本身不需要更新。

已實測的是玉山、星展（中信需先核准裝置）；其他五家見下面「尚未實測」。任何銀行要求簡訊／Email 驗證時，請改用電腦版 `node cli.mjs sync <銀行>`。

## 運作方式

```
Cloudflare Cron（每天 08:30）
   └─ Worker ──Browser Run（雲端 Chrome）──登入──> 玉山／星展網銀
         └─ 寫入你自己的帳小簿雲端資料（Supabase，和 App 同一個帳號、同一套權限）
```

- 連線程式和電腦版是同一份（`bank-agent/lib/esun.mjs`、`dbs.mjs`），只是瀏覽器從本機 Edge 換成 Cloudflare Browser Run（`src/browser.mjs`）。
- 每次同步都開一個全新的雲端瀏覽器，不保存 cookie，讀完就關掉。
- 寫到雲端的內容和電腦版完全相同：日期、金額、說明和**帳號末四碼**。Worker 版**不會**另存銀行原始資料（沒有 `raw-*.json`）。
- 帳號或密碼被銀行拒絕時，會**暫停**這家銀行的自動登入（避免網銀被鎖），App 的「銀行同步」會顯示原因。

## 安全須知（請先讀）

- 銀行帳密會以 **Cloudflare Secrets** 加密存放在你的 Cloudflare 帳號裡，不再只留在你自己的電腦。能登入這個 Cloudflare 帳號的人都能部署程式讀到它們：請替 Cloudflare 帳號開啟兩步驟驗證。
- 帳小簿雲端（Supabase）也用帳號密碼登入（`ZXB_EMAIL`／`ZXB_PASSWORD`），和 GitHub Actions 版相同。
- Worker 預設**沒有公開網址**（`workers_dev: false`）。如果要用下面的 HTTP 指令，必須設定一組夠長的 `ZXB_SYNC_TOKEN`；沒帶 token 的請求一律回 404。
- 從 Cloudflare 機房登入，銀行可能因為 IP 不在常用地點而要求簡訊／裝置驗證。`ZXB_BROWSER_LOCATION` 可以指定 Browser Run 開瀏覽器的地區（例如 `TW`），但需要 Cloudflare 帳號有 geoegress 權限，沒有權限會回 403，所以預設留空、由 Cloudflare 決定。星展遇到簡訊驗證時，會停下並提示改用電腦版處理。

## 部署

需要 Node.js 22 以上與一個 Cloudflare 帳號（Browser Run 免費方案有每日使用時間上限，兩家銀行每天同步一次通常夠用）。

```
cd bank-agent/worker
npm install
npx wrangler login

# 帳小簿雲端：URL 與 publishableKey 和 js/sync-config.js（或 sync-config.json）裡的相同
npx wrangler secret put ZXB_SUPABASE_URL
npx wrangler secret put ZXB_SUPABASE_KEY
npx wrangler secret put ZXB_EMAIL
npx wrangler secret put ZXB_PASSWORD

# 玉山（不用的銀行就從 wrangler.jsonc 的 ZXB_BANKS 拿掉）
npx wrangler secret put ZXB_ESUN_USERID      # 身分證字號
npx wrangler secret put ZXB_ESUN_ACCOUNT     # 使用者名稱
npx wrangler secret put ZXB_ESUN_PASSWORD    # 網銀密碼

# 星展
npx wrangler secret put ZXB_DBS_ACCOUNT      # 使用者名稱
npx wrangler secret put ZXB_DBS_PASSWORD     # 網銀密碼

# 中信
npx wrangler secret put ZXB_CTBC_USERID      # 身分證字號
npx wrangler secret put ZXB_CTBC_ACCOUNT     # 使用者代號
npx wrangler secret put ZXB_CTBC_PASSWORD    # 網銀密碼

npx wrangler deploy
```

第一次部署會自動建立 KV（`STATE`，只存暫停狀態、上次結果、同步鎖和中信的裝置代碼，不含帳密和明細）。

同步時間在 `wrangler.jsonc` 的 `triggers.crons`（UTC 時間；預設 `30 0 * * *` 是台灣時間 08:30）。

## 永豐、台新、台北富邦、聯邦、國泰世華（尚未實測）

這五家的程式已經部署，但**沒有對真實銀行測試過**，預設不在 `ZXB_BANKS` 裡，排程不會登入它們。

- 永豐、台新、台北富邦、聯邦：用 Workers AI（`@cf/google/gemma-4-26b-a4b-it`）辨識圖形驗證碼後自動送出。國泰世華沒有圖形驗證碼，只按一次登入。
- 保護措施（`src/auto-login.mjs`）：辨識不出來就換一張、不送出；只有銀行明確說驗證碼錯誤才重送，最多送 2 次；其他任何結果（帳密錯誤、簡訊／Email 驗證、看不懂的畫面）都立刻停止並暫停該銀行。
- 自動辨識驗證碼多半違反銀行的使用條款，帳號可能被鎖或停用網銀，請自行評估。
- 啟用方式（一次一家）：用 `wrangler secret put` 設定 `ZXB_<銀行>_USERID`、`ZXB_<銀行>_ACCOUNT`、`ZXB_<銀行>_PASSWORD`（`<銀行>` 為 `SINOPAC`、`TAISHIN`、`FUBON`、`UBOT`、`CATHAY`），把銀行代號加進 `ZXB_BANKS`，部署後手動同步一次確認。
- 已知風險：參考專案遇過台北富邦拒絕 Cloudflare 瀏覽器的連線；永豐登入後改由 Worker 讀資料，IP 和登入時不同，可能被拒絕。
- Browser Run 免費方案每日時間有限，開太多家可能跑不完。

## 中信：核准 Worker 這個裝置（第一次）

中信不開瀏覽器，直接呼叫行動銀行 API。Worker 對中信來說是一台固定的「手機」（裝置代碼存在 KV），第一次要由你核准：

1. `wrangler.jsonc` 的 `workers_dev` 設為 `true`、設定 `ZXB_SYNC_TOKEN`（同一個值也寫在本資料夾的 `.dev.vars`：`ZXB_SYNC_TOKEN=…`），然後 `npx wrangler deploy`。
2. 執行 `node approve-ctbc.mjs https://<worker 網址>`，在中信 App 按「確認」；若中信寄 Email 驗證碼，直接在同一個視窗輸入。
3. 成功後把 `workers_dev` 改回 `false` 再部署。

排程不會等待核准：中信要求確認時會暫停中信，不會每天重送通知。

## 手動同步、查看狀態（選用）

先設定 token（至少 24 個字元，例如用密碼產生器產生），並在 `wrangler.jsonc` 把 `workers_dev` 改成 `true` 後重新部署：

```
npx wrangler secret put ZXB_SYNC_TOKEN
```

| 指令 | 用途 |
|---|---|
| `curl -X POST -H "Authorization: Bearer <token>" https://<worker 網址>/sync` | 立刻同步全部（回傳每家的帳戶數、明細數或錯誤，不含明細內容） |
| `…/sync?bank=esun` | 只同步玉山（`dbs` 是星展） |
| `…/sync?bank=esun&full=1` | 分批回查最久的紀錄（同電腦版 `--full`） |
| `curl -X POST -H "…" …/resume?bank=esun` | 確認帳密正確、用 `wrangler secret put` 更新後，解除暫停 |
| `curl -H "…" …/status` | 查看暫停狀態與上次結果 |

執行記錄：`npx wrangler tail`，或 Cloudflare 儀表板 → Workers → zxb-bank-agent → Logs。

## 本機開發

```
npx wrangler dev --remote      # Browser Run 只能用 --remote
```

本機用的 secrets 寫在 `bank-agent/worker/.dev.vars`（已列在 `.gitignore`）。`npm run check` 只打包不部署，可以確認程式能不能建置。

## 和電腦版的差別

| | 電腦版 `cli.mjs` | Worker 版 |
|---|---|---|
| 瀏覽器 | 本機 Edge（獨立設定檔） | Cloudflare Browser Run |
| 帳密存放 | 本機 DPAPI 加密 | Cloudflare Secrets |
| 排程 | Windows 工作排程器 | Cron Trigger |
| 銀行 | 全部 8 家 | 玉山、星展 |
| 本機輸出檔 | `output/feed-*.json`、`raw-*.json` | 無 |
| 暫停後解除 | `node cli.mjs add <銀行>` | `wrangler secret put …` 後 `POST /resume` |

兩邊**不要同時排程同一家銀行**：雲端資料會互相覆蓋（內容一樣，不會壞，但會重複登入，可能讓你正在用的網銀被登出）。改用 Worker 版後，可以把電腦版的 `schedule` 取消，或從電腦版移除玉山、星展。
