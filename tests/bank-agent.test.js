// 帳小簿銀行同步 (bank-agent/) tests: crypto, CTBC and E.SUN parsing, CTBC login flow against a fake bank, feed merge, cloud writes.
'use strict';
const { test, assert, fs, path, root } = require('./_bundle.js');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zxb-bank-'));
process.env.ZXB_BANK_DIR = tmp;
const lib = f => import('file://' + path.join(root, 'bank-agent', 'lib', f).replace(/\\/g, '/'));
const day = n => new Date(Date.now() + 8 * 3600e3 - n * 864e5).toISOString().slice(0, 10); // Taipei date n days ago
const ymd = (d, sep = '/') => d.replace(/-/g, sep);

test('中信 PIN 加密：XOR 數字、AES-256-CBC（零 IV）、RSA 包金鑰，可以還原', async () => {
  const { encryptPin } = await lib('ctbc.mjs'); let seq = 7, key;
  const rand = n => Buffer.from(Array.from({ length: n }, () => (seq = (seq * 31 + 11) % 251)));
  const out = encryptPin('pw-123', rand, k => { key = k; return Buffer.alloc(256, 1); });
  const [hex, wrapped] = out.split('|'); assert.equal(wrapped.length, 512);
  const d = crypto.createDecipheriv('aes-256-cbc', key, Buffer.alloc(16)), clear = Buffer.concat([d.update(Buffer.from(hex, 'hex')), d.final()]).toString('utf8');
  assert.equal(clear.slice(0, 2), '06'); const xk = clear.slice(2, 8), xt = clear.slice(8);
  assert.match(xk, /^\d{6}$/); assert.equal([...xt].map((c, i) => String.fromCharCode(c.charCodeAt(0) ^ xk.charCodeAt(i))).join(''), 'pw-123');
});
test('RSA PKCS#1 v1.5（BigInt）可以用私鑰解開；PEM 兩種格式都讀得到', async () => {
  const { rsaPkcs1Encrypt, rsaFromPem } = await lib('util.mjs');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const pem of [publicKey.export({ type: 'pkcs1', format: 'pem' }), publicKey.export({ type: 'spki', format: 'pem' })]) {
    const { modulus, exponent } = rsaFromPem(pem), msg = Buffer.from('secret+1700000000');
    const enc = rsaPkcs1Encrypt(modulus, exponent, msg); assert.equal(enc.length, 256);
    assert.equal(crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }, enc).toString(), msg.toString());
  }
});
test('中信資料解析：存款、帳單、未出帳、即時授權合併，卡片負債與已繳', async () => {
  const { parseCtbc } = await lib('ctbc.mjs'), mmddyy = d => d.slice(5, 7) + d.slice(8, 10) + d.slice(2, 4);
  const r = parseCtbc({
    depositOverview: { rsData: { twdAcctSummaryResponse: { demDepBalSummaryResponse: { infoList: [{ accountId: '0123456789012', balance: '1,000', accountNickName: '薪轉' }] } } } },
    depositTransactions: { rsData: { detailList: [{ sourceAccountId: '0123456789012', trnDtFull: `${ymd(day(3))} 10:05:00`, dbAmt: '100', memo1: 'ATM 提款' }, { sourceAccountId: '0123456789012', trnDtFull: ymd(day(2)), crAmt: '30000', memo1: '薪資', memo2: '某公司' }] } },
    creditCards: { rsData: { billData: { TWD: { [day(40).slice(0, 7).replace('-', '/')]: { summary: { billAmt: '1200', currPmtAmt: '1200', minPmtAmt: '100', pmtExpDt: mmddyy(day(-5)) }, bills: [{ purchaseDt: mmddyy(day(45)), postingDt: mmddyy(day(43)), ntAmt: '500', description: '超商', cardNoSuffixFour: '5678', authCode: 'A1' }] } } } } },
    unbilled: { rsData: { allItems: [{ purchaseDt: ymd(day(6)), purchaseAmt: '300', description: '餐廳', authCode: 'B2', cardNoSuffixFour: '5678' }, { purchaseDt: ymd(day(8)), purchaseAmt: '1200', description: '繳款－謝謝', cardNoSuffixFour: '5678' }] } },
    realtime: { rsData: { allItems: [{ txnDate: ymd(day(6)), txnDateTime: `${ymd(day(6))} 12:30:00`, txnAmt: '300', merchName: '餐廳', authCode: 'B2', cardNoSuffixFour: '5678' }, { txnDate: ymd(day(1)), txnAmt: '99', merchName: '咖啡', authCode: 'C3', cardNoSuffixFour: '5678' }] } },
  });
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.balance]), [['ctbc:dep:9012', 'bank', 1000], ['ctbc:card', 'card', -300]]);
  assert.equal(r.accounts[1].bill.paid, true); assert.equal(r.accounts[1].bill.due, day(-5));
  const t = r.tx.map(x => [x.acct, x.date, x.amount, x.desc, x.status || '', x.time || '']);
  assert.deepEqual(t, [['ctbc:dep:9012', day(3), -100, 'ATM 提款', '', '10:05'], ['ctbc:dep:9012', day(2), 30000, '薪資', '', ''], ['ctbc:card', day(45), -500, '超商', '', ''], ['ctbc:card', day(6), -300, '餐廳', '', '12:30'], ['ctbc:card', day(8), 1200, '繳款－謝謝', '', ''], ['ctbc:card', day(1), -99, '咖啡', 'pending', '']]);
  assert.ok(!JSON.stringify(r.accounts).includes('0123456789012'), '帳戶 id 不含完整帳號');
});
// A fake CTBC mobile bank: answers each resource with canned data and records every request.
const fakeCtbc = (loginData, calls) => async (url, init) => {
  const u = String(url), body = init.body ? (() => { try { return JSON.parse(init.body); } catch { return {}; } })() : {}; calls.push({ u, raw: String(init.body || ''), resource: body.resource });
  const res = o => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(o) });
  if (u.includes('/oauth/token')) return res({ access_token: 'AT' }); if (u.includes('/main/init')) return res({ statusCode: '0000' });
  if (init.headers['X-Request-Type'] === 'handshakewb') return res({ success: true, token: 'T1', rsData: { seed: 'SEED' } });
  const ok = rsData => res({ code: '0000', token: 'T2', rsData });
  switch (body.resource) {
    case '/twrbm-general/ot001/010': return ok(loginData);
    case '/twrbm-deposit/qu001/010': return ok({ twdAcctSummaryResponse: { demDepBalSummaryResponse: { infoList: [{ accountId: '0001112223334', balance: '1000' }] } } });
    case '/twrbm-deposit/qu002/010': return ok({ accountId: '0001112223334' });
    case '/twrbm-deposit/qu002/011': return ok({ detailList: calls.filter(c => c.resource === '/twrbm-deposit/qu002/011').length === 1 ? [{ trnDtFull: ymd(day(1)), dbAmt: '100', memo1: 'ATM' }] : [] });
    default: return ok({});
  }
};
test('中信登入流程（假的銀行）：密碼不以明文送出、需要 App 核准時在排程模式停下、成功後登出', async () => {
  const { createCtbc } = await lib('ctbc.mjs'), fake = fakeCtbc;
  let calls = [], dev = {};
  await assert.rejects(createCtbc({ fetcher: fake({ isTwoStageLogin: true }, calls), onDevice: d => { dev = { ...dev, ...d }; } }).sync({ userId: 'A123456789', account: 'myuser', password: 'pw123' }), e => e.needUser && e.code === 'CTBC_TWO_STAGE');
  assert.equal(dev.deviceSeed, 'SEED'); assert.match(dev.deviceCode, /^[0-9a-f-]{36}$/);
  assert.ok(!calls.some(c => c.raw.includes('pw123') || c.raw.includes('myuser')), '密碼與代號都加密');
  assert.ok(!calls.some(c => c.resource === '/twrbm-general/ot002/010'), '沒有登入成功就不用登出');
  calls = [];
  const r = await createCtbc({ fetcher: fake({ haveCC: '0' }, calls) }).sync({ userId: 'A123456789', account: 'myuser', password: 'pw123', deviceCode: dev.deviceCode, deviceSeed: 'SEED' });
  assert.deepEqual([r.accounts.length, r.tx.length, r.tx[0].amount], [1, 1, -100]);
  assert.equal(calls.at(-1).resource, '/twrbm-general/ot002/010', '最後登出');
  assert.ok(!calls.some(c => c.resource?.startsWith('/twrbm-card/')), '沒有信用卡就不查卡片');
});
test('原始資料：中信在解析前把銀行原始資料交給 onRaw（不含帳密與憑證），解析前就停下時仍拿得到', async () => {
  const { createCtbc, parseCtbc } = await lib('ctbc.mjs'), cfg = { userId: 'A123456789', account: 'myuser', password: 'pw123', deviceCode: '11111111-2222-3333-4444-555555555555', deviceSeed: 'SEED' };
  let got, calls = [];
  const r = await createCtbc({ fetcher: fakeCtbc({ haveCC: '0' }, calls), onRaw: d => { got = d; } }).sync(cfg);
  assert.deepEqual(Object.keys(got), ['depositOverview', 'depositTransactions', 'creditCards', 'unbilled', 'realtime']);
  assert.equal(got.depositTransactions.rsData.detailList[0].sourceAccountId, '0001112223334', '原始資料保留完整帳號，方便除錯');
  assert.deepEqual(parseCtbc(got), r, '存下來的原始資料可以重新解析出同樣結果');
  const text = JSON.stringify(got);
  for (const secret of ['pw123', 'myuser', 'A123456789', 'SEED', cfg.deviceCode, 'Bearer']) assert.ok(!text.includes(secret), `原始資料不含 ${secret}`);
  assert.ok(!/accessToken|refreshToken|"token"/.test(text), '原始資料不含登入憑證');
  // onRaw is awaited before parseCtbc: if it stops the sync, nothing was parsed or returned, and the session still logs out
  calls = []; const stop = new Error('stop');
  await assert.rejects(createCtbc({ fetcher: fakeCtbc({ haveCC: '0' }, calls), onRaw: async () => { await new Promise(r => setTimeout(r, 5)); throw stop; } }).sync(cfg), e => e === stop);
  assert.equal(calls.at(-1).resource, '/twrbm-general/ot002/010', '仍然登出');
});
test('原始資料：玉山在 parseEsun 之前呼叫 onRaw(snap)', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'esun.mjs'), 'utf8');
  assert.match(src, /export function createEsun\(\{ log, show = false, onRaw, full = false, launch = launchBankBrowser \} = \{\}\)/);
  const at = src.indexOf('await onRaw?.(snap);'), parse = src.indexOf('return parseEsun(snap, { full });');
  assert.ok(at > 0 && parse > at && !src.slice(at, parse).includes('cfg'), 'onRaw 只拿到 snap，且在解析之前');
});
test('本機輸出：每次同步一律存 feed 與 raw（不需 --raw）；說明有 output 資料夾；output/ 不進 git', () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }; delete env.ZXB_OUT_DIR;
  const out = execFileSync(process.execPath, [path.join(root, 'bank-agent', 'cli.mjs')], { env, encoding: 'utf8' });
  assert.ok(out.includes('feed-<銀行>.json') && out.includes('raw-<銀行>.json'), '說明列出 feed 與 raw 檔');
  assert.doesNotMatch(out, /--raw/, '不再需要 --raw'); assert.ok(out.includes(path.join(root, 'bank-agent', 'output')), '預設輸出到 bank-agent/output');
  const custom = path.join(tmp, 'out'), out2 = execFileSync(process.execPath, [path.join(root, 'bank-agent', 'cli.mjs')], { env: { ...env, ZXB_OUT_DIR: custom }, encoding: 'utf8' });
  assert.ok(out2.includes(custom), 'ZXB_OUT_DIR 可以覆寫');
  const cli = fs.readFileSync(path.join(root, 'bank-agent', 'cli.mjs'), 'utf8');
  assert.match(cli, /const onRaw = data => \{ const f = writeOutput\(`raw-\$\{bank\}\.json`/, 'syncBank 一律建立 onRaw');
  assert.match(cli, /createCtbc\(\{ interact, onRaw, log, full,/); assert.match(cli, /createEsun\(\{ log, show, onRaw, full \}\)/);
  assert.doesNotMatch(cli, /--raw|raw:\s*flags/, '沒有 --raw 旗標');assert.match(cli, /writeOutput\(`feed-\$\{bank\}\.json`, savedFeed\.bank\)/); assert.match(cli, /renameSync/);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\/bank-agent\/output\/$/m);
  for (const f of ['bank-agent/output/feed-esun.json', 'bank-agent/output/raw-ctbc.json']) {
    let ignored = true; try { execFileSync('git', ['check-ignore', '-q', f], { cwd: root }); } catch (e) { ignored = e.code === 'ENOENT'; /* no git: rely on the .gitignore check */ }
    assert.ok(ignored, `git 忽略 ${f}`);
  }
});
test('玉山資料解析：歷史已入帳取代即時授權（同一個 id）、退款為正數、存款與卡片餘額', async () => {
  const { parseEsun } = await lib('esun.mjs'), { buildFeed } = await lib('feed.mjs');
  const d5 = day(5), md = d5.slice(5, 7) + d5.slice(8, 10), d7 = day(7), md7 = d7.slice(5, 7) + d7.slice(8, 10);
  const rt = { body: { rtnCode: 'S', cardInfoList: [{ cardNo: '****1111' }], transList: [{ year: d5.slice(0, 4), month: d5.slice(5, 7), transDetailList: [{ merchantName: '全家', transMonthDay: md, transTime: `${d5.slice(5, 7)}/${d5.slice(8, 10)} 12:30:00`, paymentAmount: 85, cardNo: '****1111' }] }] } };
  const hist = { body: { rtnCode: 'S', transList: [{ year: String(Number(d5.slice(0, 4)) - 1911), month: d5.slice(5, 7), transDetailList: [{ merchantName: '全家', transMonthDay: md, paymentAmount: 85, cardNo: '****1111', statusName: '已入帳' }, { merchantName: '退貨', transMonthDay: md7, paymentAmount: -50, positiveTrans: false, cardNo: '****1111', statusName: '已入帳' }] }] } };
  const tw = [{ accountNo: '12345678901234', alias: '', currency: 'TWD', balance: 5000, details: [{ txDate: ymd(day(2)), txTime: '09:00:00', detailTitle: '跨行轉帳', amount: '1000', debitCredit: 'DR', passbookRemark: '轉給 0081234567890123' }] }];
  const ov = { resultCode: '0000', resultBody: { currentStatement: [{ currency: 'TWD', totalAmountDue: 1000, minimumAmountDue: 100 }], currentStatementPaymentDueDate: ymd(day(-8)), nextStatement: [{ currency: 'TWD', unpostedAmount: 200 }] } };
  const pendingOnly = parseEsun({ hasCard: true, realtime: rt, history: [], overview: ov, billPeriod: '202611', tw, fr: [] });
  const r = parseEsun({ hasCard: true, realtime: rt, history: [hist], overview: ov, billPeriod: '202611', tw, fr: [] });
  const card = r.tx.filter(t => t.acct === 'esun:card').map(t => [t.date, t.amount, t.desc, t.status || '', t.time]);
  assert.deepEqual(card, [[d5, -85, '全家', '', '12:30'], [d7, 50, '退貨', '', '']]);
  assert.deepEqual(pendingOnly.tx.filter(t => t.acct === 'esun:card').map(t => [t.amount, t.status]), [[-85, 'pending']]);
  const idOf = res => buildFeed(null, { source: 'esun', name: '玉山', result: res }).bank.tx.find(t => t.desc === '全家').id;
  assert.equal(idOf(pendingOnly), idOf(r), '授權入帳後還是同一筆');
  assert.deepEqual(r.accounts.map(a => [a.id, a.balance]), [['esun:card', -1200], ['esun:dep:1234', 5000]]); assert.equal(r.accounts[0].bill.period, '2026-11');
  const f = buildFeed(null, { source: 'esun', name: '玉山', result: r }).bank, dep = f.tx.find(t => t.acct === 'esun:dep:1234');
  assert.deepEqual([dep.amount, dep.party], [-1000, '轉給 …90123']); assert.ok(!JSON.stringify(f).includes('12345678901234') && !JSON.stringify(f).includes('0081234567890123'));
});
test('玉山資料解析：即時消費與未出帳特店名稱不同時（同日同卡同金額）不重複，保留未出帳名稱與即時消費時間', async () => {
  const { parseEsun } = await lib('esun.mjs');
  const d3 = day(3), md = d3.slice(5, 7) + d3.slice(8, 10), y = d3.slice(0, 4), m = d3.slice(5, 7);
  const rt = { body: { rtnCode: 'S', cardInfoList: [{ cardNo: '****9844' }], transList: [{ year: y, month: m, transDetailList: [{ merchantName: 'momo com Inc*HOUSEDAPE', transMonthDay: md, transTime: `${m}/${d3.slice(8, 10)} 14:40:56`, amount: 550, cardNo: '****9844' }] }] } };
  const hist = { body: { rtnCode: 'S', transList: [{ year: String(Number(y) - 1911), month: m, transDetailList: [{ merchantName: 'ｍｏｍｏ＊寵物好事達', transMonthDay: md, paymentAmount: 550, cardNo: '****9844', statusName: '未入帳' }] }] } };
  const r = parseEsun({ hasCard: true, realtime: rt, history: [hist], overview: null, billPeriod: null, tw: [], fr: [] });
  assert.deepEqual(r.tx.map(t => [t.date, t.time, t.amount, t.desc, t.card, t.status]), [[d3, '14:40', -550, 'ｍｏｍｏ＊寵物好事達', '9844', 'pending']]);
});
test('雲端記錄合併：新的取代舊的、未入帳的授權不留、失敗時保留上次資料並記下原因', async () => {
  const { buildFeed, feedId } = await lib('feed.mjs');
  assert.equal(feedId('ctbc'), '__bank_ctbc__');
  const prev = { bank: { okAt: 'x', accounts: [{ id: 'a' }], tx: [{ id: 'old', acct: 'a', date: day(30), amount: -1, desc: '舊' }, { id: 'pend', acct: 'a', date: day(1), amount: -2, desc: '授權', status: 'pending' }, { id: 'gone', acct: 'a', date: day(200), amount: -3, desc: '太舊' }] } };
  const f = buildFeed(prev, { source: 'ctbc', name: '中信', result: { accounts: [{ id: 'a', name: 'x', type: 'bank', currency: 'TWD', balance: 1 }], tx: [{ key: 'k1', acct: 'a', date: day(0), amount: -5, desc: '新' }] } });
  assert.deepEqual(f.bank.tx.map(t => t.desc), ['新', '舊']); assert.equal(f.kind, 'prefs'); assert.equal(f.hidden, true); assert.equal(f.bank.ok, true);
  const e = buildFeed(f, { source: 'ctbc', name: '中信', error: '需要驗證', needUser: true });
  assert.deepEqual([e.bank.ok, e.bank.need, e.bank.error, e.bank.tx.length, e.bank.okAt], [false, true, '需要驗證', 2, f.bank.okAt]);
});
test('雲端寫入：版本衝突時重讀再寫；設定從 js/sync-config.js 讀', async () => {
  const { Supa, readSyncConfig } = await lib('supa.mjs'), cfg = readSyncConfig(root); assert.match(cfg.url, /^https:\/\/[a-z0-9]+\.supabase\.co$/);
  let version = 3, writes = [];
  const fetch = async (url, init) => { const res = o => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (url.includes('/auth/v1/token')) return res({ access_token: 'A', refresh_token: 'R2', user: { id: 'u1', email: 'e' } });
    if (url.includes('/rest/v1/moze_records')) return res([{ record_id: '__bank_esun__', data: { n: version }, version, deleted: false }]);
    const b = JSON.parse(init.body); writes.push(b.p_base_version); if (writes.length === 1) { version = 4; return res({ status: 'conflict', row: null }); } return res({ status: 'applied', row: { version: 5 } }); };
  const s = new Supa({ url: cfg.url, key: cfg.key, fetch }); await s.refresh('R1'); assert.equal(s.refreshToken, 'R2');
  const seen = []; await s.update('categories', '__bank_esun__', prev => { seen.push(prev.n); return { id: '__bank_esun__' }; });
  assert.deepEqual(writes, [3, 4]); assert.deepEqual(seen, [3, 4]);
});
test('Windows 加密存放：檔案裡沒有明文，可以解回來', { skip: process.platform !== 'win32' }, async () => {
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { esun: { password: 'pässwörd-測試' } } });
  assert.ok(!fs.readFileSync(path.join(tmp, 'secrets.dat'), 'utf8').includes('測試'));
  assert.equal((await s.loadSecrets()).banks.esun.password, 'pässwörd-測試');
});
test('登入被銀行拒絕後暫停：不再自動登入，狀態會提示重新輸入', { skip: process.platform !== 'win32' }, async () => {
  const cli = fs.readFileSync(path.join(root, 'bank-agent', 'cli.mjs'), 'utf8');
  assert.match(cli, /LOGIN_REJECTED = new Set\(\['CTBC_LOGIN_FAILED', 'ESUN_LOGIN', 'ESUN_FORM', 'DBS_LOGIN'\]\)/); assert.match(cli, /if \(cfg\.paused\)/); assert.match(cli, /delete cfg\.paused/);
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { ctbc: { userId: 'A1', account: 'u', password: 'p', paused: true } } });
  const out = execFileSync(process.execPath, [path.join(root, 'bank-agent', 'cli.mjs'), 'status'], { env: { ...process.env, ZXB_BANK_DIR: tmp }, encoding: 'utf8' });
  assert.match(out, /中國信託：已暫停（上次登入被拒絕，執行 node cli\.mjs add ctbc 重新輸入）/);
});
test('命令列說明是中文，不帶參數不會出錯', () => {
  const out = execFileSync(process.execPath, [path.join(root, 'bank-agent', 'cli.mjs')], { env: { ...process.env, ZXB_BANK_DIR: tmp }, encoding: 'utf8' });
  assert.match(out, /node cli\.mjs setup/); assert.match(out, /銀行密碼只用 Windows 加密/);
});

