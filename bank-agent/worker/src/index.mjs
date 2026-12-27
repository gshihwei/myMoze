// 帳小簿銀行同步（Cloudflare Worker 版）— 由帳小簿 App「銀行同步」頁面一鍵觸發，透過 Cloudflare Queues 逐家同步
// 全部 8 家銀行（玉山 esun、星展 dbs、中信 ctbc、永豐 sinopac、台新 taishin、台北富邦 fubon、聯邦 ubot、國泰世華 cathay）。
// 網銀透過 Cloudflare Browser Run 登入，中信直接呼叫行動銀行 API；全部沿用電腦版連接器（bank-agent/lib），
// 並將結果寫回同一份帳小簿雲端資料（categories/__bank_<bank>__）。
//
//   POST /sync[?bank=esun][&full=1]  排入 Cloudflare Queue 背景逐家同步（回傳 202 與 run 進度）  ┐ 支援兩種驗證：
//   POST /sync?bank=ctbc&approve=1   即時等待中信 App 核准或 Email 四位數驗證碼（不進 Queue）    │ 1) 帳小簿 Supabase JWT（自動核對 ZXB_EMAIL）
//   POST /challenge                  送出使用者手動輸入的圖形驗證碼／換一張／略過                │ 2) Authorization: Bearer <ZXB_SYNC_TOKEN>
//   POST /cancel                     取消進行中的 Queue 同步（剩餘排隊中的銀行不再執行）         │
//   POST /otp?bank=ctbc              body：等待中的中信同步所需的四位數 Email 驗證碼              │
//   POST /resume?bank=<銀行|all>     解除因帳密被拒或需確認而設的暫停狀態                         │
//   GET  /status                     已設定銀行、暫停狀態、Queue 進度與等待輸入的驗證碼圖片       ┘
//
// Secrets（wrangler secret put）：ZXB_EMAIL、ZXB_PASSWORD、ZXB_SUPABASE_URL、ZXB_SUPABASE_KEY、各銀行帳密
// （ZXB_<銀行>_USERID / ACCOUNT / PASSWORD），以及選用的 ZXB_SYNC_TOKEN（供命令列／approve-ctbc.mjs 使用）。
import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { createCathay } from '../../lib/cathay.mjs';
import { createCtbc } from '../../lib/ctbc.mjs';
import { createDbs } from '../../lib/dbs.mjs';
import { createEsun } from '../../lib/esun.mjs';
import { buildFeed, feedId } from '../../lib/feed.mjs';
import { createFubon } from '../../lib/fubon.mjs';
import { createSinopac } from '../../lib/sinopac.mjs';
import { Supa } from '../../lib/supa.mjs';
import { createTaishin } from '../../lib/taishin.mjs';
import { createUbot } from '../../lib/ubot.mjs';
import { NeedUserError, sha256Hex } from '../../lib/util.mjs';
import { browserRunLauncher } from './browser.mjs';
import { FubonEgress } from './fubon-egress.mjs';
import { CHALLENGE_KEY, challengeReplyKey, createManualLogin, MANUAL_SPECS } from './manual-login.mjs';
import { createHotStore, LAST_BROWSER_LAUNCH_KEY, SyncState } from './sync-state.mjs';
import { createBankTrace, currentTrace, runWithTrace } from './trace.mjs';

export { FubonEgress, SyncState };

function threeFields(bank) {
  return [['userId', `ZXB_${bank}_USERID`], ['account', `ZXB_${bank}_ACCOUNT`], ['password', `ZXB_${bank}_PASSWORD`]];
}
export const BANKS = {
  esun: { name: '玉山銀行', fields: [['userId', 'ZXB_ESUN_USERID'], ['account', 'ZXB_ESUN_ACCOUNT'], ['password', 'ZXB_ESUN_PASSWORD']], create: createEsun },
  dbs: { name: '星展銀行', fields: [['account', 'ZXB_DBS_ACCOUNT'], ['password', 'ZXB_DBS_PASSWORD']], create: createDbs },
  ctbc: { name: '中國信託', fields: [['userId', 'ZXB_CTBC_USERID'], ['account', 'ZXB_CTBC_ACCOUNT'], ['password', 'ZXB_CTBC_PASSWORD']], create: createCtbc },
  // 需處理圖形驗證碼或確認登入的 5 家網銀（驗證碼改傳回帳小簿 App 由使用者手動輸入）
  sinopac: { name: '永豐銀行', fields: threeFields('SINOPAC'), create: createSinopac },
  taishin: { name: '台新銀行', fields: threeFields('TAISHIN'), create: createTaishin },
  fubon: { name: '台北富邦銀行', fields: threeFields('FUBON'), create: createFubon },
  ubot: { name: '聯邦銀行', fields: threeFields('UBOT'), create: createUbot },
  cathay: { name: '國泰世華銀行', fields: threeFields('CATHAY'), create: createCathay },
};
export const ALL_BANK_IDS = Object.keys(BANKS);

