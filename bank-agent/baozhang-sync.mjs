#!/usr/bin/env node
// 帳小簿報帳同步 — reads receivable "報帳" records from Supabase and appends new rows to Google Sheets via Apps Script Web App.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSecrets, saveSecrets } from './lib/secure-store.mjs';
import { readSyncConfig, Supa } from './lib/supa.mjs';
import { extractBaozhangRecords, fetchAllEntityRecords, syncBaozhangToSheet } from './lib/baozhang.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const HELP = `帳小簿報帳同步：讀取雲端「應收款項 → 報帳」紀錄，比對試算表後上傳尚未登錄的新紀錄。

用法：
  node baozhang-sync.mjs              執行同步（新增尚未上傳的報帳紀錄）
  node baozhang-sync.mjs --dry-run    僅預覽可上傳筆數，不寫入試算表
  node baozhang-sync.mjs --inspect    查看目標試算表分頁名稱與欄位表頭
  node baozhang-sync.mjs --help       顯示說明

環境變數：
  ZXB_EMAIL / ZXB_PASSWORD            帳小簿雲端帳號密碼（未設定時會嘗試本機加密憑證）
  GSHEET_WEBAPP_URL                   Google Apps Script Web App 網址（.../exec）
  GSHEET_WEBAPP_TOKEN                 與 Apps Script SYNC_TOKEN 一致的驗證密鑰
  GSHEET_TAB_NAME                     （選填）指定試算表分頁名稱，預設使用第一個分頁
  GSHEET_SINCE_DATE                   （選填）只上傳此日期（YYYY-MM-DD）之後的紀錄
  ZXB_NO_STORE=1                      不寫入本機憑證檔（CI / GitHub Actions 建議設定）`;

async function connectCloud() {
  const supa = new Supa(readSyncConfig(ROOT));
  const email = String(process.env.ZXB_EMAIL || '').trim();
  const password = String(process.env.ZXB_PASSWORD || '');
  if (email && password) {
    await supa.signIn(email, password);
    return supa;
  }
  const secrets = await loadSecrets();
  if (secrets.supabase?.refreshToken) {
    await supa.refresh(secrets.supabase.refreshToken);
    secrets.supabase = { ...secrets.supabase, refreshToken: supa.refreshToken, userId: supa.user.id };
    await saveSecrets(secrets);
    return supa;
  }
  throw new Error('缺少帳小簿雲端登入資訊：請設定 ZXB_EMAIL / ZXB_PASSWORD，或先執行 node cli.mjs login');
}

async function main(argv) {
  const flags = new Set(argv.filter(a => a.startsWith('--') || a === '-h'));
  if (flags.has('--help') || flags.has('-h')) {
    console.log(HELP);
    return 0;
  }

  const dryRun = flags.has('--dry-run') || process.env.GSHEET_DRY_RUN === '1';
  const inspect = flags.has('--inspect');
  const webAppUrl = String(process.env.GSHEET_WEBAPP_URL || '').trim();
  const token = String(process.env.GSHEET_WEBAPP_TOKEN || '').trim();
  const sheetName = String(process.env.GSHEET_TAB_NAME || '').trim();
  const sinceDate = String(process.env.GSHEET_SINCE_DATE || '').trim();

  if (inspect) {
    const res = await syncBaozhangToSheet({ supa: null, webAppUrl, token, sheetName, inspect: true });
    console.log(`試算表分頁：${res.sheetName}`);
    console.log(`資料列數（不含表頭）：${res.rowCount}（已有帳小簿ID ${res.existingIdCount} 筆）`);
    console.log(`表頭欄位：${res.headers.length ? res.headers.join(' | ') : '（空白，首次上傳將自動建立預設表頭）'}`);
    return 0;
  }

  const supa = await connectCloud();

  // Allow --dry-run even before GSHEET_WEBAPP_URL is configured, so users can preview Supabase extraction locally.
  if (dryRun && (!webAppUrl || !token)) {
    const [loans, transactions, accounts, categories] = await Promise.all([
      fetchAllEntityRecords(supa, 'loans'),
      fetchAllEntityRecords(supa, 'transactions'),
      fetchAllEntityRecords(supa, 'accounts'),
      fetchAllEntityRecords(supa, 'categories'),
    ]);
    const records = extractBaozhangRecords({ loans, transactions, accounts, categories })
      .filter(r => !sinceDate || r.date >= sinceDate);
    console.log(`[dry-run] 尚未設定 GSHEET_WEBAPP_URL / GSHEET_WEBAPP_TOKEN，僅列出雲端符合「報帳」條件的紀錄：共 ${records.length} 筆`);
    for (const r of records.slice(-5)) {
      console.log(`  - ${r.date} | ${r.name} | ${r.person} | ${r.amount} ${r.currency} | ${r.status} | ${r.id}`);
    }
    return 0;
  }

  const res = await syncBaozhangToSheet({
    supa,
    webAppUrl,
    token,
    sheetName,
    sinceDate,
    dryRun,
    log: msg => console.log(msg),
  });

  if (res.mode === 'dry-run') {
    console.log(`[dry-run] 分頁「${res.sheetName}」：雲端報帳共 ${res.totalMatched} 筆，試算表已有 ${res.alreadyInSheet} 筆，待上傳 ${res.pendingCount} 筆`);
    for (const r of res.samplePending || []) {
      console.log(`  - ${r.date} | ${r.name} | ${r.person} | ${r.amount} ${r.currency} | ${r.status} | ${r.id}`);
    }
    return 0;
  }

  console.log(`報帳同步完成（分頁「${res.sheetName}」）：雲端符合 ${res.totalMatched} 筆，本次待上傳 ${res.pendingCount} 筆，實際新增 ${res.added} 筆，略過重複 ${res.skipped} 筆`);
  return 0;
}

main(process.argv.slice(2)).then(
  code => process.exit(code ?? 0),
  err => {
    console.error(`錯誤：${err?.message || err}`);
    process.exit(1);
  }
);