// ---- 聯邦銀行 (ubot) 個人網銀 www.ubot.com.tw: semi-automatic, the user types the picture code in a visible Edge window ----
const roc = d => `${Number(d.slice(0, 4)) - 1911}${d.slice(5, 7)}${d.slice(8, 10)}`; // 1151127
const ubOk = (RespBody = {}) => ({ RespCode: { RtnCode: '0000', RtnDesc: '交易成功' }, RespBody });
const ubFail = (RtnCode, RtnDesc = '') => ({ RespCode: { RtnCode, RtnDesc }, RespBody: {} });
const UB_TWD = '012200001234', UB_TD = '012600005678', UB_FX = '012530004321';
const ubDeposits = () => ({
  twdAccounts: ubOk({
    NTList: [
      { Account: UB_TWD, Branch: '012', AccountType: '活期儲蓄存款', AccountBal: '*****12,345.00', AvailableBal: '12,000' },
      { Account: UB_TD, Branch: '012', AccountType: '聯邦定期存款', AvailableBal: '100,000' },
    ],
    LoanList: [{ Account: '012700009999', AccountBal: '500,000' }],
  }),
  fxAccounts: ubOk({ FTList: [
    { Account: UB_FX, Branch: '012', AccountType: '外幣活期存款', Currency: '美元/USD', AccountBal: '1,234.56', AvailableBal: '1,000' },
    { Account: UB_FX, Branch: '012', Currency: '日圓', AvailableBal: '500,000' },
  ] }),
  twdTransactions: [{ acctNo: UB_TWD, payload: ubOk({ NTDetailList: [
    { TraDate: ymd(day(3)), TraTime: '10:05:00', Summary: '跨行轉帳', Expenditure: '*******500.00', Income: '', Balance: '12,345.00', TraSum: '房租', PS: '十二月' },
    { AccountDate: roc(day(2)), TraTime: '093000', Summary: '薪資', Expenditure: '', Income: '30,000', Balance: '42,345' },
    { TraDate: ymd(day(200)), Summary: '太舊', Income: '1' },
    { TraDate: ymd(day(1)), Summary: '零元', Expenditure: '0', Income: '0' },
  ] }) }],
  fxTransactions: [{ acctNo: UB_FX, payload: ubOk({ FTDetailList: [
    { TxnDate: ymd(day(4)), CurrencyEName: 'USD', CurrencyCName: '美元', Expenditure: '', Income: '100.50', Balance: '1,234.56', TraSum: '外幣存入', Memo: '換匯' },
    { TxnDate: ymd(day(5), '-'), CurrencyCName: '日幣', Expenditure: '*****1,000', Income: '0', Balance: '500,000', Memo: '提款' },
    { TxnDate: ymd(day(200)), CurrencyEName: 'USD', Income: '9', TraSum: '太舊' },
    { TxnDate: ymd(day(6)), CurrencyEName: 'USD', Income: '0', Expenditure: '0', TraSum: '零元' },
    { TxnDate: ymd(day(7)), CurrencyEName: 'EUR', Income: '5', TraSum: '沒有這個幣別的帳戶' },
  ] }) }],
});
const ubSummary = () => ({ crLmt: '100,000', avalCrLmt: '97,000', payAmt: '3,000', minAmt: '300', CTDpayAmt: '1,000', dueDate: ymd(day(-10)), hasBill: 'Y' });
const ubCard = () => ({
  hasCreditCard: true,
  summary: ubOk({ CardList: [ubSummary()] }),
  billDates: ubOk({ DateList: ['P1', 'P2'] }),
  bills: [ // oldest first: the parser must find the newest statement itself
    { date: 'P2', payload: ubOk({ CardHeader: { stmtDate: ymd(day(50)), currBal: '100' }, CardList: [
      { cardNo: '1111', effectDate: '99999999', postDate: ymd(day(55)), txAmt: '100', txDesc: '超商' },
      { cardNo: '1111', effectDate: ymd(day(200)), txAmt: '88', txDesc: '太舊' },
    ] }) },
    { date: 'P1', payload: ubOk({ CardHeader: { stmtDate: ymd(day(20)), dueDate: ymd(day(-9)), currBal: '3,000', dueAmt: '333', finCharge: '15', lateCharge: '0' }, CardList: [
      { cardNo: '4563-****-****-1111', effectDate: ymd(day(30)), postDate: ymd(day(29)), txAmt: '1,200', txDesc: '全聯' },
      { effectDate: ymd(day(25)), txAmt: '-1,800', txDesc: '繳款' },
    ] }) },
  ],
  unbilled: ubOk({ CardSum: '800', DispStmtAmt: '3,000', CardList: [
    { cardNo: '****2222', effectiveDate: ymd(day(5)), postingDate: ymd(day(4)), txAmt: '300', txDesc: '餐廳' },
    { cardNo: '2222', effectiveDate: '99999999', postingDate: ymd(day(4)), txAmt: '-50', typeName: '退貨' },
    { cardNo: '1111', effectiveDate: ymd(day(30)), txAmt: '1,200', txDesc: '全聯' },
  ] }),
});

test('聯邦個人網銀存款解析：臺幣活存定存、外幣多幣別、明細正負號／時間／附註／星號千分位／近三個月', async () => {
  const u = await lib('ubot.mjs'), now = new Date(), r = u.parseUbot(ubDeposits(), now);
  assert.deepEqual(r.accounts.map(a => [a.id, a.name, a.type, a.currency, a.balance]), [
    ['ubot:dep:1234', '聯邦活期儲蓄存款 末四碼 1234', 'bank', 'TWD', 12345],
    ['ubot:dep:5678', '聯邦定期存款 末四碼 5678', 'bank', 'TWD', 100000],
    ['ubot:dep:4321:USD', '聯邦外幣活期存款（USD） 末四碼 4321', 'bank', 'USD', 1234.56],
    ['ubot:dep:4321:JPY', '聯邦外幣存款（JPY） 末四碼 4321', 'bank', 'JPY', 500000],
  ]);
  assert.deepEqual(r.tx.map(t => [t.acct, t.date, t.time, t.amount, t.currency, t.desc, t.party || '']), [
    ['ubot:dep:1234', day(3), '10:05', -500, 'TWD', '跨行轉帳', '房租 十二月'],
    ['ubot:dep:1234', day(2), '09:30', 30000, 'TWD', '薪資', ''],
    ['ubot:dep:4321:USD', day(4), '', 100.5, 'USD', '外幣存入', '換匯'],
    ['ubot:dep:4321:JPY', day(5), '', -1000, 'JPY', '提款', ''],
  ]);
  assert.ok(r.tx.every(t => /^ubot-dep:[0-9a-f]{16}:1$/.test(t.key)));
  assert.equal(new Set(r.tx.map(t => t.key)).size, r.tx.length);
  assert.deepEqual(u.parseUbot(ubDeposits(), now), r, '同樣資料得到同樣的 key');
  const twice = ubDeposits(), rows = twice.twdTransactions[0].payload.RespBody.NTDetailList; rows.push({ ...rows[0] });
  const same = u.parseUbot(twice, now).tx.filter(t => t.amount === -500);
  assert.deepEqual(same.map(t => t.key), [r.tx[0].key, r.tx[0].key.replace(/1$/, '2')], '相同的兩筆用序號區分');
  const text = JSON.stringify(r);
  for (const acct of [UB_TWD, UB_TD, UB_FX]) assert.ok(!text.includes(acct), '不含完整帳號');

  assert.deepEqual(['1,234.50', '*******100.00', '(50)', '50-', '-7', 'NT$ 99', '１２３', 0].map(u.parseUbotAmount), [1234.5, 100, -50, -50, -7, 99, 123, 0]);
  for (const v of ['', '  ', '-', 'abc', undefined, null]) assert.equal(u.parseUbotAmount(v), undefined);
  assert.deepEqual(['20261127', '2026/11/27', '2026-11-27', '115/11/27', '1151127'].map(u.parseUbotDate), Array(5).fill('2026-11-27'));
  for (const v of ['99999999', '', undefined]) assert.equal(u.parseUbotDate(v), undefined);
  assert.deepEqual(['USD', ' usd ', '美金', '美元/USD', '日幣', '歐元', '人民幣', '紐西蘭幣', '南非幣', '瑞士法郎', '泰銖'].map(u.normalizeUbotCurrency), ['USD', 'USD', 'USD', 'USD', 'JPY', 'EUR', 'CNY', 'NZD', 'ZAR', 'CHF', 'THB']);
  assert.equal(u.normalizeUbotCurrency(''), undefined); assert.equal(u.normalizeUbotCurrency('不明'), undefined);
  assert.equal(u.maskUbotText('<b>轉帳</b>&nbsp;0081234567890'), '轉帳 ****7890');
  assert.doesNotMatch(u.maskUbotText('戶名 A123456789'), /A123456789/);
  assert.deepEqual(u.maskIdentity({ a: ['x a123456789 y', { b: 'B223456789' }], n: 1 }, ['A123456789']), { a: ['x [身分證已遮罩] y', { b: '[身分證已遮罩]' }], n: 1 });
  assert.deepEqual(u.ubotDateRange(new Date('2026-05-31T04:00:00Z')), { startDay: '2026-02-28', endDay: '2026-05-31', beginDate: '20260228', endDate: '20260531' });
});

test('聯邦個人網銀信用卡解析：兩種總覽、已繳與溢繳、帳單與未出帳、末四碼、99999999、共用序號、無卡', async () => {
  const { parseUbot } = await lib('ubot.mjs'), now = new Date(), parse = card => parseUbot({ card }, now);
  const r = parse(ubCard()), [a] = r.accounts;
  assert.equal(r.accounts.length, 1);
  assert.deepEqual([a.id, a.name, a.type, a.currency, a.balance], ['ubot:card', '聯邦信用卡（末四碼 1111、2222）', 'card', 'TWD', -2800]);
  assert.deepEqual(a.bill, { period: day(20).slice(0, 7), amount: 3000, min: 300, due: day(-10), closing: day(20), paid: false });
  assert.deepEqual(r.tx.map(t => [t.date, t.amount, t.desc, t.card || '', t.status || '']), [
    [day(30), -1200, '全聯', '1111', ''],
    [day(25), 1800, '繳款', '', ''],
    [day(20), -15, '循環信用利息', '', ''],
    [day(55), -100, '超商', '1111', ''],
    [day(5), -300, '餐廳', '2222', 'pending'],
    [day(4), 50, '退貨', '2222', 'pending'],
    [day(30), -1200, '全聯', '1111', 'pending'],
  ]);
  assert.ok(r.tx.every(t => t.acct === 'ubot:card' && t.currency === 'TWD'));
  assert.deepEqual(r.tx.filter(t => t.date === day(30)).map(t => t.key), [`ubot-card:1111:${day(30)}:-1200:1`, `ubot-card:1111:${day(30)}:-1200:2`], '已出帳與未出帳共用序號');
  assert.equal(new Set(r.tx.map(t => t.key)).size, r.tx.length);

  // CardList1 + CardList2 (帳戶總覽) gives the same result
  const { payAmt, minAmt, dueDate, ...rest } = ubSummary(), merged = ubCard();
  merged.summary = ubOk({ CardList1: [{ payAmt, minAmt, dueDate }], CardList2: [rest] });
  assert.deepEqual(parse(merged), r);
  // paid in full or more than the statement: only the unbilled spending is owed
  for (const CTDpayAmt of ['3,000', '5,000']) {
    const c = ubCard(); c.summary = ubOk({ CardList: [{ ...ubSummary(), CTDpayAmt }] });
    const [x] = parse(c).accounts; assert.equal(x.balance, -800); assert.equal(x.bill.paid, true);
  }
  // overpaid statement: a negative payable becomes a positive balance
  const over = ubCard(); over.summary = ubOk({ CardList: [{ ...ubSummary(), payAmt: '-500', CTDpayAmt: '0' }] }); over.unbilled.RespBody.CardSum = '200';
  const [o] = parse(over).accounts; assert.equal(o.balance, 300); assert.equal(o.bill.paid, true); assert.equal(o.bill.amount, -500);
  // without CardSum the unbilled rows are added up; an empty unbilled answer counts as 0
  const sum = ubCard(); delete sum.unbilled.RespBody.CardSum; assert.equal(parse(sum).accounts[0].balance, -3450);
  const none = ubCard(); none.unbilled = ubOk(); assert.equal(parse(none).accounts[0].balance, -2000);
  // without the summary: the newest statement's balance and minimum
  const bare = ubCard(); bare.summary = null;
  const [b] = parse(bare).accounts; assert.equal(b.balance, -3800);
  assert.deepEqual(b.bill, { period: day(20).slice(0, 7), amount: 3000, min: 333, due: day(-9), closing: day(20) });
  // no credit card (0021) or nothing read: no card account
  assert.deepEqual(parse({ hasCreditCard: false }), { accounts: [], tx: [] });
  assert.deepEqual(parse({ hasCreditCard: true, summary: null, billDates: null, bills: [], unbilled: null }), { accounts: [], tx: [] });
});

test('聯邦個人網銀 API 回應判斷：成功、無信用卡、查無資料、逾時／他處登入、格式異常', async () => {
  const { classifyUbotResponse: c } = await lib('ubot.mjs');
  const good = ubOk({ NTList: [] });
  assert.deepEqual(c('/IBKA010001', good), { ok: true, data: good });
  for (const res of [ubFail('0021'), ubFail('X001', '您尚未持有本行信用卡')]) assert.deepEqual(c('/IBKF010001', res), { noCreditCard: true, data: res });
  for (const [p, res] of [['/IBKA010002', ubFail('0021')], ['/IBKB050101', ubFail('0002')], ['/IBKB050102', ubFail('MA05')], ['/IBKF020101', ubFail('X002', '查無資料')], ['/IBKF030001', ubFail('X003', '無未出帳消費')]]) {
    assert.deepEqual(c(p, res), { empty: true, data: res }, p);
  }
  for (const code of ['PS013', 'PS014']) {
    for (const p of ['/IBKA010001', '/IBKF010001']) assert.throws(() => c(p, ubFail(code, '查無資料')), e => e.needUser === true && e.code === 'UBOT_SESSION' && /sync ubot/.test(e.message));
  }
  for (const res of [null, undefined, '<html></html>', {}, { RespCode: '0000' }]) assert.throws(() => c('/IBKA010001', res), e => e.name === 'BankError' && e.code === 'UBOT_FORMAT');
  assert.throws(() => c('/IBKA010001', ubFail('E999', '系統忙碌 A123456789')), e => e.name === 'BankError' && !e.needUser && e.code === 'UBOT_API' && /E999/.test(e.message) && !e.message.includes('A123456789'));
});

const UB_ORIGIN = 'https://www.ubot.com.tw';
const ubCfg = { userId: 'a123456789', account: 'myuser1', password: 'pw-SECRET1' };
const ubResponses = () => {
  const d = ubDeposits(), c = ubCard();
  d.twdAccounts.RespBody.NTList[0].OwnerId = 'A123456789';
  return {
    '/IBKA010001': d.twdAccounts, '/IBKA010002': d.fxAccounts,
    '/IBKB010101': ubOk({ NTList: [{ Account: UB_TWD }] }), '/IBKB010102': d.twdTransactions[0].payload,
    '/IBKB050101': ubOk({ FTList: [{ Account: UB_FX }, { Account: UB_FX }] }), '/IBKB050102': d.fxTransactions[0].payload,
    '/IBKF010001': c.summary, '/IBKF020101': ubOk({ DateList: ['P1', 'P2', 'P3', 'P4'] }),
    '/IBKF020102': body => (body.date === 'P1' ? c.bills[1].payload : body.date === 'P2' ? c.bills[0].payload : ubFail('0021')),
    '/IBKF030001': c.unbilled, '/IBKI000002': ubOk(),
  };
};
// A fake Edge window: the connector's in-page functions really run, in a sandbox with the login form and, after the
// "user" has logged in, the web bank's UserManager and ResourceHandler.
function ubotBank({ responses = ubResponses(), neverLogin = false } = {}) {
  const vm = require('node:vm'), events = [], posts = [], inputs = {};
  class HTMLInputElement { get value() { return this._v ?? ''; } set value(v) { this._v = String(v); events.push(`value:${this.id}`); } }
  for (const id of ['sid', 'nickname', 'password', 'CAPTCHA']) {
    inputs[id] = Object.assign(new HTMLInputElement(), {
      id, focus() { events.push(`focus:${id}`); }, scrollIntoView() { events.push(`scroll:${id}`); },
      dispatchEvent(e) { events.push(`${e.type}:${id}`); return true; }, click() { events.push(`click:${id}`); },
    });
  }
  const location = { origin: UB_ORIGIN, pathname: '/', hash: '' };
  const window = { HTMLInputElement, UserManager: { user: null } };
  window.ResourceHandler = { post: async (p, body, opts) => {
    posts.push({ path: p, body: JSON.parse(JSON.stringify(body)), opts: JSON.parse(JSON.stringify(opts)) }); events.push(`post:${p}`);
    const r = responses[p], data = typeof r === 'function' ? r(body) : r;
    return { data: { ...(data ?? ubFail('E404', '未知的 API')), sessionId: 'SESSION-SECRET' }, headers: { 'set-cookie': 'COOKIE-SECRET' } };
  } };
  const context = vm.createContext({ window, location, document: { getElementById: id => inputs[id] ?? null }, Event: class { constructor(type) { this.type = type; } }, setTimeout, clearTimeout });
  let polls = 0;
  const bank = { events, posts, inputs, launches: [], closed: 0 };
  const page = {
    isClosed: () => false,
    goto: async url => { events.push(`goto:${url}`); },
    waitForSelector: async sel => { events.push(`wait:${sel}`); },
    evaluate: async (fn, arg) => {
      if (fn.name === 'pageIsLoggedIn' && !neverLogin && ++polls === 2) { // the user typed the code and pressed login
        Object.assign(location, { pathname: '/ubot/', hash: '#/allaccount' });
        window.UserManager.user = { sendSessionId: 'SESSION-SECRET', cardId: 'A123456789', token: 'TOKEN-SECRET' };
        events.push('login');
      }
      const out = await vm.runInContext(`(${fn.toString()})`, context)(arg);
      return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
    },
  };
  bank.launch = async (id, options) => {
    bank.launches.push([id, options]);
    return { browser: { connected: true, on() {}, once() {}, off() {} }, page, close: async () => { bank.closed++; events.push('close'); } };
  };
  bank.page = page; bank.location = location; bank.window = window;
  return bank;
}

test('聯邦個人網銀登入與同步流程（假瀏覽器）：手動驗證碼、讀取存款與信用卡、onRaw 不含帳密、登出並關閉', async () => {
  const { createUbot, parseUbot, ubotDateRange, isUbotLoggedIn } = await lib('ubot.mjs'), now = new Date(), range = ubotDateRange(now);
  const make = (bank, extra = {}) => createUbot({ launch: bank.launch, loginPollMs: 1, loginFormMs: 1, ...extra });
  // incomplete settings: no window is opened
  const unused = ubotBank();
  for (const cfg of [{}, { ...ubCfg, userId: '' }, { ...ubCfg, account: ' ' }, { ...ubCfg, password: undefined }]) {
    await assert.rejects(make(unused).sync(cfg), e => e.needUser && e.code === 'UBOT_SETUP');
  }
  assert.equal(unused.launches.length, 0);

  const bank = ubotBank(), logs = []; let got;
  const connector = make(bank, { log: s => logs.push(s), onRaw: raw => { got = raw; bank.events.push('onRaw'); } });
  assert.deepEqual([connector.id, connector.name, connector.manual], ['ubot', '聯邦銀行', true]);
  const r = await connector.sync(ubCfg, now);
  assert.equal(bank.launches.length, 1); assert.equal(bank.launches[0][0], 'ubot'); assert.equal(bank.launches[0][1].headless, false);
  assert.equal(bank.events[0], `goto:${UB_ORIGIN}/?pth=allaccount`);
  assert.deepEqual([bank.inputs.sid.value, bank.inputs.nickname.value, bank.inputs.password.value], ['A123456789', 'myuser1', 'pw-SECRET1']);
  for (const id of ['sid', 'nickname', 'password']) assert.deepEqual(bank.events.filter(e => e === `input:${id}` || e === `change:${id}`), [`input:${id}`, `change:${id}`]);
  assert.deepEqual(bank.events.filter(e => e.endsWith(':CAPTCHA') && !e.startsWith('wait:')), ['scroll:CAPTCHA', 'focus:CAPTCHA'], '驗證碼欄位只捲動與聚焦');
  assert.equal(bank.inputs.CAPTCHA.value, '');
  assert.ok(!bank.events.some(e => e.startsWith('click:')), '不替使用者按登入');
  assert.ok(logs.some(s => /輸入圖形驗證碼並按登入/.test(s)));
  assert.ok(bank.events.indexOf('login') < bank.events.findIndex(e => e.startsWith('post:')), '登入後才讀資料');

  assert.deepEqual(bank.posts.map(p => p.path), ['/IBKA010001', '/IBKA010002', '/IBKB010101', '/IBKB010102', '/IBKB050101', '/IBKB050102',
    '/IBKF010001', '/IBKF020101', '/IBKF020102', '/IBKF020102', '/IBKF020102', '/IBKF030001', '/IBKI000002']);
  assert.ok(bank.posts.every(p => p.opts.reqQueueFlag === true));
  const bodies = p => bank.posts.filter(x => x.path === p).map(x => x.body);
  assert.deepEqual(bodies('/IBKB010102'), [{ acctNo: UB_TWD, beginDate: range.beginDate, endDate: range.endDate }]);
  assert.deepEqual(bodies('/IBKB050102'), [{ acctNo: UB_FX, beginDate: range.beginDate, endDate: range.endDate, currency: '99' }]);
  assert.deepEqual(bodies('/IBKF020101'), [{ month: '4' }]);
  assert.deepEqual(bodies('/IBKF020102'), [{ date: 'P1' }, { date: 'P2' }, { date: 'P3' }], '最多三期');
  assert.deepEqual(bank.events.slice(-3), ['post:/IBKI000002', 'close', 'onRaw']);
  assert.equal(bank.closed, 1);

  assert.deepEqual(Object.keys(got), ['twdAccounts', 'fxAccounts', 'twdTransactions', 'fxTransactions', 'card']);
  const text = JSON.stringify(got);
  for (const secret of ['A123456789', 'a123456789', 'myuser1', 'pw-SECRET1', 'SESSION-SECRET', 'TOKEN-SECRET', 'COOKIE-SECRET']) assert.ok(!text.includes(secret), `原始資料不含 ${secret}`);
  assert.deepEqual(parseUbot(got, now), r, '存下來的原始資料可以重新解析出同樣結果');
  assert.deepEqual(r.accounts.map(a => a.id), ['ubot:dep:1234', 'ubot:dep:5678', 'ubot:dep:4321:USD', 'ubot:dep:4321:JPY', 'ubot:card']);
  assert.equal(r.accounts.at(-1).balance, -2800); assert.equal(r.tx.length, 11);

  // onRaw is awaited before parsing: what it changes shows in the result, and its error ends the sync
  const changed = await make(ubotBank(), { onRaw: async raw => { await new Promise(res => setTimeout(res, 5)); raw.card = { hasCreditCard: false }; } }).sync(ubCfg, now);
  assert.ok(!changed.accounts.some(a => a.type === 'card'));
  const stopped = ubotBank(), stop = new Error('stop');
  await assert.rejects(make(stopped, { onRaw: async () => { throw stop; } }).sync(ubCfg, now), e => e === stop);
  assert.equal(stopped.closed, 1);

  // no credit card: no statement or unbilled queries. No TWD query list: fall back to the demand accounts
  const noCard = ubotBank({ responses: { ...ubResponses(), '/IBKF010001': ubFail('0021'), '/IBKB010101': ubFail('E500', '系統忙碌') } });
  const n = await make(noCard).sync(ubCfg, now);
  assert.ok(!n.accounts.some(a => a.type === 'card')); assert.ok(!noCard.posts.some(p => /^\/IBKF0[23]/.test(p.path)));
  assert.deepEqual(noCard.posts.filter(p => p.path === '/IBKB010102').map(p => p.body.acctNo), [UB_TWD], '定存不查明細');
  // one failed query is skipped and logged
  const partLogs = [], part = ubotBank({ responses: { ...ubResponses(), '/IBKA010002': ubFail('E500'), '/IBKF030001': ubFail('E500') } });
  const p = await make(part, { log: s => partLogs.push(s) }).sync(ubCfg, now);
  assert.ok(p.accounts.some(a => a.id === 'ubot:dep:1234') && p.accounts.some(a => a.type === 'card'));
  assert.ok(partLogs.some(s => /略過外幣存款帳戶/.test(s)) && partLogs.some(s => /略過信用卡未出帳消費/.test(s)));
  // logged out elsewhere: stop at once, still log out and close
  const expired = ubotBank({ responses: { ...ubResponses(), '/IBKB010102': ubFail('PS014') } });
  await assert.rejects(make(expired).sync(ubCfg, now), e => e.needUser && e.code === 'UBOT_SESSION');
  assert.deepEqual(expired.posts.slice(-2).map(x => x.path), ['/IBKB010102', '/IBKI000002']); assert.equal(expired.closed, 1);
  // nothing readable at all; a failed logout does not replace that error
  const empty = ubotBank({ responses: {} });
  await assert.rejects(make(empty).sync(ubCfg, now), e => e.name === 'BankError' && e.code === 'UBOT_EMPTY');
  assert.equal(empty.posts.at(-1).path, '/IBKI000002'); assert.equal(empty.closed, 1);
  // never logged in: nothing is read, no logout, the window is closed
  const idle = ubotBank({ neverLogin: true });
  await assert.rejects(make(idle, { loginTimeoutMs: 20 }).sync(ubCfg, now));
  assert.equal(idle.posts.length, 0); assert.equal(idle.closed, 1);
  // logged in only under /ubot, past the hand-over page, with a session
  const state = ubotBank({ neverLogin: true });
  assert.equal(await isUbotLoggedIn(state.page), false);
  state.window.UserManager.user = { sendSessionId: 's', cardId: 'c' };
  assert.equal(await isUbotLoggedIn(state.page), false, '還在首頁');
  Object.assign(state.location, { pathname: '/ubot/', hash: '#/I1201000?token=t' });
  assert.equal(await isUbotLoggedIn(state.page), false);
  state.location.hash = '#/allaccount'; assert.equal(await isUbotLoggedIn(state.page), true);
  state.location.origin = 'https://example.com'; assert.equal(await isUbotLoggedIn(state.page), false);
});

