// 多類別 tests (V26.90)
'use strict';
const { bundle, test, assert } = require('./_bundle.js');
const st = () => ({ accounts: [{ id: 'a', name: 'A', type: 'bank', balance: 0 }, { id: 'p', name: 'P', type: 'ewallet', balance: 0 }], categories: [{ id: 'f', name: 'F', kind: 'expense' }, { id: 'g', name: 'G', kind: 'expense' }], projects: [], budgets: [], loans: [], recurring: [], transactions: [] });
const I = o => JSON.stringify({ tab: 'expense', kind: 'expense', category: 'f', expr: '100', account: 'a', ...o });
test('合計：支出、代付、借入', () => {
  const b = bundle(st());
  assert.equal(b.run(`itemsTotal([${I()},${I({ expr: '200+50', discount: 50 })}])`), -300);
  assert.equal(b.run(`itemsTotal([${I({ tab: 'payable' })},${I()}])`), 0); // 別人幫你先出錢
  assert.equal(b.run(`itemsTotal([${I()},${I({ tab: 'receivable', expr: '180' })}])`), -280);
});
test('同帳戶同專案只差類別＝同一筆；其餘分成多筆', () => {
  const b = bundle(st()), u = l => b.run(`itemsUniform([${l.join(',')}])`);
  assert.equal(u([I(), I({ category: 'g' })]), true); assert.equal(u([I(), I({ account: 'p' })]), false); assert.equal(u([I(), I({ project: 'x' })]), false); assert.equal(u([I(), I({ tab: 'receivable' })]), false); assert.equal(u([I(), I({ kind: 'income' })]), false); assert.equal(u([I(), I({ name: '另一個' })]), false); assert.equal(u([I({ name: '晚餐' }), I({ category: 'g' })]), true);
});
test('檢查', () => { const b = bundle(st()); assert.match(b.J(`itemsCheck([${I()},${I({ expr: '' })}])`).error, /第 2 項/); assert.match(b.J(`itemsCheck([${I()},${I({ tab: 'transfer', kind: 'transfer' })}])`).error, /轉帳/); assert.deepEqual(b.J(`itemsCheck([${I()},${I()}])`), {}); });
test('讀回：拆帳與拆帳組', () => {
  const s = st(); s.transactions = [{ id: 't', kind: 'expense', amount: 270, account: 'a', category: 'f', date: '2026-11-01', name: 'n', fee: 0, discount: 30, feeIncluded: true, splits: [{ category: 'f', amount: 180, base: 200 }, { category: 'g', amount: 90, base: 100 }] }, { id: 'x', kind: 'expense', amount: 10, account: 'a', category: 'f', date: '2026-11-01', name: 'x', splitGroup: { id: 'G', n: 1, total: 2 } }, { id: 'y', kind: 'loan', direction: 'receivable', loanRecord: true, amount: 20, account: 'a', date: '2026-11-01', name: 'y', splitGroup: { id: 'G', n: 2, total: 2 } }];
  const b = bundle(s); const l = b.J('itemsOfTx(state.transactions[0])'); assert.deepEqual(l.map(x => [x.category, x.expr, x.discount]), [['f', '200', 20], ['g', '100', 10]]); assert.deepEqual(b.J('itemsOfTx(state.transactions[0]).map(itemNet)'), [180, 90]);
  assert.deepEqual(b.J('itemsOfTx(state.transactions[1])').map(x => [x.id, x.tab, x.locked]), [['x', 'expense', false], ['y', 'receivable', true]]); assert.equal(b.run("itemsOfTx({id:'z',kind:'expense'})"), null);
});

