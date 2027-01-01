// 銀行同步：明細智慧分類（歷史學習 → 台灣銀行常見規則）、一鍵入帳、批次入帳、轉帳兩端明細防重複。
'use strict';
const { bundle, test, assert, fs, path, root } = require('./_bundle.js');
const row = (id, acct, date, amount, desc, extra) => ({ id: 'esun:' + id, acct, date, amount, currency: 'TWD', desc, ...extra });
const dep = (id, date, amount, desc, extra) => row(id, 'esun:dep:1234', date, amount, desc, extra);
const feed = tx => ({ id: '__bank_esun__', kind: 'prefs', name: '銀行同步：玉山銀行', hidden: true, order: 1e9, bank: { v: 1, source: 'esun', name: '玉山銀行', at: new Date().toISOString(), ok: true, okAt: new Date().toISOString(),
  accounts: [{ id: 'esun:dep:1234', name: '玉山臺幣', type: 'bank', currency: 'TWD', balance: 10000 }, { id: 'esun:card', name: '玉山信用卡', type: 'card', currency: 'TWD', balance: -1200 }], tx } });
const accts = () => [{ id: 'esun', name: '玉山', type: 'bank', balance: 10000, bankLink: 'esun:dep:1234', bankFrom: '2026-01-01' }, { id: 'card', name: '玉山卡', type: 'card', balance: -1200, payFrom: 'esun', bankLink: 'esun:card', bankFrom: '2026-01-01' },
  { id: 'ctbc', name: '中信卡', type: 'card', balance: 0 }, { id: 'cash', name: '錢包', type: 'cash', balance: 500 }, { id: 'inv', name: '證券交割', type: 'bank', balance: 0 }];
const cats = () => [{ id: 'food', name: '餐飲', kind: 'expense' }, { id: 'store', name: '超商', kind: 'expense' }, { id: 'other', name: '其他', kind: 'expense' }, { id: 'ins', name: '保險', kind: 'expense' }, { id: 'elec', name: '電費', kind: 'expense' },
  { id: 'tel', name: '電信', kind: 'expense' }, { id: 'fee', name: '手續費', kind: 'expense' }, { id: 'sal', name: '薪資', kind: 'income' }, { id: 'int', name: '利息', kind: 'income' }, { id: 'div', name: '股利', kind: 'income' }, { id: 'back', name: '回饋', kind: 'income' }];
const base = (tx, o = {}) => ({ accounts: o.accounts || accts(), projects: [], budgets: [], loans: [], recurring: [], transactions: o.transactions || [], categories: [...(o.categories || cats()), feed(tx)] });
const plan = (b, id) => b.J(`bankClassify(bankItemById('esun:${id}'))`);
const pick = p => [p.kind, p.account, p.toAccount, p.category, p.ready];

test('現金提款轉到錢包、現金存款從錢包轉入；現金帳戶不唯一時看最近往來或名稱，猜不到就不 ready', () => {
  const b = bundle(base([dep('w1', '2026-11-20', -3000, '現金提'), dep('w2', '2026-11-21', -2000, 'ATM跨行提款'), dep('d1', '2026-11-22', 1000, '現金存款')]));
  const w = plan(b, 'w1');
  assert.deepEqual(pick(w), ['transfer', 'esun', 'cash', '', true]); assert.equal(w.name, '提款'); assert.equal(w.label, '提款 → 錢包');
  assert.deepEqual(pick(plan(b, 'w2')), ['transfer', 'esun', 'cash', '', true]);
  const d = plan(b, 'd1'); assert.deepEqual(pick(d), ['transfer', 'cash', 'esun', '', true]); assert.equal(d.label, '存款 ← 錢包');
  // two cash accounts: the one last transferred with wins, else the only 錢包/現金, else unsure
  const two = [...accts(), { id: 'jar', name: '零錢罐', type: 'cash', balance: 0 }];
  assert.equal(plan(bundle(base([dep('w1', '2026-11-20', -3000, '現金提')], { accounts: two })), 'w1').toAccount, 'cash', '名稱有「錢包」的只有一個');
  const hist = [{ id: 'h', date: '2026-11-01', kind: 'transfer', amount: 100, account: 'esun', toAccount: 'jar', name: 'x', tags: [] }];
  assert.equal(plan(bundle(base([dep('w1', '2026-11-20', -3000, '現金提')], { accounts: two, transactions: hist })), 'w1').toAccount, 'jar', '最近跟這個帳戶有轉帳往來');
  const twoWallets = [...accts(), { id: 'w2', name: '錢包二', type: 'cash', balance: 0 }];
  const u = plan(bundle(base([dep('w1', '2026-11-20', -3000, '現金提')], { accounts: twoWallets })), 'w1');
  assert.equal(u.ready, false); assert.equal(u.label, '提款（請選現金帳戶）');
  // another currency's cash account never takes a TWD withdrawal
  const jpy = accts().map(a => (a.id === 'cash' ? { ...a, currency: 'JPY' } : a));
  assert.equal(plan(bundle(base([dep('w1', '2026-11-20', -3000, '現金提')], { accounts: jpy })), 'w1').ready, false, '不跨幣別');
});

test('銀行端信用卡扣款對到卡片（名稱的銀行、末四碼、扣款帳戶）；卡端繳款從扣款帳戶轉入', () => {
  const b = bundle(base([dep('p1', '2026-11-25', -1200, '玉山卡扣款'), dep('p2', '2026-11-25', -800, '中信信用卡自扣'), dep('p3', '2026-11-25', -800, '信用卡費'), row('cp', 'esun:card', '2026-11-26', 1200, '繳款－謝謝')]));
  const p = plan(b, 'p1'); assert.deepEqual(pick(p), ['transfer', 'esun', 'card', '', true]); assert.equal(p.label, '繳卡費 → 玉山卡'); assert.equal(p.name, '繳玉山卡費', '名稱已是「卡」結尾不重複');
  assert.equal(plan(b, 'p2').name, '繳中信卡費');
  b.run("acct('ctbc').name='中信 Line Pay'"); assert.equal(plan(b, 'p2').name, '繳中信 Line Pay卡費', '不是「卡」結尾才補「卡」');
  assert.deepEqual(pick(plan(b, 'p2')), ['transfer', 'esun', 'ctbc', '', true], '中信');
  assert.equal(plan(b, 'p3').toAccount, 'card', '沒寫銀行：用扣款帳戶或同一家銀行的卡');
  const c = plan(b, 'cp'); assert.deepEqual(pick(c), ['transfer', 'esun', 'card', '', true]); assert.equal(c.label, '繳卡費 ← 玉山');
  // two 玉山 cards: the last four digits decide, otherwise nothing is guessed
  const two = [...accts(), { id: 'card2', name: '玉山 Pi 5678', type: 'card', balance: 0 }];
  const b2 = bundle(base([dep('p1', '2026-11-25', -1200, '玉山卡扣款 5678'), dep('p2', '2026-11-25', -1200, '玉山卡扣款')], { accounts: two.map(a => (a.id === 'card' ? { ...a, payFrom: '' } : a)) }));
  assert.equal(plan(b2, 'p1').toAccount, 'card2'); const n = plan(b2, 'p2'); assert.equal(n.ready, false); assert.equal(n.label, '繳卡費（請選信用卡）');
  // consolidated subcards of the same bank share one bill: no need to ask which card
  const sub = two.map(a => (a.id === 'card' ? { ...a, payFrom: '', bankLink: 'esun:card:9844' } : a.id === 'card2' ? { ...a, bankLink: 'esun:card:5678' } : a));
  const b3 = bundle(base([dep('p2', '2026-11-25', -1200, '玉山卡扣款')], { accounts: sub }));
  assert.deepEqual(pick(plan(b3, 'p2')), ['transfer', 'esun', 'card', '', true]);
});

