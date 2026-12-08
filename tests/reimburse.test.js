// 報帳審核網頁、Web Push (RFC 8291/8292)、LINE 通知與帳小簿確認入帳整合測試 (V27.6.0).
// Run: node --test tests/reimburse.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

function loadAppBundle() {
  const any = () => new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'length' ? 0 : any()),
    apply: () => any(),
    construct: () => any(),
    set: () => true,
  });
  const document = new Proxy({}, {
    get: (t, k) => (k === 'getElementById' ? () => null : k === 'querySelectorAll' ? () => [] : k === 'addEventListener' ? () => {} : any()),
  });
  let seq = 1;
  const ctx = vm.createContext({
    document,
    window: { MozeApp: {}, addEventListener() {} },
    navigator: {},
    location: { href: 'https://gshihwei.github.io/myMoze/index.html', search: '', hash: '', pathname: '/myMoze/index.html' },
    history: { replaceState() {} },
    localStorage: any(),
    indexedDB: any(),
    alert() {},
    confirm: () => true,
    console: { ...console, warn() {}, error() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    requestAnimationFrame() {},
    Intl, Date, Math, JSON, Number, String, Array, Map, Set, Promise, Object, URL, URLSearchParams,
    crypto: { randomUUID: () => `uuid-${seq++}` },
  });
  try { vm.runInContext(read('js/app.bundle.js'), ctx, { filename: 'app.bundle.js' }); } catch { /* UI bootstrap */ }
  return ctx;
}

async function importEsm(rel) {
  return import(pathToFileURL(path.join(root, rel)).href);
}

