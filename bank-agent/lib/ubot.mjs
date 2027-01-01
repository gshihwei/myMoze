// 帳小簿銀行同步 — 聯邦銀行 (UBOT) personal web bank (www.ubot.com.tw), semi-automatic: opens the web bank in a visible Edge
// window on this computer, fills in the ID, user code and password, and then the USER types the picture verification code
// and presses the login button by hand. This file never reads, solves, fills in or sends the verification code. Once the
// bank shows the logged-in web bank, it reads deposits and credit cards through the page's own ResourceHandler.post(),
// asks the bank to log out and closes the window.
// An independent implementation for this project (it replaces the earlier New New Bank app connector); the visible-window
// flow follows lib/taishin.mjs. No npm packages beyond the shared browser helpers.
import { createHash } from 'node:crypto';
import { launchBankBrowser, waitForManualLogin } from './browser.mjs';
import { arr, BankError, dateChunks, hasText, isoDate, isRecord, NeedUserError, rec, str, taipeiNow, uniqueId, walkBack, TEXT_TAIL } from './util.mjs';

export const ORIGIN = 'https://www.ubot.com.tw';
export const LOGIN_URL = `${ORIGIN}/?pth=allaccount`;
export const MONTHS = 3;
export const API = {
  twdAccounts: '/IBKA010001', fxAccounts: '/IBKA010002',
  twdTxAccounts: '/IBKB010101', twdTx: '/IBKB010102', fxTxAccounts: '/IBKB050101', fxTx: '/IBKB050102',
  cardSummary: '/IBKF010001', billDates: '/IBKF020101', bill: '/IBKF020102', unbilled: '/IBKF030001',
  logout: '/IBKI000002',
};
const LOGIN_FIELDS = ['#sid', '#nickname', '#password'];
const LOGIN_WAIT_MS = 180000, LOGIN_FORM_MS = 20000, REQUEST_TIMEOUT = 30000, LOGOUT_TIMEOUT = 8000, MAX_BILLS = 3;
const VIEWPORT = { width: 1280, height: 900 };
// --full: the web bank keeps one year of deposit details (checking accounts: six months) and up to twelve statements.
const FULL_MONTHS = 12, FULL_CHECK_MONTHS = 6, FULL_BILLS = 12, EMPTY_BILLS = 6;
const SESSION_CODES = new Set(['PS013', 'PS014']); // 逾時、他處登入: the page clears UserManager
const EMPTY_CODES = new Set(['0002', '0021', 'MA05']);
const EMPTY_TEXT = /查無|無資料|無消費|無未出帳|無帳單|無外幣/;
const NO_CARD_TEXT = /(?:無|未持有|尚未持有|沒有|查無)(?:任何)?(?:有效)?(?:之)?(?:本行)?信用卡|非(?:本行)?(?:信用卡)?持卡人|無有效卡|查無卡片/;