// 比照 all-set-tw：兩家瀏覽器型銀行之間間隔 20 秒，避免撞上 Browser Run 啟動頻率或並發上限；純 API 銀行間隔 2 秒。
export const BROWSER_CHAIN_DELAY_S = 20;
export const API_CHAIN_DELAY_S = 2;
export const CAPACITY_RETRY_DELAY_S = 30;
export const MAX_CAPACITY_RETRIES = 3;
export const STALE_RUN_MS = 15 * 60_000;
export const STALE_QUEUED_MS = 3 * 60_000;
const RUN_KEY = 'run:current';
const runKey = id => `run:${id}`;
const cancelKey = id => `cancel:${id}`;
const RUN_TTL_S = 60 * 60;

// 預設允許帳小簿官方站台與本機開發呼叫，額外網域透過 ZXB_ALLOWED_ORIGINS（逗號分隔）加入。
export const DEFAULT_ORIGINS = ['https://gshihwei.github.io'];
export function allowOrigin(origin, extra = '') {
  const o = String(origin || '').trim();
  if (!o) return '';
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(o)) return o;
  const list = [...DEFAULT_ORIGINS, ...String(extra || '').split(',').map(x => x.trim()).filter(Boolean)];
  return list.includes(o) ? o : '';
}

// 帳密被銀行拒絕的錯誤代碼：立即暫停該銀行，避免網銀被鎖住，直到呼叫 POST /resume。
const LOGIN_REJECTED = new Set(['ESUN_LOGIN', 'ESUN_FORM', 'DBS_LOGIN', 'CTBC_LOGIN_FAILED']);
const UNKNOWN_LOGIN = 'AUTO_LOGIN_UNKNOWN';
// 中信需要使用者核准或改密碼：同樣暫停，避免重複觸發通知。
const NEEDS_USER_FIRST = new Set(['CTBC_TWO_STAGE', 'CTBC_VERIFY_IN_APP', 'CTBC_PASSWORD_CHANGE', 'CTBC_VERIFICATION_EXPIRED']);
const pausedKey = bank => `paused:${bank}`;
// 暫停紀錄：{ at, reason }；舊版只存時間字串，沒有原因。
function pausedReason(raw) {
  try { return String(JSON.parse(raw)?.reason || ''); } catch { return ''; }
}
const statusKey = bank => `status:${bank}`;
const otpKey = bank => `otp:${bank}`;

const log = line => console.log(line);

export function hasBankSecrets(env, bank) {
  const b = BANKS[bank];
  return !!b && b.fields.every(([, key]) => !!String(env?.[key] || '').trim());
}

// ZXB_BANKS 留空或填 "all" 時，自動偵測所有已設定完整 Secrets 的銀行（最多全部 8 家）；
// 有明確填寫清單時則依指定順序同步。
export function configuredBanks(env) {
  const raw = String(env?.ZXB_BANKS || '').trim();
  if (!raw || raw.toLowerCase() === 'all') return ALL_BANK_IDS.filter(k => hasBankSecrets(env, k));
  const out = [];
  for (const s of raw.split(',')) {
    const k = s.trim();
    if (BANKS[k] && !out.includes(k)) out.push(k);
  }
  return out;
}

function bankConfig(env, bank) {
  const cfg = {};
  for (const [k, key] of BANKS[bank].fields) {
    const v = env[key];
    if (!v) throw new NeedUserError(`${BANKS[bank].name}還沒設定 ${key}：請執行 wrangler secret put ${key}。`, 'WORKER_SETUP');
    cfg[k] = k === 'userId' ? String(v).trim().toUpperCase() : String(v);
  }
  return cfg;
}

// 中信將 Worker 視為一台固定裝置：deviceCode 與 seed 存在 KV（依帳號雜湊區分）。
async function bankDevice(env, bank, cfg) {
  if (bank !== 'ctbc') return { cfg, options: {} };
  const key = `device:${bank}:${sha256Hex(`${cfg.userId}\n${cfg.account}`).slice(0, 16)}`;
  let device = JSON.parse((await env.STATE.get(key)) || '{}');
  return {
    cfg: { ...cfg, ...device },
    options: {
      onDevice: async d => {
        device = { ...device, ...d };
        await env.STATE.put(key, JSON.stringify(device));
      },
    },
  };
}

// 中信新裝置一次性核准：僅在手動 POST /sync?bank=ctbc&approve=1 時等待 App 確認或 /otp 傳入的四位數驗證碼。
const APPROVE_POLL_MS = 20_000;
const OTP_WAIT_MS = 180_000;
const OTP_POLL_MS = 3_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function approver(env, bank, hot = createHotStore(env)) {
  return {
    say: line => log(line),
    async ask(prompt) {
      if (!/Email 的四位數/.test(prompt)) { await sleep(APPROVE_POLL_MS); return ''; }
      const key = otpKey(bank);
      if (typeof hot.wait === 'function') {
        const deadline = Date.now() + OTP_WAIT_MS;
        while (Date.now() < deadline) {
          const hit = await hot.wait(key, { consume: true, timeoutMs: Math.min(20_000, deadline - Date.now()) }).catch(() => null);
          if (hit?.key === key && hit.value) return hit.value;
        }
        throw new NeedUserError('沒有收到中國信託的 Email 驗證碼，請重新執行核准流程。', 'CTBC_VERIFICATION_EXPIRED');
      }
      for (let waited = 0; waited < OTP_WAIT_MS; waited += OTP_POLL_MS) {
        const code = await hot.get(key);
        if (code) { await hot.delete(key); return code; }
        await sleep(OTP_POLL_MS);
      }
      throw new NeedUserError('沒有收到中國信託的 Email 驗證碼，請重新執行核准流程。', 'CTBC_VERIFICATION_EXPIRED');
    },
  };
}

