// 帳小簿報帳同步 tests. Run: node --test tests/baozhang-sync.test.js
'use strict';
const { test, assert, fs, path, root } = require('./_bundle.js');
const os = require('node:os');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const lib = () => import(pathToFileURL(path.join(root, 'bank-agent', 'lib', 'baozhang.mjs')).href);

test('extractBaozhangRecords：篩選應收報帳（label、subcategory、分類名稱），排除應付與其他應收', async () => {
  const { extractBaozhangRecords } = await lib();
  const records = extractBaozhangRecords({
    accounts: [
      { record_id: 'a1', data: { name: '玉山銀行', currency: 'TWD' } },
      { record_id: 'a2', data: { name: '外幣戶', currency: 'USD' } },
    ],
    categories: [
      { record_id: 'c_bao', data: { name: '報帳', kind: 'receivable' } },
      { record_id: 'c_lend', data: { name: '借出', kind: 'receivable' } },
    ],
    transactions: [
      { record_id: 't1', data: { kind: 'loan', loanId: 'L1', time: '12:30', merchant: '台灣高鐵', category: 'c_bao' } },
      { record_id: 't3', data: { kind: 'loan', loanId: 'L3', time: '09:15', category: 'c_bao' } },
    ],
    loans: [
      { record_id: 'L1', updated_at: '2026-12-01T00:00:00Z', data: { id: 'L1', direction: 'receivable', label: '報帳', date: '2026-12-01', name: '高鐵車票', person: '公司', amount: 1490, paid: 0, account: 'a1', note: '出差' } },
      { record_id: 'L2', updated_at: '2026-11-20T00:00:00Z', data: { id: 'L2', direction: 'receivable', subcategory: '報帳', date: '2026-11-20', name: '客戶餐費', merchant: '鼎泰豐', person: '公司', amount: 800, paid: 800, account: 'a1', status: 'completed' } },
      { record_id: 'L3', updated_at: '2026-12-02T00:00:00Z', data: { id: 'L3', direction: 'receivable', date: '2026-12-02', name: '文具', person: '公司', amount: 50, paid: 10, account: 'a2', status: 'stopped' } },
      { record_id: 'L4', updated_at: '2026-12-03T00:00:00Z', data: { id: 'L4', direction: 'receivable', label: '代付', date: '2026-12-03', name: '代買', person: '小明', amount: 200, paid: 0, account: 'a1' } },
      { record_id: 'L5', updated_at: '2026-12-03T00:00:00Z', data: { id: 'L5', direction: 'payable', label: '報帳', date: '2026-12-03', name: '不應納入應付', person: '公司', amount: 100, paid: 0, account: 'a1' } },
    ],
  });

  assert.deepEqual(records.map(r => r.id), ['L2', 'L1', 'L3']);
  assert.deepEqual(records[0], {
    id: 'L2', date: '2026-11-20', time: '', dateTime: '2026-11-20', name: '客戶餐費', merchant: '鼎泰豐', person: '公司',
    amount: 800, paid: 800, outstanding: 0, currency: 'TWD', account: '玉山銀行',
    status: '已完成', label: '報帳', dueDate: '', note: '', updatedAt: '2026-11-20T00:00:00Z',
  });
  assert.equal(records[1].time, '12:30');
  assert.equal(records[1].dateTime, '2026-12-01 12:30');
  assert.equal(records[1].merchant, '台灣高鐵');
  assert.equal(records[1].status, '未收回');
  assert.equal(records[2].status, '已停止');
  assert.equal(records[2].currency, 'USD');
  assert.equal(records[2].outstanding, 40);
});

test('fetchAllEntityRecords：超過 1000 筆自動分頁抓完', async () => {
  const { fetchAllEntityRecords } = await lib();
  const calls = [];
  const fakeSupa = {
    async call(q) {
      calls.push(q);
      if (q.includes('offset=0')) return Array.from({ length: 1000 }, (_, i) => ({ record_id: `r${i}` }));
      return [{ record_id: 'r1000' }, { record_id: 'r1001' }];
    },
  };
  const rows = await fetchAllEntityRecords(fakeSupa, 'loans');
  assert.equal(rows.length, 1002);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('offset=1000'));
});

test('syncBaozhangToSheet：去重、sinceDate 篩選、分批上傳與 dry-run', async () => {
  const { syncBaozhangToSheet } = await lib();
  const supa = {
    async call(q) {
      if (q.includes('entity=eq.loans')) {
        return [
          { record_id: 'L1', data: { direction: 'receivable', label: '報帳', date: '2026-11-01', name: '舊的', person: '公司', amount: 100, paid: 0 } },
          { record_id: 'L2', data: { direction: 'receivable', label: '報帳', date: '2026-12-05', name: '已上傳', person: '公司', amount: 200, paid: 0 } },
          { record_id: 'L3', data: { direction: 'receivable', label: '報帳', date: '2026-12-06', name: '新A', person: '公司', amount: 300, paid: 0 } },
          { record_id: 'L4', data: { direction: 'receivable', label: '報帳', date: '2026-12-07', name: '新B', person: '公司', amount: 400, paid: 0 } },
        ];
      }
      return [];
    },
  };

  const posts = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    if (body.action === 'ids') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, sheetName: '報帳', headers: ['日期', '帳小簿ID'], rowCount: 1, ids: ['L2'] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, added: body.records.length, skipped: 0 }) };
  };

  const dry = await syncBaozhangToSheet({
    supa,
    webAppUrl: 'https://script.google.com/macros/s/demo/exec',
    token: 'secret-token',
    sinceDate: '2026-12-01',
    dryRun: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(dry.pendingCount, 2);
  assert.equal(posts.length, 1);

  const res = await syncBaozhangToSheet({
    supa,
    webAppUrl: 'https://script.google.com/macros/s/demo/exec',
    token: 'secret-token',
    sinceDate: '2026-12-01',
    batchSize: 1,
    fetchImpl: fakeFetch,
    log() {},
  });
  assert.equal(res.added, 2);
  assert.equal(posts.length, 4); // 1 ids (dry) + 1 ids (sync) + 2 append batches
  assert.deepEqual(posts[2].body.records.map(r => r.id), ['L3']);
  assert.deepEqual(posts[3].body.records.map(r => r.id), ['L4']);
});