const SESSION_EXPIRED = () => new NeedUserError('聯邦銀行網銀已登出或逾時，請重新執行 node cli.mjs sync ubot。', 'UBOT_SESSION');
const label = p => str(p).replace(/^\//, '');
const sha16 = s => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const halfWidth = v => str(v).replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/　/g, ' ');
const digitsOnly = v => halfWidth(v).replace(/\D/g, '');
const acctKey = v => digitsOnly(v).replace(/^0+/, '');
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
const body = res => rec(rec(res).RespBody);
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ---- text, numbers, dates, currencies ----
// Bank text without HTML, ID numbers or long account/card numbers (only the last four digits stay).
export const maskUbotText = (v, keep = 4) => str(v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
  .replace(/(?<![A-Z0-9])[A-Z][12]\d{8}(?![0-9])/gi, '[身分證已遮罩]')
  .replace(/\d[\d*-]{6,}\d/g, m => { const d = m.replace(/\D/g, ''); return d.length >= 6 ? `****${d.slice(-keep)}` : m; })
  .replace(/\s+/g, ' ').trim();
// Takes the user's ID number (the exact value and anything shaped like a Taiwan ID) out of every string kept as raw output.
export function maskIdentity(value, ids = []) {
  const exact = ids.filter(hasText).map(s => new RegExp(s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'));
  const walk = v => {
    if (typeof v === 'string') return exact.reduce((s, re) => s.replace(re, '[身分證已遮罩]'), v).replace(/(?<![A-Z0-9])[A-Z][12]\d{8}(?![0-9])/gi, '[身分證已遮罩]');
    if (Array.isArray(v)) return v.map(walk);
    return isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  };
  return walk(value);
}
// "1,234.50", "*******100.00", "(50)", "50-", "NT$ 99", "１２３" → number; blank, "-" or text → undefined.
export function parseUbotAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  let t = halfWidth(v).replace(/[\s,*]/g, '').replace(/(?:NT|US|HK)?\$|NTD|TWD|元|[¥€£]/gi, '');
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); } else if (/^\d.*-$/.test(t)) { neg = true; t = t.slice(0, -1); }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(t)) return undefined;
  const x = Number(t); if (!Number.isFinite(x)) return undefined;
  return neg ? -Math.abs(x) : x;
}
// "20261127", "2026/11/27", "2026-11-27", ROC "115/11/27" or "1151127" → "2026-11-27"; "99999999" or blank → undefined.
export function parseUbotDate(v) {
  const t = halfWidth(v).trim(); if (!t || /^9+$/.test(t) || /^0+$/.test(t)) return undefined;
  return isoDate(t);
}
// "10:05:00", "10:05", "100500" → "10:05"; otherwise ''.
function ubotTime(v) {
  const t = halfWidth(v).trim(), m = /^(\d{1,2})[:：](\d{2})/.exec(t) || /^(\d{2})(\d{2})(?:\d{2})?$/.exec(t);
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}
const NAMED_CURRENCIES = [[/新臺幣|新台幣|臺幣|台幣/, 'TWD'], [/美金|美元/, 'USD'], [/日圓|日幣|日元/, 'JPY'], [/歐元/, 'EUR'], [/人民幣/, 'CNY'], [/港幣|港元/, 'HKD'], [/澳幣|澳元/, 'AUD'], [/英鎊/, 'GBP'], [/紐西蘭幣|紐幣|紐元/, 'NZD'], [/加拿大幣|加幣|加元/, 'CAD'], [/新加坡幣|新幣/, 'SGD'], [/南非幣/, 'ZAR'], [/瑞士法郎|瑞郎/, 'CHF'], [/泰銖|泰幣/, 'THB']];
// "USD", " usd ", "美元", "美元/USD" → "USD"; anything unknown → undefined.
export function normalizeUbotCurrency(v) {
  const raw = halfWidth(v).trim(); if (!raw) return undefined;
  const iso = raw.toUpperCase().match(/(?<![A-Z])([A-Z]{3})(?![A-Z])/)?.[1];
  if (iso) return iso === 'NTD' ? 'TWD' : iso;
  for (const [re, c] of NAMED_CURRENCIES) if (re.test(raw)) return c;
  return undefined;
}

// The query window: the same day three months ago (clamped to the month's end) through today, Taipei time
// (the web bank's own limit for deposit details is three months).
export function ubotDateRange(now = new Date()) {
  const end = taipeiNow(now), endDay = end.toISOString().slice(0, 10);
  const y = end.getUTCFullYear(), m = end.getUTCMonth() - MONTHS, last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const startDay = new Date(Date.UTC(y, m, Math.min(end.getUTCDate(), last))).toISOString().slice(0, 10);
  return { startDay, endDay, beginDate: startDay.replace(/-/g, ''), endDate: endDay.replace(/-/g, '') };
}

