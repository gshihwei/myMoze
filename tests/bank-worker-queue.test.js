// V27.9.0 銀行同步一鍵同步（Cloudflare Worker + Queues + App UI）測試
'use strict';
const { bundle, test, assert, fs, path, root } = require('./_bundle.js');
const { pathToFileURL } = require('node:url');

const workerMod = () => import(pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'index.mjs')).href);

function fakeKV() {
  const m = new Map();
  return {
    map: m,
    get: async k => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async k => { m.delete(k); },
  };
}
function fakeQueue() {
  const sent = [];
  return {
    sent,
    send: async (body, opts) => { sent.push({ body, opts }); },
  };
}
function allEightSecrets() {
  return {
    ZXB_EMAIL: 'owner@example.com',
    ZXB_PASSWORD: 'pw',
    ZXB_SUPABASE_URL: 'https://demo.supabase.co',
    ZXB_SUPABASE_KEY: 'key',
    ZXB_ESUN_USERID: 'A1', ZXB_ESUN_ACCOUNT: 'u', ZXB_ESUN_PASSWORD: 'p',
    ZXB_DBS_ACCOUNT: 'u', ZXB_DBS_PASSWORD: 'p',
    ZXB_CTBC_USERID: 'A1', ZXB_CTBC_ACCOUNT: 'u', ZXB_CTBC_PASSWORD: 'p',
    ZXB_SINOPAC_USERID: 'A1', ZXB_SINOPAC_ACCOUNT: 'u', ZXB_SINOPAC_PASSWORD: 'p',
    ZXB_TAISHIN_USERID: 'A1', ZXB_TAISHIN_ACCOUNT: 'u', ZXB_TAISHIN_PASSWORD: 'p',
    ZXB_FUBON_USERID: 'A1', ZXB_FUBON_ACCOUNT: 'u', ZXB_FUBON_PASSWORD: 'p',
    ZXB_UBOT_USERID: 'A1', ZXB_UBOT_ACCOUNT: 'u', ZXB_UBOT_PASSWORD: 'p',
    ZXB_CATHAY_USERID: 'A1', ZXB_CATHAY_ACCOUNT: 'u', ZXB_CATHAY_PASSWORD: 'p',
  };
}

test('Worker CORS 與銀行自動偵測：允許官方站台與 localhost，ZXB_BANKS 留空自動偵測全部 8 家已設 Secrets 的銀行', async () => {
  const { allowOrigin, configuredBanks, ALL_BANK_IDS } = await workerMod();
  assert.equal(allowOrigin('https://gshihwei.github.io'), 'https://gshihwei.github.io');
  assert.equal(allowOrigin('http://localhost:5600'), 'http://localhost:5600');
  assert.equal(allowOrigin('https://evil.example'), '');
  assert.equal(allowOrigin('https://my.site', 'https://my.site, https://b.site'), 'https://my.site');
  assert.deepEqual(ALL_BANK_IDS, ['esun', 'dbs', 'ctbc', 'sinopac', 'taishin', 'fubon', 'ubot', 'cathay']);
  assert.deepEqual(configuredBanks({ ZXB_BANKS: '', ...allEightSecrets() }), ALL_BANK_IDS);
  assert.deepEqual(configuredBanks({ ZXB_BANKS: '', ZXB_DBS_ACCOUNT: 'u', ZXB_DBS_PASSWORD: 'p', ZXB_UBOT_USERID: 'A1', ZXB_UBOT_ACCOUNT: 'u', ZXB_UBOT_PASSWORD: 'p' }), ['dbs', 'ubot']);
  assert.deepEqual(configuredBanks({ ZXB_BANKS: 'ubot, esun, nope, ubot', ...allEightSecrets() }), ['ubot', 'esun']);
});

test('Worker 驗證與 CORS：支援 Supabase JWT 驗證擁有者與靜態 Token；未授權來源回 403、無 Origin 未驗證回 404', async () => {
  const { createWorker } = await workerMod();
  const env = { STATE: fakeKV(), SYNC_QUEUE: fakeQueue(), ZXB_SYNC_TOKEN: '0123456789abcdef0123456789abcdef', ZXB_BANKS: 'esun', ...allEightSecrets() };
  const w = createWorker({ verifyJwt: async tok => tok === 'valid-supa-jwt' });

  // Disallowed origin → 403
  const r403 = await w.fetch(new Request('https://w.workers.dev/status', { headers: { origin: 'https://evil.example' } }), env);
  assert.equal(r403.status, 403);

  // Preflight OPTIONS → 204 with CORS
  const rOpt = await w.fetch(new Request('https://w.workers.dev/sync', { method: 'OPTIONS', headers: { origin: 'https://gshihwei.github.io' } }), env);
  assert.equal(rOpt.status, 204);
  assert.equal(rOpt.headers.get('access-control-allow-origin'), 'https://gshihwei.github.io');

  // Unauthenticated without Origin → 404 stealth; with allowed Origin → 401 + CORS
  assert.equal((await w.fetch(new Request('https://w.workers.dev/status'), env)).status, 404);
  const r401 = await w.fetch(new Request('https://w.workers.dev/status', { headers: { origin: 'https://gshihwei.github.io' } }), env);
  assert.equal(r401.status, 401);
  assert.equal(r401.headers.get('access-control-allow-origin'), 'https://gshihwei.github.io');

  // Valid Supabase JWT → 200
  const rJwt = await w.fetch(new Request('https://w.workers.dev/status', { headers: { origin: 'https://gshihwei.github.io', authorization: 'Bearer valid-supa-jwt' } }), env);
  assert.equal(rJwt.status, 200);
  const st = await rJwt.json();
  assert.deepEqual(st.configured, ['esun']);

  // Valid static ZXB_SYNC_TOKEN → 200
  const rTok = await w.fetch(new Request('https://w.workers.dev/status', { headers: { authorization: `Bearer ${env.ZXB_SYNC_TOKEN}` } }), env);
  assert.equal(rTok.status, 200);
});