test('聯邦個人網銀原始碼合規：不解驗證碼、不送出登入表單、onRaw 在解析前、只用內建模組與共用工具', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'ubot.mjs'), 'utf8');
  assert.doesNotMatch(src, /tesseract|\bocr\b|2captcha|anticaptcha|capsolver|openai|anthropic|gemini/i, '沒有驗證碼辨識');
  assert.doesNotMatch(src, /screenshot|toDataURL|getContext|img\[alt/i, '不讀驗證碼圖片');
  assert.doesNotMatch(src, /\.click\(|\.submit\(|requestSubmit|\.press\(|keyboard|page\.type\(/, '不自動送出登入表單');
  assert.doesNotMatch(src, /fill\('CAPTCHA'|code\.value|code\.dispatchEvent/, '不填驗證碼');
  assert.match(src, /headless: false/);
  const imports = [...src.matchAll(/from '([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(imports.sort(), ['./browser.mjs', './util.mjs', 'node:crypto']);
  assert.doesNotMatch(src, /\bimport\(|\brequire\(/);
  const at = src.indexOf('await onRaw?.(raw);'), parse = src.indexOf('return parseUbot(raw, now, { full });'); assert.ok(at > 0 && parse > at, 'onRaw 在解析之前');
  assert.match(src, /finally \{[\s\S]*logoutUbot\(page[\s\S]*await close\(\);/, '一定登出並關閉視窗');
});

test('聯邦接上命令列與 App：說明列出 ubot、--auto 略過、狀態標示手動驗證碼、App 提示更新', async () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }, cliPath = path.join(root, 'bank-agent', 'cli.mjs');
  const out = execFileSync(process.execPath, [cliPath], { env, encoding: 'utf8' }); // no arguments prints the help
  assert.match(out, /add esun \| ctbc \| ubot/); assert.match(out, /聯邦（ubot）/); assert.match(out, /sync \[esun\|ctbc\|ubot/);
  assert.match(out, /聯邦銀行（ubot）\S*需要手動輸入圖形驗證碼/); assert.match(out, /每天自動同步（--auto）會略過聯邦、台新/);
  const cli = fs.readFileSync(cliPath, 'utf8');
  assert.match(cli, /ubot: \{ name: '聯邦銀行', manual: true, fields: \[\['userId', '身分證字號'\], \['account', '使用者代號'\], \['password', '網路密碼'\]\] \}/);
  assert.match(cli, /bank === 'ubot' \? createUbot\(\{ log, onRaw, full \}\)/); assert.match(cli, /import \{ createUbot \} from '\.\/lib\/ubot\.mjs'/); assert.doesNotMatch(cli, /UBOT_LOGIN_FAILED/);
  const readme = fs.readFileSync(path.join(root, 'bank-agent', 'README.md'), 'utf8');
  assert.match(readme, /聯邦銀行[\s\S]*www\.ubot\.com\.tw/); assert.match(readme, /需要手動輸入驗證碼的銀行（聯邦、/);
  for (const f of ['bank-feed.js', 'app.bundle.js']) assert.match(fs.readFileSync(path.join(root, 'js', f), 'utf8'), /（聯邦、台新、永豐、台北富邦[、與]國泰世華需在電腦上手動/);
  if (process.platform !== 'win32') return; // saved logins need Windows DPAPI
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { ubot: { userId: 'A123456789', account: 'u', password: 'p' } } });
  for (const args of [['sync', '--auto'], ['sync', 'ubot', '--auto']]) {
    const res = execFileSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' }); // exit code 0, otherwise execFileSync throws
    assert.match(res, /聯邦銀行：需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync ubot）/);
    assert.doesNotMatch(res, /帳小簿雲端|開始同步/, '沒有登入銀行也沒有連雲端');
  }
  assert.match(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }), /聯邦銀行（手動驗證碼，每天自動同步會略過）：已設定/);
});

// ---- 台新銀行 (taishin): semi-automatic, the user types the picture code in a visible Edge window ----
const tsPeriod = day(15).slice(0, 7).replace('-', '/');
const taishinFixture = () => ({
  deposits: {
    twdAccounts: { RESULT: 'NORMAL', OUTPUTDATA: { SavingAccount: [{ accountNo: '2001-01-0012345-6', accountTypeName: '活期儲蓄存款', balance: '9,000' }] } },
    fxAccounts: { error: null, data: { FCS_ACCOUNT: { A: { ACCOUNT_NO: '20020100654321', ACCOUNT_NAME: '旅遊金', FCS_ACCOUNT_DETAIL: [{ CURRENCY_CODE: 'USD', BALANCE: '100.5' }, { CURRENCY_CODE: ' ', BALANCE: '0' }] } } } },
    twdOptions: { RESULT: 'NORMAL', OUTPUTDATA: [{ value: '20010100123456' }] },
    twd: [{ accountNo: '2001-01-0012345-6', balance: { RESULT: 'NORMAL', OUTPUTDATA: { balance: '10,000', availbalance: '9,500' } }, transactions: [{ RESULT: 'NORMAL', OUTPUTDATA: { inNo: 1, outNo: 3, userList: [
      { sysdate: `${ymd(day(3))} 10:05:00`, dateNew: ymd(day(3)), txnamt: '1,000', txnamtIn: '-', txnamtOut: '1,000', newbal: '10,000', memo: '跨行轉帳', message: '轉給 0081234567890123', procSeq: 12 },
      { sysdate: ymd(day(2), ''), dateNew: ymd(day(2)), txnamt: '30000', txnamtIn: '30,000', txnamtOut: '-', newbal: '11,000', memo: '薪資', message: '' },
      { sysdate: ymd(day(200)), dateNew: ymd(day(200)), txnamt: '5', txnamtIn: '-', txnamtOut: '5', newbal: '1', memo: '太舊' },
      { sysdate: ymd(day(1)), dateNew: ymd(day(1)), txnamt: '0', txnamtIn: '-', txnamtOut: '0', newbal: '1', memo: '零元' },
    ] } }] }],
    fxOptions: { error: null, data: { ACCOUNT_OPTION: [{ value: '20020100654321' }], EMAIL: '', NEXT_NEXT_WORK_DAY: '' } },
    fx: [{ accountNo: '20020100654321', currencyCode: 'USD', balance: { error: null, data: [{ ACCT_NO: '20020100654321', CURRENCY_CODE: 'USD', BALANCE: '120.25' }] }, transactions: { error: null, data: { TRANS_DETAILS: [
      { TRANSACTION_DATE_TIME_DSC: `${ymd(day(4))} 09:30:00`, TX_DATE: ymd(day(4)), CCY_CODE: 'USD', DRWAMT: '-', DEPAMT: '20', ACCT_BAL: '120.25', REMARKS: '換匯' },
      { TRANSACTION_DATE_TIME_DSC: ymd(day(4)), TX_DATE: ymd(day(4)), CCY_CODE: 'USD', DRWAMT: '-', DEPAMT: '-', ACCT_BAL: '120.25', REMARKS: '利息' },
    ] } } }],
  },
  creditCard: {
    hasCreditCard: true,
    summary: { error: null, value: { '001': { 'OUT-STMT-BALANCE': '5,000', 'OUT-AVAIL-CREDIT': '90,000', 'OUT-CRLIMIT-PERM': '100,000', 'OUT-DTE-LST-STMT': '20261105' } } },
    overview: { error: null, value: { carInfoList: { '001': { BillYear: tsPeriod.slice(0, 4), BillMon: tsPeriod.slice(5), StmtBalance: '5,000', LstPymtAmt: '2,000' } } } },
    bills: [{ error: null, value: { showAccoutnYM: tsPeriod, showCbalance: '5,000', showMinPay: '500', showDueDate: ymd(day(-10)), showStmtDate: ymd(day(15)), newAcctDetailList: [{ order: '台新玫瑰卡 ****1111', detail: [
      { showOutTXNDate: ymd(day(20)), showOutPostDate: ymd(day(19)), showOutAmt: '1,200', showOutDesc: '全聯', showOutCurrency: 'TWD' },
      { showOutTXNDate: ymd(day(18)), showOutPostDate: ymd(day(18)), showOutAmt: '-3,000', showOutDesc: '繳款－謝謝' },
    ] }] } }],
    unbilled: { error: null, value: { showRB0712_SUBTOTAL: '350', unpostedTx: { '001TWD': { data: [{ cardname: '台新玫瑰卡 ****1111', txlist: [[ymd(day(5)), ymd(day(4)), '餐廳', '400', '', 'TW', '', 'TWD'], [ymd(day(6)), ymd(day(5)), '退貨', '-50', '', 'TW', '', 'TWD']] }] } } } },
    realtime: { error: null, value: { fmtRealTxListMap: [
      { cardname: '台新玫瑰卡 ****1111', txlist: [[ymd(day(5)), '12:30:00', '餐廳ABC', '400', 'TW', '成功', '餐廳ABC'], [ymd(day(1)), '08:00', '咖啡', '99', 'TW', '成功', '咖啡店'], [ymd(day(1)), '09:00', '失敗', '500', 'TW', '未成功', '失敗']] },
      { cardname: '台新GoGo卡 ****2222', txlist: [[ymd(day(2)), '20:00:00', 'Uber', '150', 'TW', '成功', 'Uber']] },
    ] } },
  },
});

test('台新資料解析：臺外幣存款與餘額、明細正負號、信用卡帳單與負債、即時授權由已出帳／未出帳取代（同一個 id）', async () => {
  const { parseTaishin } = await lib('taishin.mjs'), { buildFeed } = await lib('feed.mjs'), r = parseTaishin(taishinFixture());
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.currency, a.balance, a.name]), [
    ['taishin:dep:3456', 'bank', 'TWD', 10000, '台新活期儲蓄存款 末四碼 3456'], ['taishin:dep:4321:USD', 'bank', 'USD', 120.25, '旅遊金（USD） 末四碼 4321'],
    ['taishin:card', 'card', 'TWD', -3350, '台新信用卡（末四碼 1111、2222）'],
  ]);
  assert.deepEqual(r.accounts[2].bill, { period: tsPeriod.replace('/', '-'), amount: 5000, min: 500, due: day(-10), closing: day(15), paid: false });
  assert.deepEqual(r.tx.map(x => [x.acct, x.date, x.amount, x.currency, x.desc, x.status || '', x.time || '', x.card || '']), [
    ['taishin:dep:3456', day(3), -1000, 'TWD', '跨行轉帳', '', '10:05', ''], ['taishin:dep:3456', day(2), 30000, 'TWD', '薪資', '', '', ''],
    ['taishin:dep:4321:USD', day(4), 20, 'USD', '換匯', '', '09:30', ''],
    ['taishin:card', day(20), -1200, 'TWD', '全聯', '', '', '1111'], ['taishin:card', day(18), 3000, 'TWD', '繳款－謝謝', '', '', '1111'],
    ['taishin:card', day(5), -400, 'TWD', '餐廳', '', '12:30', '1111'], ['taishin:card', day(6), 50, 'TWD', '退貨', '', '', '1111'],
    ['taishin:card', day(1), -99, 'TWD', '咖啡店', 'pending', '08:00', '1111'], ['taishin:card', day(2), -150, 'TWD', 'Uber', 'pending', '20:00', '2222'],
  ]);
  assert.equal(r.tx[0].party, '轉給 ****90123');
  const feed = buildFeed(null, { source: 'taishin', name: '台新', result: r }).bank;
  for (const full of ['20010100123456', '0012345', '20020100654321', '0081234567890123']) assert.ok(!JSON.stringify(feed).includes(full), `不含完整號碼 ${full}`);
  // the authorisation keeps its id when it is listed as unbilled, and again when it moves onto a statement
  const idOf = res => buildFeed(null, { source: 'taishin', name: '台新', result: res }).bank.tx.find(x => x.date === day(5) && x.amount === -400).id;
  const pendingOnly = taishinFixture(); pendingOnly.creditCard.unbilled = { error: null, value: { unpostedTx: {} } };
  const p = parseTaishin(pendingOnly); assert.deepEqual(p.tx.filter(x => x.date === day(5) && x.amount === -400).map(x => [x.desc, x.status]), [['餐廳ABC', 'pending']]);
  assert.equal(idOf(p), idOf(r), '授權入帳後還是同一筆');
  const billed = taishinFixture(), list = billed.creditCard.unbilled.value.unpostedTx['001TWD'].data[0].txlist, row = list.shift();
  billed.creditCard.bills[0].value.newAcctDetailList[0].detail.push({ showOutTXNDate: row[0], showOutPostDate: row[1], showOutAmt: row[3], showOutDesc: row[2] });
  assert.equal(idOf(parseTaishin(billed)), idOf(r)); assert.equal(parseTaishin(billed).tx.filter(x => x.amount === -400).length, 1, '不重複');
  // the same purchase listed twice (a statement fetched twice) is one row
  const dup = taishinFixture(); dup.creditCard.bills.push(structuredClone(dup.creditCard.bills[0]));
  assert.equal(parseTaishin(dup).tx.filter(x => x.desc === '全聯').length, 1);
});

test('台新信用卡：餘額計算（繳款總覽／額度／帳單）、已繳清、無信用卡、無消費資料、外幣帳戶', async () => {
  const { parseTaishin } = await lib('taishin.mjs'), card = f => parseTaishin(f).accounts.find(a => a.type === 'card');
  const paid = taishinFixture(); paid.creditCard.overview.value.carInfoList['001'].LstPymtAmt = '5,000';
  assert.deepEqual([card(paid).balance, card(paid).bill.paid], [-350, true]);
  const noOverview = taishinFixture(); noOverview.creditCard.overview = null;
  assert.deepEqual([card(noOverview).balance, card(noOverview).bill.paid], [-10000, undefined], '沒有繳款總覽：額度減可用額度');
  const bare = taishinFixture(); bare.creditCard.overview = null; bare.creditCard.summary = null;
  assert.equal(card(bare).balance, -5350, '只有帳單：帳單金額加未出帳');
  const otherMonth = taishinFixture(); otherMonth.creditCard.overview.value.carInfoList['001'].BillMon = '13'; assert.equal(card(otherMonth).balance, -10000, '總覽月份不合法時不用');
  const none = taishinFixture(); none.creditCard = { hasCreditCard: false, summary: null, overview: null, bills: [], realtime: null, unbilled: null };
  const r = parseTaishin(none); assert.ok(!r.accounts.some(a => a.type === 'card') && !r.tx.some(t => t.acct === 'taishin:card'), '沒有信用卡就沒有卡片帳戶');
  const quiet = taishinFixture(); quiet.creditCard.realtime = { error: { message: '(CRXTIKE004)無消費資料' } }; quiet.creditCard.unbilled = { error: { message: '(CRXTIKE004)無消費資料' } };
  assert.ok(!parseTaishin(quiet).tx.some(t => t.status === 'pending')); assert.equal(card(quiet).balance, -3000);
  const empty = taishinFixture(); empty.creditCard.bills = []; empty.creditCard.overview = null; const e = card(empty);
  assert.equal(e.bill, undefined); assert.equal(e.balance, -10000);
  const broken = taishinFixture(); broken.creditCard.realtime = { error: null, value: {} }; assert.throws(() => parseTaishin(broken), err => err.name === 'BankError');
  // only foreign-currency deposits; a balance without a currency is a format change
  const fxOnly = taishinFixture(); fxOnly.deposits.twdAccounts.OUTPUTDATA.SavingAccount = []; fxOnly.creditCard = { hasCreditCard: false };
  assert.deepEqual(parseTaishin(fxOnly).accounts.map(a => a.id), ['taishin:dep:4321:USD']);
  const blank = taishinFixture(); blank.deposits.fxAccounts.data.FCS_ACCOUNT.A.FCS_ACCOUNT_DETAIL[1].BALANCE = '5'; assert.throws(() => parseTaishin(blank), err => err.code === 'TAISHIN_FORMAT');
  // without the live balance (EBF0015 accounts) the overview balance is used
  const noLive = taishinFixture(); noLive.deposits.twd[0].balance = null; noLive.deposits.fx[0].balance = null;
  assert.deepEqual(parseTaishin(noLive).accounts.slice(0, 2).map(a => a.balance), [9000, 100.5]);
  assert.deepEqual(parseTaishin({}), { accounts: [], tx: [] });
});

test('台新 API 回應判斷：EBF0015 無查詢權限、無信用卡、無消費資料、登入失效、逾時', async () => {
  const { readTaishinResponse: read, API, normalizeTaishinCurrency } = await lib('taishin.mjs');
  const json = o => ({ ok: true, status: 200, contentType: 'application/json;charset=UTF-8', text: JSON.stringify(o), timedOut: false });
  assert.deepEqual(read(API.summary, json({ error: null, value: { a: 1 } })), { error: null, value: { a: 1 } });
  assert.throws(() => read(API.fxBalance, json({ error: { message: '(EBF0015)無查詢權限' } })), e => e.name === 'TaishinNoPermission');
  assert.throws(() => read(API.twdBalance, json({ RESULT: 'ERROR', ERRORMSG: '(EBF0015)無查詢權限' })), e => e.name === 'TaishinNoPermission');
  assert.throws(() => read(API.twdTx, json({ error: { message: '(EBF0015)無查詢權限' } })), e => e.name === 'BankError', '其他 API 的 EBF0015 是錯誤');
  assert.throws(() => read(API.summary, json({ error: { message: '(CRX001)您目前無有效信用卡' } })), e => e.name === 'TaishinNoCreditCard');
  assert.deepEqual(read(API.realtime, json({ error: { message: '(CRXTIKE004)無消費資料' } })).value, { fmtRealTxListMap: [] });
  assert.deepEqual(read(API.unbilled, json({ error: { message: '(CRXTIKE004)無消費資料' } })).value, { unpostedTx: {} });
  assert.throws(() => read(API.realtime, json({ error: { message: '系統忙碌中' } })), e => e.name === 'BankError' && e.transient === true);
  for (const r of [json({ RESULT: 'EXPIRED' }), json({ error: { message: '請重新登入' } }), { ok: true, status: 200, contentType: 'text/html', text: '<title>登入</title>' }]) assert.throws(() => read(API.summary, r), e => e.needUser && e.code === 'TAISHIN_SESSION');
  assert.throws(() => read(API.summary, { ok: false, status: 0, timedOut: true }), e => e.name === 'BankError' && e.transient);
  assert.throws(() => read(API.summary, { ok: false, status: 503, contentType: '' }), e => e.transient === true);
  assert.throws(() => read(API.summary, { ok: true, status: 200, contentType: 'application/json', text: '{bad' }), e => e.code === 'TAISHIN_FORMAT');
  assert.deepEqual(['USD', ' usd ', '840', '美元', 'NTD', '新臺幣', '美元/日圓', '999'].map(normalizeTaishinCurrency), ['USD', 'USD', 'USD', 'USD', 'TWD', 'TWD', undefined, undefined]);
});

test('台新登入：先檢查設定、開啟網銀失敗會關閉瀏覽器、關閉視窗視為取消；等待手動登入的輪詢', async () => {
  const { createTaishin } = await lib('taishin.mjs'), { waitForManualLogin } = await lib('browser.mjs');
  let launched = 0;
  for (const cfg of [{}, { userId: 'A123456789', account: 'u' }, { userId: ' ', account: 'u', password: 'p' }]) {
    await assert.rejects(createTaishin({ launch: async () => { launched++; } }).sync(cfg), e => e.needUser && e.code === 'TAISHIN_SETUP');
  }
  assert.equal(launched, 0, '設定不完整就不開瀏覽器');
  const fake = (connected, seen) => async (name, opts) => { seen.opts = [name, opts]; return { browser: { connected }, page: { goto: async () => { throw new Error('net::ERR'); } }, close: async () => { seen.closed = (seen.closed || 0) + 1; } }; };
  const cfg = { userId: 'a123456789', account: 'user1', password: 'pw1' }, s1 = {}, s2 = {};
  let raw; await assert.rejects(createTaishin({ launch: fake(true, s1), onRaw: d => { raw = d; } }).sync(cfg), e => e.name === 'BankError' && !e.needUser);
  assert.deepEqual([s1.closed, raw], [1, undefined]); assert.equal(s1.opts[0], 'taishin'); assert.equal(s1.opts[1].headless, false, '一定是看得見的視窗');
  await assert.rejects(createTaishin({ launch: fake(false, s2) }).sync(cfg), e => e.needUser && e.code === 'LOGIN_CANCELLED'); assert.equal(s2.closed, 1);
  // waitForManualLogin: true or a non-empty object ends the wait; closing the window cancels; time runs out
  let n = 0; class Frame {}
  const frame = await waitForManualLogin({ connected: true }, async () => (++n < 3 ? (n === 1 ? {} : false) : new Frame()), { pollMs: 1, timeoutMs: 5000 });
  assert.ok(frame instanceof Frame); assert.equal(n, 3);
  assert.deepEqual(await waitForManualLogin({ connected: true }, () => ({ ok: 1 }), { pollMs: 1 }), { ok: 1 });
  assert.equal(await waitForManualLogin(undefined, () => true, { pollMs: 1 }), true);
  let called = 0; await assert.rejects(waitForManualLogin({ connected: false }, () => { called++; return true; }, { label: '台新銀行' }), e => e.needUser && e.code === 'LOGIN_CANCELLED' && e.message === '已取消台新銀行登入。');
  assert.equal(called, 0);
  const b = { connected: true }; await assert.rejects(waitForManualLogin(b, () => { b.connected = false; throw new Error('Target closed'); }, { pollMs: 1 }), e => e.code === 'LOGIN_CANCELLED');
  await assert.rejects(waitForManualLogin({ connected: true }, () => ({}), { pollMs: 5, timeoutMs: 30, label: '台新銀行' }), e => e.needUser && e.code === 'LOGIN_TIMEOUT' && e.message === '等待台新銀行登入逾時，請重新執行同步。');
});

test('台新原始碼：沒有任何自動解驗證碼程式、onRaw 在 parseTaishin 之前、只用 Node 內建模組與共用瀏覽器工具', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'taishin.mjs'), 'utf8');
  assert.doesNotMatch(src, /recognizeCaptcha|tesseract|\bocr\b|screenshot|captureCaptcha|refreshCaptcha|NonSessionShuffle|login\/getToken|submitLogin|登入網銀|\.type\(/i, '不擷取、不辨識、不填寫驗證碼，也不替使用者按登入');
  assert.doesNotMatch(src, /from ['"](?!node:|\.\/)/, '沒有新的 npm 套件'); assert.match(src, /from '\.\/browser\.mjs'/); assert.match(src, /all-set-tw/);
  assert.match(src, /waitForManualLogin\(browser/); assert.match(src, /headless: false/);
  assert.match(src, /請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（若有密碼提醒請一併關閉，等待最多 3 分鐘）…/);
  const at = src.indexOf('await onRaw?.(raw);'), parse = src.indexOf('return parseTaishin(raw, now, { full });'); assert.ok(at > 0 && parse > at, 'onRaw 在解析之前');
  assert.ok(!src.slice(src.indexOf('raw = { deposits, creditCard }'), parse).includes('cfg'), 'onRaw 拿不到帳密');
  const br = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'browser.mjs'), 'utf8');
  assert.match(br, /export function findEdge\(\)/); assert.match(br, /export async function launchBankBrowser\(name/); assert.match(br, /export async function waitForManualLogin\(browser, checkFn/);
  assert.match(br, /browser-\$\{/); assert.match(br, /rmSync\(profile/);
});

test('台新接上命令列：說明列出 taishin、manual 銀行在 --auto 略過（不連雲端、不算失敗）、狀態標示手動驗證碼', async () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }, cliPath = path.join(root, 'bank-agent', 'cli.mjs');
  const out = execFileSync(process.execPath, [cliPath], { env, encoding: 'utf8' });
  assert.match(out, /add esun \| ctbc \| ubot \| taishin/); assert.match(out, /台新（taishin）/); assert.match(out, /sync \[esun\|ctbc\|ubot\|taishin\|sinopac[|\]]/); assert.match(out, /每天自動同步（--auto）會略過聯邦、台新/);
  const cli = fs.readFileSync(cliPath, 'utf8');
  assert.match(cli, /taishin: \{ name: '台新銀行', manual: true, fields: \[\['userId', '身分證字號'\], \['account', '使用者代號'\], \['password', '網銀密碼'\]\] \}/);
  assert.match(cli, /createTaishin\(\{ log, onRaw, full \}\)/); assert.match(cli, /if \(!opts\.auto \|\| !BANKS\[k\]\.manual\) return true;/);
  assert.match(cli, /需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync \$\{k\}）/);
  assert.match(fs.readFileSync(path.join(root, 'bank-agent', 'README.md'), 'utf8'), /台新銀行[\s\S]*需要手動輸入驗證碼的銀行[\s\S]*略過聯邦、台新/);
  assert.match(fs.readFileSync(path.join(root, 'js', 'app.bundle.js'), 'utf8'), /目前支援玉山銀行、中國信託、聯邦銀行、台新銀行/);
  if (process.platform !== 'win32') return; // saved logins need Windows DPAPI
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { taishin: { userId: 'A123456789', account: 'u', password: 'p' } } });
  for (const args of [['sync', '--auto'], ['sync', 'taishin', '--auto']]) {
    const res = execFileSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' }); // exit code 0, otherwise execFileSync throws
    assert.match(res, /台新銀行：需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync taishin）/);
    assert.doesNotMatch(res, /帳小簿雲端|開始同步/, '沒有登入銀行也沒有連雲端');
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'sync.lock')), '鎖檔已清掉');
  assert.match(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }), /台新銀行（手動驗證碼，每天自動同步會略過）：已設定/);
});

