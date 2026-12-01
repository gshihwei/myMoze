// bank-agent `sync --full`: date periods, history kept in the cloud copy, and each connector going back period by period
// (fake banks only: no network, no browser).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const lib = name => import(pathToFileURL(path.join(root, 'bank-agent', 'lib', name)).href);
const NOW = new Date('2026-11-30T04:00:00Z'), TODAY = '2026-11-30';
const CFG = { userId: 'A123456789', account: 'myuser', password: 'pw123' };
const compact = d => d.replace(/-/g, '');
const slash = d => d.replace(/-/g, '/');
const daysAgo = n => new Date(Date.now() + 8 * 3600e3 - n * 864e5).toISOString().slice(0, 10);
// The four newest three-month periods before NOW (start days).
const STARTS = ['2026-08-30', '2026-05-30', '2026-02-28', '2025-11-30'];

// ---- date periods ----
test('shiftMonths／addDays：月底夾緊、閏年、跨年', async () => {
  const { shiftMonths, addDays } = await lib('util.mjs');
  assert.equal(shiftMonths('2026-05-31', -3), '2026-02-28');
  assert.equal(shiftMonths('2028-05-31', -3), '2028-02-29');
  assert.equal(shiftMonths('2026-01-15', -2), '2025-11-15');
  assert.equal(shiftMonths('2026-11-30', 3), '2027-02-28');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('dateChunks：1／4／8 批，由近而遠、連續不重疊，涵蓋整個期間', async () => {
  const { dateChunks, shiftMonths, addDays } = await lib('util.mjs');
  assert.deepEqual(dateChunks({ months: 3, stepMonths: 3, now: NOW }), [{ startDay: '2026-08-30', endDay: TODAY }]);
  for (const now of [NOW, new Date('2026-05-31T04:00:00Z'), new Date('2028-02-29T04:00:00Z')]) {
    for (const [months, count] of [[3, 1], [6, 2], [12, 4], [24, 8]]) {
      const c = dateChunks({ months, stepMonths: 3, now }), today = now.toISOString().slice(0, 10);
      assert.equal(c.length, count, `${today} ${months} 個月`);
      assert.equal(c[0].endDay, today); assert.equal(c.at(-1).startDay, shiftMonths(today, -months));
      for (const [i, x] of c.entries()) { assert.ok(x.startDay <= x.endDay); if (i) assert.equal(x.endDay, addDays(c[i - 1].startDay, -1)); }
    }
  }
  assert.equal(dateChunks({ months: 3, now: new Date('2026-05-31T04:00:00Z') })[0].startDay, '2026-02-28');
  assert.equal(dateChunks({ months: 3, now: new Date('2026-11-29T17:00:00Z') })[0].endDay, TODAY, '用台灣日期');
});

// ---- cloud copy ----
test('buildFeed：--full 保留超過 120 天與 1500 筆，之後一般同步也不清掉；沒跑過 --full 的仍裁切', async () => {
  const { buildFeed, FULL_MAX_TX, MAX_TX } = await lib('feed.mjs');
  assert.equal(FULL_MAX_TX, 10000);
  const row = (i, date) => ({ key: `k${i}`, acct: 'a', date, amount: -1, desc: `第${i}筆` });
  const base = { source: 'ctbc', name: '中信', now: NOW };
  const many = Array.from({ length: MAX_TX + 100 }, (_, i) => row(i, i < 5 ? '2024-12-01' : '2026-11-01'));
  const full = buildFeed(null, { ...base, full: true, result: { accounts: [], tx: many } });
  assert.equal(full.bank.full, true); assert.equal(full.bank.tx.length, MAX_TX + 100);
  const next = buildFeed(full, { ...base, result: { accounts: [], tx: [row('new', TODAY)] } });
  assert.equal(next.bank.full, true); assert.equal(next.bank.tx.length, MAX_TX + 101);
  assert.equal(next.bank.tx.filter(t => t.date === '2024-12-01').length, 5);
  const failed = buildFeed(next, { ...base, error: '失敗' });
  assert.equal(failed.bank.full, true); assert.equal(failed.bank.tx.length, MAX_TX + 101);
  const pending = buildFeed(full, { ...base, result: { accounts: [], tx: [{ ...row('p', TODAY), status: 'pending' }] } });
  assert.equal(buildFeed(pending, { ...base, result: { accounts: [], tx: [] } }).bank.tx.some(t => t.status === 'pending'), false, '授權中的仍然不保留');
  const huge = buildFeed(null, { ...base, full: true, result: { accounts: [], tx: Array.from({ length: FULL_MAX_TX + 5 }, (_, i) => row(i, '2026-11-01')) } });
  assert.equal(huge.bank.tx.length, FULL_MAX_TX);
  const prev = { bank: { tx: [{ id: 'old', date: '2026-01-01', amount: -1 }] } };
  const plain = buildFeed(prev, { ...base, result: { accounts: [], tx: many } });
  assert.equal('full' in plain.bank, false); assert.equal(plain.bank.tx.length, MAX_TX); assert.equal(plain.bank.tx.some(t => t.id === 'old'), false);
});

test('walkBack：最新一批照常失敗，較舊批次只停止；致命錯誤一律拋出；連續空批停止', async () => {
  const { walkBack, BankError, NeedUserError } = await lib('util.mjs');
  const run = async (answers, opts) => { const read = []; await walkBack(answers, async (a, i) => { read.push(i); if (a instanceof Error) throw a; return a; }, opts); return read; };
  assert.deepEqual(await run([1, 0, 1, 0, 0, 1]), [0, 1, 2, 3, 4]);
  assert.deepEqual(await run([1, undefined, 1]), [0, 1]);
  assert.deepEqual(await run([1, new BankError('舊'), 1]), [0, 1]);
  await assert.rejects(run([new BankError('新')]), /新/);
  await assert.rejects(run([1, new NeedUserError('登出')]), /登出/);
  await assert.rejects(run([1, new TypeError('window closed')]), /window closed/);
});

// ---- 中信 ----
function fakeCtbc({ months = 30, failMonth, cardPeriods = 7, failCard } = {}) {
  const calls = [];
  const periods = Array.from({ length: cardPeriods }, (_, i) => new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7).replace('-', '/'));
  let month = -1, lastStart;
  const fetcher = async (url, init) => {
    const reply = o => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(o) });
    if (String(url).includes('/oauth/token')) return reply({ access_token: 'A' });
    if (String(url).includes('/main/init')) return reply({ statusCode: '0000' });
    const body = JSON.parse(init.body), r = body.resource, d = body.rqData, ok = rsData => reply({ code: '0000', token: 'T', rsData });
    if (!r) return reply({ success: true, token: 'T', rsData: { seed: 'S' } });
    calls.push({ resource: r, ...d });
    if (r === '/twrbm-general/ot001/010') return ok({ haveCC: '1' });
    if (r === '/twrbm-deposit/qu001/010') return ok({ twdAcctSummaryResponse: { demDepBalSummaryResponse: { infoList: [{ accountId: '000123456789012', balance: 100 }] } } });
    if (r === '/twrbm-deposit/qu002/010') return ok({ accountId: d.accountId });
    if (r === '/twrbm-deposit/qu002/011') {
      if (d.startDate !== lastStart) { month++; lastStart = d.startDate; }
      if (month === failMonth) return reply({ code: '1234', desc: '超過可查詢期間' });
      const day = `${d.startDate.slice(0, 4)}-${d.startDate.slice(4, 6)}-01`;
      return ok({ detailList: month < months ? [{ trnDtFull: `${day}T10:00:00`, dbAmt: 10 + month, memo1: `月${month}` }] : [] });
    }
    if (r === '/twrbm-card/qu002/010') return ok({ cardDataList: [{}], billCycle: '1', billData: { TWD: Object.fromEntries(periods.map(p => [p, { summary: { billAmt: 100 } }])) } });
    if (r === '/twrbm-card/qu002/011') {
      if (d.month === failCard) return reply({ code: '1234' });
      const mmddyy = `${d.month.slice(5)}01${d.month.slice(2, 4)}`;
      return ok({ totalRow: 1, bills: [{ purchaseDt: mmddyy, postingDt: mmddyy, ntAmt: 50, description: `帳單${d.month}` }] });
    }
    return ok({ allItems: [] });
  };
  const count = r => calls.filter(c => c.resource === r).length;
  return { fetcher, calls, depositCalls: () => count('/twrbm-deposit/qu002/011'), cardCalls: () => count('/twrbm-card/qu002/011') };
}
const ctbcCfg = { ...CFG, deviceCode: '11111111-2222-3333-4444-555555555555', deviceSeed: 'SEED' };

test('中信 --full：逐月往回超過 6 個月、讀全部帳單期別；不加 --full 仍是 3 個月與 3 期', async () => {
  const { createCtbc } = await lib('ctbc.mjs');
  const normal = fakeCtbc(), a = await createCtbc({ fetcher: normal.fetcher }).sync(ctbcCfg);
  assert.deepEqual([normal.depositCalls(), normal.cardCalls()], [3, 3]);
  assert.equal(a.tx.filter(t => t.desc.startsWith('帳單')).length, 3);
  const bank = fakeCtbc(), logs = [], b = await createCtbc({ fetcher: bank.fetcher, full: true, log: l => logs.push(l) }).sync(ctbcCfg);
  assert.deepEqual([bank.depositCalls(), bank.cardCalls()], [24, 7]);
  assert.equal(b.tx.filter(t => t.desc.startsWith('月')).length, 24);
  assert.equal(b.tx.filter(t => t.desc.startsWith('帳單')).length, 7, 'parseCtbc 不截成 3 期');
  assert.equal(b.accounts.find(x => x.type === 'card').bill.period, '2026-11');
  assert.ok(logs.some(l => l.includes('查詢存款')) && logs.some(l => l.includes('信用卡帳單')));
});

test('中信 --full：連續 6 個月沒有明細就停；較舊月份／期別銀行報錯只停止；近 3 個月報錯仍失敗', async () => {
  const { createCtbc } = await lib('ctbc.mjs');
  const sync = bank => createCtbc({ fetcher: bank.fetcher, full: true }).sync(ctbcCfg);
  const empty = fakeCtbc({ months: 8 }); await sync(empty); assert.equal(empty.depositCalls(), 14);
  const refused = fakeCtbc({ failMonth: 9, failCard: '2026/06' }), r = await sync(refused);
  assert.deepEqual([refused.depositCalls(), refused.cardCalls()], [10, 6]);
  assert.equal(r.tx.filter(t => t.desc.startsWith('月')).length, 9);
  assert.equal(r.tx.filter(t => t.desc.startsWith('帳單')).length, 5);
  await assert.rejects(sync(fakeCtbc({ failMonth: 1 })));
  await assert.rejects(sync(fakeCtbc({ failCard: '2026/10' })));
});

