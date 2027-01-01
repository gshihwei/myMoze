# 帳小簿（moze-pwa）

靜態 PWA + Supabase；`bank-agent/` 負責銀行同步（電腦版 CLI 與 Cloudflare Worker）。

## 開工前
- `git fetch` 後確認目前這份沒有落後 `origin/main`，落後就先說。

## 改程式
- `js/app.bundle.js` 是產生檔，不要手改。改了 `js/` 底下的原始檔，就跑 `node tools/build-bundle.js`。
- 使用者輸入的文字（名稱、備註、對象、商家等）放進 HTML 前一律經過 `esc()`。
- 版本號只在使用者要求發版時改。要改就一起改 `sw.js`、`index.html`、`manifest.json`、`README.txt` 和 js 裡的版本，`tests/version.test.js` 會檢查是否一致。

## 驗證
- `node tools/build-bundle.js --check`
- `node --test tests/*.test.js`（約 70 秒）。小改動先跑相關的測試檔，收尾再跑全部。
- `bank-worker-queue.test.js` 需要先在 `bank-agent/worker` 跑過 `npm ci`，否則會報找不到 `@cloudflare/puppeteer`。
- 測試不要把日期寫死成「今天附近」，過了那天就會失敗。

## 不能碰
- 不讀、不印、不 commit：`bank-agent/output/`、`bank-agent/feed-*.json`、`bank-agent/raw-*.json`、`.dev.vars`、`secrets.dat`、`.env`。裡面是真實帳號、交易或密碼。
- `npx wrangler deploy`、`wrangler secret`、對正式 Supabase 的寫入：使用者當次明講才做。

## Commit
- 發版：`V27.x.y: 中文說明`。其他：`fix(bank-worker): 中文說明` 這種格式。
- 發版的 commit 推上 `main` 後，在該 commit 打輕量 tag `v27.x.y`（小寫 v），並用 `git push origin v27.x.y` 推上遠端。一般 commit 不打 tag。
