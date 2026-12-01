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

test('永豐 --full：存款 24 個月分 8 批、帳單往前 12 期，解析保留舊明細；不加 --full 不變', async () => {
  const { createSinopac, parseSinopac } = await lib('sinopac.mjs');
  const normal = fakeSinopac();
  await createSinopac({ launch: normal.launch, fetch: normal.fetch, loginPollMs: 1 }).sync(CFG, NOW);
  assert.deepEqual(normal.deposits, ['20260830']); assert.deepEqual(normal.bills, ['default', '202610', '202609']);
  const bank = fakeSinopac(); let raw;
  const r = await createSinopac({ launch: bank.launch, fetch: bank.fetch, loginPollMs: 1, full: true, onRaw: d => { raw = d; } }).sync(CFG, NOW);
  assert.equal(bank.deposits.length, 8); assert.equal(bank.deposits.at(-1), '20241130');
  assert.equal(bank.bills.length, 12); assert.equal(bank.bills.at(-1), '202512'); assert.equal(new Set(bank.bills).size, 12);
  assert.equal(r.tx.length, 8); assert.equal(parseSinopac(raw, NOW).tx.length, 1);
  assert.equal(r.accounts.find(a => a.type === 'card').bill.period, '2026-11');
});

test('永豐 --full：連續 2 批空資料或較舊批次報錯就停；解析不出帳單 2 期就停；登入失效整次停止', async () => {
  const { createSinopac } = await lib('sinopac.mjs');
  const run = bank => createSinopac({ launch: bank.launch, fetch: bank.fetch, loginPollMs: 1, full: true }).sync(CFG, NOW);
  const empty = fakeSinopac({ deposit: i => (i >= 2 ? spEmpty : undefined), bill: m => (m !== 'default' && m < '202609' ? [{ Header: 'FAIL', Message: '查無消費紀錄', SubInfo: [] }] : undefined) });
  assert.equal((await run(empty)).tx.length, 2); assert.equal(empty.deposits.length, 4); assert.deepEqual(empty.bills.slice(3), ['202608', '202607']);
  const refused = fakeSinopac({ deposit: i => (i === 2 ? [{ Header: 'FAIL', Message: '超過查詢期間', SubInfo: [] }] : undefined), bill: m => (m === '202607' ? [{ Header: 'FAIL', Message: '無法查詢', SubInfo: [] }] : undefined) });
  assert.equal((await run(refused)).tx.length, 2); assert.equal(refused.deposits.length, 3); assert.equal(refused.bills.at(-1), '202607');
  await assert.rejects(run(fakeSinopac({ deposit: i => (i === 3 ? [{ Header: 'TIMEOUT', SubInfo: [] }] : undefined) })), e => e.needUser && e.code === 'SINOPAC_SESSION');
  await assert.rejects(run(fakeSinopac({ deposit: i => (i === 0 ? [{ Header: 'FAIL', Message: '系統錯誤', SubInfo: [] }] : undefined) })), /系統錯誤/);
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
function fakeEsun({ search } = {}) {
  const searches = [], history = [];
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
      return { resultCode: '0000' };
    },
  };
  return { api, searches, history };
}
const esunNone = { resultCode: '0000', resultBody: { queryDeptTxDtlResult: { detailListData: [] } } };

test('玉山 --full：存款分 8 批、信用卡分頁放寬為 24；不加 --full 是單批與 8 頁；parseEsun 保留舊明細', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs');
  const normal = fakeEsun(); await snapshot(normal.api);
  assert.deepEqual([normal.searches.length, normal.history.length], [1, 8]);
  const bank = fakeEsun(), snap = await snapshot(bank.api, { full: true });
  assert.deepEqual([bank.searches.length, bank.history.length], [8, 24]);
  assert.deepEqual(Object.keys(bank.searches[1]).sort(), ['account', 'count', 'customerInputHashtag', 'endDate', 'startDate', 'startIndex']);
  assert.match(bank.searches[1].startDate, /^\d{4}\/\d{2}\/\d{2}$/);
  assert.equal(parseEsun(snap, { full: true }).tx.length, 8);
  assert.ok(parseEsun(snap).tx.length < 8);
});

test('玉山 --full：較舊批次失敗或連續 2 批空資料就停，不用預查清單頂替舊批次', async () => {
  const { snapshot, parseEsun } = await lib('esun.mjs');
  const run = async search => { const bank = fakeEsun({ search }), snap = await snapshot(bank.api, { full: true }); return { n: bank.searches.length, desc: parseEsun(snap, { full: true }).tx.map(t => t.desc) }; };
  assert.deepEqual(await run(i => (i === 2 ? { resultCode: 'E001' } : undefined)), { n: 3, desc: ['批0', '批1'] });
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
function fakeFubon({ query, bills = 12, billFails } = {}) {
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
      case 'pageReplaceSrc': current = new URL(args[1]).pathname; period = '1'; return true;
      case 'pageHtml': return html();
      case 'pageFrameState': return { ready: true, stale: false, marker: true };
      case 'pageDenied': return '';
      case 'pageMenuHrefs': return {};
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