// ---- 聯邦 ----
const UB_SAVING = '012200001234', UB_CHECK = '012300005678', UB_FX = '012530004321';
function fakeUbot({ answer } = {}) {
  const calls = [], ok = (RespBody = {}) => ({ RespCode: { RtnCode: '0000', RtnDesc: '成功' }, RespBody });
  const bills = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(2026, 10 - i, 15)).toISOString().slice(0, 10).replace(/-/g, ''));
  const handle = (p, b) => {
    calls.push({ path: p, ...b });
    const custom = answer?.(p, b, calls); if (custom) return custom;
    if (p === '/IBKA010001') return ok({ NTList: [UB_SAVING, UB_CHECK].map(Account => ({ Account, AccountBal: '100', AccountType: '存款' })) });
    if (p === '/IBKB010101') return ok({ NTList: [UB_SAVING, UB_CHECK].map(Account => ({ Account })) });
    if (p === '/IBKA010002' || p === '/IBKB050101') return ok({ FTList: [{ Account: UB_FX, Currency: 'USD', AccountBal: '5' }] });
    if (p === '/IBKB010102') return ok({ NTDetailList: [{ TraDate: b.beginDate, Income: '10', Summary: '存入', Balance: '1' }] });
    if (p === '/IBKB050102') return ok({ FTDetailList: [{ TxnDate: b.beginDate, CurrencyEName: 'USD', Income: '1', Balance: '2' }] });
    if (p === '/IBKF010001') return ok({ CardList: [{ payAmt: '100' }] });
    if (p === '/IBKF020101') return ok({ DateList: bills });
    if (p === '/IBKF020102') return ok({ CardHeader: { stmtDate: b.date }, CardList: [{ cardNo: '1111', txAmt: '10', effectDate: b.date, txDesc: '消費' }] });
    return ok({ CardSum: '0', CardList: [] });
  };
  const page = {
    goto: async () => {}, waitForSelector: async () => {},
    evaluate: async (fn, arg) => (fn.name === 'pageUbotPost' ? { data: handle(arg.path, arg.body) } : fn.name === 'pageFillLogin' ? { sid: true, nickname: true, password: true } : true),
  };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
  const of = (p, acctNo) => calls.filter(c => c.path === p && (!acctNo || c.acctNo === acctNo));
  return { launch, calls, of };
}

test('聯邦 --full：臺幣 12 個月（支存 6 個月）、外幣 12 個月分批，信用卡 12 期，解析保留舊明細', async () => {
  const { createUbot, parseUbot } = await lib('ubot.mjs');
  const bank = fakeUbot(); let raw;
  const r = await createUbot({ launch: bank.launch, loginPollMs: 1, full: true, onRaw: d => { raw = d; } }).sync(CFG, NOW);
  assert.deepEqual(bank.of('/IBKB010102', UB_SAVING).map(c => c.beginDate), STARTS.map(compact));
  assert.deepEqual(bank.of('/IBKB010102', UB_CHECK).map(c => c.beginDate), STARTS.slice(0, 2).map(compact));
  assert.deepEqual(bank.of('/IBKB050102').map(c => [c.beginDate, c.endDate, c.currency])[1], ['20260530', '20260829', '99']);
  assert.equal(bank.of('/IBKB050102').length, 4);
  assert.equal(bank.of('/IBKF020101')[0].month, '12'); assert.equal(bank.of('/IBKF020102').length, 12);
  assert.ok(r.tx.some(t => t.date === '2025-11-30'));
  assert.equal(r.tx.filter(t => t.desc === '消費').length, 12);
  assert.ok(parseUbot(raw, NOW).tx.length < r.tx.length, '不加 full 時仍只留 3 個月');
  assert.equal(parseUbot(raw, NOW, { full: true }).tx.length, r.tx.length);
});

test('聯邦：不加 --full 維持單一 3 個月查詢與 3 期帳單', async () => {
  const { createUbot } = await lib('ubot.mjs'), bank = fakeUbot();
  await createUbot({ launch: bank.launch, loginPollMs: 1 }).sync(CFG, NOW);
  assert.deepEqual(bank.of('/IBKB010102').map(c => [c.beginDate, c.endDate]), [['20260830', '20261130'], ['20260830', '20261130']]);
  assert.equal(bank.of('/IBKB050102').length, 1);
  assert.equal(bank.of('/IBKF020101')[0].month, '4'); assert.equal(bank.of('/IBKF020102').length, 3);
});

test('聯邦 --full：較舊批次報錯或連續 2 批空資料就停；登出則整次停止', async () => {
  const { createUbot } = await lib('ubot.mjs');
  const answer = (p, b) => {
    if (p === '/IBKB010102' && b.acctNo === UB_SAVING && b.beginDate === compact(STARTS[1])) return { RespCode: { RtnCode: 'E999', RtnDesc: '超過期限' }, RespBody: {} };
    if (p === '/IBKB050102') return { RespCode: { RtnCode: '0002', RtnDesc: '查無資料' }, RespBody: {} };
    return undefined;
  };
  const bank = fakeUbot({ answer }), r = await createUbot({ launch: bank.launch, loginPollMs: 1, full: true }).sync(CFG, NOW);
  assert.equal(bank.of('/IBKB010102', UB_SAVING).length, 2); assert.equal(bank.of('/IBKB010102', UB_CHECK).length, 2);
  assert.equal(bank.of('/IBKB050102').length, 2);
  assert.ok(r.tx.some(t => t.date === STARTS[0]));
  const out = fakeUbot({ answer: (p, b) => (p === '/IBKB010102' && b.beginDate === compact(STARTS[1]) ? { RespCode: { RtnCode: 'PS013' }, RespBody: {} } : undefined) });
  await assert.rejects(createUbot({ launch: out.launch, loginPollMs: 1, full: true }).sync(CFG, NOW), e => e.needUser && e.code === 'UBOT_SESSION');
});

// ---- 永豐 ----
function fakeSinopac({ deposit, bill } = {}) {
  const deposits = [], bills = [];
  const table = (period) => ({ DataText1: '帳單年月', DataValue1: period, DataText2: '本期應繳金額', DataValue2: '100' });
  const fetch = async (url, init) => {
    const u = new URL(url), p = u.pathname;
    const reply = o => ({ ok: true, status: 200, headers: { get: () => 'application/json', getSetCookie: () => [] }, text: async () => JSON.stringify(o) });
    const ok = (extra = {}) => reply([{ Header: 'SUCCESS', SubInfo: [], ...extra }]);
    if (p.endsWith('ws_bankbal.ashx')) return ok({ SubInfo: [{ AcctValue: '12345678901234', Curr: 'TWD', AvailBalInt: '100' }] });
    if (p.endsWith('ws_transdetailMerge.ashx')) {
      const start = new URLSearchParams(init.body).get('StartDate'), i = deposits.push(start) - 1, custom = deposit?.(i);
      if (custom) return reply(custom);
      return ok({ SubInfo: [{ DataText1: `${start.slice(0, 4)}/${start.slice(4, 6)}/${start.slice(6)} 10:00`, DataText3: '扣款', DataText4: '-10', DataText5: String(i) }] });
    }
    if (p.endsWith('ws_cardsum.ashx')) return ok();
    if (p.endsWith('ws_cardbilling_sp.ashx')) {
      const month = u.searchParams.get('TxDate'); bills.push(month);
      const custom = bill?.(month); if (custom) return reply(custom);
      return ok({ Last1Mon: '202611', Last2Mon: '202610', Last3Mon: '202609', SubInfo: [table(month === 'default' ? '2026/11' : `${month.slice(0, 4)}/${month.slice(4)}`)] });
    }
    const result = p.endsWith('LatestTx') ? { Items: [] } : p.endsWith('OutstandingDetail') ? { Detail: [] } : p.endsWith('accountinginfo') ? { BaseData: {}, BillAmounts: [] } : {};
    return reply({ ResultCode: '00', Result: result });
  };
  const page = {
    goto: async () => {}, waitForSelector: async () => {}, waitForFunction: async () => {}, url: () => 'https://m.sinopac.com/m/m_home.aspx',
    evaluate: async (fn, arg) => (arg ? { userId: true, account: true, password: true } : false), cookies: async () => [{ name: 's', value: '1', domain: '.sinopac.com' }],
  };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
  return { launch, fetch, deposits, bills };
}
const spEmpty = [{ Header: 'FAIL', Message: '查無資料', SubInfo: [] }];

test('永豐 --full：存款 1 年分 4 批、帳單往前 12 期，解析保留舊明細；不加 --full 不變', async () => {
  const { createSinopac, parseSinopac } = await lib('sinopac.mjs');
  const normal = fakeSinopac();
  await createSinopac({ launch: normal.launch, fetch: normal.fetch, loginPollMs: 1 }).sync(CFG, NOW);
  assert.deepEqual(normal.deposits, ['20260830']); assert.deepEqual(normal.bills, ['default', '202610', '202609']);
  const bank = fakeSinopac(); let raw;
  const r = await createSinopac({ launch: bank.launch, fetch: bank.fetch, loginPollMs: 1, full: true, onRaw: d => { raw = d; } }).sync(CFG, NOW);
  assert.deepEqual(bank.deposits, ['20260830', '20260530', '20260228', '20251201']);
  assert.equal(bank.bills.length, 12); assert.equal(bank.bills.at(-1), '202512'); assert.equal(new Set(bank.bills).size, 12);
  assert.equal(r.tx.length, 4); assert.equal(parseSinopac(raw, NOW).tx.length, 1);
  assert.equal(r.accounts.find(a => a.type === 'card').bill.period, '2026-11');
});

test('永豐 --full：最舊一批的起日夾在一年前的隔天（銀行只能查最近一年內）', async () => {
  const { createSinopac } = await lib('sinopac.mjs'), { shiftMonths, addDays } = await lib('util.mjs');
  for (const today of ['2026-12-01', '2026-11-30', '2026-05-31', '2027-02-28', '2028-02-29']) {
    const bank = fakeSinopac(), ranges = [];
    const fetch = (url, init) => {
      if (url.includes('ws_transdetailMerge')) { const q = new URLSearchParams(init.body); ranges.push([q.get('StartDate'), q.get('EndDate')]); }
      return bank.fetch(url, init);
    };
    await createSinopac({ launch: bank.launch, fetch, loginPollMs: 1, full: true }).sync(CFG, new Date(`${today}T04:00:00Z`));
    assert.equal(ranges.length, 4, today);
    assert.equal(ranges[0][1], compact(today), today);
    assert.equal(ranges.at(-1)[0], compact(addDays(shiftMonths(today, -12), 1)), today);
    for (const [i, [from, to]] of ranges.entries()) {
      assert.ok(from <= to, today);
      if (i) assert.equal(to, compact(addDays(`${ranges[i - 1][0].slice(0, 4)}-${ranges[i - 1][0].slice(4, 6)}-${ranges[i - 1][0].slice(6)}`, -1)), today);
    }
    if (today === '2026-12-01') assert.deepEqual(ranges.at(-1), ['20251202', '20260228']);
  }
});

test('永豐 --full：連續 2 批空資料或較舊批次報錯就停；解析不出帳單 2 期就停；登入失效整次停止', async () => {
  const { createSinopac } = await lib('sinopac.mjs');
  const run = bank => createSinopac({ launch: bank.launch, fetch: bank.fetch, loginPollMs: 1, full: true }).sync(CFG, NOW);
  const empty = fakeSinopac({ deposit: i => (i >= 1 ? spEmpty : undefined), bill: m => (m !== 'default' && m < '202609' ? [{ Header: 'FAIL', Message: '查無消費紀錄', SubInfo: [] }] : undefined) });
  assert.equal((await run(empty)).tx.length, 1); assert.equal(empty.deposits.length, 3); assert.deepEqual(empty.bills.slice(3), ['202608', '202607']);
  const refused = fakeSinopac({ deposit: i => (i === 2 ? [{ Header: 'FAIL', Message: '超過查詢期間', SubInfo: [] }] : undefined), bill: m => (m === '202607' ? [{ Header: 'FAIL', Message: '無法查詢', SubInfo: [] }] : undefined) });
  assert.equal((await run(refused)).tx.length, 2); assert.equal(refused.deposits.length, 3); assert.equal(refused.bills.at(-1), '202607');
  await assert.rejects(run(fakeSinopac({ deposit: i => (i === 3 ? [{ Header: 'TIMEOUT', SubInfo: [] }] : undefined) })), e => e.needUser && e.code === 'SINOPAC_SESSION');
  // the newest period failing drops the deposits only: the card is still read
  const noDeposits = await run(fakeSinopac({ deposit: i => (i === 0 ? [{ Header: 'FAIL', Message: '系統錯誤', SubInfo: [] }] : undefined) }));
  assert.deepEqual(noDeposits.accounts.map(a => a.type), ['card']);
});

