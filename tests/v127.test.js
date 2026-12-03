// 銀行同步 (V26.127): every bank row visible before mapping, suggested mapping, adjust to the bank balance, refresh.
'use strict';
const { bundle, test, assert, fs, path, root } = require('./_bundle.js');
const feed = tx => ({ id: '__bank_esun__', kind: 'prefs', name: '銀行同步：玉山銀行', hidden: true, order: 1e9, bank: { v: 1, source: 'esun', name: '玉山銀行', at: new Date().toISOString(), ok: true, okAt: new Date().toISOString(),
  accounts: [{ id: 'esun:dep:5434', name: '玉山臺幣 末四碼 5434', type: 'bank', currency: 'TWD', balance: 21089 }, { id: 'esun:dep:3579:JPY', name: '玉山日圓', type: 'bank', currency: 'JPY', balance: 100031 }, { id: 'esun:card', name: '玉山信用卡', type: 'card', currency: 'TWD', balance: -29094 }], tx } });
const row = (id, acct, date, amount) => ({ id: 'esun:' + id, acct, date, amount, currency: 'TWD', desc: '交易' + id });
const base = (accts, txs) => ({ accounts: accts, projects: [], budgets: [], loans: [], recurring: [], transactions: txs || [], categories: [{ id: 'c1', name: '餐飲', kind: 'expense' },
  feed([row('a', 'esun:dep:5434', '2026-11-01', -100), row('b', 'esun:dep:5434', '2026-11-10', 500), row('c', 'esun:card', '2026-11-05', -80)])] });