// Helper: minimal DOM harness to run entry-ui.js + app.js submitTx/submitItems end-to-end.
function entryHarness(initialState) {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const root = path.join(__dirname, '..');
  let uid = 0;
  function makeClassList() {
    const s = new Set();
    return {
      add: (...ks) => ks.forEach(k => s.add(k)),
      remove: (...ks) => ks.forEach(k => s.delete(k)),
      toggle: (k, f) => (f === undefined ? (s.has(k) ? (s.delete(k), false) : (s.add(k), true)) : (f ? (s.add(k), true) : (s.delete(k), false))),
      contains: k => s.has(k),
      list: () => [...s],
    };
  }
  function makeEl(tag, extra = {}) {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: extra.id || '', name: extra.name || '', type: extra.type || '', value: extra.value ?? '',
      checked: !!extra.checked, hidden: false, style: {}, dataset: {}, children: [], options: [], parentNode: { hidden: false },
      classList: makeClassList(),
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = String(v); if (v === '') this.children = []; },
      textContent: '',
      appendChild(c) { this.children.push(c); return c; },
      remove() {},
      addEventListener() {},
      dispatchEvent() {},
      querySelector(sel) {
        if (sel === '[data-split-category]') return this._catEl || null;
        if (sel === '[data-split-amount]') return this._amtEl || null;
        if (sel === '[data-remove-split]') return { onclick: null };
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.split-row') return this.children.filter(c => c.className === 'split-row');
        return [];
      },
      closest() { return null; },
      setAttribute() {},
      ...extra,
    };
    return el;
  }
  const fields = {
    kind: makeEl('input', { name: 'kind', type: 'radio', value: 'expense', checked: true }),
    amount: makeEl('input', { id: 'amountInput', name: 'amount', value: '' }),
    category: makeEl('select', { id: 'formCategory', name: 'category', value: 'f' }),
    account: makeEl('select', { id: 'formAccount', name: 'account', value: 'a' }),
    toAccount: makeEl('select', { id: 'formToAccount', name: 'toAccount', value: 'p' }),
    project: makeEl('select', { id: 'formProject', name: 'project', value: '' }),
    toProject: makeEl('select', { id: 'formToProject', name: 'toProject', value: '' }),
    person: makeEl('input', { name: 'person', value: '' }),
    merchant: makeEl('input', { name: 'merchant', value: '' }),
    name: makeEl('input', { name: 'name', value: '' }),
    note: makeEl('textarea', { name: 'note', value: '' }),
    date: makeEl('input', { name: 'date', value: '2026-12-14' }),
    time: makeEl('input', { name: 'time', value: '12:00' }),
    tags: makeEl('input', { name: 'tags', value: '' }),
    fee: makeEl('input', { id: 'entryFee', name: 'fee', value: '' }),
    discount: makeEl('input', { id: 'entryDiscount', name: 'discount', value: '' }),
    invoiceNo: makeEl('input', { name: 'invoiceNo', value: '' }),
    invoiceCode: makeEl('input', { name: 'invoiceCode', value: '' }),
    evType: makeEl('input', { name: 'evType', value: 'single' }),
    postMode: makeEl('select', { name: 'postMode', value: 'now' }),
    pending: makeEl('input', { name: 'pending', type: 'checkbox', checked: false }),
    depOn: makeEl('input', { name: 'depOn', type: 'checkbox', checked: false }),
    instOn: makeEl('input', { name: 'instOn', type: 'checkbox', checked: false }),
    loanExisting: makeEl('input', { name: 'loanExisting', type: 'checkbox', checked: false }),
    convAuto: makeEl('input', { name: 'convAuto', type: 'checkbox', checked: true }),
    convAmount: makeEl('input', { name: 'convAmount', value: '' }),
    postOn: makeEl('input', { name: 'postOn', value: '' }),
    depAmount: makeEl('input', { name: 'depAmount', value: '' }),
    depDate: makeEl('input', { name: 'depDate', value: '' }),
    instCount: makeEl('input', { name: 'instCount', value: '3' }),
    instStart: makeEl('input', { name: 'instStart', value: '1' }),
    instMethod: makeEl('select', { name: 'instMethod', value: '' }),
    instRate: makeEl('input', { name: 'instRate', value: '' }),
    instGrace: makeEl('input', { name: 'instGrace', value: '0' }),
    instHow: makeEl('select', { name: 'instHow', value: 'round' }),
    instEach: makeEl('input', { name: 'instEach', value: '' }),
    instEvery: makeEl('input', { name: 'instEvery', value: '1' }),
    instFirst: makeEl('input', { name: 'instFirst', value: '' }),
    instPost: makeEl('select', { name: 'instPost', value: 'now' }),
    instReward: makeEl('select', { name: 'instReward', value: 'each' }),
    instRem: makeEl('select', { name: 'instRem', value: 'first' }),
    instInt: makeEl('input', { name: 'instInt', type: 'checkbox', checked: true }),
    instDaily: makeEl('select', { name: 'instDaily', value: '' }),
    instRateType: makeEl('select', { name: 'instRateType', value: 'year' }),
    rcFreq: makeEl('select', { name: 'rcFreq', value: 'month' }),
    rcInterval: makeEl('input', { name: 'rcInterval', value: '1' }),
    rcStartNo: makeEl('input', { name: 'rcStartNo', value: '1' }),
    rcEndType: makeEl('select', { name: 'rcEndType', value: 'never' }),
    rcEndCount: makeEl('input', { name: 'rcEndCount', value: '12' }),
    rcEndDate: makeEl('input', { name: 'rcEndDate', value: '' }),
    rcPost: makeEl('select', { name: 'rcPost', value: 'auto' }),
    rcAdjust: makeEl('select', { name: 'rcAdjust', value: '' }),
    loanNext: makeEl('input', { name: 'loanNext', value: '' }),
    loanInstType: makeEl('select', { name: 'loanInstType', value: 'loan' }),
    fxFeeOn: makeEl('input', { name: 'fxFeeOn', type: 'checkbox', checked: false }),
  };
  const modalBg = makeEl('div', { id: 'modalBg' });
  const splitRows = makeEl('div', { id: 'splitRows' });
  const txForm = makeEl('form', {
    id: 'txForm',
    elements: fields,
    reset() {
      for (const [k, el] of Object.entries(fields)) {
        if (el.type === 'checkbox') el.checked = k === 'convAuto';
        else if (k === 'evType') el.value = 'single';
        else if (k === 'postMode') el.value = 'now';
        else if (k === 'date') el.value = '2026-12-14';
        else if (k !== 'kind') el.value = '';
      }
    },
  });
  const byId = {
    modalBg, splitRows, txForm,
    amountInput: fields.amount, formCategory: fields.category, formAccount: fields.account,
    formToAccount: fields.toAccount, formProject: fields.project, formToProject: fields.toProject,
    entryFee: fields.fee, entryDiscount: fields.discount,
    modalTitle: makeEl('h2', { id: 'modalTitle' }),
    entryFeeName: makeEl('input', { id: 'entryFeeName', value: '' }),
    entryDiscountName: makeEl('input', { id: 'entryDiscountName', value: '' }),
    entryItems: makeEl('div', { id: 'entryItems' }),
    entryPresets: makeEl('div', { id: 'entryPresets' }),
    categoryChoices: makeEl('div', { id: 'categoryChoices' }),
    accountChoices: makeEl('div', { id: 'accountChoices' }),
    entityBg: makeEl('div', { id: 'entityBg' }),
  };
  const radios = {
    expense: makeEl('input', { name: 'kind', type: 'radio', value: 'expense', checked: true }),
    income: makeEl('input', { name: 'kind', type: 'radio', value: 'income', checked: false }),
    transfer: makeEl('input', { name: 'kind', type: 'radio', value: 'transfer', checked: false }),
  };
  const docListeners = {};
  const document = {
    documentElement: { dataset: {} },
    getElementById: id => byId[id] || null,
    createElement: tag => {
      const d = makeEl(tag);
      const origSet = Object.getOwnPropertyDescriptor(d, 'innerHTML').set;
      Object.defineProperty(d, 'innerHTML', {
        get() { return d._innerHTML; },
        set(v) {
          origSet.call(d, v);
          const m = String(v).match(/data-split-amount[^>]*value="([^"]*)"/);
          d._catEl = { value: '', addEventListener() {} };
          d._amtEl = { value: m ? m[1] : '', addEventListener() {} };
        },
      });
      return d;
    },
    querySelector: sel => {
      if (sel === 'input[name="kind"]:checked' || sel === 'input[name=kind]:checked') return Object.values(radios).find(r => r.checked) || radios.expense;
      const m = sel.match(/^input\[name="?kind"?\]\[value="([^"]+)"\]$/);
      if (m) return radios[m[1]] || null;
      return null;
    },
    querySelectorAll: sel => (sel === 'input[name="kind"]' || sel === 'input[name=kind]' ? Object.values(radios) : []),
    addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
  };
  class FormData {
    constructor(form) { this._form = form; }
    get(k) {
      if (k === 'kind') return (Object.values(radios).find(r => r.checked) || radios.expense).value;
      const el = this._form.elements[k];
      if (!el) return null;
      if (el.type === 'checkbox') return el.checked ? 'on' : null;
      return el.value ?? '';
    }
    getAll() { return []; }
  }
  const alerts = [];
  const win = { MozeApp: {} };
  const ctx = vm.createContext({
    document, window: win, FormData, navigator: {}, location: { href: 'https://example.com/' },
    Event: class Event { constructor(t) { this.type = t; } },
    addEventListener() {}, removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    indexedDB: { open: () => ({}) }, alert: m => alerts.push(m), confirm: () => true,
    console: { ...console, warn() {}, error() {} },
    setTimeout: fn => { fn(); return 0; }, clearTimeout() {}, setInterval: () => 0, requestAnimationFrame() {},
    Intl, Date, Math, JSON, Number, String, Array, Map, Set, Promise, Object,
    crypto: { randomUUID: () => `uuid-${++uid}` },
  });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'app.bundle.js'), 'utf8'), ctx, { filename: 'app.bundle.js' });
  vm.runInContext(`
    state = ${JSON.stringify(initialState)};
    window.mozeState = state;
    save = async () => {};
    render = () => {};
    renderLoans = () => {};
  `, ctx);
  const fireClick = target => { for (const fn of docListeners.click || []) fn({ target }); };
  return {
    ctx, fields, modalBg, alerts, fireClick,
    run: c => vm.runInContext(c, ctx),
    J: c => JSON.parse(vm.runInContext(`JSON.stringify(${c})`, ctx)),
  };
}