// ---- 台新 ----
function fakeTaishin(api, { twd, fx, bill } = {}) {
  const calls = { twd: [], fx: [], bill: [] };
  const acct = '12345678901234', fxAcct = '99999999999999', day = d => `${d.slice(0, 4)}/${d.slice(4, 6)}/${d.slice(6)}`;
  const normal = (r) => ({ RESULT: 'NORMAL', OUTPUTDATA: r });
  const handle = (p, b) => {
    if (p === api.sessionCheck) return { RESULT: 'NORMAL', DBSESSIONID: 'x' };
    if (p === api.twdAccounts) return normal({ SavingAccount: [{ accountNo: acct, balance: 100 }] });
    if (p === api.twdOptions) return normal([{ value: acct }]);
    if (p === api.twdBalance) return normal({ balance: 100 });
    if (p === api.twdTx) { const i = calls.twd.push(b.start) - 1; return twd?.(i) ?? normal({ userList: [{ sysdate: `${day(b.start)} 10:00:00`, txnamtOut: '10', txnamtIn: '-', txnamt: '10', memo: '扣款', newbal: String(i) }], inNo: 0, outNo: 1 }); }
    if (p === api.fxAccounts) return { data: { FCS_ACCOUNT: [{ ACCOUNT_NO: fxAcct, FCS_ACCOUNT_DETAIL: [{ CURRENCY_CODE: 'USD', BALANCE: 5 }] }] } };
    if (p === api.fxOptions) return { data: { ACCOUNT_OPTION: [{ value: fxAcct }] } };
    if (p === api.fxBalance) return { data: [{ CURRENCY_CODE: 'USD', BALANCE: 5 }] };
    if (p === api.fxTx) { const i = calls.fx.push(b.requestStartDate) - 1; return fx?.(i) ?? { data: { TRANS_DETAILS: [{ CCY_CODE: 'USD', TRANSACTION_DATE_TIME: day(b.requestStartDate), DRWAMT: '-', DEPAMT: '3', REMARKS: '利息', ACCT_BAL: i }] } }; }
    if (p === api.summary) return { value: { '001': { 'OUT-DTE-LST-STMT': '20261115' } } };
    if (p === api.overview) return { value: {} };
    if (p === api.bill) {
      const month = `${b.byear}/${b.bmonth}`, i = calls.bill.push(month) - 1;
      return bill?.(i) ?? { value: { showAccoutnYM: month, showCbalance: '10', newAcctDetailList: [{ order: '末四碼 1111', detail: [{ showOutTXNDate: `${month}/01`, showOutAmt: '10', showOutDesc: `商店${month}` }] }] } };
    }
    if (p === api.realtime) return { value: { fmtRealTxListMap: [] } };
    return { value: { unpostedTx: [] } };
  };
  const frame = {
    url: () => 'https://my.taishinbank.com.tw/TIBNetBank/svc/rwd/index.html',
    evaluate: async (fn, arg) => {
      if (arg?.path) return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(handle(arg.path, arg.body)) };
      if (arg) return { userId: true, account: true, password: true, code: true };
      return String(fn).includes('popupLoginChangePwd') ? 'ready' : { text: '帳戶總覽', inputs: 4, form: false, overview: true };
    },
  };
  const page = { goto: async () => {}, frames: () => [frame], mainFrame: () => frame, isClosed: () => false };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
  return { launch, calls };
}

test('台新 --full：臺外幣 24 個月分批、外幣回應存成陣列、帳單 12 期；不加 --full 不變', async () => {
  const { createTaishin, parseTaishin, API } = await lib('taishin.mjs');
  const normal = fakeTaishin(API); let plain;
  await createTaishin({ launch: normal.launch, onRaw: d => { plain = d; } }).sync(CFG, NOW);
  assert.deepEqual([normal.calls.twd.length, normal.calls.fx.length, normal.calls.bill.length], [1, 1, 3]);
  assert.equal(Array.isArray(plain.deposits.fx[0].transactions), false, '不加 --full 仍是單一回應');
  const bank = fakeTaishin(API); let raw;
  const r = await createTaishin({ launch: bank.launch, full: true, onRaw: d => { raw = d; } }).sync(CFG, NOW);
  assert.deepEqual([bank.calls.twd.length, bank.calls.fx.length, bank.calls.bill.length], [8, 8, 12]);
  assert.equal(bank.calls.bill.at(-1), '2025/12');
  assert.equal(raw.deposits.fx[0].transactions.length, 8);
  assert.equal(r.tx.filter(t => t.desc === '利息').length, 8);
  assert.equal(r.tx.filter(t => t.desc === '扣款').length, 8);
  assert.equal(r.tx.filter(t => t.desc.startsWith('商店')).length, 12);
  assert.equal(parseTaishin(raw, NOW).tx.filter(t => t.desc === '扣款').length, 1);
});

test('台新 --full：連續 2 批空資料、2 期沒有帳單或較舊批次報錯就停；登入失效整次停止', async () => {
  const { createTaishin, API } = await lib('taishin.mjs');
  const run = bank => createTaishin({ launch: bank.launch, full: true }).sync(CFG, NOW);
  const none = { RESULT: 'NORMAL', OUTPUTDATA: { userList: [], inNo: 0, outNo: 0 } };
  const empty = fakeTaishin(API, { twd: i => (i >= 1 ? none : undefined), fx: i => (i >= 2 ? { data: {} } : undefined), bill: i => (i >= 4 ? { value: {} } : undefined) });
  await run(empty); assert.deepEqual([empty.calls.twd.length, empty.calls.fx.length, empty.calls.bill.length], [3, 4, 6]);
  const refused = fakeTaishin(API, { twd: i => (i === 2 ? { error: '超過查詢期間' } : undefined), fx: i => (i === 1 ? { error: '超過查詢期間' } : undefined), bill: i => (i === 5 ? { error: '超過查詢期間' } : undefined) });
  const r = await run(refused);
  assert.deepEqual([refused.calls.twd.length, refused.calls.fx.length, refused.calls.bill.length], [3, 2, 6]);
  assert.deepEqual(['扣款', '利息'].map(d => r.tx.filter(t => t.desc === d).length), [2, 1]);
  await assert.rejects(run(fakeTaishin(API, { twd: i => (i === 2 ? { RESULT: 'EXPIRED' } : undefined) })), e => e.needUser && e.code === 'TAISHIN_SESSION');
});

// ---- 玉山 ----
function fakeEsun({ search, more } = {}) {
  const searches = [], continues = [], history = [];
  const api = {
    realtime: async () => ({ body: { rtnCode: 'S' } }),
    iesc: async (p, b) => {
      if (p === 'creditLastYear/getFilterResult') { history.push(b.cursor); return { body: { rtnCode: 'S', cursor: b.cursor + 1 } }; }
      return { body: { rtnCode: 'S' } };
    },
    portal: async (p, b) => {
      if (p.endsWith('preQueryTWTransactionDetail')) return { resultCode: '0000', resultBody: { demandDeptAcc: '12345678901234', twCurrInfo: { realBalance: 5 }, queryDeptTxDtlResult: { detailListData: [{ detailInfo: [{ txDate: slash(daysAgo(1)), amount: '1', detailTitle: '預查' }, { txDate: slash(daysAgo(200)), amount: '2', detailTitle: '預查舊' }] }] } } };
      if (p.endsWith('preQueryFRTransactionDetail')) return { resultCode: 'S001', resultDescription: '查無外幣帳號' };
      if (p.endsWith('queryTWTransactionDetail')) {
        const i = searches.push(b) - 1, custom = search?.(i); if (custom) return custom;
        return { resultCode: '0000', resultBody: { queryDeptTxDtlResult: { detailListData: [{ detailInfo: [{ txDate: b.startDate, amount: '10', debitCredit: 'DR', detailTitle: `批${i}` }] }] } } };
      }
      if (p.endsWith('continueQueryTWTransactionDetail')) { const i = continues.push({ path: p, ...b }) - 1; return more?.(i) ?? esunNone; }
      return { resultCode: '0000' };
    },
  };
  return { api, searches, continues, history };
}
const esunNone = { resultCode: '0000', resultBody: { queryDeptTxDtlResult: { detailListData: [] } } };

test('玉山 --full：存款分 12 批、信用卡分頁放寬為 24；不加 --full 是單批與 8 頁；parseEsun 保留舊明細', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs');
  const normal = fakeEsun(); await snapshot(normal.api);
  assert.deepEqual([normal.searches.length, normal.history.length], [1, 8]);
  const bank = fakeEsun(), snap = await snapshot(bank.api, { full: true });
  assert.deepEqual([bank.searches.length, bank.history.length], [12, 24]);
  assert.deepEqual(Object.keys(bank.searches[1]).sort(), ['account', 'count', 'customerInputHashtag', 'endDate', 'startDate', 'startIndex']);
  for (const s of [...normal.searches, ...bank.searches]) for (const d of [s.startDate, s.endDate]) assert.match(d, /^\d{8}$/);
  assert.equal(normal.continues.length + bank.continues.length, 0, '不滿 100 筆不查下一頁');
  assert.equal(parseEsun(snap, { full: true }).tx.length, 12);
  assert.ok(parseEsun(snap).tx.length < 12);
});

test('玉山 --full：較舊批次失敗或連續 2 批空資料就停，不用預查清單頂替舊批次', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs');
  const run = async search => { const bank = fakeEsun({ search }), snap = await snapshot(bank.api, { full: true }); return { n: bank.searches.length, desc: parseEsun(snap, { full: true }).tx.map(t => t.desc) }; };
  assert.deepEqual(await run(i => (i >= 2 ? { resultCode: 'E001' } : undefined)), { n: 4, desc: ['批0', '批1'] }, '失敗的舊批次重試一次後停止');
  assert.deepEqual(await run(i => (i >= 1 ? esunNone : undefined)), { n: 3, desc: ['批0'] });
  assert.deepEqual(await run(i => (i === 0 ? { resultCode: 'E001' } : undefined)).then(r => r.desc.filter(d => d.startsWith('預查'))), ['預查'], '最新一批照舊改用預查清單，超出該批期間的列不重複');
});

test('parseEsun --full：保留超過 3 個月的存款與信用卡明細', async () => {
  const { parseEsun } = await lib('esun.mjs'), old = daysAgo(400);
  const raw = {
    hasCard: true, realtime: null, history: [{ body: { transList: [{ year: old.slice(0, 4), transDetailList: [{ merchantName: '舊刷卡', transMonthDay: old.slice(5, 7) + old.slice(8), paymentAmount: 9, cardNo: '1111' }] }] } }],
    tw: [{ accountNo: '12345678901234', currency: 'TWD', balance: 1, details: [{ txDate: slash(old), amount: '5', debitCredit: 'DR', detailTitle: '舊存款' }] }], fr: [],
  };
  assert.equal(parseEsun(raw).tx.length, 0);
  assert.deepEqual(parseEsun(raw, { full: true }).tx.map(t => t.desc).sort(), ['舊刷卡', '舊存款']);
});

