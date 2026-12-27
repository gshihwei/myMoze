// 銀行同步 (V26.126) app tests: feed records, account mapping, auto-pairing, unpairing memory, balances, notices.
'use strict';
const { bundle, test, assert, fs, path, root } = require('./_bundle.js');
const tx = (id, date, amount, extra) => ({ id, date, kind: 'expense', amount, account: 'esun', category: 'c1', name: 'x' + id, tags: [], ...extra });
const feed = (tx, extra) => ({ id: '__bank_esun__', kind: 'prefs', name: '銀行同步：玉山銀行', hidden: true, order: 1e9, bank: { v: 1, source: 'esun', name: '玉山銀行', at: new Date().toISOString(), ok: true, okAt: new Date().toISOString(), accounts: [{ id: 'esun:dep:1234', name: '玉山臺幣 末四碼 1234', type: 'bank', currency: 'TWD', balance: 2500 }, { id: 'esun:card', name: '玉山信用卡', type: 'card', currency: 'TWD', balance: -1200, bill: { period: '2026-10', amount: 1200, due: '2026-11-30' } }], tx, ...extra } });
const base = (txs, bank, accts) => ({ accounts: accts || [{ id: 'esun', name: '玉山', type: 'bank', balance: 2500, bankLink: 'esun:dep:1234', bankFrom: '2026-10-01' }, { id: 'card', name: '玉山卡', type: 'card', balance: -1200, payFrom: 'esun' }, { id: 'cash', name: '錢包', type: 'cash', balance: 100 }], projects: [], budgets: [], loans: [], recurring: [], categories: [{ id: 'c1', name: '餐飲', kind: 'expense' }, bank], transactions: txs || [] });
const row = (id, date, amount, extra) => ({ id: 'esun:' + id, acct: 'esun:dep:1234', date, amount, currency: 'TWD', desc: '交易' + id, ...extra });

