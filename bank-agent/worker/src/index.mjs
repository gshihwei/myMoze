// 帳小簿銀行同步（Cloudflare Worker 版）— the cron counterpart of `node cli.mjs sync --auto` for the banks that log in
// (玉山 esun, 星展 dbs, 中信 ctbc, and — not yet tried against the real banks — 永豐 sinopac, 台新 taishin, 台北富邦
// fubon, 聯邦 ubot, 國泰世華 cathay, see auto-login.mjs). The web banks log in through Cloudflare Browser Run, 中信 calls
// its mobile-banking API directly; all use the same connectors as the computer version (bank-agent/lib), and writes the same hidden feed record (categories/__bank_<bank>__) into the
// user's own 帳小簿 cloud data, so the app's 「銀行同步」 page needs no change.
//
//   cron (wrangler.jsonc)          sync every bank in ZXB_BANKS
//   POST /sync[?bank=esun][&full=1] sync now and answer with a summary (no transactions)      ┐ need
//   POST /sync?bank=ctbc&approve=1  also wait for 中信's App approval or e-mail code (node approve-ctbc.mjs does this)
//   POST /otp?bank=ctbc             body: the four-digit e-mail code the waiting sync needs
//   POST /resume?bank=esun          clear the pause set after the bank refused the password     │ Authorization:
//   GET  /status                    paused banks and the last result of each                    ┘ Bearer <ZXB_SYNC_TOKEN>
//
// Secrets (wrangler secret put): ZXB_EMAIL, ZXB_PASSWORD, ZXB_SUPABASE_URL, ZXB_SUPABASE_KEY, ZXB_ESUN_USERID,
// ZXB_ESUN_ACCOUNT, ZXB_ESUN_PASSWORD, ZXB_DBS_ACCOUNT, ZXB_DBS_PASSWORD, ZXB_CTBC_USERID, ZXB_CTBC_ACCOUNT,
// ZXB_CTBC_PASSWORD and, for the HTTP routes, ZXB_SYNC_TOKEN.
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
import { autoLogin, LOGIN_SPECS } from './auto-login.mjs';
import { browserRunLauncher } from './browser.mjs';

function threeFields(bank) {
  return [['userId', `ZXB_${bank}_USERID`], ['account', `ZXB_${bank}_ACCOUNT`], ['password', `ZXB_${bank}_PASSWORD`]];
}
const BANKS = {
  esun: { name: '玉山銀行', fields: [['userId', 'ZXB_ESUN_USERID'], ['account', 'ZXB_ESUN_ACCOUNT'], ['password', 'ZXB_ESUN_PASSWORD']], create: createEsun },
  dbs: { name: '星展銀行', fields: [['account', 'ZXB_DBS_ACCOUNT'], ['password', 'ZXB_DBS_PASSWORD']], create: createDbs },
  ctbc: { name: '中國信託', fields: [['userId', 'ZXB_CTBC_USERID'], ['account', 'ZXB_CTBC_ACCOUNT'], ['password', 'ZXB_CTBC_PASSWORD']], create: createCtbc },
  // These need a picture code or a confirmed click: auto-login.mjs does it with Workers AI.
  sinopac: { name: '永豐銀行', fields: threeFields('SINOPAC'), create: createSinopac },
  taishin: { name: '台新銀行', fields: threeFields('TAISHIN'), create: createTaishin },
  fubon: { name: '台北富邦銀行', fields: threeFields('FUBON'), create: createFubon },
  ubot: { name: '聯邦銀行', fields: threeFields('UBOT'), create: createUbot },
  cathay: { name: '國泰世華銀行', fields: threeFields('CATHAY'), create: createCathay },
};
// Error codes that mean the bank refused the id or password (as in cli.mjs): stop logging in until /resume.
const LOGIN_REJECTED = new Set(['ESUN_LOGIN', 'ESUN_FORM', 'DBS_LOGIN', 'CTBC_LOGIN_FAILED']);
// auto-login.mjs could not tell what the bank answered: never send the password again until the user has checked.
const UNKNOWN_LOGIN = 'AUTO_LOGIN_UNKNOWN';
// 中信 asks for something only the user can do (approve in the App, e-mail code, new password): stop as well, so the
// cron does not send a new approval request to the phone every day.
const NEEDS_USER_FIRST = new Set(['CTBC_TWO_STAGE', 'CTBC_VERIFY_IN_APP', 'CTBC_PASSWORD_CHANGE', 'CTBC_VERIFICATION_EXPIRED']);
const LOCK_KEY = 'lock', LOCK_TTL_S = 30 * 60;
const pausedKey = bank => `paused:${bank}`, statusKey = bank => `status:${bank}`;