test('Edge Function logic: Token 雜湊、項目過濾、撥款驗證與 LINE Flex 訊息格式', async () => {
  const logic = await importEsm('supabase/functions/reimburse/logic.js');

  const tok = logic.generateToken(32);
  assert.equal(tok.length, 43);
  const h1 = await logic.sha256Hex(tok);
  const h2 = await logic.sha256Hex(tok);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);

  assert.equal(logic.allowOrigin('https://gshihwei.github.io'), 'https://gshihwei.github.io');
  assert.equal(logic.allowOrigin('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(logic.allowOrigin('https://evil.example'), '');
  assert.equal(logic.allowOrigin('https://my.site', 'https://my.site'), 'https://my.site');

  const clean = logic.sanitizeItem({
    loanId: 'L1',
    txDate: '2026-12-07',
    txTime: '14:30',
    name: '高鐵票',
    merchant: '台灣高鐵',
    person: '公司',
    amount: 1490,
    outstanding: 1490,
    currency: 'twd',
    invoiceNo: 'ab12345678',
    attachments: ['data:image/jpeg;base64,/9j/4AAQ', 'javascript:alert(1)', 'https://evil/x.png'],
  });
  assert.equal(clean.loan_id, 'L1');
  assert.equal(clean.currency, 'TWD');
  assert.equal(clean.invoice_no, 'AB12345678');
  assert.deepEqual(clean.attachments, ['data:image/jpeg;base64,/9j/4AAQ']);

  const pendingMap = new Map([
    ['L1', { loan_id: 'L1', name: '高鐵票', amount: 1490, outstanding: 1490, currency: 'TWD', tx_date: '2026-12-07' }],
    ['L2', { loan_id: 'L2', name: '計程車', amount: 500, outstanding: 500, currency: 'TWD', tx_date: '2026-12-08' }],
    ['L3', { loan_id: 'L3', name: 'AWS', amount: 20, outstanding: 20, currency: 'USD', tx_date: '2026-12-08' }],
  ]);

  const multiCur = logic.validatePayoutInput({ paidDate: '2026-12-08', items: [{ loanId: 'L1' }, { loanId: 'L3' }] }, pendingMap);
  assert.match(multiCur.error, /相同幣別/);

  const ok = logic.validatePayoutInput({
    paidDate: '2026-12-08',
    reviewerName: '陳會計',
    transferNote: '國泰後五碼 99881',
    items: [
      { loanId: 'L1', approvedAmount: 1490 },
      { loanId: 'L2', approvedAmount: 400, reviewerNote: '上限 400' },
    ],
  }, pendingMap);
  assert.equal(ok.error, undefined);
  assert.equal(ok.totalAmount, 1890);
  assert.equal(ok.currency, 'TWD');
  assert.equal(ok.approved.length, 2);

  const msg = logic.buildLinePayoutMessage(
    { id: 'payout-99', paid_date: '2026-12-08', total_amount: 1890, currency: 'TWD', reviewer_name: '陳會計', transfer_note: '國泰後五碼 99881' },
    ok.approved.map(a => ({ ...a.item, approved_amount: a.approved_amount })),
    'https://gshihwei.github.io/myMoze/'
  );
  assert.equal(msg.type, 'flex');
  assert.match(msg.altText, /NT\$1,890/);
  assert.equal(msg.contents.footer.contents[0].action.uri, 'https://gshihwei.github.io/myMoze/index.html?reimburse=payout-99');
});

test('Web Push (RFC 8292 VAPID + RFC 8291 aes128gcm): JWT 簽章驗證與密文可正確解密', async () => {
  const logic = await importEsm('supabase/functions/reimburse/logic.js');
  const wp = await importEsm('supabase/functions/reimburse/webpush.js');

  // 1. Generate VAPID keypair and verify ES256 JWT signature
  const vapidKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const vJwk = await crypto.subtle.exportKey('jwk', vapidKp.privateKey);
  const vPubRaw = new Uint8Array(65);
  vPubRaw[0] = 4;
  vPubRaw.set(logic.b64urlDecode(vJwk.x), 1);
  vPubRaw.set(logic.b64urlDecode(vJwk.y), 33);
  const vPubB64 = logic.b64urlEncode(vPubRaw);
  const vPrivB64 = vJwk.d;

  const jwt = await wp.signVapidJwt({
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
    subject: 'mailto:test@example.com',
    publicKey: vPubB64,
    privateKey: vPrivB64,
    now: 1700000000,
  });
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const payloadJson = JSON.parse(new TextDecoder().decode(logic.b64urlDecode(parts[1])));
  assert.equal(payloadJson.aud, 'https://fcm.googleapis.com');
  assert.equal(payloadJson.sub, 'mailto:test@example.com');
  const verified = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    vapidKp.publicKey,
    logic.b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  assert.equal(verified, true, 'VAPID ES256 signature must verify');

  // 2. Encrypt with RFC 8291 and decrypt with subscriber private key
  const uaKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKp.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const original = JSON.stringify({ title: '報帳已撥款 NT$1,890', payoutId: 'p-123' });

  const encrypted = await wp.encryptWebPushPayload(original, logic.b64urlEncode(uaPubRaw), logic.b64urlEncode(authSecret));
  assert.ok(encrypted.length > 86);

  // Parse RFC 8188 header and decrypt
  const salt = encrypted.slice(0, 16);
  const rs = new DataView(encrypted.buffer, encrypted.byteOffset).getUint32(16, false);
  const idlen = encrypted[20];
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asPubRaw = encrypted.slice(21, 21 + idlen);
  const ciphertext = encrypted.slice(21 + idlen);

  const asPubKey = await crypto.subtle.importKey('raw', asPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, uaKp.privateKey, 256));
  const hmac = async (k, d) => {
    const key = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, d));
  };
  const enc = s => new TextEncoder().encode(s);
  const cat = (...arrs) => { const o = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0)); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; };
  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, cat(enc('WebPush: info\x00'), uaPubRaw, asPubRaw, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc('Content-Encoding: aes128gcm\x00'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc('Content-Encoding: nonce\x00'), new Uint8Array([1])))).slice(0, 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, ciphertext));
  assert.equal(decrypted[decrypted.length - 1], 2);
  const plainText = new TextDecoder().decode(decrypted.slice(0, -1));
  assert.equal(plainText, original);
});