// ---- 永豐銀行 (sinopac): semi-automatic, the user types the picture code in a visible Edge window ----
const spEnv = (subInfo, extra = {}) => [{ Header: 'SUCCESS', Message: '', ...extra, SubInfo: subInfo }];
const spTwdTx = () => spEnv([
  { DataText1: `${ymd(day(3))} 10:05:00`, DataText2: ymd(day(3)), DataText3: '跨行轉帳', DataText4: '-1,000', DataText5: '12,345', DataText6: '', DataText8: '轉給 0081234567890123' },
  { DataText1: ymd(day(2)), DataText2: ymd(day(2)), DataText3: '薪資', DataText4: '30000', DataText5: '13,345', DataText6: '' },
  { DataText1: ymd(day(200)), DataText2: ymd(day(200)), DataText3: '太舊', DataText4: '-5', DataText5: '1', DataText6: '' },
  { DataText1: ymd(day(1)), DataText2: ymd(day(1)), DataText3: '零元', DataText4: '0', DataText5: '1', DataText6: '' },
  { DataText1: '2026/02/30', DataText2: '', DataText3: '日期不合法', DataText4: '-9', DataText5: '1', DataText6: '' },
], { RecordCount: 4 });
const spEmpty = () => [{ Header: 'FAIL', Message: '查無資料', SubInfo: [], RecordCount: '' }];
const spAccounts = () => spEnv([{ AcctValue: '10401800123456', AcctText: '活期儲蓄存款', Curr: 'TWD', AvailBalInt: '12,345' }, { AcctValue: '10401800123456', AcctText: '外幣綜合存款', Curr: 'USD', AvailBalInt: '100.5' }]);
const spPeriod = day(15).slice(0, 7);
const spCard = () => ({
  summary: spEnv([{ DataText1: '卡號', DataValue1: '4311-****-****-1111', DataText2: '本期應繳金額', DataValue2: '5,000', DataText3: '最低應繳金額', DataValue3: '500', DataText4: '繳款截止日', DataValue4: ymd(day(-10)) }]),
  bills: [spEnv([{ DataText1: '帳單年月', DataValue1: spPeriod.replace('-', '/'), DataText2: '本期應繳金額', DataValue2: '5,000', DataText3: '繳款截止日', DataValue3: ymd(day(-10)), DataText4: '結帳日', DataValue4: ymd(day(15)) }], { Last1Mon: spPeriod.replace('-', '') })],
  accountingInfo: { ResultCode: '00', Result: { BaseData: { STMTDATE: ymd(day(15), ''), DUEDATE: ymd(day(-10), '') }, BillAmounts: [{ CurrencyCode: 'TWD', CURRBAL: '5,000', DUEAMT: '500', TotalPaymentAmt: '2,000' }] } },
  latest: { ResultCode: '00', Result: { Items: [
    { AuthDate: ymd(day(5)), AuthTime: '12:30:00', AuthAmt: '400', Memo: '餐廳ABC', AuthResult: '核准', CardNo: '4311********1111', CardName: 'DAWHO現金回饋信用卡' },
    { AuthDate: ymd(day(1)), AuthTime: '08:00', AuthAmt: '99', Memo: '咖啡店', CardNo: '****2222' },
    { AuthDate: ymd(day(2)), AuthTime: '20:00', AuthAmt: '150', Memo: '退款 Uber', CardNo: '****1111' },
  ] } },
  outstanding: { ResultCode: '00', Result: { Detail: [
    { TXDATE: ymd(day(5)), DEDATE: ymd(day(4)), AMT: '400', MEMO: '餐廳', CurrencyCode: 'TWD', CardNoLast4: '1111' },
    { TXDATE: ymd(day(20)), DEDATE: ymd(day(19)), AMT: '1,200', MEMO: '全聯', CurrencyCode: 'TWD', CardNoLast4: '1111' },
    { TXDATE: ymd(day(18)), DEDATE: ymd(day(18)), AMT: '-3,000', MEMO: '自扣繳款', CurrencyCode: 'TWD', CardNoLast4: '1111' },
    { TXDATE: ymd(day(10)), DEDATE: ymd(day(9)), AMT: '-50', MEMO: '退貨', CurrencyCode: 'TWD', CardNoLast4: '2222' },
  ], SubTotal: [{ CurrencyCode: 'TWD', SubTotalAmt: '1,550' }] } },
});
const sinopacFixture = () => ({
  deposits: { accounts: spAccounts(), transactions: [{ AcctValue: '10401800123456', Curr: 'TWD', responses: [spTwdTx()] }, { AcctValue: '10401800123456', Curr: 'USD', responses: [spEmpty()] }] },
  creditCard: { hasValidCard: true, ...spCard() },
});

test('永豐資料解析：臺外幣存款、明細正負號與近三個月、信用卡帳單與負債、即時授權由已請款取代（同一個 id）', async () => {
  const { parseSinopac } = await lib('sinopac.mjs'), { buildFeed } = await lib('feed.mjs'), r = parseSinopac(sinopacFixture());
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.currency, a.balance, a.name]), [
    ['sinopac:dep:3456', 'bank', 'TWD', 12345, '永豐活期儲蓄存款 末四碼 3456'], ['sinopac:dep:3456:USD', 'bank', 'USD', 100.5, '永豐外幣綜合存款（USD） 末四碼 3456'],
    ['sinopac:card', 'card', 'TWD', -4550, '永豐信用卡（末四碼 1111、2222）'],
  ]);
  assert.deepEqual(r.accounts[2].bill, { period: spPeriod, amount: 5000, min: 500, due: day(-10), closing: day(15), paid: false });
  assert.deepEqual(r.tx.map(x => [x.acct, x.date, x.amount, x.currency, x.desc, x.status || '', x.time || '', x.card || '']), [
    ['sinopac:dep:3456', day(3), -1000, 'TWD', '跨行轉帳', '', '10:05', ''], ['sinopac:dep:3456', day(2), 30000, 'TWD', '薪資', '', '', ''],
    ['sinopac:card', day(5), -400, 'TWD', '餐廳', '', '12:30', '1111'], ['sinopac:card', day(20), -1200, 'TWD', '全聯', '', '', '1111'],
    ['sinopac:card', day(18), 3000, 'TWD', '自扣繳款', '', '', ''], ['sinopac:card', day(10), 50, 'TWD', '退貨', '', '', '2222'],
    ['sinopac:card', day(1), -99, 'TWD', '咖啡店', 'pending', '08:00', '2222'], ['sinopac:card', day(2), 150, 'TWD', '退款 Uber', 'pending', '20:00', '1111'],
  ]);
  assert.equal(r.tx[0].party, '轉給 ****90123');
  const feed = buildFeed(null, { source: 'sinopac', name: '永豐', result: r }).bank;
  for (const full of ['10401800123456', '0081234567890123']) assert.ok(!JSON.stringify(feed).includes(full), `不含完整號碼 ${full}`);
  // a pending authorisation keeps its id when the posted row replaces it; the posted row is not duplicated
  const idOf = res => buildFeed(null, { source: 'sinopac', name: '永豐', result: res }).bank.tx.find(x => x.date === day(5) && x.amount === -400).id;
  const pendingOnly = sinopacFixture(); pendingOnly.creditCard.outstanding.Result.Detail.shift();
  const p = parseSinopac(pendingOnly); assert.deepEqual(p.tx.filter(x => x.date === day(5) && x.amount === -400).map(x => [x.desc, x.status]), [['餐廳ABC', 'pending']]);
  assert.equal(idOf(p), idOf(r), '授權入帳後還是同一筆'); assert.equal(r.tx.filter(x => x.amount === -400).length, 1, '不重複');
  // the same statement fetched twice is one bill
  const dup = sinopacFixture(); dup.creditCard.bills.push(structuredClone(dup.creditCard.bills[0])); assert.deepEqual(parseSinopac(dup).accounts[2].bill, r.accounts[2].bill);
});

test('永豐信用卡：已繳清、溢繳、只有總覽與帳單、小計對不上、無信用卡、格式改變、無存款明細', async () => {
  const { parseSinopac } = await lib('sinopac.mjs'), card = f => parseSinopac(f).accounts.find(a => a.type === 'card');
  const paid = sinopacFixture(); paid.creditCard.accountingInfo.Result.BillAmounts[0].TotalPaymentAmt = '5,000';
  assert.deepEqual([card(paid).balance, card(paid).bill.paid], [-1550, true]);
  const credit = sinopacFixture(); Object.assign(credit.creditCard.accountingInfo.Result.BillAmounts[0], { CURRBAL: '-200', TotalPaymentAmt: '-' });
  assert.deepEqual([card(credit).balance, card(credit).bill.paid], [-1350, true], '溢繳是貸方餘額');
  const bare = sinopacFixture(); for (const k of ['accountingInfo', 'latest', 'outstanding']) delete bare.creditCard[k];
  assert.deepEqual([card(bare).balance, card(bare).bill.amount, card(bare).bill.paid, card(bare).name], [-5000, 5000, undefined, '永豐信用卡（末四碼 1111）'], '只有總覽與帳單：帳單金額');
  const mismatch = sinopacFixture(); mismatch.creditCard.outstanding.Result.SubTotal[0].SubTotalAmt = '9,999'; assert.equal(card(mismatch).balance, undefined, '小計對不上就不猜負債');
  const settled = sinopacFixture(); delete settled.creditCard.accountingInfo; settled.creditCard.summary[0].SubInfo[0].DataValue2 = '0'; settled.creditCard.bills[0][0].SubInfo[0].DataValue2 = '0';
  assert.deepEqual([card(settled).balance, card(settled).bill.paid], [-1550, true]);
  const none = sinopacFixture(); none.creditCard = { hasValidCard: false };
  const r = parseSinopac(none); assert.ok(!r.accounts.some(a => a.type === 'card') && !r.tx.some(t => t.acct === 'sinopac:card'), '沒有有效信用卡就沒有卡片帳戶');
  const broken = sinopacFixture(); broken.creditCard.latest = { ResultCode: '00', Result: {} }; assert.throws(() => parseSinopac(broken), e => e.name === 'BankError' && e.code === 'SINOPAC_FORMAT');
  const badAcct = sinopacFixture(); badAcct.deposits.accounts[0].SubInfo[0].Curr = 'XX'; assert.throws(() => parseSinopac(badAcct), e => e.code === 'SINOPAC_FORMAT');
  const quiet = sinopacFixture(); quiet.deposits.transactions[0].responses = [spEmpty()]; quiet.creditCard = { hasValidCard: false };
  assert.deepEqual([parseSinopac(quiet).accounts.length, parseSinopac(quiet).tx.length], [2, 0]);
  assert.deepEqual(parseSinopac({}), { accounts: [], tx: [] });
});

test('永豐 API 回應判斷：查無資料、失敗、登入逾時、無信用卡、SinoCard 錯誤、Cookie 篩選', async () => {
  const { readSinopacResponse: read, readSinoCardResponse: card, API, sinopacCookieHeader, normalizeSinopacCurrency } = await lib('sinopac.mjs');
  const json = o => ({ ok: true, status: 200, contentType: 'application/json; charset=utf-8', text: JSON.stringify(o) });
  assert.deepEqual(read(API.depositTx, json(spEmpty())), spEmpty(), '查無資料是空明細');
  assert.throws(() => read(API.depositAccounts, json(spEmpty())), e => e.name === 'BankError' && e.code === 'SINOPAC_API');
  assert.deepEqual(read(API.depositAccounts, json(spAccounts())), spAccounts());
  for (const r of [json([{ Header: 'TIMEOUT', Message: '', SubInfo: [] }]), json([{ Header: 'FAIL', Message: '您尚未登入', SubInfo: [] }]), { ok: true, status: 200, contentType: 'text/html', text: '<form id="m_login">' }]) {
    assert.throws(() => read(API.cardSummary, r), e => e.needUser && e.code === 'SINOPAC_SESSION');
  }
  assert.equal(read(API.cardSummary, json([{ Header: 'FAIL', Message: '您目前無有效信用卡', SubInfo: [] }])), undefined);
  assert.throws(() => read(API.depositAccounts, { ok: false, status: 503, contentType: '' }), e => e.transient === true);
  assert.throws(() => read(API.depositAccounts, { ok: false, status: 0, timedOut: true }), e => e.code === 'SINOPAC_BUSY');
  assert.throws(() => read(API.depositAccounts, { ok: true, status: 200, contentType: 'application/json', text: '{bad' }), e => e.code === 'SINOPAC_FORMAT');
  assert.throws(() => read(API.depositAccounts, json({ nothing: 1 })), e => e.code === 'SINOPAC_FORMAT');
  assert.deepEqual(card(API.cardLatest, json({ ResultCode: '00', Result: { Items: [] } })).Result, { Items: [] });
  assert.equal(card(API.cardLatest, json({ ResultCode: '99', ResultMessage: '查無有效信用卡' })), undefined);
  assert.throws(() => card(API.cardSso, json({ ResultCode: '99', ResultMessage: '系統錯誤' })), e => e.code === 'SINOPAC_SESSION');
  assert.throws(() => card(API.cardOutstanding, json({ ResultCode: '99', ResultMessage: '系統錯誤' })), e => e.name === 'BankError' && e.code === 'SINOPAC_API');
  assert.equal(sinopacCookieHeader([{ name: 'a', value: '1', domain: 'm.sinopac.com' }, { name: 'b', value: '2', domain: '.sinopac.com', expires: 1 }, { name: 'c', value: '3', domain: 'evil.com' }, { name: 'd', value: '4', domain: '.sinopac.com', expires: -1 }]), 'a=1; d=4');
  assert.deepEqual(['000', 'NTD', '840', '美元', 'JPY', 'xyz'].map(normalizeSinopacCurrency), ['TWD', 'TWD', 'USD', 'USD', 'JPY', 'TWD']);
});

test('永豐登入：先檢查設定、可見 Edge 視窗、只帶入帳密、等使用者手動登入、關窗後用 Cookie 讀取、onRaw 不含身分證與 Cookie', async () => {
  const { createSinopac } = await lib('sinopac.mjs');
  let launched = 0;
  for (const cfg of [{}, { userId: 'A123456789', account: 'u' }, { userId: ' ', account: 'u', password: 'p' }]) {
    await assert.rejects(createSinopac({ launch: async () => { launched++; } }).sync(cfg), e => e.needUser && e.code === 'SINOPAC_SETUP');
  }
  assert.equal(launched, 0, '設定不完整就不開瀏覽器');
  const cfg = { userId: 'a123456789', account: 'user1', password: 'pw1' };
  const broken = (connected, seen) => async (name, opts) => { seen.opts = [name, opts]; return { browser: { connected }, page: { goto: async () => { throw new Error('net::ERR'); } }, close: async () => { seen.closed = (seen.closed || 0) + 1; } }; };
  const s1 = {}, s2 = {}; let raw0;
  await assert.rejects(createSinopac({ launch: broken(true, s1), onRaw: d => { raw0 = d; } }).sync(cfg), e => e.name === 'BankError' && !e.needUser);
  assert.deepEqual([s1.closed, raw0], [1, undefined]); assert.equal(s1.opts[0], 'sinopac');
  assert.deepEqual([s1.opts[1].headless, s1.opts[1].viewport], [false, { width: 430, height: 860, isMobile: true }], '一定是看得見的手機版視窗'); assert.match(s1.opts[1].userAgent, /Android/);
  await assert.rejects(createSinopac({ launch: broken(false, s2) }).sync(cfg), e => e.needUser && e.code === 'LOGIN_CANCELLED'); assert.equal(s2.closed, 1);

  // the whole flow against a fake bank
  const events = [], filled = [], calls = []; let urlCalls = 0;
  const page = {
    goto: async url => events.push(`goto ${url}`), waitForSelector: async () => undefined, waitForFunction: async () => undefined,
    evaluate: async (fn, arg) => { if (arg) { filled.push(arg); return { userId: true, account: true, password: true, code: true }; } return false; },
    url: () => (++urlCalls < 3 ? 'https://m.sinopac.com/m/member/login/m_login.aspx' : 'https://m.sinopac.com/m/m_home.aspx'),
    cookies: async () => [{ name: 'ASP.NET_SessionId', value: 'sess123', domain: 'm.sinopac.com' }, { name: 'other', value: 'x', domain: 'evil.com' }],
  };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => events.push('close') });
  const res = (body, headers = [['content-type', 'application/json']]) => ({ ok: true, status: 200, headers: new Headers(headers), text: async () => JSON.stringify(body) });
  const fakeFetch = async (url, init) => {
    const u = new URL(url), body = String(init.body || ''); events.push('fetch'); calls.push({ path: u.pathname, query: u.search, cookie: init.headers.Cookie, body });
    const f = spCard();
    switch (u.pathname) {
      case '/ws/bank/bankbal/ws_bankbal.ashx': return res(spAccounts());
      case '/ws/bank/transdetail/ws_transdetailMerge.ashx': return res(new URLSearchParams(body).get('Curr') === 'TWD' ? spTwdTx() : spEmpty());
      case '/ws/card/cardqry/ws_cardsum.ashx': return res(f.summary);
      case '/ws/card/cardqry/ws_cardbilling_sp.ashx': return res(f.bills[0]);
      case '/m/SinoCard/api/security/sso': return res({ ResultCode: '00', Result: { ID: 'A123456789' } }, [['content-type', 'application/json'], ['set-cookie', 'SinoCardToken=t1; Path=/; HttpOnly']]);
      case '/m/SinoCard/api/security/auth': return res({ ResultCode: '00', Result: {} });
      case '/m/SinoCard/api/Accounting/LatestTx': return res({ ...f.latest, Result: { ...f.latest.Result, ID: 'A123456789' } });
      case '/m/SinoCard/api/Accounting/OutstandingDetail': return res(f.outstanding);
      case '/m/SinoCard/api/accounting/accountinginfo': return res(f.accountingInfo);
      default: throw new Error(`unexpected ${u.pathname}`);
    }
  };
  const logs = []; let raw;
  const r = await createSinopac({ launch, fetch: fakeFetch, loginPollMs: 1, log: l => logs.push(l), onRaw: d => { raw = d; } }).sync(cfg);
  assert.deepEqual(filled, [{ userId: 'A123456789', account: 'user1', password: 'pw1' }], '只帶入身分證字號、使用者代碼與密碼，不含驗證碼');
  assert.equal(events[0], 'goto https://m.sinopac.com/m/member/login/m_login.aspx'); assert.equal(events[1], 'close', '登入完成先關閉視窗才開始讀取');
  assert.ok(urlCalls >= 3, '一直等到離開登入頁');
  assert.ok(logs.includes('永豐銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（等待最多 3 分鐘）…'));
  assert.ok(calls.every(c => c.cookie.includes('ASP.NET_SessionId=sess123') && !c.cookie.includes('other=x')), '只帶永豐的 Cookie');
  assert.ok(calls.find(c => c.path.endsWith('/LatestTx')).cookie.includes('SinoCardToken=t1'), '記下 SinoCard 的 Cookie');
  assert.match(calls.find(c => c.path.endsWith('/LatestTx')).body, /"ID":"A123456789"/);
  const tx = calls.filter(c => c.path.endsWith('ws_transdetailMerge.ashx')).map(c => new URLSearchParams(c.body));
  assert.deepEqual(tx.map(b => [b.get('Curr'), b.get('EndDate')]), [['TWD', day(0).replace(/-/g, '')], ['USD', day(0).replace(/-/g, '')]]);
  assert.deepEqual(calls.filter(c => c.path.endsWith('ws_cardbilling_sp.ashx')).map(c => c.query), ['?TxDate=default&TxType=01']);
  assert.deepEqual(r.accounts.map(a => a.id), ['sinopac:dep:3456', 'sinopac:dep:3456:USD', 'sinopac:card']); assert.equal(r.tx.length, 8);
  const rawText = JSON.stringify(raw);
  assert.deepEqual(Object.keys(raw), ['deposits', 'creditCard']);
  for (const secret of ['A123456789', 'a123456789', 'sess123', 'SinoCardToken', 'pw1', 'user1']) assert.ok(!rawText.includes(secret), `原始資料不含 ${secret}`);
  // a session that the bank no longer accepts asks the user to log in again
  const expired = async () => res([{ Header: 'TIMEOUT', Message: '', SubInfo: [] }]); urlCalls = 5;
  await assert.rejects(createSinopac({ launch, fetch: expired, loginPollMs: 1 }).sync(cfg), e => e.needUser && e.code === 'SINOPAC_SESSION');
});