const log = line => console.log(line);

function configuredBanks(env) {
  return String(env.ZXB_BANKS || '').split(',').map(s => s.trim()).filter(k => BANKS[k]);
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

// 中信 knows the Worker as one phone: the made-up device code and the bank's seed must be the same on every run, so they
// are kept in KV (one per login; changing the account starts a new device, as `cli.mjs add ctbc` does).
async function bankDevice(env, bank, cfg) {
  if (bank !== 'ctbc') return { cfg, options: {} };
  const key = `device:${bank}:${sha256Hex(`${cfg.userId}\n${cfg.account}`).slice(0, 16)}`;
  let device = JSON.parse((await env.STATE.get(key)) || '{}');
  return { cfg: { ...cfg, ...device }, options: { onDevice: async d => { device = { ...device, ...d }; await env.STATE.put(key, JSON.stringify(device)); } } };
}

// 中信 asks a new device to be approved once. Only a manual /sync?approve=1 waits for it (the cron has no one to ask):
// App approval is polled every APPROVE_POLL_MS (the connector asks up to 8 times); an e-mail code arrives through /otp.
const APPROVE_POLL_MS = 20_000, OTP_WAIT_MS = 180_000, OTP_POLL_MS = 3_000;
const otpKey = bank => `otp:${bank}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function approver(env, bank) {
  return {
    say: line => log(line),
    async ask(prompt) {
      if (!/Email 的四位數/.test(prompt)) { await sleep(APPROVE_POLL_MS); return ''; }
      for (let waited = 0; waited < OTP_WAIT_MS; waited += OTP_POLL_MS) {
        const code = await env.STATE.get(otpKey(bank));
        if (code) { await env.STATE.delete(otpKey(bank)); return code; }
        await sleep(OTP_POLL_MS);
      }
      throw new NeedUserError('沒有收到中國信託的 Email 驗證碼，請重新執行 node approve-ctbc.mjs。', 'CTBC_VERIFICATION_EXPIRED');
    },
  };
}

async function cloud(env) {
  const url = String(env.ZXB_SUPABASE_URL || ''), key = String(env.ZXB_SUPABASE_KEY || '');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !key) throw new Error('ZXB_SUPABASE_URL／ZXB_SUPABASE_KEY 沒有設定或格式不對（和 js/sync-config.js 的 url、publishableKey 相同）');
  if (!env.ZXB_EMAIL || !env.ZXB_PASSWORD) throw new Error('還沒設定帳小簿雲端帳號：請執行 wrangler secret put ZXB_EMAIL 與 ZXB_PASSWORD');
  const supa = new Supa({ url, key });
  await supa.signIn(env.ZXB_EMAIL, env.ZXB_PASSWORD);
  return supa;
}

async function syncBank(env, supa, bank, { full = false, approve = false } = {}) {
  const b = BANKS[bank];
  // asking to approve is the user saying they are ready: lift the pause and drop any old code
  if (approve) await Promise.all([env.STATE.delete(pausedKey(bank)), env.STATE.delete(otpKey(bank))]);
  let result, error, needUser = false;
  if (await env.STATE.get(pausedKey(bank))) {
    // Banks lock online banking after a few wrong passwords: one refusal stops the cron until the user says it is fixed.
    error = `${b.name}上次登入被銀行拒絕或需要你先處理，為了避免網銀被鎖住，已暫停自動登入。確認可以登入後（密碼改過要用 wrangler secret put 更新），再呼叫 POST /resume?bank=${bank}。`;
    needUser = true; log(`${b.name}：已暫停`);
  } else {
    log(`${b.name}：開始同步${full ? '（分批回查最久紀錄）' : ''}`);
    try {
      const { cfg, options } = await bankDevice(env, bank, bankConfig(env, bank));
      const connector = b.create({ log, full, launch: browserRunLauncher(env), onRaw: raw => { if (raw?.diag) log(`${b.name} 診斷：${JSON.stringify(raw.diag)}`); }, ...options, ...(LOGIN_SPECS[bank] ? { autoLogin: autoLogin(env, bank) } : {}), ...(approve ? { interact: approver(env, bank) } : {}) });
      result = await connector.sync(cfg);
    } catch (e) {
      error = e?.message || String(e); needUser = !!e?.needUser;
      // the computer version's advice (approve from the terminal) cannot help here: the Worker is its own device
      if (e?.code === 'CTBC_TWO_STAGE') error = '中國信託要求在 App 或 Email 確認 Worker 這個登入裝置：請在 bank-agent/worker 執行 node approve-ctbc.mjs。';
      if (LOGIN_REJECTED.has(e?.code) || NEEDS_USER_FIRST.has(e?.code) || e?.code === UNKNOWN_LOGIN) {
        await env.STATE.put(pausedKey(bank), new Date().toISOString());
        error += `\n為了避免網銀被鎖住，Worker 之後不會再自動登入${b.name}，直到呼叫 POST /resume?bank=${bank}。`;
      }
    }
  }
  // update() may call the builder again after a version conflict: buildFeed is pure, so that is safe.
  await supa.update('categories', feedId(bank), prev => buildFeed(prev, { source: bank, name: b.name, result, error, needUser, full }));
  const status = { at: new Date().toISOString(), ok: !!result, error: error || '', needUser, accounts: result?.accounts.length ?? 0, tx: result?.tx.length ?? 0 };
  await env.STATE.put(statusKey(bank), JSON.stringify(status));
  log(result ? `${b.name}：完成，${status.accounts} 個帳戶、${status.tx} 筆明細` : `${b.name}：${needUser ? '需要你處理' : '失敗'}：${error}`);
  return { bank, ...status };
}

// One sync at a time (cron and /sync may overlap). KV is eventually consistent, so this is a best-effort guard.
async function runSync(env, banks, opts) {
  if (await env.STATE.get(LOCK_KEY)) { log('另一個同步正在執行，略過'); return { skipped: 'busy', results: [] }; }
  await env.STATE.put(LOCK_KEY, new Date().toISOString(), { expirationTtl: LOCK_TTL_S });
  try {
    if (!banks.length) return { results: [] };
    const supa = await cloud(env), results = [];
    for (const bank of banks) results.push(await syncBank(env, supa, bank, opts));
    return { results };
  } finally { await env.STATE.delete(LOCK_KEY); }
}

// Constant-time token check (hash first, so the lengths always match).
async function authorized(request, env) {
  const want = String(env.ZXB_SYNC_TOKEN || ''); if (want.length < 24) return false;
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const enc = new TextEncoder(), [a, b] = await Promise.all([got, want].map(s => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}
const json = (data, status = 200) => new Response(JSON.stringify(data, null, 1), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runSync(env, configuredBanks(env), { full: false }).catch(e => log(`錯誤：${e?.message || e}`)));
  },

  async fetch(request, env) {
    // Without a token (or with a wrong one) the Worker looks like it has no routes at all.
    if (!(await authorized(request, env))) return new Response('Not found', { status: 404 });
    const url = new URL(request.url), bank = url.searchParams.get('bank');
    if (bank && !configuredBanks(env).includes(bank)) return json({ error: `ZXB_BANKS 裡沒有這家銀行：${bank}` }, 400);
    if (request.method === 'POST' && url.pathname === '/sync') {
      const approve = url.searchParams.get('approve') === '1';
      if (approve && bank !== 'ctbc') return json({ error: 'approve=1 只用於 ?bank=ctbc' }, 400);
      try { return json(await runSync(env, bank ? [bank] : configuredBanks(env), { full: url.searchParams.get('full') === '1', approve })); } catch (e) { return json({ error: String(e?.message || e) }, 500); }
    }
    if (request.method === 'POST' && url.pathname === '/otp') {
      const code = (await request.text()).trim();
      if (bank !== 'ctbc' || !/^\d{4}$/.test(code)) return json({ error: '要用 ?bank=ctbc，內容是四位數驗證碼' }, 400);
      await env.STATE.put(otpKey(bank), code, { expirationTtl: 300 }); return json({ received: true });
    }
    if (request.method === 'POST' && url.pathname === '/resume') {
      if (!bank) return json({ error: '要指定 ?bank=' }, 400);
      await env.STATE.delete(pausedKey(bank)); return json({ resumed: bank });
    }
    if (request.method === 'GET' && url.pathname === '/status') {
      const out = {};
      for (const k of configuredBanks(env)) {
        const [paused, st] = await Promise.all([env.STATE.get(pausedKey(k)), env.STATE.get(statusKey(k))]);
        out[k] = { name: BANKS[k].name, paused: !!paused, last: st ? JSON.parse(st) : null };
      }
      return json(out);
    }
    return new Response('Not found', { status: 404 });
  },
};