test('Worker Cloudflare Queues 串接流程：202 排入、去重、瀏覽器間隔 20 秒、API 間隔 2 秒、429 容量重試、一律 ack', async () => {
  const { createWorker, BROWSER_CHAIN_DELAY_S, API_CHAIN_DELAY_S, CAPACITY_RETRY_DELAY_S } = await workerMod();
  const state = fakeKV(), queue = fakeQueue();
  const env = { STATE: state, SYNC_QUEUE: queue, ZXB_BANKS: 'esun,ctbc,ubot', ...allEightSecrets() };
  let clock = Date.parse('2026-12-10T01:00:00Z'), ubotCalls = 0;
  const ran = [];
  const w = createWorker({
    verifyJwt: async tok => tok === 'jwt',
    cloud: async () => ({ update: async () => ({}) }),
    now: () => clock,
    syncBank: async (_env, _supa, bank, { onPhase }) => {
      ran.push(bank);
      await onPhase?.('login');
      if (bank === 'ubot' && ++ubotCalls === 1) {
        return { bank, at: new Date(clock).toISOString(), ok: false, error: 'Browser Run 429', errorCode: 'BROWSER_BUSY', needUser: false, paused: false, accounts: 0, tx: 0 };
      }
      await onPhase?.('saving');
      return { bank, at: new Date(clock).toISOString(), ok: true, error: '', errorCode: '', needUser: false, paused: false, accounts: 2, tx: 5 };
    },
  });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };

  // 1) POST /sync → 202 queued, only first bank enqueued
  const r1 = await w.fetch(new Request('https://w.workers.dev/sync', { method: 'POST', headers: auth }), env);
  assert.equal(r1.status, 202);
  const d1 = await r1.json();
  assert.equal(d1.queued, true);
  assert.deepEqual(d1.run.banks, ['esun', 'ctbc', 'ubot']);
  assert.equal(queue.sent.length, 1);
  assert.equal(queue.sent[0].body.bank, 'esun');
  assert.equal(queue.sent[0].opts, undefined);

  // 2) Duplicate POST /sync while active → 200 alreadyRunning, no extra enqueue
  const rDup = await w.fetch(new Request('https://w.workers.dev/sync', { method: 'POST', headers: auth }), env);
  assert.equal(rDup.status, 200);
  assert.equal((await rDup.json()).alreadyRunning, true);
  assert.equal(queue.sent.length, 1);

  const deliver = async idx => {
    let acked = 0;
    clock += 5000;
    await w.queue({ messages: [{ body: queue.sent[idx].body, ack: () => { acked++; } }] }, env);
    assert.equal(acked, 1, '每則 Queue 訊息一律 ack，不讓平台盲目重試登入');
  };

  // 3) Process esun (browser) → chains ctbc with 20s delay
  await deliver(0);
  assert.equal(queue.sent.length, 2);
  assert.equal(queue.sent[1].body.bank, 'ctbc');
  assert.equal(queue.sent[1].opts.delaySeconds, BROWSER_CHAIN_DELAY_S);

  // 4) Process ctbc (API) → chains ubot with 2s delay
  await deliver(1);
  assert.equal(queue.sent.length, 3);
  assert.equal(queue.sent[2].body.bank, 'ubot');
  assert.equal(queue.sent[2].opts.delaySeconds, API_CHAIN_DELAY_S);

  // 5) Process ubot → hits BROWSER_BUSY (429) → re-enqueues ubot (attempt 1, delay 30s)
  await deliver(2);
  assert.equal(queue.sent.length, 4);
  assert.equal(queue.sent[3].body.bank, 'ubot');
  assert.equal(queue.sent[3].body.attempt, 1);
  assert.equal(queue.sent[3].opts.delaySeconds, CAPACITY_RETRY_DELAY_S);
  const mid = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.equal(mid.run.items.ubot.phase, 'waiting_quota');
  assert.equal(mid.run.finishedAt, null);

  // 6) Retry ubot succeeds → run finishes
  await deliver(3);
  assert.equal(queue.sent.length, 4);
  assert.deepEqual(ran, ['esun', 'ctbc', 'ubot', 'ubot']);
  const fin = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.ok(fin.run.finishedAt);
  assert.deepEqual(['esun', 'ctbc', 'ubot'].map(k => fin.run.items[k].state), ['done', 'done', 'done']);
});

test('Worker 取消同步與全部解除暫停：POST /cancel 阻止後續佇列執行、POST /resume?bank=all 清空暫停', async () => {
  const { createWorker } = await workerMod();
  const state = fakeKV(), queue = fakeQueue();
  const env = { STATE: state, SYNC_QUEUE: queue, ZXB_BANKS: 'esun,dbs', ...allEightSecrets() };
  await state.put('paused:esun', '2026-12-10T00:00:00Z');
  await state.put('paused:ubot', '2026-12-10T00:00:00Z');
  let called = 0;
  const w = createWorker({
    verifyJwt: async () => true,
    cloud: async () => ({}),
    syncBank: async () => { called++; return { ok: true }; },
  });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };

  const rRes = await w.fetch(new Request('https://w.workers.dev/resume?bank=all', { method: 'POST', headers: auth }), env);
  assert.equal(rRes.status, 200);
  assert.equal(await state.get('paused:esun'), null);
  assert.equal(await state.get('paused:ubot'), null);

  await w.fetch(new Request('https://w.workers.dev/sync', { method: 'POST', headers: auth }), env);
  const rCan = await w.fetch(new Request('https://w.workers.dev/cancel', { method: 'POST', headers: auth }), env);
  assert.equal(rCan.status, 200);
  assert.equal((await rCan.json()).run.cancelled, true);

  let acked = 0;
  await w.queue({ messages: [{ body: queue.sent[0].body, ack: () => { acked++; } }] }, env);
  assert.equal(acked, 1);
  assert.equal(called, 0, '取消後不再登入銀行');
});