async function defaultCloud(env) {
  const url = String(env.ZXB_SUPABASE_URL || ''), key = String(env.ZXB_SUPABASE_KEY || '');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !key) throw new Error('ZXB_SUPABASE_URL／ZXB_SUPABASE_KEY 沒有設定或格式不對（和 js/sync-config.js 的 url、publishableKey 相同）');
  if (!env.ZXB_EMAIL || !env.ZXB_PASSWORD) throw new Error('還沒設定帳小簿雲端帳號：請執行 wrangler secret put ZXB_EMAIL 與 ZXB_PASSWORD');
  const supa = new Supa({ url, key });
  await supa.signIn(env.ZXB_EMAIL, env.ZXB_PASSWORD);
  return supa;
}

// 驗證帳小簿 App 帶上來的 Supabase Access Token（JWT），並確認登入者就是此 Worker 專屬的 ZXB_EMAIL。
// 驗證成功後於單一 Worker isolate 記憶體快取最多 60 秒（且不超過 JWT exp），避免每 2 秒 /status 輪詢重複打 Supabase。
const JWT_CACHE_TTL_MS = 60_000;
const jwtCache = new Map();
function jwtExpMs(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return 0;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const jsonStr = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
    const exp = Number(JSON.parse(jsonStr)?.exp);
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}
async function defaultVerifySupabaseJwt(token, env) {
  const url = String(env.ZXB_SUPABASE_URL || ''), key = String(env.ZXB_SUPABASE_KEY || ''), owner = String(env.ZXB_EMAIL || '').trim().toLowerCase();
  if (!token || !owner || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !key) return false;
  const nowMs = Date.now();
  const cacheKey = sha256Hex(`${owner}\n${token}`);
  const hit = jwtCache.get(cacheKey);
  if (hit && hit > nowMs) return true;
  if (hit) jwtCache.delete(cacheKey);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  try {
    const r = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: key, authorization: `Bearer ${token}` },
      signal: ctl.signal,
    });
    if (!r.ok) return false;
    const data = await r.json().catch(() => null);
    const ok = typeof data?.email === 'string' && data.email.trim().toLowerCase() === owner;
    if (ok) {
      const exp = jwtExpMs(token);
      const until = exp > nowMs ? Math.min(nowMs + JWT_CACHE_TTL_MS, exp - 5_000) : nowMs + JWT_CACHE_TTL_MS;
      if (until > nowMs) {
        if (jwtCache.size >= 32) jwtCache.delete(jwtCache.keys().next().value);
        jwtCache.set(cacheKey, until);
      }
    }
    return ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 常數時間比對靜態 ZXB_SYNC_TOKEN，不符時再驗證 Supabase JWT。
async function authorized(request, env, verifyJwt) {
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!got) return false;
  const want = String(env.ZXB_SYNC_TOKEN || '');
  if (want.length >= 24) {
    const enc = new TextEncoder();
    const [a, b] = await Promise.all([got, want].map(s => crypto.subtle.digest('SHA-256', enc.encode(s))));
    const eq = typeof crypto.subtle?.timingSafeEqual === 'function'
      ? crypto.subtle.timingSafeEqual(a, b)
      : nodeTimingSafeEqual(new Uint8Array(a), new Uint8Array(b));
    if (eq) return true;
  }
  return verifyJwt(got, env);
}

