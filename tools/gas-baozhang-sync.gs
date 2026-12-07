/**
 * 帳小簿「報帳」紀錄自動寫入 Google 試算表 (Google Apps Script Web App)
 *
 * 部署步驟：
 * 1. 開啟目標試算表：https://docs.google.com/spreadsheets/d/1WgfRYdXS5CuITgdDCwAylMpbi6Eq3a6g9SD29on86Kc/
 * 2. 點選上方選單「擴充功能」→「Apps Script」。
 * 3. 將本檔案內容完整貼入編輯器中（取代原本的 Code.gs）並儲存。
 * 4. 點選左側「專案設定」（齒輪圖示）→ 最下方「指令碼屬性」→「新增指令碼屬性」：
 *    - 屬性名稱：SYNC_TOKEN
 *    - 值：自訂一組高強度隨機密鑰（與 GitHub Secret `GSHEET_WEBAPP_TOKEN` 相同）
 * 5. 點選右上角「部署」→「新增部署作業」：
 *    - 類型選擇「網頁應用程式」
 *    - 執行身分：「我」
 *    - 誰可以存取：「任何人」（請求內含 SYNC_TOKEN 驗證，未帶正確密鑰會被拒絕）
 * 6. 授權完成後複製產生的「網頁應用程式網址」（結尾為 /exec），存入 GitHub Secret `GSHEET_WEBAPP_URL`。
 */

var FALLBACK_SPREADSHEET_ID = '1WgfRYdXS5CuITgdDCwAylMpbi6Eq3a6g9SD29on86Kc';

var DEFAULT_HEADERS = [
  '日期時間',
  '名稱',
  '店名',
  '對象',
  '金額',
  '已收金額',
  '未收金額',
  '幣別',
  '帳戶',
  '狀態',
  '類別',
  '到期日',
  '備註',
  '帳小簿ID',
  '更新時間',
];

var HEADER_TO_FIELD = {
  '帳小簿ID': 'id',
  '紀錄ID': 'id',
  'recordId': 'id',
  'ID': 'id',
  'id': 'id',
  '日期時間': 'dateTime',
  '日期/時間': 'dateTime',
  '日期／時間': 'dateTime',
  '交易時間': 'dateTime',
  '時間日期': 'dateTime',
  'DateTime': 'dateTime',
  'dateTime': 'dateTime',
  '日期': 'date',
  '消費日期': 'date',
  'Date': 'date',
  'date': 'date',
  '時間': 'time',
  'Time': 'time',
  'time': 'time',
  '名稱': 'name',
  '項目': 'name',
  '品項': 'name',
  '項目名稱': 'name',
  '說明': 'name',
  '摘要': 'name',
  'Name': 'name',
  'name': 'name',
  '店名': 'merchant',
  '商家': 'merchant',
  '店家': 'merchant',
  '店家名稱': 'merchant',
  '商家名稱': 'merchant',
  '商店名稱': 'merchant',
  '消費商家': 'merchant',
  '消費店名': 'merchant',
  '商店': 'merchant',
  '廠商': 'merchant',
  'Merchant': 'merchant',
  'merchant': 'merchant',
  '對象': 'person',
  '報帳對象': 'person',
  'Person': 'person',
  'person': 'person',
  '金額': 'amount',
  '應收金額': 'amount',
  '報帳金額': 'amount',
  'Amount': 'amount',
  'amount': 'amount',
  '已收金額': 'paid',
  '已收': 'paid',
  'Paid': 'paid',
  'paid': 'paid',
  '未收金額': 'outstanding',
  '剩餘金額': 'outstanding',
  '剩餘': 'outstanding',
  'Outstanding': 'outstanding',
  'outstanding': 'outstanding',
  '幣別': 'currency',
  'Currency': 'currency',
  'currency': 'currency',
  '帳戶': 'account',
  '付款帳戶': 'account',
  'Account': 'account',
  'account': 'account',
  '狀態': 'status',
  'Status': 'status',
  'status': 'status',
  '類別': 'label',
  '子分類': 'label',
  'Category': 'label',
  'label': 'label',
  '到期日': 'dueDate',
  'DueDate': 'dueDate',
  'dueDate': 'dueDate',
  '備註': 'note',
  'Note': 'note',
  'note': 'note',
  '更新時間': 'updatedAt',
  'UpdatedAt': 'updatedAt',
  'updatedAt': 'updatedAt',
};

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getTargetSpreadsheet_() {
  return SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(FALLBACK_SPREADSHEET_ID);
}