test('App 前端銀行同步頁：顯示一鍵同步按鈕、即時 Queue 進度列、單家同步與中信裝置核准介面', () => {
  const b = bundle({
    accounts: [], projects: [], budgets: [], loans: [], recurring: [], transactions: [],
    categories: [{
      id: '__bank_ctbc__', kind: 'prefs', hidden: true,
      bank: { source: 'ctbc', name: '中國信託', ok: false, need: true, error: '需核准', accounts: [{ id: 'ctbc:dep:1234', name: '中信活存', type: 'bank', currency: 'TWD', balance: 1000 }], tx: [] },
    }],
  });
  b.run(`
    window.MozeSync = { isLoggedIn: () => true, account: () => 'me@x.tw', getAccessToken: async () => 'jwt' };
    var __p = { bankWorkerUrl: 'https://zxb-bank-agent.me.workers.dev' };
    prefs = () => __p;
    setPref = (k, v) => { __p[k] = v; };
  `);
  assert.equal(b.run("bankWorkerUrlClean('https://zxb-bank-agent.me.workers.dev/')"), 'https://zxb-bank-agent.me.workers.dev');
  assert.equal(b.run("bankWorkerUrlClean('javascript:alert(1)')"), null);
  assert.equal(b.run("prefSyncKeys().includes('bankWorkerUrl')"), true);
  assert.match(fs.readFileSync(path.join(root, 'js', 'sync.js'), 'utf8'), /getAccessToken:/);

  b.run(`window.__bankWork = {
    status: { configured: ['esun', 'ctbc'], banks: { esun: { name: '玉山銀行', configured: true, paused: false }, ctbc: { name: '中國信託', configured: true, paused: true } } },
    run: {
      id: 'r1', startedAt: '2026-12-10T01:00:00Z', updatedAt: '2026-12-10T01:00:10Z', finishedAt: null, cancelled: false,
      banks: ['esun', 'ctbc'],
      items: {
        esun: { name: '玉山銀行', state: 'done', phase: 'done', accounts: 2, tx: 10, error: '' },
        ctbc: { name: '中國信託', state: 'running', phase: 'login', accounts: 0, tx: 0, error: '' },
      },
    },
    busy: false, error: '', timer: null, doneCount: 1, dismissedRunId: '', ctbcApprove: true, ctbcMsg: '請在手機中信 App 按確認',
  }`);
  const html = b.run("bankViewHTML({ tab: 'todo', link: null, bank: '', workerCfg: false })[1]");
  assert.match(html, /data-bank-sync-all/);
  assert.match(html, /同步中 1\/2/);
  assert.match(html, /Cloudflare Queues 逐家執行/);
  assert.match(html, /✓ 2 帳戶・10 筆/);
  assert.match(html, /登入讀取中…/);
  assert.match(html, /data-bank-cancel/);
  assert.match(html, /data-bank-sync-one="ctbc"/);
  assert.match(html, /data-bank-resume-sync="ctbc"/);
  assert.match(html, /data-bank-ctbc-approve/);
  assert.match(html, /data-bank-ctbc-otp/);

  const cfgHtml = b.run("bankViewHTML({ tab: 'todo', link: null, bank: '', workerCfg: true })[1]");
  assert.match(cfgHtml, /雲端一鍵同步設定/);
  assert.match(cfgHtml, /npx wrangler queues create zxb-bank-sync/);
  assert.match(cfgHtml, /玉山銀行、中國信託/);
  assert.match(cfgHtml, /data-bank-sync-one="esun"/);
  assert.match(cfgHtml, /data-bank-resume-sync="ctbc"/);
  assert.match(cfgHtml, /data-bank-ctbc-approve/);

  // Finished run panel also shows per-bank sync / resume / CTBC approve buttons
  b.run(`window.__bankWork.run.finishedAt = '2026-12-10T01:02:00Z'; window.__bankWork.run.items.ctbc.state = 'paused';`);
  const finHtml = b.run("bankRunHTML()");
  assert.match(finHtml, /data-bank-sync-one="esun"/);
  assert.match(finHtml, /data-bank-resume-sync="ctbc"/);
  assert.match(finHtml, /data-bank-ctbc-approve/);
});

test('Worker push-secrets.mjs：自動轉出全部 8 家銀行與 Supabase 設定、略過不完整銀行、支援解析 secret list', async () => {
  const mod = await import(pathToFileURL(path.join(root, 'bank-agent', 'worker', 'push-secrets.mjs')).href);
  const { payload, importedBanks } = mod.buildInitialPayload({
    syncCfg: { url: 'https://demo.supabase.co', key: 'pub-key' },
    localSecrets: {
      supabase: { email: 'me@example.com' },
      banks: {
        esun: { userId: 'a123456789', account: 'u1', password: 'p1' },
        dbs: { account: 'u2', password: 'p2' },
        ubot: { userId: 'b123456789', account: 'u3', password: 'p3' },
        cathay: { userId: 'c123456789', account: 'u4' }, // missing password -> skipped
      },
    },
  });
  assert.deepEqual(importedBanks, ['esun', 'dbs', 'ubot']);
  assert.equal(payload.ZXB_SUPABASE_URL, 'https://demo.supabase.co');
  assert.equal(payload.ZXB_SUPABASE_KEY, 'pub-key');
  assert.equal(payload.ZXB_EMAIL, 'me@example.com');
  assert.equal(payload.ZXB_ESUN_USERID, 'A123456789');
  assert.equal(payload.ZXB_DBS_ACCOUNT, 'u2');
  assert.equal(payload.ZXB_UBOT_USERID, 'B123456789');
  assert.equal(payload.ZXB_CATHAY_USERID, undefined);

  const keys = mod.parseSecretListOutput('[{"name":"ZXB_EMAIL","type":"secret_text"},{"name":"ZXB_PASSWORD","type":"secret_text"}]');
  assert.deepEqual([...keys], ['ZXB_EMAIL', 'ZXB_PASSWORD']);

  const src = fs.readFileSync(path.join(root, 'bank-agent', 'worker', 'push-secrets.mjs'), 'utf8');
  assert.match(src, /runWrangler\(\['secret', 'bulk'\], \{ input: JSON\.stringify\(payload\) \}\)/);
  assert.doesNotMatch(src, /writeFileSync/, '不把明文密碼寫成暫存檔');
});