test('帳小簿整合：擷取報帳清單、確認收款帳戶入帳、差額處理與防重複入帳（冪等性）', () => {
  const ctx = loadAppBundle();
  vm.runInContext(`
    state = {
      accounts: [
        { id: 'card1', name: '玉山卡', type: 'card', balance: -2000, currency: 'TWD' },
        { id: 'bank1', name: '薪轉戶', type: 'bank', balance: 10000, currency: 'TWD' },
      ],
      categories: [
        { id: 'cat_bz', name: '報帳', kind: 'expense' },
        { id: 'cat_other', name: '其他', kind: 'expense' },
      ],
      projects: [],
      budgets: [],
      recurring: [],
      loans: [
        { id: 'L1', person: '公司', direction: 'receivable', amount: 1490, paid: 0, account: 'card1', date: '2026-12-07', name: '高鐵票', merchant: '台灣高鐵', label: '報帳', payments: [], status: 'active' },
        { id: 'L2', person: '公司', direction: 'receivable', amount: 500, paid: 0, account: 'card1', date: '2026-12-08', name: '計程車', label: '報帳', payments: [], status: 'active' },
        { id: 'L3', person: '朋友', direction: 'receivable', amount: 300, paid: 0, account: 'bank1', date: '2026-12-08', name: '聚餐代墊', label: '代墊', payments: [], status: 'active' },
        { id: 'L4', person: '公司', direction: 'receivable', amount: 200, paid: 200, account: 'card1', date: '2026-12-01', name: '舊報帳', label: '報帳', payments: [{ id: 'p0', date: '2026-12-02', amount: 200, account: 'bank1' }], status: 'completed' },
      ],
      transactions: [
        { id: 'T1', kind: 'loan', loanId: 'L1', date: '2026-12-07', time: '09:15', invoiceNo: 'AB12345678', attachments: ['data:image/jpeg;base64,/9j/4AAQ'], account: 'card1', amount: 1490, loanAction: 'lend' },
        { id: 'T2', kind: 'loan', loanId: 'L2', date: '2026-12-08', time: '18:00', account: 'card1', amount: 500, loanAction: 'lend' },
      ],
    };
  `, ctx);

  // 1. Collect active 報帳 items (excludes 非報帳 L3 and already settled L4)
  const col = JSON.parse(vm.runInContext(`JSON.stringify(reimburseCollect(state, '2026-12-01'))`, ctx));
  assert.equal(col.active.length, 2);
  assert.deepEqual(col.active.map(x => x.loanId), ['L1', 'L2']);
  assert.equal(col.active[0].invoiceNo, 'AB12345678');
  assert.equal(col.active[0].txTime, '09:15');
  assert.equal(col.active[0].attachments.length, 1);
  assert.deepEqual(col.settledLoanIds, ['L4']);

  // 2. Apply accountant payout: L1 full 1490, L2 partial 400 (with writeoff for 100 diff) into bank1
  const res1 = JSON.parse(vm.runInContext(`JSON.stringify(reimburseApplyPayout({
    id: 'payout-abc',
    paid_date: '2026-12-08',
    total_amount: 1890,
    currency: 'TWD',
    reviewer_name: '陳會計',
    transfer_note: '後五碼 12345',
    items: [
      { loan_id: 'L1', name: '高鐵票', amount: 1490, approved_amount: 1490 },
      { loan_id: 'L2', name: '計程車', amount: 500, approved_amount: 400, reviewer_note: '上限 400' },
    ],
  }, { accountId: 'bank1', date: '2026-12-08', underMap: { L2: 'writeoff' } }))`, ctx));

  assert.equal(res1.ok, true);
  assert.equal(res1.appliedCount, 2);
  assert.equal(res1.totalApplied, 1890);

  const after = JSON.parse(vm.runInContext(`JSON.stringify({
    bankBal: state.accounts.find(a => a.id === 'bank1').balance,
    l1: state.loans.find(l => l.id === 'L1'),
    l2: state.loans.find(l => l.id === 'L2'),
    payTxs: state.transactions.filter(t => t.reimbursePayoutId === 'payout-abc'),
    writeOffTx: state.transactions.find(t => t.kind === 'expense' && t.name.includes('報帳核減差額')),
  })`, ctx));

  // Bank balance: 10000 + 1490 + 400 = 11890 (writeOff adds 100 loanPay and subtracts 100 expense → net +0!)
  assert.equal(after.bankBal, 11890);
  assert.equal(after.l1.status, 'completed');
  assert.equal(after.l1.paid, 1490);
  assert.equal(after.l2.status, 'completed');
  assert.equal(after.l2.paid, 500);
  assert.equal(after.writeOffTx.amount, 100);
  assert.equal(after.payTxs.length, 2);
  assert.equal(after.payTxs[0].splitGroup.id, 'reimburse-payout-abc');

  // 3. Idempotency: re-applying the same payout must skip both loans and NOT double-credit bank1
  const res2 = JSON.parse(vm.runInContext(`JSON.stringify(reimburseApplyPayout({
    id: 'payout-abc',
    paid_date: '2026-12-08',
    total_amount: 1890,
    currency: 'TWD',
    items: [
      { loan_id: 'L1', name: '高鐵票', amount: 1490, approved_amount: 1490 },
      { loan_id: 'L2', name: '計程車', amount: 500, approved_amount: 400 },
    ],
  }, { accountId: 'bank1', date: '2026-12-08' }))`, ctx));
  assert.equal(res2.appliedCount, 0);
  assert.equal(res2.skipped.length, 2);
  const bankBal2 = vm.runInContext(`state.accounts.find(a => a.id === 'bank1').balance`, ctx);
  assert.equal(bankBal2, 11890);

  // 4. Deep link & notification count
  const deep = JSON.parse(vm.runInContext(`JSON.stringify(deepParse('?reimburse=payout-xyz'))`, ctx));
  assert.equal(deep.reimburse, 'payout-xyz');
  const nCount = vm.runInContext(`reimburseSt().pendingPayouts = [{ id: 'p1', total_amount: 500, currency: 'TWD', item_count: 1 }]; noticeCount();`, ctx);
  assert.ok(nCount >= 1);
});