// Statement dates older than the listed ones, month by month, written like the newest one (list[0]): YYYYMM, YYY/MM,
// YYYY-MM, YYYYMMDD or YYYMMDD (ROC years stay ROC; a day is clamped to the month's end). Any other shape → none.
export function olderUbotBillDates(list, total = FULL_BILLS) {
  const read = v => {
    const m = /^(\d{3,4})([/-]?)(\d{2})(\d{2})?$/.exec(str(v)); if (!m || (m[2] && m[4])) return undefined;
    const [, y, sep, mo, d] = m, year = Number(y) + (y.length === 3 ? 1911 : 0), month = Number(mo), day = d === undefined ? undefined : Number(d);
    if (year < 2000 || year > 2200 || month < 1 || month > 12 || (day !== undefined && (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()))) return undefined;
    return { shape: `${y.length}${sep}${day === undefined ? '' : 'd'}`, width: y.length, sep, day, index: year * 12 + month - 1 };
  };
  const first = read(list[0]); if (!first) return [];
  const oldest = Math.min(...list.map(read).filter(x => x?.shape === first.shape).map(x => x.index));
  return Array.from({ length: Math.max(0, total - list.length) }, (_, k) => {
    const index = oldest - k - 1, year = Math.floor(index / 12), month = index % 12 + 1;
    const day = first.day === undefined ? '' : String(Math.min(first.day, new Date(Date.UTC(year, month, 0)).getUTCDate())).padStart(2, '0');
    return `${String(first.width === 3 ? year - 1911 : year).padStart(first.width, '0')}${first.sep}${String(month).padStart(2, '0')}${day}`;
  });
}

// One statement has one date: "20261101", "2026/11/01" and ROC "1151101" are the same one. Blank → ''.
const statementKey = header => parseUbotDate(rec(header).stmtDate) ?? str(rec(header).stmtDate).trim();

// ---- bank API responses ----
// res is the bank's { RespCode: { RtnCode, RtnDesc, Time }, RespBody } (axios res.data).
export function classifyUbotResponse(apiPath, res) {
  if (!isRecord(res) || !isRecord(res.RespCode)) throw new BankError(`聯邦銀行 API ${label(apiPath)} 回應格式不符，可能是網銀改版，請稍後再試。`, 'UBOT_FORMAT');
  const code = str(res.RespCode.RtnCode).trim(), desc = maskUbotText(res.RespCode.RtnDesc);
  if (SESSION_CODES.has(code)) throw SESSION_EXPIRED();
  if (code === '0000') return { ok: true, data: res };
  if (apiPath === API.cardSummary && (code === '0021' || NO_CARD_TEXT.test(desc))) return { noCreditCard: true, data: res };
  // (UB511) 您尚未開立外匯帳戶: a customer without a foreign-currency account, not a failure
  if ((code === 'UB511' && (apiPath === API.fxTxAccounts || apiPath === API.fxAccounts)) || /尚未開立外匯/.test(desc)) return { ok: true, empty: true, data: res };
  if (EMPTY_CODES.has(code) || EMPTY_TEXT.test(desc)) return { empty: true, data: res };
  throw new BankError(`聯邦銀行 API ${label(apiPath)} 回傳錯誤：${code ? `(${code})` : ''}${desc.slice(0, 120) || '未說明的錯誤'}。`, 'UBOT_API');
}

// Runs inside the logged-in web bank: the page's own ResourceHandler adds sid / sessionId and the request headers.
// Only the bank's RespCode / RespBody leave the page (no session id, token or cookie).
async function pageUbotPost(input) {
  const rh = window.ResourceHandler, user = window.UserManager && window.UserManager.user;
  if (!rh || typeof rh.post !== 'function' || !user || !user.sendSessionId) return { error: 'session' };
  const pick = d => (d && typeof d === 'object' && d.RespCode ? JSON.parse(JSON.stringify({ RespCode: d.RespCode, RespBody: d.RespBody ?? {} })) : null);
  let timer;
  try {
    const res = await Promise.race([rh.post(input.path, input.body, { reqQueueFlag: true }), new Promise((_, reject) => { timer = setTimeout(() => reject({ ubotTimeout: true }), input.timeoutMs); })]);
    const d = res && res.data; return { data: pick(d) ?? (typeof d === 'string' ? d.slice(0, 200) : null) };
  } catch (e) {
    if (e && e.ubotTimeout) return { error: 'timeout' };
    const d = pick(e) ?? pick(e && e.data); if (d) return { data: d };
    return { error: 'network', status: Number(e && e.status) || 0 };
  } finally { clearTimeout(timer); }
}
async function ubotPost(page, apiPath, payload, timeoutMs) {
  const r = await page.evaluate(pageUbotPost, { path: apiPath, body: payload ?? {}, timeoutMs });
  if (r?.error === 'session') throw SESSION_EXPIRED();
  if (r?.error === 'timeout') throw new BankError(`聯邦銀行 API ${label(apiPath)} 請求逾時。`, 'UBOT_API');
  if (r?.error) throw new BankError(`聯邦銀行 API ${label(apiPath)} 網路請求失敗${r.status ? `（HTTP ${r.status}）` : ''}。`, 'UBOT_API');
  return r?.data;
}