test('只讀隱藏的 __bank_ 記錄；同帳戶、同金額、前後 3 天、雙方唯一才自動對應', () => {
  const b = bundle(base([tx('t1', '2026-11-02', 300), tx('t2', '2026-11-05', 50), tx('t3', '2026-11-05', 50), tx('t4', '2026-11-20', 80, { account: 'cash' }), tx('t5', '2026-11-25', 999)],
    feed([row('a', '2026-11-01', -300), row('b', '2026-11-05', -50), row('c', '2026-11-20', -80), row('d', '2026-11-20', -999), row('e', '2026-11-10', 30000)])));
  assert.equal(b.J('bankFeeds().length'), 1);
  assert.deepEqual(b.J('bankAutoPairs().map(([i,t])=>[i.x.id,t.id])'), [['esun:a', 't1']], '兩筆 50 元分不出來；現金帳戶的不算；999 差 5 天');
  assert.equal(b.run('bankAutoMatch()'), 1); assert.equal(b.J('txById("t1").bankId'), 'esun:a');
  assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id)'), ['esun:b', 'esun:c', 'esun:d', 'esun:e']);
});
test('卡費繳款用轉帳的轉入方比對；未對應的帳戶不列入待處理；對帳起始日前的不列', () => {
  const card = { id: 'esun:k', acct: 'esun:card', date: '2026-11-15', amount: 1200, currency: 'TWD', desc: '繳款－謝謝' };
  const accts = [{ id: 'esun', name: '玉山', type: 'bank', balance: 2500, bankLink: 'esun:dep:1234', bankFrom: '2026-11-10' }, { id: 'card', name: '玉山卡', type: 'card', balance: 0, payFrom: 'esun', bankLink: 'esun:card' }];
  const b = bundle(base([{ id: 'p1', date: '2026-11-15', kind: 'transfer', amount: 1200, account: 'esun', toAccount: 'card', name: '繳卡費', tags: [] }], feed([card, row('old', '2026-11-01', -10), { ...row('x', '2026-11-12', -10), acct: 'other:1' }]), accts));
  assert.deepEqual(b.J('bankAutoPairs().map(([i,t])=>[i.x.id,t.id])'), [['esun:k', 'p1']]);
  assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id)'), ['esun:k'], '11/01 在對帳起始日前；other:1 沒有對應帳戶');
});
test('分頁數量加總等於全部明細：起對帳日前與帳戶未對應的列在「未列入」', () => {
  const accts = [{ id: 'esun', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:1234', bankFrom: '2026-11-10', bankSkip: ['esun:s', 'esun:os'] }];
  const un = (id, date) => row(id, date, -10, { acct: 'esun:card' });
  const b = bundle(base([tx('t1', '2026-11-12', 300, { bankId: 'esun:d' }), tx('t2', '2026-11-12', 10, { bankId: 'esun:ud' })],
    feed([row('d', '2026-11-12', -300), row('s', '2026-11-13', -20), row('os', '2026-11-01', -20), row('t', '2026-11-14', -30), row('o1', '2026-11-01', -40), row('o2', '2026-11-02', -50), un('u', '2026-11-15'), un('ud', '2026-11-12')]), accts));
  const view = tab => b.run(`bankViewHTML({tab:'${tab}'})[1]`), n = (h, k) => Number(new RegExp(`data-bank-tab="${k}"[^>]*>[^<\\d]*(\\d*)`).exec(h)[1]);
  const h = view('todo'); assert.deepEqual(['todo', 'done', 'skip', 'out', 'all'].map(k => n(h, k)), [1, 2, 2, 3, 8]);
  assert.match(h, /還有 1 筆明細的帳戶沒有對應/, '已對應到記錄的不重複計算');
  const o = view('out'); assert.match(o, /早於起對帳日 2 筆、帳戶未對應 1 筆/); assert.equal((o.match(/class="bank-chip /g) || []).length, 3); assert.doesNotMatch(o, /data-bank-unskip/);
  b.run("bankFeeds()[0].tx=bankFeeds()[0].tx.filter(x=>x.id==='esun:t')"); assert.doesNotMatch(view('todo'), /data-bank-tab="out"/);
});
test('分卡對應時，沒有卡號的繳款屬於主帳戶：不算帳戶未對應，並找出銀行扣款或轉帳', () => {
  const accts = [{ id: 'esun', name: 'Richart', type: 'bank', balance: 0, bankLink: 'esun:dep:1234', bankFrom: '2026-10-01' }, { id: 'cardA', name: '飛狗', type: 'card', balance: 0, bankLink: 'esun:card:3106' }];
  const c = (id, date, amount, desc, o) => row(id, date, amount, { acct: 'esun:card', desc, ...o });
  const make = (extra = []) => bundle(base([{ id: 'm', date: '2026-11-21', kind: 'transfer', amount: 700, account: 'cash', toAccount: 'cardA', name: '繳卡費', tags: [] }], feed([
    row('d1', '2026-11-26', -35137, { desc: '信用卡款' }), row('d2', '2026-12-01', -10, { desc: '全家便利商店' }),
    c('p1', '2026-11-27', 35137, '台新銀行帳戶自動轉帳扣繳台新信用卡款'), c('p2', '2026-12-01', 10, '自動轉帳扣繳'), c('p3', '2026-11-20', 700, 'Richart數位銀行繳款'),
    c('r', '2026-11-20', 50, '繳款退款'), c('s', '2026-11-20', -90, '刷卡'), c('k', '2026-11-20', -80, '刷卡', { card: '3106' }), ...extra]), [...accts, { id: 'cash', name: '錢包', type: 'cash', balance: 0 }]));
  const b = make(), kinds = x => x.J('Object.fromEntries(bankItems().map(i=>[i.x.id.slice(5),bankKind(i)]))');
  assert.deepEqual(kinds(b), { d1: 'todo', d2: 'todo', p1: 'done', p2: 'pay', p3: 'done', r: 'unmapped', s: 'unmapped', k: 'todo' }, '10 元的便利商店消費不是卡費扣款');
  const done = b.run("bankViewHTML({tab:'done'})[1]"); assert.match(done, /↔ 主帳戶繳款：Richart/); assert.match(done, /↔ 主帳戶繳款：錢包/); assert.doesNotMatch(done, /data-bank-unlink/);
  const o = b.run("bankViewHTML({tab:'out'})[1]"); assert.match(o, /帳戶未對應 2 筆、主帳戶繳款 1 筆/); assert.match(o, /bank-pay">主帳戶繳款/);
  const h = b.run('bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1])'); assert.match(h, /用於 2 筆未標示卡號/); assert.match(h, /主帳戶（1 張卡）/); assert.match(h, /<span>無卡號明細<\/span>/);
  b.run("bankFeeds()[0].accounts[1].name='台北富邦信用卡（末四碼 3106）'"); const h2 = b.run('bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1])'); assert.match(h2, /<b>台北富邦信用卡　主帳戶（1 張卡）<\/b>/, '主帳戶標題不重複卡號'); assert.match(h2, /<b>末四碼 3106<\/b>/); assert.match(h, /3 筆主帳戶繳款（從銀行帳戶扣款）不需對應信用卡/);
  assert.equal(kinds(make([c('p1b', '2026-11-27', 35137, '自動轉帳扣繳')])).p1, 'pay', '兩筆同額繳款分不出來就不猜');
  b.run("bankApply(bankItemById('esun:d1'))"); assert.equal(kinds(b).p1, 'done', '銀行那筆入帳成轉到這張卡後仍對得上'); assert.equal(b.J("state.transactions.at(-1).toAccount"), 'cardA');
  b.run("acct('cash').type='card';acct('cash').bankLink='esun:card'"); assert.equal(kinds(b).p2, 'todo', '整戶已對應時照舊');
});
test('沒有卡號的明細依名稱歸到唯一相符的卡；分不出來、只寫銀行名稱或繳款的留在主帳戶', () => {
  const link = c => ({ type: 'card', balance: 0, bankLink: 'esun:card:' + c, bankFrom: '2026-01-01' }), accts = [{ id: 'jp', name: 'J Point', ...link('0935') }, { id: 'op', name: 'Open Possible 虛擬', ...link('3419') }];
  const c = (id, amount, desc, o) => row(id, '2026-09-18', amount, { acct: 'esun:card', desc, ...o });
  const f = feed([c('r', 15, 'OPEN POSSIBLE聯名卡現金回饋退款'), c('j', 8, 'Ｊ　ＰＯＩＮＴ卡回饋'), c('x', 5, '玉山信用卡現金回饋'), c('p', 900, 'Open Possible 自動轉帳扣繳'), c('n', -70, 'OPEN POSSIBLE 商店', { card: '0935' })]);
  f.bank.accounts[1].name = '玉山信用卡（末四碼 0935）';
  const make = a => bundle(base([], JSON.parse(JSON.stringify(f)), a)), to = b => b.J('Object.fromEntries(bankItems().map(i=>[i.x.id.slice(5),i.a?.id??null]))');
  const b = make(accts); assert.deepEqual(to(b), { r: 'op', j: 'jp', x: null, p: null, n: 'jp' }, '有卡號的只看卡號');
  assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id.slice(5))'), ['r', 'j', 'n']);
  const h = b.run('bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1])'); assert.match(h, /用於 1 筆未標示卡號/); assert.match(h, /末四碼 3419<\/b><small>1 筆明細/); assert.match(h, /末四碼 0935<\/b><small>2 筆明細/);
  const from = (x, id) => x.J(`bankRowFrom(bankItemById('esun:${id}'))`), none = make([]);
  assert.equal(from(b, 'x'), '玉山信用卡　主帳戶（無卡號）', '不顯示整戶名稱裡的卡號'); assert.match(b.run("bankViewHTML({tab:'out'})[1]"), /・玉山信用卡　主帳戶（無卡號）<\/small>/);
  assert.equal(from(none, 'x'), '玉山信用卡（無卡號）', '沒有分卡時'); assert.equal(from(none, 'n'), '玉山信用卡'); assert.match(none.run("bankViewHTML({tab:'all'})[1]"), /・玉山信用卡・卡 0935/);
  assert.equal(to(make([...accts, { id: 'op2', name: 'Open Possible 實體', ...link('7777') }])).r, null, '兩張同名的卡不猜');
  assert.equal(to(make([{ ...accts[0], name: '玉山' }, { ...accts[1], name: '信用卡' }])).x, null, '只有銀行名稱不算');
  assert.equal(to(make([...accts, { id: 'all', name: '整戶', type: 'card', balance: 0, bankLink: 'esun:card' }])).r, 'all', '主帳戶已對應時照舊');
});
test('取消對應會記住「不是這筆」；已不存在的銀行明細不佔用記錄；略過會記在帳戶上', () => {
  const b = bundle(base([tx('t1', '2026-11-02', 300, { bankId: 'esun:gone' })], feed([row('a', '2026-11-01', -300), row('b', '2026-11-03', -20)])));
  assert.deepEqual(b.J('bankAutoPairs().map(([i,t])=>[i.x.id,t.id])'), [['esun:a', 't1']], 'bankId 指向的明細已經不在了，記錄可以再配對');
  b.run('bankAutoMatch()'); b.run("(()=>{const i=bankItemById('esun:a');delete i.t.bankId;i.t.bankNo=['esun:a']})()");
  assert.deepEqual(b.J('bankAutoPairs()'), []);
  b.run("(()=>{const i=bankItemById('esun:b');i.a.bankSkip=['esun:b']})()");
  assert.deepEqual(b.J('bankTodo(bankItems()).map(i=>i.x.id)'), ['esun:a']);
});
test('對應帳戶：建立新帳戶用銀行餘額、明天起對帳；改對應會移除舊的', () => {
  const b = bundle(base([], feed([]), [{ id: 'esun', name: '玉山', type: 'bank', balance: 0 }, { id: 'esun2', name: '玉山二', type: 'bank', balance: 0 }]));
  b.run("bankMap('esun:dep:1234','esun',bankFeeds()[0])"); assert.equal(b.J("acct('esun').bankLink"), 'esun:dep:1234'); assert.match(b.J("acct('esun').bankFrom"), /^\d{4}-\d{2}-\d{2}$/);
  b.run("bankMap('esun:dep:1234','esun2',bankFeeds()[0])"); assert.equal(b.J("acct('esun').bankLink ?? null"), null); assert.equal(b.J("acct('esun2').bankLink"), 'esun:dep:1234');
  const a = b.J("bankMap('esun:card','__new',bankFeeds()[0])");
  assert.equal(a.type, 'card'); assert.equal(a.balance, -1200); assert.equal(a.bankLink, 'esun:card'); assert.ok(a.bankFrom > new Date().toISOString().slice(0, 10));
});
test('餘額比對、帳單、同步失敗與待記帳的通知', () => {
  const b = bundle(base([], feed([row('a', '2026-11-20', -300)], { ok: false, need: true, error: '中國信託這次登入要在 App 確認' })));
  b.run('acctFuture=()=>new Map()');
  assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())"), /✓ 餘額一致/);
  b.run("acct('esun').balance=2000"); assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())"), /相差 \$500/);
  assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1],new Map())"), /本期帳單 \$1,200/);
  assert.deepEqual(b.J('bankNoticeList().map(x=>x.text)'), ['玉山銀行需要你處理', '1 筆銀行明細還沒記帳']);
  assert.match(b.run('bankNoticeHTML(bankNoticeList())'), /data-bank-open/);
});
test('記帳：支出帶入帳戶與日期，卡費繳款開成轉帳', () => {
  const accts = [{ id: 'esun', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:1234', bankFrom: '2026-01-01' }, { id: 'card', name: '卡', type: 'card', balance: 0, payFrom: 'esun', bankLink: 'esun:card', bankFrom: '2026-01-01' }];
  const b = bundle(base([], feed([row('a', '2026-11-20', -300, { time: '12:30', party: '某餐廳' }), { id: 'esun:k', acct: 'esun:card', date: '2026-11-21', amount: 500, currency: 'TWD', desc: '自動轉帳扣繳' }]), accts));
  b.run('var __o=[];window.openTx=(k,v)=>__o.push([k,v]);sheetEl=()=>({hidden:false})');
  b.run("bankRecord(bankItemById('esun:a'));bankRecord(bankItemById('esun:k'))");
  const o = b.J('__o');
  assert.deepEqual([o[0][0], o[0][1].account, o[0][1].date, o[0][1].time, o[0][1].amount, o[0][1].merchant], ['expense', 'esun', '2026-11-20', '12:30', 300, '某餐廳']);
  assert.deepEqual([o[1][0], o[1][1].account, o[1][1].toAccount, o[1][1].amount], ['transfer', 'esun', 'card', 500]);
  assert.equal(b.J('window.__bankSave'), 'esun:k');
});
test('雲端來的文字一律跳脫，幣別只接受三個大寫字母', () => {
  const bad = '<img src=x onerror=alert(1)>';
  const f = feed([row('a', '2026-11-20', -300, { desc: bad, party: bad, time: bad, currency: bad })]);
  f.bank.accounts[1].bill.due = bad; f.bank.accounts[1].name = bad; f.bank.accounts[0].currency = bad;
  const b = bundle(base([], f)); b.run('acctFuture=()=>new Map()');
  const h = b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1],new Map())+bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())+bankRowHTML(bankItems()[0],'todo')+bankNoticeHTML(bankNoticeList())");
  assert.ok(!h.includes('<img'), h);
});
test('頁面接上：更多選單、通知中心、儲存後回寫對應', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8'), app = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
  assert.match(html, /id="moreBank"[\s\S]*銀行同步/); assert.match(app, /window\.__bankSave&&typeof bankAfterSave==='function'\)bankAfterSave\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'js', 'notify.js'), 'utf8'), /bankNoticeList/);
});
test('桌面版入口：側邊欄「銀行同步」在發票與設定之間，設定頁有開啟按鈕', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const side = html.slice(html.indexOf('<aside class="sidebar">'), html.indexOf('</aside>', html.indexOf('<aside class="sidebar">')));
  assert.match(side, /id="navInvoice"[^\n]*\n\s*<button class="nav" id="navBank" type="button" aria-label="銀行同步">[^\n]*<span>銀行同步<\/span><\/button>\r?\n\s*<button class="nav" data-view="settings"/);
  const settings = html.slice(html.indexOf('id="view-settings"'), html.indexOf('</main>'));
  assert.match(settings, /<h2>電子發票<\/h2>(?:(?!<h2>)[\s\S])*<h2>銀行同步<\/h2>(?:(?!<h2>)[\s\S])*<button type="button" class="secondary" data-bank-open>開啟銀行同步<\/button><\/div>/);
});
test('點側邊欄、更多選單或設定頁的按鈕都會打開銀行同步頁', async () => {
  const b = bundle(base([], feed([])));
  // the shared harness drops document listeners, so load bank-feed.js again with one that keeps them
  const clicks = []; b.ctx.document = { addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); }, getElementById: () => null };
  b.run(`{${fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8')}\n;var __click=true;openBank=async()=>{window.__opened=(window.__opened||0)+1}}`);
  assert.equal(clicks.length, 1);
  const press = hit => clicks[0]({ target: { closest: q => (q.split(',').includes(hit) ? {} : null) } });
  for (const hit of ['#navBank', '#moreBank', '[data-bank-open]']) await press(hit);
  assert.equal(b.J('window.__opened'), 3);
  await press('#navInvoice'); assert.equal(b.J('window.__opened'), 3);
});
// a consolidated card account with the cards 9844, 6194 and 0945
const cardFeed = () => {
  const c = (id, card) => ({ id: 'esun:' + id, acct: 'esun:card', date: '2026-11-20', amount: -10, currency: 'TWD', desc: '刷卡', ...(card ? { card } : {}) });
  const f = feed([c('a', '9844'), c('b', '9844'), c('c', '6194'), c('d')]); f.bank.accounts[1].name = '玉山信用卡（末四碼 9844、6194、0945）'; return f;
};
const cardHTML = b => b.run('bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[1],new Map())');
test('多卡信用卡：各末四碼有自己的建議與對應選單，只對應單張卡也算已對應', () => {
  const b = bundle(base([], cardFeed(), [{ id: 'cardA', name: '玉山 Unicard 9844', type: 'card', balance: 0 }, { id: 'cardB', name: '玉山 Pi 6194', type: 'card', balance: 0 }]));
  b.run('acctFuture=()=>new Map();window.MozeSync={isLoggedIn:()=>true}');
  const sug = code => b.J(`bankSuggest(bankFeeds()[0],{id:'esun:card:${code}',name:'玉山信用卡 ${code}',type:'card',currency:'TWD'})?.name ?? null`);
  assert.deepEqual([sug('9844'), sug('6194'), sug('0945')], ['玉山 Unicard 9844', '玉山 Pi 6194', null]);
  const h = cardHTML(b);
  assert.match(h, /<div class="bank-subcards"><div class="bank-subcard">/); assert.equal(h.split('class="bank-subcard"').length - 1, 3);
  for (const c of ['9844', '6194', '0945']) assert.match(h, new RegExp(`<select data-bank-map="esun:card:${c}" data-bank-src="esun"[\\s\\S]*?＋ 建立新帳戶`), c);
  assert.match(h, /末四碼 9844<\/b><small>2 筆明細[^\n]*?data-bank-sug="esun:card:9844" data-bank-src="esun" data-bank-to="cardA">對應到「玉山 Unicard 9844」/);
  assert.match(h, /末四碼 0945<\/b><small>0 筆明細<\/small>/); assert.match(h, /1 筆未標示卡號的明細/);
  // when every row has a card number and parent is unmapped, the parent select is hidden
  const fOnly = cardFeed(); fOnly.bank.tx = fOnly.bank.tx.filter(x => x.card);
  assert.doesNotMatch(cardHTML(bundle(base([], fOnly, [{ id: 'cardA', name: 'A', type: 'card', balance: 0 }]))), /data-bank-map="esun:card"/);
  assert.doesNotMatch(h, /合計帳小簿|data-bank-from/);
  const css = fs.readFileSync(path.join(root, 'css', 'app.css'), 'utf8'); for (const s of ['.bank-subcards{', '.bank-subcard+.bank-subcard{']) assert.ok(css.includes(s), s);
  b.run("localStorage={getItem:()=>'[]',setItem(){}}"); // 沒有展開任何銀行（V26.176 起預設收合），標題列才會顯示還沒對應的數量
  const view = () => b.run("bankViewHTML({tab:'all'})[1]");
  assert.match(view(), /2 個帳戶，2 個還沒對應/);
  b.run("bankMap('esun:card:9844','cardA',bankFeeds()[0])"); assert.match(view(), /2 個帳戶，1 個還沒對應/);
  // only 「Pi 6194」 is left: it is not offered to card 0945, but a card named without a number is
  assert.deepEqual([sug('0945'), sug('6194')], [null, '玉山 Pi 6194']); assert.doesNotMatch(cardHTML(b), /data-bank-sug="esun:card:0945"/);
  b.run("acct('cardB').name='玉山 Pi'"); assert.equal(sug('0945'), '玉山 Pi');
});
test('分卡對應時餘額用各卡合計比對，沒有單一帳戶的調整按鈕', () => {
  const b = bundle(base([], cardFeed(), [{ id: 'cardA', name: 'A', type: 'card', balance: -1000, bankLink: 'esun:card:9844' }, { id: 'cardB', name: 'B', type: 'card', balance: -200, bankLink: 'esun:card:6194' }]));
  const same = cardHTML(b);
  assert.match(same, /合計帳小簿 [^<]*1,200[^<]*<span class="income-text">✓ 餘額一致/); assert.match(same, /data-bank-from="cardA"[\s\S]*data-bank-from="cardB"/);
  b.run("acct('cardB').balance=-500"); assert.match(cardHTML(b), /合計帳小簿 [^<]*1,500[^<]*<span class="expense-text">相差 \$300<\/span><\/small>/); assert.doesNotMatch(cardHTML(b), /data-bank-adj/);
  // the parent mapping joins the total
  b.run("state.accounts.push({id:'all',name:'玉山整戶',type:'card',balance:300,bankLink:'esun:card'})"); assert.match(cardHTML(b), /✓ 餘額一致/);
  b.run("acct('cardB').currency='USD'"); assert.match(cardHTML(b), /幣別不同，無法比對餘額/);
  b.run("delete bankFeeds()[0].accounts[1].balance"); assert.doesNotMatch(cardHTML(b), /合計帳小簿|幣別不同/);
});
test('只對應整戶時維持單一帳戶的比對與「調成銀行餘額」；單卡不顯示分卡欄位', () => {
  const accts = [{ id: 'card', name: '玉山卡', type: 'card', balance: -1000, bankLink: 'esun:card' }];
  const h = cardHTML(bundle(base([], cardFeed(), accts)));
  assert.match(h, /帳小簿 [^<]*1,000[^<]*<span class="expense-text">相差 \$200<\/span> <button type="button" class="ghost bank-adj" data-bank-adj="esun:card"/); assert.doesNotMatch(h, /合計帳小簿/); assert.match(h, /bank-subcards/);
  assert.doesNotMatch(cardHTML(bundle(base([], feed([]), accts))), /bank-subcard|未標示卡號/);
});
test('發票拆帳（splitGroup）合計符合銀行明細時可自動對應並整組取消', () => {
  const b = bundle(base([
    tx('t1', '2026-11-02', 200, { name: '便當', invoiceNo: 'AB12345678', splitGroup: { id: 'g1', n: 1, total: 2 } }),
    tx('t2', '2026-11-02', 150, { name: '飲料', splitGroup: { id: 'g1', n: 2, total: 2 } }),
  ], feed([row('b1', '2026-11-03', -350, { desc: '全聯福利中心' })])));
  assert.equal(b.run('bankAutoMatch()'), 1);
  assert.deepEqual(b.J('[txById("t1").bankId, txById("t2").bankId]'), ['esun:b1', 'esun:b1']);
  b.run('bankUnlinkTx(txById("t1"), "esun:b1")');
  assert.deepEqual(b.J('[txById("t1").bankId || null, txById("t2").bankId || null, txById("t1").bankNo, txById("t2").bankNo]'), [null, null, ['esun:b1'], ['esun:b1']]);
  assert.equal(b.run('bankAutoPairs().length'), 0);
});
test('手動連結可找到記在其他帳戶或超過 10 天的發票記錄，並可一起改到銀行帳戶', async () => {
  const accts = [{ id: 'esun', name: '玉山卡', type: 'card', balance: 0, bankLink: 'esun:card', bankFrom: '2026-10-01' }, { id: 'cash', name: '現金', type: 'cash', balance: 650 }];
  const b = bundle(base([
    tx('t1', '2026-11-02', 350, { account: 'cash', name: '發票消費', invoiceNo: 'AB12345678' }),
    tx('t2', '2026-10-18', 500, { name: '延遲請款', invoiceNo: 'CD87654321' }),
  ], feed([
    row('b1', '2026-11-03', -350, { acct: 'esun:card', desc: '全聯福利中心' }),
    row('b2', '2026-11-04', -500, { acct: 'esun:card', desc: '海外網站' }),
  ]), accts));
  const h1 = b.run('bankLinkHTML(bankItemById("esun:b1"), bankIndex())');
  assert.match(h1, /data-bank-pick="t1"/); assert.match(h1, /原帳戶：現金/); assert.match(h1, /含發票/);
  const h2 = b.run('bankLinkHTML(bankItemById("esun:b2"), bankIndex())');
  assert.match(h2, /data-bank-pick="t2"/); assert.match(h2, /金額相同/);
  const clicks = []; b.ctx.document = { addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); }, getElementById: () => null };
  b.run(`{${fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8')}\n;window.__bank={tab:"todo",link:"esun:b1"};uiAsk=async()=>"move";save=async()=>{};render=()=>{};toast=()=>{};}`);
  await clicks[0]({ target: { closest: q => (q === '#bankBg' ? {} : q === '[data-bank-pick]' ? { dataset: { bankPick: 't1' } } : null) } });
  assert.equal(b.J('txById("t1").account'), 'esun');
  assert.equal(b.J('txById("t1").bankId'), 'esun:b1');
  assert.deepEqual(b.J('[acct("cash").balance, acct("esun").balance]'), [1000, -350]);
});
test('銀行同步可依銀行篩選待處理、已對應、已略過與全部明細', () => {
  const f2 = { id: '__bank_ctbc__', kind: 'prefs', name: '銀行同步：中國信託', hidden: true, order: 1e9, bank: { v: 1, source: 'ctbc', name: '中國信託', at: new Date().toISOString(), ok: true, okAt: new Date().toISOString(), accounts: [{ id: 'ctbc:1', name: '中信活存', type: 'bank', currency: 'TWD', balance: 100 }], tx: [{ id: 'ctbc:x1', acct: 'ctbc:1', date: '2026-11-05', amount: -200, currency: 'TWD', desc: '中信消費' }] } };
  const accts = [{ id: 'esun', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:1234', bankFrom: '2026-10-01' }, { id: 'ctbc', name: '中信', type: 'bank', balance: 0, bankLink: 'ctbc:1', bankFrom: '2026-10-01', bankSkip: ['ctbc:x1'] }];
  const st = base([tx('t1', '2026-11-02', 300, { bankId: 'esun:done1' })], feed([row('done1', '2026-11-02', -300, { desc: '玉山已對應' }), row('todo1', '2026-11-03', -100, { desc: '玉山待處理' })]), accts);
  st.categories.push(f2);
  const b = bundle(st);
  const allTodo = b.run("bankViewHTML({tab:'todo',bank:''})[1]");
  assert.match(allTodo, /data-bank-src-filter="esun"/); assert.match(allTodo, /data-bank-src-filter="ctbc"/);
  assert.match(allTodo, /玉山待處理/);
  const ctbcTodo = b.run("bankViewHTML({tab:'todo',bank:'ctbc'})[1]");
  assert.doesNotMatch(ctbcTodo, /玉山待處理/); assert.match(ctbcTodo, /待處理\s*<\/button>/);
  const ctbcSkip = b.run("bankViewHTML({tab:'skip',bank:'ctbc'})[1]");
  assert.match(ctbcSkip, /中信消費/); assert.match(ctbcSkip, /已略過 1/);
  const esunDone = b.run("bankViewHTML({tab:'done',bank:'esun'})[1]");
  assert.match(esunDone, /玉山已對應/); assert.match(esunDone, /已對應 1/);
  const ctbcAll = b.run("bankViewHTML({tab:'all',bank:'ctbc'})[1]");
  assert.match(ctbcAll, /中信消費/); assert.doesNotMatch(ctbcAll, /玉山已對應/);
});
test('銀行同步待處理自動列出時間與金額相同或相近的未歸帳發票，點選可記帳並連結', async () => {
  const b = bundle(base([], feed([row('f1', '2026-11-21', -97, { time: '15:53', desc: '全盈支付－全家' })])));
  b.run("window.__inv={list:[{no:'GP87572735',date:'2026-11-21',time:'15:52:45',total:97,sellerName:'全家便利商店',items:[['茶葉蛋',1,13]]},{no:'AB99999999',date:'2026-11-21',time:'15:50',total:98,sellerName:'全家',items:[['飲料',1,98]]}],win:{}};prefs=()=>({});invStore=()=>{};");
  const html = b.run("bankViewHTML({tab:'todo',bank:''})[1]");
  assert.match(html, /data-bank-inv-no="GP87572735"/);
  assert.match(html, /data-bank-inv-no="AB99999999"/);
  assert.match(html, /金額相近/);
  const linkH = b.run('bankLinkHTML(bankItemById("esun:f1"), bankIndex())');
  assert.match(linkH, /時間／金額相同或相近的未歸帳發票/);
  const clicks = []; b.ctx.document = { addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); }, getElementById: () => null };
  b.run(`state.categories.push({id:'shop',name:'便利商店',kind:'expense'});`);
  b.run(`{${fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8')}\n;save=async()=>{};render=()=>{};toast=()=>{};renderBank=()=>{};}`);
  await clicks[0]({ target: { closest: q => (q === '#bankBg' ? {} : q === '[data-bank-inv-no]' ? { dataset: { bankInvRow: 'esun:f1', bankInvNo: 'GP87572735' } } : null) } });
  assert.equal(b.J('state.transactions.length'), 1);
  assert.equal(b.J('state.transactions[0].bankId'), 'esun:f1');
  assert.equal(b.J('state.transactions[0].invoiceNo'), 'GP87572735');
  assert.equal(b.J('invDb().list.length'), 1);
});
test('合併信用卡帳單月份切換（cardBankSt）不被銀行同步的 bankSt 覆蓋', async () => {
  const accts = [{ id: 'c1', name: 'gogo', type: 'card', bank: 'Richart', statement: 15, balance: 0 }, { id: 'c2', name: '飛狗', type: 'card', bank: 'Richart', statement: 15, balance: 0 }];
  const b = bundle(base([], feed([]), accts));
  assert.equal(b.J('cardBankSt().offset'), 0);
  const p0 = b.run('bankCombinedHTML(state.accounts)');
  const clicks = []; b.ctx.document = { addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); }, getElementById: () => null };
  b.run(`{${fs.readFileSync(path.join(root, 'js', 'card-plus.js'), 'utf8')}\n;renderBankDetail=()=>{};}`);
  await clicks[0]({ target: { closest: q => (q === '[data-bank-off]' ? { dataset: { bankOff: '-1' } } : null) } });
  assert.equal(b.J('cardBankSt().offset'), -1);
  const p1 = b.run('bankCombinedHTML(state.accounts)');
  assert.notEqual(p0, p1);
  assert.notEqual(b.J('bankSt().tab'), undefined);
});