test('永豐原始碼：沒有任何自動解驗證碼程式、onRaw 在 parseSinopac 之前、只用 Node 內建模組與共用瀏覽器工具', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'sinopac.mjs'), 'utf8');
  assert.doesNotMatch(src, /recognizeCaptcha|captcha|tesseract|\bocr\b|gemma|screenshot|jpeg|imgCode|submitLogin|MMA_Login|\.type\(|\.click\(|\.press\(|keyboard/i, '不擷取、不辨識、不填寫驗證碼，也不替使用者按登入');
  assert.doesNotMatch(src, /from ['"](?!node:|\.\/)/, '沒有新的 npm 套件'); assert.match(src, /from '\.\/browser\.mjs'/); assert.match(src, /all-set-tw/);
  assert.match(src, /launch\('sinopac', \{ headless: false, viewport: VIEWPORT, userAgent: ANDROID_USER_AGENT \}\)/); assert.match(src, /waitForManualLogin\(browser/);
  assert.match(src, /\{ userId: cfg\.userId\.trim\(\)\.toUpperCase\(\), account: cfg\.account, password: cfg\.password \}/, '帶入頁面的只有這三個欄位');
  assert.match(src, /請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（等待最多 3 分鐘）…/);
  const at = src.indexOf('await onRaw?.(raw);'), parse = src.indexOf('return parseSinopac(raw, now, { full });'); assert.ok(at > 0 && parse > at, 'onRaw 在解析之前');
  const slice = src.slice(src.indexOf('raw = maskIdentity('), parse); assert.ok(!slice.includes('cfg') && !slice.includes('client.cookie'), 'onRaw 拿不到帳密與 Cookie');
});

test('永豐接上命令列：說明由 BANKS 產生並列出 sinopac、manual 銀行在 --auto 略過、狀態標示手動驗證碼、App 提示支援永豐', async () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }, cliPath = path.join(root, 'bank-agent', 'cli.mjs');
  const out = execFileSync(process.execPath, [cliPath], { env, encoding: 'utf8' });
  assert.match(out, /add esun \| ctbc \| ubot \| taishin \| sinopac/); assert.match(out, /永豐（sinopac）/); assert.match(out, /remove esun \| ctbc \| ubot \| taishin \| sinopac/);
  assert.match(out, /永豐銀行（sinopac）\S*需要手動輸入圖形驗證碼/); assert.match(out, /每天自動同步（--auto）會略過聯邦、台新、永豐/);
  const cli = fs.readFileSync(cliPath, 'utf8');
  assert.match(cli, /sinopac: \{ name: '永豐銀行', manual: true, fields: \[\['userId', '身分證字號'\], \['account', '使用者代碼'\], \['password', '網路密碼'\]\] \}/);
  assert.match(cli, /createSinopac\(\{ log, onRaw, full \}\)/); assert.match(cli, /from '\.\/lib\/sinopac\.mjs'/); assert.match(cli, /const IDS = Object\.keys\(BANKS\)/);
  assert.throws(() => execFileSync(process.execPath, [cliPath, 'remove', 'nope'], { env, encoding: 'utf8', stdio: 'pipe' }), e => /要指定 esun、ctbc、ubot、taishin、sinopac、fubon、cathay 或 dbs/.test(String(e.stdout) + String(e.stderr)));
  assert.match(fs.readFileSync(path.join(root, 'bank-agent', 'README.md'), 'utf8'), /永豐銀行[\s\S]*需要手動輸入驗證碼的銀行（聯邦、台新、永豐[\s\S]*略過聯邦、台新、永豐[\s\S]*lib\/sinopac\.mjs/);
  for (const f of ['bank-feed.js', 'app.bundle.js']) assert.match(fs.readFileSync(path.join(root, 'js', f), 'utf8'), /目前支援玉山銀行、中國信託、聯邦銀行、台新銀行、永豐銀行/);
  if (process.platform !== 'win32') return; // saved logins need Windows DPAPI
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { sinopac: { userId: 'A123456789', account: 'u', password: 'p' } } });
  for (const args of [['sync', '--auto'], ['sync', 'sinopac', '--auto']]) {
    const res = execFileSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' });
    assert.match(res, /永豐銀行：需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync sinopac）/);
    assert.doesNotMatch(res, /帳小簿雲端|開始同步/, '沒有登入銀行也沒有連雲端');
  }
  assert.match(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }), /永豐銀行（手動驗證碼，每天自動同步會略過）：已設定/);
});

// ---- 台北富邦銀行 (fubon): semi-automatic, the user types the picture code (and any OTP) in a visible Edge window ----
const rocDay = d => `${Number(d.slice(0, 4)) - 1911}/${d.slice(5, 7)}/${d.slice(8, 10)}`; // 115/11/27
const fbTable = (id, header, rows) => `<table${id ? ` id="${id}"` : ''}><tr>${header.map(h => `<th>${h}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`;
const FB_A1 = '00012345678901', FB_A2 = '00011112222333', FB_USD = '00098765432109';
const fbCombo = (acct, cur = 'TWD') => `012-00${acct}-${cur}-31`; // the menu uses 16 digits, the overview 14
const fbOverview = () => `<html><body><form id="form1" name="form1"><input type="hidden" name="owner" value="A123456789"/>${fbTable('form1:resultGrid_DataGridBody', ['帳號', '存款類別', '幣別', '即時餘額', '可用餘額', '功能'], [
  [FB_A1, '活期儲蓄存款', '臺幣', '12,345', '12,000', `<a onclick="go('CDSQU001')">交易明細查詢</a>`],
  [FB_A2, '活期存款', '新臺幣', '500', '500', '<a>交易明細查詢</a>'],
  [FB_USD, '外幣活期存款', '美金', '100.50', '100.50', ''],
  ['00055555555555', '定期存款', '臺幣', '500,000', '-', ''],
])}</form></body></html>`;
const FB_TX_HEAD = ['帳務日期', '交易時間', '摘要', '支出金額', '存入金額', '即時餘額', '附註'];
const fbTxPage = (value, start, end, rows, pageSize = 50) => `<html><body><form id="form1" name="form1"><input type="hidden" name="resultGrid:dataGridCurrentPageSize" value="${pageSize}"/>
<script>comboAccountItems[0] = new Array("x", "${value}"); setupComboBox("form1:comboAccount", "", "${value}");</script>
<input type="text" name="form1:startDate" id="form1:startDate" value="${start}"/><input type="text" name="form1:endDate" id="form1:endDate" value="${end}"/>
${fbTable('form1:resultGrid_DataGridBody', FB_TX_HEAD, rows)}</form></body></html>`;
const fbTxRows = () => [
  [ymd(day(3)), `${ymd(day(3))} 10:05:00`, '跨行轉帳', '1,000', '-', '11,345', '轉給 0081234567890123 更多'],
  [rocDay(day(2)), '', '薪資', '', '30,000', '41,345', ''],
  [ymd(day(200)), '', '太舊', '5', '', '1', ''],
  [ymd(day(1)), '', '兩欄都有', '5', '5', '1', ''],
];
const fbMonth = k => { const d = new Date(`${day(15)}T00:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - k); return d.toISOString().slice(0, 7); };
const fbStatus = ({ status = '未繳款', paid = '0', remaining = '5,000', autopay = '未約定', due = rocDay(day(-10)) } = {}) => `<html><body><form id="form1" name="form1">
${fbTable('', ['本期帳單結帳日', '應繳總金額', '最低應繳金額', '繳款截止日'], [[rocDay(day(15)), '5,000', '500', due]])}
${fbTable('', ['繳款狀態', '最近繳款日期', '已繳金額', '本期帳單剩餘應繳金額', '自動扣繳帳號'], [[status, '-', paid, remaining, autopay]])}
<table><tr><td>正卡人信用額度</td><td>100,000</td></tr><tr><td>正卡人可用額度</td><td>90,000</td></tr></table></form></body></html>`;
const FB_BILL_ROWS = {
  1: [['', '正卡 末４碼１１１１', '', '', '', ''], [rocDay(day(20)), '全聯', rocDay(day(19)), 'TWD', '', '1,200'], [rocDay(day(18)), '自動扣繳 繳款', rocDay(day(18)), 'TWD', '', '-3,000'],
    ['', '本期應繳總額', '', '', '', '5,000'], ['', '附卡 末4碼2222', '', '', '', ''], [ymd(day(25)), 'Netflix', '', 'USD', '15.99', '500']],
  2: [['', '正卡 末４碼１１１１', '', '', '', ''], [rocDay(day(50)), '加油站', '', 'TWD', '', '800'], [rocDay(day(200)), '太舊', '', 'TWD', '', '10']],
  3: [],
};
const fbBill = p => {
  const closing = p === '1' ? day(15) : `${fbMonth(Number(p) - 1)}-15`, amount = p === '1' ? '5,000' : '3,000';
  return `<html><body><form id="form1" name="form1"><input type="hidden" name="form1:period" value="${p}"/>
${fbTable('', ['帳單年月', '帳單結帳日', '繳款截止日', '信用額度'], [[`${Number(closing.slice(0, 4)) - 1911}/${closing.slice(5, 7)}`, rocDay(closing), p === '1' ? rocDay(day(-10)) : rocDay(closing), '100,000']])}
${fbTable('', ['前期應繳總額', '繳(退)金額', '本期調整金額', '本期新增', '本期應繳總額', '最低應繳金額'], [['3,000', '-3,000', '0', amount, amount, '500']])}
${FB_BILL_ROWS[p].length ? fbTable('', ['消費日期', '說明', '入帳日期', '幣別', '外幣金額', '臺幣金額'], FB_BILL_ROWS[p]) : ''}</form></body></html>`;
};
const fbUnbilled = () => `<html><body><form id="form1" name="form1"><table><tr><td>預計結帳日</td><td>${rocDay(day(-15))}</td></tr><tr><td>臺幣加總金額</td><td>1,549</td></tr></table>
${fbTable('', ['消費日期', '說明', '入帳日期', '消費卡號後四碼', '幣別', '外幣金額', '臺幣金額'], [[rocDay(day(1)), '咖啡店', '', '２２２２', 'TWD', '', '99'], [rocDay(day(2)), '退款 Uber', '', '1111', 'TWD', '', '-150'], [rocDay(day(4)), '餐廳', '', '1111', 'TWD', '', '1,600'], ['', '臺幣加總金額', '', '', '', '', '1,549']])}</form></body></html>`;
const fubonFixture = () => ({
  depositOverviewHtml: fbOverview(),
  depositTransactions: [{ accountNo: `00${FB_A1}`, currency: 'TWD', pages: [fbTxPage(fbCombo(FB_A1), '', '', fbTxRows()), fbTxPage(fbCombo(FB_A1), '', '', [...fbTxRows(), [ymd(day(4)), '', 'ATM 提款', '2,000', '', '9,345', '']])] }],
  card: { hasCreditCard: true, statusHtml: fbStatus(), billHtmls: ['1', '2', '3'].map(fbBill), unbilledHtml: fbUnbilled() },
});

test('台北富邦存款解析：臺外幣活存與餘額、略過定存、帳號去前置零、明細正負號／時間／附註、跨頁重疊去重與截斷、民國年與西元年', async () => {
  const { parseFubon, parseFubonDepositOverview, parseFubonDepositTransactionsPage, isFubonTransactionPageTruncated, parseFubonDate, parseFubonAmount } = await lib('fubon.mjs'), { buildFeed } = await lib('feed.mjs');
  const ov = parseFubonDepositOverview(fbOverview());
  assert.deepEqual(ov.accounts.map(a => [a.accountNo, a.typeName, a.currency, a.balance, a.availableBalance]), [[FB_A1, '活期儲蓄存款', 'TWD', 12345, 12000], [FB_A2, '活期存款', 'TWD', 500, 500], [FB_USD, '外幣活期存款', 'USD', 100.5, 100.5]]);
  assert.deepEqual(ov.skippedTypes, ['定期存款'], '定存略過');
  const r = parseFubon({ ...fubonFixture(), card: { hasCreditCard: false } });
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.currency, a.balance, a.name]), [
    ['fubon:dep:8901', 'bank', 'TWD', 12345, '台北富邦活期儲蓄存款 末四碼 8901'], ['fubon:dep:2333', 'bank', 'TWD', 500, '台北富邦活期存款 末四碼 2333'],
    ['fubon:dep:2109:USD', 'bank', 'USD', 100.5, '台北富邦外幣活期存款（USD） 末四碼 2109'],
  ]);
  assert.deepEqual(r.tx.map(t => [t.acct, t.date, t.time, t.amount, t.currency, t.desc, t.party || '']), [
    ['fubon:dep:8901', day(3), '10:05', -1000, 'TWD', '跨行轉帳', '轉給 ****90123'], ['fubon:dep:8901', day(2), '', 30000, 'TWD', '薪資', ''],
    ['fubon:dep:8901', day(4), '', -2000, 'TWD', 'ATM 提款', ''],
  ], '支出為負、存入為正；太舊與兩欄都有金額的列不收；重疊的頁面不重複');
  assert.ok(r.tx.every(t => /^fubon-dep:[0-9a-f]{16}:1$/.test(t.key)));
  const page = parseFubonDepositTransactionsPage(fbTxPage(fbCombo(FB_A1), '2026/09/01', '2026/11/30', fbTxRows(), 4));
  assert.deepEqual([page.rows.length, page.rejected.length, page.selectedAccount, page.startDate, page.endDate], [3, 1, fbCombo(FB_A1), '2026/09/01', '2026/11/30']);
  assert.equal(isFubonTransactionPageTruncated(page), true, '筆數達每頁上限：可能被截斷');
  assert.equal(isFubonTransactionPageTruncated(parseFubonDepositTransactionsPage(fbTxPage('v', '', '', fbTxRows()))), false);
  assert.deepEqual(parseFubonDepositTransactionsPage('<div>查無交易資料</div>').rows, []);
  assert.throws(() => parseFubonDepositTransactionsPage('<html>改版了</html>'), e => e.name === 'BankError' && e.code === 'FUBON_FORMAT');
  // two identical rows on one page are two transactions
  const twice = fubonFixture(); twice.depositTransactions[0].pages = [fbTxPage(fbCombo(FB_A1), '', '', [fbTxRows()[1], fbTxRows()[1]])];
  assert.deepEqual(parseFubon(twice).tx.filter(t => t.acct === 'fubon:dep:8901').map(t => t.key.slice(-2)), [':1', ':2']);
  assert.deepEqual(['115/09/26', '2026/09/26', '115.09.26', '民國115年9月26日', '2026/02/30', '1800/01/01', '-'].map(parseFubonDate), ['2026-09-26', '2026-09-26', '2026-09-26', '2026-09-26', undefined, undefined, undefined]);
  assert.deepEqual(['(1,234)', '1,234-', 'NT$1,234', '１，２３４', '12,34', '－', '1,234 元'].map(parseFubonAmount), [-1234, -1234, 1234, 1234, undefined, undefined, 1234]);
  const feed = buildFeed(null, { source: 'fubon', name: '台北富邦', result: r }).bank;
  for (const full of [FB_A1, '12345678901', '0081234567890123']) assert.ok(!JSON.stringify(feed).includes(full), `不含完整號碼 ${full}`);
  assert.throws(() => parseFubon({ depositOverviewHtml: '<html>改版了</html>' }), e => e.code === 'FUBON_FORMAT', '什麼都解析不出來就是格式錯誤');
  assert.deepEqual(parseFubon({}), { accounts: [], tx: [] });
});

test('台北富邦信用卡解析：額度與繳款狀態、近三期帳單與未出帳（正負號、全形末四碼）、負債餘額、無信用卡', async () => {
  const { parseFubon, parseFubonCardStatus, parseFubonBill, parseFubonUnbilled, deriveFubonPaymentState: state, fubonPaymentStateToIsPaid: isPaid } = await lib('fubon.mjs');
  const card = f => parseFubon(f).accounts.find(a => a.type === 'card');
  const st = parseFubonCardStatus(fbStatus());
  assert.deepEqual([st.hasCreditCard, st.creditLimit, st.availableCredit, st.statementClosingDate, st.statementAmount, st.minimumPayment, st.paymentDueDate, st.paymentStatus, st.paidAmount, st.remainingAmount, st.autopay],
    [true, 100000, 90000, day(15), 5000, 500, day(-10), '未繳款', 0, 5000, false]);
  assert.equal(parseFubonCardStatus(fbStatus({ autopay: '台北富邦012345****4321' })).autopay, true);
  const r = parseFubon(fubonFixture()), c = card(fubonFixture());
  assert.deepEqual([c.id, c.name, c.currency, c.balance], ['fubon:card', '台北富邦信用卡（末四碼 1111、2222）', 'TWD', -6549], '負債＝剩餘應繳＋未出帳');
  assert.deepEqual(c.bill, { period: day(15).slice(0, 7), amount: 5000, min: 500, due: day(-10), closing: day(15), paid: false });
  assert.deepEqual(r.tx.filter(t => t.acct === 'fubon:card').map(t => [t.date, t.amount, t.desc, t.card || '', t.status || '']), [
    [day(20), -1200, '全聯', '1111', ''], [day(18), 3000, '自動扣繳 繳款', '1111', ''], [day(25), -500, 'Netflix', '2222', ''], [day(50), -800, '加油站', '1111', ''],
    [day(1), -99, '咖啡店', '2222', 'pending'], [day(2), 150, '退款 Uber', '1111', 'pending'], [day(4), -1600, '餐廳', '1111', 'pending'],
  ], '消費為負、繳款與退款為正；已出帳在前、未出帳為 pending；太舊的不收');
  assert.ok(r.tx.filter(t => t.acct === 'fubon:card').every(t => /^fubon-card:\d{4}:\d{4}-\d{2}-\d{2}:-?\d+(?:\.\d+)?:\d+$/.test(t.key)));
  assert.equal(parseFubonBill(fbBill('2')).period, fbMonth(1)); assert.equal(parseFubonBill('<p>查無帳單</p>'), undefined);
  assert.deepEqual(parseFubonUnbilled(fbUnbilled()).transactions.map(t => t.cardLast4), ['2222', '1111', '1111'], '全形末四碼轉半形');
  assert.deepEqual(parseFubonUnbilled('<p>查無未出帳消費</p>'), { total: 0, transactions: [], rejected: [] });
  // payment states
  const base = { statementAmount: 5000, minimumPayment: 500, paymentDueDate: day(-10) };
  assert.deepEqual([
    state({ ...base, paymentStatus: '已繳款', remainingAmount: 0 }), state({ ...base, paymentStatus: '未繳款', paidAmount: 5000, remainingAmount: 5000 }),
    state({ ...base, paymentStatus: '未繳款', paidAmount: 0, remainingAmount: 5000, autopay: true }), state({ ...base, paymentDueDate: day(3), paymentStatus: '未繳款', paidAmount: 0, remainingAmount: 5000 }),
    state({ ...base, statementAmount: -200, paymentStatus: '溢繳' }), state({ ...base, statementAmount: 0, paymentStatus: '' }),
    state({ ...base, paymentStatus: '未繳款', paidAmount: 0, remainingAmount: 5000 }), state({ ...base, paymentStatus: '未繳款', paidAmount: 300, remainingAmount: 4700 }),
    state({ statementAmount: 5000 }),
  ], ['paid', 'payment_processing', 'autopay_pending', 'overdue', 'credit_balance', 'no_payment_needed', 'unpaid', 'below_minimum', 'unknown']);
  assert.deepEqual(['paid', 'payment_processing', 'credit_balance', 'no_payment_needed', 'autopay_pending', 'overdue', 'unknown'].map(isPaid), [true, true, true, true, false, false, undefined]);
  const paid = fubonFixture(); paid.card.statusHtml = fbStatus({ status: '已繳款', paid: '5,000', remaining: '0' });
  assert.deepEqual([card(paid).balance, card(paid).bill.paid], [-1549, true]);
  const auto = fubonFixture(); auto.card.statusHtml = fbStatus({ autopay: '台北富邦012345****4321' }); assert.equal(card(auto).bill.paid, false, '自動扣繳尚未扣款仍是待繳');
  const credit = fubonFixture(); credit.card.statusHtml = fbStatus({ status: '溢繳', remaining: '-2,000' }); credit.card.unbilledHtml = '<p>查無未出帳消費</p>';
  assert.equal(card(credit).balance, 2000, '溢繳為正數');
  const noUnbilled = fubonFixture(); delete noUnbilled.card.unbilledHtml; assert.equal(card(noUnbilled).balance, undefined, '少了未出帳就不猜負債');
  const badStatus = fubonFixture(); badStatus.card.statusHtml = '<html>改版了</html>';
  assert.deepEqual([card(badStatus).balance, card(badStatus).bill.paid, card(badStatus).bill.amount], [undefined, undefined, 5000], '繳款頁看不懂時只用帳單');
  // no credit card
  const noCardPage = '<html><body><div class="Reminder_message">您目前無信用卡資料</div></body></html>';
  assert.deepEqual(parseFubonCardStatus(noCardPage), { hasCreditCard: false });
  assert.throws(() => parseFubonCardStatus('<html>改版了</html>'), e => e.code === 'FUBON_FORMAT');
  for (const cardRaw of [{ hasCreditCard: false }, { hasCreditCard: true, statusHtml: noCardPage, billHtmls: [] }, { hasCreditCard: true, billHtmls: [] }]) {
    const f = fubonFixture(); f.card = cardRaw; const res = parseFubon(f);
    assert.ok(!res.accounts.some(a => a.type === 'card') && !res.tx.some(t => t.acct === 'fubon:card'), '沒有信用卡就沒有卡片帳戶');
  }
});

test('台北富邦期間工具與表單解析：近三個月、平分期間、六個月上限、帳號選單、帳單期別', async () => {
  const { fubonTransactionRange: range, splitFubonRange: split, exceedsFubonRangeLimit: exceeds, parseFubonTransactionAccounts, fubonBillPeriodIndex, maskIdentity } = await lib('fubon.mjs');
  assert.deepEqual(range(new Date('2026-05-30T20:00:00Z')), { start: '2026/02/28', end: '2026/05/31' }, '台灣時間、月底截到該月最後一天');
  assert.deepEqual(range(new Date('2026-11-30T17:00:00Z')), { start: '2026/09/01', end: '2026/12/01' });
  assert.deepEqual(split({ start: '2026/09/01', end: '2026/09/10' }), [{ start: '2026/09/01', end: '2026/09/05' }, { start: '2026/09/06', end: '2026/09/10' }]);
  assert.deepEqual(split({ start: '2026/09/01', end: '2026/09/02' }), [{ start: '2026/09/01', end: '2026/09/01' }, { start: '2026/09/02', end: '2026/09/02' }]);
  assert.equal(split({ start: '2026/09/01', end: '2026/09/01' }), undefined, '單日不能再分');
  assert.deepEqual([exceeds({ start: '2026/09/01', end: '2026/12/01' }), exceeds({ start: '2026/06/01', end: '2026/12/01' }), exceeds({ start: '2026/05/31', end: '2026/12/01' })], [false, false, true]);
  const html = `<script>var comboAccountItems = []; comboAccountItems[0] = new Array("a", "${fbCombo(FB_A1)}");</script>
<select id="form1:comboAccount" name="form1:comboAccount"><option value="${fbCombo(FB_USD, 'USD')}">美金</option><option value="${fbCombo(FB_A1)}">重複</option></select>`;
  assert.deepEqual(parseFubonTransactionAccounts(html, [fbCombo(FB_A2), 'bad-value', fbCombo(FB_A1)]).map(o => [o.value, o.accountNo, o.currency]), [
    [fbCombo(FB_A1), `00${FB_A1}`, 'TWD'], [fbCombo(FB_USD, 'USD'), `00${FB_USD}`, 'USD'], [fbCombo(FB_A2), `00${FB_A2}`, 'TWD'],
  ], 'script、select 與 extraValues 都讀，重複的只留一個');
  assert.deepEqual(parseFubonTransactionAccounts('<p>沒有選單</p>'), []);
  assert.deepEqual([fubonBillPeriodIndex('<input type="hidden" name="form1:period" value="2"/>'), fubonBillPeriodIndex('<p></p>')], ['2', undefined]);
  assert.deepEqual(maskIdentity({ a: ['x a123456789 y', 'B223456789'], b: { c: 'ZZ99887766' }, n: 5 }, ['zz99887766']), { a: ['x [身分證已遮罩] y', '[身分證已遮罩]'], b: { c: '[身分證已遮罩]' }, n: 5 });
});

