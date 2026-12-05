// 帳小簿銀行同步（Cloudflare Worker 版）— the cron counterpart of `node cli.mjs sync --auto` for the banks that log in
// with only an id and password (玉山 esun, 星展 dbs). Logs in through Cloudflare Browser Run with the same connectors as
// the computer version (bank-agent/lib), and writes the same hidden feed record (categories/__bank_<bank>__) into the
// user's own 帳小簿 cloud data, so the app's 「銀行同步」 page needs no change.
//
//   cron (wrangler.jsonc)          sync every bank in ZXB_BANKS
//   POST /sync[?bank=esun][&full=1] sync now and answer with a summary (no transactions)      ┐ need
//   POST /resume?bank=esun          clear the pause set after the bank refused the password     │ Authorization:
//   GET  /status                    paused banks and the last result of each                    ┘ Bearer <ZXB_SYNC_TOKEN>
//
// Secrets (wrangler secret put): ZXB_EMAIL, ZXB_PASSWORD, ZXB_SUPABASE_URL, ZXB_SUPABASE_KEY, ZXB_ESUN_USERID,
// ZXB_ESUN_ACCOUNT, ZXB_ESUN_PASSWORD, ZXB_DBS_ACCOUNT, ZXB_DBS_PASSWORD and, for the HTTP routes, ZXB_SYNC_TOKEN.
import { createDbs } from '../../lib/dbs.mjs';
import { createEsun } from '../../lib/esun.mjs';
import { buildFeed, feedId } from '../../lib/feed.mjs';
import { Supa } from '../../lib/supa.mjs';
import { NeedUserError } from '../../lib/util.mjs';
import { browserRunLauncher } from './browser.mjs';

const BANKS = {
  esun: { name: '玉山銀行', fields: [['userId', 'ZXB_ESUN_USERID'], ['account', 'ZXB_ESUN_ACCOUNT'], ['password', 'ZXB_ESUN_PASSWORD']], create: createEsun },
  dbs: { name: '星展銀行', fields: [['account', 'ZXB_DBS_ACCOUNT'], ['password', 'ZXB_DBS_PASSWORD']], create: createDbs },
};
// Error codes that mean the bank refused the id or password (as in cli.mjs): stop logging in until /resume.
const LOGIN_REJECTED = new Set(['ESUN_LOGIN', 'ESUN_FORM', 'DBS_LOGIN']);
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

async function cloud(env) {
  const url = String(env.ZXB_SUPABASE_URL || ''), key = String(env.ZXB_SUPABASE_KEY || '');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !key) throw new Error('ZXB_SUPABASE_URL／ZXB_SUPABASE_KEY 沒有設定或格式不對（和 js/sync-config.js 的 url、publishableKey 相同）');
  if (!env.ZXB_EMAIL || !env.ZXB_PASSWORD) throw new Error('還沒設定帳小簿雲端帳號：請執行 wrangler secret put ZXB_EMAIL 與 ZXB_PASSWORD');
  const supa = new Supa({ url, key });
  await supa.signIn(env.ZXB_EMAIL, env.ZXB_PASSWORD);
  return supa;
}

async function syncBank(env, supa, bank, { full = false } = {}) {
  const b = BANKS[bank];
  let result, error, needUser = false;
  if (await env.STATE.get(pausedKey(bank))) {
    // Banks lock online banking after a few wrong passwords: one refusal stops the cron until the user says it is fixed.
    error = `${b.name}上次登入被銀行拒絕（帳號或密碼不對），為了避免網銀被鎖住，已暫停自動登入。確認可以登入後，用 wrangler secret put 更新密碼，再呼叫 POST /resume?bank=${bank}。`;
    needUser = true; log(`${b.name}：已暫停（上次登入被拒絕）`);
  } else {
    log(`${b.name}：開始同步${full ? '（分批回查最久紀錄）' : ''}`);
    try {
      const connector = b.create({ log, full, launch: browserRunLauncher(env), onRaw: raw => { if (raw?.diag) log(`${b.name} 診斷：${JSON.stringify(raw.diag)}`); } });
      result = await connector.sync(bankConfig(env, bank));
    } catch (e) {
      error = e?.message || String(e); needUser = !!e?.needUser;
      if (LOGIN_REJECTED.has(e?.code)) {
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
      try { return json(await runSync(env, bank ? [bank] : configuredBanks(env), { full: url.searchParams.get('full') === '1' })); } catch (e) { return json({ error: String(e?.message || e) }, 500); }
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