test('Worker 手動驗證碼流程：POST /challenge 接收使用者輸入、換圖與略過；一鍵同步先排無驗證碼銀行；前端顯示圖片與輸入框', async () => {
  const { createWorker } = await workerMod();
  const manualMod = await import(pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'manual-login.mjs')).href);
  const { CHALLENGE_KEY, challengeReplyKey, isWrongCaptcha } = manualMod;
  for (const m of ['圖形驗證碼輸入錯誤', '驗證碼有誤，請重新輸入']) assert.equal(isWrongCaptcha(m), true, m);
  for (const m of ['使用者密碼錯誤', '帳號已鎖定', '簡訊驗證碼已寄出']) assert.equal(isWrongCaptcha(m), false, m);

  // Automatic banks are ordered before manual-captcha banks on sync-all
  const state = fakeKV(), queue = fakeQueue();
  const env = { STATE: state, SYNC_QUEUE: queue, ZXB_BANKS: 'sinopac,esun,taishin,ctbc', ...allEightSecrets() };
  const w = createWorker({ verifyJwt: async () => true, cloud: async () => ({}) });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };
  const rSync = await w.fetch(new Request('https://w.workers.dev/sync', { method: 'POST', headers: auth }), env);
  const dSync = await rSync.json();
  assert.deepEqual(dSync.run.banks, ['esun', 'ctbc', 'sinopac', 'taishin']);

  // Active challenge exposed in GET /status and answered via POST /challenge
  const ch = {
    id: 'cap-1', runId: dSync.run.id, bank: 'sinopac', name: '永豐銀行', kind: 'captcha',
    hint: '6 位數字', imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=', error: '',
    attempt: 1, maxAttempts: 3, submitting: false, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await state.put(CHALLENGE_KEY, JSON.stringify(ch));
  const st = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.equal(st.challenge?.id, 'cap-1');
  assert.equal(st.challenge?.bank, 'sinopac');

  // Wrong id → 409; invalid code → 400; valid submit → 200 and stored in KV
  const r409 = await w.fetch(new Request('https://w.workers.dev/challenge', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'old', action: 'submit', code: '123456' }) }), env);
  assert.equal(r409.status, 409);
  const r400 = await w.fetch(new Request('https://w.workers.dev/challenge', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'cap-1', action: 'submit', code: '   ' }) }), env);
  assert.equal(r400.status, 400);
  const rOk = await w.fetch(new Request('https://w.workers.dev/challenge', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'cap-1', action: 'submit', code: '654321' }) }), env);
  assert.equal(rOk.status, 200);
  assert.deepEqual(JSON.parse(await state.get(challengeReplyKey('cap-1'))), { action: 'submit', code: '654321' });

  // Frontend renders manual captcha box with image, input, submit, refresh, skip
  const b = bundle({ accounts: [], projects: [], budgets: [], loans: [], recurring: [], transactions: [], categories: [] });
  b.run(`
    window.MozeSync = { isLoggedIn: () => true };
    window.__bankWork = {
      status: null, run: null, capBusy: false, busy: false, error: '', timer: null, doneCount: 0, dismissedRunId: '', ctbcApprove: false, ctbcMsg: '',
      challenge: ${JSON.stringify(ch)},
    };
  `);
  const capHtml = b.run('bankRunHTML()');
  assert.match(capHtml, /永豐銀行・請輸入圖形驗證碼/);
  assert.match(capHtml, /src="data:image\/png;base64,iVBORw0KGgo="/);
  assert.match(capHtml, /id="bankCapIn"/);
  assert.match(capHtml, /data-bank-cap-submit/);
  assert.match(capHtml, /data-bank-cap-refresh/);
  assert.match(capHtml, /data-bank-cap-skip/);

  // Cathay OTP channel selection & OTP input UI + POST /challenge action=email
  await state.put(CHALLENGE_KEY, JSON.stringify({ id: 'otp-ch-1', runId: dSync.run.id, bank: 'cathay', name: '國泰世華銀行', kind: 'otp_channel', hint: '選擇方式', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  const rEmail = await w.fetch(new Request('https://w.workers.dev/challenge', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'otp-ch-1', action: 'email' }) }), env);
  assert.equal(rEmail.status, 200);
  assert.deepEqual(JSON.parse(await state.get(challengeReplyKey('otp-ch-1'))), { action: 'email', code: '' });
  b.run(`window.__bankWork.challenge = { id: 'otp-ch-1', bank: 'cathay', name: '國泰世華銀行', kind: 'otp_channel', hint: '請選擇' };`);
  const chHtml = b.run('bankRunHTML()');
  assert.match(chHtml, /data-bank-cap-action="email"/);
  assert.match(chHtml, /data-bank-cap-action="sms"/);
  b.run(`window.__bankWork.challenge = { id: 'otp-2', bank: 'cathay', name: '國泰世華銀行', kind: 'otp', hint: '後 6 位數字' };`);
  const otpHtml = b.run('bankRunHTML()');
  assert.match(otpHtml, /國泰世華銀行・請輸入雙重驗證碼/);
  assert.match(otpHtml, /id="bankCapIn"/);
});

