#!/usr/bin/env node
// 帳小簿銀行同步（Worker 版）— 一鍵批次上傳 Secrets 到 Cloudflare Worker（wrangler secret bulk）。
// 自動從 js/sync-config.js 讀取 Supabase 設定，並從本機電腦版（%APPDATA%\zhangxiaobu-bank\secrets.dat）
// 匯入已設定的銀行帳密，透過 stdin 一次送給 wrangler secret bulk：不寫明文暫存檔、不印出任何密碼。
// 若 Worker 尚未首次部署，會先自動建立 Queue（zxb-bank-sync）並部署一次。
//
// 用法：
//   node push-secrets.mjs           互動模式（自動帶入本機已設定的銀行，僅補問缺少的項目）
//   node push-secrets.mjs --dry-run 只列出將上傳的 Secret 名稱（不印值、不上傳）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, askHidden, say } from '../lib/prompt.mjs';
import { loadSecrets } from '../lib/secure-store.mjs';
import { readSyncConfig } from '../lib/supa.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WRANGLER_JS = path.join(HERE, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const QUEUE_NAME = 'zxb-bank-sync';

function threeFields(code, accountLabel = '使用者代號', passwordLabel = '網銀密碼') {
  return [
    ['userId', `ZXB_${code}_USERID`, '身分證字號', false],
    ['account', `ZXB_${code}_ACCOUNT`, accountLabel, false],
    ['password', `ZXB_${code}_PASSWORD`, passwordLabel, true],
  ];
}

export const BANK_SECRET_SPECS = {
  esun: { name: '玉山銀行', fields: threeFields('ESUN', '使用者名稱', '網銀密碼') },
  dbs: {
    name: '星展銀行',
    fields: [
      ['account', 'ZXB_DBS_ACCOUNT', '使用者名稱', false],
      ['password', 'ZXB_DBS_PASSWORD', '網銀密碼', true],
    ],
  },
  ctbc: { name: '中國信託', fields: threeFields('CTBC', '使用者代號', '網銀密碼') },
  sinopac: { name: '永豐銀行', fields: threeFields('SINOPAC', '使用者代碼', '網路密碼') },
  taishin: { name: '台新銀行', fields: threeFields('TAISHIN', '使用者代號', '網銀密碼') },
  fubon: { name: '台北富邦銀行', fields: threeFields('FUBON', '使用者代號', '使用者密碼') },
  ubot: { name: '聯邦銀行', fields: threeFields('UBOT', '使用者代號', '網路密碼') },
  cathay: { name: '國泰世華銀行', fields: threeFields('CATHAY', '使用者代號', '網銀密碼') },
};
export const ALL_BANKS = Object.keys(BANK_SECRET_SPECS);

// 將本機 sync-config 與 secrets.dat 轉成 Cloudflare Secret key-value（僅收集完整且非空的欄位）
export function buildInitialPayload({ syncCfg, localSecrets } = {}) {
  const payload = {};
  const importedBanks = [];
  if (syncCfg?.url) payload.ZXB_SUPABASE_URL = String(syncCfg.url).trim();
  if (syncCfg?.key) payload.ZXB_SUPABASE_KEY = String(syncCfg.key).trim();
  if (localSecrets?.supabase?.email) payload.ZXB_EMAIL = String(localSecrets.supabase.email).trim();

  const banks = localSecrets?.banks || {};
  for (const id of ALL_BANKS) {
    const cfg = banks[id];
    if (!cfg || typeof cfg !== 'object') continue;
    const spec = BANK_SECRET_SPECS[id];
    const entries = [];
    let complete = true;
    for (const [field, envKey] of spec.fields) {
      const raw = String(cfg[field] || '');
      const val = field === 'userId' ? raw.trim().toUpperCase() : raw;
      if (!val.trim()) { complete = false; break; }
      entries.push([envKey, val]);
    }
    if (complete) {
      for (const [k, v] of entries) payload[k] = v;
      importedBanks.push(id);
    }
  }
  return { payload, importedBanks };
}