// ---- reading after login ----
const fatal = e => e?.needUser || !(e instanceof BankError);
async function fetchUbot(post, log, now, full) {
  let answered = 0;
  const request = async (p, b = {}) => { const r = classifyUbotResponse(p, await post(p, b)); answered++; return r; };
  // One query that fails is skipped (logged); a logged-out session or a closed window stops everything.
  const optional = async (what, fn) => { try { return await fn(); } catch (e) { if (fatal(e)) throw e; log?.(`聯邦銀行：略過${what}（${e.message}）`); return undefined; } };
  const raw = { twdAccounts: null, fxAccounts: null, twdTransactions: [], fxTransactions: [], card: null };

  const twd = await optional('臺幣存款帳戶', () => request(API.twdAccounts)); raw.twdAccounts = twd?.data ?? null;
  const fx = await optional('外幣存款帳戶', () => request(API.fxAccounts)); raw.fxAccounts = fx?.data ?? null;

  const uniq = list => [...new Map(list.map(a => [acctKey(a), str(a).trim()])).values()].filter(a => acctKey(a));
  const twdList = await optional('臺幣可查詢帳戶', () => request(API.twdTxAccounts));
  const twdAccts = uniq(twdList ? arr(body(twdList.data).NTList).filter(isRecord).map(a => a.Account)
    : arr(body(raw.twdAccounts).NTList).filter(isRecord).map(a => str(a.Account)).filter(a => ['20', '30', '50'].includes(a.substr(3, 2))));
  // One account's details: the last three months, or with --full one three-month query after another going back. A query
  // that fails ends that account (what was read stays).
  const details = async ({ what, apiPath, acctNo, extra, months, listKey, out }) => {
    await walkBack(full ? dateChunks({ months, stepMonths: MONTHS, now }) : [ubotDateRange(now)], async ({ startDay, endDay }) => {
      if (full) log?.(`聯邦銀行：查詢${what}末四碼 ${digitsOnly(acctNo).slice(-4)}：${startDay}～${endDay}`);
      const r = await optional(what, () => request(apiPath, { acctNo, beginDate: startDay.replace(/-/g, ''), endDate: endDay.replace(/-/g, ''), ...extra }));
      if (!r) return undefined;
      out.push({ acctNo, payload: r.data }); return arr(body(r.data)[listKey]).length;
    });
  };
  for (const acctNo of twdAccts) await details({ what: '臺幣交易明細', apiPath: API.twdTx, acctNo, months: acctNo.substr(3, 2) === '30' ? FULL_CHECK_MONTHS : FULL_MONTHS, listKey: 'NTDetailList', out: raw.twdTransactions });
  const fxList = await optional('外幣可查詢帳戶', () => request(API.fxTxAccounts));
  const fxAccts = uniq(arr(body(fxList ? fxList.data : raw.fxAccounts).FTList).filter(isRecord).map(a => a.Account));
  for (const acctNo of fxAccts) await details({ what: '外幣交易明細', apiPath: API.fxTx, acctNo, extra: { currency: '99' }, months: FULL_MONTHS, listKey: 'FTDetailList', out: raw.fxTransactions });

  const summary = await optional('信用卡總覽', () => request(API.cardSummary));
  if (summary?.noCreditCard) raw.card = { hasCreditCard: false };
  else {
    const card = raw.card = { hasCreditCard: true, summary: summary?.data ?? null, billDates: null, bills: [], unbilled: null };
    // --full asks for as many periods as possible; a bank that refuses the number (EH92) is asked for fewer.
    const months = full ? [String(FULL_BILLS), '6', '4'] : ['4'];
    const dates = await optional('信用卡帳單期別', async () => {
      for (const [i, month] of months.entries()) {
        try { return await request(API.billDates, { month }); } catch (e) {
          if (fatal(e) || i === months.length - 1) throw e;
          step(log, `信用卡帳單期別不支援 month=${month}，改試較小期數`);
        }
      }
    });
    card.billDates = dates?.data ?? null;
    const list = dates?.ok ? [...new Set(arr(body(dates.data).DateList).map(d => str(d).trim()).filter(Boolean))].slice(0, full ? FULL_BILLS : MAX_BILLS) : [];
    // --full with a short list: also try the months before it
    const guessed = full && list.length ? olderUbotBillDates(list) : [], statements = new Set(), contents = new Set();
    let emptyBills = 0;
    for (const [i, date] of [...list, ...guessed].entries()) {
      if (full) log?.(`聯邦銀行：查詢信用卡 ${date} 帳單`);
      const b = await optional(`信用卡 ${date} 帳單`, () => request(API.bill, { date }));
      const header = b?.ok ? body(b.data).CardHeader : undefined, rows = b?.ok ? arr(body(b.data).CardList) : [];
      const stmt = statementKey(header), content = rows.length ? JSON.stringify([rec(header).stmtDate, rows]) : '';
      // A period that has not closed yet is answered with the previous statement again.
      const repeated = statements.has(stmt) || contents.has(content);
      // a guessed date ends at the first refusal, or when the bank answers with a statement already read
      if (i >= list.length && (!b?.ok || repeated)) break;
      if (stmt) statements.add(stmt);
      if (content) contents.add(content);
      if (b?.ok && !repeated) card.bills.push({ date, payload: b.data });
      if (!b && i >= MAX_BILLS) break; // an older statement the bank refuses: nothing older either
      emptyBills = rows.length ? 0 : emptyBills + 1; if (full && emptyBills >= EMPTY_BILLS) break;
    }
    const u = await optional('信用卡未出帳消費', () => request(API.unbilled)); card.unbilled = u?.data ?? null;
  }
  if (!answered) throw new BankError('聯邦銀行沒有讀到任何存款或信用卡資料，可能是網銀改版，請稍後再試。', 'UBOT_EMPTY');
  return raw;
}