test('Worker 手動驗證碼登入等待 SPA 顯示：初次元素為 0x0 隱藏時會持續輪詢直到按鈕與驗證碼圖顯示', async () => {
  const { createManualLogin, CHALLENGE_KEY, challengeReplyKey } = await import(
    pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'manual-login.mjs')).href
  );
  const kv = fakeKV();
  const origPut = kv.put;
  let seenImg = '';
  kv.put = async (k, v) => {
    await origPut(k, v);
    if (k === CHALLENGE_KEY) {
      const ch = JSON.parse(v);
      seenImg = ch.imageDataUrl;
      await origPut(challengeReplyKey(ch.id), JSON.stringify({ action: 'skip' }));
    }
  };
  let evals = 0;
  const fakeFrame = {
    evaluate: async () => (++evals < 2
      ? { code: false, image: false, button: false, anchor: false, totalInputs: 9, visibleInputs: 0, labels: [] }
      : { code: true, image: true, button: true, anchor: true, totalInputs: 9, visibleInputs: 5, labels: ['登入網銀'] }),
    waitForFunction: async () => true,
    $: async () => ({ screenshot: async () => Buffer.from('PNG') }),
  };
  const fakePage = { on: () => {}, off: () => {}, frames: () => [fakeFrame], url: () => 'https://my.taishinbank.com.tw/' };
  const manual = createManualLogin({ STATE: kv }, 'taishin', { readyWaitMs: 2000, readyPollMs: 20, pollMs: 10 });
  await assert.rejects(() => manual({ page: fakePage, target: fakeFrame, check: async () => false, filled: true }), /已略過台新銀行/);
  assert.equal(evals, 2);
  assert.match(seenImg, /^data:image\/png;base64,/);
});

test('Worker 台北富邦 CDP Fetch 代發通道：只代發網銀同源必要資源與驗證碼圖，中止第三方與非驗證碼圖片，保留多筆 Set-Cookie', async () => {
  const egress = await import(pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'fubon-egress.mjs')).href);
  assert.equal(egress.classifyFubonRequest('https://ebank.taipeifubon.com.tw/B2C/cmfqu/cmfqu021/CMFQU021_Home.faces', 'document', 'GET'), 'proxy');
  assert.equal(egress.classifyFubonRequest('https://ebank.taipeifubon.com.tw/B2C/captchaImage?t=1', 'image', 'GET'), 'proxy');
  assert.equal(egress.classifyFubonRequest('https://ebank.taipeifubon.com.tw/B2C/img/banner.png', 'image', 'GET'), 'abort');
  assert.equal(egress.classifyFubonRequest('https://analytics.example.com/a.js', 'script', 'GET'), 'abort');
  assert.equal(egress.classifyFubonRequest('https://ebank.taipeifubon.com.tw/B2C/B2CLoginServlet', 'xhr', 'POST'), 'proxy');
  assert.equal(egress.isFubonClickTracking('https://ebank.taipeifubon.com.tw/B2C/click', 'POST'), true);
  assert.equal(egress.isStaticCacheable('https://ebank.taipeifubon.com.tw/B2C/js/app.js', 'script', 'GET'), true);
  assert.equal(egress.isStaticCacheable('https://ebank.taipeifubon.com.tw/B2C/B2CLoginServlet', 'xhr', 'POST'), false);

  const fwd = egress.buildForwardHeaders({ Host: 'ebank.taipeifubon.com.tw', 'Accept-Encoding': 'gzip', 'User-Agent': 'UA' }, 'a=1; b=2');
  assert.equal(fwd.get('host'), null);
  assert.equal(fwd.get('accept-encoding'), null);
  assert.equal(fwd.get('cookie'), 'a=1; b=2');
  assert.equal(fwd.get('user-agent'), 'UA');

  assert.equal(
    egress.cookieHeader([{ name: 'root', value: '1', path: '/' }, { name: 'b2c', value: '2', path: '/B2C' }]),
    'b2c=2; root=1',
  );

  const res = new Response('ok', { status: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } });
  res.headers.append('set-cookie', 'JSESSIONID=abc; Path=/B2C');
  res.headers.append('set-cookie', 'BIGip=xyz; Path=/');
  const outHeaders = egress.buildBrowserResponseHeaders(res);
  assert.equal(outHeaders.some(h => h.name === 'content-encoding'), false);
  assert.deepEqual(
    outHeaders.filter(h => h.name === 'set-cookie').map(h => h.value),
    ['JSESSIONID=abc; Path=/B2C', 'BIGip=xyz; Path=/'],
  );

  // proxyFubonEgress blocks non-Fubon URLs and caches static .js/.css in DO storage
  assert.equal((await egress.proxyFubonEgress(new Request('https://evil.example/a.js'))).status, 403);
  const storeMap = new Map();
  const fakeStorage = {
    get: async k => storeMap.get(k),
    put: async (k, v) => { storeMap.set(k, v); },
    delete: async ks => { for (const k of [].concat(ks)) storeMap.delete(k); },
    list: async () => storeMap,
  };
  let calls = 0;
  const fakeOutbound = async () => {
    calls++;
    return new Response('console.log(1);', { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'private, max-age=86400' } });
  };
  const cache = egress.createFubonStaticCache(fakeStorage);
  const reqUrl = 'https://ebank.taipeifubon.com.tw/B2C/inc/js/app.js?v=1';
  const p1 = await egress.proxyFubonEgress(new Request(reqUrl), fakeOutbound, cache);
  const p2 = await egress.proxyFubonEgress(new Request(reqUrl), fakeOutbound, cache);
  assert.equal(calls, 1, '第二筆同路徑靜態 .js 命中 DO 快取不重打銀行');
  assert.equal(await p1.text(), 'console.log(1);');
  assert.equal(await p2.text(), 'console.log(1);');
});