export function parseSecretListOutput(stdout) {
  try {
    const arr = JSON.parse(String(stdout || '[]'));
    if (Array.isArray(arr)) return new Set(arr.map(x => String(x?.name || '')).filter(Boolean));
  } catch { /* fallback below */ }
  const out = new Set();
  for (const m of String(stdout || '').matchAll(/"name"\s*:\s*"([^"]+)"/g)) out.add(m[1]);
  return out;
}

function runWrangler(args, { input, capture = false } = {}) {
  if (!fs.existsSync(WRANGLER_JS)) {
    throw new Error('找不到 wrangler，請先在 bank-agent/worker 執行 npm install。');
  }
  const r = spawnSync(process.execPath, [WRANGLER_JS, ...args], {
    cwd: HERE,
    input,
    encoding: 'utf8',
    stdio: [input !== undefined ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
  });
  if (r.error) throw r.error;
  return r;
}

function listRemoteSecrets() {
  const r = runWrangler(['secret', 'list', '--format', 'json'], { capture: true });
  if (r.status === 0) return { exists: true, keys: parseSecretListOutput(r.stdout) };
  const err = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (/not found|10007/i.test(err)) return { exists: false, keys: new Set() };
  throw new Error(`無法查詢 Cloudflare Secrets（HTTP/Exit ${r.status}）：${err.trim().slice(0, 300)}`);
}

function ensureWorkerDeployed() {
  say('尚未在 Cloudflare 上找到 Worker「zxb-bank-agent」，先自動建立 Queue 並完成首次部署…');
  const q = runWrangler(['queues', 'create', QUEUE_NAME], { capture: true });
  if (q.status === 0) {
    say(`✓ 已建立 Queue：${QUEUE_NAME}`);
  } else {
    const out = `${q.stdout || ''}\n${q.stderr || ''}`;
    if (/already exists|11009/i.test(out)) say(`✓ Queue「${QUEUE_NAME}」已存在`);
    else throw new Error(`建立 Queue 失敗：${out.trim().slice(0, 300)}`);
  }
  say('正在執行初次部署（npx wrangler deploy）…');
  const d = runWrangler(['deploy']);
  if (d.status !== 0) throw new Error('初次部署失敗，請檢查上方 wrangler 輸出。');
  say('✓ Worker 初次部署完成！');
}

async function promptBank(id, payload) {
  const spec = BANK_SECRET_SPECS[id];
  say(`\n設定 ${spec.name}（${id}）：`);
  const vals = [];
  for (const [field, envKey, label, secret] of spec.fields) {
    const raw = secret ? await askHidden(`  ${label}：`) : await ask(`  ${label}：`);
    const v = field === 'userId' ? raw.trim().toUpperCase() : raw;
    if (!v.trim()) { say(`  已取消 ${spec.name}（欄位不可空白）`); return false; }
    vals.push([envKey, v]);
  }
  for (const [k, v] of vals) payload[k] = v;
  return true;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  say('帳小簿 Cloudflare Worker 一鍵設定 Secrets\n');

  let remote = { exists: true, keys: new Set() };
  if (!dryRun) {
    remote = listRemoteSecrets();
    if (!remote.exists) {
      ensureWorkerDeployed();
      remote = { exists: true, keys: new Set() };
    } else {
      say(`✓ Worker「zxb-bank-agent」已存在，目前已設定 ${remote.keys.size} 個 Secrets。`);
    }
  }

  let syncCfg = null;
  try { syncCfg = readSyncConfig(REPO_ROOT); } catch { /* allow manual input below */ }
  const localSecrets = await loadSecrets();
  const { payload, importedBanks } = buildInitialPayload({ syncCfg, localSecrets });

  // 1) 帳小簿雲端（Supabase）
  if (payload.ZXB_SUPABASE_URL && payload.ZXB_SUPABASE_KEY) {
    say(`✓ 已從 js/sync-config.js 讀取 Supabase 設定（${payload.ZXB_SUPABASE_URL}）`);
  } else if (!remote.keys.has('ZXB_SUPABASE_URL') || !remote.keys.has('ZXB_SUPABASE_KEY')) {
    const u = await ask('帳小簿 Supabase URL（https://xxxx.supabase.co）：');
    const k = await ask('帳小簿 Supabase Publishable Key：');
    if (u) payload.ZXB_SUPABASE_URL = u;
    if (k) payload.ZXB_SUPABASE_KEY = k;
  }

  const defaultEmail = payload.ZXB_EMAIL || '';
  if (defaultEmail) {
    const e = await ask(`帳小簿雲端 Email（按 Enter 沿用 ${defaultEmail}）：`);
    payload.ZXB_EMAIL = e || defaultEmail;
  } else if (!remote.keys.has('ZXB_EMAIL')) {
    const e = await ask('帳小簿雲端 Email：');
    if (e) payload.ZXB_EMAIL = e;
  }

  const hasRemotePw = remote.keys.has('ZXB_PASSWORD');
  const pw = await askHidden(hasRemotePw ? '帳小簿雲端密碼（雲端已有設定，按 Enter 略過不改）：' : '帳小簿雲端密碼（必填）：');
  if (pw) payload.ZXB_PASSWORD = pw;
  else if (!hasRemotePw && !dryRun) throw new Error('必須輸入 ZXB_PASSWORD 才能讓 Worker 寫入你的帳小簿雲端。');

  // 2) 銀行帳密
  if (importedBanks.length) {
    say(`\n✓ 已從本機電腦版加密檔自動帶入 ${importedBanks.length} 家銀行：${importedBanks.map(k => `${BANK_SECRET_SPECS[k].name}(${k})`).join('、')}`);
  } else {
    say('\n（本機電腦版尚無已儲存的銀行帳密，請在下方選擇要設定的銀行）');
  }

  const remoteBanks = ALL_BANKS.filter(id => BANK_SECRET_SPECS[id].fields.every(([, k]) => remote.keys.has(k)));
  if (remoteBanks.length) {
    say(`✓ Cloudflare 雲端目前已設齊的銀行：${remoteBanks.map(k => `${BANK_SECRET_SPECS[k].name}(${k})`).join('、')}`);
  }

  const missingBanks = ALL_BANKS.filter(id => !importedBanks.includes(id) && !remoteBanks.includes(id));
  say(`可選銀行代號：${ALL_BANKS.map(k => `${k}=${BANK_SECRET_SPECS[k].name}`).join('、')}`);
  const pick = await ask(missingBanks.length
    ? `要新增或更新哪些銀行？（逗號分隔，如 ${missingBanks.slice(0, 3).join(',')}；直接按 Enter 跳過）：`
    : '要更新任何銀行的帳密嗎？（逗號分隔代號；直接按 Enter 跳過）：');
  if (pick) {
    for (const raw of pick.split(',')) {
      const id = raw.trim().toLowerCase();
      if (!id) continue;
      if (!BANK_SECRET_SPECS[id]) { say(`  略過不認識的銀行代號：${id}`); continue; }
      await promptBank(id, payload);
    }
  }

  const keys = Object.keys(payload);
  if (!keys.length) {
    say('\n沒有需要上傳的 Secrets，結束。');
    return;
  }

  say(`\n即將一次批次上傳 ${keys.length} 個 Secrets（只顯示名稱，不顯示內容）：`);
  for (const k of keys) say(`  - ${k}`);

  if (dryRun) {
    say('\n（--dry-run 模式：未實際上傳）');
    return;
  }

  const ok = await ask('\n確定批次上傳到 Cloudflare Worker「zxb-bank-agent」？[Y/n] ');
  if (/^n/i.test(ok)) { say('已取消。'); return; }

  say('正在透過 wrangler secret bulk 一次上傳…');
  const up = runWrangler(['secret', 'bulk'], { input: JSON.stringify(payload) });
  if (up.status !== 0) throw new Error('wrangler secret bulk 上傳失敗，請檢查上方錯誤訊息。');

  say('\n✓ 全部 Secrets 已一次上傳完成！');
  say('下一步：打開帳小簿「更多 → 銀行同步 → 一鍵同步（設定）」，貼上你的 https://zxb-bank-agent.<子網域>.workers.dev 網址並按「儲存並測試連線」。');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(e => {
    console.error(`\n錯誤：${e?.message || e}`);
    process.exit(1);
  });
}
