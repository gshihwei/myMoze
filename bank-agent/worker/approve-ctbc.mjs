#!/usr/bin/env node
// 讓 Worker 這個「裝置」通過中信的一次性確認。執行後在中信 App 按核准；若中信寄 Email 驗證碼，在這裡輸入四位數。
// 需要已部署且 wrangler.jsonc 的 workers_dev 為 true，以及本資料夾 .dev.vars 裡的 ZXB_SYNC_TOKEN（和 Worker 的 secret 相同）。
//   node approve-ctbc.mjs https://zxb-bank-agent.<你的子網域>.workers.dev
import fs from 'node:fs';
import readline from 'node:readline';

const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(base)) { console.log('用法：node approve-ctbc.mjs https://<worker 名稱>.<子網域>.workers.dev'); process.exit(1); }
let token = '';
try { token = /^ZXB_SYNC_TOKEN=(.+)$/m.exec(fs.readFileSync(new URL('.dev.vars', import.meta.url), 'utf8'))?.[1]?.trim() || ''; } catch { /* no file */ }
if (!token) { console.log('本資料夾的 .dev.vars 裡沒有 ZXB_SYNC_TOKEN'); process.exit(1); }
const headers = { authorization: `Bearer ${token}` };

console.log('開始登入中信…\n  ・手機中信 App 跳出登入確認時，請按「確認」（約有 2 分半）\n  ・如果收到的是 Email 驗證碼，在這裡輸入四位數字後按 Enter');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on('line', async line => {
  if (!/^\d{4}$/.test(line.trim())) return console.log('驗證碼是四位數字。');
  try {
    const r = await fetch(`${base}/otp?bank=ctbc`, { method: 'POST', headers, body: line.trim() });
    console.log(r.ok ? '已送出驗證碼，等待結果…' : `送出失敗（HTTP ${r.status}）`);
  } catch (e) { console.log(`送出失敗：${e?.message || e}`); }
});
try {
  const r = await fetch(`${base}/sync?bank=ctbc&approve=1`, { method: 'POST', headers });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  const res = data?.results?.[0];
  if (res?.ok) console.log(`成功：${res.accounts} 個帳戶、${res.tx} 筆明細`);
  else console.log(`沒有成功（HTTP ${r.status}）：${res?.error || data?.error || (data?.skipped ? '另一個同步正在執行，稍後再試' : text.slice(0, 200))}`);
} catch (e) { console.log(`連線中斷：${e?.message || e}`); }
rl.close();