test('Worker Queue 抗 KV 最終一致延遲：消費者讀到舊 run:current 或尚未讀到 run:<id> 仍會執行，不卡在排隊中', async () => {
  const { createWorker, STALE_QUEUED_MS } = await workerMod();
  const state = fakeKV(), queue = fakeQueue();
  const env = { STATE: state, SYNC_QUEUE: queue, ZXB_BANKS: 'fubon', ...allEightSecrets() };
  let clock = Date.parse('2026-12-11T01:00:00Z');
  const ran = [];
  const w = createWorker({
    verifyJwt: async () => true,
    cloud: async () => ({ update: async () => ({}) }),
    now: () => clock,
    syncBank: async (_env, _supa, bank) => {
      ran.push(bank);
      return { bank, at: new Date(clock).toISOString(), ok: true, error: '', errorCode: '', needUser: false, paused: false, accounts: 1, tx: 3 };
    },
  });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };
  const r = await w.fetch(new Request('https://w.workers.dev/sync?bank=fubon', { method: 'POST', headers: auth }), env);
  assert.equal(r.status, 202);
  const { run } = await r.json();

  // Simulate KV eventual consistency: consumer edge PoP still sees an old finished run:current and doesn't see run:<id> yet
  await state.put('run:current', JSON.stringify({ id: 'old-run', finishedAt: '2026-12-10T00:00:00Z', banks: ['esun'], items: {} }));
  await state.delete(`run:${run.id}`);

  let acked = 0;
  clock += 2000;
  await w.queue({ messages: [{ body: queue.sent[0].body, ack: () => { acked++; } }] }, env);
  assert.equal(acked, 1);
  assert.deepEqual(ran, ['fubon']);
  const st = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.equal(st.run.id, run.id);
  assert.equal(st.run.items.fubon.state, 'done');
  assert.ok(st.run.finishedAt);

  // Stuck queued run times out after STALE_QUEUED_MS (3 min) instead of hanging 15 min
  const r2 = await w.fetch(new Request('https://w.workers.dev/sync?bank=fubon', { method: 'POST', headers: auth }), env);
  assert.equal(r2.status, 202);
  clock += STALE_QUEUED_MS + 1000;
  const st2 = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.equal(st2.run.items.fubon.state, 'error');
  assert.equal(st2.run.items.fubon.phase, 'timeout');
});

test('Worker 驗證碼錯誤重試前自動補回被銀行清空的密碼欄（如台北富邦 0290 清空 m1_password）', async () => {
  const { createManualLogin, CHALLENGE_KEY, challengeReplyKey } = await import(
    pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'manual-login.mjs')).href
  );
  const kv = fakeKV();
  const origPut = kv.put;
  let attempt = 0;
  kv.put = async (k, v) => {
    await origPut(k, v);
    if (k === CHALLENGE_KEY) {
      const ch = JSON.parse(v);
      if (!ch.submitting) {
        attempt++;
        await origPut(challengeReplyKey(ch.id), JSON.stringify({ action: 'submit', code: attempt === 1 ? '111111' : '222222' }));
      }
    }
  };
  let pwRestored = 0, doLoginCalls = 0;
  const fakePage = {
    on: () => {},
    off: () => {},
    frames: () => [],
    url: () => 'https://ebank.taipeifubon.com.tw/B2C/cmfqu/cmfqu021/CMFQU021_Home.faces',
    waitForFunction: async () => true,
    $: async () => ({
      screenshot: async () => Buffer.from('PNG'),
      evaluate: async () => {},
      click: async () => {},
    }),
    evaluate: async (fn, a1, a2) => {
      const src = String(fn);
      if (src.includes('data-zxb')) return { code: true, image: true, button: true, anchor: true, totalInputs: 4, visibleInputs: 4, labels: ['登入'] };
      if (a1 === '#tab1 input.m1_password' && a2 === 'SecretPw!') { pwRestored++; return true; }
      if (src.includes('window.doLogin')) { doLoginCalls++; return true; }
      // pageText: before submit returns empty; after attempt 1 returns 0290 wrong captcha; after attempt 2 login succeeds
      return doLoginCalls === 1 ? ['0290 圖形驗證碼錯誤'] : [];
    },
  };
  const manual = createManualLogin({ STATE: kv }, 'fubon', {
    password: 'SecretPw!',
    readyWaitMs: 200,
    readyPollMs: 10,
    pollMs: 10,
    resultWaitMs: 60,
    resultPollMs: 10,
  });
  const ok = await manual({ page: fakePage, target: fakePage, check: async () => doLoginCalls >= 2, filled: true });
  assert.equal(ok, true);
  assert.equal(doLoginCalls, 2);
  assert.equal(pwRestored, 2, '每次送出前皆會檢查並補回被清空的密碼欄');
});

function fakeSyncStateNamespace(SyncState) {
  const store = new Map();
  const ctx = {
    storage: {
      get: async k => store.get(k),
      put: async (k, v) => { store.set(k, v); },
      delete: async k => { store.delete(k); },
    },
  };
  const instance = new SyncState(ctx);
  const stub = { fetch: req => instance.fetch(req) };
  return {
    store,
    getByName: () => stub,
    idFromName: () => 'default',
    get: () => stub,
  };
}

test('SyncState Durable Object：強一致即時喚醒驗證碼回覆與取消、不消耗 KV 寫入額度', async () => {
  const { createWorker, SyncState } = await workerMod();
  const { CHALLENGE_KEY, waitForUserReply } = await import(
    pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'manual-login.mjs')).href
  );
  const kv = fakeKV(), queue = fakeQueue();
  let kvWrites = 0;
  const origPut = kv.put;
  kv.put = async (k, v) => { kvWrites++; return origPut(k, v); };
  const syncState = fakeSyncStateNamespace(SyncState);
  const env = { STATE: kv, SYNC_STATE: syncState, SYNC_QUEUE: queue, ZXB_BANKS: 'fubon', ...allEightSecrets() };
  const w = createWorker({ verifyJwt: async () => true, cloud: async () => ({}) });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };

  // POST /sync writes run to SyncState DO, not KV
  const rSync = await w.fetch(new Request('https://w.workers.dev/sync?bank=fubon', { method: 'POST', headers: auth }), env);
  assert.equal(rSync.status, 202);
  const { run } = await rSync.json();
  assert.equal(kvWrites, 0, '即時 run 狀態寫入 SyncState DO，不消耗 KV 每日寫入額度');

  // Put challenge into SyncState DO and start waiting for reply; submit from another "PoP" wakes up immediately
  const ch = {
    id: 'cap-do-1', runId: run.id, bank: 'fubon', name: '台北富邦銀行', kind: 'captcha',
    hint: '6 位數字', imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await syncState.getByName('default').fetch(new Request('https://sync-state.internal/kv', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: CHALLENGE_KEY, value: JSON.stringify(ch), expirationTtl: 180 }),
  }));

  const t0 = Date.now();
  const waitP = waitForUserReply(env, 'cap-do-1', { cancelKey: `cancel:${run.id}`, waitMs: 5000 });
  setTimeout(() => {
    void w.fetch(new Request('https://w.workers.dev/challenge', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: 'cap-do-1', action: 'submit', code: '888999' }),
    }), env);
  }, 30);
  const reply = await waitP;
  assert.deepEqual(reply, { action: 'submit', code: '888999' });
  assert.ok(Date.now() - t0 < 1000, '透過 SyncState DO 長輪詢即時喚醒，無須等待 KV 60 秒快取');

  // POST /cancel also wakes waitForUserReply immediately
  const t1 = Date.now();
  const waitCancelP = waitForUserReply(env, 'cap-do-2', { cancelKey: `cancel:${run.id}`, waitMs: 5000 });
  setTimeout(() => {
    void w.fetch(new Request('https://w.workers.dev/cancel', { method: 'POST', headers: auth }), env);
  }, 30);
  const cancelRes = await waitCancelP;
  assert.equal(cancelRes.action, 'skip');
  assert.equal(cancelRes.cancelled, true);
  assert.ok(Date.now() - t1 < 1000, '按下停止後立即喚醒等待中的驗證碼流程以釋放瀏覽器');
  assert.equal(kvWrites, 0);
});