test('還沒對應時「全部明細」列出每一筆銀行明細，新的在前，並標出狀態', () => {
  const b = bundle(base([{ id: 'x', name: '薪轉', type: 'bank', balance: 0 }]));
  assert.equal(b.J('bankAnyMapped()'), false);
  assert.deepEqual(b.J("bankNewest(bankItems()).map(i=>[i.x.id,bankKind(i)])"), [['esun:b', 'unmapped'], ['esun:c', 'unmapped'], ['esun:a', 'unmapped']]);
  b.run('acctFuture=()=>new Map()');
  const h = b.run("bankNewest(bankItems()).map(i=>bankRowHTML(i,'all')).join('')");
  assert.match(h, /bank-chip bank-unmapped">帳戶未對應/); assert.match(h, /交易b[\s\S]*交易c[\s\S]*交易a/); assert.doesNotMatch(h, /data-bank-rec/, '沒對應的帳戶不能記帳');
  assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())"), /2 筆明細，選擇對應的帳小簿帳戶/);
  b.run("acct('x').bankLink='esun:dep:5434';acct('x').bankFrom='2026-11-05'");
  assert.deepEqual(b.J("bankNewest(bankItems()).map(i=>bankKind(i))"), ['todo', 'unmapped', 'early']);
  assert.match(b.run("bankRowHTML(bankItemById('esun:b'),'all')"), /data-bank-rec/);
});
test('建議對應：名稱有銀行名、同幣別、沒被對應；多個時用末四碼挑', () => {
  const b = bundle(base([{ id: 'x', name: '玉山薪轉', type: 'bank', balance: 0 }, { id: 'y', name: '玉山 5434', type: 'bank', balance: 0 }, { id: 'j', name: '玉山日幣', type: 'bank', currency: 'JPY', balance: 0 }, { id: 'k1', name: '玉山 Pi', type: 'card', balance: 0 }, { id: 'k2', name: '玉山 熊本熊', type: 'card', balance: 0 }]));
  const f = 'bankFeeds()[0]';
  assert.equal(b.J(`bankSuggest(${f},${f}.accounts[0])?.id`), 'y', '兩個「玉山」帳戶，末四碼 5434 挑中 y');
  assert.equal(b.J(`bankSuggest(${f},${f}.accounts[1])?.id`), 'j', '日圓只配日圓帳戶');
  assert.equal(b.J(`bankSuggest(${f},${f}.accounts[2])?.id ?? null`), null, '兩張玉山卡分不出來就不建議');
  b.run("acct('y').bankLink='esun:card'"); assert.equal(b.J(`bankSuggest(${f},${f}.accounts[0])?.id`), 'x', '已對應別的的帳戶不算');
});
test('調成銀行餘額：記一筆餘額調整補上差額', () => {
  const b = bundle(base([{ id: 'y', name: '玉山', type: 'bank', balance: 20000, bankLink: 'esun:dep:5434', bankFrom: '2026-12-01' }]));
  b.run('acctFuture=()=>new Map()');
  assert.equal(b.J("bankDiff(acct('y'),bankFeeds()[0].accounts[0])"), 1089);
  assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())"), /data-bank-adj="esun:dep:5434"/);
  b.run("acctAdjustTo(acct('y'),Number(acct('y').balance)+bankDiff(acct('y'),bankFeeds()[0].accounts[0]),'','銀行同步對帳')");
  assert.equal(b.J("acct('y').balance"), 21089); assert.equal(b.J("bankDiff(acct('y'),bankFeeds()[0].accounts[0])"), 0);
  assert.match(b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())"), /✓ 餘額一致/);
  assert.equal(b.J("bankDiff(acct('y'),bankFeeds()[0].accounts[1])"), null, '幣別不同不比');
});
test('開啟頁面時先拉雲端資料，有對應時開在待處理', async () => {
  const b = bundle(base([{ id: 'y', name: '玉山', type: 'bank', balance: 0 }]));
  b.run("var __n=0,__tabs=[];window.MozeSync={isLoggedIn:()=>true,syncNow:async()=>{__n++;acct('y').bankLink='esun:dep:5434';acct('y').bankFrom='2026-01-01'}};sheetEl=()=>({hidden:true});renderBank=()=>__tabs.push(window.__bank.tab);save=async()=>{};render=()=>{};toast=()=>{}");
  await b.run('openBank()');
  assert.equal(b.J('__n'), 1); assert.deepEqual(b.J('__tabs'), ['all', 'todo'], '先開在全部明細，拉到對應後換到待處理');
  b.run("window.__bank.picked=true;window.__bank.tab='skip'"); await b.run('openBank()'); assert.equal(b.J('window.__bank.tab'), 'skip', '自己選過的分頁不改');
});
test('沒有銀行資料時說明這台裝置讀哪個雲端帳號；畫面更新時銀行頁也跟著更新', () => {
  const b = bundle({ accounts: [], projects: [], budgets: [], loans: [], recurring: [], transactions: [], categories: [] });
  b.run("window.MozeSync={isLoggedIn:()=>false}"); assert.match(b.run('bankSetupHTML()'), /還沒登入雲端同步/);
  b.run("window.MozeSync={isLoggedIn:()=>true,offline:()=>true}"); assert.match(b.run('bankSetupHTML()'), /離線模式/);
  b.run("window.MozeSync={isLoggedIn:()=>true,offline:()=>false,account:()=>'me<b>@x.tw',lastSyncAt:()=>new Date().toISOString()}");
  const h = b.run('bankSetupHTML()'); assert.match(h, /me&lt;b&gt;@x\.tw/); assert.match(h, /node cli\.mjs status/); assert.match(h, /data-bank-refresh/);
  assert.match(fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8'), /renderAccounts\(\);if\(typeof renderBank==='function'\)renderBank\(\);/);
  assert.match(fs.readFileSync(path.join(root, 'js', 'sync.js'), 'utf8'), /account:\(\)=>String\(state\.user\?\.email\|\|''\)/);
});
test('銀行帳戶列表預設收合（只記在這台裝置），收合時顯示帳戶數', () => {
  const b = bundle(base([{ id: 'x', name: '薪轉', type: 'bank', balance: 0 }]));
  b.run("var __ls={};localStorage={getItem:k=>__ls[k]??null,setItem:(k,v)=>{__ls[k]=String(v)}}");
  assert.deepEqual(b.J('bankOpened()'), []);
  assert.match(b.run('bankViewHTML(bankSt())[1]'), /class="bank-feed shut"/);
  assert.equal(b.J("bankFold('esun')"), true); assert.deepEqual(b.J('bankOpened()'), ['esun']);
  assert.match(b.run('bankViewHTML(bankSt())[1]'), /class="bank-feed"/);
  assert.doesNotMatch(b.run('bankViewHTML(bankSt())[1]'), /class="bank-feed shut"/);
  assert.equal(b.J("bankFold('esun')"), false); assert.deepEqual(b.J('bankOpened()'), []);
  const js = fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8'); assert.match(js, /data-bank-fold=/); assert.match(js, /個帳戶\$\{open \? `，\$\{open\} 個還沒對應`/);
  const css = fs.readFileSync(path.join(root, 'css', 'app.css'), 'utf8'); assert.match(css, /\.bank-map select,\.bank-map input\{color-scheme:dark;background:#101f2e/);
});
test('對應帳戶與起對帳日上下對齊，日期用 App 的日期選擇器', () => {
  const b = bundle(base([{ id: 'y', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:5434', bankFrom: '2026-10-28' }]));
  b.run('acctFuture=()=>new Map()'); const h = b.run("bankAcctHTML(bankFeeds()[0],bankFeeds()[0].accounts[0],new Map())");
  assert.match(h, /<label class="bank-f"><span>對應帳戶<\/span><select[\s\S]*<label class="bank-f"><span>起對帳日<\/span><input type="date" readonly data-dp="1" data-bank-from="y" value="2026-10-28"/);
});
test('銀行頁重繪：內容沒變不重寫、同分頁與換分頁保留捲動位置、重新開啟回到頂部、記帳／連結返回回到原位置', () => {
  const b = bundle(base([{ id: 'y', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:5434', bankFrom: '2026-01-01' }]));
  // innerHTML writes rebuild the scroll container, like the browser does (scrollTop back to 0)
  b.run(`acctFuture=()=>new Map();window.MozeSync={isLoggedIn:()=>true};var __w=0,__list=null;
    var __el={hidden:false,_h:'',get innerHTML(){return this._h},set innerHTML(v){__w++;this._h=v;__list={scrollTop:0}},querySelector:q=>q==='.recon-list'&&__el._h?__list:null};
    document={getElementById:k=>k==='bankBg'?__el:null,querySelector:q=>q==='#bankBg .recon-list'?__list:null};window.__bank={tab:'todo',link:null}`);
  b.run('renderBank()'); assert.equal(b.J('__w'), 1);
  b.run('__list.scrollTop=420;renderBank()'); assert.equal(b.J('__w'), 1, '內容沒變不重寫'); assert.equal(b.J('__list.scrollTop'), 420);
  b.run("acct('y').bankSkip=['esun:a'];renderBank()"); assert.equal(b.J('__w'), 2, '內容變了才重寫'); assert.equal(b.J('__list.scrollTop'), 420, '同分頁保留捲動位置');
  b.run("window.__bank.tab='all';renderBank()"); assert.equal(b.J('__w'), 3, '換分頁會重寫'); assert.equal(b.J('__list.scrollTop'), 420, '換分頁保留捲動位置');
  b.run("window.__bank.tab='todo';renderBank()"); assert.equal(b.J('__list.scrollTop'), 420, '換回原分頁仍保留捲動位置');
  // 重新開啟（openBank 會清掉 __bankView）從頂部開始
  b.run('__el.__bankView=null;renderBank()'); assert.equal(b.J('__list.scrollTop'), 0, '重新開啟從頂部開始');
  b.run("window.__bank.tab='all';renderBank()");
  const bf = fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8');
  assert.match(bf, /bg\.__bankView = null;/); assert.match(bf, /return \['list', /); assert.match(bf, /'link:' \+ s\.link/);
  // 記帳返回：隱藏期間瀏覽器會把 scrollTop 歸零，返回時回到記下的位置
  b.run('__list.scrollTop=300;window.__bank.scroll=bankListTop();__el.hidden=true;__list.scrollTop=0;__el.hidden=false;renderBank()');
  assert.equal(b.J('__list.scrollTop'), 300); assert.equal(b.J('window.__bank.scroll ?? null'), null);
  // 連結頁從頂部開始，返回列表回到原位置
  b.run("window.__bank.listScroll=bankListTop();window.__bank.link='esun:b';renderBank()"); assert.match(b.run('__el.innerHTML'), /連結到記錄/); assert.equal(b.J('__list.scrollTop'), 0);
  b.run('window.__bank.link=null;window.__bank.scroll=window.__bank.listScroll;window.__bank.listScroll=null;renderBank()'); assert.equal(b.J('__list.scrollTop'), 300);
  const js = fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8');
  assert.match(js, /data-bank-back\]'\)\) \{ s\.link = null; s\.scroll = s\.listScroll \?\? 0;/); assert.match(js, /s\.listScroll = bankListTop\(\); s\.link = b\.dataset\.bankLink/);
  assert.match(js, /bankSt\(\)\.scroll = bankListTop\(\); sheetEl\('bankBg'\)\.hidden = true/);
});
test('立即同步沒有變更時按鈕不會卡在「更新中…」；連結失敗時不套用列表捲動位置', async () => {
  const b = bundle(base([{ id: 'y', name: '玉山', type: 'bank', balance: 0, bankLink: 'esun:dep:5434', bankFrom: '2026-01-01' }]));
  // re-run bank-feed.js against a document that keeps the click handler
  b.run(`acctFuture=()=>new Map();save=async()=>{};render=()=>{};toast=()=>{};var __h={},__list=null,__seen='';
    var __el={hidden:false,_h:'',get innerHTML(){return this._h},set innerHTML(v){this._h=v;__list={scrollTop:0}},querySelector:q=>q==='.recon-list'&&__el._h?__list:null};
    document={getElementById:k=>k==='bankBg'?__el:null,querySelector:q=>q==='#bankBg .recon-list'?__list:null,addEventListener:(k,f)=>{__h[k]=f}};
    var __btn={disabled:false,textContent:'重新整理',dataset:{}};window.MozeSync={isLoggedIn:()=>true,syncNow:async()=>{__seen=__btn.textContent+'|'+__btn.disabled}};
    window.__bank={tab:'todo',link:null};var __click=m=>__h.click({target:{closest:q=>q==='#bankBg'?__el:m[q]||null}})`);
  b.run(fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8'));
  b.run('renderBank()');
  await b.run("__click({'[data-bank-refresh]':__btn})");
  assert.equal(b.J('__seen'), '更新中…|true', '同步期間顯示更新中');
  assert.equal(b.J('__btn.disabled'), false); assert.equal(b.J('__btn.textContent'), '重新整理', '無變更也恢復按鈕');
  b.run("window.__bank.link='esun:b';window.__bank.listScroll=300;renderBank()");
  await b.run("__click({'[data-bank-pick]':{dataset:{bankPick:'nope'}}})");
  assert.equal(b.J('window.__bank.scroll ?? null'), null); assert.equal(b.J('window.__bank.listScroll'), 300); assert.equal(b.J('window.__bank.link'), 'esun:b', '找不到記錄時留在連結頁');
});
test('按連結找得到的同金額交易記錄直接顯示在銀行同步列表列，可直接點擊連結', async () => {
  const b = bundle(base(
    [{ id: 'y', name: '台新 gogo', type: 'bank', balance: 0, bankLink: 'esun:dep:5434', bankFrom: '2026-01-01' }, { id: 'w', name: '錢包', type: 'cash', balance: 1000 }],
    [{ id: 't1', date: '2026-11-12', kind: 'expense', amount: 399, account: 'w', category: 'food', name: 'pidan 寵物貓砂', merchant: 'PChome', tags: [] }],
  ));
  b.run(`state.categories.find(c=>c.id==='__bank_esun__').bank.tx=[{id:'esun:p1',acct:'esun:dep:5434',date:'2026-11-11',amount:-399,currency:'TWD',desc:'連加＊ＰＣＨＯＭＥ 1 Taipei'}]`);
  b.run(`acctFuture=()=>new Map();save=async()=>{};render=()=>{};toast=()=>{};uiAsk=async()=>'keep';adjust=()=>{};var __h={},__list=null;
    var __el={hidden:false,_h:'',get innerHTML(){return this._h},set innerHTML(v){this._h=v;__list={scrollTop:0}},querySelector:q=>q==='.recon-list'&&__el._h?__list:null};
    document={getElementById:k=>k==='bankBg'?__el:null,querySelector:q=>q==='#bankBg .recon-list'?__list:null,addEventListener:(k,f)=>{__h[k]=f}};
    window.__bank={tab:'todo',link:null};var __click=m=>__h.click({target:{closest:q=>q==='#bankBg'?__el:m[q]||null}})`);
  b.run(fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8'));
  b.run('renderBank()');
  const html = b.run('__el.innerHTML');
  assert.match(html, /data-bank-pick="t1" data-bank-row="esun:p1"/);
  assert.match(html, /🔗 連結：pidan 寵物貓砂（錢包・\+1天）/);
  await b.run("__click({'[data-bank-pick]':{dataset:{bankPick:'t1',bankRow:'esun:p1'}}})");
  assert.deepEqual(b.J('bankTxIds(state.transactions[0])'), ['esun:p1']);
});
test('銀行同步可直接選擇現有借還款進行「還款並連結」（含列表直連與連結頁挑選）', async () => {
  const b = bundle({ ...base([{ id: 'y', name: '永豐大戶', type: 'bank', balance: 200000, bankLink: 'esun:dep:5434', bankFrom: '2026-01-01' }]),
    loans: [{ id: 'L1', direction: 'payable', person: '車貸', name: 'Karoq', amount: 150000, paid: 0, date: '2026-01-01', payments: [] }] });
  b.run(`state.categories.find(c=>c.id==='__bank_esun__').bank.tx=[{id:'esun:k1',acct:'esun:dep:5434',date:'2026-06-30',amount:-50000,currency:'TWD',desc:'手機轉帳',party:'****4505Ｋａｒｏｑ８到１２'}]`);
  b.run(`acctFuture=()=>new Map();save=async()=>{};render=()=>{};toast=()=>{};uiAsk=async()=>'ok';var __h={},__list=null;
    var __el={hidden:false,_h:'',get innerHTML(){return this._h},set innerHTML(v){this._h=v;__list={scrollTop:0}},querySelector:q=>q==='.recon-list'&&__el._h?__list:null};
    document={getElementById:k=>k==='bankBg'?__el:null,querySelector:q=>q==='#bankBg .recon-list'?__list:null,addEventListener:(k,f)=>{__h[k]=f}};
    window.__bank={tab:'todo',link:null};var __click=m=>__h.click({target:{closest:q=>q==='#bankBg'?__el:m[q]||null}})`);
  b.run(fs.readFileSync(path.join(root, 'js', 'bank-feed.js'), 'utf8'));
  b.run('renderBank()');
  assert.match(b.run('__el.innerHTML'), /data-bank-loan="L1" data-bank-row="esun:k1"/);
  assert.match(b.run('__el.innerHTML'), /🤝 還款並連結：車貸・Karoq/);
  b.run("window.__bank.link='esun:k1';renderBank()");
  assert.match(b.run('__el.innerHTML'), /現有借還款項目（點選直接記一筆還款並連結）/);
  await b.run("__click({'[data-bank-loan]':{dataset:{bankLoan:'L1'}}})");
  assert.equal(b.J('state.loans[0].paid'), 50000);
  assert.equal(b.J("acct('y').balance"), 150000);
  assert.deepEqual(b.J("bankTxIds(state.transactions.find(t=>t.kind==='loanPayment'))"), ['esun:k1']);
});