// A fake web bank: frames whose in-page functions are answered by name.
function fubonBank({ PAGES, ORIGIN, HOME_PATH, CONTEXT_FRAME_PATH, LOGIN_URL }, { expire = false } = {}) {
  const events = [], filled = [], queries = [], navs = [];
  class Frame { constructor(n, u, parent) { Object.assign(this, { n, u, parent, html: '', stale: false }); } url() { return this.u; } name() { return this.n; } parentFrame() { return this.parent; } async evaluate(fn, ...args) { return handle(this, fn.name, args); } }
  const main = new Frame('', LOGIN_URL, null), context = new Frame('frame1', `${ORIGIN}${CONTEXT_FRAME_PATH}`, main), txn = new Frame('txnFrame', `${ORIGIN}${HOME_PATH}`, context);
  const byMenu = Object.fromEntries(Object.values(PAGES).map(p => [p.menuId, p.path]));
  const menuPage = values => `<html><body><form id="form1" name="form1"><script>${values.map((v, i) => `comboAccountItems[${i}] = new Array("a", "${v}");`).join(' ')}</script></form></body></html>`;
  const pages = { [PAGES.depositOverview.path]: fbOverview(), [PAGES.depositTransactions.path]: menuPage([fbCombo(FB_A1), fbCombo(FB_USD, 'USD')]), [PAGES.cardStatus.path]: fbStatus(), [PAGES.cardBills.path]: fbBill('1'), [PAGES.cardUnbilled.path]: fbUnbilled() };
  const rows = { [fbCombo(FB_A1)]: [[day(3), fbTxRows()[0]], [day(2), fbTxRows()[1]]], [fbCombo(FB_A2)]: [[day(10), [ymd(day(10)), '', '利息', '', '1', '501', '']]] };
  const go = (f, p, html) => { f.u = `${ORIGIN}${p}`; f.html = html; f.stale = false; };
  let firstA1 = true;
  function handle(f, name, args) {
    switch (name) {
      case 'pageMarkStale': f.stale = true; return undefined;
      case 'pageFrameState': return { ready: true, stale: f.stale, marker: true };
      case 'pageDenied': return '';
      case 'pageLoggedIn': return false;
      case 'pageReady': return true;
      case 'pageMenuHrefs': return f !== txn ? {} : Object.fromEntries(args[0].filter(w => w.menuId !== PAGES.cardUnbilled.menuId).map(w => [w.menuId, `${ORIGIN}/B2C/dispatcher?ParamValue=s1&menuId=${w.menuId}`]));
      case 'pageReplaceSrc': { navs.push(args[1]); const u = new URL(args[1]), p = u.pathname.endsWith('/dispatcher') ? byMenu[u.searchParams.get('menuId')] : u.pathname; go(txn, p, pages[p]); return true; }
      case 'pageHtml': return f.html;
      case 'pageTransactionAccounts': return { html: f.html, windowValues: [], liveOptionValues: [] };
      case 'pageApplyQuery': {
        const [value, start, end, full] = args; queries.push([value === fbCombo(FB_A1) ? 'A1' : 'A2', start, end, full]);
        const inRange = rows[value].filter(([d]) => d >= start.replace(/\//g, '-') && d <= end.replace(/\//g, '-')).map(([, r]) => r);
        const truncated = value === fbCombo(FB_A1) && firstA1; firstA1 = false; // the first full-period page of A1 is full: split
        go(f, PAGES.depositTransactions.path, fbTxPage(value, start, end, inRange, truncated ? inRange.length : 50)); return { ok: true, mode: full ? 'convenient90' : 'custom' };
      }
      case 'pageClickOverviewLink': events.push(`overview-link ${args[0]}`); go(f, PAGES.depositOverview.path, menuPage([fbCombo(FB_A2)])); return 'clicked';
      case 'pageChangePeriod': go(f, PAGES.cardBills.path, fbBill(args[0])); return true;
      case 'pageLogout': events.push('logout'); return 'official';
      default: throw new Error(`unexpected in-page function ${name}`);
    }
  }
  let polls = 0, loggedIn = false;
  const page = {
    goto: async url => { events.push(`goto ${url}`); }, waitForSelector: async () => undefined, waitForFunction: async fn => { events.push(`wait ${fn.name}`); },
    evaluate: async (fn, ...args) => {
      if (fn.name === 'pageRevealLogin') { events.push(`reveal ${args[0]}`); return true; }
      if (fn.name === 'pageFillLogin') { filled.push(args[0]); events.push('fill'); return true; }
      throw new Error(`unexpected page.evaluate ${fn.name}`);
    },
    frames: () => { if (!loggedIn && ++polls >= 3) { loggedIn = true; main.u = expire ? `${ORIGIN}/B2C/common/TimeoutError.faces` : `${ORIGIN}/B2C/common/Index.faces`; } return loggedIn ? [main, context, txn] : [main]; },
    mainFrame: () => main, url: () => main.u, on: ev => events.push(`on ${ev}`), off: ev => events.push(`off ${ev}`),
  };
  const launch = async (name, opts) => { events.push(`launch ${name}`); events.opts = opts; return { browser: { connected: true }, page, close: async () => events.push('close') }; };
  return { launch, events, filled, queries, navs };
}

test('台北富邦登入與同步流程（假瀏覽器）：先檢查設定、可見 Edge、展開登入框只帶入帳密、等手動登入、在頁框讀取存款與信用卡、登出並關閉視窗、onRaw 不含身分證與密碼', async () => {
  const fb = await lib('fubon.mjs'), { createFubon, readFubonLoggedIn, fubonTransactionRange, splitFubonRange, ORIGIN, PAGES, LOGIN_URL } = fb;
  let launched = 0;
  for (const cfg of [{}, { userId: 'A123456789', account: 'u' }, { userId: ' ', account: 'u', password: 'p' }]) {
    await assert.rejects(createFubon({ launch: async () => { launched++; } }).sync(cfg), e => e.needUser && e.code === 'FUBON_SETUP');
  }
  assert.equal(launched, 0, '設定不完整就不開瀏覽器');
  const cfg = { userId: 'a123456789', account: 'user1', password: 'pw1' };
  const broken = (connected, seen) => async (name, opts) => { seen.opts = [name, opts]; return { browser: { connected }, page: { goto: async () => { throw new Error('net::ERR'); } }, close: async () => { seen.closed = (seen.closed || 0) + 1; } }; };
  const s1 = {}, s2 = {}; let raw0;
  await assert.rejects(createFubon({ launch: broken(true, s1), onRaw: d => { raw0 = d; } }).sync(cfg), e => e.name === 'BankError' && !e.needUser);
  assert.deepEqual([s1.closed, raw0, s1.opts], [1, undefined, ['fubon', { headless: false, viewport: { width: 1280, height: 900 } }]], '一定是看得見的 Edge 視窗');
  await assert.rejects(createFubon({ launch: broken(false, s2) }).sync(cfg), e => e.needUser && e.code === 'LOGIN_CANCELLED'); assert.equal(s2.closed, 1);

  // the whole flow against a fake web bank
  const bank = fubonBank(fb), logs = []; let raw;
  const opts = { launch: bank.launch, loginPollMs: 1, pollMs: 1, markerGraceMs: 1, homeWaitMs: 50, logoutWaitMs: 1, log: l => logs.push(l) };
  const r = await createFubon({ ...opts, onRaw: d => { raw = d; bank.events.push('onRaw'); } }).sync(cfg);
  assert.deepEqual(bank.filled, [{ userId: 'A123456789', account: 'user1', password: 'pw1' }], '只帶入身分證字號、使用者代號與密碼，不含驗證碼');
  assert.deepEqual(bank.events.slice(0, 5), ['launch fubon', `goto ${LOGIN_URL}`, 'reveal CMF06', 'wait pageLoginReady', 'fill']);
  assert.deepEqual(bank.events.opts, { headless: false, viewport: { width: 1280, height: 900 } });
  assert.ok(logs.includes('台北富邦銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（若有雙重驗證或重複登入提示也請在視窗中完成，等待最多 3 分鐘）…'));
  const tail = bank.events.filter(e => /^(on|off|logout|close|onRaw)/.test(e)); assert.deepEqual(tail, ['on dialog', 'logout', 'off dialog', 'close', 'onRaw'], '先登出、再關閉視窗，最後才交出原始資料');
  assert.equal(bank.navs[0], `${ORIGIN}/B2C/dispatcher?ParamValue=s1&menuId=CDS0102`, '優先用選單連結');
  assert.ok(bank.navs.includes(`${ORIGIN}${PAGES.cardUnbilled.path}?menuId=CCC0203`), '找不到選單連結才直接開路徑');
  assert.ok(bank.events.includes('overview-link 11112222333'), '選單沒有的帳戶由存款總覽的交易明細連結進入');
  const range = fubonTransactionRange(new Date()), [h1, h2] = splitFubonRange(range);
  assert.deepEqual(bank.queries, [['A1', range.start, range.end, true], ['A1', h1.start, h1.end, false], ['A1', h2.start, h2.end, false], ['A2', range.start, range.end, true]], '完整期間先用近3個月，被截斷時平分重查');
  assert.deepEqual(r.accounts.map(a => a.id), ['fubon:dep:8901', 'fubon:dep:2333', 'fubon:dep:2109:USD', 'fubon:card']);
  assert.deepEqual(r.tx.filter(t => t.acct !== 'fubon:card').map(t => [t.acct, t.date, t.amount]), [['fubon:dep:8901', day(3), -1000], ['fubon:dep:8901', day(2), 30000], ['fubon:dep:2333', day(10), 1]]);
  assert.equal(r.tx.filter(t => t.acct === 'fubon:card').length, 7); assert.equal(r.accounts[3].balance, -6549);
  assert.deepEqual(Object.keys(raw), ['depositOverviewHtml', 'depositTransactions', 'card']);
  assert.deepEqual(raw.depositTransactions.map(e => [e.accountNo, e.currency, e.pages.length]), [[FB_A1, 'TWD', 2], [FB_A2, 'TWD', 1]]);
  assert.deepEqual([raw.card.hasCreditCard, raw.card.billHtmls.length, typeof raw.card.statusHtml, typeof raw.card.unbilledHtml], [true, 3, 'string', 'string']);
  const rawText = JSON.stringify(raw);
  for (const secret of ['A123456789', 'a123456789', 'pw1', 'user1', 'cookie']) assert.ok(!rawText.includes(secret), `原始資料不含 ${secret}`);
  assert.ok(rawText.includes('[身分證已遮罩]'));
  // readFubonLoggedIn: no ContextFrame → false; a child frame on the home page → true; else the ContextFrame decides
  const fr = (u, parent, answer) => ({ url: () => u, parentFrame: () => parent, evaluate: async () => answer });
  const top = fr(LOGIN_URL, null), ctx = fr(`${ORIGIN}/B2C/common/ContextFrame.faces?t=1`, top, true), ctxNo = fr(`${ORIGIN}/B2C/common/ContextFrame.faces`, top, false);
  const pg = frames => ({ frames: () => frames, mainFrame: () => top });
  assert.deepEqual([await readFubonLoggedIn(pg([top])), await readFubonLoggedIn(pg([top, ctxNo, fr(`${ORIGIN}${PAGES.cardBills.path}`, ctxNo)])), await readFubonLoggedIn(pg([top, ctx])), await readFubonLoggedIn(pg([top, ctxNo]))], [false, true, true, false]);
  // a session that ends after login: stops, still logs out and closes, no raw output
  const ended = fubonBank(fb, { expire: true }); let raw2;
  await assert.rejects(createFubon({ ...opts, launch: ended.launch, onRaw: d => { raw2 = d; } }).sync(cfg), e => e.needUser && e.code === 'FUBON_SESSION');
  assert.deepEqual([ended.events.includes('logout'), ended.events.at(-1), raw2], [true, 'close', undefined]);
});

test('台北富邦原始碼：沒有任何自動解驗證碼／OCR／截圖程式、不替使用者按登入、onRaw 在 parseFubon 之前、只用 Node 內建模組與共用工具', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'fubon.mjs'), 'utf8');
  assert.doesNotMatch(src, /recognizeCaptcha|recognizeValidCaptcha|captureCaptcha|refreshCaptcha|captchaImage|doReGenCode|tesseract|\bocr\b|gemma|screenshot|jpeg|submitLogin|requestTwoFactorOtp|submitTwoFactorOtp|inputOTP|\.type\(|\.press\(|keyboard|egress|node-forge|\bzod\b/i, '不擷取、不辨識、不填寫驗證碼或 OTP');
  assert.doesNotMatch(src, /doLogin\s*\(|doLogin\?\.\(/, '不呼叫銀行的登入函式'); assert.doesNotMatch(src, /userCaptcha['"]?\)?\.value\s*=|codeBox\.value/, '不填寫驗證碼欄位');
  assert.doesNotMatch(src, /from ['"](?!node:|\.\/)/, '沒有新的 npm 套件'); assert.match(src, /from '\.\/browser\.mjs'/); assert.match(src, /from '\.\/util\.mjs'/); assert.match(src, /from 'node:crypto'/); assert.match(src, /all-set-tw/);
  assert.match(src, /launch\('fubon', \{ headless: false, viewport: VIEWPORT \}\)/); assert.match(src, /const VIEWPORT = \{ width: 1280, height: 900 \}/);
  assert.match(src, /waitForManualLogin\(browser, \(\) => readFubonLoggedIn\(page\), \{ timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '台北富邦銀行' \}\)/);
  assert.match(src, /\{ userId: cfg\.userId\.trim\(\)\.toUpperCase\(\), account: cfg\.account, password: cfg\.password \}/, '帶入頁面的只有這三個欄位');
  assert.match(src, /請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（若有雙重驗證或重複登入提示也請在視窗中完成，等待最多 3 分鐘）…/);
  const at = src.indexOf('await onRaw?.(raw);'), parse = src.indexOf('return parseFubon(raw, now, { full });'); assert.ok(at > 0 && parse > at, 'onRaw 在解析之前');
  const slice = src.slice(src.indexOf('raw = maskIdentity('), src.indexOf('} catch (e) {', src.indexOf('raw = maskIdentity(')));
  assert.ok(!/cfg\.(?:password|account)|cookies\(/.test(slice), 'onRaw 拿不到密碼、使用者代號與 Cookie');
  assert.match(src, /finally \{[\s\S]*logoutFubon\(page[\s\S]*await close\(\);/, '一定登出並關閉視窗');
});

test('台北富邦接上命令列與 App：說明列出 fubon、--auto 略過、狀態標示手動驗證碼、App 提示支援台北富邦', async () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }, cliPath = path.join(root, 'bank-agent', 'cli.mjs');
  const out = execFileSync(process.execPath, [cliPath], { env, encoding: 'utf8' });
  assert.match(out, /add esun \| ctbc \| ubot \| taishin \| sinopac \| fubon/); assert.match(out, /台北富邦（fubon）/); assert.match(out, /sync \[esun\|ctbc\|ubot\|taishin\|sinopac\|fubon[|\]]/);
  assert.match(out, /台北富邦銀行（fubon）\S*需要手動輸入圖形驗證碼/); assert.match(out, /每天自動同步（--auto）會略過聯邦、台新、永豐、台北富邦/);
  const cli = fs.readFileSync(cliPath, 'utf8');
  assert.match(cli, /fubon: \{ name: '台北富邦銀行', manual: true, fields: \[\['userId', '身分證字號'\], \['account', '使用者代號'\], \['password', '使用者密碼'\]\] \}/);
  assert.match(cli, /bank === 'fubon' \? createFubon\(\{ log, onRaw, full \}\)/); assert.match(cli, /import \{ createFubon \} from '\.\/lib\/fubon\.mjs'/); assert.match(cli, /add esun\|ctbc\|ubot\|taishin\|sinopac\|fubon/);
  assert.match(fs.readFileSync(path.join(root, 'bank-agent', 'README.md'), 'utf8'), /台北富邦銀行[\s\S]*sync fubon[\s\S]*需要手動輸入驗證碼的銀行（聯邦、台新、永豐、台北富邦[\s\S]*略過聯邦、台新、永豐、台北富邦[\s\S]*lib\/fubon\.mjs/);
  for (const f of ['bank-feed.js', 'app.bundle.js']) assert.match(fs.readFileSync(path.join(root, 'js', f), 'utf8'), /目前支援玉山銀行、中國信託、聯邦銀行、台新銀行、永豐銀行、台北富邦銀行[、（][^）]*聯邦、台新、永豐[、與]台北富邦/);
  const { bundle } = require('./_bundle.js'), b = bundle({});
  assert.equal(b.run("bankAllWords().fubon.test('台北富邦銀行') && bankAllWords().fubon.test('北富銀')"), true);
  if (process.platform !== 'win32') return; // saved logins need Windows DPAPI
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { fubon: { userId: 'A123456789', account: 'u', password: 'p' } } });
  for (const args of [['sync', '--auto'], ['sync', 'fubon', '--auto']]) {
    const res = execFileSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' });
    assert.match(res, /台北富邦銀行：需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync fubon）/);
    assert.doesNotMatch(res, /帳小簿雲端|開始同步/, '沒有登入銀行也沒有連雲端');
  }
  assert.match(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }), /台北富邦銀行（手動驗證碼，每天自動同步會略過）：已設定/);
});

// ---- 國泰世華銀行 (cathay): semi-automatic, the user presses login (and finishes any e-mail / SMS check) in a visible Edge window ----
const CB_A1 = '012345678901', CB_A2 = '098765432109', CB_A3 = '001234560000', CB_FX = '0123450001234';
const cbDetails = () => [
  { txnDateTime: `${day(3)}T10:05:00`, accountDate: day(3), description: '跨行轉帳', expendAmt: 1000, incomeAmt: 0, memo: '轉給 0081234567890123' },
  { accountDate: day(2), description: '薪資', incomeAmt: 30000, expendAmt: 0 },
  { accountDate: day(2), description: '薪資', incomeAmt: 30000, expendAmt: 0 },
  { accountDate: day(200), description: '太舊', expendAmt: 5 },
  { accountDate: day(1), description: '零元', incomeAmt: 0, expendAmt: 0 },
  { txnDateTime: day(4), description: '', memo: 'ATM 提款', expendAmt: 2000.5 },
];
const cbTxResponse = (acct, details, status = details.length ? 'Success' : 'NoData') => ({ returnCode: '0000', content: { datas: [{ accountNumber: `0000${acct}`, queryStatus: status, details }] } });
const cbDomAccounts = () => [{ acctNo: CB_A1, accountTypeName: '活期儲蓄存款', balance: 12345, availableBalance: 12000, currency: 'TWD' }, { acctNo: CB_A2, accountTypeName: '國泰數位帳戶', balance: 500, currency: 'TWD' }, { acctNo: CB_A3, accountTypeName: '', balance: 0, currency: 'TWD' }];
const cbForeign = () => ({ returnCode: '0000', content: { isGetDemandAccountSuccess: true, demandAccounts: [{ account: CB_FX, details: [{ currencyCode: 'USD', balance: 100.5 }, { currencyCode: 'JPY', balance: '12000' }] }] } });
const cbOverviewText = ({ none = false } = {}) => `信用卡總覽\nCUBE卡 VISA\n卡片末四碼：1111\n永久信用額度 TWD 100,000\n剩餘可用額度 TWD 90,000\n${none ? '本期無需繳費' : '臺幣帳單 TWD 5,000'}\n繳款截止日 ${ymd(day(-10))}`;
const cbRecent = () => ({ recentBillDate: day(15), twBillInfo: { unPaidAmount: 3000, paidAmount: 2000, currency: 'TWD' }, foreignBillInfo: { unPaidAmount: 10, paidAmount: 0, currency: 'USD' } });
const cbBillInfo = () => ({ currencyBillInfoList: [{ currency: 'TWD', currencyDataType: 'TWD', currentMinPaymentAmount: 500 }, { currency: 'USD', currencyDataType: 'USD', currentMinPaymentAmount: 1 }] });
const cbLatest = (payBillStatus = 'UnPay') => ({ dueDate: day(-10), twdBillDetail: { payBillStatus } });
const cbAllBills = () => [{ billDate: day(15), twdAmount: 5000, billStatus: 'X' }, { billDate: `${fbMonth(1)}-15`, twdAmount: 3000 }, { billDate: `${fbMonth(2)}-15`.replace(/-/g, ''), twdAmount: 0 }];
const cbMonthDetails = () => [{ billDate: day(15), twdAmount: 5000, sections: [
  { detailType: 'LastBillAmount', tradeData: [{ consumeDate: day(40), transDesc: '上期應繳金額', amount: 3000 }] },
  { detailType: 'Consume', tradeData: [
    { consumeDate: day(20), transDesc: '全聯', amount: 1200 }, { consumeDate: day(18), transDesc: '自動扣繳 繳款', amount: -3000 }, { consumeDate: day(17), transDesc: '退款 Uber', amount: -150 },
    { consumeDate: day(20), transDesc: '全聯', amount: 1200 }, { consumeDate: day(200), transDesc: '太舊', amount: 10 }, { consumeDate: day(16), transDesc: '零元', amount: 0 },
  ] },
] }, { billDate: `${fbMonth(1)}-15`, twdAmount: 3000, sections: null }];
const cathayFixture = () => ({
  deposits: { accounts: cbDomAccounts(), transactions: [{ acctNo: CB_A1, response: cbTxResponse(CB_A1, cbDetails()) }, { acctNo: CB_A2, response: cbTxResponse(CB_A2, []) }] },
  foreignDeposits: cbForeign(),
  card: { hasCreditCard: true, overviewText: cbOverviewText(), latestBill: cbLatest(), recentBillInfo: cbRecent(), billInfo: cbBillInfo(), allBills: cbAllBills(), monthDetails: cbMonthDetails() },
});
const cbFilter = (acct, start, end) => ({ content: { queryFilters: [{ accountNumber: acct, startDate: start, endDate: end }] } });

test('國泰世華存款解析：臺幣活存帳戶、外幣活存（單一帳號多幣別）、明細正負號／時間／附註／近三個月／同日同額同摘要序號、查詢與回應檢查', async () => {
  const { parseCathay, assertCathayDepositQuery, parseCathayDepositTransactions, parseCathayForeignDeposits } = await lib('cathay.mjs'), { buildFeed } = await lib('feed.mjs');
  const r = parseCathay({ ...cathayFixture(), card: { hasCreditCard: false } });
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.currency, a.balance, a.name]), [
    ['cathay:dep:8901', 'bank', 'TWD', 12345, '國泰活期儲蓄存款 末四碼 8901'], ['cathay:dep:2109', 'bank', 'TWD', 500, '國泰數位帳戶 末四碼 2109'], ['cathay:dep:0000', 'bank', 'TWD', 0, '國泰臺幣活存 末四碼 0000'],
    ['cathay:dep:1234:USD', 'bank', 'USD', 100.5, '國泰外幣活存（USD） 末四碼 1234'], ['cathay:dep:1234:JPY', 'bank', 'JPY', 12000, '國泰外幣活存（JPY） 末四碼 1234'],
  ]);
  assert.deepEqual(r.tx.map(t => [t.acct, t.date, t.time, t.amount, t.currency, t.desc, t.party || '']), [
    ['cathay:dep:8901', day(3), '10:05', -1000, 'TWD', '跨行轉帳', '轉給 ****90123'], ['cathay:dep:8901', day(2), '', 30000, 'TWD', '薪資', ''],
    ['cathay:dep:8901', day(2), '', 30000, 'TWD', '薪資', ''], ['cathay:dep:8901', day(4), '', -2000.5, 'TWD', 'ATM 提款', ''],
  ], '太舊與零元略過，支出為負、存入為正');
  assert.ok(r.tx.every(t => /^cathay-dep:[0-9a-f]{16}:[12]$/.test(t.key)));
  assert.deepEqual(r.tx.filter(t => t.desc === '薪資').map(t => t.key.slice(-2)), [':1', ':2'], '同日同額同摘要以序號區分');
  assert.equal(new Set(r.tx.map(t => t.key)).size, r.tx.length);
  assert.deepEqual(parseCathay({ ...cathayFixture(), card: { hasCreditCard: false } }).tx.map(t => t.key), r.tx.map(t => t.key), '每次同步 key 都一樣');
  assert.ok(!JSON.stringify(buildFeed(null, { source: 'cathay', name: '國泰世華', result: r }).bank).includes('0081234567890123'), '雲端只留末四碼');
  // foreign deposits
  assert.deepEqual(parseCathayForeignDeposits(cbForeign()), [{ account: CB_FX, currencyCode: 'USD', balance: 100.5 }, { account: CB_FX, currencyCode: 'JPY', balance: 12000 }]);
  assert.deepEqual(parseCathayForeignDeposits({ returnCode: '0000', content: { isGetDemandAccountSuccess: true, demandAccounts: null } }), []);
  assert.throws(() => parseCathayForeignDeposits({ returnCode: '0000', content: { isGetDemandAccountSuccess: false } }), /外幣活存查詢失敗/);
  assert.throws(() => parseCathayForeignDeposits({ returnCode: '9999', content: {} }), /外幣活存回應格式無法辨識/);
  assert.throws(() => parseCathayForeignDeposits({ returnCode: '0000', content: { isGetDemandAccountSuccess: true, demandAccounts: [{ account: CB_FX, details: [{ currencyCode: 'usd', balance: 1 }] }] } }), /格式無法辨識/);
  // the request the page sent: our account (leading zeros allowed) and exactly 90 days
  assertCathayDepositQuery(cbFilter(`00${CB_A1}`, '2026-09-01', '2026-11-29'), CB_A1, 90);
  assertCathayDepositQuery(cbFilter(CB_A1, '2026-10-31', '2026-11-29'), CB_A1, 30);
  assert.throws(() => assertCathayDepositQuery(cbFilter(`00${CB_A1}`, '2026-09-01', '2026-11-29'), CB_A2, 90), /帳號或期間不符/, '帳號不符');
  assert.throws(() => assertCathayDepositQuery(cbFilter(`1${CB_A1}`, '2026-09-01', '2026-11-29'), CB_A1, 90), /帳號或期間不符/, '前面不是 0 也不算');
  assert.throws(() => assertCathayDepositQuery(cbFilter(CB_A1, '2026-10-31', '2026-11-29'), CB_A1, 90), /帳號或期間不符/, '期間不符');
  assert.throws(() => assertCathayDepositQuery({ content: { queryFilters: [] } }, CB_A1, 90), /查詢格式無法辨識/);
  // the response: code, account, Fail, NoData with rows
  assert.equal(parseCathayDepositTransactions(cbTxResponse(CB_A1, cbDetails()), CB_A1).length, 6);
  assert.deepEqual(parseCathayDepositTransactions(cbTxResponse(CB_A1, []), CB_A1), []);
  assert.throws(() => parseCathayDepositTransactions(cbTxResponse(CB_A1, cbDetails()), CB_A2), /回應帳號不符/);
  assert.throws(() => parseCathayDepositTransactions(cbTxResponse(CB_A1, [], 'Fail'), CB_A1), /查詢失敗/);
  assert.throws(() => parseCathayDepositTransactions(cbTxResponse(CB_A1, cbDetails(), 'NoData'), CB_A1), /狀態與明細不符/);
  assert.throws(() => parseCathayDepositTransactions({ ...cbTxResponse(CB_A1, []), returnCode: '9999' }, CB_A1), /回應格式無法辨識/);
  // a broken response only drops its own part; nothing usable at all is an error
  const bad = cathayFixture(); bad.deposits.transactions[0].response = cbTxResponse(CB_A1, [], 'Fail'); bad.foreignDeposits = { returnCode: '9' };
  const rb = parseCathay({ ...bad, card: { hasCreditCard: false } });
  assert.deepEqual([rb.accounts.length, rb.tx.length], [3, 0]);
  assert.throws(() => parseCathay({ foreignDeposits: { returnCode: '9' } }), e => e.name === 'BankError');
});

test('國泰世華信用卡解析：卡片狀態、總覽（末四碼／額度／應繳／無需繳費）、本期與歷史帳單合併、明細正負號、略過上期結轉、無信用卡', async () => {
  const cb = await lib('cathay.mjs'), { parseCathay, parseCathayCardStatus, parseCathayCardOverview, parseCathayCurrentBills, parseCathayHistoryBills, mergeCathayCurrentBills, isCathayNoCardPage } = cb;
  assert.equal(parseCathayCardStatus({ returnCode: '0000', content: { cardStatus: 'Valid' } }), 'Valid');
  assert.equal(parseCathayCardStatus({ returnCode: '0000', content: { cardStatus: 'Invalid' } }), 'Invalid');
  assert.equal(parseCathayCardStatus({ returnCode: 'E00702' }), 'Invalid', '702 結尾視為沒有信用卡');
  for (const v of [{ returnCode: '0000', content: { cardStatus: 'Weird' } }, { returnCode: '9999' }, null, 'x']) assert.throws(() => parseCathayCardStatus(v), /信用卡狀態回應無法辨識/);
  const ov = parseCathayCardOverview(cbOverviewText());
  assert.deepEqual([ov.cardDetected, ov.last4, ov.creditLimit, ov.availableCredit, ov.unpaidAmount, ov.paymentDueDate, ov.noPaymentNeeded], [true, '1111', 100000, 90000, 5000, day(-10), false]);
  assert.equal(parseCathayCardOverview('應繳金額 TWD 1,234\n卡片末四碼: 2222').unpaidAmount, 1234, '舊版「應繳金額」優先');
  const none = parseCathayCardOverview(cbOverviewText({ none: true })); assert.deepEqual([none.unpaidAmount, none.noPaymentNeeded], [0, true]);
  assert.equal(parseCathayCardOverview('信用卡總覽').cardDetected, false);
  // current bills (unwrapped or in the API envelope), history and merge
  const cur = parseCathayCurrentBills(cbRecent(), cbBillInfo(), cbLatest());
  assert.deepEqual(cur.map(b => [b.currency, b.period, b.closingDate, b.statementAmount, b.minimumPayment, b.paidAmount, b.isPaid, b.dueDate]), [
    ['TWD', day(15).slice(0, 7), day(15), 5000, 500, 2000, false, day(-10)], ['USD', day(15).slice(0, 7), day(15), 10, 1, 0, false, undefined],
  ]);
  assert.deepEqual(parseCathayCurrentBills({ success: true, returnCode: '0000', content: cbRecent() }, { success: true, returnCode: '0000', content: cbBillInfo() }, { success: true, returnCode: '0000', content: cbLatest() }), cur);
  assert.deepEqual(parseCathayCurrentBills({ success: false, returnCode: '9999', content: cbRecent() }, cbBillInfo(), cbLatest()), [], '失敗的回應不採用');
  const payed = parseCathayCurrentBills({ ...cbRecent(), twBillInfo: { unPaidAmount: 0, paidAmount: 5000 } }, cbBillInfo(), cbLatest('Payed'));
  assert.equal(payed[0].isPaid, true, '已繳清');
  const hist = parseCathayHistoryBills([...cbAllBills(), { billDate: day(-20), twdAmount: null }, { billDate: 'bad' }], day(15));
  assert.deepEqual(hist.map(b => [b.period, b.statementAmount]), [[day(15).slice(0, 7), 5000], [fbMonth(1), 3000], [fbMonth(2), 0]], '還沒出帳的期別與壞日期略過');
  const merged = mergeCathayCurrentBills(hist, cur);
  assert.deepEqual(merged.map(b => [b.currency, b.period, b.statementAmount, b.minimumPayment, b.isPaid]), [
    ['TWD', day(15).slice(0, 7), 5000, 500, false], ['TWD', fbMonth(1), 3000, undefined, undefined], ['TWD', fbMonth(2), 0, undefined, undefined], ['USD', day(15).slice(0, 7), 10, 1, false],
  ]);
  assert.equal(mergeCathayCurrentBills(hist, [{ ...cur[0], statementAmount: undefined }])[0].statementAmount, 5000, '本期沒有金額時保留歷史金額');
  // the card account and its rows
  const r = parseCathay(cathayFixture()), card = r.accounts.find(a => a.type === 'card');
  assert.deepEqual([card.id, card.name, card.currency, card.balance], ['cathay:card', '國泰信用卡（末四碼 1111）', 'TWD', -3000], '負債＝本期未繳');
  assert.deepEqual(card.bill, { period: day(15).slice(0, 7), amount: 5000, min: 500, due: day(-10), closing: day(15), paid: false });
  assert.deepEqual(r.tx.filter(t => t.acct === 'cathay:card').map(t => [t.date, t.time, t.amount, t.currency, t.desc]), [
    [day(20), '', -1200, 'TWD', '全聯'], [day(18), '', 3000, 'TWD', '自動扣繳 繳款'], [day(17), '', 150, 'TWD', '退款 Uber'], [day(20), '', -1200, 'TWD', '全聯'],
  ], '消費為負、繳款與退款為正；略過上期結轉、太舊與零元');
  assert.deepEqual(r.tx.filter(t => t.desc === '全聯').map(t => t.key.slice(-2)), [':1', ':2']);
  assert.ok(r.tx.filter(t => t.acct === 'cathay:card').every(t => /^cathay-card:[0-9a-f]{16}:\d+$/.test(t.key)));
  // only the overview (bill APIs unavailable): balance from the overview, no bill
  const onlyOv = parseCathay({ card: { hasCreditCard: true, overviewText: cbOverviewText() } }).accounts[0];
  assert.deepEqual([onlyOv.balance, onlyOv.bill], [-5000, undefined]);
  // nothing to pay
  const free = parseCathay({ card: { hasCreditCard: true, overviewText: cbOverviewText({ none: true }), allBills: [{ billDate: day(15), twdAmount: 0 }] } }).accounts[0];
  assert.deepEqual([free.balance, free.bill.paid, free.bill.amount, free.bill.due], [0, true, 0, day(-10)]);
  // no credit card
  for (const c of [{ hasCreditCard: false }, { hasCreditCard: true, overviewText: '信用卡總覽\n立即辦卡' }, { hasCreditCard: true }]) {
    const res = parseCathay({ ...cathayFixture(), card: c });
    assert.ok(!res.accounts.some(a => a.type === 'card') && !res.tx.some(t => t.acct === 'cathay:card'), '沒有信用卡就沒有卡片帳戶');
  }
  assert.deepEqual([isCathayNoCardPage('信用卡總覽\n您目前無有效信用卡'), isCathayNoCardPage('信用卡總覽\n立即線上辦卡'), isCathayNoCardPage('系統忙碌中')], [true, true, false]);
});

test('國泰世華網址與工具：已登入網址判斷、身分證與長串數字遮罩、近三個月起始日', async () => {
  const { isCathayAuthenticatedUrl: authed, maskIdentity, maskCathayText, cathayCutoff } = await lib('cathay.mjs');
  for (const u of ['https://www.cathaybk.com.tw/MyBank/', 'https://www.cathaybk.com.tw/MyBank/Login', 'https://www.cathaybk.com.tw/OnlineBankingX', 'https://www.cathaybk.com.tw/', 'about:blank', 'not a url', '', undefined]) assert.equal(authed(u), false, String(u));
  for (const u of ['https://www.cathaybk.com.tw/OnlineBanking', 'https://www.cathaybk.com.tw/OnlineBanking/', 'https://www.cathaybk.com.tw/onlinebanking/AcctInq/B0101_DepInq?x=1', 'https://www.cathaybk.com.tw/MyBank/Quicklinks/Home', 'https://www.cathaybk.com.tw/mybank/quicklinks/home/']) assert.equal(authed(u), true, u);
  assert.deepEqual(maskIdentity({ a: ['x a123456789 y', 'B223456789'], b: { c: 'ZZ99887766' }, n: 5, z: null }, ['zz99887766', ' ']), { a: ['x [身分證已遮罩] y', '[身分證已遮罩]'], b: { c: '[身分證已遮罩]' }, n: 5, z: null });
  assert.equal(maskCathayText('轉給 0081234567890123  謝謝'), '轉給 ****0123 謝謝');
  assert.equal(maskCathayText('A123456789 卡號 4563-1234-1234-1111'), '********** 卡號 ****1111');
  assert.equal(maskCathayText('7-11 門市 123'), '7-11 門市 123', '短數字不動');
  assert.equal(maskCathayText(undefined), '');
  assert.equal(cathayCutoff(new Date('2026-05-31T04:00:00Z')), '2026-02-28', '月底對齊');
  assert.equal(cathayCutoff(new Date('2026-11-29T20:00:00Z')), '2026-08-30', '以臺北日期計算');
});

// A fake Cathay web bank: in-page functions answered by name, bank API calls as request / response events.
function cathayBank(cb, { expire = false, neverLogin = false } = {}) {
  const { ORIGIN, LOGIN_URL, FOREIGN_DEPOSIT_OVERVIEW_URL, CREDIT_CARD_OVERVIEW_URL, LOGOUT_URL, API } = cb;
  const events = [], filled = [], queries = [], listeners = {};
  const emit = (ev, x) => (listeners[ev] || []).slice().forEach(f => f(x));
  const post = (api, body, data, { respond = true } = {}) => {
    const req = { method: () => 'POST', url: () => `${ORIGIN}/OnlineBankingApi/Acct/Api/${api}`, postData: () => JSON.stringify(body) };
    emit('request', req); emit('requestfinished', req); if (respond) emit('response', { request: () => req, status: () => 200, json: async () => data });
  };
  const period = days => { const end = day(0), start = new Date(Date.parse(`${end}T00:00:00Z`) - (days - 1) * 864e5).toISOString().slice(0, 10); return [start, end]; };
  const txFor = { [CB_A1]: cbDetails(), [CB_A2]: [{ accountDate: day(10), description: '利息', incomeAmt: 1 }] };
  const depQuery = (acct, days) => { queries.push([acct, days]); const [s, e] = period(days); post(API.depositTx, cbFilter(`0000${acct}`, s, e), cbTxResponse(acct, days === 90 ? txFor[acct] : [])); };
  let url = 'about:blank', reads = 0, selected;
  const page = {
    goto: async u => {
      events.push(`goto ${u}`);
      if (expire && u === CREDIT_CARD_OVERVIEW_URL) { url = LOGOUT_URL; return; }
      url = u;
      if (u === FOREIGN_DEPOSIT_OVERVIEW_URL) post(API.foreignOverview, {}, cbForeign());
      if (u === CREDIT_CARD_OVERVIEW_URL) { post(API.cardStatus, {}, { returnCode: '0000', content: { cardStatus: 'Valid' } }); post(API.cardLatestBill, {}, { success: true, returnCode: '0000', content: { ...cbLatest(), cardNo: '4563123412341111' } }); }
    },
    url: () => { if (url === LOGIN_URL && !neverLogin && ++reads >= 3) url = `${ORIGIN}/MyBank/Quicklinks/Home`; return url; },
    waitForSelector: async sel => { events.push(`waitFor ${sel}`); }, waitForFunction: async fn => { events.push(`wait ${fn.name}`); },
    focus: async sel => { events.push(`focus ${sel}`); }, keyboard: { press: async k => { events.push(`press ${k}`); } },
    on: (ev, f) => { (listeners[ev] ||= []).push(f); }, off: (ev, f) => { listeners[ev] = (listeners[ev] || []).filter(x => x !== f); },
    evaluate: async (fn, ...args) => {
      switch (fn.name) {
        case 'pageFillLogin': filled.push(args[0]); events.push('fill'); return true;
        case 'pageScrapeDomAccounts': return { accounts: cbDomAccounts().slice(0, 2), unparsedCount: 0 };
        case 'pageClickAccountButton': events.push(`open ${args[0]}`); selected = args[0]; depQuery(selected, 30); return true;
        case 'pageMarkCombobox': return true;
        case 'pageDismissDetailDialog': return null;
        case 'pageSelectOption': events.push(`select ${args[0]} ${args[1]}`); if (args[0] === 'account') selected = args[1]; else post(API.depositTx, {}, null, { respond: false }); return true;
        case 'pageClickQueryButton': depQuery(selected, 90); return true;
        case 'pageBodyText': return `${cbOverviewText()}\n持卡人 A123456789`;
        case 'pageReadCardBills': events.push('card api'); return { recentBillInfo: cbRecent(), billInfo: cbBillInfo(), allBills: cbAllBills(), monthDetails: cbMonthDetails() };
        default: throw new Error(`unexpected page.evaluate ${fn.name}`);
      }
    },
  };
  const launch = async (name, opts) => { events.push(`launch ${name}`); events.opts = opts; return { browser: { connected: true }, page, close: async () => events.push('close') }; };
  return { launch, page, events, filled, queries };
}

test('國泰世華登入與同步流程（假瀏覽器）：先檢查設定、可見 Edge、只帶入帳密不按登入、等手動登入、讀取臺外幣存款與信用卡、官方登出並關閉視窗、onRaw 在解析前且不含身分證／密碼／JWT', async () => {
  const cb = await lib('cathay.mjs'), { createCathay, LOGIN_URL, DEPOSIT_OVERVIEW_URL, FOREIGN_DEPOSIT_OVERVIEW_URL, CREDIT_CARD_OVERVIEW_URL, CREDIT_CARD_BILL_URL, LOGOUT_URL } = cb;
  let launched = 0;
  for (const cfg of [{}, { userId: 'A123456789', account: 'u' }, { userId: ' ', account: 'u', password: 'p' }]) {
    await assert.rejects(createCathay({ launch: async () => { launched++; } }).sync(cfg), e => e.needUser && e.code === 'CATHAY_SETUP');
  }
  assert.equal(launched, 0, '設定不完整就不開瀏覽器');
  const cfg = { userId: 'a123456789', account: 'user1', password: 'pw1' };
  const broken = (connected, seen) => async (name, opts) => { seen.opts = [name, opts]; return { browser: { connected }, page: { goto: async () => { throw new Error('net::ERR'); } }, close: async () => { seen.closed = (seen.closed || 0) + 1; } }; };
  const s1 = {}, s2 = {}; let raw0;
  await assert.rejects(createCathay({ launch: broken(true, s1), onRaw: d => { raw0 = d; } }).sync(cfg), e => e.name === 'BankError' && !e.needUser);
  assert.deepEqual([s1.closed, raw0, s1.opts], [1, undefined, ['cathay', { headless: false, viewport: { width: 1280, height: 800 } }]], '一定是看得見的 Edge 視窗');
  await assert.rejects(createCathay({ launch: broken(false, s2) }).sync(cfg), e => e.needUser && e.code === 'LOGIN_CANCELLED'); assert.equal(s2.closed, 1);
  const quick = { loginPollMs: 1, pollMs: 1, settleQuietMs: 1, optionalTimeoutMs: 20, billSettleMs: 1 };
  // nobody logs in: times out, never logs out (not logged in), closes the window
  const idle = cathayBank(cb, { neverLogin: true });
  await assert.rejects(createCathay({ ...quick, launch: idle.launch, loginTimeoutMs: 30 }).sync(cfg), e => e.needUser && e.code === 'LOGIN_TIMEOUT');
  assert.deepEqual([idle.events.includes(`goto ${LOGOUT_URL}`), idle.events.at(-1)], [false, 'close']);

  // the whole flow against a fake web bank
  const bank = cathayBank(cb), logs = []; let raw;
  const r = await createCathay({ ...quick, launch: bank.launch, log: l => logs.push(l), onRaw: d => { raw = d; bank.events.push('onRaw'); } }).sync(cfg);
  assert.ok(!('click' in bank.page) && !('type' in bank.page), '假瀏覽器沒有 click／type：程式不替使用者按任何按鈕或打字');
  assert.deepEqual(bank.filled, [{ userId: 'A123456789', account: 'user1', password: 'pw1' }], '只帶入身分證字號、使用者代號與網銀密碼');
  assert.deepEqual(bank.events.slice(0, 6), ['launch cathay', `goto ${LOGIN_URL}`, 'waitFor #CustID', 'waitFor #UserIdKeyin', 'waitFor #PasswordKeyin', 'fill']);
  assert.deepEqual(bank.events.opts, { headless: false, viewport: { width: 1280, height: 800 } });
  assert.ok(logs.includes('國泰世華銀行：請在剛開啟的 Edge 視窗中確認帳密並按登入（若有 Email／簡訊驗證或系統提示也請在視窗中完成，等待最多 3 分鐘）…'));
  const gotos = bank.events.filter(e => e.startsWith('goto ')).map(e => e.slice(5));
  assert.deepEqual(gotos, [LOGIN_URL, DEPOSIT_OVERVIEW_URL, FOREIGN_DEPOSIT_OVERVIEW_URL, CREDIT_CARD_OVERVIEW_URL, CREDIT_CARD_BILL_URL, LOGOUT_URL], '依序讀取存款、外幣、信用卡，最後到官方登出頁');
  assert.deepEqual(bank.queries, [[CB_A1, 30], [CB_A1, 90], [CB_A2, 90]], '第一個帳戶先接住預設 30 天查詢，每個帳戶都查近 90 天');
  assert.deepEqual(bank.events.filter(e => e.startsWith('select ')), ['select period 近 90 天', `select account ${CB_A2}`, 'select period 近 90 天'], '後續帳戶留在明細頁用選單切換');
  assert.deepEqual(bank.events.filter(e => e.startsWith('open ')), [`open ${CB_A1}`]);
  const tail = bank.events.slice(bank.events.indexOf(`goto ${LOGOUT_URL}`)); assert.deepEqual(tail, [`goto ${LOGOUT_URL}`, 'close', 'onRaw'], '先登出、再關閉視窗，最後才交出原始資料');
  assert.deepEqual(r.accounts.map(a => a.id), ['cathay:dep:8901', 'cathay:dep:2109', 'cathay:dep:1234:USD', 'cathay:dep:1234:JPY', 'cathay:card']);
  assert.deepEqual(r.tx.filter(t => t.acct !== 'cathay:card').map(t => [t.acct, t.date, t.amount]), [
    ['cathay:dep:8901', day(3), -1000], ['cathay:dep:8901', day(2), 30000], ['cathay:dep:8901', day(2), 30000], ['cathay:dep:8901', day(4), -2000.5], ['cathay:dep:2109', day(10), 1],
  ]);
  assert.equal(r.tx.filter(t => t.acct === 'cathay:card').length, 4); assert.equal(r.accounts[4].balance, -3000);
  assert.deepEqual(Object.keys(raw), ['deposits', 'foreignDeposits', 'card']);
  assert.deepEqual(raw.deposits.transactions.map(e => e.acctNo), [CB_A1, CB_A2]);
  assert.deepEqual([raw.card.hasCreditCard, raw.card.allBills.length, raw.card.monthDetails.length, raw.card.latestBill], [true, 3, 2, cbLatest()]);
  const rawText = JSON.stringify(raw);
  for (const secret of ['A123456789', 'a123456789', 'pw1', 'user1', 'cookie', 'JwtToken', 'Bearer', 'customerId', '4563123412341111']) assert.ok(!rawText.includes(secret), `原始資料不含 ${secret}`);
  assert.ok(rawText.includes('[身分證已遮罩]'));
  // logged out by the bank in the middle: stops at once, still tries the logout page, closes, no raw output
  const ended = cathayBank(cb, { expire: true }); let raw2;
  await assert.rejects(createCathay({ ...quick, launch: ended.launch, onRaw: d => { raw2 = d; } }).sync(cfg), e => e.needUser && e.code === 'CATHAY_SESSION');
  assert.deepEqual([ended.events.includes(`goto ${LOGOUT_URL}`), ended.events.at(-1), raw2, ended.events.includes('card api')], [true, 'close', undefined, false]);
});

test('國泰世華原始碼：沒有自動解驗證碼／OCR、不呼叫 NormalDataCheck、不按登入鈕、不送 OTP 或信任裝置、onRaw 在 parseCathay 之前、只用 Node 內建模組與共用工具', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'cathay.mjs'), 'utf8');
  assert.doesNotMatch(src, /captcha|tesseract|\bocr\b|gemma|screenshot|jpeg|recognize/i, '不擷取、不辨識驗證碼');
  assert.doesNotMatch(src, /NormalDataCheck|js-login|submitCathayLoginForm|loginCathay\b/, '不呼叫銀行的登入函式、不按登入鈕');
  assert.doesNotMatch(src, /sendCathayOtp|submitCathayOtp|completeCathayTrustedDeviceSetup|restoreCathayTrustedState|captureCathayTrustedState|dismissCathaySystemMessage|dismissInterstitial|js-otp|DeviceId|TRUSTED_DEVICE|setCookie|\.cookies\(|\.type\(|\bzod\b|scrapeLoans|LoanInq/, '不送 OTP、不設信任裝置、不讀 Cookie、不含貸款');
  assert.deepEqual(src.match(/\.click\(\s*['"`][^;]*;/g), ['.click(`[data-cathay-combobox-control="${kind}"]`);'], '唯一的 page.click：ArrowDown 打不開帳號／期間選單時的備援');
  const ck = src.indexOf('page.click('); assert.ok(ck > src.indexOf('async function chooseCathayComboboxOption') && ck < src.indexOf('async function scrapeDeposits'));
  assert.equal(src.match(/keyboard\.press/g)?.length, 1); const kb = src.indexOf('keyboard.press');
  assert.ok(kb > src.indexOf('async function chooseCathayComboboxOption') && kb < src.indexOf('async function scrapeDeposits'), '鍵盤只用來展開帳號／期間選單');
  assert.doesNotMatch(src, /from ['"](?!node:|\.\/)/, '沒有新的 npm 套件'); assert.match(src, /from '\.\/browser\.mjs'/); assert.match(src, /from '\.\/util\.mjs'/); assert.match(src, /from 'node:crypto'/); assert.match(src, /all-set-tw/);
  assert.match(src, /launch\('cathay', \{ headless: false, viewport: VIEWPORT \}\)/); assert.match(src, /const VIEWPORT = \{ width: 1280, height: 800 \}/);
  assert.match(src, /waitForManualLogin\(browser, \(\) => isCathayAuthenticatedUrl\(page\.url\(\)\), \{ timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '國泰世華銀行' \}\)/);
  assert.match(src, /\{ userId: cfg\.userId\.trim\(\)\.toUpperCase\(\), account: cfg\.account, password: cfg\.password \}/, '帶入頁面的只有這三個欄位');
  assert.match(src, /請在剛開啟的 Edge 視窗中確認帳密並按登入（若有 Email／簡訊驗證或系統提示也請在視窗中完成，等待最多 3 分鐘）…/);
  const fill = src.slice(src.indexOf('function pageFillLogin'), src.indexOf('function pageHasAccountButtons'));
  assert.doesNotMatch(fill, /click|submit|keydown|keypress|Enter/i, '帶入帳密時不送出表單');
  const bills = src.slice(src.indexOf('async function pageReadCardBills'), src.indexOf('// ---- steps after login'));
  assert.match(bills, /return \{ recentBillInfo, billInfo, allBills, monthDetails \};/, 'JWT 與 customerId 不離開瀏覽器');
  const at = src.indexOf('await onRaw?.(raw);'), parse = src.indexOf('return parseCathay(raw, now, { full });'); assert.ok(at > 0 && parse > at, 'onRaw 在解析之前');
  const slice = src.slice(src.indexOf('raw = maskIdentity('), src.indexOf('} catch (e) {', src.indexOf('raw = maskIdentity(')));
  assert.ok(!/cfg\.(?:password|account)|cookies\(/.test(slice), 'onRaw 拿不到密碼、使用者代號與 Cookie');
  assert.match(src, /finally \{[\s\S]*logoutCathay\(page[\s\S]*await close\(\);/, '一定登出並關閉視窗');
  assert.match(src, /LOGOUT_URL = `\$\{ORIGIN\}\/OnlineBanking\/Logout\/Index`/);
});

test('國泰世華接上命令列與 App：說明列出 cathay、--auto 略過、狀態標示手動驗證碼、App 提示支援國泰世華', async () => {
  const env = { ...process.env, ZXB_BANK_DIR: tmp }, cliPath = path.join(root, 'bank-agent', 'cli.mjs');
  const out = execFileSync(process.execPath, [cliPath], { env, encoding: 'utf8' });
  assert.match(out, /add esun \| ctbc \| ubot \| taishin \| sinopac \| fubon \| cathay \| dbs/); assert.match(out, /國泰世華（cathay）/); assert.match(out, /sync \[esun\|ctbc\|ubot\|taishin\|sinopac\|fubon\|cathay\|dbs\]/);
  assert.match(out, /國泰世華銀行（cathay）需要手動輸入圖形驗證碼或確認登入/); assert.match(out, /每天自動同步（--auto）會略過聯邦、台新、永豐、台北富邦、國泰世華/);
  const cli = fs.readFileSync(cliPath, 'utf8');
  assert.match(cli, /cathay: \{ name: '國泰世華銀行', manual: true, fields: \[\['userId', '身分證字號'\], \['account', '使用者代號'\], \['password', '網銀密碼'\]\] \}/);
  assert.match(cli, /bank === 'cathay' \? createCathay\(\{ log, onRaw, full \}\)/); assert.match(cli, /import \{ createCathay \} from '\.\/lib\/cathay\.mjs'/); assert.match(cli, /add esun\|ctbc\|ubot\|taishin\|sinopac\|fubon\|cathay\|dbs/);
  assert.throws(() => execFileSync(process.execPath, [cliPath, 'remove', 'nope'], { env, encoding: 'utf8', stdio: 'pipe' }), e => /、cathay 或 dbs（[^）]*星展）/.test(String(e.stdout) + String(e.stderr)));
  assert.match(fs.readFileSync(path.join(root, 'bank-agent', 'README.md'), 'utf8'), /國泰世華銀行[\s\S]*sync cathay[\s\S]*需要手動輸入驗證碼的銀行（聯邦、台新、永豐、台北富邦、國泰世華）[\s\S]*外幣活存只讀餘額、不含明細[\s\S]*略過聯邦、台新、永豐、台北富邦與國泰世華[\s\S]*lib\/cathay\.mjs/);
  for (const f of ['bank-feed.js', 'app.bundle.js']) assert.match(fs.readFileSync(path.join(root, 'js', f), 'utf8'), /目前支援玉山銀行、中國信託、聯邦銀行、台新銀行、永豐銀行、台北富邦銀行、國泰世華銀行、星展銀行（聯邦、台新、永豐、台北富邦[、與]國泰世華需在電腦上手動完成登入驗證/);
  const { bundle } = require('./_bundle.js'), b = bundle({});
  assert.equal(b.run("bankAllWords().cathay.test('國泰世華銀行') && bankAllWords().cathay.test('CUBE 卡') && !bankAllWords().cathay.test('台北富邦')"), true);
  if (process.platform !== 'win32') return; // saved logins need Windows DPAPI
  const s = await lib('secure-store.mjs'); await s.saveSecrets({ banks: { cathay: { userId: 'A123456789', account: 'u', password: 'p' } } });
  for (const args of [['sync', '--auto'], ['sync', 'cathay', '--auto']]) {
    const res = execFileSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' });
    assert.match(res, /國泰世華銀行：需要手動輸入圖形驗證碼，已略過排程自動同步（請手動執行 node cli\.mjs sync cathay）/);
    assert.doesNotMatch(res, /帳小簿雲端|開始同步/, '沒有登入銀行也沒有連雲端');
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'sync.lock')), '鎖檔已清掉');
  assert.match(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }), /國泰世華銀行（手動驗證碼，每天自動同步會略過）：已設定/);
});
test('星展銀行：parseDbs 解析存款／外幣／信用卡／明細與去識別遮罩，cli 僅需帳號密碼', async () => {
  const { parseDbs, maskDbsIdentity, isDbsAuthenticatedUrl } = await lib('dbs.mjs');
  assert.equal(isDbsAuthenticatedUrl('https://internet-banking.dbs.com.tw/digitw/overview'), true);
  assert.equal(isDbsAuthenticatedUrl('https://internet-banking.dbs.com.tw/digitw/login'), false);
  const masked = maskDbsIdentity({ id: 'A123456789', acct: '0001234567890', dueDate: '2026-11-23' });
  assert.equal(masked.id, '[身分證已遮罩]'); assert.equal(masked.acct, '****7890'); assert.equal(masked.dueDate, '2026-11-23');
  const d1 = day(2);
  const r = parseDbs({
    assets: { casa: { accounts: [{ accountId: '******86666', displayAccountNumber: '****6666', globalAccountId: 'g1', schemeName: '臺幣數位存款', availableBalance: { currency: 'TWD', balance: '6211' } }, { accountId: '******01466', displayAccountNumber: '****1466', globalAccountId: 'g2', schemeName: '外幣數位存款', availableBalance: { currency: 'USD', balance: '120.5' } }, { accountId: '******66388', masterAccountFlag: 'Y', schemeName: '外幣數位存款', availableBalance: { balance: '0' } }] } },
    liabilities: { creditCard: { cards: [{ cardNumber: '************1501', cardExpiryDate: '112030', isDisplayImg: true }, { cardNumber: '************4364', cardExpiryDate: '062023', isDisplayImg: false }], paymentDetails: { amount: 2034, dueDate: '2026-11-23', minimumAmount: 1419, alreadyPaid: -2034, currency: 'TWD' } } },
    depositTx: [{ acctId: 'dbs:dep:86666:TWD', currency: 'TWD', records: [{ transactionDate: d1, transactionTime: '10:30:00', transactionAmount: 500, creditDebitIndicator: 'DBIT', transactionDescription: '跨行轉帳', customerEnrichedDescription: '轉入 0081234567890' }] }],
    cardTx: [{ acctId: 'dbs:card', card: '1501', records: [{ transactionDate: d1, transactionAmount: 199, merchantName: '星巴克' }], pending: true }],
  });
  assert.deepEqual(r.accounts.map(a => [a.id, a.type, a.currency, a.balance]), [['dbs:dep:86666:TWD', 'bank', 'TWD', 6211], ['dbs:dep:1466:USD', 'bank', 'USD', 120.5], ['dbs:card', 'card', 'TWD', 0]]);
  assert.equal(r.accounts[2].name, '星展信用卡（末四碼 1501）');
  assert.deepEqual(r.accounts[2].bill, { period: '2026-11', amount: 2034, min: 1419, due: '2026-11-23', paid: true });
  assert.deepEqual(r.tx.map(t => [t.acct, t.amount, t.desc, t.status || '']), [['dbs:dep:86666:TWD', -500, '跨行轉帳', ''], ['dbs:card', -199, '星巴克', 'pending']]);
  const cli = fs.readFileSync(path.join(root, 'bank-agent', 'cli.mjs'), 'utf8');
  assert.match(cli, /dbs: \{ name: '星展銀行', fields: \[\['account', '使用者名稱'\], \['password', '網銀密碼'\]\] \}/);
  assert.match(cli, /DBS_LOGIN/);
});
test('環境變數模式：支援 ZXB_* 讀取銀行帳密且 ZXB_NO_STORE 不寫檔', async () => {
  const s = await lib('secure-store.mjs');
  const prev = { ...process.env };
  try {
    process.env.ZXB_NO_STORE = '1';
    process.env.ZXB_DBS_ACCOUNT = 'dbsUser';
    process.env.ZXB_DBS_PASSWORD = 'dbsPass';
    process.env.ZXB_ESUN_USERID = 'a123456789';
    process.env.ZXB_ESUN_ACCOUNT = 'esunUser';
    process.env.ZXB_ESUN_PASSWORD = 'esunPass';
    const loaded = await s.loadSecrets();
    assert.deepEqual(loaded.banks.dbs, { account: 'dbsUser', password: 'dbsPass' });
    assert.deepEqual(loaded.banks.esun, { userId: 'A123456789', account: 'esunUser', password: 'esunPass' });
    await s.saveSecrets(loaded); // no-op when ZXB_NO_STORE=1
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
});
test('一鍵匯出獨立版 bank-agent：不需 js/sync-config.js 也能讀到 Supabase 設定與 workflow', async () => {
  const { exportBankAgent } = await import('../tools/export-bank-agent.js');
  const out = path.join(tmp, 'standalone-agent');
  exportBankAgent(out);
  assert.equal(fs.existsSync(path.join(out, 'cli.mjs')), true);
  assert.equal(fs.existsSync(path.join(out, 'sync-config.json')), true);
  assert.equal(fs.existsSync(path.join(out, '.gitignore')), true);
  const wf = fs.readFileSync(path.join(out, '.github', 'workflows', 'baozhang-sync.yml'), 'utf8');
  assert.doesNotMatch(wf, /working-directory:\s*bank-agent/);
  // readSyncConfig inside the exported folder reads sync-config.json without js/sync-config.js
  const { pathToFileURL } = await import('node:url');
  const { readSyncConfig } = await import(pathToFileURL(path.join(out, 'lib', 'supa.mjs')).href);
  const cfg = readSyncConfig(out);
  assert.match(cfg.url, /^https:\/\/[a-z0-9-]+\.supabase\.co$/);
  assert.ok(cfg.key.length > 10);
});
test('Worker 版：玉山、星展改用注入的 launch 開瀏覽器，失敗時一樣關閉；Worker 啟用 Queues、不打包 puppeteer-core、不排程', async () => {
  const { createEsun } = await lib('esun.mjs'), { createDbs } = await lib('dbs.mjs');
  const fake = calls => async (name, opts) => {
    const page = { on() {}, goto: async () => { throw new Error('offline'); }, evaluate: async () => undefined, url: () => '' };
    calls.push({ name, opts }); return { browser: {}, page, close: async () => { calls.push('closed'); } };
  };
  const esunCalls = [];
  await assert.rejects(createEsun({ launch: fake(esunCalls) }).sync({ userId: 'a123456789', account: 'u', password: 'p' }), e => e.name === 'BankError');
  assert.equal(esunCalls[0].name, 'esun'); assert.equal(esunCalls[0].opts.viewport.isMobile, true); assert.match(esunCalls[0].opts.userAgent, /iPhone/); assert.equal(esunCalls.at(-1), 'closed');
  const dbsCalls = [];
  await assert.rejects(createDbs({ launch: fake(dbsCalls) }).sync({ account: 'u', password: 'p' }), /offline/);
  assert.equal(dbsCalls[0].name, 'dbs'); assert.equal(dbsCalls.at(-1), 'closed');
  const esunSrc = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'esun.mjs'), 'utf8');
  assert.doesNotMatch(esunSrc, /from 'node:fs'|from 'node:path'|import\('puppeteer-core'\)/, '玉山不再自己開本機 Edge');
  const w = path.join(root, 'bank-agent', 'worker'), cfg = fs.readFileSync(path.join(w, 'wrangler.jsonc'), 'utf8'), idx = fs.readFileSync(path.join(w, 'src', 'index.mjs'), 'utf8');
  assert.match(cfg, /"workers_dev": true/); assert.match(cfg, /"crons": \[\]/); assert.match(cfg, /"binding": "SYNC_QUEUE"/); assert.match(cfg, /"max_batch_size": 1/); assert.match(cfg, /"max_concurrency": 1/); assert.match(cfg, /"max_retries": 0/);
  assert.match(cfg, /"browser":\s*\{\s*"binding":\s*"BROWSER"\s*\}/); assert.match(cfg, /"puppeteer-core":\s*"\.\/src\/no-local-browser\.mjs"/);
  assert.doesNotMatch(cfg, /"ai":\s*\{/, '不再使用 Workers AI 辨識驗證碼');
  assert.match(cfg, /"ZXB_BANKS": ""/); assert.doesNotMatch(cfg, /PASSWORD|ZXB_EMAIL"\s*:/, '帳密不寫在設定檔');
  assert.match(idx, /launch: browserRunLauncher\(env\)/); assert.match(idx, /buildFeed\(prev, \{ source: bank/); assert.match(idx, /LOGIN_REJECTED = new Set\(\['ESUN_LOGIN', 'ESUN_FORM', 'DBS_LOGIN', 'CTBC_LOGIN_FAILED'\]\)/); assert.match(idx, /onDevice: async d =>/, '中信的裝置代碼存在 KV'); assert.match(idx, /approve \? \{ interact: approver\(env, bank\) \} : \{\}/, '只有手動核准時才等待使用者');
  assert.match(idx, /if \(!\(await authorized\(request, env, verifyJwt\)\)\)/);
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); assert.match(gi, /^\/bank-agent\/worker\/\.dev\.vars$/m); assert.match(gi, /^\/bank-agent\/worker\/\.wrangler\/$/m);
});
test('Worker 自動登入：只有明確的「驗證碼錯誤」才重送，帳密或鎖定訊息一律停止；五家未實測銀行不在排程', async () => {
  const { isWrongCaptcha, recognizeCaptcha, LOGIN_SPECS } = await lib('../worker/src/auto-login.mjs');
  for (const m of ['圖形驗證碼輸入錯誤', '驗證碼有誤，請重新輸入', '您輸入錯誤的驗證碼']) assert.equal(isWrongCaptcha(m), true, m);
  for (const m of ['使用者密碼錯誤', '驗證碼或密碼錯誤', '身分證字號或驗證碼不符', '驗證碼錯誤次數過多，帳號已鎖定', '請輸入驗證碼', '簡訊驗證碼已寄出', '']) assert.equal(isWrongCaptcha(m), false, m);
  const ai = answer => ({ run: async () => ({ response: answer }) });
  assert.equal(await recognizeCaptcha(ai(' 12 34 56 '), new Uint8Array([1]), LOGIN_SPECS.sinopac), '123456');
  assert.equal(await recognizeCaptcha(ai('驗證碼是 123456'), new Uint8Array([1]), LOGIN_SPECS.sinopac), null);
  const w = path.join(root, 'bank-agent', 'worker'), cfg = fs.readFileSync(path.join(w, 'wrangler.jsonc'), 'utf8');
  assert.doesNotMatch(/"ZXB_BANKS": "([^"]*)"/.exec(cfg)[1], /sinopac|taishin|fubon|ubot|cathay/);
});
test('存款說明留末五碼，識別碼仍以末四碼計算；舊的四碼明細換了識別碼也不會重複', async () => {
  const { parseTaishin } = await lib('taishin.mjs'), { parseUbot } = await lib('ubot.mjs'), { buildFeed } = await lib('feed.mjs');
  const f = taishinFixture(), long = JSON.parse(JSON.stringify(f).replaceAll('跨行轉帳', '跨行轉帳 0081234567890123')), t = parseTaishin(long).tx[0];
  assert.equal(t.desc, '跨行轉帳 ****90123'); assert.ok(t.key.endsWith(':跨行轉帳 ****0123:1'), t.key);
  const ub = JSON.parse(JSON.stringify(ubDeposits()).replaceAll('跨行轉帳', '跨行轉帳 0081234567890123')), u = parseUbot(ub, new Date()).tx.find(x => x.amount === -500);
  assert.equal(u.desc, '跨行轉帳 ****90123'); assert.match(u.key, /^ubot-dep:[0-9a-f]{16}:1$/);
  const row = (key, party) => ({ key, acct: 'x:dep:1', date: day(3), time: '10:05', amount: -500, currency: 'TWD', desc: '跨行轉帳', party });
  const feed = (prev, tx) => buildFeed(prev, { source: 'x', name: 'x', result: { accounts: [], tx } });
  const old = feed(null, [row('a', '轉給 …0123')]); assert.deepEqual(feed(old, [row('b', '轉給 0081234567890123')]).bank.tx.map(x => x.party), ['轉給 …90123']);
  const star = feed(null, [row('a', '轉給 ****0123')]); assert.deepEqual(feed(star, [row('b', '轉給 ****90123')]).bank.tx.length, 1);
  assert.equal(feed(star, [row('b', '轉給 ****90124')]).bank.tx.length, 2, '不同帳號是兩筆');
});
test('玉山備註的對方帳號由末四碼補成末五碼；尾碼不符或沒有完整帳號就維持原樣，識別碼不變', async () => {
  const { parseEsun } = await lib('esun.mjs'), { buildFeed } = await lib('feed.mjs');
  const one = (passbookRemark, oppositeAccount) => parseEsun({ hasCard: false, tw: [{ accountNo: '12345678901234', alias: '', currency: 'TWD', balance: 5000, details: [{ txDate: ymd(day(2)), txTime: '09:00:00', detailTitle: '跨行轉帳', amount: 1000, debitCredit: 'DR', passbookRemark, oppositeAccount }] }], fr: [] });
  const party = (r, a) => one(r, a).tx[0].party;
  assert.equal(party('****5095爸爸長照險', '0001234567895095'), '****95095爸爸長照險');
  assert.equal(party('****5095爸爸長照險', '0001234567891111'), '****5095爸爸長照險');
  for (const a of [undefined, '', '5095', '****5095']) assert.equal(party('****5095爸爸長照險', a), '****5095爸爸長照險');
  assert.equal(party('中信銀行', '1234567890'), '中信銀行 ****67890', '備註沒有帳號就補上');
  assert.equal(party('', '1234567890'), '****67890');
  for (const a of [undefined, '12345678901234', '0000000000']) assert.equal(party('中信銀行', a), '中信銀行', '沒有對方帳號、自己的帳號或全 0');
  assert.equal(one('****5095爸爸長照險', '0001234567895095').tx[0].key, one('****5095爸爸長照險').tx[0].key);
  const feed = buildFeed(null, { source: 'esun', name: '玉山', result: one('****5095爸爸長照險', '0001234567895095') });
  assert.equal(feed.bank.tx[0].party, '****95095爸爸長照險'); assert.ok(!JSON.stringify(feed).includes('0001234567895095'));
});