test('編輯既有單筆交易拆成兩個不同名稱消費：儲存後為 2 筆（非 3 筆）且餘額正確', async () => {
  const s = st();
  s.accounts[0].balance = 500; // started at 1000, spent 500
  s.transactions = [{ id: 'orig1', kind: 'expense', amount: 500, account: 'a', category: 'f', date: '2026-12-14', time: '12:00', name: '全聯', merchant: '全聯', person: '', project: '', note: '', tags: [] }];
  const h = entryHarness(s);
  h.run(`window.openTx('expense', state.transactions[0])`);
  assert.equal(h.modalBg.classList.contains('editing'), true);
  assert.equal(h.modalBg.classList.contains('multi-items'), false);
  // Change item 0 amount to 300, then click 拆帳
  h.run(`window.entrySetAmount(300)`);
  h.run(`window.entryItems.add()`);
  assert.equal(h.modalBg.classList.contains('multi-items'), true);
  // Set item 1 to 200 with a different name so itemsUniform is false
  h.fields.category.value = 'g';
  h.fields.name.value = '日用品';
  h.run(`window.entrySetAmount(200)`);
  await h.run(`submitTx({ preventDefault() {} })`);
  assert.deepEqual(h.alerts, []);
  const txs = h.J('state.transactions');
  assert.equal(txs.length, 2, '應只有 2 筆記錄，不應殘留原本第 3 筆');
  assert.equal(txs[0].id, 'orig1');
  assert.equal(txs[0].amount, 300);
  assert.equal(txs[1].amount, 200);
  assert.equal(txs[1].name, '日用品');
  assert.equal(txs[0].splitGroup.id, txs[1].splitGroup.id);
  assert.deepEqual([txs[0].splitGroup.n, txs[1].splitGroup.n], [1, 2]);
  assert.equal(h.run('state.accounts[0].balance'), 500);
});

