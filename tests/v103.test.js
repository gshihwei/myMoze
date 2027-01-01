// 信用帳戶頁 tests (V26.103)
'use strict';
const { bundle, test, assert } = require('./_bundle.js');
const st = () => ({ accounts: [{ id: 'b', name: 'B', type: 'bank', balance: 5000 }, { id: 'c', name: 'C', type: 'card', balance: -1000, limit: 9000, statement: 15, due: 5 }, { id: 'o', name: 'old', type: 'cash', balance: 7, archived: true, excludeNet: true }], categories: [{ id: 'f', name: 'F', icon: '🍜', kind: 'expense' }], projects: [], budgets: [], loans: [], recurring: [], transactions: [{ id: 't', kind: 'expense', amount: 1000, account: 'c', category: 'f', date: '2026-11-10', name: '<i>', time: '10:00', recon: true }] });
test('統計列與帳單分期分開顯示', () => {
  const b = bundle(st()); b.run("creditStatementOffset=0;var C=state.accounts[1];Date.now=()=>new Date(2026,10,25).getTime()"); const r = b.J("(()=>{const st=creditStmt(C,new Date(2026,10,25),0);return st})()"); assert.equal(r.owed, 1000);
  assert.equal(b.run("cardPayApply({kind:'transfer',toAccount:'c'}).cardPayment"), undefined); b.run("window.__cardPay={card:'c',key:'K'}"); assert.deepEqual(b.J("cardPayApply({kind:'transfer',toAccount:'c'})"), { kind: 'transfer', toAccount: 'c', cardPayment: true, cardStatementKey: 'K' }); assert.equal(b.run("cardPayApply({kind:'transfer',toAccount:'b'}).cardPayment"), undefined);
});
test('帳戶頁跳脫名稱、可匯出 CSV', () => { const b = bundle(st()); const h = b.run("cardViewHTML(state.accounts[1])"); assert.ok(!h.includes('<b><i>')); assert.match(h, /對帳筆數/); const c = b.run("acctCSV('c')"); assert.match(c, /2026-11-10/); assert.equal(c.split('\r\n').length, 2); });
test('封存分組與分組總額只算納入的', () => { const b = bundle(st()); const h = b.J("acctGroupsHTML([state.accounts[1]],['<i>c</i>'],[state.accounts[0],state.accounts[2]],['<i>b</i>','<i>o</i>'])"); assert.match(h, /封存 \(1\)/); b.run("prefsCache={...prefsDefaults(),groupTotal:'net'}"); assert.equal(b.run("acctTotalList(state.accounts,'groupTotal').length"), 2); });
test('預設日期用當地日期', () => { const b = bundle(st()); assert.equal(b.run('selectedDate===isoDate(new Date())'), true); });
const owe = (o, today) => {
  const s = st(); s.accounts[1] = { id: 'c', name: 'C', type: 'card', balance: -300, statement: 1, due: 16, bankLink: 'x:card' };
  s.transactions = [{ id: 'n', kind: 'expense', amount: 300, account: 'c', category: 'f', date: '2026-12-18', name: 'n' }]; Object.assign(s.accounts[1], o.card); s.transactions.push(...(o.tx || []));
  const b = bundle(s); b.run(`bankFeeds=()=>(${JSON.stringify(o.bill ? [{ source: 'x', name: 'X', tx: [], accounts: [{ id: 'x:card', type: 'card', currency: 'TWD', bill: o.bill }] }] : [])})`);
  return { b, r: b.J(`cardOwe(state.accounts[1],new Date(${today}))`) };
};
test('信用卡顯示未出帳金額：已出帳待繳分開算', () => {
  const paid = { amount: 150, closing: '2026-12-01', due: '2026-12-16', paid: true };
  assert.deepEqual(owe({ bill: paid }, '2026,11,20').r, { debt: 300, billed: 0, unbilled: 300, over: 0 });
  // 剛過結帳日、銀行還沒出新帳單：仍是未出帳；超過 7 天就改用推算的帳單
  assert.equal(owe({ bill: paid }, '2027,0,2').r.unbilled, 300);
  assert.equal(owe({ bill: paid }, '2027,0,12').r.billed, 300);
  const old = [{ id: 'p', kind: 'expense', amount: 150, account: 'c', category: 'f', date: '2026-11-12', name: 'p' }];
  assert.deepEqual(owe({ card: { balance: -450 }, tx: old, bill: { ...paid, paid: false } }, '2026,11,10').r, { debt: 450, billed: 150, unbilled: 300, over: 0 });
  assert.deepEqual(owe({ card: { balance: -450 }, tx: old }, '2026,11,20').r, { debt: 450, billed: 150, unbilled: 300, over: 0 });
});
test('信用卡帳戶資訊不再寫「餘額」，溢繳另外標示', () => {
  const { b } = owe({}, '2026,11,20'); b.run("cvSt().tab='info'"); const h = b.run('cardViewHTML(state.accounts[1])'); assert.match(h, /未出帳金額 TWD/); assert.match(h, /總欠款/); assert.doesNotMatch(h, /餘額 TWD|<span>餘額<\/span>/);
  assert.match(b.run('acctInfoHTML(state.accounts[0])'), /<span>餘額<\/span>/);
  assert.match(owe({ card: { balance: 50 } }, '2026,11,20').b.run('cardOweHTML(state.accounts[1])'), /溢繳金額/);
});
test('沒有繳款標記的銀行轉帳也算信用卡繳款', () => {
  const s = st(), pay = { id: 'p', kind: 'transfer', amount: 1190, account: 'b', toAccount: 'c', date: '2026-08-18', time: '05:48', name: '繳卡費' };
  s.accounts[1].statement = 1; s.accounts[1].due = 16; s.accounts.push({ id: 'd', name: 'D', type: 'card', balance: 0, statement: 1, due: 16 });
  s.transactions = [['2026-07-07', 131], ['2026-07-26', 1059]].map(([date, amount], i) => ({ id: 'e' + i, kind: 'expense', amount, account: 'c', category: 'f', date, name: 'g' })).concat(pay);
  const b = bundle(s), run = () => b.J('creditStmt(state.accounts[1],new Date(2026,7,20),0)');
  assert.deepEqual(run(), { period: { start: '2026-07-02', end: '2026-08-01', offset: 0 }, spend: 1190, paid: 1190, owed: 0 });
  assert.equal(b.J('withTxIndex(()=>creditStmt(state.accounts[1],new Date(2026,7,20),0))').paid, 1190);
  assert.equal(b.J('creditStmt(state.accounts[1],new Date(2026,8,20),0)').paid, 0); // 不會重複算進下一期
  b.run('state.transactions[2].toAmount=1000'); assert.equal(run().paid, 1000); // 跨幣別以信用卡收到的金額計
  b.run("state.transactions[2].account='d'"); assert.equal(run().paid, 0); // 卡對卡轉帳不算繳款
  b.run("state.transactions[2].account='b';state.transactions[2].pending=true;state.transactions[2].pendingApplied=false"); assert.equal(run().paid, 0); // 還沒入帳的提醒不算
});