async function defaultSyncBank(env, supa, bank, { full = false, approve = false, runId = '', onPhase, isCancelled, store } = {}) {
  const b = BANKS[bank];
  const hot = store || createHotStore(env);
  if (approve) await Promise.all([env.STATE.delete(pausedKey(bank)), hot.delete(otpKey(bank))]);
  let result, error = '', errorCode = '', needUser = false, paused = false, skipped = false;
  const recentLogs = [];
  const tracer = currentTrace();
  const bankLog = m => {
    const s = String(m || '');
    log(s);
    if (s) {
      recentLogs.push(s.slice(0, 180));
      if (recentLogs.length > 12) recentLogs.shift();
      if (tracer && !/請在剛開啟的 Edge 視窗|已傳送驗證碼圖片至帳小簿|登入完成（目前頁面/.test(s)) {
        tracer.mark('bank', s.replace(new RegExp(`^${b.name}：`), ''));
      }
    }
  };
  const pausedRaw = await env.STATE.get(pausedKey(bank));
  if (pausedRaw) {
    const reason = pausedReason(pausedRaw);
    error = `${b.name}上次登入被銀行拒絕或需要你先處理，為了避免網銀被鎖住，已暫停自動登入。確認可以登入後再解除暫停重試。${reason ? `\n當時的原因：${reason}` : ''}`;
    needUser = true;
    paused = true;
    log(`${b.name}：已暫停`);
  } else {
    log(`${b.name}：開始同步${full ? '（分批回查最久紀錄）' : ''}`);
    try {
      const { cfg, options } = await bankDevice(env, bank, bankConfig(env, bank));
      const connector = b.create({
        log: bankLog,
        full,
        launch: browserRunLauncher(env),
        onRaw: raw => { if (raw?.diag) bankLog(`${b.name} 診斷：${JSON.stringify(raw.diag)}`); },
        ...(bank === 'fubon' ? { homeWaitMs: 30_000, pageTimeoutMs: 45_000 } : {}),
        ...options,
        ...(MANUAL_SPECS[bank] ? { autoLogin: createManualLogin(env, bank, { runId, onPhase, isCancelled, cancelKey: runId ? cancelKey(runId) : '', store: hot, log: bankLog, password: cfg.password }) } : {}),
        ...(approve ? { interact: approver(env, bank) } : {}),
      });
      result = await connector.sync(cfg);
    } catch (e) {
      error = e?.message || String(e);
      errorCode = String(e?.code || '');
      needUser = !!e?.needUser;
      skipped = errorCode === 'CAPTCHA_SKIPPED';
      if (errorCode === 'FUBON_EMPTY') {
        const reason = recentLogs.find(l => /讀取失敗/.test(l));
        if (reason) error += `\n原因：${reason}`;
      }
      if (e?.code === 'CTBC_TWO_STAGE') error = '中國信託要求在 App 或 Email 確認 Worker 這個登入裝置：請在銀行同步頁點「核准中信裝置」，或在電腦執行 node approve-ctbc.mjs。';
      if (LOGIN_REJECTED.has(e?.code) || NEEDS_USER_FIRST.has(e?.code) || e?.code === UNKNOWN_LOGIN) {
        await env.STATE.put(pausedKey(bank), JSON.stringify({ at: new Date().toISOString(), reason: error }));
        paused = true;
        error += `\n為了避免網銀被鎖住，Worker 之後不會再自動登入${b.name}，直到解除暫停。`;
      }
    }
  }
  // Browser Run 暫時額度不足（429）、今日免費額度已滿或使用者主動略過驗證碼時，不覆蓋上次成功的雲端狀態。
  if (errorCode !== 'BROWSER_BUSY' && errorCode !== 'BROWSER_QUOTA_DAILY' && !skipped) {
    await onPhase?.('saving');
    await supa.update('categories', feedId(bank), prev => buildFeed(prev, { source: bank, name: b.name, result, error, needUser, full }));
    tracer?.mark('cloud_save', result ? `寫入雲端（${result.accounts.length} 戶 ${result.tx.length} 筆）` : '寫入雲端狀態');
  }
  const finalStep = result ? 'done' : skipped ? 'skipped' : paused ? 'paused' : (errorCode || 'error');
  tracer?.mark(finalStep, result ? `${result.accounts.length} 帳戶・${result.tx.length} 筆` : (errorCode || error));
  const timing = tracer ? tracer.summary({ finished: true }) : undefined;
  const status = {
    at: new Date().toISOString(),
    ok: !!result,
    error,
    errorCode,
    needUser,
    paused,
    skipped,
    accounts: result?.accounts.length ?? 0,
    tx: result?.tx.length ?? 0,
    ...(timing ? { timing } : {}),
    ...(!result && recentLogs.length ? { logs: recentLogs } : {}),
  };
  await env.STATE.put(statusKey(bank), JSON.stringify(status));
  log(result ? `${b.name}：完成，${status.accounts} 個帳戶、${status.tx} 筆明細` : `${b.name}：${skipped ? '已略過' : needUser ? '需要你處理' : '失敗'}：${error}`);
  return { bank, ...status };
}

// ---- Cloudflare Queues 手動同步批次狀態（同時寫入 run:<id> 與 run:current，避免 KV 跨區快取舊 run 導致佇列被誤判略過） ----
function parseRun(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function newerRun(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.finishedAt && !b.finishedAt) return a;
  if (b.finishedAt && !a.finishedAt) return b;
  return Date.parse(b.updatedAt || b.startedAt || '') > Date.parse(a.updatedAt || a.startedAt || '') ? b : a;
}
async function loadRun(store, runId = '') {
  if (runId) {
    const vals = await store.mget([runKey(runId), RUN_KEY]);
    const byId = parseRun(vals[runKey(runId)]);
    if (byId) return byId;
    const cur = parseRun(vals[RUN_KEY]);
    return cur?.id === runId ? cur : null;
  }
  const cur = parseRun(await store.get(RUN_KEY));
  if (!cur?.id) return cur;
  const byId = parseRun(await store.get(runKey(cur.id)));
  return newerRun(cur, byId);
}
async function saveRun(store, run) {
  const payload = JSON.stringify(run);
  const entries = [{ key: RUN_KEY, value: payload, expirationTtl: RUN_TTL_S }];
  if (run?.id) entries.push({ key: runKey(run.id), value: payload, expirationTtl: RUN_TTL_S });
  await store.putMany(entries);
}
function hasPendingItems(run) {
  return !!run && (run.banks || []).some(k => {
    const s = run.items?.[k]?.state;
    return s === 'queued' || s === 'running';
  });
}
function staleLimitFor(run) {
  const anyRunning = (run?.banks || []).some(k => run.items?.[k]?.state === 'running');
  return anyRunning ? STALE_RUN_MS : STALE_QUEUED_MS;
}
function isRunActive(run, now = Date.now()) {
  if (!run || run.finishedAt || run.cancelled || !hasPendingItems(run)) return false;
  const last = Date.parse(run.updatedAt || run.startedAt || '');
  return Number.isFinite(last) && now - last <= staleLimitFor(run);
}
async function resolveStaleRun(store, run, now = Date.now()) {
  if (!run || run.finishedAt || !hasPendingItems(run)) return run;
  const last = Date.parse(run.updatedAt || run.startedAt || '');
  if (Number.isFinite(last) && now - last <= staleLimitFor(run)) return run;
  const iso = new Date(now).toISOString();
  for (const k of run.banks || []) {
    const it = run.items?.[k];
    if (it && (it.state === 'queued' || it.state === 'running')) {
      it.state = 'error';
      it.phase = 'timeout';
      it.error = it.error || '同步逾時未回應，請重新觸發同步。';
      it.updatedAt = iso;
    }
  }
  run.finishedAt = iso;
  run.updatedAt = iso;
  await saveRun(store, run);
  return run;
}

