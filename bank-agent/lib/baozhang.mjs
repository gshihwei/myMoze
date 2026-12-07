// 帳小簿報帳同步 — extracts receivable "報帳" records from Supabase and uploads new rows to Google Apps Script Web App.

const PAGE_SIZE = 1000;
const DEFAULT_BATCH_SIZE = 200;

export function loanStatusLabel(loan) {
  if (loan?.status === 'stopped') return '已停止';
  const amount = Number(loan?.amount || 0);
  const paid = Number(loan?.paid || 0);
  if (Math.max(0, amount - paid) <= 0) return '已完成';
  return '未收回';
}

export async function fetchAllEntityRecords(supa, entity) {
  const out = [];
  let offset = 0;
  while (true) {
    const q = `/rest/v1/moze_records?select=record_id,data,updated_at&entity=eq.${encodeURIComponent(entity)}&deleted=eq.false&order=record_id.asc&limit=${PAGE_SIZE}&offset=${offset}`;
    const rows = await supa.call(q);
    if (!Array.isArray(rows) || !rows.length) break;
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return out;
}

export function isBaozhangLoan(loan, catMap, linkedTx) {
  if (!loan || loan.direction === 'payable') return false;
  if (String(loan.label || '').trim() === '報帳') return true;
  if (String(loan.subcategory || '').trim() === '報帳') return true;
  const catId = linkedTx?.category;
  if (catId !== undefined && catId !== null && catId !== '') {
    const cat = catMap?.get(String(catId));
    if (String(cat?.name || '').trim() === '報帳') return true;
  }
  return false;
}

export function extractBaozhangRecords({ loans = [], transactions = [], accounts = [], categories = [] }) {
  const acctMap = new Map(accounts.map(r => [String(r.record_id), r.data || {}]));
  const catMap = new Map(categories.map(r => [String(r.record_id), r.data || {}]));
  const txByLoanId = new Map();
  for (const r of transactions) {
    const t = r?.data;
    if (t && t.kind === 'loan' && t.loanId !== undefined && t.loanId !== null) {
      txByLoanId.set(String(t.loanId), t);
    }
  }

  const out = [];
  for (const r of loans) {
    const loan = r?.data;
    const id = String(r?.record_id ?? loan?.id ?? '');
    if (!id || !loan) continue;
    const tx = txByLoanId.get(id);
    if (!isBaozhangLoan(loan, catMap, tx)) continue;

    const acct = loan.account !== undefined && loan.account !== null && loan.account !== ''
      ? acctMap.get(String(loan.account))
      : null;
    const amount = Math.round(Number(loan.amount || 0) * 100) / 100;
    const paid = Math.round(Number(loan.paid || 0) * 100) / 100;
    const outstanding = Math.max(0, Math.round((amount - paid) * 100) / 100);
    const date = String(loan.date || '');
    const time = String(tx?.time || loan.time || '');
    const dateTime = date && time ? `${date} ${time}` : date;

    out.push({
      id,
      date,
      time,
      dateTime,
      name: String(loan.name || ''),
      merchant: String(loan.merchant || tx?.merchant || ''),
      person: String(loan.person || ''),
      amount,
      paid,
      outstanding,
      currency: String(loan.currency || acct?.currency || 'TWD'),
      account: String(acct?.name || ''),
      status: loanStatusLabel(loan),
      label: String(loan.label || loan.subcategory || '報帳'),
      dueDate: String(loan.dueDate || ''),
      note: String(loan.note || ''),
      updatedAt: String(r.updated_at || ''),
    });
  }

  out.sort((a, b) =>
    a.date.localeCompare(b.date) ||
    a.time.localeCompare(b.time) ||
    a.id.localeCompare(b.id)
  );
  return out;
}

export function filterNewRecords(records, existingIds, { sinceDate = '' } = {}) {
  const seen = existingIds instanceof Set ? existingIds : new Set((existingIds || []).map(String));
  const since = String(sinceDate || '').trim();
  return (records || []).filter(r => {
    if (!r?.id || seen.has(String(r.id))) return false;
    if (since && String(r.date || '') < since) return false;
    return true;
  });
}

export function validateWebAppUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('未設定 GSHEET_WEBAPP_URL');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('GSHEET_WEBAPP_URL 格式不正確'); }
  if (parsed.protocol !== 'https:' || (parsed.hostname !== 'script.google.com' && parsed.hostname !== 'script.googleusercontent.com')) {
    throw new Error('GSHEET_WEBAPP_URL 必須是 https://script.google.com/... 的網址');
  }
  return url;
}

export async function callGasWebApp(webAppUrl, payload, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  const url = validateWebAppUrl(webAppUrl);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: ctl.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!data || typeof data !== 'object') {
      throw new Error(`Google Apps Script 回傳非 JSON（HTTP ${res.status}，請確認部署權限設定為「任何人」且網址為 /exec）`);
    }
    if (!res.ok || data.ok === false) {
      throw new Error(`Google Apps Script 錯誤：${data.error || `HTTP ${res.status}`}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function syncBaozhangToSheet({
  supa,
  webAppUrl,
  token,
  sheetName = '',
  sinceDate = '',
  dryRun = false,
  inspect = false,
  batchSize = DEFAULT_BATCH_SIZE,
  fetchImpl = globalThis.fetch,
  log = console.log,
}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw new Error('未設定 GSHEET_WEBAPP_TOKEN');
  validateWebAppUrl(webAppUrl);

  const info = await callGasWebApp(webAppUrl, { token: cleanToken, action: 'ids', sheetName }, { fetchImpl });
  const existingIds = new Set((info.ids || []).map(String));

  if (inspect) {
    return {
      mode: 'inspect',
      sheetName: info.sheetName || sheetName || '',
      headers: info.headers || [],
      rowCount: Number(info.rowCount || 0),
      existingIdCount: existingIds.size,
    };
  }

  const [loans, transactions, accounts, categories] = await Promise.all([
    fetchAllEntityRecords(supa, 'loans'),
    fetchAllEntityRecords(supa, 'transactions'),
    fetchAllEntityRecords(supa, 'accounts'),
    fetchAllEntityRecords(supa, 'categories'),
  ]);

  const allRecords = extractBaozhangRecords({ loans, transactions, accounts, categories });
  const pending = filterNewRecords(allRecords, existingIds, { sinceDate });

  if (dryRun || !pending.length) {
    return {
      mode: dryRun ? 'dry-run' : 'sync',
      sheetName: info.sheetName || sheetName || '',
      totalMatched: allRecords.length,
      alreadyInSheet: allRecords.length - pending.length,
      pendingCount: pending.length,
      added: 0,
      skipped: 0,
      samplePending: pending.slice(0, 5),
    };
  }

  let added = 0;
  let skipped = 0;
  const size = Math.max(1, Number(batchSize) || DEFAULT_BATCH_SIZE);
  for (let i = 0; i < pending.length; i += size) {
    const chunk = pending.slice(i, i + size);
    const res = await callGasWebApp(
      webAppUrl,
      { token: cleanToken, action: 'append', sheetName: info.sheetName || sheetName, records: chunk },
      { fetchImpl }
    );
    added += Number(res.added || 0);
    skipped += Number(res.skipped || 0);
    log(`已上傳批次 ${Math.floor(i / size) + 1}：新增 ${res.added || 0} 筆，略過重複 ${res.skipped || 0} 筆`);
  }

  return {
    mode: 'sync',
    sheetName: info.sheetName || sheetName || '',
    totalMatched: allRecords.length,
    alreadyInSheet: existingIds.size,
    pendingCount: pending.length,
    added,
    skipped,
  };
}