test('Browser Run 每日額度止血與 20 秒冷卻保護：每日 10 分鐘用盡不重試並停止剩餘瀏覽器銀行（保留純 API 中信）；略過與取消重跑維持 20 秒冷卻', async () => {
  const { createWorker, SyncState, BROWSER_CHAIN_DELAY_S, API_CHAIN_DELAY_S } = await workerMod();
  const { isDailyBrowserQuotaError } = await import(
    pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'browser.mjs')).href
  );
  assert.equal(isDailyBrowserQuotaError('429: Browser time limit exceeded for today'), true);
  assert.equal(isDailyBrowserQuotaError('429 Too Many Requests'), false);

  // 1) Daily quota exhausted fails fast without retrying, skips remaining browser banks, still runs pure-API ctbc
  const kv = fakeKV(), queue = fakeQueue(), syncState = fakeSyncStateNamespace(SyncState);
  const env = { STATE: kv, SYNC_STATE: syncState, SYNC_QUEUE: queue, ZXB_BANKS: 'sinopac,taishin,ctbc,fubon', ...allEightSecrets() };
  let clock = Date.parse('2026-12-14T02:00:00Z');
  const ran = [];
  const w = createWorker({
    verifyJwt: async () => true,
    cloud: async () => ({ update: async () => ({}) }),
    now: () => clock,
    syncBank: async (_env, _supa, bank) => {
      ran.push(bank);
      if (bank === 'sinopac') {
        return {
          bank, at: new Date(clock).toISOString(), ok: false,
          error: 'Cloudflare Browser Run 今日免費額度（10 分鐘）已用完',
          errorCode: 'BROWSER_QUOTA_DAILY', needUser: false, paused: false, accounts: 0, tx: 0,
        };
      }
      if (bank === 'taishin') {
        return { bank, at: new Date(clock).toISOString(), ok: false, error: '已略過', errorCode: 'CAPTCHA_SKIPPED', skipped: true, needUser: true, paused: false, accounts: 0, tx: 0 };
      }
      return { bank, at: new Date(clock).toISOString(), ok: true, error: '', errorCode: '', needUser: false, paused: false, accounts: 1, tx: 2 };
    },
  });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };

  // Directly deliver a custom-ordered run where sinopac hits daily quota before taishin, ctbc, fubon
  const runId = 'quota-run-1';
  const msg0 = { type: 'sync-bank', runId, index: 0, bank: 'sinopac', banks: ['sinopac', 'taishin', 'ctbc', 'fubon'], startedAt: new Date(clock).toISOString(), full: false, attempt: 0 };
  await w.queue({ messages: [{ body: msg0, ack: () => {} }] }, env);
  assert.equal(queue.sent.length, 1, '直接跳過剩餘瀏覽器銀行，只排入純 API 的 ctbc');
  assert.equal(queue.sent[0].body.bank, 'ctbc');
  assert.equal(queue.sent[0].opts.delaySeconds, API_CHAIN_DELAY_S);
  const stMid = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  assert.equal(stMid.run.items.sinopac.state, 'error');
  assert.equal(stMid.run.items.taishin.state, 'error');
  assert.equal(stMid.run.items.fubon.state, 'error');
  assert.equal(stMid.run.items.ctbc.state, 'queued');

  // 2) Skipped browser bank (taishin) keeps 20s cooldown before next browser bank (fubon)
  const queue2 = fakeQueue();
  const env2 = { ...env, SYNC_QUEUE: queue2, SYNC_STATE: fakeSyncStateNamespace(SyncState) };
  const msgSkip = { type: 'sync-bank', runId: 'skip-run-1', index: 0, bank: 'taishin', banks: ['taishin', 'fubon'], startedAt: new Date(clock).toISOString(), full: false, attempt: 0 };
  await w.queue({ messages: [{ body: msgSkip, ack: () => {} }] }, env2);
  assert.equal(queue2.sent.length, 1);
  assert.equal(queue2.sent[0].body.bank, 'fubon');
  assert.equal(queue2.sent[0].opts.delaySeconds, BROWSER_CHAIN_DELAY_S, '略過驗證碼已開過瀏覽器，必須維持 20 秒冷卻避免撞 429');

  // 3) Re-sync right after a recent browser launch respects remaining 20s cooldown
  const env3 = { ...env, SYNC_QUEUE: fakeQueue(), SYNC_STATE: fakeSyncStateNamespace(SyncState) };
  await env3.SYNC_STATE.getByName('default').fetch(new Request('https://sync-state.internal/kv', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'browser:last-launch', value: String(clock - 6000), expirationTtl: 120 }),
  }));
  const rCool = await w.fetch(new Request('https://w.workers.dev/sync?bank=fubon', { method: 'POST', headers: auth }), env3);
  assert.equal(rCool.status, 202);
  assert.equal(env3.SYNC_QUEUE.sent[0].opts?.delaySeconds, 14, '距離上次開瀏覽器僅 6 秒，首則任務自動延後 14 秒避開 20 秒限流');
});