test('保費、生活繳費、手續費與常見收入；沒有對應分類時不 ready，也不塞進「其他」', () => {
  const tx = [dep('i1', '2026-11-01', -2400, '國泰人壽保費'), dep('i2', '2026-11-02', -826, '健保費'), dep('e1', '2026-11-03', -1500, '台電電費'), dep('t1', '2026-11-04', -999, '中華電信'), dep('f1', '2026-11-05', -15, '跨行手續費'),
    dep('s1', '2026-11-05', 50000, '薪資轉帳'), dep('n1', '2026-11-06', 12, '活存利息'), dep('v1', '2026-11-07', 3000, '現金股利'), row('r1', 'esun:card', '2026-11-08', 88, '刷卡現金回饋')];
  const b = bundle(base(tx));
  const want = { i1: ['expense', 'ins', '支出 · 保險', '保費'], i2: ['expense', 'ins', '支出 · 保險', '健保費'], e1: ['expense', 'elec', '支出 · 電費', '電費'], t1: ['expense', 'tel', '支出 · 電信', '電信費'], f1: ['expense', 'fee', '支出 · 手續費', '手續費'],
    s1: ['income', 'sal', '收入 · 薪資', '薪資'], n1: ['income', 'int', '收入 · 利息', '利息'], v1: ['income', 'div', '收入 · 股利', '股利'], r1: ['income', 'back', '收入 · 回饋', '回饋／退款'] };
  for (const [k, [kind, c, label, name]] of Object.entries(want)) { const p = plan(b, k); assert.deepEqual([p.kind, p.category, p.label, p.name, p.ready, p.reason], [kind, c, label, name, true, 'rule'], k); }
  assert.equal(plan(b, 'r1').account, 'card');
  const none = bundle(base(tx, { categories: cats().filter(c => c.id !== 'ins') })), p = plan(none, 'i1');
  assert.deepEqual([p.ready, p.category, p.label, p.name], [false, '', '支出 · 保費（請選分類）', '保費'], '沒有保險分類');
  assert.equal(none.J("bankApply(bankItemById('esun:i1'))"), null);
  // other shops reuse the invoice keyword rules; unknown text is not ready
  const s = bundle(base([dep('x1', '2026-11-09', -60, '全家便利商店'), dep('x2', '2026-11-09', -60, '某某公司')]));
  assert.deepEqual([plan(s, 'x1').category, plan(s, 'x1').ready], ['store', true]); const u = plan(s, 'x2'); assert.deepEqual([u.ready, u.label, u.reason, u.kind, u.merchant], [false, '', 'fallback', 'expense', '某某公司']);
  // 電話費/手機費優先對應「通話費」，寬頻/HiNet 優先對應「網路費」
  const telBase = base([dep('t1', '2026-07-24', -459, '繳交１１５年０７月份電話費 09523***28'), dep('t2', '2026-07-24', -999, '中華電信 HiNet 光世代')]);
  telBase.categories.push(
    { id: 'c_net', name: '網路費', type: 'expense', icon: 'wifi', groupId: 'g1', subIds: [] },
    { id: 'c_call', name: '通話費', type: 'expense', icon: 'phone', groupId: 'g1', subIds: [] },
  );
  const telS = bundle(telBase);
  assert.deepEqual([plan(telS, 't1').category, plan(telS, 't2').category], ['c_call', 'c_net']);
});

test('歷史學習：去掉日期、時間與長數字後比對，優先於內建規則；收支與同帳戶同方向的轉帳都學', () => {
  const b0 = bundle(base([]));
  assert.equal(b0.run("bankSig('2026/11/30 全家 ****1234 12:30','')"), '全家'); assert.equal(b0.run("bankSig('11501 轉帳 永豐證券 0012345678','永豐證券')"), '轉帳 永豐證券');
  assert.equal(b0.run("bankSig('全家','全家 信義店')"), '全家 信義店'); assert.equal(b0.run("bankSig('12/01 7','')"), ''); assert.equal(b0.run("bankSig('甲'.repeat(60),'')").length, 40);
  const hist = [{ id: 'h1', date: '2026-10-02', kind: 'expense', amount: 60, account: 'esun', category: 'food', name: '早餐', merchant: '全家', tags: [], bankSig: '全家便利商店' },
    { id: 'h2', date: '2026-10-05', kind: 'transfer', amount: 5000, account: 'esun', toAccount: 'inv', name: '入金', tags: [], bankId: 'esun:old' }];
  const b = bundle(base([dep('old', '2025-10-05', -5000, '轉帳 永豐證券 0012345678'), dep('a', '2026-11-20', -75, '全家便利商店 11/20 10:05'), dep('b', '2026-11-21', -3000, '轉帳 永豐證券 0099887766'), dep('c', '2026-11-22', 3000, '轉帳 永豐證券 0099887766')], { transactions: hist }));
  const a = plan(b, 'a'); assert.deepEqual([a.reason, a.kind, a.category, a.name, a.merchant, a.label, a.ready], ['history', 'expense', 'food', '早餐', '全家', '支出 · 餐飲', true], '歷史的「餐飲」勝過規則的「超商」');
  const t = plan(b, 'b'); assert.deepEqual([t.reason, t.kind, t.account, t.toAccount, t.name, t.label], ['history', 'transfer', 'esun', 'inv', '入金', '入金 → 證券交割']);
  assert.notEqual(plan(b, 'c').reason, 'history', '方向相反不套用');
  b.run("acct('inv').archived=true"); assert.notEqual(plan(b, 'b').reason, 'history', '封存的帳戶不套用');
  b.run("acct('inv').archived=false;acct('inv').currency='USD'"); assert.notEqual(plan(b, 'b').reason, 'history', '不跨幣別');
  b.run("state.categories.find(c=>c.id==='food').hidden=true"); assert.equal(plan(b, 'a').category, 'store', '隱藏的分類不套用，改用規則');
});

test('一鍵入帳：建立記錄、更新餘額、記下 bankId 與 bankSig；不合格的方案不入帳', () => {
  const b = bundle(base([dep('w1', '2026-11-20', -3000, '現金提', { time: '09:10' }), dep('e1', '2026-11-03', -1500, '台電電費'), dep('x2', '2026-11-09', -60, '某某公司')]));
  const t = b.J("bankApply(bankItemById('esun:w1'))");
  assert.deepEqual([t.kind, t.amount, t.toAmount, t.account, t.toAccount, t.name, t.date, t.time, t.bankId, t.bankSig, t.pending], ['transfer', 3000, 3000, 'esun', 'cash', '提款', '2026-11-20', '09:10', 'esun:w1', '現金提', false]);
  assert.equal(b.J("acct('esun').balance"), 7000); assert.equal(b.J("acct('cash').balance"), 3500);
  assert.equal(b.J("bankItemById('esun:w1').t.id"), t.id, '入帳後變成已對應');
  const e = b.J("bankApply(bankItemById('esun:e1'))"); assert.deepEqual([e.kind, e.category, e.name, e.merchant, e.account], ['expense', 'elec', '電費', '台電電費', 'esun']); assert.equal(b.J("acct('esun').balance"), 5500);
  assert.equal(b.J("bankApply(bankItemById('esun:x2'))"), null, '不 ready');
  assert.equal(b.J("bankApply(bankItemById('esun:x2'),{ready:true,kind:'expense',category:'nope'})"), null, '分類不存在');
  b.run("acct('cash').currency='JPY'");
  assert.equal(b.J("bankApply(bankItemById('esun:x2'),{ready:true,kind:'transfer',account:'esun',toAccount:'cash'})"), null, '跨幣別轉帳');
  assert.equal(b.J("bankApply(bankItemById('esun:x2'),{ready:true,kind:'transfer',account:'inv',toAccount:'card'})"), null, '轉帳要經過這筆明細的帳戶');
  assert.equal(b.J('state.transactions.length'), 2);
});

test('轉帳兩端的銀行明細：一端入帳後另一端自動對應，批次不重複建立；取消一端只放開那一端', () => {
  const b = bundle(base([dep('pay', '2026-11-25', -1200, '玉山卡扣款'), row('cp', 'esun:card', '2026-11-26', 1200, '繳款－謝謝'), dep('e1', '2026-11-03', -1500, '台電電費'), dep('x2', '2026-11-09', -60, '某某公司')]));
  const ready = b.J('bankTodo(bankItems()).filter(i=>bankClassify(i).ready).map(i=>i.x.id)');
  assert.deepEqual(ready.sort(), ['esun:cp', 'esun:e1', 'esun:pay']);
  assert.deepEqual(b.J("bankApplyBatch(bankNewest(bankTodo(bankItems()).filter(i=>bankClassify(i).ready)))"), { added: 2, matched: 1 });
  const l = b.J('state.transactions'); assert.equal(l.length, 2, '卡費只有一筆轉帳');
  const t = l.find(x => x.kind === 'transfer'); assert.deepEqual(t.bankIds.slice().sort(), ['esun:cp', 'esun:pay']);
  assert.equal(b.J("acct('esun').balance"), 10000 - 1200 - 1500); assert.equal(b.J("acct('card').balance"), 0);
  assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id)'), ['esun:x2']);
  // bankFree: a transfer holds at most one row per bank account
  assert.equal(b.J(`bankFree(txById('${t.id}'),{id:'esun:z',acct:'esun:dep:1234'},bankIndex())`), false);
  assert.equal(b.J(`bankFree(txById('${t.id}'),{id:'esun:cp',acct:'esun:card'},bankIndex())`), true);
  assert.equal(b.J(`bankFree(state.transactions.find(x=>x.kind==='expense'),{id:'esun:z',acct:'esun:card'},bankIndex())`), false, '收支只對應一筆');
  b.run(`bankUnlinkTx(txById('${t.id}'),'esun:cp')`);
  assert.deepEqual(b.J(`[txById('${t.id}').bankId,txById('${t.id}').bankIds ?? null,txById('${t.id}').bankNo]`), ['esun:pay', null, ['esun:cp']]);
  assert.equal(b.run('bankAutoMatch()'), 0, '取消過的不會再自動對應'); assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id)').sort(), ['esun:cp', 'esun:x2']);
  b.run(`bankUnlinkTx(txById('${t.id}'),'esun:pay')`); assert.deepEqual(b.J(`[txById('${t.id}').bankId ?? null,txById('${t.id}').bankNo]`), [null, ['esun:cp', 'esun:pay']]);
  // a transfer recorded by hand pairs with both bank rows in one pass
  const h = bundle(base([dep('pay', '2026-11-25', -1200, '玉山卡扣款'), row('cp', 'esun:card', '2026-11-26', 1200, '繳款－謝謝')], { transactions: [{ id: 'm', date: '2026-11-25', kind: 'transfer', amount: 1200, account: 'esun', toAccount: 'card', name: '繳卡費', tags: [] }] }));
  assert.equal(h.run('bankAutoMatch()'), 2); assert.deepEqual(h.J("txById('m').bankIds").sort(), ['esun:cp', 'esun:pay']);
});