// ---- parsing ----
export function parseUbot(raw, now = new Date(), { full = false } = {}) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], cutoff = full ? '' : ubotDateRange(now).startDay;
  parseDeposits(p, used, accounts, tx, cutoff);
  parseCard(rec(p.card), used, accounts, tx, cutoff);
  return { accounts, tx };
}

const bankName = (type, fallback) => { const t = maskUbotText(type) || fallback; return t.startsWith('聯邦') ? t : `聯邦${t}`; };
function parseDeposits(p, used, accounts, tx, cutoff) {
  const twdIds = new Map(), fxIds = new Map(), occ = new Map();
  const push = (identity, t) => { const o = (occ.get(identity) ?? 0) + 1; occ.set(identity, o); tx.push({ key: `ubot-dep:${sha16(identity)}:${o}`, ...t }); };
  for (const a of arr(body(p.twdAccounts).NTList).filter(isRecord)) {
    const k = acctKey(a.Account); if (!k) continue;
    const l4 = k.padStart(4, '0').slice(-4), balance = parseUbotAmount(a.AccountBal) ?? parseUbotAmount(a.AvailableBal);
    const id = uniqueId(used, `ubot:dep:${l4}`); if (!twdIds.has(k)) twdIds.set(k, id);
    accounts.push(clean({ id, name: `${bankName(a.AccountType, '臺幣存款')} 末四碼 ${l4}`, type: 'bank', currency: 'TWD', balance }));
  }
  for (const a of arr(body(p.fxAccounts).FTList).filter(isRecord)) {
    const k = acctKey(a.Account), cur = normalizeUbotCurrency(a.Currency); if (!k || !cur) continue;
    const l4 = k.padStart(4, '0').slice(-4), balance = parseUbotAmount(a.AccountBal) ?? parseUbotAmount(a.AvailableBal);
    const id = uniqueId(used, `ubot:dep:${l4}:${cur}`); if (!fxIds.has(`${k}:${cur}`)) fxIds.set(`${k}:${cur}`, id);
    accounts.push(clean({ id, name: `${bankName(a.AccountType, '外幣存款')}（${cur}） 末四碼 ${l4}`, type: 'bank', currency: cur, balance }));
  }
  for (const e of arr(p.twdTransactions).filter(isRecord)) {
    const k = acctKey(e.acctNo), acct = twdIds.get(k); if (!acct) continue;
    for (const r of arr(body(e.payload).NTDetailList).filter(isRecord)) {
      const date = parseUbotDate(r.TraDate) ?? parseUbotDate(r.AccountDate); if (!date || date < cutoff) continue;
      const amount = round2((parseUbotAmount(r.Income) ?? 0) - (parseUbotAmount(r.Expenditure) ?? 0)); if (!amount) continue;
      const time = ubotTime(r.TraTime), balance = parseUbotAmount(r.Balance);
      const descOf = keep => maskUbotText(r.Summary, keep) || maskUbotText(r.TraSum, keep) || maskUbotText(r.PS, keep) || '聯邦存款交易', desc = descOf(TEXT_TAIL);
      const party = [...new Set([maskUbotText(r.TraSum, TEXT_TAIL), maskUbotText(r.PS, TEXT_TAIL)].filter(x => x && x !== desc))].join(' ');
      push([k, 'TWD', date, time, amount.toFixed(2), str(balance), descOf(4)].join('|'), clean({ acct, date, time, amount, currency: 'TWD', desc, party: party || undefined }));
    }
  }
  for (const e of arr(p.fxTransactions).filter(isRecord)) {
    const k = acctKey(e.acctNo);
    for (const r of arr(body(e.payload).FTDetailList).filter(isRecord)) {
      const cur = normalizeUbotCurrency(r.CurrencyEName) ?? normalizeUbotCurrency(r.CurrencyCName), acct = cur && fxIds.get(`${k}:${cur}`); if (!acct) continue;
      const date = parseUbotDate(r.TxnDate); if (!date || date < cutoff) continue;
      const amount = round2((parseUbotAmount(r.Income) ?? 0) - (parseUbotAmount(r.Expenditure) ?? 0)); if (!amount) continue;
      const balance = parseUbotAmount(r.Balance), descOf = keep => maskUbotText(r.TraSum, keep) || maskUbotText(r.Memo, keep) || '聯邦外幣交易', desc = descOf(TEXT_TAIL), memo = maskUbotText(r.Memo, TEXT_TAIL);
      push([k, cur, date, amount.toFixed(2), str(balance), descOf(4)].join('|'), clean({ acct, date, time: '', amount, currency: cur, desc, party: memo && memo !== desc ? memo : undefined }));
    }
  }
}