test('同步進度時間軸與耗時診斷：Worker 記錄各階段時間／瀏覽器耗時／代發統計並遮罩敏感數字；App 顯示耗時並可格式化複製', async () => {
  const { createBankTrace, runWithTrace, currentTrace, sanitizeTraceDetail } = await import(
    pathToFileURL(path.join(root, 'bank-agent', 'worker', 'src', 'trace.mjs')).href
  );
  const { createWorker, SyncState } = await workerMod();

  // Sensitive ID / long account digits are masked in trace details
  assert.equal(sanitizeTraceDetail('身分證 A123456789 帳號 00012345678901'), '身分證 [身分證已遮罩] 帳號 [號碼已遮罩]');

  // createBankTrace + AsyncLocalStorage tracks queue wait, browser launch/close, egress stats and per-step dt
  let t = Date.parse('2026-12-14T01:21:20.000Z');
  const tr = createBankTrace({ bank: 'fubon', name: '台北富邦銀行', queuedAt: new Date(t - 800).toISOString(), now: () => t });
  await runWithTrace(tr, async () => {
    assert.equal(currentTrace(), tr);
    t += 400; tr.mark('cloud_signin', '雲端帳號登入完成');
    t += 100; tr.browserLaunching();
    t += 3200; tr.browserLaunched();
    t += 5000; tr.mark('captcha_sent', '已送出驗證碼圖（第 1 次）');
    t += 8000; tr.mark('captcha_reply', '收到回覆：submit');
    t += 12000; tr.browserClosed({ proxied: 18, cached: 24, aborted: 31, failed: 0 });
  });
  const sum = tr.summary({ finished: true });
  assert.equal(sum.queueWaitMs, 800);
  assert.equal(sum.browserLaunchMs, 3200);
  assert.equal(sum.browserMs, 25000);
  assert.deepEqual(sum.egressStats, { proxied: 18, cached: 24, aborted: 31, failed: 0 });
  assert.ok(sum.trace.some(e => e.step === 'queued' && e.at === '09:21:19.200'));
  assert.ok(sum.trace.some(e => e.step === 'browser_launch' && e.dt === 3200));

  // Worker attaches timing to run.items[bank] through processQueueMessage and exposes via GET /status
  const kv = fakeKV(), queue = fakeQueue(), syncState = fakeSyncStateNamespace(SyncState);
  const env = { STATE: kv, SYNC_STATE: syncState, SYNC_QUEUE: queue, ZXB_BANKS: 'fubon', ...allEightSecrets() };
  let clock = Date.parse('2026-12-14T02:00:00Z');
  const w = createWorker({
    verifyJwt: async () => true,
    cloud: async () => ({ update: async () => ({}) }),
    now: () => clock,
    syncBank: async (_env, _supa, bank) => {
      const cur = currentTrace();
      clock += 1500; cur?.browserLaunching();
      clock += 2500; cur?.browserLaunched();
      clock += 6000; cur?.browserClosed({ proxied: 10, cached: 12, aborted: 5, failed: 0 });
      return { bank, at: new Date(clock).toISOString(), ok: true, error: '', errorCode: '', needUser: false, paused: false, accounts: 2, tx: 9 };
    },
  });
  const auth = { origin: 'https://gshihwei.github.io', authorization: 'Bearer jwt' };
  const r = await w.fetch(new Request('https://w.workers.dev/sync?bank=fubon', { method: 'POST', headers: auth }), env);
  assert.equal(r.status, 202);
  clock += 1000;
  await w.queue({ messages: [{ body: queue.sent[0].body, ack: () => {} }] }, env);
  const st = await (await w.fetch(new Request('https://w.workers.dev/status', { headers: auth }), env)).json();
  const itemTiming = st.run.items.fubon.timing;
  assert.ok(itemTiming);
  assert.equal(itemTiming.queueWaitMs, 1000);
  assert.equal(itemTiming.browserMs, 6000);
  assert.equal(itemTiming.egressStats.proxied, 10);

  // Frontend formats trace text (including App observations) and renders timing + toggle/copy buttons
  const b = bundle({ accounts: [], projects: [], budgets: [], loans: [], recurring: [], transactions: [], categories: [] });
  b.run(`
    window.MozeSync = { isLoggedIn: () => true };
    window.__bankWork = {
      status: { configured: ['fubon'], banks: { fubon: { name: '台北富邦銀行', configured: true, paused: false, last: { ok: true, accounts: 2, tx: 9, timing: ${JSON.stringify(itemTiming)} } } } },
      run: ${JSON.stringify(st.run)},
      challenge: null, capBusy: false, busy: false, error: '', timer: null, doneCount: 1, dismissedRunId: '', ctbcApprove: false, ctbcMsg: '', traceOpen: true,
      obs: { runId: ${JSON.stringify(st.run.id)}, syncClickedAt: 1000, pulledAt: 13200, banks: { fubon: { captchaShownAt: 4200, captchaSubmittedAt: 9200, fetchingAt: 10500, finishedAt: 12500 } } },
    };
  `);
  const runHtml = b.run('bankRunHTML()');
  assert.match(runHtml, /瀏覽器合計 6\.0s/);
  assert.match(runHtml, /data-bank-trace-toggle/);
  assert.match(runHtml, /data-bank-trace-copy/);
  assert.match(runHtml, /收合耗時紀錄/);
  assert.match(runHtml, /proxied=10 cached=12/);
  const txt = b.run('bankFormatTraceText(window.__bankWork.run, window.__bankWork.obs, window.__bankWork.status.banks)');
  assert.match(txt, /=== 帳小簿銀行同步耗時紀錄 ===/);
  assert.match(txt, /\[台北富邦銀行\]/);
  assert.match(txt, /\[App 觀測\] 送出→見圖 3\.2s｜送圖→讀取中 1\.3s｜送出→App顯示完成 11\.5s｜雲端拉回 700ms/);
});