test('編輯既有單筆交易拆成兩個同屬多類別消費：儲存後維持 1 筆多類別（非 2 筆）且餘額正確', async () => {
  const s = st();
  s.accounts[0].balance = 500;
  s.transactions = [{ id: 'orig2', kind: 'expense', amount: 500, account: 'a', category: 'f', date: '2026-12-14', time: '12:00', name: '全聯', merchant: '', person: '', project: '', note: '', tags: [] }];
  const h = entryHarness(s);
  h.run(`window.openTx('expense', state.transactions[0])`);
  h.run(`window.entrySetAmount(300)`);
  h.run(`window.entryItems.add()`);
  h.fields.category.value = 'g';
  h.run(`window.entrySetAmount(200)`);
  await h.run(`submitTx({ preventDefault() {} })`);
  assert.deepEqual(h.alerts, []);
  const txs = h.J('state.transactions');
  assert.equal(txs.length, 1);
  assert.equal(txs[0].id, 'orig2');
  assert.equal(txs[0].amount, 500);
  assert.equal(txs[0].splits.length, 2);
  assert.equal(h.run('state.accounts[0].balance'), 500);
});

test('編輯既有單筆交易，把其中一部分拆成「報帳」（應收款項）：產生 1 支出 + 1 報帳且進入報帳清單', async () => {
  const s = st();
  s.accounts[0].balance = 500;
  s.transactions = [{ id: 'orig3', kind: 'expense', amount: 500, account: 'a', category: 'f', date: '2026-12-14', time: '12:00', name: '聚餐', merchant: '餐廳', person: '', project: '', note: '', tags: [] }];
  const h = entryHarness(s);
  h.run(`window.openTx('expense', state.transactions[0])`);
  h.run(`window.entrySetAmount(300)`);
  h.run(`window.entryItems.add()`);
  assert.equal(h.modalBg.classList.contains('multi-items'), true);
  // Switch item 1 to 應收款項 -> 報帳
  h.fireClick({ closest: s => (s === '#entryTabs [data-etab-btn]' ? { dataset: { etabBtn: 'receivable' } } : null) });
  h.fireClick({ closest: s => (s === '#entryPresets [data-preset]' ? { dataset: { preset: '報帳' } } : null) });
  h.fields.person.value = '公司';
  h.fields.name.value = '聚餐報帳';
  h.run(`window.entrySetAmount(200)`);
  await h.run(`submitTx({ preventDefault() {} })`);
  assert.deepEqual(h.alerts, []);
  const txs = h.J('state.transactions');
  const loans = h.J('state.loans');
  assert.equal(txs.length, 2);
  assert.equal(loans.length, 1);
  assert.equal(loans[0].label, '報帳');
  assert.equal(loans[0].amount, 200);
  assert.equal(loans[0].person, '公司');
  assert.equal(txs[0].id, 'orig3');
  assert.equal(txs[0].amount, 300);
  assert.equal(txs[1].kind, 'loan');
  assert.equal(txs[1].amount, 200);
  assert.equal(txs[0].splitGroup.id, txs[1].splitGroup.id);
  assert.equal(h.run('state.accounts[0].balance'), 500);
  // Recognized by reimburseCollect, splitGroupDetail & itemsOfTx
  assert.equal(h.J('reimburseCollect(state)').active.length, 1);
  assert.match(h.run('splitGroupDetail(state.transactions[0])'), /報帳/);
  assert.equal(h.J('itemsOfTx(state.transactions[0])')[1].preset, '報帳');
});