// ---- 台北富邦 ----
const fbTable = rows => rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('');
const fbOverview = `<table id="form1:resultGrid_DataGridBody">${fbTable([['帳號', '存款類別', '幣別', '即時餘額', '可用餘額'], ['00012345678901', '活期儲蓄存款', '臺幣', '100', '100']])}</table>`;
const FB_OPTION = '012-00012345678901-TWD-1';
function fbTx({ start, end }, rows) {
  return `<input name="resultGrid:dataGridCurrentPageSize" value="100"><script>setupComboBox("form1:comboAccount", "x", "${FB_OPTION}")</script>`
    + `<input name="form1:startDate" value="${start}"><input name="form1:endDate" value="${end}">`
    + `<table id="form1:resultGrid_DataGridBody">${fbTable([['帳務日期', '交易時間', '摘要', '支出金額', '存入金額', '即時餘額', '備註'], ...rows])}</table>`;
}
const fbBill = n => {
  const month = new Date(Date.UTC(2026, 11 - n, 1)).toISOString().slice(0, 7).replace('-', '/');
  return `<input name="form1:period" value="${n}"><table>${fbTable([['帳單年月', '帳單結帳日', '繳款截止日', '信用額度'], [month, `${month}/15`, `${month}/28`, '1000']])}</table>`
    + `<table>${fbTable([['前期應繳總額', '本期應繳總額'], ['0', '10']])}</table>`
    + `<table>${fbTable([['消費日期', '消費明細', '入帳日', '幣別', '外幣', '臺幣金額'], [`${month}/01`, `帳單${n}`, `${month}/02`, '', '', '10']])}</table>`;
};
function fakeFubon({ query, bills = 12, billFails, links = {}, land, frameState } = {}) {
  const queries = [], periods = []; let current = '/B2C/cgequ/cgequ001/CGEQU001_Home.faces', txHtml = '', period = '1';
  const ORIGIN = 'https://ebank.taipeifubon.com.tw';
  const html = () => {
    if (current.includes('CBOQU003')) return fbOverview;
    if (current.includes('CDSQU001')) return txHtml;
    if (current.includes('CCCQU003')) { periods.push(period); return billFails === Number(period) ? `<input name="form1:period" value="${period}"><p>系統錯誤</p>` :Number(period) > bills ? `<input name="form1:period" value="${period}"><p>查無帳單</p>` : fbBill(Number(period)); }
    return current.includes('CCCQU004') ? '<p>查無未出帳消費</p>' : '<p></p>';
  };
  const run = async (fn, ...args) => {
    switch (fn.name) {
      case 'pageReplaceSrc': { const to = new URL(args[1]); current = land?.(to) ?? to.pathname; period = '1'; return true; }
      case 'pageHtml': return html();
      case 'pageFrameState': return frameState?.(fn, args, current) ?? { ready: true, stale: false, marker: true };
      case 'pageDenied': return '';
      case 'pageMenuHrefs': return links;
      case 'pageTransactionAccounts': return { html: '', windowValues: [FB_OPTION], liveOptionValues: [] };
      case 'pageApplyQuery': {
        const [, start, end, preferConvenient] = args, i = queries.push({ start, end, preferConvenient }) - 1, custom = query?.(i);
        if (custom) return custom;
        txHtml = fbTx({ start, end }, [[start, '', `批${i}`, '10', '', '100', '']]); return { ok: true };
      }
      case 'pageChangePeriod': period = args[0]; return true;
      default: return true;
    }
  };
  const main = { url: () => `${ORIGIN}/B2C/Index.faces`, evaluate: run };
  const context = { url: () => `${ORIGIN}/B2C/common/ContextFrame.faces`, evaluate: run, parentFrame: () => main };
  const content = { url: () => `${ORIGIN}${current}`, name: () => 'txnFrame', evaluate: run, parentFrame: () => context };
  const page = { goto: async () => {}, waitForSelector: async () => {}, waitForFunction: async () => {}, evaluate: run, frames: () => [main, context, content], mainFrame: () => main, url: main.url, on: () => {}, off: () => {} };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
  const options = { launch, loginPollMs: 1, pollMs: 1, pageTimeoutMs: 500, markerGraceMs: 1, homeWaitMs: 5, logoutTimeoutMs: 50, logoutWaitMs: 1 };
  return { options, queries, periods };
}

test('台北富邦 --full：臺幣分 4 批（只有第一批試近 3 個月快查）、帳單到銀行沒有為止；不加 --full 不變', async () => {
  const { createFubon } = await lib('fubon.mjs');
  const normal = fakeFubon(); await createFubon(normal.options).sync(CFG, NOW);
  assert.deepEqual(normal.queries, [{ start: '2026/08/30', end: '2026/11/30', preferConvenient: true }]);
  assert.deepEqual(normal.periods, ['1', '2', '3']);
  const bank = fakeFubon({ bills: 5 }), r = await createFubon({ ...bank.options, full: true }).sync(CFG, NOW);
  assert.deepEqual(bank.queries.map(q => q.start), STARTS.map(slash));
  assert.deepEqual(bank.queries.map(q => q.preferConvenient), [true, false, false, false]);
  assert.deepEqual(bank.periods, ['1', '2', '3', '4', '5', '6']);
  assert.equal(r.tx.filter(t => t.desc.startsWith('批')).length, 4);
  assert.equal(r.tx.filter(t => t.desc.startsWith('帳單')).length, 5);
});

test('台北富邦 --full：較舊批次檢核失敗只停止該帳戶；第 4 期以後失敗就停，近 3 期失敗照舊略過', async () => {
  const { createFubon } = await lib('fubon.mjs');
  const bank = fakeFubon({ query: i => (i === 2 ? { ok: false, reason: 'validate_failed' } : undefined), billFails: 5 }), logs = [];
  const r = await createFubon({ ...bank.options, full: true, log: l => logs.push(l) }).sync(CFG, NOW);
  assert.equal(bank.queries.length, 3); assert.equal(r.tx.filter(t => t.desc.startsWith('批')).length, 2);
  assert.equal(bank.periods.at(-1), '5'); assert.equal(r.tx.filter(t => t.desc.startsWith('帳單')).length, 4);
  assert.ok(logs.some(l => l.includes('停止往更舊查詢')));
  const early = fakeFubon({ billFails: 2, bills: 4 }); await createFubon({ ...early.options, full: true }).sync(CFG, NOW);
  assert.deepEqual(early.periods, ['1', '2', '3', '4', '5']);
});

test('parseFubon --full：保留超過 3 個月的明細與全部帳單期別', async () => {
  const { parseFubon } = await lib('fubon.mjs');
  const raw = {
    depositOverviewHtml: fbOverview, depositTransactions: [{ accountNo: '00012345678901', currency: 'TWD', pages: [fbTx({ start: '2025/11/30', end: '2026/02/27' }, [['2025/12/05', '', '舊存款', '10', '', '1', '']])] }],
    card: { hasCreditCard: true, billHtmls: [1, 2, 3, 4, 5].map(fbBill) },
  };
  assert.equal(parseFubon(raw, NOW).tx.filter(t => t.desc === '舊存款').length, 0);
  assert.equal(parseFubon(raw, NOW).tx.filter(t => t.desc.startsWith('帳單')).length, 3);
  const full = parseFubon(raw, NOW, { full: true });
  assert.equal(full.tx.filter(t => t.desc === '舊存款').length, 1);
  assert.equal(full.tx.filter(t => t.desc.startsWith('帳單')).length, 5);
});

// ---- 國泰世華 ----
test('國泰世華：parseCathay --full 保留舊明細與多期帳單；一年查詢接受 365 或 366 天', async () => {
  const { parseCathay, assertCathayDepositQuery, LOOKBACK_FULL_DAYS } = await lib('cathay.mjs');
  assert.equal(LOOKBACK_FULL_DAYS, 365);
  const q = (startDate, endDate) => ({ content: { queryFilters: [{ accountNumber: '12345678901', startDate, endDate }] } });
  assertCathayDepositQuery(q('2025-12-01', '2026-11-30'), '12345678901', 365);
  assertCathayDepositQuery(q('2027-03-01', '2028-02-29'), '12345678901', 365);
  assertCathayDepositQuery(q('2025-11-30', '2026-11-30'), '12345678901', 365);
  assert.throws(() => assertCathayDepositQuery(q('2025-11-29', '2026-11-30'), '12345678901', 365), /期間不符/);
  assert.throws(() => assertCathayDepositQuery(q('2026-09-01', '2026-11-30'), '12345678901', 90), /期間不符/, '其他期間仍要剛好');
  const months = ['2026-11-15', '2026-08-15', '2026-03-15', '2025-12-15'];
  const raw = {
    deposits: { accounts: [{ acctNo: '12345678901', balance: 1 }], transactions: [{ acctNo: '12345678901', response: { returnCode: '0000', content: { datas: [{ accountNumber: '12345678901', queryStatus: 'Success', details: [{ txnDateTime: '2025-12-05T10:00:00', expendAmt: 10, description: '舊存款' }] }] } } }] },
    card: { hasCreditCard: true, allBills: months.map(billDate => ({ billDate, twdAmount: 10 })), monthDetails: months.map(billDate => ({ billDate, sections: [{ tradeData: [{ consumeDate: billDate, amount: 10, transDesc: `帳單${billDate.slice(5, 7)}月` }] }] })) },
  };
  assert.deepEqual(parseCathay(raw, NOW).tx.map(t => t.desc), ['帳單11月']);
  assert.equal(parseCathay(raw, NOW, { full: true }).tx.length, 5);
});

test('國泰世華 --full 選「近 1 年」、讀 12 期帳單', () => {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'cathay.mjs'), 'utf8');
  assert.match(src, /PERIOD_FULL_LABEL = '近 1 年', FULL_BILL_MONTHS = 12/);
  assert.match(src, /s\.full \? PERIOD_FULL_LABEL : PERIOD_LABEL, days = s\.full \? LOOKBACK_FULL_DAYS : LOOKBACK_DAYS/);
  assert.match(src, /page\.evaluate\(pageReadCardBills, s\.full \? FULL_BILL_MONTHS : BILL_MONTHS\)/);
});