// IBKF010001 answers CardList[0] (信用卡額度) or CardList1[0] + CardList2[0] (帳戶總覽).
function cardSummaryOf(res) {
  const b = body(res), one = arr(b.CardList).find(isRecord);
  if (one) return one;
  const a = arr(b.CardList1).find(isRecord), c = arr(b.CardList2).find(isRecord);
  return a || c ? { ...rec(a), ...rec(c) } : undefined;
}
const cardLast4 = v => { const d = digitsOnly(v); return d.length >= 4 ? d.slice(-4) : undefined; };

function parseCard(c, used, accounts, tx, cutoff) {
  if (c.hasCreditCard === false) return;
  const summary = c.summary ? cardSummaryOf(c.summary) : undefined;
  const statements = new Set(); // raw output saved earlier may hold one statement twice: the first one counts
  const bills = arr(c.bills).filter(isRecord).map(b => ({ header: rec(body(b.payload).CardHeader), list: arr(body(b.payload).CardList).filter(isRecord) }))
    .filter(b => Object.keys(b.header).length || b.list.length)
    .filter(b => { const k = statementKey(b.header); if (!k) return true; if (statements.has(k)) return false; statements.add(k); return true; })
    .map(b => ({ ...b, closing: parseUbotDate(b.header.stmtDate) })).sort((x, y) => str(y.closing).localeCompare(str(x.closing)));
  const unbilled = c.unbilled ? body(c.unbilled) : undefined, unbilledList = arr(unbilled?.CardList).filter(isRecord);
  if (!summary && !bills.length && !unbilled) return;

  const id = uniqueId(used, 'ubot:card'), cards = new Set(), occ = new Map();
  const add = (r, status, fallbackDate) => {
    const l4 = cardLast4(r.cardNo); if (l4) cards.add(l4);
    const bankAmt = parseUbotAmount(r.txAmt); if (bankAmt == null) return;
    const amount = round2(-bankAmt); // the bank prints purchases positive: spending negative, refunds and payments positive
    const date = parseUbotDate(r.effectDate ?? r.effectiveDate) ?? parseUbotDate(r.postDate ?? r.postingDate) ?? fallbackDate;
    if (!date || date < cutoff || amount === 0) return;
    const k = `${l4 || 'x'}:${date}:${amount}`, o = (occ.get(k) ?? 0) + 1; occ.set(k, o);
    const desc = maskUbotText(r.txDesc) || maskUbotText(r.typeName) || '聯邦信用卡交易';
    tx.push(clean({ key: `ubot-card:${k}:${o}`, acct: id, date, time: '', amount, currency: 'TWD', desc, card: l4, status }));
  };
  for (const b of bills) {
    for (const r of b.list) add(r, undefined, b.closing);
    // like the bank page: revolving interest and late fees are listed as rows of the statement
    if ((parseUbotAmount(b.header.finCharge) ?? 0) > 0) add({ txAmt: b.header.finCharge, txDesc: '循環信用利息' }, undefined, b.closing);
    if ((parseUbotAmount(b.header.lateCharge) ?? 0) > 0) add({ txAmt: b.header.lateCharge, txDesc: '遲延繳款違約金' }, undefined, b.closing);
  }
  for (const r of unbilledList) add(r, 'pending');

  const latest = bills[0], header = latest?.header;
  const statementAmt = parseUbotAmount(summary?.payAmt) ?? parseUbotAmount(header?.currBal);
  const paidAmt = parseUbotAmount(summary?.CTDpayAmt) ?? 0;
  const remaining = statementAmt == null ? undefined : statementAmt <= 0 ? statementAmt : Math.max(0, round2(statementAmt - paidAmt));
  const unbilledTotal = !unbilled ? undefined : parseUbotAmount(unbilled.CardSum)
    ?? round2(unbilledList.reduce((s, r) => s + (parseUbotAmount(r.txAmt) ?? 0), 0));
  const list = [...cards].sort();
  const a = { id, name: `聯邦信用卡${list.length ? `（末四碼 ${list.join('、')}）` : ''}`, type: 'card', currency: 'TWD' };
  if (remaining != null || unbilledTotal != null) a.balance = round2(-((remaining ?? 0) + (unbilledTotal ?? 0))) || 0;
  if (header || summary) {
    const closing = parseUbotDate(header?.stmtDate), period = closing?.slice(0, 7) ?? parseUbotDate(summary?.dueDate)?.slice(0, 7);
    const paid = statementAmt != null ? (statementAmt <= 0 ? true : summary?.CTDpayAmt != null ? paidAmt >= statementAmt : undefined) : undefined;
    const bill = clean({ period, amount: statementAmt, min: parseUbotAmount(summary?.minAmt) ?? parseUbotAmount(header?.dueAmt), due: parseUbotDate(summary?.dueDate) ?? parseUbotDate(header?.dueDate), closing, paid });
    if (Object.keys(bill).length) a.bill = bill;
  }
  accounts.push(a);
}