test('備註：自己寫的附言在前，銀行用語與末四碼在後；沒有帳號的明細維持原樣', () => {
  const b = bundle(base([]));
  for (const [d, p, want] of [
    ['跨行轉帳', '****5095爸爸長照險', '爸爸長照險（跨行轉帳 ****5095）'], ['跨行轉帳', '轉給 ****0123', '跨行轉帳 轉給 ****0123'],
    ['跨行轉帳', '****95095爸爸長照險', '爸爸長照險（跨行轉帳 ****95095）'], ['跨行轉帳', '…95095 房租', '房租（跨行轉帳 …95095）'],
    ['跨行轉帳', '房租****5095', '房租（跨行轉帳 ****5095）'], ['跨行轉帳', '****5095', '跨行轉帳 ****5095'],
    ['ACH存入****4632', '', 'ACH存入 ****4632'], ['跨行轉****5095爸爸長照險', '', '爸爸長照險（跨行轉 ****5095）'],
    ['跨行轉帳', '房租 十二月', '跨行轉帳 · 房租 十二月'], ['現金提', undefined, '現金提'], ['轉帳', '轉帳 房租', '轉帳 房租'], ['轉帳', '****1111 ****2222', '轉帳 · ****1111 ****2222'],
  ]) assert.equal(b.J(`bankNote(${JSON.stringify(d)},${JSON.stringify(p)})`), want);
});