test('validateWebAppUrl & callGasWebApp：阻擋非 Apps Script 網址與 HTML 錯誤頁', async () => {
  const { validateWebAppUrl, callGasWebApp } = await lib();
  assert.throws(() => validateWebAppUrl('https://evil.example.com/exec'), /script\.google\.com/);
  await assert.rejects(
    callGasWebApp('https://script.google.com/macros/s/demo/exec', { action: 'ids' }, {
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>Sign in</html>' }),
    }),
    /非 JSON/
  );
});

test('gas-baozhang-sync.gs：在模擬試算表環境測試自動建表頭、重複 ID 略過與驗證', () => {
  const gs = fs.readFileSync(path.join(root, 'tools', 'gas-baozhang-sync.gs'), 'utf8');
  const rows = [];
  const fakeSheet = {
    getName: () => '工作表1',
    getLastRow: () => rows.length,
    getLastColumn: () => rows[0]?.length || 0,
    getRange: (r, c, nr, nc) => ({
      getValues: () => rows.slice(r - 1, r - 1 + nr).map(row => row.slice(c - 1, c - 1 + nc)),
      setValues: vals => {
        for (let i = 0; i < vals.length; i++) {
          rows[r - 1 + i] = rows[r - 1 + i] || [];
          for (let j = 0; j < vals[i].length; j++) rows[r - 1 + i][c - 1 + j] = vals[i][j];
        }
      },
      setValue: v => {
        rows[r - 1] = rows[r - 1] || [];
        rows[r - 1][c - 1] = v;
      },
    }),
  };
  const fakeSs = { getSheets: () => [fakeSheet], getSheetByName: () => fakeSheet };
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => fakeSs, openById: () => fakeSs },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'SYNC_TOKEN' ? 'tok123' : null) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: s => ({ setMimeType: () => s }),
    },
    JSON, String, Array,
  });
  vm.runInContext(gs, ctx, { filename: 'gas-baozhang-sync.gs' });

  const call = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }));
  assert.equal(call({ token: 'wrong', action: 'ids' }).ok, false);
  assert.deepEqual(call({ token: 'tok123', action: 'ids' }).ids, []);

  const rec = { id: 'L1', date: '2026-12-07', time: '10:00', dateTime: '2026-12-07 10:00', name: '車資', merchant: '台灣高鐵', person: '公司', amount: 250, paid: 0, outstanding: 250, currency: 'TWD', account: '錢包', status: '未收回', label: '報帳', dueDate: '', note: '測試', updatedAt: '2026-12-07T02:00:00Z' };
  const r1 = call({ token: 'tok123', action: 'append', records: [rec] });
  assert.deepEqual({ ok: r1.ok, added: r1.added, skipped: r1.skipped }, { ok: true, added: 1, skipped: 0 });
  assert.equal(rows[0][0], '日期時間');
  assert.equal(rows[0][2], '店名');
  assert.equal(rows[1][0], '2026-12-07 10:00');
  assert.equal(rows[1][2], '台灣高鐵');
  const r2 = call({ token: 'tok123', action: 'append', records: [rec] });
  assert.deepEqual({ ok: r2.ok, added: r2.added, skipped: r2.skipped }, { ok: true, added: 0, skipped: 1 });
  assert.equal(rows.length, 2); // header + 1 record
  assert.deepEqual(call({ token: 'tok123', action: 'ids' }).ids, ['L1']);
});

test('GitHub Actions workflow 與匯出腳本包含報帳同步', async () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'baozhang-sync.yml'), 'utf8');
  assert.match(wf, /cron:\s*'0 0 \* \* \*'/);
  assert.match(wf, /node baozhang-sync\.mjs/);
  assert.match(wf, /GSHEET_WEBAPP_URL/);
  assert.match(wf, /GSHEET_WEBAPP_TOKEN/);
  assert.match(wf, /2026-12-07/);
  assert.doesNotMatch(wf, /^\s*if:.*\bsecrets\./m);

  const { exportBankAgent } = await import(pathToFileURL(path.join(root, 'tools', 'export-bank-agent.js')).href);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'zxb-export-bao-'));
  try {
    exportBankAgent(out);
    assert.equal(fs.existsSync(path.join(out, 'baozhang-sync.mjs')), true);
    const outWf = fs.readFileSync(path.join(out, '.github', 'workflows', 'baozhang-sync.yml'), 'utf8');
    assert.doesNotMatch(outWf, /working-directory:\s*bank-agent/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
