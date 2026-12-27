// 銀行登入頁停機、被網站防護擋下或連不上時：說明真正原因、不送出帳密，也不誤判成需要使用者處理而暫停
'use strict';
const { test, assert, path, root } = require('./_bundle.js');
const { pathToFileURL } = require('node:url');
const mod = p => import(pathToFileURL(path.join(root, 'bank-agent', p)).href);

const CATHAY_CLOSED = '溫馨提醒\n很抱歉，本行 CUBE 網銀將於12/25(五)00:00-12/28(一)00:00 暫停登入服務，建議您使用 CUBE App 辦理相關業務。';
const BLOCKED = 'Attention Required! | Cloudflare\nSorry, you have been blocked\nYou are unable to access internet-banking.dbs.com.tw';
const cfg = { userId: 'A123456789', account: 'u', password: 'pw-secret' };

// 沒有登入欄位的假頁面：帶參數的 evaluate 是填表，不帶參數的是讀畫面文字
function fakeLaunch(text, { goto } = {}) {
  const seen = { gotos: 0, closed: 0, typed: 0 };
  const page = {
    on() {}, off() {}, url: () => 'https://bank.example/login', title: async () => '',
    goto: async () => { seen.gotos++; return goto?.(seen.gotos); },
    waitForSelector: async () => { const e = new Error('Waiting for selector failed'); e.name = 'TimeoutError'; throw e; },
    waitForFunction: async () => undefined,
    evaluate: async (fn, arg) => (arg === undefined ? text : false),
    $: async () => { seen.typed++; return null; },
  };
  return { seen, launch: async () => ({ browser: { connected: true }, page, close: async () => { seen.closed++; } }) };
}
const notPaused = code => e => e.name === 'BankError' && !e.needUser && e.code === code;

test('國泰停機公告：回報銀行暫停服務與公告內容，不進入登入流程、不暫停', async () => {
  const { createCathay } = await mod('lib/cathay.mjs'), f = fakeLaunch(CATHAY_CLOSED); let logins = 0;
  await assert.rejects(createCathay({ launch: f.launch, autoLogin: async () => { logins++; } }).sync(cfg), e => notPaused('BANK_MAINTENANCE')(e) && /12\/28/.test(e.message));
  assert.deepEqual([logins, f.seen.closed], [0, 1]);
});

test('國泰頁面沒有欄位、也不是停機公告：仍交給登入流程停止並暫停', async () => {
  const { createCathay } = await mod('lib/cathay.mjs'), f = fakeLaunch('改版後的頁面'), stop = Object.assign(new Error('stop'), { needUser: true });
  await assert.rejects(createCathay({ launch: f.launch, autoLogin: async ({ filled }) => { assert.equal(filled, false); throw stop; } }).sync(cfg), e => e === stop);
});

test('星展被網站防護擋下時立刻說明；等不到密碼欄時附上畫面文字；都不送出帳密', async () => {
  const { createDbs } = await mod('lib/dbs.mjs');
  const a = fakeLaunch(BLOCKED); await assert.rejects(createDbs({ launch: a.launch }).sync(cfg), notPaused('BANK_BLOCKED')); assert.deepEqual([a.seen.typed, a.seen.closed], [0, 1]);
  const b = fakeLaunch('請稍候 A123456789'); await assert.rejects(createDbs({ launch: b.launch }).sync(cfg), e => notPaused('DBS_FORM')(e) && /請稍候/.test(e.message) && !e.message.includes('A123456789'));
});

test('永豐連線中斷：只重試一次，仍失敗就附上 net::ERR 代碼；重試成功則繼續登入', async () => {
  const { createSinopac } = await mod('lib/sinopac.mjs'), reset = () => { throw new Error('net::ERR_CONNECTION_RESET at https://m.sinopac.com/'); };
  const a = fakeLaunch('', { goto: reset });
  await assert.rejects(createSinopac({ launch: a.launch, retryDelayMs: 1 }).sync(cfg), e => notPaused('BANK_UNREACHABLE')(e) && /ERR_CONNECTION_RESET/.test(e.message));
  assert.deepEqual([a.seen.gotos, a.seen.closed], [2, 1]);
  const b = fakeLaunch('', { goto: n => { if (n === 1) reset(); } }), reached = Object.assign(new Error('reached'), { needUser: true });
  await assert.rejects(createSinopac({ launch: b.launch, retryDelayMs: 1, autoLogin: async () => { throw reached; } }).sync(cfg), e => e === reached);
  assert.equal(b.seen.gotos, 2);
});

test('登入頁文字判斷：一般登入頁與驗證訊息不會被當成停機或封鎖', async () => {
  const { loginNoticeKind, assertLoginPageAvailable } = await mod('lib/browser.mjs');
  assert.equal(loginNoticeKind(CATHAY_CLOSED), 'maintenance'); assert.equal(loginNoticeKind('系統維護中，請稍後'), 'maintenance'); assert.equal(loginNoticeKind(BLOCKED), 'blocked');
  for (const t of ['登入 身分證字號 使用者代號 密碼', '您的密碼錯誤，請重新輸入', '帳號已鎖定', '']) assert.equal(loginNoticeKind(t), '', t);
  await assertLoginPageAvailable({ evaluate: async () => '系統維護預告 登入' }, '星展銀行', { blockedOnly: true });
});