test('記帳表單帶入判斷結果；待處理列顯示判斷與一鍵入帳，頁面有「全部一鍵入帳」', () => {
  const b = bundle(base([dep('w1', '2026-11-20', -3000, '現金提'), dep('x2', '2026-11-09', -60, '<img src=x onerror=alert(1)>')]));
  b.run('var __o=[];window.openTx=(k,v)=>__o.push([k,v]);sheetEl=()=>({hidden:false})'); b.run("bankRecord(bankItemById('esun:w1'))");
  const [k, v] = b.J('__o[0]'); assert.deepEqual([k, v.account, v.toAccount, v.name, v.amount, v.note], ['transfer', 'esun', 'cash', '提款', 3000, '現金提']); assert.equal(b.J('window.__bankSave'), 'esun:w1'); assert.equal(b.J('window.__bankAcct'), 'esun');
  // 銀行明細帶進 note，且轉帳切回收入／支出時帳戶改回該銀行明細的帳戶
  const s2 = bundle(base([{ ...dep('in1', '2026-09-14', 6000, '轉帳存入'), party: '轉出****9095 台南住宿Ｈａｎ' }]));
  s2.run('var __o=[];window.openTx=(k,v)=>__o.push([k,v]);sheetEl=()=>({hidden:false})'); s2.run("bankRecord(bankItemById('esun:in1'))");
  assert.equal(s2.J('__o[0][1].note'), '台南住宿Han（轉帳存入 轉出 ****9095）');
  assert.equal(s2.J('window.__bankAcct'), 'esun');
  assert.match(fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8'), /wasT&&!isT&&window\.__bankSave&&window\.__bankAcct&&formAccount/);
  const r = b.run("bankRowHTML(bankItemById('esun:w1'),'todo')");
  assert.match(r, /<small class="bank-guess ok">建議：提款 → 錢包<\/small>/); assert.match(r, /data-bank-apply="esun:w1">一鍵入帳[\s\S]*data-bank-rec="esun:w1">編輯/);
  const n = b.run("bankRowHTML(bankItemById('esun:x2'),'todo')"); assert.doesNotMatch(n, /data-bank-apply|bank-guess/); assert.match(n, /data-bank-rec="esun:x2">記帳/); assert.ok(!n.includes('<img'));
  b.run("acctFuture=()=>new Map();window.MozeSync={isLoggedIn:()=>true}");
  const h = b.run("bankViewHTML({tab:'todo'})[1]"); assert.match(h, /class="bank-auto-bar"><span>已辨識 <b>1<\/b> 筆可一鍵入帳<\/span><button type="button" class="primary bank-auto-btn" data-bank-apply-all>/);
  assert.doesNotMatch(b.run("bankViewHTML({tab:'done'})[1]"), /bank-auto-bar/);
  const css = fs.readFileSync(path.join(root, 'css', 'app.css'), 'utf8'); for (const s of ['.bank-auto-bar{', '.bank-guess{', '.bank-guess.ok{', '.bank-act .bank-apply{']) assert.ok(css.includes(s), s);
});

test('按「一鍵入帳」直接入帳並留在原捲動位置；「全部一鍵入帳」確認後批次入帳', async () => {
  const b = bundle(base([dep('pay', '2026-11-25', -1200, '玉山卡扣款'), row('cp', 'esun:card', '2026-11-26', 1200, '繳款－謝謝'), dep('w1', '2026-11-20', -3000, '現金提'), dep('e1', '2026-11-03', -1500, '台電電費')]));
  b.run(`acctFuture=()=>new Map();var __saved=0,__toast=[],__ask=null;save=async()=>{__saved++};render=()=>{};toast=m=>__toast.push(m);uiAsk=async o=>{__ask=o;return 'ok'};var __h={},__list=null;
    var __el={hidden:false,_h:'',get innerHTML(){return this._h},set innerHTML(v){this._h=v;__list={scrollTop:0}},querySelector:q=>q==='.recon-list'&&__el._h?__list:null};
    document={getElementById:k=>k==='bankBg'?__el:null,querySelector:q=>q==='#bankBg .recon-list'?__list:null,addEventListener:(k,f)=>{__h[k]=f}};window.MozeSync={isLoggedIn:()=>true};
    window.__bank={tab:'todo',link:null};var __click=m=>__h.click({target:{closest:q=>q==='#bankBg'?__el:m[q]||null}})`);
  b.run(fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8'));
  b.run('renderBank();__list.scrollTop=260');
  await b.run("__click({'[data-bank-apply]':{dataset:{bankApply:'esun:pay'}}})");
  assert.equal(b.J('state.transactions.length'), 1); assert.equal(b.J("bankItemById('esun:cp').t?.kind"), 'transfer', '卡端明細也自動對應'); assert.equal(b.J('__saved'), 1);
  assert.match(b.J('__toast[0]'), /已入帳：繳玉山卡費，另自動對應 1 筆/); assert.equal(b.J('__list.scrollTop'), 260, '留在原位置');
  await b.run("__click({'[data-bank-apply-all]':{dataset:{}}})");
  assert.equal(b.J('__ask.title'), '全部一鍵入帳'); assert.deepEqual(b.J('__ask.options'), [['ok', '確定入帳 2 筆']]); assert.match(b.J('__ask.text'), /11\/20[\s\S]*現金提 → 提款 → 錢包 \(\$3,000\)/);
  assert.equal(b.J('state.transactions.length'), 3); assert.deepEqual(b.J('bankTodo(bankItems())'), []); assert.match(b.J('__toast[1]'), /已入帳 2 筆/);
  b.run("uiAsk=async()=>null"); await b.run("__click({'[data-bank-apply-all]':{dataset:{}}})"); assert.equal(b.J('state.transactions.length'), 3);
});

test('手續費、年費不被提款／存款／繳卡費搶走；悠遊卡、一卡通、金融卡扣款不是繳卡費', () => {
  const b = bundle(base([dep('f1', '2026-11-01', -5, '跨行提款手續費'), dep('f2', '2026-11-01', -5, 'ATM提款手續費'), dep('f3', '2026-11-01', -10, '現金存款手續費'), dep('f4', '2026-11-02', -1800, '信用卡年費'), dep('f5', '2026-11-02', -200, '玉山卡掛失費'),
    dep('n1', '2026-11-03', -500, '悠遊卡自動加值扣款'), dep('n2', '2026-11-03', -300, '一卡通扣款'), dep('n3', '2026-11-03', -120, '金融卡消費扣款'), dep('n4', '2026-11-03', -90, '簽帳金融卡消費扣款'),
    dep('k1', '2026-11-04', -1200, '玉山卡 自動扣款'), dep('k2', '2026-11-04', -1200, '玉山卡片代繳水電瓦斯費用扣款')]));
  for (const k of ['f1', 'f2', 'f3', 'f4', 'f5']) { const p = plan(b, k); assert.deepEqual([p.kind, p.category, p.name, p.label, p.ready], ['expense', 'fee', '手續費', '支出 · 手續費', true], k); }
  for (const k of ['n1', 'n2', 'n3', 'n4']) { const p = plan(b, k); assert.notEqual(p.kind, 'transfer', k); assert.doesNotMatch(p.label, /繳卡費/, k); }
  assert.deepEqual(pick(plan(b, 'k1')), ['transfer', 'esun', 'card', '', true], '「卡」後 4 字內的扣款仍是繳卡費');
  assert.notEqual(plan(b, 'k2').kind, 'transfer', '「卡」跟「扣款」隔太遠不算');
});

test('取消對應到沒有任何銀行明細時忘掉 bankSig，之後不再從它學；只取消轉帳一端時保留', () => {
  const hist = [{ id: 'h1', date: '2026-10-02', kind: 'expense', amount: 60, account: 'esun', category: 'food', name: '早餐', tags: [], bankId: 'esun:old', bankSig: '全家便利商店' },
    { id: 'h2', date: '2026-10-05', kind: 'transfer', amount: 1200, account: 'esun', toAccount: 'card', name: '繳卡費', tags: [], bankId: 'esun:p0', bankIds: ['esun:p0', 'esun:c0'], bankSig: '玉山卡扣款' }];
  const b = bundle(base([dep('old', '2026-10-02', -60, '全家便利商店'), dep('p0', '2026-10-05', -1200, '玉山卡扣款'), row('c0', 'esun:card', '2026-10-06', 1200, '繳款－謝謝'), dep('a', '2026-11-20', -75, '全家便利商店')], { transactions: hist }));
  assert.equal(plan(b, 'a').reason, 'history');
  b.run("bankUnlinkTx(txById('h1'),'esun:old')");
  assert.deepEqual(b.J("[txById('h1').bankId ?? null,txById('h1').bankSig ?? null,txById('h1').bankNo]"), [null, null, ['esun:old']]);
  const p = plan(b, 'a'); assert.deepEqual([p.reason, p.category], ['rule', 'store'], '不再依歷史判成餐飲');
  b.run("bankUnlinkTx(txById('h2'),'esun:c0')"); assert.equal(b.J("txById('h2').bankSig"), '玉山卡扣款', '還對應一端時保留');
});

// ---- 跨行轉、委代扣、轉帳存 ----
const ct = (id, date, amount, desc, extra) => ({ id: 'ctbc:' + id, acct: 'ctbc:dep:5678', date, amount, currency: 'TWD', desc, ...extra });
const ctFeed = tx => ({ id: '__bank_ctbc__', kind: 'prefs', name: '銀行同步：中國信託', hidden: true, order: 1e9, bank: { v: 1, source: 'ctbc', name: '中國信託', at: new Date().toISOString(), ok: true, okAt: new Date().toISOString(),
  accounts: [{ id: 'ctbc:dep:5678', name: '中信臺幣', type: 'bank', currency: 'TWD', balance: 0 }], tx } });
const own = () => [...accts(), { id: 'cb', name: '中信活存', type: 'bank', balance: 0, bankLink: 'ctbc:dep:5678', bankFrom: '2026-01-01' }, { id: 'sp', name: '永豐', type: 'bank', balance: 0 }];
const two = (tx, ctx, o = {}) => { const s = base(tx, { accounts: own(), ...o }); s.categories.push(ctFeed(ctx)); return s; };
const planAny = (b, id) => b.J(`bankClassify(bankItemById('${id}'))`);
const lab = p => [p.kind, p.account, p.toAccount, p.name, p.ready, p.label];

test('跨行轉：明細寫了銀行就直接判成兩帳戶間轉帳（轉出／轉入），文字同時提到自家銀行時排除自己', () => {
  const b = bundle(two([dep('o1', '2026-11-25', -10000, '跨行轉', { party: '永豐銀' })], [ct('i1', '2026-11-25', 10000, '跨行轉', { party: '永豐銀' })]));
  assert.deepEqual(lab(plan(b, 'o1')), ['transfer', 'esun', 'sp', '轉帳', true, '轉帳 → 永豐']);
  assert.deepEqual(lab(planAny(b, 'ctbc:i1')), ['transfer', 'sp', 'cb', '轉帳', true, '轉入 ← 永豐']);
  const s = b.J("bankHits('跨行轉 第一商銀 台銀 合庫 樂天銀行 街口 一卡通 money')"); for (const k of ['first', 'bot', 'tcb', 'rakuten', 'jkos', 'ipass']) assert.ok(s.includes(k), k);
  assert.equal(b.J("bankFindOtherAcct('跨行轉 中信 永豐',acct('cb'),'TWD').id"), 'sp', '中信帳戶的明細同時寫中信與永豐：剔除自己那家');
  assert.equal(b.J("bankFindOtherAcct('跨行轉 中信活存',acct('esun'),'TWD').id"), 'cb', '用帳戶名稱');
  // two 永豐 accounts: the last four digits decide, otherwise nothing is guessed
  const more = bundle(two([dep('o1', '2026-11-25', -10000, '跨行轉 永豐 9012'), dep('o2', '2026-11-25', -10000, '跨行轉 永豐')], [], { accounts: [...own(), { id: 'sp2', name: '永豐大戶 9012', type: 'bank', balance: 0 }] }));
  assert.equal(plan(more, 'o1').toAccount, 'sp2'); assert.deepEqual([plan(more, 'o2').ready, plan(more, 'o2').label], [false, '轉帳（請選轉入帳戶）']);
});

test('跨行轉：明細沒寫銀行時找另一家已同步銀行 ±1 天相反金額的明細；一端入帳後另一端自動對應不重複', () => {
  const b = bundle(two([dep('o1', '2026-11-25', -10000, '跨行轉')], [ct('i1', '2026-11-26', 10000, '跨行轉')]));
  assert.deepEqual(lab(plan(b, 'o1')), ['transfer', 'esun', 'cb', '轉帳', true, '轉帳 → 中信活存']);
  assert.deepEqual(lab(planAny(b, 'ctbc:i1')), ['transfer', 'esun', 'cb', '轉帳', true, '轉入 ← 玉山']);
  assert.deepEqual(b.J("bankApplyBatch(bankNewest(bankTodo(bankItems()).filter(i=>bankClassify(i).ready)))"), { added: 1, matched: 1 });
  const l = b.J('state.transactions'); assert.equal(l.length, 1, '只有一筆轉帳'); assert.deepEqual(l[0].bankIds.slice().sort(), ['ctbc:i1', 'esun:o1']);
  assert.equal(b.J("acct('esun').balance"), 0); assert.equal(b.J("acct('cb').balance"), 10000); assert.deepEqual(b.J('bankTodo(bankItems())'), []);
  // the other row must be free, in range, not skipped, not before bankFrom, same currency, and on exactly one account
  const nope = (ctx, o, why) => assert.equal(plan(bundle(two([dep('o1', '2026-11-25', -10000, '跨行轉')], ctx, o)), 'o1').ready, false, why);
  nope([ct('i1', '2026-11-27', 10000, '跨行轉')], {}, '超過 1 天');
  nope([ct('i1', '2026-11-25', 9999, '跨行轉')], {}, '金額不同');
  nope([ct('i1', '2026-11-25', -10000, '跨行轉')], {}, '同方向');
  nope([ct('i1', '2026-11-25', 10000, '跨行轉')], { accounts: own().map(a => (a.id === 'cb' ? { ...a, bankSkip: ['ctbc:i1'] } : a)) }, '已略過');
  nope([ct('i1', '2026-11-25', 10000, '跨行轉')], { accounts: own().map(a => (a.id === 'cb' ? { ...a, bankFrom: '2026-12-01' } : a)) }, '早於起對帳日');
  nope([ct('i1', '2026-11-25', 10000, '跨行轉')], { accounts: own().map(a => (a.id === 'cb' ? { ...a, archived: true } : a)) }, '已封存');
  nope([ct('i1', '2026-11-25', 10000, '跨行轉')], { accounts: own().map(a => (a.id === 'cb' ? { ...a, currency: 'USD' } : a)) }, '不同幣別');
  nope([ct('i1', '2026-11-25', 10000, '跨行轉')], { transactions: [{ id: 'm', date: '2026-11-25', kind: 'income', amount: 10000, account: 'cb', category: 'sal', name: 'x', tags: [], bankId: 'ctbc:i1' }] }, '已對應');
  const third = { id: '__bank_fubon__', kind: 'prefs', name: '銀行同步：富邦', hidden: true, order: 1e9, bank: { v: 1, source: 'fubon', name: '富邦', at: '', ok: true, accounts: [{ id: 'fubon:dep:1', name: '富邦', type: 'bank', currency: 'TWD' }], tx: [{ id: 'fubon:i1', acct: 'fubon:dep:1', date: '2026-11-25', amount: 10000, currency: 'TWD', desc: '跨行轉' }] } };
  const s = two([dep('o1', '2026-11-25', -10000, '跨行轉')], [ct('i1', '2026-11-25', 10000, '跨行轉')], { accounts: [...own(), { id: 'fb', name: '富邦', type: 'bank', balance: 0, bankLink: 'fubon:dep:1', bankFrom: '2026-01-01' }] }); s.categories.push(third);
  assert.equal(plan(bundle(s), 'o1').ready, false, '兩家銀行都有同額明細：不猜');
});

test('跨行轉找不到對方帳戶：先看具體收支規則，都沒有才判成轉帳待選並開轉帳表單；跨行轉帳手續費仍是手續費', () => {
  const b = bundle(two([dep('u1', '2026-11-25', -5000, '跨行轉'), dep('r1', '2026-11-25', -18000, '跨行轉 房租'), dep('f1', '2026-11-25', -15, '跨行轉帳手續費'), dep('i1', '2026-11-25', -2400, '跨行轉 國泰人壽保費')],
    [ct('u2', '2026-11-25', 7000, '轉帳入'), ct('s1', '2026-11-25', 50000, '跨行轉 薪資')]));
  assert.deepEqual(lab(plan(b, 'u1')), ['transfer', 'esun', '', '轉帳', false, '轉帳（請選轉入帳戶）']);
  assert.deepEqual(lab(planAny(b, 'ctbc:u2')), ['transfer', '', 'cb', '轉帳', false, '轉入（請選轉出帳戶）']);
  assert.deepEqual([plan(b, 'r1').kind, plan(b, 'r1').name], ['expense', '房租／管理費']);
  assert.deepEqual([plan(b, 'f1').kind, plan(b, 'f1').category], ['expense', 'fee']);
  assert.deepEqual([plan(b, 'i1').kind, plan(b, 'i1').category], ['expense', 'ins']);
  assert.deepEqual([planAny(b, 'ctbc:s1').kind, planAny(b, 'ctbc:s1').category], ['income', 'sal']);
  b.run('var __o=[];window.openTx=(k,v)=>__o.push([k,v]);sheetEl=()=>({hidden:false})'); b.run("bankRecord(bankItemById('esun:u1'))");
  const [k, v] = b.J('__o[0]'); assert.deepEqual([k, v.account, v.toAccount, v.name, v.amount], ['transfer', 'esun', '', '轉帳', 5000], '點「記帳」開轉帳表單');
});

test('委代扣：信用卡與明確支出優先，其餘視為轉到自己其他銀行帳戶', () => {
  const b = bundle(two([dep('k1', '2026-11-25', -1200, '委代扣 玉山卡'), dep('i1', '2026-11-25', -2400, '委代扣 國泰人壽保費'), dep('t1', '2026-11-25', -999, '委代扣 中華電信'),
    dep('x1', '2026-11-25', -6000, '委代扣 永豐銀'), dep('x2', '2026-11-25', -4000, '委託代扣'), dep('x3', '2026-11-25', -800, 'eACH 扣款'), dep('n1', '2026-11-25', -500, '委代扣 悠遊卡')], [],
    { accounts: [...own(), { id: 'cy', name: '國泰世華', type: 'bank', balance: 0 }] }));
  assert.deepEqual(pick(plan(b, 'k1')), ['transfer', 'esun', 'card', '', true]); assert.equal(plan(b, 'k1').label, '繳卡費 → 玉山卡');
  assert.deepEqual([plan(b, 'i1').kind, plan(b, 'i1').category, plan(b, 'i1').name], ['expense', 'ins', '保費'], '有國泰銀行帳戶也還是保費');
  assert.deepEqual([plan(b, 't1').kind, plan(b, 't1').category], ['expense', 'tel']);
  assert.deepEqual(lab(plan(b, 'x1')), ['transfer', 'esun', 'sp', '轉帳', true, '轉帳 → 永豐'], '不是繳卡費');
  assert.deepEqual(lab(plan(b, 'x2')), ['transfer', 'esun', '', '轉帳', false, '轉帳（請選轉入帳戶）']);
  assert.equal(plan(b, 'x3').kind, 'transfer', 'eACH');
  assert.doesNotMatch(plan(b, 'n1').label, /繳卡費/, '悠遊卡不是信用卡');
  const m = bundle(two([dep('x2', '2026-11-25', -4000, '委託代扣')], [ct('i', '2026-11-25', 4000, '委代扣入帳')]));
  assert.deepEqual(lab(plan(m, 'x2')), ['transfer', 'esun', 'cb', '轉帳', true, '轉帳 → 中信活存'], '對方銀行有同額明細');
});

test('轉帳存：沒寫對方時是 ATM 現金存款，寫了另一家銀行或對方有同額明細就是銀行間轉入', () => {
  const b = bundle(two([dep('d1', '2026-11-25', 2000, '轉帳存'), dep('d2', '2026-11-25', 3000, '轉帳存 永豐')], []));
  assert.deepEqual(lab(plan(b, 'd1')), ['transfer', 'cash', 'esun', '存款', true, '存款 ← 錢包']);
  assert.deepEqual(lab(plan(b, 'd2')), ['transfer', 'sp', 'esun', '轉帳', true, '轉入 ← 永豐']);
  const m = bundle(two([dep('d1', '2026-11-25', 2000, '轉帳存')], [ct('o', '2026-11-24', -2000, '轉帳提')]));
  assert.deepEqual(lab(plan(m, 'd1')), ['transfer', 'cb', 'esun', '轉帳', true, '轉入 ← 中信活存']);
  const nc = bundle(two([dep('d1', '2026-11-25', 2000, '轉帳存')], [], { accounts: own().filter(a => a.type !== 'cash') }));
  assert.deepEqual([plan(nc, 'd1').ready, plan(nc, 'd1').label], [false, '存款（請選現金帳戶）']);
});

// ---- 銀行間轉帳字樣（中信轉聯邦、ATMF、CD 轉收、手機轉帳…） ----
// [帳小簿帳戶 id, 名稱, 銀行, 末四碼]
const OWN = [['ctbc', '中信活存', 'ctbc', '4632'], ['ubot', '聯邦活存', 'ubot', '7001'], ['sp', '永豐大戶', 'sinopac', '8801'], ['fb', '北富銀', 'fubon', '4267'], ['cy', 'KOKO 數位帳戶', 'cathay', '9001'],
  ['ts1', 'Richart', 'taishin', '1111'], ['ts2', '台新薪轉', 'taishin', '2222'], ['ts3', '台新交割', 'taishin', '3926'], ['ts4', '台新活儲', 'taishin', '4444'], ['es', '玉山活存', 'esun', '5555']];
const link = k => { const o = OWN.find(x => x[0] === k); return `${o[2]}:dep:${o[3]}`; };
// a bank row on the 帳小簿 account k; its id is <bank>:<n>
const brow = (k, n, amount, desc, party) => ({ id: `${link(k).split(':')[0]}:${n}`, acct: link(k), date: '2026-11-25', amount, currency: 'TWD', desc, party });
const world = (tx, o = {}) => {
  const own = OWN.filter(x => !(o.without || []).includes(x[0]));
  const accounts = [...own.map(([id, name]) => ({ id, name, type: 'bank', balance: 100000, bankLink: link(id), bankFrom: '2026-01-01' })), { id: 'cash', name: '錢包', type: 'cash', balance: 500 }];
  const feeds = [...new Set(own.map(x => x[2]))].map(src => ({ id: `__bank_${src}__`, kind: 'prefs', name: src, hidden: true, order: 1e9, bank: { v: 1, source: src, name: src, at: '', ok: true,
    accounts: own.filter(x => x[2] === src).map(x => ({ id: link(x[0]), name: x[1], type: 'bank', currency: 'TWD' })), tx: tx.filter(r => r.acct.startsWith(src + ':')) } }));
  return bundle({ accounts, projects: [], budgets: [], loans: [], recurring: [], transactions: [], categories: [...cats(), ...feeds] });
};
// one recorded transfer, both bank rows linked, balances moved once
const once = (b, ids, from, to, amount) => {
  assert.deepEqual(b.J('bankApplyBatch(bankNewest(bankTodo(bankItems()).filter(i=>bankClassify(i).ready)))'), { added: 1, matched: 1 }, ids.join());
  const l = b.J('state.transactions'); assert.equal(l.length, 1); assert.deepEqual([l[0].kind, l[0].account, l[0].toAccount, l[0].amount], ['transfer', from, to, amount]);
  assert.deepEqual(l[0].bankIds.slice().sort(), ids.slice().sort()); assert.deepEqual(b.J('bankTodo(bankItems())'), []);
  assert.equal(b.J(`acct('${from}').balance`), 100000 - amount); assert.equal(b.J(`acct('${to}').balance`), 100000 + amount);
};

test('全形英數轉半形；國泰含 KOKO、富邦含北富', () => {
  const b = world([]);
  assert.equal(b.run("bankNormText('ＣＤ轉收 ａｔｍ ０９ ＊＊')"), 'CD轉收 atm 09 ＊＊'); assert.equal(b.run('bankNormText(null)'), '');
  assert.deepEqual(b.J("[bankHits('KOKO'),bankHits('北富轉入')]"), [['cathay'], ['fubon']]);
});

test('bankPairInText：認出「A轉B」各種寫法，保險／證券／金控與同一家銀行不算', () => {
  const b = world([]), p = s => b.J(`bankPairInText(${JSON.stringify(s)})`);
  const yes = [['中信轉聯邦', 'ctbc', 'ubot'], ['永豐轉富邦', 'sinopac', 'fubon'], ['富邦轉台新', 'fubon', 'taishin'], ['中信轉國泰', 'ctbc', 'cathay'], ['永豐轉國泰', 'sinopac', 'cathay'], ['永豐轉中信', 'sinopac', 'ctbc'], ['玉山轉台新', 'esun', 'taishin'],
    ['中信轉帳聯邦', 'ctbc', 'ubot'], ['中信轉入聯邦', 'ctbc', 'ubot'], ['中信→聯邦', 'ctbc', 'ubot'], ['中信->聯邦', 'ctbc', 'ubot'], ['中信 轉 聯邦', 'ctbc', 'ubot'], ['中信銀轉聯邦', 'ctbc', 'ubot'], ['國泰世華轉台北富邦', 'cathay', 'fubon'], ['LINE Bank轉中國信託', 'linebank', 'ctbc']];
  for (const [s, from, to] of yes) assert.deepEqual(p(`ATM ****4632 ${s} 營業部`), { from, to, text: s }, s);
  assert.deepEqual(p('中信銀行轉聯邦銀行'), { from: 'ctbc', to: 'ubot', text: '中信銀行轉聯邦' });
  assert.deepEqual(p('跨行轉入 中信轉國泰'), { from: 'ctbc', to: 'cathay', text: '中信轉國泰' }, '前面的「跨行轉入」不擋');
  for (const s of ['中信轉國泰人壽', '中信轉富邦產險', '中信轉富邦產', '中信轉永豐金', '中信轉永豐金 股款', '中信轉永豐金證券', '中信轉元大證券', '中信轉富邦金控', '中信轉中國信託', '轉帳聯邦', '中信轉帳', '手機轉帳 永豐', '']) assert.equal(p(s), null, s);
});

test('ATMF 轉入／延轉「中信轉聯邦」：聯邦帳戶上是中信轉入，一鍵可入帳', () => {
  for (const desc of ['ATMF 轉入', 'ATMF 延轉', 'ＡＴＭＦ 轉入']) {
    const b = world([brow('ubot', 1, 3000, desc, '****4632 中信轉聯邦')]);
    assert.deepEqual(lab(planAny(b, 'ubot:1')), ['transfer', 'ctbc', 'ubot', '中信轉聯邦', true, '轉入 ← 中信活存'], desc);
  }
});

test('手機轉帳／ＣＤ轉收／跨行轉入寫明兩家銀行：ready 轉帳，兩端明細只記一筆', () => {
  // [from, to, 轉出端摘要, 轉出端對象, 轉入端摘要, 轉入端對象, 名稱]
  const cases = [['sp', 'fb', '手機轉帳', '****4267 永豐轉富邦', 'ＣＤ轉收', '永豐轉富邦 永豐銀行', '永豐轉富邦'], ['sp', 'cy', '手機轉帳', '****9001 永豐轉國泰', '跨行轉入', '永豐轉國泰', '永豐轉國泰'],
    ['ctbc', 'cy', '手機轉帳', '中信轉國泰', '跨行轉入', '中信轉國泰', '中信轉國泰'], ['sp', 'ctbc', '手機轉帳', '****4632 永豐轉中信', '轉帳存入', '永豐轉中信', '永豐轉中信']];
  for (const [from, to, d1, p1, d2, p2, name] of cases) {
    const tx = [brow(from, 'o', -5000, d1, p1), brow(to, 'i', 5000, d2, p2)], b = world(tx), [o, i] = tx.map(r => r.id);
    const want = [from, to, name, true];
    for (const id of [o, i]) { const p = planAny(b, id); assert.deepEqual([p.kind, p.account, p.toAccount, p.name, p.ready], ['transfer', ...want], `${name} ${id}`); }
    once(b, [o, i], from, to, 5000);
    // 只有一端有明細也認得出來
    for (const r of tx) assert.deepEqual(pick(planAny(world([r]), r.id)), ['transfer', from, to, '', true], `${name} 只有 ${r.id}`);
  }
});

test('富邦轉台新：台新有多個帳戶時，用另一端的明細或末四碼決定是哪一個', () => {
  const tx = [brow('fb', 1, -2000, '行動跨轉', '富邦轉台新 營業部'), brow('ts3', 2, 2000, 'CD轉入', 'ATM ****4267 富邦轉台新')], b = world(tx);
  assert.deepEqual(lab(planAny(b, 'fubon:1')), ['transfer', 'fb', 'ts3', '富邦轉台新', true, '轉帳 → 台新交割']);
  assert.deepEqual(lab(planAny(b, 'taishin:2')), ['transfer', 'fb', 'ts3', '富邦轉台新', true, '轉入 ← 北富銀']);
  once(b, ['fubon:1', 'taishin:2'], 'fb', 'ts3', 2000);
  // no other row to tell them apart: the entry form asks
  assert.deepEqual(lab(planAny(world(tx.slice(0, 1)), 'fubon:1')), ['transfer', 'fb', '', '富邦轉台新', false, '轉帳（請選轉入帳戶）']);
  assert.equal(planAny(world([brow('fb', 1, -2000, '行動跨轉', '富邦轉台新 2222')]), 'fubon:1').toAccount, 'ts2');
  // wording without 「A轉B」 is disambiguated the same way
  const plain = [brow('fb', 1, -2000, '手機轉帳', '台新'), brow('ts3', 2, 2000, '存入')];
  assert.equal(planAny(world(plain), 'fubon:1').toAccount, 'ts3');
  assert.equal(planAny(world(plain.slice(0, 1)), 'fubon:1').kind, 'expense');
  // the named bank has no account here and no row mirrors it
  assert.deepEqual(lab(planAny(world([brow('ubot', 1, 10, 'ATMF 轉入', '中信轉聯邦')], { without: ['ctbc'] }), 'ubot:1')), ['transfer', '', 'ubot', '中信轉聯邦', false, '轉入（請選轉出帳戶）']);
});

test('中信轉聯邦：沒有中信帳戶時，第三家銀行（玉山）的反向同額明細不會被當成對方', () => {
  for (const [amount, want] of [[10, ['transfer', '', 'ubot', '中信轉聯邦', false, '轉入（請選轉出帳戶）']], [-10, ['transfer', 'ubot', '', '中信轉聯邦', false, '轉帳（請選轉入帳戶）']]]) {
    const b = world([brow('ubot', 1, amount, 'ATMF 轉入', '中信轉聯邦'), brow('es', 2, -amount, '存提')], { without: ['ctbc'] });
    assert.equal(b.run("bankMirrorAcct(bankItemById('ubot:1')).id"), 'es', '玉山確實有反向同額明細');
    assert.deepEqual(lab(planAny(b, 'ubot:1')), want);
    assert.equal(b.J("bankApply(bankItemById('ubot:1'))"), null, '不能一鍵入帳');
  }
});

test('沒寫「A轉B」的轉帳字樣：用銀行名稱、遮罩帳號末四碼找自己的帳戶', () => {
  const b = world([brow('sp', 1, 1200, '連動轉', 'ACH存入****4632')]);
  assert.deepEqual(lab(planAny(b, 'sinopac:1')), ['transfer', 'ctbc', 'sp', '轉帳', true, '轉入 ← 中信活存']);
  assert.equal(b.run("bankFindOtherAcct('ACH存入＊＊＊＊4632',acct('sp'),'TWD').id"), 'ctbc');
  assert.equal(b.run("bankFindOtherAcct('ACH存入****94632',acct('sp'),'TWD').id"), 'ctbc', '末五碼仍以末四碼認帳戶'); assert.equal(b.run("bankFindOtherAcct('ACH存入****46329',acct('sp'),'TWD')"), null);
  assert.equal(b.run("bankFindOtherAcct('ACH存入****0000',acct('sp'),'TWD')"), null);
  b.run("acct('ubot').bankLink='ubot:dep:4632:TWD'"); assert.equal(b.run("bankFindOtherAcct('ACH存入****4632',acct('sp'),'TWD')"), null, '兩個帳戶同末四碼：不猜');
  for (const desc of ['手機轉帳', '行動自轉', '行動跨轉', 'ＣＤ轉收', 'CD轉入', 'CD轉出', 'ATMF 轉入', 'ATMF 轉出', 'ATMF延轉', '連動轉', 'ACH存入', 'ACH扣款', '轉帳支取', '轉帳存入']) {
    const out = /轉出|扣款|支取/.test(desc), p = planAny(world([brow('ubot', 1, out ? -70 : 70, desc, '中信')]), 'ubot:1');
    assert.deepEqual(pick(p), ['transfer', out ? 'ubot' : 'ctbc', out ? 'ctbc' : 'ubot', '', true], desc);
  }
});

test('不是自己帳戶間的轉帳：球票、訂閱、股利、基金配息、保費照收支判斷', () => {
  const b = world([brow('ubot', 1, -1600, '手機轉帳', '****3379 大巨蛋棒球門票'), brow('ubot', 2, -390, '轉帳存入', '轉出****9095 Netflix'), brow('ubot', 3, 390, '轉帳存入', '轉出****9095 Netflix'),
    brow('ubot', 4, 2500, '現金股息', '永豐金'), brow('ubot', 5, 88, '轉帳', '0050FUND 基金配息'), brow('ubot', 6, -2400, '跨行轉', '國泰人壽保費'),
    brow('ubot', 7, 900, '轉帳存入', '中信轉聯邦 現金股利'), brow('ubot', 8, -15, '手機轉帳手續費', '中信轉聯邦')]);
  const got = k => planAny(b, 'ubot:' + k);
  for (const k of [1, 2]) assert.deepEqual([got(k).kind, got(k).toAccount], ['expense', ''], 'ubot:' + k);
  assert.deepEqual([got(3).kind, got(3).account, got(3).ready], ['income', 'ubot', false], '轉帳存入不當成現金存款');
  // 他人帳號末四碼（如 ****9095）不在自己帳戶內時，就算另一家銀行剛好同日有同額支出也不猜成自己帳戶轉入
  const thirdParty = world([brow('ubot', 9, 6000, '轉帳存入', '轉出****9095 台南住宿Ｈａｎ'), brow('ctbc', 10, -6000, '刷卡或轉出')]);
  assert.deepEqual([planAny(thirdParty, 'ubot:9').kind, planAny(thirdParty, 'ubot:9').account, planAny(thirdParty, 'ubot:9').ready], ['income', 'ubot', false]);
  for (const k of [4, 5, 7]) assert.deepEqual([got(k).kind, got(k).category], ['income', 'div'], 'ubot:' + k);
  assert.deepEqual([got(6).kind, got(6).category], ['expense', 'ins'], '有國泰帳戶也還是保費');
  assert.deepEqual([got(8).kind, got(8).category], ['expense', 'fee']);
  // an account literally named after the bank is not matched by the insurer's name either
  b.run("acct('cy').name='國泰'"); assert.equal(b.run("bankFindOtherAcct('跨行轉 國泰人壽保費',acct('ubot'),'TWD')"), null);
  assert.equal(b.run("bankFindOtherAcct('跨行轉 國泰',acct('ubot'),'TWD').id"), 'cy');
});

// ---- 多張卡共用一個信用卡帳戶：依末四碼分別對應 ----
const crow = (n, card, amount, desc) => row(n, 'esun:card', '2026-11-10', amount, desc || '刷卡', card ? { card } : {});
const multi = (tx, accounts, o = {}) => { const s = base(tx, { accounts, ...o }); s.categories.at(-1).bank.accounts[1].name = o.cardName || '玉山信用卡（末四碼 9844、6194、0945）'; return s; };
const percard = (parent = true) => [{ id: 'esun', name: '玉山', type: 'bank', balance: 10000, bankLink: 'esun:dep:1234', bankFrom: '2026-01-01' },
  { id: 'cardA', name: '玉山 Unicard 9844', type: 'card', balance: -100, bankLink: 'esun:card:9844', bankFrom: '2026-01-01' }, { id: 'cardB', name: '玉山 Pi 6194', type: 'card', balance: -100, bankLink: 'esun:card:6194', bankFrom: '2026-01-01' },
  { id: 'card', name: '玉山卡', type: 'card', balance: 0, ...(parent ? { bankLink: 'esun:card', bankFrom: '2026-01-01' } : {}) }];
const codesOf = b => b.J('bankCardCodes(bankFeeds()[0],bankFeeds()[0].accounts[1])');

test('bankCardCodes：從明細、卡片名稱與既有對應找出末四碼；只有一張卡且沒單獨對應時是空的', () => {
  const tx = [crow('a', '9844', -1), crow('b', '6194', -1), crow('c', '9844', -1), crow('d', '', -1), crow('e', 'abcd', -1), dep('x', '2026-11-10', -1, '扣款', { card: '1111' })];
  assert.deepEqual(codesOf(bundle(multi(tx, accts()))), ['9844', '6194', '0945'], '明細在前、名稱補上沒有明細的卡，不重複');
  assert.deepEqual(codesOf(bundle(multi([crow('a', '9844', -1)], accts(), { cardName: '玉山信用卡（末四碼 9844）' }))), [], '單卡');
  assert.deepEqual(codesOf(bundle(multi([], accts(), { cardName: '玉山信用卡' }))), []);
  const linked = [...accts(), { id: 'old', name: '舊卡', type: 'card', balance: 0, bankLink: 'esun:card:5555' }, { id: 'odd', name: '怪', type: 'card', balance: 0, bankLink: 'esun:card:55556' }];
  assert.deepEqual(codesOf(bundle(multi([], linked, { cardName: '玉山信用卡' }))), ['5555'], '已單獨對應的卡即使只有一張也列出');
  assert.deepEqual(codesOf(bundle(multi([crow('a', '9844', -1)], linked, { cardName: '玉山信用卡' }))), ['9844', '5555']);
  assert.deepEqual(bundle(multi(tx, accts())).J('bankCardCodes(bankFeeds()[0],bankFeeds()[0].accounts[0])'), [], '存款帳戶不分卡');
});

test('依末四碼分流：各卡明細到各自的帳戶、各自自動對應與入帳；沒單獨對應的卡和沒卡號的跟整戶', () => {
  const tx = [crow('a', '9844', -100), crow('b', '6194', -100), crow('c', '0945', -70, '全家便利商店'), crow('d', '', -30, '全家便利商店'), crow('e', '6194', -45, '全家便利商店')];
  const rec = (id, account) => ({ id, date: '2026-11-10', kind: 'expense', amount: 100, account, category: 'food', name: id, tags: [] });
  const b = bundle(multi(tx, percard(), { transactions: [rec('tb', 'cardB'), rec('ta', 'cardA')] }));
  const routed = x => x.J('bankItems().map(i=>[i.x.id.slice(5),i.a?.id ?? null])');
  assert.deepEqual(routed(b), [['a', 'cardA'], ['b', 'cardB'], ['c', 'card'], ['d', 'card'], ['e', 'cardB']]);
  assert.deepEqual(b.J("['a','b','c','d'].map(k=>bankIndex().acctOf.get('esun:'+k))"), ['esun:card:9844', 'esun:card:6194', 'esun:card', 'esun:card']);
  assert.equal(b.run('bankAutoMatch()'), 2, '兩張卡同天同額：各自帳戶裡唯一');
  assert.deepEqual(b.J("[txById('ta').bankId,txById('tb').bankId]"), ['esun:a', 'esun:b']);
  assert.equal(b.J("bankApply(bankItemById('esun:e')).account"), 'cardB'); assert.equal(b.J("acct('cardB').balance"), -145); assert.equal(b.J("acct('card').balance"), 0);
  assert.equal(b.J("bankApply(bankItemById('esun:c')).account"), 'card');
  const none = bundle(multi(tx, percard(false)));
  assert.deepEqual(routed(none), [['a', 'cardA'], ['b', 'cardB'], ['c', null], ['d', null], ['e', 'cardB']], '整戶沒對應時維持未對應');
  assert.deepEqual(none.J('bankTodo(bankItems()).map(i=>i.x.id.slice(5))'), ['a', 'b', 'e']); assert.equal(none.J('bankAnyMapped()'), true, '只對應單張卡也算已對應');
  assert.equal(bundle(multi(tx, [{ id: 'cardA', name: '玉山 Unicard 9844', type: 'card', balance: 0 }])).J('bankAnyMapped()'), false);
  // 起對帳日與略過看各卡自己的帳戶
  none.run("acct('cardA').bankFrom='2026-12-01';acct('cardB').bankSkip=['esun:b']");
  assert.deepEqual(none.J('bankTodo(bankItems()).map(i=>i.x.id.slice(5))'), ['e']);
});

test('同一筆轉帳在同一張單獨對應的卡上只佔一筆明細', () => {
  const tx = [crow('p', '9844', 500, '繳款－謝謝'), crow('q', '9844', 500, '繳款－謝謝'), dep('o', '2026-11-10', -500, '玉山卡扣款')];
  const t = { id: 'm', date: '2026-11-10', kind: 'transfer', amount: 500, account: 'esun', toAccount: 'cardA', name: '繳卡費', tags: [], bankId: 'esun:p' };
  const b = bundle(multi(tx, percard(), { transactions: [t] }));
  assert.equal(b.J("bankFree(txById('m'),bankItemById('esun:q').x,bankIndex())"), false);
  assert.equal(b.J("bankFree(txById('m'),bankItemById('esun:o').x,bankIndex())"), true, '另一端的扣款明細仍可對應');
  assert.equal(b.run('bankAutoMatch()'), 1); assert.deepEqual(b.J("txById('m').bankIds"), ['esun:p', 'esun:o']);
});

test('單張卡建立新帳戶：名稱帶末四碼、餘額 0、明天起對帳；改對應只動那張卡', () => {
  const b = bundle(multi([crow('a', '9844', -100)], accts()));
  const a = b.J("bankMap('esun:card:9844','__new',bankFeeds()[0])");
  assert.deepEqual([a.name, a.type, a.currency, a.balance, a.bankLink], ['玉山信用卡 末四碼 9844', 'card', 'TWD', 0, 'esun:card:9844']); assert.ok(a.bankFrom > new Date().toISOString().slice(0, 10));
  assert.equal(b.J("acct('card').bankLink"), 'esun:card', '整戶對應不受影響'); assert.equal(b.J("bankItemById('esun:a').a.name"), '玉山信用卡 末四碼 9844');
  b.run("bankMap('esun:card:9844','ctbc',bankFeeds()[0])");
  assert.deepEqual(b.J("[bankLinked('esun:card:9844').id,state.accounts.filter(x=>x.bankLink==='esun:card:9844').length]"), ['ctbc', 1]); assert.match(b.J("acct('ctbc').bankFrom"), /^\d{4}-\d{2}-\d{2}$/);
  b.run("bankMap('esun:card:9844','',bankFeeds()[0])"); assert.equal(b.J("bankItemById('esun:a').a.id"), 'card', '取消後回到整戶帳戶');
  b.run("bankFeeds()[0].accounts[1].name='很長的卡片名稱'.repeat(9)");
  assert.equal(b.J("bankMap('esun:card:6194','__new',bankFeeds()[0]).name").length, 40);
});

test('外幣帳戶扣的卡費：列出同銀行的台幣卡（幣倍卡優先），點了開啟轉帳表單，不一鍵入帳', () => {
  const st = base([{ ...row('fx', 'esun:dep:9:USD', '2026-04-08', -38.52, '換匯卡費'), currency: 'USD' }, dep('tw', '2026-04-08', -500, '信用卡費')], { accounts: [...accts(),
    { id: 'usd', name: '玉山外幣活存', type: 'foreign', currency: 'USD', balance: 100, bankLink: 'esun:dep:9:USD', bankFrom: '2026-01-01' },
    { id: 'dual', name: '幣倍<卡', type: 'card', balance: 0 }, { id: 'old', name: '玉山舊卡', type: 'card', balance: 0, archived: true }, { id: 'jpy', name: '玉山日圓卡', type: 'card', currency: 'JPY', balance: 0 }] });
  const b = bundle(st), p = plan(b, 'fx');
  assert.equal(p.ready, false); assert.equal(p.label, '繳卡費（請選信用卡）');
  assert.deepEqual(b.J("bankPayCards(bankItemById('esun:fx')).map(a=>a.id)"), ['dual', 'card'], '別家銀行、封存、其他外幣的卡不列');
  const h = b.run("bankRowHTML(bankItemById('esun:fx'),'todo')");
  assert.match(h, /data-bank-paycard="dual" data-bank-row="esun:fx">💳 繳卡費 → 幣倍&lt;卡</); assert.doesNotMatch(h, /data-bank-apply|幣倍<卡/);
  assert.doesNotMatch(b.run("bankRowHTML(bankItemById('esun:tw'),'todo')"), /data-bank-paycard/, '已辨識的台幣卡費不變');
  b.run("var __o=[];window.openTx=(k,v)=>__o.push([k,v]);sheetEl=()=>({hidden:false});bankRecord(bankItemById('esun:fx'),acct('dual'))");
  const [k, v] = b.J('__o')[0]; assert.deepEqual([k, v.account, v.toAccount, v.amount, v.date], ['transfer', 'usd', 'dual', 38.52, '2026-04-08']); assert.equal(v.toAmount, undefined, '台幣金額由表單換算');
  // the saved cross-currency transfer pairs with the USD row
  b.run("state.transactions.push({id:'n',kind:'transfer',date:'2026-04-08',amount:38.52,account:'usd',toAccount:'dual',toAmount:1230,toBalanceEffect:1230,tags:[]});bankAutoMatch()");
  assert.equal(b.J("bankItemById('esun:fx').t.id"), 'n');
});
test('支出分類：「手機轉帳」這類管道用語不當成手機；附言真的寫手機才算；門票歸娛樂', () => {
  const cats = l => `state.categories=state.categories.filter(c=>String(c.id).startsWith('__')).concat(${JSON.stringify(l.map(([id, name]) => ({ id, name, kind: 'expense' })))})`;
  const rows = [['手機轉帳', '****3379 大巨蛋棒球門票'], ['手機轉帳', '****3379 手機殼'], ['手機轉帳', '****3379 小明'], ['手機轉帳', undefined], ['ＡＴＭ跨行轉', '演唱會'], ['手機轉接頭', undefined], ['部門票據', undefined]];
  const mk = l => { const b = world(rows.map(([d, p], k) => brow('ubot', k + 1, -100 - k, d, p))); b.run(cats(l)); return k => planAny(b, 'ubot:' + k); };
  const got = mk([['el', '電子產品'], ['fun', '娛樂'], ['oth', '其他']]);
  assert.deepEqual([got(1).kind, got(1).category, got(1).name, got(1).ready], ['expense', 'fun', '大巨蛋棒球門票', true]);
  assert.deepEqual([got(2).category, got(2).ready], ['el', true]);
  for (const k of [3, 4]) assert.deepEqual([got(k).category === 'el', got(k).ready], [false, false], 'ubot:' + k);
  assert.equal(got(5).category, 'fun'); assert.equal(got(6).category, 'el', '不是管道用語'); assert.notEqual(got(7).category, 'fun');
  const none = mk([['el', '電子產品'], ['oth', '其他']])(1); assert.deepEqual([none.category, none.ready], ['', false], '沒有娛樂類分類就不猜');
});
test('帳號只放備註：一鍵入帳與表單的商家、名稱不帶帳號；沒有帳號的明細備註留空給發票品項', () => {
  const b = world([brow('ubot', 1, -4386, '手機轉帳', '****13379 大巨蛋棒球門票'), brow('ubot', 2, -200, '手機轉帳', '…95095 手機殼'), brow('ubot', 3, -300, '手機轉帳', '演唱會'), brow('ubot', 4, -400, '手機轉帳', '轉給 ****90123'), brow('sp', 5, 1200, '連動轉', 'ACH存入****94632')]);
  b.run(`state.categories=state.categories.filter(c=>String(c.id).startsWith('__')).concat([{id:'fun',name:'娛樂',kind:'expense'},{id:'el',name:'電子產品',kind:'expense'}])`);
  const put = k => b.J(`(()=>{const i=bankItemById('${k}'),t=bankApply(i);return [t.kind,t.name,t.merchant,t.note]})()`);
  assert.equal(planAny(b, 'ubot:4').merchant, '手機轉帳', '只有帳號就用摘要');
  assert.deepEqual(put('ubot:1'), ['expense', '大巨蛋棒球門票', '大巨蛋棒球門票', '大巨蛋棒球門票（手機轉帳 ****13379）']);
  assert.deepEqual(put('ubot:2'), ['expense', '手機殼', '手機殼', '手機殼（手機轉帳 …95095）']);
  assert.deepEqual(put('ubot:3'), ['expense', '演唱會', '演唱會', '']);
  assert.deepEqual(put('sinopac:5'), ['transfer', '轉帳', '', '連動轉 ACH存入 ****94632']);
  // 以前記的商家帶帳號：沿用分類時也去掉
  const h = world([brow('ubot', 1, -100, '手機轉帳', '****13379 棒球隊費')]);
  h.run(`state.categories.push({id:'fun',name:'娛樂',kind:'expense'});state.transactions.push({id:'o',kind:'expense',date:'2026-01-01',amount:1,account:'ubot',category:'fun',name:'隊費',merchant:'****3379 棒球隊費',bankSig:bankSig('手機轉帳','****3379 棒球隊費')})`);
  const p = planAny(h, 'ubot:1'); assert.deepEqual([p.reason, p.category, p.merchant], ['history', 'fun', '棒球隊費']);
});
test('帳號對應商家：末五碼帶入商家、不當成自己的轉帳；四碼與自己的帳戶不比對；可改名、刪除', () => {
  const b = world([brow('ubot', 1, -4386, '手機轉帳', '****13379 大巨蛋棒球門票'), brow('ubot', 2, 500, '跨行轉帳', '…13379'), brow('ubot', 3, -70, '手機轉帳', '****3379 小明'), brow('sp', 4, 1200, '連動轉', 'ACH存入****94632'), brow('ubot', 5, -80, '手機轉帳', '****95095 <b>x</b>'), brow('ubot', 6, 90, '轉帳存', '****13379')]);
  const p = k => planAny(b, k);
  assert.equal(p('ubot:2').kind, 'transfer', '不在清單：維持原本判斷');
  assert.match(b.run("bankRowHTML(bankItemById('ubot:5'),'todo')"), /data-bank-payee="95095">＋ 設定 95095 是誰/);
  assert.equal(b.run("bankPayeeSet('0880-1800013379',' A ')"), true); assert.equal(b.run("bankPayeeSet('3379','B')"), false); b.run("bankPayeeSet('94632','自己')");
  assert.equal(p('ubot:1').merchant, 'A');
  for (const k of ['ubot:2', 'ubot:6']) assert.deepEqual([p(k).kind, p(k).merchant, p(k).ready], ['income', 'A', false], k);
  assert.equal(p('ubot:3').merchant, '小明'); assert.deepEqual(pick(p('sinopac:4')), ['transfer', 'ctbc', 'sp', '', true], '自己的帳戶仍是轉帳');
  const t = b.J("bankApply(bankItemById('ubot:1'),{...bankClassify(bankItemById('ubot:1')),category:state.categories.find(c=>c.kind==='expense').id,ready:true})");
  assert.deepEqual([t.merchant, t.note], ['A', '大巨蛋棒球門票（手機轉帳 ****13379）']);
  b.run("bankPayeeSet('13379','<i>甲</i>')"); assert.deepEqual(b.J('bankPayees().map(x=>x.no)').sort(), ['13379', '94632']);
  for (const h of [b.run("bankRowHTML(bankItemById('ubot:2'),'todo')"), b.run('bankPayeeHTML({payeeNo:"13379"})')]) { assert.ok(h.includes('&lt;i&gt;甲') && !h.includes('<i>甲')); }
  assert.equal(b.J("state.categories.filter(c=>c.id==='__payees__').length"), 1); assert.equal(b.J("catMains('expense').some(c=>c.id==='__payees__')"), false);
  b.run("bankPayeeSet('13379','')"); assert.equal(p('ubot:2').kind, 'transfer'); assert.deepEqual(b.J('bankPayees().map(x=>x.no)'), ['94632']);
});