// ---- login in a visible window (the user types the verification code and presses login) ----
// Logged in: the web bank app under /ubot with a session in UserManager and the page's ResourceHandler ready
// (and past the I1201000 hand-over page that sets the session).
function pageIsLoggedIn(origin) {
  const u = window.UserManager && window.UserManager.user;
  return location.origin === origin && location.pathname.startsWith('/ubot') && !/I1201000/.test(location.hash)
    && Boolean(u && u.sendSessionId) && Boolean(u && u.cardId) && typeof (window.ResourceHandler && window.ResourceHandler.post) === 'function';
}
export async function isUbotLoggedIn(page, origin = ORIGIN) {
  if (page?.isClosed?.()) return false;
  try { return (await page.evaluate(pageIsLoggedIn, origin)) === true; } catch { return false; }
}
// Fills ID, user code and password (input + change, so Login.vue keeps the real ID behind its mask), then only scrolls to
// and focuses the verification-code box. It never types into that box, never reads its picture and never presses login.
function pageFillLogin(values) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  const fill = (id, v) => {
    const el = document.getElementById(id); if (!el || !v) return false;
    el.focus(); if (setter) setter.call(el, v); else el.value = v; if (el.value !== v) el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  const sid = fill('sid', values.userId), nickname = fill('nickname', values.account), password = fill('password', values.password);
  const code = document.getElementById('CAPTCHA'); if (code) { code.scrollIntoView({ block: 'center' }); code.focus(); }
  return { sid, nickname, password, code: Boolean(code) };
}
async function fillLogin(page, cfg) {
  return page.evaluate(pageFillLogin, { userId: cfg.userId.trim().toUpperCase(), account: cfg.account, password: cfg.password }).catch(() => ({}));
}