function parseChallenge(raw, activeRun, nowMs = Date.now()) {
  if (!raw) return null;
  let ch;
  try { ch = JSON.parse(raw); } catch { return null; }
  if (!ch?.id || !ch?.bank) return null;
  if (ch.expiresAt && Date.parse(ch.expiresAt) <= nowMs) return null;
  if (activeRun && ch.runId && ch.runId !== activeRun.id) return null;
  return ch;
}
async function loadChallenge(store, activeRun) {
  return parseChallenge(await store.get(CHALLENGE_KEY), activeRun);
}
function orderSyncBanks(banks) {
  const auto = banks.filter(k => !MANUAL_SPECS[k]);
  const manual = banks.filter(k => !!MANUAL_SPECS[k]);
  return [...auto, ...manual];
}
function newRun(banks, full, nowIso, id = crypto.randomUUID()) {
  return {
    id,
    startedAt: nowIso,
    updatedAt: nowIso,
    finishedAt: null,
    cancelled: false,
    full: !!full,
    banks: [...banks],
    items: Object.fromEntries(banks.map(k => [k, {
      name: BANKS[k].name,
      state: 'queued',
      phase: 'queued',
      updatedAt: nowIso,
      accounts: 0,
      tx: 0,
      error: '',
      needUser: false,
      retries: 0,
    }])),
  };
}

function corsHeaders(allowed) {
  return {
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    ...(allowed ? { 'Access-Control-Allow-Origin': allowed } : {}),
  };
}
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 1), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}