test('編輯既有單筆交易，把第 1 項改成報帳、第 2 項為支出：原記錄清除、保留銀行連結且餘額正確', async () => {
  const s = st();
  s.accounts[0].balance = 500;
  s.transactions = [{ id: 'orig4', kind: 'expense', amount: 500, account: 'a', category: 'f', date: '2026-12-14', time: '12:00', name: '高鐵與便當', merchant: '', person: '', project: '', note: '', tags: [], bankId: 'bank-row-1' }];
  const h = entryHarness(s);
  h.run(`window.openTx('expense', state.transactions[0])`);
  h.run(`window.entryItems.add()`);
  // Item 1: expense 200
  h.fields.category.value = 'g';
  h.fields.name.value = '便當';
  h.run(`window.entrySetAmount(200)`);
  // Switch back to item 0 and turn it into 報帳 300
  h.run(`window.entryItems.go(0)`);
  h.fireClick({ closest: s => (s === '#entryTabs [data-etab-btn]' ? { dataset: { etabBtn: 'receivable' } } : null) });
  h.fireClick({ closest: s => (s === '#entryPresets [data-preset]' ? { dataset: { preset: '報帳' } } : null) });
  h.fields.person.value = '公司';
  h.fields.name.value = '高鐵';
  h.run(`window.entrySetAmount(300)`);
  await h.run(`submitTx({ preventDefault() {} })`);
  assert.deepEqual(h.alerts, []);
  const txs = h.J('state.transactions');
  assert.equal(txs.length, 2);
  assert.equal(txs.some(x => x.id === 'orig4'), false);
  assert.equal(txs[0].kind, 'loan');
  assert.equal(txs[0].amount, 300);
  assert.equal(txs[0].bankId, 'bank-row-1');
  assert.equal(txs[1].kind, 'expense');
  assert.equal(txs[1].amount, 200);
  assert.equal(txs[0].splitGroup.id, txs[1].splitGroup.id);
  assert.equal(h.run('state.accounts[0].balance'), 500);
});

test('拆帳儲存中連點兩次不會多寫出第 3 筆記錄', async () => {
  const s = st();
  s.accounts[0].balance = 1000;
  const h = entryHarness(s);
  h.run(`save = () => Promise.resolve()`);
  h.run(`window.openTx('expense')`);
  h.fields.account.value = 'a';
  h.fields.category.value = 'f';
  h.fields.name.value = '便當';
  h.run(`window.entrySetAmount(100)`);
  h.run(`window.entryItems.add()`);
  h.fields.category.value = 'g';
  h.fields.name.value = '飲料';
  h.run(`window.entrySetAmount(50)`);
  await h.run(`Promise.all([submitTx({ preventDefault() {} }), submitTx({ preventDefault() {} })])`);
  assert.equal(h.J('state.transactions').length, 2);
  assert.equal(h.run('state.accounts[0].balance'), 850);
});

test('編輯模式拆帳時 CSS 不隱藏應收／應付款項頁籤', () => {
  const fs = require('node:fs'), path = require('node:path');
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'app.css'), 'utf8');
  assert.match(css, /#modalBg\.editing:not\(\.multi-items\)\s+\[data-etab-btn=receivable\]/);
  assert.match(css, /#modalBg\.editing:not\(\.multi-items\)\s+\[data-etab-btn=payable\]/);
});