function getOrCreateSheet_(ss, sheetName) {
  var name = String(sheetName || '').trim();
  if (!name) return ss.getSheets()[0];
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function verifyToken_(token) {
  var expected = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN');
  if (!expected) {
    return 'Apps Script 尚未設定指令碼屬性 SYNC_TOKEN';
  }
  var given = String(token || '');
  if (given.length !== expected.length) return '驗證密鑰不正確';
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0 ? '' : '驗證密鑰不正確';
}

function readHeaders_(sheet, ensureIdCol) {
  var lastCol = sheet.getLastColumn();
  var lastRow = sheet.getLastRow();
  if (lastRow === 0 || lastCol === 0) {
    if (!ensureIdCol) return { headers: [], idColIndex: -1 };
    sheet.getRange(1, 1, 1, DEFAULT_HEADERS.length).setValues([DEFAULT_HEADERS]);
    return { headers: DEFAULT_HEADERS.slice(), idColIndex: DEFAULT_HEADERS.indexOf('帳小簿ID') };
  }

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (v) {
    return String(v || '').trim();
  });

  if (headers.every(function (h) { return !h; })) {
    if (!ensureIdCol) return { headers: [], idColIndex: -1 };
    sheet.getRange(1, 1, 1, DEFAULT_HEADERS.length).setValues([DEFAULT_HEADERS]);
    return { headers: DEFAULT_HEADERS.slice(), idColIndex: DEFAULT_HEADERS.indexOf('帳小簿ID') };
  }

  var idColIndex = -1;
  for (var i = 0; i < headers.length; i++) {
    if (HEADER_TO_FIELD[headers[i]] === 'id') {
      idColIndex = i;
      break;
    }
  }

  if (idColIndex === -1 && ensureIdCol) {
    idColIndex = headers.length;
    headers.push('帳小簿ID');
    sheet.getRange(1, idColIndex + 1).setValue('帳小簿ID');
  }

  return { headers: headers, idColIndex: idColIndex };
}

function readExistingIds_(sheet, idColIndex) {
  var ids = [];
  var seen = {};
  var lastRow = sheet.getLastRow();
  if (idColIndex < 0 || lastRow <= 1) return { ids: ids, seen: seen };

  var values = sheet.getRange(2, idColIndex + 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    var id = String(values[i][0] || '').trim();
    if (id && !seen[id]) {
      seen[id] = true;
      ids.push(id);
    }
  }
  return { ids: ids, seen: seen };
}

function recordToRow_(headers, rec) {
  return headers.map(function (h) {
    var field = HEADER_TO_FIELD[h];
    if (!field) return '';
    var v = rec[field];
    return v === undefined || v === null ? '' : v;
  });
}

function doGet() {
  return jsonResponse_({ ok: true, message: '帳小簿報帳同步 Web App 運作中，請使用 POST 呼叫。' });
}

function doPost(e) {
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);

    var authErr = verifyToken_(payload.token);
    if (authErr) return jsonResponse_({ ok: false, error: authErr });

    var action = String(payload.action || 'ids');
    var ss = getTargetSpreadsheet_();

    if (action === 'ids') {
      var sheet = getOrCreateSheet_(ss, payload.sheetName);
      var meta = readHeaders_(sheet, false);
      var idInfo = readExistingIds_(sheet, meta.idColIndex);
      return jsonResponse_({
        ok: true,
        sheetName: sheet.getName(),
        headers: meta.headers,
        rowCount: Math.max(0, sheet.getLastRow() - (meta.headers.length ? 1 : 0)),
        ids: idInfo.ids,
      });
    }

    if (action === 'append') {
      var records = Array.isArray(payload.records) ? payload.records : [];
      var lock = LockService.getScriptLock();
      lock.waitLock(30000);
      try {
        var targetSheet = getOrCreateSheet_(ss, payload.sheetName);
        var hdr = readHeaders_(targetSheet, true);
        var cur = readExistingIds_(targetSheet, hdr.idColIndex);
        var rows = [];
        var skipped = 0;

        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          var rid = String(rec && rec.id || '').trim();
          if (!rid || cur.seen[rid]) {
            skipped++;
            continue;
          }
          cur.seen[rid] = true;
          rows.push(recordToRow_(hdr.headers, rec));
        }

        if (rows.length > 0) {
          var startRow = targetSheet.getLastRow() + 1;
          targetSheet.getRange(startRow, 1, rows.length, hdr.headers.length).setValues(rows);
        }

        return jsonResponse_({
          ok: true,
          sheetName: targetSheet.getName(),
          added: rows.length,
          skipped: skipped,
        });
      } finally {
        lock.releaseLock();
      }
    }

    return jsonResponse_({ ok: false, error: '不支援的 action：' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}