export function createWorker({
  cloud = defaultCloud,
  syncBank = defaultSyncBank,
  verifyJwt = defaultVerifySupabaseJwt,
  now = () => Date.now(),
} = {}) {
  async function startQueuedRun(env, banks, { full = false } = {}) {
    if (!banks.length) return { error: '尚未設定任何銀行的帳密 Secrets（請用 wrangler secret put 設定，見 bank-agent/worker/README.md）', status: 400 };
    if (!env.SYNC_QUEUE?.send) return { error: '尚未綁定 Cloudflare Queue（SYNC_QUEUE），請先執行 npx wrangler queues create zxb-bank-sync 再重新部署。', status: 500 };
    const hot = createHotStore(env);
    const existing = await resolveStaleRun(hot, await loadRun(hot), now());
    if (isRunActive(existing, now())) return { alreadyRunning: true, run: existing, status: 200 };
    const nowMs = now();
    const iso = new Date(nowMs).toISOString();
    const run = newRun(banks, full, iso);
    await saveRun(hot, run);
    // 若使用者剛取消或剛跑完瀏覽器型銀行，尊重 Browser Run 每 20 秒 1 台上限再送出第一則任務。
    let sendOpts;
    if (banks[0] !== 'ctbc') {
      const lastLaunch = Number(await hot.get(LAST_BROWSER_LAUNCH_KEY));
      const elapsed = Number.isFinite(lastLaunch) ? nowMs - lastLaunch : Infinity;
      if (elapsed >= 0 && elapsed < BROWSER_CHAIN_DELAY_S * 1000) {
        sendOpts = { delaySeconds: Math.max(1, Math.ceil((BROWSER_CHAIN_DELAY_S * 1000 - elapsed) / 1000)) };
      }
    }
    try {
      const msgBody = {
        type: 'sync-bank',
        runId: run.id,
        index: 0,
        bank: banks[0],
        banks: run.banks,
        startedAt: iso,
        enqueuedAt: iso,
        full: !!full,
        attempt: 0,
      };
      if (sendOpts) await env.SYNC_QUEUE.send(msgBody, sendOpts);
      else await env.SYNC_QUEUE.send(msgBody);
    } catch (e) {
      const err = `無法排入同步佇列：${e?.message || e}`;
      for (const k of banks) {
        run.items[k].state = 'error';
        run.items[k].phase = 'error';
        run.items[k].error = err;
        run.items[k].updatedAt = iso;
      }
      run.finishedAt = iso;
      await saveRun(hot, run);
      return { error: err, status: 500 };
    }
    return { queued: true, run, status: 202 };
  }

  async function processQueueMessage(msg, env) {
    if (!msg || msg.type !== 'sync-bank' || !BANKS[msg.bank]) return;
    const bank = msg.bank;
    const hot = createHotStore(env);
    const msgBanks = Array.isArray(msg.banks) && msg.banks.length ? msg.banks.filter(k => BANKS[k]) : [bank];
    const [storedRun, cancelledFlag] = await Promise.all([
      loadRun(hot, msg.runId),
      msg.runId ? hot.get(cancelKey(msg.runId)) : Promise.resolve(null),
    ]);
    // 當未綁定 SYNC_STATE 而退回 KV 時，仍以訊息攜帶的 banks／startedAt 容錯重建初始狀態。
    let currentRun = storedRun || newRun(msgBanks, !!msg.full, msg.startedAt || new Date(now()).toISOString(), msg.runId);
    if (currentRun.finishedAt) return;
    if (cancelledFlag) currentRun.cancelled = true;
    const item = currentRun.items?.[bank];
    if (!item || (item.state !== 'queued' && item.state !== 'running')) return;
    if (currentRun.cancelled) {
      const iso = new Date(now()).toISOString();
      for (const k of currentRun.banks || []) {
        if (currentRun.items[k]?.state === 'queued') {
          currentRun.items[k].state = 'cancelled';
          currentRun.items[k].phase = 'cancelled';
          currentRun.items[k].updatedAt = iso;
        }
      }
      currentRun.finishedAt = iso;
      currentRun.updatedAt = iso;
      await saveRun(hot, currentRun);
      return;
    }

    const tracer = createBankTrace({ bank, name: BANKS[bank].name, queuedAt: msg.enqueuedAt || msg.startedAt, now });

    return runWithTrace(tracer, async () => {
      const touchPhase = async phase => {
        const latest = (await loadRun(hot, msg.runId)) || currentRun;
        if (!latest?.items?.[bank]) return;
        const t = new Date(now()).toISOString();
        latest.items[bank].state = 'running';
        latest.items[bank].phase = phase;
        latest.items[bank].timing = tracer.summary({ finished: false });
        latest.items[bank].updatedAt = t;
        latest.updatedAt = t;
        currentRun = latest;
        await saveRun(hot, latest);
      };

      await touchPhase('login');

      let res;
      try {
        const supa = await cloud(env);
        tracer.mark('cloud_signin', '雲端帳號登入完成');
        const isCancelled = async () => Boolean(msg.runId && await hot.get(cancelKey(msg.runId)));
        res = await syncBank(env, supa, bank, { full: !!msg.full, runId: msg.runId, onPhase: touchPhase, isCancelled, store: hot });
      } catch (e) {
        tracer.mark('exception', e?.code || e?.message || 'Error');
        res = {
          bank,
          at: new Date(now()).toISOString(),
          ok: false,
          error: e?.message || String(e),
          errorCode: String(e?.code || ''),
          needUser: !!e?.needUser,
          paused: false,
          accounts: 0,
          tx: 0,
        };
        log(`${BANKS[bank].name}：佇列執行失敗：${res.error}`);
      }

      const [reloaded, cancelledAfter] = await Promise.all([
        loadRun(hot, msg.runId),
        msg.runId ? hot.get(cancelKey(msg.runId)) : Promise.resolve(null),
      ]);
      const latest = reloaded || currentRun;
      if (!latest?.items?.[bank]) return;
      if (cancelledAfter) latest.cancelled = true;
      const t = new Date(now()).toISOString();
      const curItem = latest.items[bank];

      // Browser Run 暫時容量／頻率上限（429）：延遲重排（最多 3 次），不推進到下一家。
      const attempt = Number(msg.attempt) || 0;
      if (!res.ok && res.errorCode === 'BROWSER_BUSY' && attempt < MAX_CAPACITY_RETRIES && !latest.cancelled) {
        const nextAttempt = attempt + 1;
        const delaySeconds = CAPACITY_RETRY_DELAY_S * nextAttempt;
        tracer.mark('retry_queued', `429 延遲 ${delaySeconds}s 重試（第 ${nextAttempt} 次）`);
        curItem.state = 'queued';
        curItem.phase = 'waiting_quota';
        curItem.retries = nextAttempt;
        curItem.error = res.error || 'Cloudflare Browser Run 用量已滿，稍後自動重試。';
        curItem.timing = res.timing || tracer.summary({ finished: false });
        curItem.updatedAt = t;
        latest.updatedAt = t;
        await saveRun(hot, latest);
        await env.SYNC_QUEUE.send({ ...msg, attempt: nextAttempt, enqueuedAt: t }, { delaySeconds });
        return;
      }

      // 重試 3 次仍遇 429：記錄失敗至雲端與狀態
      if (!res.ok && res.errorCode === 'BROWSER_BUSY') {
        try {
          const supa = await cloud(env);
          await supa.update('categories', feedId(bank), prev => buildFeed(prev, { source: bank, name: BANKS[bank].name, error: res.error, needUser: false, full: !!msg.full }));
        } catch { /* ignore secondary cloud write error */ }
      }

      curItem.state = res.ok ? 'done' : res.skipped ? 'skipped' : res.paused ? 'paused' : 'error';
      curItem.phase = curItem.state;
      curItem.accounts = res.accounts || 0;
      curItem.tx = res.tx || 0;
      curItem.error = res.error || '';
      curItem.needUser = !!res.needUser;
      curItem.timing = res.timing || tracer.summary({ finished: true });
      curItem.updatedAt = t;
      latest.updatedAt = t;

      // Browser Run 今日 10 分鐘免費額度已用盡：不再無效重試，直接中止剩餘需開瀏覽器的銀行（純 API 中信仍可繼續）。
      if (!res.ok && res.errorCode === 'BROWSER_QUOTA_DAILY') {
        let nextApiIndex = -1;
        for (let i = Number(msg.index) + 1; i < latest.banks.length; i++) {
          const k = latest.banks[i];
          if (k === 'ctbc' && !latest.cancelled && nextApiIndex < 0) {
            nextApiIndex = i;
            continue;
          }
          if (k !== 'ctbc' && latest.items[k]?.state === 'queued') {
            latest.items[k].state = 'error';
            latest.items[k].phase = 'error';
            latest.items[k].error = res.error || 'Cloudflare Browser Run 今日免費額度（10 分鐘）已用完，已略過剩餘瀏覽器銀行。';
            latest.items[k].updatedAt = t;
          }
        }
        if (nextApiIndex >= 0) {
          await saveRun(hot, latest);
          await env.SYNC_QUEUE.send(
            {
              type: 'sync-bank',
              runId: latest.id,
              index: nextApiIndex,
              bank: latest.banks[nextApiIndex],
              banks: latest.banks,
              startedAt: latest.startedAt,
              enqueuedAt: t,
              full: !!msg.full,
              attempt: 0,
            },
            { delaySeconds: API_CHAIN_DELAY_S },
          );
          return;
        }
        latest.finishedAt = t;
        await saveRun(hot, latest);
        return;
      }

      const nextIndex = Number(msg.index) + 1;
      if (!latest.cancelled && nextIndex < latest.banks.length) {
        const nextBank = latest.banks[nextIndex];
        // 略過驗證碼（res.skipped）仍已開啟過一次瀏覽器，必須維持 20 秒冷卻避免撞上 1 台 / 20 秒限流。
        const delaySeconds = bank === 'ctbc' || res.paused ? API_CHAIN_DELAY_S : BROWSER_CHAIN_DELAY_S;
        await saveRun(hot, latest);
        await env.SYNC_QUEUE.send(
          {
            type: 'sync-bank',
            runId: latest.id,
            index: nextIndex,
            bank: nextBank,
            banks: latest.banks,
            startedAt: latest.startedAt,
            enqueuedAt: t,
            full: !!msg.full,
            attempt: 0,
          },
          { delaySeconds },
        );
        return;
      }

      if (latest.cancelled) {
        for (const k of latest.banks || []) {
          if (latest.items[k]?.state === 'queued') {
            latest.items[k].state = 'cancelled';
            latest.items[k].phase = 'cancelled';
            latest.items[k].updatedAt = t;
          }
        }
      }
      latest.finishedAt = t;
      await saveRun(hot, latest);
    });
  }

  return {
    async scheduled(controller, env, ctx) {
      ctx.waitUntil(
        startQueuedRun(env, configuredBanks(env), { full: false })
          .catch(e => log(`排程錯誤：${e?.message || e}`)),
      );
    },

    async queue(batch, env) {
      for (const message of batch.messages) {
        try {
          await processQueueMessage(message.body, env);
        } catch (e) {
          log(`Queue 處理異常：${e?.message || e}`);
        } finally {
          // 一律 ack，避免 Cloudflare Queue 自動重試銀行登入導致網銀被鎖。
          message.ack();
        }
      }
    },

    async fetch(request, env) {
      const origin = request.headers.get('origin') || '';
      const allowed = allowOrigin(origin, env.ZXB_ALLOWED_ORIGINS || '');
      if (origin && !allowed) return json({ error: '不允許的來源網站' }, 403);
      const cors = corsHeaders(allowed);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

      if (!(await authorized(request, env, verifyJwt))) {
        return allowed
          ? json({ error: '驗證失敗：請確認已登入與 Worker 相同的帳小簿雲端帳號，或檢查存取權杖。' }, 401, cors)
          : new Response('Not found', { status: 404 });
      }

      const url = new URL(request.url);
      const bank = url.searchParams.get('bank');
      const configured = configuredBanks(env);

      if (request.method === 'POST' && url.pathname === '/sync') {
        if (bank && !BANKS[bank]) return json({ error: `不支援的銀行代碼：${bank}` }, 400, cors);
        if (bank && !configured.includes(bank)) return json({ error: `${BANKS[bank].name}尚未在 Worker 設定帳密 Secrets（或不在 ZXB_BANKS 清單內）。` }, 400, cors);
        const full = url.searchParams.get('full') === '1';
        const approve = url.searchParams.get('approve') === '1';
        if (approve) {
          if (bank !== 'ctbc') return json({ error: 'approve=1 只用於 ?bank=ctbc' }, 400, cors);
          try {
            const supa = await cloud(env);
            const result = await syncBank(env, supa, 'ctbc', { full, approve: true });
            return json({ results: [result] }, 200, cors);
          } catch (e) {
            return json({ error: String(e?.message || e) }, 500, cors);
          }
        }
        const out = await startQueuedRun(env, bank ? [bank] : orderSyncBanks(configured), { full });
        return json(out.error ? { error: out.error } : { queued: !!out.queued, alreadyRunning: !!out.alreadyRunning, run: out.run }, out.status, cors);
      }

      if (request.method === 'POST' && url.pathname === '/challenge') {
        let body;
        try { body = await request.json(); } catch { return json({ error: '請求格式錯誤' }, 400, cors); }
        const id = String(body?.id || '').trim();
        const action = String(body?.action || '').trim();
        if (!id || !['submit', 'refresh', 'skip', 'email', 'sms'].includes(action)) {
          return json({ error: '缺少 id 或不支援的 action（submit／refresh／skip／email／sms）' }, 400, cors);
        }
        const hot = createHotStore(env);
        const cur = await loadChallenge(hot, null);
        if (!cur || cur.id !== id) return json({ error: '這個驗證碼已過期或已處理，請等待最新畫面。' }, 409, cors);
        let code = '';
        if (action === 'submit') {
          code = String(body?.code || '').trim();
          if (!/^[0-9A-Za-z-]{1,16}$/.test(code)) return json({ error: '請輸入正確的英數字驗證碼' }, 400, cors);
        }
        await hot.put(challengeReplyKey(id), JSON.stringify({ action, code }), { expirationTtl: 180 });
        return json({ ok: true }, 200, cors);
      }

      if (request.method === 'POST' && url.pathname === '/cancel') {
        const hot = createHotStore(env);
        const run = await resolveStaleRun(hot, await loadRun(hot), now());
        await hot.delete(CHALLENGE_KEY).catch(() => undefined);
        if (run && !run.finishedAt) {
          const iso = new Date(now()).toISOString();
          run.cancelled = true;
          let stillRunning = false;
          for (const k of run.banks || []) {
            const it = run.items?.[k];
            if (!it) continue;
            if (it.state === 'queued') { it.state = 'cancelled'; it.phase = 'cancelled'; it.updatedAt = iso; }
            else if (it.state === 'running') stillRunning = true;
          }
          if (!stillRunning) run.finishedAt = iso;
          run.updatedAt = iso;
          const payload = JSON.stringify(run);
          await hot.putMany([
            { key: cancelKey(run.id), value: iso, expirationTtl: RUN_TTL_S },
            { key: RUN_KEY, value: payload, expirationTtl: RUN_TTL_S },
            ...(run.id ? [{ key: runKey(run.id), value: payload, expirationTtl: RUN_TTL_S }] : []),
          ]);
        }
        return json({ cancelled: true, run }, 200, cors);
      }

      if (request.method === 'POST' && url.pathname === '/otp') {
        const code = (await request.text()).trim();
        if (bank !== 'ctbc' || !/^\d{4}$/.test(code)) return json({ error: '要用 ?bank=ctbc，內容是四位數驗證碼' }, 400, cors);
        await createHotStore(env).put(otpKey(bank), code, { expirationTtl: 300 });
        return json({ received: true }, 200, cors);
      }

      if (request.method === 'POST' && url.pathname === '/resume') {
        if (!bank) return json({ error: '要指定 ?bank=（或 ?bank=all）' }, 400, cors);
        if (bank === 'all') {
          await Promise.all(ALL_BANK_IDS.map(k => env.STATE.delete(pausedKey(k))));
          return json({ resumed: 'all' }, 200, cors);
        }
        if (!BANKS[bank]) return json({ error: `不支援的銀行代碼：${bank}` }, 400, cors);
        await env.STATE.delete(pausedKey(bank));
        return json({ resumed: bank }, 200, cors);
      }

      if (request.method === 'GET' && url.pathname === '/status') {
        const hot = createHotStore(env);
        const banks = {};
        const [, hotVals] = await Promise.all([
          Promise.all(ALL_BANK_IDS.map(async k => {
            const isCfg = configured.includes(k);
            const [paused, st] = await Promise.all([env.STATE.get(pausedKey(k)), env.STATE.get(statusKey(k))]);
            if (isCfg || paused || st) {
              banks[k] = { name: BANKS[k].name, configured: isCfg, paused: !!paused, last: st ? JSON.parse(st) : null };
            }
          })),
          hot.mget([RUN_KEY, CHALLENGE_KEY]),
        ]);
        let rawRun = parseRun(hotVals[RUN_KEY]);
        if (rawRun?.id && !hot.isStrong) {
          const byId = parseRun(await hot.get(runKey(rawRun.id)));
          rawRun = newerRun(rawRun, byId);
        }
        const run = await resolveStaleRun(hot, rawRun, now());
        const challenge = isRunActive(run, now()) ? parseChallenge(hotVals[CHALLENGE_KEY], run, now()) : null;
        return json({ configured, banks, run, challenge }, 200, cors);
      }

      return new Response('Not found', { status: 404, headers: cors });
    },
  };
}

export default createWorker();