// ---- command line ----
test('命令列：說明列出 --full，help／--help／-h 結束碼 0，未知指令仍是 1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zxb-full-'));
  try {
    const cli = path.join(root, 'bank-agent', 'cli.mjs'), env = { ...process.env, ZXB_BANK_DIR: tmp };
    for (const args of [[], ['help'], ['--help'], ['-h']]) assert.match(execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' }), /node cli\.mjs sync <銀行> --full/);
    assert.equal(spawnSync(process.execPath, [cli, 'nonsense'], { env, encoding: 'utf8' }).status, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('命令列把 --full 傳給 syncBank、每家連接器與 buildFeed', () => {
  const cli = fs.readFileSync(path.join(root, 'bank-agent', 'cli.mjs'), 'utf8');
  assert.match(cli, /full: flags\.has\('--full'\)/);
  assert.match(cli, /async function syncBank\(supa, secrets, bank, \{ auto, show, full = false \}\)/);
  assert.match(cli, /createCtbc\(\{ interact, onRaw, log, full,/);
  for (const name of ['Ubot', 'Taishin', 'Sinopac', 'Fubon', 'Cathay']) assert.ok(cli.includes(`create${name}({ log, onRaw, full })`), name);
  assert.ok(cli.includes('createEsun({ log, show, onRaw, full })'));
  assert.match(cli, /buildFeed\(prev, \{ source: bank, name: b\.name, result, error, needUser, full \}\)/);
  assert.match(cli, /開始同步\$\{full \? '（分批回查最久紀錄，可能需要較長時間）' : ''\}/);
});

// ---- V26.144：實機同步發現的問題 ----
test('命令列：殘留的 sync.lock（程式已結束）自動清掉；還在執行或看不出 PID 的鎖仍擋下；超過 30 分鐘照舊忽略', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zxb-lock-'));
  try {
    const cli = path.join(root, 'bank-agent', 'cli.mjs'), lock = path.join(tmp, 'sync.lock'), env = { ...process.env, ZXB_BANK_DIR: tmp };
    // no bank is set up, so a sync that gets past the lock stops at once without any network
    const sync = () => { const r = spawnSync(process.execPath, [cli, 'sync'], { env, encoding: 'utf8' }); return { status: r.status, out: r.stdout + r.stderr }; };
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(lock, String(dead));
    const stale = sync();
    assert.doesNotMatch(stale.out, /另一個同步正在執行/); assert.match(stale.out, new RegExp(`PID ${dead}[\\s\\S]*還沒設定任何銀行`));
    assert.equal(fs.existsSync(lock), false);
    for (const text of [String(process.pid), '', 'abc', '0', '-5']) {
      fs.writeFileSync(lock, text);
      const r = sync(); assert.equal(r.status, 1, text); assert.match(r.out, /另一個同步正在執行/, text);
      assert.equal(fs.readFileSync(lock, 'utf8'), text, '別人的鎖不動');
    }
    fs.writeFileSync(lock, String(process.pid)); const old = new Date(Date.now() - 31 * 60e3); fs.utimesSync(lock, old, old);
    assert.match(sync().out, /還沒設定任何銀行/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('命令列：持有鎖時處理 SIGINT／SIGTERM（刪鎖並以 130／143 結束），結束後移除處理器', () => {
  const cli = fs.readFileSync(path.join(root, 'bank-agent', 'cli.mjs'), 'utf8');
  assert.match(cli, /const stop = code => \(\) => \{ fs\.rmSync\(LOCK\(\), \{ force: true \}\); process\.exit\(code\); \};/);
  assert.match(cli, /\['SIGINT', stop\(130\)\], \['SIGTERM', stop\(143\)\]/);
  assert.match(cli, /finally \{\s*for \(const \[name, handler\] of signals\) process\.off\(name, handler\);\s*fs\.rmSync\(LOCK\(\)/);
});

const ubErr = (RtnCode, RtnDesc) => ({ RespCode: { RtnCode, RtnDesc }, RespBody: {} });
const ubOk = (RespBody = {}) => ({ RespCode: { RtnCode: '0000' }, RespBody });
const EH92 = ubErr('EH92', '請確認您的輸入內容是否正確。');
const ubSync = async answer => {
  const { createUbot } = await lib('ubot.mjs'), bank = fakeUbot({ answer }), logs = [];
  const result = await createUbot({ launch: bank.launch, loginPollMs: 1, full: true, log: l => logs.push(l) }).sync(CFG, NOW);
  return { bank, logs, result, months: bank.of('/IBKF020101').map(c => c.month), dates: bank.of('/IBKF020102').map(c => c.date) };
};

test('聯邦 --full：帳單期別 EH92 時依 12 → 6 → 4 改試；全部失敗才略過；登出立即停止', async () => {
  const six = await ubSync((p, b) => (p === '/IBKF020101' && b.month === '12' ? EH92 : undefined));
  assert.deepEqual(six.months, ['12', '6']);
  assert.ok(six.logs.includes('聯邦銀行：信用卡帳單期別不支援 month=12，改試較小期數'));
  assert.ok(!six.logs.some(l => l.includes('略過信用卡帳單期別')));
  const four = await ubSync((p, b) => (p === '/IBKF020101' && b.month !== '4' ? EH92 : undefined));
  assert.deepEqual(four.months, ['12', '6', '4']); assert.ok(four.dates.length);
  const none = await ubSync(p => (p === '/IBKF020101' ? EH92 : undefined));
  assert.deepEqual([none.months, none.dates], [['12', '6', '4'], []]);
  assert.ok(none.logs.some(l => l.includes('略過信用卡帳單期別') && l.includes('EH92')));
  const { createUbot } = await lib('ubot.mjs'), out = fakeUbot({ answer: p => (p === '/IBKF020101' ? ubErr('PS013', '逾時') : undefined) });
  await assert.rejects(createUbot({ launch: out.launch, loginPollMs: 1, full: true }).sync(CFG, NOW), e => e.needUser && e.code === 'UBOT_SESSION');
  assert.equal(out.of('/IBKF020101').length, 1);
});

test('聯邦：往前推算帳單期別保留格式、民國／西元年與分隔符號，日期夾到月底；其他格式不推算', async () => {
  const { olderUbotBillDates: older } = await lib('ubot.mjs');
  for (const [list, expected] of [
    [['202602', '202601'], ['202512', '202511']], [['11501'], ['11412', '11411']], [['2026/01'], ['2025/12', '2025/11']], [['115/01'], ['114/12', '114/11']],
    [['2026-01'], ['2025-12', '2025-11']], [['115-01'], ['114-12', '114-11']], [['20260331'], ['20260228', '20260131']], [['1150331'], ['1150228', '1150131']],
  ]) assert.deepEqual(older(list, list.length + 2), expected, list[0]);
  assert.equal(older(['202611', '202610']).length, 10);
  for (const bad of ['', 'abc', '2026/11/15', '2026-11-15', '2026年11月', '202613', '20260230', '261115', '2026.11']) assert.deepEqual(older([bad]), [], bad);
  assert.deepEqual(older([]), []);
});

test('聯邦 --full：清單不足 12 期時往前推算到 12 期；推算期別第一次失敗就停、連續空帳單也停、重複內容不重收', async () => {
  const listed = ['20261115', '20261015', '20260915', '20260815'];
  const base = (p, b) => (p === '/IBKF020101' ? (b.month === '4' ? ubOk({ DateList: listed }) : EH92) : undefined);
  const all = await ubSync(base);
  assert.equal(all.dates.length, 12); assert.deepEqual([all.dates[4], all.dates.at(-1)], ['20260715', '20251215']);
  assert.equal(all.result.tx.filter(t => t.desc === '消費').length, 12);
  for (const reply of [EH92, ubErr('0002', '查無資料')]) {
    const stop = await ubSync((p, b) => base(p, b) ?? (p === '/IBKF020102' && b.date === '20260615' ? reply : undefined));
    assert.equal(stop.dates.at(-1), '20260615'); assert.equal(stop.result.tx.filter(t => t.desc === '消費').length, 5);
  }
  const empty = await ubSync((p, b) => base(p, b) ?? (p === '/IBKF020102' && !listed.includes(b.date) ? ubOk({ CardList: [] }) : undefined));
  assert.equal(empty.dates.length, 10, '4 期有資料 + 6 期空帳單');
  // a bank that answers an unknown date with the newest statement again must not duplicate its rows
  const again = ubOk({ CardHeader: { stmtDate: listed[0] }, CardList: [{ cardNo: '1111', txAmt: '10', effectDate: listed[0], txDesc: '消費' }] });
  const repeat = await ubSync((p, b) => base(p, b) ?? (p === '/IBKF020102' && (b.date === listed[0] || !listed.includes(b.date)) ? again : undefined));
  assert.equal(repeat.dates.length, 5); assert.equal(repeat.result.tx.filter(t => t.desc === '消費').length, 4);
  const { createUbot } = await lib('ubot.mjs'), normal = fakeUbot({ answer: p => (p === '/IBKF020101' ? ubOk({ DateList: listed.slice(0, 2) }) : undefined) });
  await createUbot({ launch: normal.launch, loginPollMs: 1 }).sync(CFG, NOW);
  assert.equal(normal.of('/IBKF020102').length, 2, '不加 --full 不推算');
});

test('聯邦：UB511（沒有外匯帳戶）視為沒有資料，不記錄略過訊息', async () => {
  const { classifyUbotResponse: c, API } = await lib('ubot.mjs');
  const res = ubErr('UB511', '您尚未開立外匯帳戶。');
  for (const p of [API.fxTxAccounts, API.fxAccounts]) assert.deepEqual(c(p, res), { ok: true, empty: true, data: res });
  assert.equal(c(API.fxAccounts, ubErr('X1', '尚未開立外匯帳戶')).empty, true);
  assert.throws(() => c(API.twdTx, ubErr('UB511', '其他錯誤')), e => e.code === 'UBOT_API');
  const none = await ubSync(p => (p === '/IBKA010002' || p === '/IBKB050101' ? res : undefined));
  assert.equal(none.bank.of('/IBKB050102').length, 0);
  assert.ok(!none.logs.some(l => l.includes('略過') || l.includes('UB511')));
});

// A tiny stand-in for the detail page's dialog.
const button = ({ text = '', aria, icon = false } = {}) => ({ innerText: text, icon, clicks: 0, getAttribute: n => (n === 'aria-label' ? aria ?? null : null), click() { this.clicks++; } });
const cathayDialog = (text, buttons) => ({ offsetParent: {}, innerText: text, querySelectorAll: sel => (sel.startsWith('button.close') ? buttons.filter(b => b.icon) : buttons) });
// The page function as the browser would run it, with only `document` around it.
function cathayDismiss(dialog) {
  const src = fs.readFileSync(path.join(root, 'bank-agent', 'lib', 'cathay.mjs'), 'utf8');
  const fn = src.slice(src.indexOf('function pageDismissDetailDialog'), src.indexOf('// Would a mouse click'));
  return new Function('document', `${fn}; return pageDismissDetailDialog();`)({ querySelectorAll: () => (dialog ? [dialog] : []) });
}

test('國泰世華公告視窗：按確定／OK／關閉圖示，先選關閉類按鈕；登入、驗證類一律不按；找不到時只回報遮罩過的按鈕文字', () => {
  assert.equal(cathayDismiss(null), null);
  for (const spec of [{ text: '確定' }, { text: ' O K ' }, { text: '確認' }, { text: '不再提醒' }, { aria: 'Close' }, { icon: true }, { icon: true, text: '╳' }, { icon: true, aria: 'Close dialog' }]) {
    const b = button(spec);
    assert.deepEqual(cathayDismiss(cathayDialog('系統維護公告', [b])), { clicked: true, blocked: false }, JSON.stringify(spec)); assert.equal(b.clicks, 1);
  }
  for (const [order, picked] of [[['確定', '取消'], '取消'], [['不再提醒', '確定', '關閉'], '關閉']]) {
    const list = order.map(text => button({ text })); cathayDismiss(cathayDialog('公告', list));
    assert.deepEqual(list.filter(b => b.clicks).map(b => b.innerText), [picked]);
  }
  for (const word of ['登入', '裝置', '驗證', '授權', '接管', '密碼', '轉帳']) {
    const b = button({ text: '確定' });
    assert.deepEqual(cathayDismiss(cathayDialog(`請${word}`, [b])), { clicked: false, blocked: true }); assert.equal(b.clicks, 0);
  }
  const others = [button({ text: '立即升級' }), button({ text: '帳號 000012345678901 明細查詢說明文件下載' }), button({ icon: true, text: '?' }), button({ aria: '說明' }), button({ text: '第五個' })];
  const r = cathayDismiss(cathayDialog('公告', others));
  assert.deepEqual([r.clicked, r.blocked, r.buttons.length], [false, false, 4]);
  assert.ok(r.buttons.every(x => x.length <= 12 && !/\d{4}/.test(x))); assert.equal(others.reduce((n, b) => n + b.clicks, 0), 0);
});

test('國泰世華選單：ArrowDown 打不開時再關公告、點選單開啟；選單被擋住就不點；讀取失敗記下原因（長號碼遮罩）', async () => {
  const cb = await lib('cathay.mjs'), ACCT = '12345678909001';
  const run = async ({ covered = false } = {}) => {
    const events = [], logs = [], listeners = {}; let open = false, url = cb.LOGIN_URL;
    const emit = (ev, x) => (listeners[ev] || []).slice().forEach(f => f(x));
    const page = {
      goto: async u => { url = u; if (![cb.LOGIN_URL, cb.DEPOSIT_OVERVIEW_URL, cb.LOGOUT_URL].includes(u)) throw new Error('略過'); },
      url: () => (url === cb.LOGIN_URL ? `${cb.ORIGIN}/MyBank/Quicklinks/Home` : url),
      waitForSelector: async () => {}, focus: async () => {}, keyboard: { press: async k => { events.push(k); } },
      click: async sel => { events.push(`click ${sel}`); open = true; },
      waitForFunction: async (fn, opts) => { if (fn.name !== 'pageHasOptions') return; events.push(`wait ${opts.timeout}`); if (!open) throw Object.assign(new Error('Waiting failed: 000012345678901'), { name: 'TimeoutError' }); },
      on: (ev, f) => { (listeners[ev] ||= []).push(f); }, off: (ev, f) => { listeners[ev] = (listeners[ev] || []).filter(x => x !== f); },
      evaluate: async fn => {
        if (fn.name === 'pageScrapeDomAccounts') return { accounts: [{ acctNo: ACCT, balance: 1 }], unparsedCount: 0 };
        if (fn.name === 'pageClickAccountButton') {
          const req = { method: () => 'POST', url: () => cb.API.depositTx, postData: () => JSON.stringify({ content: { queryFilters: [{ accountNumber: ACCT, startDate: daysAgo(29), endDate: daysAgo(0) }] } }) };
          emit('request', req); emit('response', { request: () => req, status: () => 200, json: async () => ({ returnCode: '0000', content: { datas: [{ accountNumber: ACCT, queryStatus: 'NoData', details: [] }] } }) });
          return true;
        }
        if (fn.name === 'pageDismissDetailDialog') { events.push('dismiss'); return null; }
        if (fn.name === 'pageComboboxCovered') return covered;
        return true;
      },
    };
    const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
    await cb.createCathay({ launch, loginPollMs: 1, pollMs: 1, settleQuietMs: 1, log: l => logs.push(l) }).sync(CFG).catch(() => undefined);
    return { events, logs };
  };
  const ok = await run();
  assert.deepEqual(ok.events.slice(0, 6), ['dismiss', 'ArrowDown', 'wait 4000', 'dismiss', 'click [data-cathay-combobox-control="period"]', 'wait 5000']);
  const blocked = await run({ covered: true });
  assert.ok(!blocked.events.some(e => e.startsWith('click')), '上面蓋著東西時不用滑鼠點');
  assert.ok(blocked.logs.some(l => l.includes('末四碼 9001') && l.includes('TimeoutError: Waiting failed: ****8901')), blocked.logs.join('\n'));
  assert.ok(blocked.logs.every(l => !l.includes('000012345678901')));
});

test('玉山 --full：36 個月每 3 個月 1 批共 12 批，由近而遠連續不重疊；送出 YYYYMMDD、記錄顯示 YYYY/MM/DD', async () => {
  const { snapshot } = await lib('esun.mjs'), { addDays, isoDate, shiftMonths, taipeiDate } = await lib('util.mjs'), bank = fakeEsun(), logs = [];
  await snapshot(bank.api, { full: true, log: l => logs.push(l) });
  assert.equal(bank.searches.length, 12);
  assert.equal(isoDate(bank.searches[0].endDate), taipeiDate());
  assert.equal(isoDate(bank.searches.at(-1).startDate), shiftMonths(taipeiDate(), -36));
  for (const [i, s] of bank.searches.entries()) {
    const start = isoDate(s.startDate), end = isoDate(s.endDate), span = (Date.parse(end) - Date.parse(start)) / 864e5;
    // clamping to a month's end can move a period by a few days
    assert.ok(span >= 85 && span <= 94, `${s.startDate}～${s.endDate}`);
    if (i) assert.equal(end, addDays(isoDate(bank.searches[i - 1].startDate), -1));
    assert.ok(logs.some(l => l.endsWith(`：${slash(start)}～${slash(end)}`)), `${start}～${end}`);
  }
});

test('玉山：不加 --full 送出近 3 個月的 YYYYMMDD', async () => {
  const { snapshot } = await lib('esun.mjs'), { taipeiDate } = await lib('util.mjs'), bank = fakeEsun();
  const from = new Date(); from.setMonth(from.getMonth() - 3);
  await snapshot(bank.api);
  assert.deepEqual(bank.searches.map(s => [s.startDate, s.endDate]), [[compact(taipeiDate(from)), compact(taipeiDate())]]);
});

test('玉山：第 2 頁起改呼叫 continueQueryTWTransactionDetail，讀 resultBody.detailListData', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs');
  const groups = (n, title) => [{ detailInfo: Array.from({ length: n }, (_, i) => ({ txDate: compact(daysAgo(1)), amount: '10', debitCredit: 'DR', detailTitle: `${title}${i}` })) }];
  const ok = resultBody => ({ resultCode: '0000', resultBody });
  for (const full of [false, true]) {
    const bank = fakeEsun({
      search: i => (i === 0 ? ok({ queryDeptTxDtlResult: { detailListData: groups(100, '首頁') } }) : esunNone),
      // page 2 has the groups directly in resultBody, page 3 in the nested place
      more: i => (i === 0 ? ok({ detailListData: groups(100, '次頁') }) : ok({ queryDeptTxDtlResult: { detailListData: groups(3, '末頁') } })),
    });
    const snap = await snapshot(bank.api, { full }), first = bank.searches[0];
    assert.deepEqual(bank.continues.map(c => [c.startIndex, c.startDate, c.endDate, c.account, c.count]), [101, 201].map(n => [n, first.startDate, first.endDate, first.account, 100]));
    assert.ok(bank.continues.every(c => c.path.endsWith('/home/continueQueryTWTransactionDetail')));
    assert.ok(bank.searches.every(s => s.startIndex === 1), '首頁只用 query 端點');
    const desc = parseEsun(snap, { full }).tx.map(t => t.desc);
    assert.deepEqual(['首頁', '次頁', '末頁'].map(x => desc.filter(d => d.startsWith(x)).length), [100, 100, 3]);
  }
});

test('玉山 --full：舊批次 0999 時重設流程重試一次；仍失敗記下銀行說明；最新一批失敗也記錄', async () => {
  const { snapshot } = await lib('esun.mjs');
  const bad = { resultCode: '0999', resultDescription: '查詢區間錯誤 12345678901234' };
  const run = async search => {
    const bank = fakeEsun({ search }), calls = [], logs = [], portal = bank.api.portal;
    bank.api.portal = (p, b, r) => { calls.push([p.split('/').at(-1), Boolean(r)]); return portal(p, b, r); };
    await snapshot(bank.api, { full: true, log: l => logs.push(l) });
    return { bank, calls, logs };
  };
  const once = await run(i => (i === 1 ? bad : undefined));
  assert.equal(once.bank.searches.length, 13); assert.deepEqual(once.bank.searches[2], once.bank.searches[1]);
  const second = once.calls.map(c => c[0]).indexOf('queryTWTransactionDetail') + 1;
  assert.deepEqual(once.calls.slice(second, second + 4), [['queryTWTransactionDetail', false], ['init', true], ['preQueryTWTransactionDetail', false], ['queryTWTransactionDetail', false]]);
  assert.ok(!once.logs.some(l => l.includes('停止往更舊查詢')));
  const twice = await run(i => (i >= 1 ? bad : undefined));
  assert.equal(twice.bank.searches.length, 3);
  assert.ok(twice.logs.some(l => l.includes('停止往更舊查詢（0999 查詢區間錯誤 …1234）')));
  const newest = await run(i => (i === 0 ? bad : undefined));
  assert.ok(newest.logs.some(l => l.includes('明細查詢回傳 0999 查詢區間錯誤 …1234，改用預查明細')));
  assert.equal(newest.bank.searches.length, 12, '最新一批不重試');
});

test('玉山：txnFlowToken 在最外層或 header 都會記下，空值不覆蓋', async () => {
  const { postPortal } = await lib('esun.mjs'), saved = { window: globalThis.window, fetch: globalThis.fetch };
  const replies = [{ header: { txnFlowToken: 'H1' } }, { header: { txnFlowToken: '' } }, { txnFlowToken: 'T2' }], sent = [];
  try {
    globalThis.window = { mibApiService: { uuid: 'u' } };
    globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body).header.txnFlowToken); return { status: 200, text: async () => JSON.stringify(replies.shift()) }; };
    const page = { evaluate: (fn, ...args) => fn(...args) };
    for (let i = 0; i < 3; i++) await postPortal(page, 'x', {});
    assert.deepEqual(sent, ['', 'H1', 'H1']); assert.equal(globalThis.window.mibApiService.txnFlowToken, 'T2');
  } finally { globalThis.window = saved.window; globalThis.fetch = saved.fetch; }
});

test('中信：錯誤訊息保留原句並附上端點、錯誤代碼與遮罩過的說明；記錄登入與讀取步驟', async () => {
  const { createCtbc } = await lib('ctbc.mjs');
  const failing = (resource, reply) => { const bank = fakeCtbc(); return async (url, init) => (String(init.body).includes(resource) ? { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(reply) } : bank.fetcher(url, init)); };
  const fail = async (resource, reply) => { const logs = []; const e = await createCtbc({ fetcher: failing(resource, reply), log: l => logs.push(l) }).sync(ctbcCfg).then(() => assert.fail('應該失敗'), x => x); return { e, logs }; };
  const login = await fail('/twrbm-general/ot001/010', { sys: 'SVC', code: '9999', desc: '系統維護中' });
  assert.equal(login.e.message, '中國信託資料同步暫時無法完成（twrbm-general/ot001/010：SVC/9999 系統維護中）。'); assert.equal(login.e.name, 'BankError');
  assert.deepEqual(login.logs, ['中國信託：登入中']);
  const dep = await fail('/twrbm-deposit/qu001/010', { statusCode: 'E500', message: `客戶 A123456789 帳號 123456789012 ${'長'.repeat(100)}` });
  assert.match(dep.e.message, /^中國信託資料同步暫時無法完成（twrbm-deposit\/qu001\/010：E500 客戶 \[身分證已遮罩\] 帳號 \[號碼已遮罩\] 長+）。$/);
  assert.ok(dep.e.message.length < 130); assert.deepEqual(dep.logs, ['中國信託：登入中', '中國信託：讀取存款與信用卡']);
  assert.equal((await fail('/twrbm-deposit/qu001/010', { success: false })).e.message, '中國信託資料同步暫時無法完成。');
});

test('中信：錯誤訊息是 HTML 時先去掉標籤與 &nbsp;，再遮罩號碼並截短', async () => {
  const { createCtbc } = await lib('ctbc.mjs');
  const fail = async (resource, desc) => {
    const bank = fakeCtbc(), fetcher = async (url, init) => (String(init.body).includes(resource) ? { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ sys: 'SVC', code: '0131', desc }) } : bank.fetcher(url, init));
    return createCtbc({ fetcher }).sync(ctbcCfg).then(() => assert.fail('應該失敗'), x => x.message);
  };
  assert.equal(await fail('/twrbm-general/ot001/010', '<p style="text-align:center">&nbsp;</p>\n<p style="text-align:center"><span style="color:#c00">請更新 App 至最新版本</span>&#160;</p>'),
    '中國信託資料同步暫時無法完成（twrbm-general/ot001/010：SVC/0131 請更新 App 至最新版本）。');
  assert.equal(await fail('/twrbm-deposit/qu001/010', '<div>客戶&nbsp;A12345<b>6789</b> 帳號&#160;1234<span>5678</span>&NBSP;9012</div>'),
    '中國信託資料同步暫時無法完成（twrbm-deposit/qu001/010：SVC/0131 客戶 [身分證已遮罩] 帳號 [號碼已遮罩]）。');
  assert.equal(await fail('/twrbm-deposit/qu001/010', '<p>&nbsp;</p>'), '中國信託資料同步暫時無法完成（twrbm-deposit/qu001/010：SVC/0131）。');
});

test('中信：送出的 App 版本是 5.2.30、網頁版本是 (1117)', async () => {
  const { createCtbc } = await lib('ctbc.mjs'), bank = fakeCtbc(), bodies = [];
  const fetcher = (url, init) => { if (String(url).includes('ebmwResource')) bodies.push(JSON.parse(init.body)); return bank.fetcher(url, init); };
  await createCtbc({ fetcher }).sync(ctbcCfg);
  assert.ok(bodies.length > 1);
  for (const b of bodies) assert.deepEqual([b.appVer, b.webVer], ['5.2.30', '(1117)']);
  assert.equal(bodies.find(b => b.resource === '/twrbm-general/ot001/010').rqData.version, '5.2.30');
});

const spBusy = [{ Header: 'FAIL', Message: '系統忙線中，請稍後再試[E]', SubInfo: [] }];
function spRun(busy) {
  const bank = fakeSinopac(), paths = [], logs = []; let raw;
  const count = n => paths.filter(p => p === n).length;
  const fetch = async (url, init) => {
    const name = new URL(url).pathname.split('/').at(-1); paths.push(name);
    return busy(name, count(name)) ? { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(spBusy) } : bank.fetch(url, init);
  };
  const run = async () => (await lib('sinopac.mjs')).createSinopac({ launch: bank.launch, fetch, loginPollMs: 1, retryDelayMs: 0, postLoginWaitMs: 0, log: l => logs.push(l), onRaw: d => { raw = d; } }).sync(CFG, NOW);
  return { run, logs, raw: () => raw, count };
}

test('永豐：系統忙線重試最多 2 次後成功', async () => {
  const { readSinopacResponse, API } = await lib('sinopac.mjs');
  assert.throws(() => readSinopacResponse(API.depositAccounts, { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(spBusy) }), e => e.transient === true && e.code === 'SINOPAC_BUSY');
  const t = spRun((n, i) => n === 'ws_bankbal.ashx' && i <= 2), r = await t.run();
  assert.equal(t.count('ws_bankbal.ashx'), 3); assert.deepEqual(r.accounts.map(a => a.type), ['bank', 'card']);
  assert.equal(t.logs.filter(l => l === '永豐銀行：存款總覽 暫時忙線，稍後重試…').length, 2);
});

test('永豐：存款或信用卡其中一項失敗仍保留另一項；兩項都失敗才整次失敗（拋出第一個錯誤）', async () => {
  const dep = spRun(n => n === 'ws_bankbal.ashx'), a = await dep.run();
  assert.equal(dep.count('ws_bankbal.ashx'), 3); assert.deepEqual(a.accounts.map(x => x.type), ['card']);
  assert.deepEqual(Object.keys(dep.raw()), ['creditCard']);
  assert.ok(dep.logs.some(l => l.startsWith('永豐銀行：存款讀取失敗，已略過（') && l.includes('系統忙線中')));
  const card = spRun(n => n === 'ws_cardsum.ashx'), b = await card.run();
  assert.deepEqual(b.accounts.map(x => x.type), ['bank']); assert.deepEqual(Object.keys(card.raw()), ['deposits']);
  const both = spRun(n => n === 'ws_bankbal.ashx' || n === 'ws_cardsum.ashx');
  await assert.rejects(both.run(), /存款總覽.*系統忙線中/); assert.equal(both.raw(), undefined);
});

test('永豐：存款失敗又沒有信用卡時不存空的帳戶清單，回報存款錯誤', async () => {
  const { createSinopac } = await lib('sinopac.mjs'), bank = fakeSinopac();
  const reply = o => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(o) });
  const fetch = async (url, init) => (url.includes('ws_bankbal') ? reply(spBusy) : url.includes('ws_cardsum') ? reply([{ Header: 'FAIL', Message: '您目前無有效信用卡', SubInfo: [] }]) : bank.fetch(url, init));
  await assert.rejects(createSinopac({ launch: bank.launch, fetch, loginPollMs: 1, retryDelayMs: 0, postLoginWaitMs: 0 }).sync(CFG, NOW), /系統忙線中/);
});

test('永豐登入：帶入帳密前與取 Cookie 前都等頁面載入完成（逾時也繼續）', async () => {
  const { createSinopac } = await lib('sinopac.mjs'), bank = fakeSinopac(), events = [];
  const launch = async () => {
    const got = await bank.launch(), { page } = got, { evaluate, cookies } = page;
    page.waitForFunction = async fn => { events.push(String(fn).includes("'complete'") ? 'ready' : 'other'); throw new Error('timeout'); };
    page.evaluate = (fn, arg) => { if (arg) events.push('fill'); return evaluate(fn, arg); };
    page.cookies = () => { events.push('cookies'); return cookies(); };
    return got;
  };
  const start = Date.now();
  await createSinopac({ launch, fetch: bank.fetch, loginPollMs: 1, postLoginWaitMs: 30 }).sync(CFG, NOW);
  assert.deepEqual(events, ['ready', 'fill', 'ready', 'cookies']); assert.ok(Date.now() - start >= 25);
});

// ---- V26.148：玉山外幣明細、國泰公告等待、富邦逾時診斷 ----
test('玉山：外幣明細只有 date（沒有 txDate／txTime）、金額有小數、用 remark／additionalRemark；臺幣的 key 不變', async () => {
  const { parseEsun } = await lib('esun.mjs'), day = daysAgo(1), at = `${slash(day)} 08:09:10`;
  const fx = (currency, amount, more) => ({ date: at, amount, currency, debitCredit: 'CR', detailTitle: '利息', balance: '10', ...more });
  const dep = (currency, details) => ({ accountNo: '99999999999999', currency, balance: 10, details });
  const raw = {
    hasCard: false,
    tw: [{ accountNo: '12345678901234', currency: 'TWD', balance: 1, details: [
      { txDate: slash(day), txTime: '12:34:56', date: `${slash(day)} 12:34:56`, amount: '1,000', debitCredit: 'DR', detailTitle: '轉出', balance: '5', passbookRemark: ' 房租 ', additionalRemark: '另註', remark: '別的' },
      { txDate: slash(day), txTime: '13:00:00', amount: '20', debitCredit: 'CR', detailTitle: '存入', balance: '25', passbookRemark: '', additionalRemark: '附註' },
    ] }],
    fr: [dep('GBP', [fx('GBP', '0.45', { remark: '活存息' }), fx('GBP', '0.00')]), dep('JPY', [fx('JPY', '125', { additionalRemark: '附加', remark: '備註' }), fx('JPY', '-3.5', { debitCredit: 'DR' })])],
  };
  const { tx } = parseEsun(raw), by = c => tx.filter(t => t.currency === c);
  assert.deepEqual(by('GBP').map(t => [t.date, t.time, t.amount, t.party]), [[day, '08:09', 0.45, '活存息']], '0 元的列略過');
  assert.deepEqual(by('JPY').map(t => [t.amount, t.party]), [[125, '附加'], [-3.5, undefined]]);
  assert.equal(by('GBP')[0].key, `esun-dep:${day}:08:09:99999999999999:GBP:利息:0.45:10:活存息:1`);
  assert.deepEqual(by('TWD').map(t => [t.key, t.time, t.amount, t.party]), [
    [`esun-dep:${day}:12:34:56:12345678901234:TWD:轉出:-1000:5: 房租 :1`, '12:34', -1000, '房租'],
    [`esun-dep:${day}:13:00:00:12345678901234:TWD:存入:20:25::1`, '13:00', 20, '附註'],
  ]);
});

test('玉山 --full：改用預查清單時，只有 date 的外幣明細依各批期間篩選，舊批次不重複', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs'), recent = daysAgo(1), bank = fakeEsun(), portal = bank.api.portal;
  const detail = { date: `${slash(recent)} 01:02:03`, amount: '0.45', currency: 'USD', debitCredit: 'CR', detailTitle: '外幣預查' };
  bank.api.portal = async (p, b, r) => {
    if (p.endsWith('preQueryFRTransactionDetail')) return { resultCode: '0000', resultBody: { demandDeptAcc: '99999999999999', currInfoList: [{ currency: 'USD', totalAmount: 1 }], queryDeptTxDtlResult: { detailListData: [{ detailInfo: [detail] }] } } };
    if (p.endsWith('queryFRTransactionDetail')) return { resultCode: 'E001' };
    return portal(p, b, r);
  };
  const snap = await snapshot(bank.api, { full: true });
  assert.equal(snap.fr[0].details.length, 1);
  assert.deepEqual(parseEsun(snap, { full: true }).tx.filter(t => t.currency === 'USD').map(t => t.amount), [0.45]);
});

// A detail page with a notice over its menus; the user closes it by the `closeAfter`-th check (never when undefined).
async function cathayNotice({ text, label = '確定', closeAfter, dialogWaitMs = 40 }) {
  const cb = await lib('cathay.mjs'), ACCT = '12345678909001', logs = [], listeners = {}, queries = [];
  const target = button({ text: label }), dialog = cathayDialog(text, [target]); let url = cb.LOGIN_URL, checks = 0, open = true;
  const emit = (ev, x) => (listeners[ev] || []).slice().forEach(f => f(x));
  const query = days => {
    queries.push(days);
    const req = { method: () => 'POST', url: () => cb.API.depositTx, postData: () => JSON.stringify({ content: { queryFilters: [{ accountNumber: ACCT, startDate: daysAgo(days - 1), endDate: daysAgo(0) }] } }) };
    const details = [{ txnDateTime: `${daysAgo(1)}T10:00:00`, expendAmt: 10, description: `近${days}天` }];
    emit('request', req); emit('response', { request: () => req, status: () => 200, json: async () => ({ returnCode: '0000', content: { datas: [{ accountNumber: ACCT, queryStatus: 'Success', details }] } }) });
    return true;
  };
  const page = {
    goto: async u => { url = u; if (![cb.LOGIN_URL, cb.DEPOSIT_OVERVIEW_URL, cb.LOGOUT_URL].includes(u)) throw new Error('略過'); },
    url: () => (url === cb.LOGIN_URL ? `${cb.ORIGIN}/MyBank/Quicklinks/Home` : url),
    waitForSelector: async () => {}, waitForFunction: async () => {}, focus: async () => {}, click: async () => {}, keyboard: { press: async () => {} },
    on: (ev, f) => { (listeners[ev] ||= []).push(f); }, off: (ev, f) => { listeners[ev] = (listeners[ev] || []).filter(x => x !== f); },
    evaluate: async fn => {
      // the two dialog functions run for real, with only `document` around them
      if (fn.name === 'pageDismissDetailDialog' || fn.name === 'pageNoDialog') {
        if (fn.name === 'pageNoDialog' && ++checks >= closeAfter) open = false;
        const saved = globalThis.document; globalThis.document = { querySelectorAll: () => (open ? [dialog] : []) };
        try { return fn(); } finally { globalThis.document = saved; }
      }
      if (fn.name === 'pageScrapeDomAccounts') return { accounts: [{ acctNo: ACCT, balance: 1 }], unparsedCount: 0 };
      if (fn.name === 'pageClickAccountButton') return query(30);
      if (fn.name === 'pageClickQueryButton') return query(90);
      return true;
    },
  };
  const launch = async () => ({ browser: { connected: true }, page, close: async () => {} });
  const result = await cb.createCathay({ launch, loginPollMs: 1, pollMs: 1, settleQuietMs: 1, dialogWaitMs, log: l => logs.push(l) }).sync(CFG);
  return { result, logs, queries, clicks: target.clicks, checks };
}

test('國泰世華：登入／驗證／轉帳公告一律不按，等使用者關閉後照常查詢所選期間', async () => {
  for (const word of ['登入', '驗證', '轉帳']) {
    const r = await cathayNotice({ text: `請注意${word}安全`, closeAfter: 3, dialogWaitMs: 5000 });
    assert.equal(r.clicks, 0, word); assert.equal(r.checks, 3, word);
    assert.deepEqual(r.queries, [30, 90]); assert.deepEqual(r.result.tx.map(t => t.desc), ['近90天']);
    assert.ok(r.logs.some(l => l.includes('不會替你操作') && l.includes('等待最多 5 秒')), r.logs.join('\n'));
  }
});

test('國泰世華：公告逾時未關閉時不按任何按鈕，保留開啟明細頁時的近 30 天交易', async () => {
  for (const [text, label, message] of [['請完成驗證', '確定', '不會替你操作'], ['活動公告', '立即升級', '找不到可關閉的按鈕，畫面上的按鈕：立即升級']]) {
    const r = await cathayNotice({ text, label });
    assert.equal(r.clicks, 0); assert.ok(r.checks > 1, '持續檢查到逾時');
    assert.deepEqual(r.queries, [30]); assert.deepEqual(r.result.tx.map(t => t.desc), ['近30天']);
    assert.ok(r.logs.some(l => l.includes(message)), r.logs.join('\n'));
    assert.ok(r.logs.some(l => l.includes('末四碼 9001') && l.includes('近 30 天') && l.includes('公告尚未關閉')), r.logs.join('\n'));
  }
});

test('台北富邦：功能頁逾時時記下 txnFrame 實際停在的路徑（不含參數與 session）；沒有選單連結時註明', async () => {
  const { createFubon, PAGES } = await lib('fubon.mjs');
  const run = async opts => {
    const bank = fakeFubon(opts), logs = [];
    await createFubon({ ...bank.options, pageTimeoutMs: 30, log: l => logs.push(l) }).sync(CFG, NOW);
    return logs.find(l => l.includes('信用卡未出帳消費讀取失敗'));
  };
  const away = '/B2C/common/Error.faces;jsessionid=SECRET1';
  const unlinked = await run({ land: to => (to.pathname === PAGES.cardUnbilled.path ? `${away}?id=A123456789` : undefined) });
  assert.ok(unlinked.includes('（CCCQU004_Home.faces；無連結；目前停在 /B2C/common/Error.faces）'), unlinked);
  assert.doesNotMatch(unlinked, /SECRET1|A123456789|jsessionid/);
  const links = { [PAGES.cardUnbilled.menuId]: 'https://ebank.taipeifubon.com.tw/B2C/dispatcher?ParamValue=SECRET2' };
  const linked = await run({ links, land: to => (to.pathname === '/B2C/dispatcher' ? `${away}?id=A123456789` : undefined) });
  assert.ok(linked.includes('（CCCQU004_Home.faces；目前停在 /B2C/common/Error.faces）'), linked);
  assert.doesNotMatch(linked, /SECRET|A123456789/);
});

// ---- V26.150：重複明細與富邦未出帳頁 ----
test('buildFeed：丟掉內容相同但 id 已換掉的舊明細；fresh 內相同的多筆與其他舊紀錄保留', async () => {
  const { buildFeed, cleanTx } = await lib('feed.mjs'), base = { source: 'taishin', name: '台新', now: NOW };
  const row = (key, more) => ({ key, acct: 'a', date: '2026-11-27', time: '16:13', amount: -35137, currency: 'TWD', desc: '轉帳', party: '房租', ...more });
  const atm = key => row(key, { time: '09:00', amount: -2000, desc: 'ATM提款', party: undefined });
  // one field apart from the fresh row: each is another transaction and stays
  const others = [{ acct: 'b' }, { date: '2026-11-26' }, { time: '16:14' }, { time: undefined }, { amount: -35138 }, { currency: 'USD' }, { desc: '扣款' }, { party: '水費' }, { party: undefined }]
    .map((more, i) => row(`other${i}`, more));
  const old = row('history', { date: '2025-01-05', desc: '舊紀錄' });
  const first = buildFeed(null, { ...base, full: true, result: { accounts: [], tx: [row('stale'), atm('stale-atm'), old, ...others] } });
  const next = buildFeed(first, { ...base, result: { accounts: [], tx: [row('settled'), ...[1, 2, 3, 4].map(n => atm(`atm${n}`))] } });
  const idOf = t => cleanTx('taishin', t).id, ids = feed => new Set(feed.bank.tx.map(t => t.id)), before = ids(first), after = ids(next);
  for (const gone of [row('stale'), atm('stale-atm')]) { assert.ok(before.has(idOf(gone))); assert.equal(after.has(idOf(gone)), false); }
  for (const t of [old, ...others]) assert.ok(after.has(idOf(t)), t.key);
  assert.equal(next.bank.tx.filter(t => t.desc === 'ATM提款').length, 4);
  assert.equal(next.bank.tx.length, 1 + 4 + 1 + others.length);
});

test('聯邦：未結帳期別回傳上一期帳單時，同一帳單的明細只收一次（含舊的 raw 快照）', async () => {
  const { createUbot, parseUbot } = await lib('ubot.mjs');
  const charge = (txAmt, txDesc) => ({ cardNo: '1111', txAmt, effectDate: '20261020', txDesc });
  const CardList = [charge('142', '超商'), charge('1323', '加油'), charge('50', '停車'), charge('50', '停車')];
  const statement = ubOk({ CardHeader: { stmtDate: '20261101' }, CardList });
  const answer = (p, b) => (p === '/IBKF020101' ? ubOk({ DateList: ['2026/12', '2026/11'] }) : p === '/IBKF020102' ? statement : undefined);
  const amounts = r => r.tx.filter(t => t.key.startsWith('ubot-card:')).map(t => t.amount).sort((a, b) => a - b);
  const once = [-1323, -142, -50, -50]; // two equal charges on one statement are both real
  for (const full of [false, true]) {
    const bank = fakeUbot({ answer }); let raw;
    const r = await createUbot({ launch: bank.launch, loginPollMs: 1, full, onRaw: d => { raw = d; } }).sync(CFG, NOW);
    assert.equal(raw.card.bills.length, 1, `full ${full}`); assert.deepEqual(amounts(r), once);
    assert.equal(bank.of('/IBKF020102').length, full ? 3 : 2, '清單內的期別照查，推算期別遇到重複就停');
  }
  // the same statement date with other rows is still the same statement
  const changed = fakeUbot({ answer: (p, b) => (p === '/IBKF020102' && b.date === '2026/11' ? ubOk({ CardHeader: { stmtDate: '20261101' }, CardList: [charge('142', '超商（更新）')] }) : answer(p, b)) });
  assert.deepEqual(amounts(await createUbot({ launch: changed.launch, loginPollMs: 1 }).sync(CFG, NOW)), once);
  // without a statement date only identical content counts as a repeat
  const undated = fakeUbot({ answer: (p, b) => (p === '/IBKF020102' ? ubOk({ CardHeader: {}, CardList }) : answer(p, b)) });
  assert.deepEqual(amounts(await createUbot({ launch: undated.launch, loginPollMs: 1 }).sync(CFG, NOW)), once);
  // a raw snapshot saved before this fix: both bills are there, in whatever date format
  for (const second of ['20261101', '2026/11/01', '1151101']) {
    const saved = { card: { hasCreditCard: true, bills: ['20261101', second].map((stmtDate, i) => ({ date: ['2026/12', '2026/11'][i], payload: ubOk({ CardHeader: { stmtDate, finCharge: '7' }, CardList }) })) } };
    assert.deepEqual(amounts(parseUbot(saved, NOW)), [-1323, -142, -50, -50, -7], second);
  }
});

// The frame check as the browser would run it, with only these page globals around it.
function fbFrameState(fn, args, { readyState = 'complete', form = false, text = '', deny } = {}) {
  const saved = { window: globalThis.window, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  Object.assign(globalThis, {
    window: {}, getComputedStyle: el => ({ display: el.display, visibility: 'visible' }),
    document: { readyState, body: { innerText: text }, scripts: [], querySelector: () => (form ? {} : null), querySelectorAll: () => [], getElementById: id => (id === 'deny' && deny ? { display: deny } : null) },
  });
  try { return fn(...args); } finally { Object.assign(globalThis, saved); }
}

test('台北富邦：未出帳消費頁沒有 form1 也能讀（查無資料、金額欄位或拒絕訊息）；其他頁仍需要 form1', async () => {
  const { createFubon, PAGES } = await lib('fubon.mjs');
  const run = async dom => {
    const seen = [], logs = []; let check, raw;
    const bank = fakeFubon({
      frameState: (fn, args, current) => {
        seen.push([current, args[1]]); check = fn;
        return current === PAGES.cardUnbilled.path ? fbFrameState(fn, args, dom) : undefined;
      },
    });
    await createFubon({ ...bank.options, pageTimeoutMs: 30, log: l => logs.push(l), onRaw: d => { raw = d; } }).sync(CFG, NOW);
    return { seen, check, raw, failed: logs.find(l => l.includes('信用卡未出帳消費讀取失敗')) };
  };
  const empty = await run({ text: '查無未出帳消費' });
  assert.equal(empty.failed, undefined); assert.match(empty.raw.card.unbilledHtml, /查無未出帳消費/);
  for (const [path, marker] of empty.seen) assert.equal(marker === 'unbilled', path === PAGES.cardUnbilled.path, path);
  for (const dom of [{ text: '臺幣加總金額 0' }, { text: '消費卡號後四碼' }, { form: true }]) assert.equal((await run(dom)).failed, undefined, JSON.stringify(dom));
  for (const dom of [{ text: '查無未出帳消費', readyState: 'interactive' }, { text: '系統處理中' }, { deny: 'none' }]) assert.match((await run(dom)).failed, /沒有在期限內載入/, JSON.stringify(dom));
  assert.equal(fbFrameState(empty.check, ['flag', 'unbilled'], { deny: 'block' }).ready, true, '拒絕訊息交給 #deny 檢查處理');
  for (const marker of [null, 'transactionAccounts']) {
    assert.equal(fbFrameState(empty.check, ['flag', marker], { text: '查無未出帳消費', deny: 'block' }).ready, false);
    assert.equal(fbFrameState(empty.check, ['flag', marker], { form: true }).ready, true);
  }
});
