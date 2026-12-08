# 帳小簿：報帳審核網頁後端（Supabase Edge Function）

提供獨立的會計報帳審核網頁（`reimburse.html`）所需的 API，以及會計按下「確認已撥款」後的 **Web Push** 與 **LINE Messaging API** 即時通知。

## 安全設計
- 報帳資料存放在獨立的四張資料表（見 `supabase/reimburse.sql`），與私人帳本 `moze_records` 完全隔離，會計無法存取任何私人帳戶或消費。
- 帳小簿本人操作（`owner_*`）必須攜帶有效的 Supabase Auth JWT。
- 會計網頁操作（`portal_*`）必須攜帶 256-bit 隨機私密連結 Token（網址放在 `#t=...` Hash 中避免外洩，資料庫僅保存 SHA-256 雜湊）。

---

## 首次部署步驟

### 1. 建立資料表
打開 Supabase Dashboard → **SQL Editor** → 貼上並執行 [supabase/reimburse.sql](../../reimburse.sql)。

### 2. 產生 Web Push 用的 VAPID 金鑰
在本機專案根目錄執行：
```bash
node tools/gen-vapid-keys.mjs
```
會輸出兩組字串：`VAPID_PUBLIC_KEY` 與 `VAPID_PRIVATE_KEY`。

### 3. 建立 LINE Messaging API（取代已停服的 LINE Notify）
1. 前往 [LINE Developers Console](https://developers.line.biz/console/) 登入。
2. 建立一個 Provider → 建立一個 **Messaging API** Channel（免費方案每月有 200 則免費主動推播）。
3. 進入該 Channel 的 **Messaging API** 分頁：
   - 掃描 QR Code 把這個官方帳號加為自己的 LINE 好友。
   - 複製 **Your user ID**（`U` 開頭的 33 字元字串）→ 作為 `LINE_USER_ID`。
   - 最下方點 **Issue** 產生 **Channel access token (long-lived)** → 作為 `LINE_CHANNEL_ACCESS_TOKEN`。

### 4. 設定 Supabase Edge Function Secrets
```bash
supabase secrets set \
  VAPID_PUBLIC_KEY="<剛產生的公鑰>" \
  VAPID_PRIVATE_KEY="<剛產生的私鑰>" \
  VAPID_SUBJECT="mailto:your-email@example.com" \
  LINE_CHANNEL_ACCESS_TOKEN="<LINE Channel Access Token>" \
  LINE_USER_ID="<你的 LINE User ID>" \
  APP_URL="https://gshihwei.github.io/myMoze/"
```
> 若帳小簿部署在其他網域，請一併設定 `ALLOWED_ORIGINS="https://your.domain"`。
> LINE 與 Web Push 皆可個別啟用；未設定的那一個會自動略過，不影響撥款流程。

### 5. 部署 Edge Function
⚠️ 因為會計網頁使用私密連結 Token 而非 Supabase 登入 JWT，部署時務必加上 `--no-verify-jwt`（函式內部已對 `owner_*` 強制驗證 JWT、對 `portal_*` 強制驗證 Token 雜湊）：
```bash
supabase functions deploy reimburse --no-verify-jwt
```

### 6. 在帳小簿啟用
1. 打開帳小簿 → **設定** → **報帳網頁**。
2. 按「產生私密連結」並複製給會計。
3. （選配）點「開啟本裝置推播通知」啟用 Web Push（iPhone 需先「加入主畫面」後從桌面圖示開啟）。
4. 點「發送測試通知」確認 LINE 與 Web Push 皆可正常收到。