test('Service Worker 與報帳審核網頁檔案存在且包含必要安全與 Push 設定', () => {
  const sw = read('sw.js');
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /addEventListener\('notificationclick'/);
  assert.match(sw, /reimburse\\\.html/);

  const portalHtml = read('reimburse.html');
  assert.match(portalHtml, /Content-Security-Policy/);
  assert.match(portalHtml, /referrer" content="no-referrer"/);
  assert.match(portalHtml, /js\/reimburse-portal\.js/);
});

test('報帳設定：未建立私密連結前仍可勾選啟用（自動建立連結並同步）與輸入框樣式', async () => {
  const listeners = new Map();
  const box = { innerHTML: '' };
  const titleInput = { id: 'rbTitle', value: '公司報帳' };
  const dateInput = { id: 'rbSinceDate', value: '2026-12-01' };
  const enabledInput = { id: 'rbEnabled', checked: false, disabled: false };
  const els = { reimburseSettings: box, rbTitle: titleInput, rbSinceDate: dateInput, rbEnabled: enabledInput };
  const storage = new Map();
  const calls = [];
  const any = () => new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'length' ? 0 : any()),
    apply: () => any(),
    construct: () => any(),
    set: () => true,
  });
  const document = new Proxy({}, {
    get: (t, k) => {
      if (k === 'getElementById') return id => els[id] || null;
      if (k === 'querySelectorAll') return () => [];
      if (k === 'addEventListener') return (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      };
      return any();
    },
  });
  const ctx = vm.createContext({
    document,
    window: {
      MozeApp: {},
      addEventListener() {},
      MozeSync: {
        isLoggedIn: () => true,
        offline: () => false,
        account: () => 'u1',
        invoke: async (fn, body) => {
          calls.push({ fn, body });
          if (body.action === 'owner_rotate_token') {
            return { data: { ok: true, token: 'tok_12345678901234567890123456', enabled: true, title: body.title, sinceDate: body.sinceDate } };
          }
          if (body.action === 'owner_sync_items') return { data: { ok: true, synced: 0, archived: 0 } };
          if (body.action === 'owner_status') {
            return { data: { ok: true, portal: { enabled: true, hasToken: true, title: '公司報帳', sinceDate: '2026-12-01' }, pendingPayouts: [], appliedPayouts: [], notifyConfig: {} } };
          }
          return { data: { ok: true } };
        },
      },
    },
    navigator: {},
    location: { href: 'https://gshihwei.github.io/myMoze/index.html', search: '', hash: '', pathname: '/myMoze/index.html' },
    history: { replaceState() {} },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    indexedDB: {},
    alert() {},
    confirm: () => true,
    toast() {},
    console: { ...console, warn() {}, error() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    requestAnimationFrame() {},
    Intl, Date, Math, JSON, Number, String, Array, Map, Set, Promise, Object, URL, URLSearchParams,
    crypto: { randomUUID: () => 'uuid-1' },
  });
  try { vm.runInContext(read('js/app.bundle.js'), ctx, { filename: 'app.bundle.js' }); } catch {}
  vm.runInContext(`state = { accounts: [], categories: [], projects: [], transactions: [], budgets: [], recurring: [], loans: [] };`, ctx);

  // 1. Before token exists, #rbEnabled must NOT be disabled
  vm.runInContext(`renderReimburseSettings()`, ctx);
  assert.match(box.innerHTML, /id="rbEnabled"/);
  assert.doesNotMatch(box.innerHTML, /id="rbEnabled"[^>]*disabled/);

  // 2. Checking #rbEnabled when !hasToken should automatically rotate token and sync
  enabledInput.checked = true;
  for (const fn of (listeners.get('change') || [])) {
    await fn({ target: enabledInput });
  }
  assert.ok(calls.some(c => c.body.action === 'owner_rotate_token' && c.body.title === '公司報帳' && c.body.sinceDate === '2026-12-01'));
  assert.ok(calls.some(c => c.body.action === 'owner_sync_items'));
  assert.equal(vm.runInContext(`reimburseSt().portal.hasToken`, ctx), true);
  assert.equal(vm.runInContext(`reimburseSt().portal.enabled`, ctx), true);

  // 3. CSS styles .setting text/date inputs cleanly for dark mode
  const appCss = read('css/app.css');
  assert.match(appCss, /\.setting input:not\(\[type=checkbox\]\):not\(\[type=radio\]\):not\(\[type=color\]\)\{[^}]*background:#101f2e/);
});