// Best-effort logout through the bank's own API, so the next login is not refused as a duplicate session: never changes
// the sync's own result or error.
async function logoutUbot(page, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => page.evaluate(pageUbotPost, { path: API.logout, body: {}, timeoutMs })).catch(() => undefined),
      new Promise(r => { timer = setTimeout(r, timeoutMs); }),
    ]);
  } catch { /* best effort */ } finally { clearTimeout(timer); }
}

const step = (log, s) => log?.(`聯邦銀行：${s}`);
function requireCredentials(cfg) {
  if (!hasText(cfg?.userId) || !hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('請先執行 node cli.mjs add ubot 儲存聯邦身分證字號、使用者代號與網路密碼。', 'UBOT_SETUP');
}

// onRaw(raw): called with the bank's own responses before parsing (for output/raw-ubot.json); never gets the login, ID,
// session id or cookies. launch and the timings are for tests; the default opens a visible Edge window with a throw-away profile.
export function createUbot({ log, onRaw, launch = launchBankBrowser, loginTimeoutMs = LOGIN_WAIT_MS, loginPollMs = 1200, loginFormMs = LOGIN_FORM_MS, requestTimeoutMs = REQUEST_TIMEOUT, logoutTimeoutMs = LOGOUT_TIMEOUT, origin = ORIGIN, full = false, autoLogin } = {}) {
  return {
    id: 'ubot', name: '聯邦銀行', manual: true,
    async sync(cfg, now = new Date()) {
      requireCredentials(cfg);
      const { browser, page, close } = await launch('ubot', { headless: false, viewport: VIEWPORT });
      let loggedIn = false, raw;
      try {
        step(log, '開啟個人網路銀行'); await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await Promise.all(LOGIN_FIELDS.map(sel => page.waitForSelector?.(sel, { visible: true, timeout: loginFormMs })?.catch(() => undefined)));
        const filled = await fillLogin(page, cfg);
        if (!filled?.sid || !filled?.nickname || !filled?.password) step(log, '找不到完整的登入欄位，請在視窗中自行輸入身分證字號、使用者代號與網路密碼');
        log?.('聯邦銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（等待最多 3 分鐘）…');
        await (autoLogin ? autoLogin({ page, check: () => isUbotLoggedIn(page, origin), filled: Boolean(filled?.sid && filled?.nickname && filled?.password) }) : waitForManualLogin(browser, () => isUbotLoggedIn(page, origin), { timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '聯邦銀行' }));
        loggedIn = true;
        step(log, '登入成功，讀取存款與信用卡（請不要關閉視窗）');
        raw = maskIdentity(await fetchUbot((p, b) => ubotPost(page, p, b, requestTimeoutMs), log, now, full), [cfg.userId]); // bank responses only: no ID, password, session id or cookies
      } catch (e) {
        if (e?.needUser || e instanceof BankError) throw e;
        if (browser?.connected === false) throw new NeedUserError('已取消聯邦銀行登入。', 'LOGIN_CANCELLED');
        throw new BankError(`聯邦網銀頁面和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`, 'UBOT_FORMAT');
      } finally {
        if (loggedIn && browser?.connected !== false) { step(log, '登出並關閉視窗'); await logoutUbot(page, logoutTimeoutMs).catch(() => undefined); }
        await close();
      }
      await onRaw?.(raw);
      return parseUbot(raw, now, { full });
    },
  };
}