test('Worker：已暫停的銀行再同步時保留當時的原因；舊版只有時間的暫停紀錄也能讀', async () => {
  const { createWorker } = await mod('worker/src/index.mjs');
  for (const [raw, want] of [[JSON.stringify({ at: '2026-01-01T00:00:00Z', reason: '密碼錯誤' }), /當時的原因：密碼錯誤/], ['2026-01-01T00:00:00Z', null]]) {
    const m = new Map([['paused:fubon', raw]]), sent = [];
    const env = { STATE: { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, String(v)); }, delete: async k => { m.delete(k); } }, SYNC_QUEUE: { send: async body => { sent.push(body); } }, ZXB_BANKS: 'fubon' };
    const w = createWorker({ verifyJwt: async () => true, cloud: async () => ({ update: async () => undefined }) });
    const r = await w.fetch(new Request('https://w.example/sync?bank=fubon', { method: 'POST', headers: { authorization: 'Bearer x' } }), env);
    assert.equal(r.status, 202);
    await w.queue({ messages: [{ body: sent[0], ack() {}, retry() {} }] }, env);
    const st = JSON.parse(m.get('status:fubon'));
    assert.equal(st.paused, true); if (want) assert.match(st.error, want); else assert.doesNotMatch(st.error, /當時的原因/);
    assert.equal(m.get('paused:fubon'), raw);
  }
});

test('Worker 永豐代發通道：只放行 m.sinopac.com 必要資源與驗證碼圖，並帶上 Cookie、回填 Set-Cookie', async () => {
  const eg = await mod('worker/src/fubon-egress.mjs'), host = 'https://m.sinopac.com', site = eg.EGRESS_SITES.sinopac;
  const kind = (u, type, method = 'GET') => eg.classifyFubonRequest(u, type, method, site);
  assert.equal(kind(host + '/m/member/login/m_login.aspx', 'Document'), 'proxy');
  assert.equal(kind(host + '/ws/member/login/ws_loginflag.ashx', 'XHR', 'POST'), 'proxy');
  assert.equal(kind(host + '/Share/OnlineService/ValidateNumber.ashx?1', 'Image'), 'proxy');
  assert.equal(kind(host + '/img/banner.png', 'Image'), 'abort');
  assert.equal(kind('https://ebank.taipeifubon.com.tw/B2C/a.js', 'Script'), 'abort', '永豐分頁不能連到富邦');
  assert.equal((await eg.proxyFubonEgress(new Request('https://m.sinopac.com.evil.example/'), async () => new Response('x'))).status, 403);

  const sent = [], got = []; let paused;
  const session = { on: (n, fn) => { paused = fn; }, send: async (method, p) => { sent.push({ method, p }); return method === 'Network.getCookies' ? { cookies: [{ name: 'sid', value: '1', path: '/' }] } : {}; } };
  const outbound = createdFor => async req => { got.push([createdFor, req.method, req.url, req.headers.get('cookie'), await req.text()]); return new Response('ok', { headers: { 'set-cookie': 'a=b; Path=/' } }); };
  const names = [], ns = { getByName: n => { names.push(n); return { fetch: outbound(n) }; } };
  const stats = await eg.enableFubonEgress({ createCDPSession: async () => session }, eg.createFubonEgressFetcher(ns, 'sinopac'), 'sinopac');
  paused({ requestId: 'r1', resourceType: 'XHR', request: { url: host + '/ws/x.ashx', method: 'POST', headers: {}, postData: 'q=1' } });
  for (let i = 0; i < 50 && !sent.some(s => s.method === 'Fetch.fulfillRequest'); i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual([names, got], [['sinopac'], [['sinopac', 'POST', host + '/ws/x.ashx', 'sid=1', 'q=1']]]);
  const done = sent.find(s => s.method === 'Fetch.fulfillRequest').p;
  assert.ok(done.responseHeaders.some(h => h.name === 'set-cookie' && h.value === 'a=b; Path=/')); assert.equal(stats.proxied, 1);
});

test('Worker 驗證碼圖沒載入時重新載入，仍失敗就說明原因：不傳破圖給使用者、不暫停', async () => {
  const { createManualLogin, CHALLENGE_KEY } = await mod('worker/src/manual-login.mjs');
  const run = async okAfter => {
    let reloads = 0, shots = 0; const sent = [];
    const page = {
      on() {}, off() {}, frames: () => [], url: () => 'https://m.sinopac.com/m/member/login/m_login.aspx',
      evaluate: async (fn, a) => { if (a === 'img[name="imgCode"]') { reloads++; return undefined; } return { code: true, image: true, button: true, labels: [] }; },
      waitForFunction: async fn => { if (/naturalWidth/.test(String(fn)) && reloads < okAfter) throw new Error('timeout'); },
      $: async () => ({ screenshot: async () => { shots++; return Buffer.from('png'); }, click: async () => undefined }),
    };
    const store = { get: async () => null, delete: async () => undefined, put: async (k, v) => { if (k === CHALLENGE_KEY) sent.push(JSON.parse(v)); }, wait: async k => ({ key: k, value: JSON.stringify({ action: 'skip' }) }), mget: async () => ({}) };
    const err = await createManualLogin({}, 'sinopac', { store, waitMs: 50, pollMs: 1 })({ page, check: () => false }).then(() => null, e => e);
    return { err, reloads, shots, sent };
  };
  const ok = await run(1); assert.deepEqual([ok.reloads, ok.shots, ok.sent.length], [1, 1, 1]);
  const bad = await run(99); assert.deepEqual([bad.reloads, bad.shots, bad.sent.length], [2, 0, 0]); assert.ok(notPaused('CAPTCHA_IMAGE')(bad.err), String(bad.err));
});
