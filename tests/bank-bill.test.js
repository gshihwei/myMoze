// 銀行同步帳單 → 信用卡帳單通知 tests (V27.8.0)
'use strict';
const { bundle, test, assert } = require('./_bundle.js');
const feed = bill => ({ id: '__bank_esun__', kind: 'prefs', bank: { source: 'esun', name: '玉山', ok: true, tx: [], accounts: [
  { id: 'esun:card', name: '玉山信用卡', type: 'card', currency: 'TWD', balance: -3000, bill },
  { id: 'esun:tw', name: '玉山活存', type: 'bank', currency: 'TWD', balance: 1000 }] } });
const base = bill => ({ categories: [feed(bill)], projects: [], loans: [], budgets: [], recurring: [],
  accounts: [{ id: 'c', name: '卡', type: 'card', balance: -500, limit: 9999, statement: 15, due: 5, payFrom: 'b', bankLink: 'esun:card' }, { id: 'b', name: '活存', type: 'bank', balance: 5000, bankLink: 'esun:tw' }],
  transactions: [{ id: 't0', date: '2026-10-01', kind: 'expense', amount: 800, account: 'c', name: 'old' }, { id: 't', date: '2026-11-01', kind: 'expense', amount: 500, account: 'c', name: 'x' }] });
const BILL = { amount: 3000, min: 300, due: '2026-12-10', closing: '2026-11-15', period: '2026-11', paid: false };

test('有銀行帳單時：金額、截止日用銀行的，較舊的期數不再另列', () => {
  const { J } = bundle(base(BILL)), l = J("billNotices('2026-11-25')");
  assert.equal(l.length, 1); const b = l[0];
  assert.equal(b.src, 'bank'); assert.equal(b.owed, 3000); assert.equal(b.due, '2026-12-10'); assert.equal(b.min, 300); assert.equal(b.calc, 500); assert.equal(b.days, 15);
});
test('銀行顯示已繳 → 沒有通知；在帳小簿記的繳款會扣掉', () => {
  assert.equal(bundle(base({ ...BILL, paid: true })).J("billNotices('2026-11-25').length"), 0);
  const { J, run } = bundle(base(BILL)), key = J("billNotices('2026-11-25')[0].key");
  run(`state.transactions.push({id:'p',date:'2026-11-28',kind:'transfer',cardPayment:true,account:'b',toAccount:'c',amount:1000,cardStatementKey:${JSON.stringify(key)}})`);
  assert.equal(J("billNotices('2026-11-30')[0].owed"), 2000);
});
test('沒有銀行帳單或對不上期數時，照帳小簿推算', () => {
  const l = bundle(base(undefined)).J("billNotices('2026-11-25')");
  assert.ok(l.every(b => !b.src)); assert.ok(l.some(b => b.owed === 500 && b.due === '2026-12-05'));
  assert.ok(bundle(base({ ...BILL, closing: '2025-01-15' })).J("billNotices('2026-11-25')").every(b => !b.src));
});
test('扣款帳戶餘額不足：取帳小簿與銀行餘額較低者', () => {
  const { J } = bundle(base(BILL));
  const g = J("payShortList('2026-12-08').map(g=>[g.account.id,g.need,g.balance,g.short])");
  assert.deepEqual(g, [['b', 3000, 1000, 2000]]);
  const h = J("billExtraHTML(billNotices('2026-11-25')[0], new Map())");
  assert.ok(h.includes('最低應繳') && h.includes('帳小簿推算') && h.includes('不夠繳'));
});
test('銀行同步頁顯示最低應繳與結帳日', () => {
  const { J } = bundle(base(BILL)), h = J("bankAcctHTML(bankFeeds()[0], bankFeeds()[0].accounts[0], new Map())");
  assert.ok(h.includes('本期帳單') && h.includes('最低應繳') && h.includes('結帳') && h.includes('前繳'));
});
test('信用卡明細頁：同一期顯示銀行帳單區塊，其他期不顯示', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 20, 12) }); // 固定在截止日前，否則過了 12/10 會變成「已逾期」
  const { J } = bundle(base(BILL));
  assert.ok(J("!!cardViewBank(acct('c'),{start:'2026-10-16',end:'2026-11-15'})")); assert.ok(!J("!!cardViewBank(acct('c'),{start:'2026-11-16',end:'2026-12-15'})"));
  const h = J("cardViewBankHTML(acct('c'),cardViewBank(acct('c'),{start:'2026-10-16',end:'2026-11-15'}),{paid:1000,payable:500})");
  assert.ok(h.includes('玉山帳單') && h.includes('最低應繳') && h.includes('結帳日') && h.includes('繳款截止') && h.includes('扣掉已繳還要繳') && h.includes('帳小簿推算應繳') && h.includes('部分繳款'));
  assert.ok(bundle(base({ ...BILL, paid: true })).J("cardViewBankHTML(acct('c'),cardViewBank(acct('c'),{start:'2026-10-16',end:'2026-11-15'}),{paid:0,payable:3000})").includes('已繳清'));
});
