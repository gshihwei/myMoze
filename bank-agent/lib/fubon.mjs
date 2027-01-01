// 帳小簿銀行同步 — 台北富邦銀行 (Fubon) connector, semi-automatic: opens the personal web bank in a visible Edge window on this
// computer, shows the login box and fills in the ID, user code and password, and then the USER types the picture verification
// code and presses the login button by hand (and finishes any SMS / e-mail OTP or "already logged in" prompt in the window).
// This file never reads, solves, fills in or submits the verification code and never presses the login button. Once the bank
// shows its logged-in frame, the deposit and credit-card pages are opened one by one inside the bank's own content frame
// (txnFrame), their HTML is read, the user is logged out and the window is closed.
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, © 2026 Kuan-Yin Chen, Zih-Jian Lin):
// apps/worker/src/sources/fubon/{connector,protocol}.ts. Changes: local puppeteer-core + a visible Edge window with a manual
// login instead of Cloudflare Browser Run (the automatic verification-code and OTP paths were left out on purpose), no stored
// sessions, no extra npm packages (hashes with node:crypto), output in 帳小簿's feed shape. See bank-agent/LICENSE-ALLSET.txt.
import { createHash } from 'node:crypto';
import { launchBankBrowser, waitForManualLogin } from './browser.mjs';
import { arr, BankError, dateChunks, hasText, isRecord, NeedUserError, rec, str, taipeiDate, uniqueId, walkBack, TEXT_TAIL } from './util.mjs';

export const ORIGIN = 'https://ebank.taipeifubon.com.tw';
export const LOGIN_URL = `${ORIGIN}/B2C/cmfqu/cmfqu021/CMFQU021_Home.faces?menuId=CMF06&showLogin=true`;
export const CONTEXT_FRAME_PATH = '/B2C/common/ContextFrame.faces';
export const HOME_PATH = '/B2C/cgequ/cgequ001/CGEQU001_Home.faces';
// Menu links (/B2C/dispatcher?ParamValue=…) carry `task_<taskId> menu_<menuId>` (home page) or `taskId_<taskId> menuId_<menuId>`.
export const PAGES = {
  depositOverview: { menuId: 'CDS0102', taskId: 'CBOQU003', path: '/B2C/cboqu/cboqu003/CBOQU003_Home.faces' },
  depositTransactions: { menuId: 'CDS0401', taskId: 'CDSQU001', path: '/B2C/cdsqu/cdsqu001/CDSQU001_Home.faces' },
  cardStatus: { menuId: 'CCC0201', taskId: 'CCCQU002', path: '/B2C/cccqu/cccqu002/CCCQU002_Home.faces' },
  cardBills: { menuId: 'CCC0202', taskId: 'CCCQU003', path: '/B2C/cccqu/cccqu003/CCCQU003_Home.faces' },
  cardUnbilled: { menuId: 'CCC0203', taskId: 'CCCQU004', path: '/B2C/cccqu/cccqu004/CCCQU004_Home.faces' },
};
const CONTENT_FRAME = 'txnFrame';
const BILL_PERIODS = ['1', '2', '3'];
const MONTHS = 3, MAX_RANGE_MONTHS = 6, MAX_QUERIES_PER_ACCOUNT = 12;
// --full: the web bank offers one year of deposit details and up to twelve statements.
const FULL_MONTHS = 12, FULL_MAX_QUERIES_PER_ACCOUNT = 24, FULL_BILL_PERIODS = Array.from({ length: 12 }, (_, i) => String(i + 1));
const LOGIN_WAIT_MS = 180000, LOGIN_FORM_MS = 30000;
const VIEWPORT = { width: 1280, height: 900 };
const LOGIN_INPUTS = '#tab1 .m1_login_input table.login_tb input', CODE_INPUT = '#m1_userCaptcha';
const STALE_FLAG = '__zxbFubonStale';
const LOGGED_IN_PATHS = new Set([HOME_PATH, ...Object.values(PAGES).map(p => p.path)]);

const formatError = what => new BankError(`台北富邦${what}格式已變更，暫時無法同步。`, 'FUBON_FORMAT');
const sessionEnded = () => Object.assign(new NeedUserError('台北富邦網銀已登出或逾時，請重新執行 node cli.mjs sync fubon。', 'FUBON_SESSION'), { fatal: true });
const delay = ms => new Promise(r => setTimeout(r, ms));
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
const sha16 = s => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const pathOf = u => { try { return new URL(str(u)).pathname; } catch { return ''; } };

// ---- HTML helpers (JSF pages, no DOM) ----
const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#160;': ' ' };
export function fubonCellText(html) {
  return str(html).replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|#160);/g, m => ENTITIES[m] ?? m).replace(/[ 　]/g, ' ').replace(/\s+/g, ' ').trim();
}
// 全形數字轉半形（帳單卡片列「末４碼」使用全形數字）。
export const toHalfWidthDigits = v => str(v).replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
// Cells of the innermost <tr> rows: the outer row of a nested table is never taken as a data row.
const ROW = /<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi, CELL = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
let lastRowsHtml, lastRows = [];
function innermostRows(html) {
  if (html === lastRowsHtml) return lastRows;
  const rows = [...str(html).matchAll(ROW)].map(m => [...(m[1] ?? '').matchAll(CELL)].map(c => fubonCellText(c[1] ?? '')));
  lastRowsHtml = html; lastRows = rows; return rows;
}
function tableById(html, id) {
  const at = html.indexOf(`id="${id}"`); if (at < 0) return undefined;
  const s = html.lastIndexOf('<table', at), e = html.indexOf('</table>', at);
  return s < 0 || e < 0 ? undefined : html.slice(s, e + 8);
}
function tableContaining(html, marker) {
  const m = marker.exec(html); if (!m) return undefined;
  const s = html.lastIndexOf('<table', m.index), e = html.indexOf('</table>', m.index);
  return s < 0 || e < 0 ? undefined : html.slice(s, e + 8);
}
// A header row whose first cell matches, with the values in the next row.
function headerValues(html, first) {
  const rows = innermostRows(html), i = rows.findIndex(r => first.test(r[0] ?? '')); if (i < 0) return undefined;
  const values = rows[i + 1] ?? [], out = new Map(); rows[i].forEach((h, c) => { if (h) out.set(h, values[c] ?? ''); }); return out;
}
const byPrefix = (map, prefix) => { for (const [k, v] of map) if (k.startsWith(prefix)) return v; return undefined; };
// First cell is the label, second cell the value.
function labeledValue(html, label) { for (const r of innermostRows(html)) if ((r[0] ?? '') === label) return r[1]; return undefined; }

// ---- numbers and dates ----
const BLANK = /^(?:|[-－—–]{1,2}|N\/?A|無)$/i;
export const isFubonBlankCell = v => BLANK.test(str(v).replace(/[\s 　]/g, ''));
const FW = { '，': ',', '．': '.', '－': '-', '＋': '+', '（': '(', '）': ')' };
const numericText = v => toHalfWidthDigits(v).replace(/[，．－＋（）]/g, c => FW[c] ?? c).replace(/[ 　]/g, ' ').trim();
// "1,234", "(1,234)", "1,234-", "NT$1,234", "1,234 元", full-width digits. Blank, "-" and malformed values → undefined.
export function parseFubonAmount(v) {
  if (v === undefined || v === null || isFubonBlankCell(v)) return undefined;
  let t = numericText(v).replace(/^(?:NT\$|NTD|TWD|US\$|\$|[A-Z]{3}\s)|(?:元|\s[A-Z]{3})$/gi, '').trim(), neg = false;
  const p = t.match(/^\((.*)\)$/);
  if (p) { neg = true; t = (p[1] ?? '').trim(); } else if (/^[\d,.]+-$/.test(t)) { neg = true; t = t.slice(0, -1); }
  t = t.replace(/\s+/g, '');
  if (!/^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(t) || (neg && /^[-+]/.test(t))) return undefined;
  const x = Number(t.replace(/,/g, '')); if (!Number.isFinite(x) || Math.abs(x) > 1e12) return undefined;
  const s = neg ? -x : x; return Object.is(s, -0) ? 0 : s;
}
const westernYear = raw => (raw.length <= 3 ? Number(raw) + 1911 : Number(raw));
function ymdIso(y, m, d) {
  if (y < 1990 || y > 2100) return undefined;
  const x = new Date(Date.UTC(y, m - 1, d)); if (x.getUTCFullYear() !== y || x.getUTCMonth() !== m - 1 || x.getUTCDate() !== d) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// "2026/09/26" (western), "115/09/26", "115.09.26", "民國115年9月26日" (ROC) → "2026-09-26".
export function parseFubonDate(v) {
  if (v === undefined || v === null || isFubonBlankCell(v)) return undefined;
  const m = numericText(v).match(/^(?:民國\s*)?(\d{2,4})\s*(?:[/.-]|年)\s*(\d{1,2})\s*(?:[/.-]|月)\s*(\d{1,2})\s*日?$/); if (!m) return undefined;
  if (m[1].length === 4 && Number(m[1]) < 1911) return undefined;
  return ymdIso(westernYear(m[1]), Number(m[2]), Number(m[3]));
}
// "115/09", "2026/09", "115年09月" → "2026-09".
export function parseFubonMonth(v) {
  if (v === undefined || v === null || isFubonBlankCell(v)) return undefined;
  const m = numericText(v).match(/^(?:民國\s*)?(\d{2,4})\s*(?:[/.-]|年)\s*(\d{1,2})\s*月?$/); if (!m) return undefined;
  if (m[1].length === 4 && Number(m[1]) < 1911) return undefined;
  return ymdIso(westernYear(m[1]), Number(m[2]), 1)?.slice(0, 7);
}
// "2026/08/10 16:26:59" (or ROC) → "2026-08-10T16:26:59+08:00" (the bank shows Taiwan time).
export function parseFubonTimestamp(v) {
  if (v === undefined || v === null || isFubonBlankCell(v)) return undefined;
  const m = numericText(v).match(/^(.+?)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/); if (!m) return undefined;
  const date = parseFubonDate(m[1]), h = Number(m[2]), mi = Number(m[3]), s = Number(m[4] ?? '0');
  if (!date || h > 23 || mi > 59 || s > 59) return undefined;
  const p = n => String(n).padStart(2, '0'); return `${date}T${p(h)}:${p(mi)}:${p(s)}+08:00`;
}
const CURRENCY_NAMES = { 臺幣: 'TWD', 台幣: 'TWD', 新臺幣: 'TWD', 新台幣: 'TWD', 美金: 'USD', 美元: 'USD', 人民幣: 'CNY', 日圓: 'JPY', 日幣: 'JPY', 歐元: 'EUR', 港幣: 'HKD', 澳幣: 'AUD', 南非幣: 'ZAR', 加拿大幣: 'CAD', 英鎊: 'GBP', 新加坡幣: 'SGD', 瑞士法郎: 'CHF', 紐西蘭幣: 'NZD', 瑞典幣: 'SEK', 泰銖: 'THB' };
// Currency name or ISO code → upper-case code; unknown → undefined.
export function fubonCurrency(v) {
  const t = str(v).replace(/[\s 　]/g, '');
  if (/^[A-Za-z]{3}$/.test(t)) return t.toUpperCase();
  return CURRENCY_NAMES[t] ?? CURRENCY_NAMES[t.replace(/\(.*\)$/, '')];
}
const digitsOnly = v => str(v).replace(/\D/g, '');
// Account numbers without the web bank's leading zeros (overview 14 digits, transaction menu 16 digits).
export const normalizeFubonAccountNo = v => digitsOnly(v).replace(/^0+/, '');
// Account, card and ID numbers in bank text: only the last four digits stay.
export const maskFubonText = (v, keep = 4) => str(v).replace(/\b[A-Z][12]\d{8}\b/g, '**********').replace(/\d[\d*-]{6,}\d/g, m => { const d = digitsOnly(m); return d.length >= 6 ? `****${d.slice(-keep)}` : m; });

// ---- query periods (Taiwan dates, YYYY/MM/DD) ----
const slash = d => d.toISOString().slice(0, 10).replace(/-/g, '/');
// The last three months including today.
export function fubonTransactionRange(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600e3), end = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  const target = t.getUTCMonth() - MONTHS, last = new Date(Date.UTC(t.getUTCFullYear(), target + 1, 0)).getUTCDate();
  return { start: slash(new Date(Date.UTC(t.getUTCFullYear(), target, Math.min(t.getUTCDate(), last)))), end: slash(end) };
}
// One query may not span more than six months.
export function exceedsFubonRangeLimit(range) {
  const [y, m, d] = str(range?.end).split('/').map(Number), last = new Date(Date.UTC(y, m - 1 - MAX_RANGE_MONTHS + 1, 0)).getUTCDate();
  return str(range?.start) < slash(new Date(Date.UTC(y, m - 1 - MAX_RANGE_MONTHS, Math.min(d, last))));
}
// Two non-overlapping halves; a single day cannot be split (undefined).
export function splitFubonRange(range) {
  const s = Date.parse(`${str(range?.start).replace(/\//g, '-')}T00:00:00Z`), e = Date.parse(`${str(range?.end).replace(/\//g, '-')}T00:00:00Z`);
  const days = Math.round((e - s) / 864e5); if (!Number.isFinite(days) || days < 1) return undefined;
  const mid = s + Math.floor(days / 2) * 864e5;
  return [{ start: range.start, end: slash(new Date(mid)) }, { start: slash(new Date(mid + 864e5)), end: range.end }];
}

// ---- deposits: overview CBOQU003 ----
export function parseFubonDepositOverview(html) {
  const table = tableById(str(html), 'form1:resultGrid_DataGridBody'); if (!table) throw formatError('存款總覽頁面');
  const rows = innermostRows(table), header = rows[0] ?? [];
  const col = n => header.indexOf(n), type = col('存款類別'), cur = col('幣別'), bal = col('即時餘額'), avail = col('可用餘額');
  if (header[0] !== '帳號' || type < 0 || cur < 0 || bal < 0) throw formatError('存款總覽欄位');
  const accounts = [], skippedTypes = [], rejected = [], seen = new Set();
  for (const r of rows.slice(1)) {
    const accountNo = digitsOnly(r[0]); if (accountNo.length < 10) continue;
    const typeName = r[type] ?? '';
    if (!/活/.test(typeName) || /定/.test(typeName)) { skippedTypes.push(typeName || 'unknown'); continue; } // 只取活期性存款
    const currency = fubonCurrency(r[cur] ?? ''), balance = parseFubonAmount(r[bal]);
    if (!currency || balance === undefined) { rejected.push(!currency ? '幣別無法辨識' : '即時餘額無法解析'); continue; }
    const k = `${normalizeFubonAccountNo(accountNo)}:${currency}`; if (seen.has(k)) continue; seen.add(k);
    accounts.push({ accountNo, typeName, currency, balance, availableBalance: avail < 0 ? undefined : parseFubonAmount(r[avail]) });
  }
  return { accounts, skippedTypes, rejected };
}

// ---- deposits: transactions CDSQU001 ----
const decodeAttr = v => str(v).replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))).replace(/&quot;/g, '"').replace(/&amp;/g, '&');
// "012-<account>-<currency>-<type>" → { value, accountNo, currency }.
export function parseFubonComboAccountValue(raw) {
  const value = decodeAttr(raw).trim(), parts = value.split('-'), accountNo = digitsOnly(parts[1] ?? ''), currency = (parts[2] ?? '').trim().toUpperCase();
  return accountNo.length < 10 || !/^[A-Z]{3}$/.test(currency) ? undefined : { value, accountNo, currency };
}
const COMBO_SCRIPT = /\w*comboAccount\w*Items\s*\[[^\]]*\]\s*=\s*new\s+Array\(\s*(["'])(?:\\.|(?!\1)[^\\])*\1\s*,\s*(["'])((?:\\.|(?!\2)[^\\])*)\2/gi;
const COMBO_SELECT = /<select\b[^>]*\b(?:id|name)\s*=\s*["'][^"']*comboAccount[^"']*["'][^>]*>([\s\S]*?)<\/select>/gi;
const OPTION_VALUE = /<option\b[^>]*\bvalue\s*=\s*(["'])([^"']*)\1/gi;
// The account menu: comboAccountItems[n] = new Array(...) in a script, <select id="form1:comboAccount"> options, and values read
// live from the frame (window.comboAccountItems, select options). Each value once.
export function parseFubonTransactionAccounts(html, extraValues = []) {
  const values = [...str(html).matchAll(COMBO_SCRIPT)].map(m => m[3] ?? '');
  for (const s of str(html).matchAll(COMBO_SELECT)) for (const o of (s[1] ?? '').matchAll(OPTION_VALUE)) values.push(o[2] ?? '');
  values.push(...arr(extraValues));
  const out = [], seen = new Set();
  for (const v of values) { const o = parseFubonComboAccountValue(v); if (o && !seen.has(o.value)) { seen.add(o.value); out.push(o); } }
  return out;
}
function matchAccounts(accounts, options) {
  const matched = [], missing = [];
  for (const account of accounts) {
    const option = options.find(o => o.currency === account.currency && normalizeFubonAccountNo(o.accountNo) === normalizeFubonAccountNo(account.accountNo));
    if (option) matched.push({ account, option }); else missing.push(account);
  }
  return { matched, missing };
}
class RowRejected extends Error {}
function parseTxRow(r) {
  const bookingDate = parseFubonDate(r[0]); if (!bookingDate) throw new RowRejected('日期無法解析');
  const wb = isFubonBlankCell(r[3]), db = isFubonBlankCell(r[4]), w = wb ? 0 : parseFubonAmount(r[3]), d = db ? 0 : parseFubonAmount(r[4]);
  if (w === undefined || d === undefined) throw new RowRejected('金額無法解析');
  if (wb && db) throw new RowRejected('缺少支出或存入金額');
  if (w !== 0 && d !== 0) throw new RowRejected('同時有支出與存入金額');
  if (w < 0 || d < 0) throw new RowRejected('金額方向無法判斷');
  const transactedAt = parseFubonTimestamp(r[1]); if (!transactedAt && !isFubonBlankCell(r[1])) throw new RowRejected('交易時間無法解析');
  const balanceAfter = parseFubonAmount(r[5]); if (balanceAfter === undefined && !isFubonBlankCell(r[5])) throw new RowRejected('即時餘額無法解析');
  return { bookingDate, transactedAt, summary: r[2] ?? '', amount: round2(d - w), balanceAfter, memo: str(r[6]).replace(/\s*更多$/, '').trim() };
}
export function parseFubonDepositTransactionsPage(html) {
  const h = str(html), pageSize = Number(h.match(/name="resultGrid:dataGridCurrentPageSize"\s+value="(\d+)"/)?.[1] ?? NaN);
  const meta = {
    pageSize: Number.isFinite(pageSize) ? pageSize : undefined,
    selectedAccount: h.match(/setupComboBox\("form1:comboAccount",\s*"[^"]*",\s*"([^"]*)"/)?.[1],
    startDate: h.match(/name="form1:startDate"[^>]*value="([^"]*)"/)?.[1], endDate: h.match(/name="form1:endDate"[^>]*value="([^"]*)"/)?.[1],
  };
  const table = tableById(h, 'form1:resultGrid_DataGridBody');
  if (!table) { if (/查無(?:任何)?(?:交易)?(?:資料|明細|紀錄)/.test(fubonCellText(h))) return { rows: [], rejected: [], ...meta }; throw formatError('交易明細頁面'); }
  const rows = innermostRows(table), header = rows[0] ?? [];
  if (['帳務日期', '交易時間', '摘要', '支出金額', '存入金額'].some((n, i) => header[i] !== n)) throw formatError('交易明細欄位');
  const parsed = [], rejected = [];
  for (const r of rows.slice(1)) {
    if (r.length < 6 || (!r[0] && /查無/.test(r.join('')))) continue;
    try { parsed.push(parseTxRow(r)); } catch (e) { if (!(e instanceof RowRejected)) throw e; rejected.push(e.message); }
  }
  return { rows: parsed, rejected, ...meta };
}
// As many rows (parsed or rejected) as the page size: the page may be cut off, query smaller periods.
export const isFubonTransactionPageTruncated = p => p?.pageSize !== undefined && p.rows.length + p.rejected.length >= p.pageSize;

// ---- credit cards: status CCCQU002, bills CCCQU003, unbilled CCCQU004 ----
const isNoCreditCardMessage = v => /(?:無|未持有|尚未持有|沒有|查無)(?:任何)?(?:有效)?(?:之)?(?:本行)?信用卡|非(?:本行)?(?:信用卡)?持卡人|無有效卡|查無卡片/.test(fubonCellText(v));
function pageMessages(html) {
  const out = [];
  for (const m of str(html).matchAll(/<(div|span|li|td)\b[^>]*(?:class="[^"]*(?:Reminder_message|txt_ct|warning|error_msg|msg)[^"]*"|id="[^"]*(?:message|Message|msg)[^"]*")[^>]*>([\s\S]*?)<\/\1>/g)) { const t = fubonCellText(m[2] ?? ''); if (t) out.push(t); }
  for (const m of str(html).matchAll(/alert\(\s*['"]([^'"]{2,120})['"]\s*\)/g)) out.push(m[1] ?? '');
  return out;
}
const hasAutopayAccount = v => !(v === undefined || isFubonBlankCell(v) || /未(?:約定|設定|申請)|無/.test(v)) && /\d/.test(v);
// { hasCreditCard: false } only for an explicit "no credit card" message; any other unknown page is an error.
export function parseFubonCardStatus(html) {
  const bill = headerValues(str(html), /^本期帳單結帳日/), pay = headerValues(str(html), /^繳款狀態$/);
  if (!bill || !pay) { if (pageMessages(html).some(isNoCreditCardMessage)) return { hasCreditCard: false }; throw formatError('信用卡繳款頁面'); }
  const statementAmount = parseFubonAmount(byPrefix(bill, '應繳總金額')), remainingAmount = parseFubonAmount(byPrefix(pay, '本期帳單剩餘應繳金額')), paymentStatus = byPrefix(pay, '繳款狀態') ?? '';
  if (statementAmount === undefined || remainingAmount === undefined || !paymentStatus) throw formatError('信用卡應繳金額或繳款狀態');
  return {
    hasCreditCard: true, creditLimit: parseFubonAmount(labeledValue(html, '正卡人信用額度')), availableCredit: parseFubonAmount(labeledValue(html, '正卡人可用額度')),
    statementClosingDate: parseFubonDate(byPrefix(bill, '本期帳單結帳日')), statementAmount, minimumPayment: parseFubonAmount(byPrefix(bill, '最低應繳金額')),
    paymentDueDate: parseFubonDate(byPrefix(bill, '繳款截止日')), paymentStatus, lastPaymentDate: parseFubonDate(byPrefix(pay, '最近繳款日期')),
    paidAmount: parseFubonAmount(byPrefix(pay, '已繳金額')), remainingAmount, autopay: hasAutopayAccount(byPrefix(pay, '自動扣繳帳號')),
  };
}

const PAID = new Set(['paid', 'payment_processing', 'no_payment_needed', 'credit_balance']), UNPAID = new Set(['autopay_pending', 'unpaid', 'partial', 'below_minimum', 'overdue']);
export const fubonPaymentStateToIsPaid = s => (PAID.has(s) ? true : UNPAID.has(s) ? false : undefined);
// paid / payment_processing (still 「未繳款」 on the autopay day but fully paid) / no_payment_needed / credit_balance /
// autopay_pending / unpaid / partial / below_minimum / overdue (past the due date, Taiwan time) / unknown.
export function deriveFubonPaymentState(input, now = new Date()) {
  const i = rec(input), text = str(i.paymentStatus).replace(/\s+/g, ''), statement = i.statementAmount, paid = i.paidAmount;
  const remaining = i.remainingAmount ?? (paid !== undefined ? round2(statement - paid) : undefined);
  if (statement < 0 || /溢繳/.test(text)) return 'credit_balance';
  if (statement === 0 || /無應繳|免繳|不需繳|無需繳/.test(text)) return 'no_payment_needed';
  if (/已繳(?:款|清|足)|繳清|已全額/.test(text)) return 'paid';
  if (remaining !== undefined && remaining <= 0) return 'paid';
  if (paid !== undefined && paid >= statement) return /未繳/.test(text) ? 'payment_processing' : 'paid';
  if (remaining === undefined) return 'unknown';
  if (/逾期|延滯|遲繳/.test(text) || (i.paymentDueDate !== undefined && taipeiDate(now) > i.paymentDueDate)) return 'overdue';
  if (paid !== undefined && paid > 0) return i.minimumPayment !== undefined && paid < i.minimumPayment ? 'below_minimum' : 'partial';
  if (/部分繳|未繳足/.test(text)) return 'partial';
  return i.autopay ? 'autopay_pending' : 'unpaid';
}

const cardHeaderLast4 = t => { const n = toHalfWidthDigits(t); return n.match(/末\s*[4四]\s*碼\s*(\d{4})/)?.[1] ?? n.match(/^\d{4,6}[*＊]{4,}(\d{4})$/)?.[1]; };
// undefined: the bank says there is no statement for this period.
export function parseFubonBill(html) {
  const h = str(html), summary = headerValues(h, /^帳單年月$/);
  if (!summary) { if (/查無|無帳單|尚無帳單/.test(fubonCellText(h))) return undefined; throw formatError('信用卡帳單頁面'); }
  const period = parseFubonMonth(summary.get('帳單年月')), amounts = headerValues(h, /^前期應繳總額$/), statementAmount = parseFubonAmount(amounts && byPrefix(amounts, '本期應繳總額'));
  if (!period || !amounts || statementAmount === undefined) throw formatError('信用卡帳單期別或應繳金額');
  const detail = tableContaining(h, />\s*消費日期\s*</), transactions = [], rejected = [];
  if (detail) {
    let card;
    for (const r of innermostRows(detail).slice(1)) {
      if (r.length < 6) continue;
      const head = cardHeaderLast4(r[1] ?? ''); if (!r[0] && head) { card = head; continue; }
      if (isFubonBlankCell(r[0])) continue; // 前期／本期應繳總額等摘要列
      const transactionDate = parseFubonDate(r[0]), bankAmount = parseFubonAmount(r[5]);
      if (!transactionDate || bankAmount === undefined) { rejected.push(!transactionDate ? '消費日期無法解析' : '金額無法解析'); continue; }
      transactions.push({ cardLast4: card, transactionDate, postedDate: parseFubonDate(r[2]), description: r[1] ?? '', bankAmount });
    }
  }
  return {
    period, statementClosingDate: parseFubonDate(summary.get('帳單結帳日')), paymentDueDate: parseFubonDate(summary.get('繳款截止日')), creditLimit: parseFubonAmount(summary.get('信用額度')),
    previousBalance: parseFubonAmount(amounts.get('前期應繳總額')), paymentsAndRefunds: parseFubonAmount(amounts.get('繳(退)金額')),
    statementAmount, minimumPayment: parseFubonAmount(amounts.get('最低應繳金額')), transactions, rejected,
  };
}
// The period the bill page shows (hidden form1:period, 1 = this period).
export const fubonBillPeriodIndex = html => str(html).match(/name="form1:period"\s+value="(\d+)"/)?.[1];

export function parseFubonUnbilled(html) {
  const h = str(html), totalText = labeledValue(h, '臺幣加總金額'), detail = tableContaining(h, />\s*消費卡號後四碼\s*</);
  if (totalText === undefined && !detail) { if (/查無|無未出帳/.test(fubonCellText(h))) return { total: 0, transactions: [], rejected: [] }; throw formatError('未出帳消費頁面'); }
  const total = parseFubonAmount(totalText); if (total === undefined) throw formatError('未出帳臺幣加總金額');
  const transactions = [], rejected = [];
  if (detail) {
    let card;
    for (const r of innermostRows(detail).slice(1)) {
      if (r.length < 7) continue;
      const head = cardHeaderLast4(r[1] ?? ''); if (!r[0] && head) { card = head; continue; }
      if (isFubonBlankCell(r[0])) continue; // 臺幣加總金額等摘要列
      const transactionDate = parseFubonDate(r[0]);
      if (!transactionDate) { if (!/加總|合計|小計/.test(r.join(''))) rejected.push('消費日期無法解析'); continue; }
      const bankAmount = parseFubonAmount(r[6]); if (bankAmount === undefined) { rejected.push('金額無法解析'); continue; }
      transactions.push({ cardLast4: toHalfWidthDigits(r[3] ?? '').match(/^\d{4}$/)?.[0] ?? card, transactionDate, postedDate: parseFubonDate(r[2]), description: r[1] ?? '', bankAmount });
    }
  }
  return { expectedClosingDate: parseFubonDate(labeledValue(h, '預計結帳日')), total, transactions, rejected };
}

// ---- parsing into 帳小簿's feed shape ----
// raw: { depositOverviewHtml?, depositTransactions: [{ accountNo, currency, pages: [html] }], card?: { hasCreditCard: false } |
// { hasCreditCard: true, statusHtml?, billHtmls: [html], unbilledHtml? } }. A page that does not parse only drops its own data.
export function parseFubon(raw, now = new Date(), { full = false } = {}) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], errors = [], cutoff = full ? '' : fubonTransactionRange(now).start.replace(/\//g, '-');
  const attempt = fn => { try { return fn(); } catch (e) { if (!(e instanceof BankError)) throw e; errors.push(e); return undefined; } };
  const ids = new Map();
  if (p.depositOverviewHtml !== undefined) {
    for (const a of attempt(() => parseFubonDepositOverview(p.depositOverviewHtml))?.accounts ?? []) {
      const cur = a.currency, last4 = a.accountNo.slice(-4), id = uniqueId(used, cur === 'TWD' ? `fubon:dep:${last4}` : `fubon:dep:${last4}:${cur}`);
      ids.set(`${normalizeFubonAccountNo(a.accountNo)}:${cur}`, id);
      accounts.push({ id, name: `台北富邦${a.typeName || '活期存款'}${cur === 'TWD' ? '' : `（${cur}）`} 末四碼 ${last4}`, type: 'bank', currency: cur, balance: a.balance });
    }
  }
  const keys = new Set();
  for (const e of arr(p.depositTransactions).filter(isRecord)) {
    const norm = normalizeFubonAccountNo(e.accountNo), cur = str(e.currency) || 'TWD', acct = ids.get(`${norm}:${cur}`); if (!acct) continue;
    for (const html of arr(e.pages)) {
      const page = attempt(() => parseFubonDepositTransactionsPage(html)); if (!page) continue;
      const occ = new Map();
      for (const r of page.rows) {
        const identity = [norm, cur, r.bookingDate, r.transactedAt ?? '', r.amount.toFixed(2), r.balanceAfter === undefined ? '' : r.balanceAfter.toFixed(2), r.summary.replace(/\s+/g, ' ').trim()].join('|');
        const o = (occ.get(identity) ?? 0) + 1; occ.set(identity, o);
        const key = `fubon-dep:${sha16(identity)}:${o}`; // the same row on overlapping pages is one transaction
        if (keys.has(key) || r.bookingDate < cutoff || r.amount === 0) continue; keys.add(key);
        const memo = maskFubonText(r.memo, TEXT_TAIL), desc = maskFubonText(r.summary, TEXT_TAIL) || memo || '台北富邦交易';
        const t = { key, acct, date: r.bookingDate, time: r.transactedAt ? r.transactedAt.slice(11, 16) : '', amount: r.amount, currency: cur, desc };
        if (memo && memo !== desc) t.party = memo; tx.push(t);
      }
    }
  }
  if (isRecord(p.card) && p.card.hasCreditCard !== false) parseCard(p.card, used, accounts, tx, cutoff, now, attempt, full);
  if (!accounts.length && errors.length) throw errors[0];
  return { accounts, tx };
}

function parseCard(c, used, accounts, tx, cutoff, now, attempt, full) {
  let status;
  if (c.statusHtml !== undefined) { const s = attempt(() => parseFubonCardStatus(c.statusHtml)); if (s?.hasCreditCard === false) return; status = s; }
  const byPeriod = new Map();
  for (const html of arr(c.billHtmls)) { const b = attempt(() => parseFubonBill(html)); if (b && !byPeriod.has(b.period)) byPeriod.set(b.period, b); }
  const bills = [...byPeriod.values()].sort((a, b) => b.period.localeCompare(a.period)).slice(0, full ? undefined : MONTHS);
  const unbilled = c.unbilledHtml === undefined ? undefined : attempt(() => parseFubonUnbilled(c.unbilledHtml));
  if (!status && !bills.length && !unbilled) return;
  const id = uniqueId(used, 'fubon:card'), occ = new Map(), keys = new Set(), rows = [];
  // Posted (bill) rows take numbers first and share them with unbilled rows: an unbilled row keeps its key once it is billed.
  for (const [list, pending] of [[bills.flatMap(b => b.transactions), false], [unbilled?.transactions ?? [], true]]) {
    for (const r of list) {
      const amount = round2(-r.bankAmount), card = r.cardLast4 ?? 'account', group = `${card}:${r.transactionDate}:${amount}`, o = (occ.get(group) ?? 0) + 1; occ.set(group, o);
      const key = `fubon-card:${group}:${o}`; if (keys.has(key) || r.transactionDate < cutoff || amount === 0) continue; keys.add(key);
      const t = { key, acct: id, date: r.transactionDate, time: '', amount, currency: 'TWD', desc: maskFubonText(r.description) || '台北富邦信用卡' };
      if (r.cardLast4) t.card = r.cardLast4; if (pending) t.status = 'pending'; rows.push(t);
    }
  }
  const cards = [...new Set([...bills.flatMap(b => b.transactions), ...(unbilled?.transactions ?? [])].map(r => r.cardLast4).filter(Boolean))].sort();
  const a = { id, name: `台北富邦信用卡${cards.length ? `（末四碼 ${cards.join('、')}）` : ''}`, type: 'card', currency: 'TWD' };
  // Negative: owed on this statement plus unbilled spending; positive: overpaid. Both pages are needed, an unknown part is not 0.
  if (status && unbilled) a.balance = round2(-(status.remainingAmount + unbilled.total)) || 0;
  const current = status?.statementClosingDate ? bills.find(b => b.statementClosingDate === status.statementClosingDate) : undefined, latest = current ?? bills[0];
  if (latest) {
    const paid = current ? fubonPaymentStateToIsPaid(deriveFubonPaymentState(status, now)) : latest.statementAmount <= 0 ? true : undefined;
    a.bill = { period: latest.period, amount: latest.statementAmount, min: latest.minimumPayment, due: latest.paymentDueDate, closing: latest.statementClosingDate, paid };
  } else if (status?.statementClosingDate) {
    a.bill = { period: status.statementClosingDate.slice(0, 7), amount: status.statementAmount, min: status.minimumPayment, due: status.paymentDueDate, closing: status.statementClosingDate, paid: fubonPaymentStateToIsPaid(deriveFubonPaymentState(status, now)) };
  }
  accounts.push(a); tx.push(...rows);
}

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

// ---- functions that run inside the bank's pages (self-contained: no outside variables) ----
// The login box #login_div is hidden when the login page is loaded on its own: add the outer frame's empty functions, ask the
// bank which task to show (checkLogin) and show the box the way the bank's own home page does.
function pageRevealLogin(menuId) {
  const box = document.querySelector('#login_div'); if (!box) return false;
  if (getComputedStyle(box).display !== 'none') return true;
  for (const n of ['showRain', 'showJponits', 'resetPageTimeout', 'checkBrowserVersion']) if (typeof window[n] !== 'function') window[n] = () => undefined;
  let taskURL = '';
  try {
    window.$?.ajax('/B2C/B2CLoginServlet', { async: false, type: 'POST', data: { action: 'checkLogin', menuId }, dataType: 'json',
      success: d => { if (d?.success && typeof d.taskURL === 'string') taskURL = d.taskURL; } });
  } catch { /* the box is still shown below */ }
  try { window.showLogin?.(taskURL, menuId); } catch { /* showLogin ends by calling outer-frame functions */ }
  if (getComputedStyle(box).display === 'none') box.style.display = 'block';
  if (!document.querySelector('ul.login_m li.active')) {
    try { window.login_pop?.(); } catch { /* set below */ }
    if (!document.querySelector('ul.login_m li.active')) document.querySelector('ul.login_m li')?.classList.add('active');
  }
  return getComputedStyle(box).display !== 'none';
}
function pageLoginReady(inputs, code) { return typeof window.doLogin === 'function' && document.querySelectorAll(inputs).length >= 4 && Boolean(document.querySelector(code)); }
// Fills ID, user code and password on the general-login tab, then only puts the cursor in the verification-code box. The
// verification code is never read or typed and the login button is never pressed: the user does both.
function pageFillLogin(values, inputs, code) {
  const tab = document.querySelector('#login_div ul.login_m a.m1, ul.login_m a.m1');
  const active = () => document.querySelector('ul.login_m li.active a')?.getAttribute('class') ?? null;
  if (tab && active() !== 'm1') tab.click(); // the general-login tab, not the login button
  const codeBox = document.querySelector(code);
  const [idInput, userInput, passwordInput] = Array.from(document.querySelectorAll(inputs)).filter(i => i !== codeBox);
  const ok = Boolean(idInput && userInput && passwordInput && (passwordInput.classList.contains('m1_password') || passwordInput.type === 'password'));
  if (ok) {
    for (const [input, value] of [[idInput, values.userId], [userInput, values.account], [passwordInput, values.password]]) {
      input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  if (codeBox) { codeBox.scrollIntoView({ block: 'center' }); codeBox.focus(); }
  return ok;
}
function pageLoggedIn() { return window.loggedIn === true || Boolean(document.querySelector("a[href*='/B2C/dispatcher?'][class*='taskId_'], a[href*='/B2C/dispatcher?'][class*='task_']")); }
function pageReady() { return document.readyState !== 'loading'; }
function pageMarkStale(flag) { window[flag] = true; }
// marker 'unbilled': the unbilled-spending page may have no form1, so its own texts or a #deny notice also count.
function pageFrameState(flag, marker) {
  const shown = el => { if (!el) return false; const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden'; };
  const ready = document.readyState === 'complete' && (Boolean(document.querySelector("form#form1, form[name='form1']"))
    || (marker === 'unbilled' && (/臺幣加總金額|消費卡號後四碼|查無|無未出帳|未出帳/.test(document.body?.innerText ?? '') || shown(document.getElementById('deny')))));
  let markerOk = true;
  if (ready && marker === 'transactionAccounts') {
    const items = window.comboAccountItems;
    markerOk = (Array.isArray(items) && items.length > 0) || Array.from(document.querySelectorAll('select')).some(s => /comboAccount/i.test(`${s.id} ${s.name}`) && s.options.length > 0)
      || Array.from(document.scripts).some(s => /comboAccount\w*Items\s*\[/i.test(s.text));
  }
  return { ready, stale: window[flag] === true, marker: markerOk };
}
function pageDenied() {
  const el = document.getElementById('deny'); if (!el) return '';
  const s = getComputedStyle(el); return s.display === 'none' || s.visibility === 'hidden' ? '' : el.innerText.replace(/\s+/g, ' ').trim();
}
function pageReplaceSrc(name, url) {
  const el = document.querySelector(`iframe[name="${name}"], frame[name="${name}"], #${name}`); if (!el) return false;
  el.src = url; return true;
}
function pageMenuHrefs(wanted) {
  const anchors = Array.from(document.querySelectorAll("a[href*='/B2C/dispatcher?']")), found = {};
  for (const { menuId, taskId } of wanted) {
    const menuRe = new RegExp(`[?&]menuId=${menuId}(?:&|$)`);
    const hasMenu = a => a.classList.contains(`menu_${menuId}`) || a.classList.contains(`menuId_${menuId}`) || menuRe.test(a.getAttribute('href') ?? '');
    const hasTask = a => a.classList.contains(`task_${taskId}`) || a.classList.contains(`taskId_${taskId}`);
    const a = anchors.find(x => hasMenu(x) && hasTask(x)) ?? anchors.find(x => hasMenu(x) && !Array.from(x.classList).some(n => /^task(?:Id)?_/.test(n)));
    if (a?.href) found[menuId] = a.href;
  }
  return found;
}
function pageHtml() { return document.documentElement.outerHTML; }
function pageTransactionAccounts() {
  const items = Array.isArray(window.comboAccountItems) ? window.comboAccountItems : [];
  return {
    html: document.documentElement.outerHTML,
    windowValues: items.map(i => (Array.isArray(i) ? String(i[1] ?? '') : typeof i === 'string' ? i : '')),
    liveOptionValues: Array.from(document.querySelectorAll('select')).filter(s => /comboAccount/i.test(`${s.id} ${s.name}`)).flatMap(s => Array.from(s.options).map(o => o.value)),
  };
}
// Sets the account, 「交易明細」 and the period, runs the bank's own checks and submits. The full period first tries the bank's
// 「近3個月」 quick query (used only when the dates it fills in are the ones asked for); otherwise a custom period.
function pageApplyQuery(value, start, end, preferConvenient) {
  const byId = id => document.getElementById(id);
  const select = byId('form1:comboAccount'), startInput = byId('form1:startDate'), endInput = byId('form1:endDate');
  if (!select || !startInput || !endInput || typeof window.doValidateAndSubmitOnSubmit !== 'function') return { ok: false, reason: 'no_form' };
  if (!Array.from(select.options).some(o => o.value === value)) return { ok: false, reason: 'no_account_option' };
  select.value = value;
  const detail = byId('form1:rdoTxDetail'); if (detail) detail.checked = true;
  let mode = 'custom';
  const fast = byId('form1:rdoFast'), day90 = byId('form1:rdoDay90');
  if (preferConvenient && fast && day90 && !day90.disabled && typeof window.ajaxGetQueryDate === 'function') {
    fast.checked = true; day90.checked = true;
    try { window.ajaxGetQueryDate(); } catch { /* custom period below */ }
    if (startInput.value === start && endInput.value === end) mode = 'convenient90';
  }
  if (mode === 'custom') {
    document.querySelectorAll("input.queryTime[type='radio']").forEach(r => { r.checked = false; });
    const custom = byId('form1:rdoCustom'); if (custom) custom.checked = true;
    startInput.value = start; endInput.value = end;
  }
  const type = byId('form1:type'); if (type) type.value = 'btnType1';
  if (typeof window.validate === 'function' && !window.validate()) return { ok: false, reason: 'validate_failed', message: (byId('dateMsgEnd')?.textContent ?? '').replace(/\s+/g, ' ').replace(/\d/g, '#').trim().slice(0, 40) };
  setTimeout(() => window.doValidateAndSubmitOnSubmit(), 0);
  return { ok: true, mode };
}
// On the deposit overview, follows the 「交易明細查詢」 link of the row with this account (no leading zeros) and currency.
function pageClickOverviewLink(target, labels) {
  const table = document.getElementById('form1:resultGrid_DataGridBody'); if (!table || !table.rows) return 'no_table';
  const text = n => (n?.textContent ?? '').replace(/\s+/g, '');
  const ci = Array.from(table.rows[0]?.cells ?? []).map(c => text(c)).findIndex(v => v === '幣別');
  for (const row of Array.from(table.rows).slice(1)) {
    if (text(row.cells[0]).replace(/\D/g, '').replace(/^0+/, '') !== target) continue;
    const cur = ci >= 0 ? text(row.cells[ci]) : text(row); if (!labels.some(l => cur.includes(l))) continue;
    const a = Array.from(row.querySelectorAll('a')).find(x => /['"]CDSQU001['"]/.test(x.getAttribute('onclick') ?? '') || /交易明細/.test(x.textContent ?? ''));
    if (!a) return 'no_link';
    setTimeout(() => a.click(), 0); return 'clicked';
  }
  return 'no_row';
}
function pageChangePeriod(period) {
  if (typeof window.doChangePeriodAction !== 'function') return false;
  setTimeout(() => window.doChangePeriodAction(period), 0); return true;
}
// The bank's own logout (doLogout), or the same request it sends (ajaxAction=doLogoutAction with the page's ViewState).
async function pageLogout(contextPath) {
  if (typeof window.doLogout === 'function') { setTimeout(() => window.doLogout(), 0); return 'official'; }
  const viewState = document.querySelector("input[name='javax.faces.ViewState']")?.value ?? '';
  if (!viewState) return 'unavailable';
  await fetch(contextPath, { method: 'POST', body: new URLSearchParams({ ajaxAction: 'doLogoutAction', 'javax.faces.ViewState': viewState }), credentials: 'same-origin' }).catch(() => undefined);
  return 'direct';
}

// ---- frames ----
const frameDepth = f => { let d = 0; for (let p = f.parentFrame?.(); p; p = p.parentFrame?.()) d++; return d; };
const isDetached = f => (typeof f.detached === 'boolean' ? f.detached : typeof f.isDetached === 'function' ? f.isDetached() : false);
// The ContextFrame (top level or inside Index.faces); the deepest one when there are several.
function findContextFrame(page) {
  return page.frames().filter(f => pathOf(f.url()) === CONTEXT_FRAME_PATH).sort((a, b) => frameDepth(b) - frameDepth(a))[0];
}
// Logged in: there is a ContextFrame and (a child frame shows the home page or a function page, or the ContextFrame says
// loggedIn === true, or its menu links are there). A refused takeover (0212) also shows ContextFrame but none of these.
export async function readFubonLoggedIn(page) {
  const context = findContextFrame(page); if (!context) return false;
  const main = page.mainFrame();
  for (const f of page.frames()) if (f !== main && LOGGED_IN_PATHS.has(pathOf(f.url()))) return true;
  return context.evaluate(pageLoggedIn).catch(() => false);
}
// The session has ended (logged out, timed out): stop at once.
function assertStillLoggedIn(page) {
  const context = findContextFrame(page);
  if (/logout|TimeoutError|PreLogin/i.test(pathOf(page.url())) || (context && /[?&]logout=true(?:&|$)/.test(str(context.url())))) throw sessionEnded();
}
async function assertNotDenied(frame) {
  const denied = await frame.evaluate(pageDenied).catch(() => '');
  if (!denied) return;
  throw Object.assign(new BankError(/執行次數已超過/.test(denied) ? '台北富邦回覆此查詢當日執行次數已超過上限，今天已被鎖定，請明天再同步。' : `台北富邦拒絕此查詢：${maskFubonText(denied).slice(0, 120)}`, 'FUBON_DENIED'), { fatal: true });
}

// The steps after login. s: { page, browser, menuHrefs, pollMs, pageTimeoutMs, markerGraceMs }.
async function markStale(s) {
  const main = s.page.mainFrame();
  await Promise.all(s.page.frames().filter(f => f !== main && !isDetached(f)).map(f => f.evaluate(pageMarkStale, STALE_FLAG).catch(() => undefined)));
}
// For the timeout message: the wanted page, whether the home page gave no menu link for it, and where txnFrame is instead.
// Only the pathname is shown: no query, no ";jsessionid=…", long numbers masked.
function describeFrameTimeout(s, wanted) {
  const notes = [wanted.split('/').at(-1)], target = Object.values(PAGES).find(p => p.path === wanted);
  if (target && !s.menuHrefs.has(target.menuId)) notes.push('無連結');
  const content = s.page.frames().find(f => f.name?.() === CONTENT_FRAME && !isDetached(f));
  const actual = content ? pathOf(content.url()).split(/;|%3b/i)[0] : '';
  if (actual.startsWith('/') && !actual.endsWith(wanted)) notes.push(`目前停在 ${maskFubonText(actual).slice(0, 100)}`);
  return notes.join('；');
}
const defaultMarker = paths => (paths.includes(PAGES.depositTransactions.path) ? 'transactionAccounts' : paths.includes(PAGES.cardUnbilled.path) ? 'unbilled' : null);
// Polls (with fresh frame handles) for the deepest, attached, freshly loaded frame on one of these paths that is complete and
// has form1 (the unbilled page: see pageFrameState). The transaction page also waits for its account menu (at most
// markerGraceMs unless requireMarker).
async function waitForContentFrame(s, paths, { marker = defaultMarker(paths), requireMarker = false } = {}) {
  const end = Date.now() + s.pageTimeoutMs; let readySince;
  for (;;) {
    assertStillLoggedIn(s.page);
    const main = s.page.mainFrame();
    const candidates = s.page.frames().filter(f => f !== main && !isDetached(f) && paths.some(p => pathOf(f.url()).endsWith(p))).sort((a, b) => frameDepth(b) - frameDepth(a));
    let readyFrame;
    for (const f of candidates) {
      const st = await f.evaluate(pageFrameState, STALE_FLAG, marker).catch(() => ({ ready: false }));
      if (!st.ready || st.stale || isDetached(f)) continue;
      if (st.marker) { await assertNotDenied(f); return f; }
      readyFrame ??= f;
    }
    if (readyFrame && !requireMarker) { readySince ??= Date.now(); if (Date.now() - readySince >= s.markerGraceMs) { await assertNotDenied(readyFrame); return readyFrame; } } else readySince = undefined;
    if (Date.now() >= end) {
      if (readyFrame && !requireMarker) { await assertNotDenied(readyFrame); return readyFrame; }
      throw new BankError(`台北富邦功能頁沒有在期限內載入（${describeFrameTimeout(s, paths[0])}）。`, 'FUBON_TIMEOUT');
    }
    if (s.browser?.connected === false) throw new NeedUserError('已取消台北富邦銀行同步（視窗已關閉）。', 'LOGIN_CANCELLED');
    await delay(s.pollMs);
  }
}
// Changes txnFrame's src in its parent frame (the ContextFrame); only when that element is missing, txnFrame itself navigates.
async function navigateContentFrame(s, url) {
  const content = s.page.frames().find(f => f.name?.() === CONTENT_FRAME), host = content?.parentFrame?.() ?? findContextFrame(s.page);
  if (!host) throw new BankError('台北富邦網銀首頁沒有找到內容頁框。', 'FUBON_FORMAT');
  if (await host.evaluate(pageReplaceSrc, CONTENT_FRAME, url)) return;
  if (!content) throw new BankError('台北富邦網銀首頁沒有找到內容頁框。', 'FUBON_FORMAT');
  await content.goto(url, { waitUntil: 'domcontentloaded', timeout: s.pageTimeoutMs }).catch(() => undefined);
}
async function openContentPage(s, target) {
  const url = s.menuHrefs.get(target.menuId) ?? `${ORIGIN}${target.path}?menuId=${target.menuId}`;
  await markStale(s); await navigateContentFrame(s, url);
  return waitForContentFrame(s, [target.path]);
}
// The home page in txnFrame lists every function page as a dispatcher link (with this session's ParamValue); it is gone once
// another page opens, so all links are read once right after login.
async function collectMenuHrefs(s) {
  const targets = Object.values(PAGES);
  const scan = async () => {
    const main = s.page.mainFrame();
    for (const f of [...s.page.frames().filter(f => f !== main), main]) {
      const left = targets.filter(t => !s.menuHrefs.has(t.menuId)); if (!left.length) break;
      const found = await f.evaluate(pageMenuHrefs, left.map(({ menuId, taskId }) => ({ menuId, taskId }))).catch(() => ({}));
      for (const [menuId, href] of Object.entries(rec(found))) if (str(href).startsWith(`${ORIGIN}/B2C/dispatcher?`)) s.menuHrefs.set(menuId, href);
    }
  };
  const end = Date.now() + s.homeWaitMs;
  while (Date.now() < end) {
    await scan();
    if (s.menuHrefs.size >= targets.length) return;
    const home = s.page.frames().find(f => pathOf(f.url()) === HOME_PATH);
    if (home && (await home.evaluate(pageReady).catch(() => false))) break;
    await delay(s.pollMs);
  }
  await scan();
}
const frameHtml = f => f.evaluate(pageHtml);

async function queryDepositTransactions(s, frame, value, range, preferConvenient) {
  await markStale(s);
  const r = rec(await frame.evaluate(pageApplyQuery, value, range.start, range.end, preferConvenient));
  if (!r.ok) throw new BankError(r.reason === 'validate_failed' ? `台北富邦交易明細查詢條件未通過網頁檢核${r.message ? `：${r.message}` : ''}。` : '台北富邦交易明細查詢表單格式已變更。', 'FUBON_FORMAT');
  return waitForContentFrame(s, [PAGES.depositTransactions.path]);
}
// One account's period: query, check the account and dates the page echoes, and split the period when the page may be cut
// off. budget counts the account's queries over all its periods; preferConvenient: try the bank's 「近3個月」 quick query.
async function queryAccountTransactions(s, initial, option, range, { budget, preferConvenient }) {
  let frame = initial, count = 0; const pages = [], pending = [{ ...range, full: preferConvenient }];
  while (pending.length) {
    const cur = pending.shift();
    if (exceedsFubonRangeLimit(cur)) { const h = splitFubonRange(cur); if (!h) throw formatError('交易明細期間'); pending.unshift(...h.map(x => ({ ...x, full: false }))); continue; }
    if (++budget.used > budget.max) throw new BankError('台北富邦交易明細筆數過多，分段查詢次數已達上限。', 'FUBON_TOO_MANY');
    frame = await queryDepositTransactions(s, frame, option.value, cur, cur.full);
    const html = await frameHtml(frame), parsed = parseFubonDepositTransactionsPage(html);
    if (parsed.selectedAccount !== option.value) throw new BankError('台北富邦交易明細回應的帳號與查詢不符。', 'FUBON_FORMAT');
    if (parsed.startDate !== cur.start || parsed.endDate !== cur.end) throw new BankError('台北富邦交易明細回應的查詢期間與要求不符。', 'FUBON_FORMAT');
    if (isFubonTransactionPageTruncated(parsed)) {
      const h = splitFubonRange(cur); if (!h) throw new BankError('台北富邦單日交易明細超過一頁，無法確認資料完整。', 'FUBON_TOO_MANY');
      pending.unshift(...h.map(x => ({ ...x, full: false }))); continue;
    }
    pages.push(html); count += parsed.rows.length + parsed.rejected.length;
  }
  return { frame, pages, count };
}
// One account's last three months, or with --full one three-month period after another going back a year.
async function queryAccountHistory(s, initial, option, now, who) {
  const slashed = d => d.replace(/-/g, '/');
  const ranges = s.full ? dateChunks({ months: FULL_MONTHS, stepMonths: MONTHS, now }).map(c => ({ start: slashed(c.startDay), end: slashed(c.endDay) })) : [fubonTransactionRange(now)];
  const budget = { used: 0, max: s.full ? FULL_MAX_QUERIES_PER_ACCOUNT : MAX_QUERIES_PER_ACCOUNT }, pages = [];
  let frame = initial;
  await walkBack(ranges, async (range, older) => {
    if (s.full) step(s.log, `查詢${who}：${range.start}～${range.end}`);
    const r = await queryAccountTransactions(s, frame, option, range, { budget, preferConvenient: !older });
    frame = r.frame; pages.push(...r.pages); return r.count;
  }, {
    // a session that ended, a closed window or a #deny lock is never just "an older period that failed"
    fatal: e => isFatal(s, e) || Boolean(assertStillLoggedIn(s.page)), // throws when the bank logged us out
    onStop: e => { frame = undefined; step(s.log, `${who}：停止往更舊查詢（${e instanceof BankError ? e.message : str(e?.name || 'Error')}）`); },
  });
  return { frame, pages };
}
async function openTransactionsFromOverview(s, account) {
  const overview = await openContentPage(s, PAGES.depositOverview);
  await markStale(s);
  const labels = account.currency === 'TWD' ? ['臺幣', '台幣', '新臺幣', '新台幣', 'TWD'] : [account.currency];
  const result = await overview.evaluate(pageClickOverviewLink, normalizeFubonAccountNo(account.accountNo), labels);
  if (result !== 'clicked') throw new BankError(`台北富邦存款總覽沒有可用的交易明細查詢連結（${str(result)}）。`, 'FUBON_FORMAT');
  return waitForContentFrame(s, [PAGES.depositOverview.path, PAGES.depositTransactions.path], { marker: 'transactionAccounts', requireMarker: true });
}
async function changeBillPeriod(s, frame, period) {
  await markStale(s);
  if (!(await frame.evaluate(pageChangePeriod, period))) throw formatError('信用卡帳單期別切換功能');
  return waitForContentFrame(s, [PAGES.cardBills.path]);
}

const BROWSER_GONE = /Target closed|Session closed|Connection closed|WebSocket is not open|browser has disconnected|Browser closed|frame was detached/i;
const isFatal = (s, e) => Boolean(e?.needUser || e?.fatal || s.browser?.connected === false || BROWSER_GONE.test(str(e?.message)));
async function fetchFubon(s, now) {
  const log = m => s.log?.(`台北富邦銀行：${m}`);
  // One failing part is logged and skipped; a session that ended, a closed window or a #deny lock stops the whole sync.
  const attempt = async (what, fn) => {
    try { assertStillLoggedIn(s.page); return await fn(); } catch (e) {
      if (isFatal(s, e)) throw e;
      log(`${what}讀取失敗，已略過（${e instanceof BankError ? e.message : str(e?.name || 'Error')}）`); return undefined;
    }
  };
  log('讀取存款總覽');
  const overview = await attempt('存款總覽', async () => { const f = await openContentPage(s, PAGES.depositOverview), html = await frameHtml(f); return { html, parsed: parseFubonDepositOverview(html) }; });
  const depositTransactions = [], twd = (overview?.parsed.accounts ?? []).filter(a => a.currency === 'TWD');
  if (twd.length) {
    log(`讀取臺幣交易明細（${twd.length} 戶）`);
    let frame; const who = a => `臺幣帳戶末四碼 ${a.accountNo.slice(-4)}`;
    const selection = await attempt('臺幣交易明細', async () => {
      frame = await openContentPage(s, PAGES.depositTransactions);
      const snap = rec(await frame.evaluate(pageTransactionAccounts));
      return matchAccounts(twd, parseFubonTransactionAccounts(snap.html, [...arr(snap.windowValues), ...arr(snap.liveOptionValues)]).filter(o => o.currency === 'TWD'));
    });
    for (const { account, option } of selection?.matched ?? []) {
      const pages = await attempt(`臺幣帳戶末四碼 ${account.accountNo.slice(-4)} 的交易明細`, async () => {
        frame ??= await openContentPage(s, PAGES.depositTransactions);
        try { const r = await queryAccountHistory(s, frame, option, now, who(account)); frame = r.frame; return r.pages; } catch (e) { frame = undefined; throw e; }
      });
      if (pages) depositTransactions.push({ accountNo: account.accountNo, currency: 'TWD', pages });
    }
    // Accounts the menu does not list: through the 「交易明細查詢」 link on their row of the deposit overview.
    for (const account of selection?.missing ?? []) {
      const pages = await attempt(`臺幣帳戶末四碼 ${account.accountNo.slice(-4)} 的交易明細`, async () => {
        const entry = await openTransactionsFromOverview(s, account), snap = rec(await entry.evaluate(pageTransactionAccounts));
        const m = matchAccounts([account], parseFubonTransactionAccounts(snap.html, [...arr(snap.windowValues), ...arr(snap.liveOptionValues)])).matched[0];
        if (!m) throw new BankError('台北富邦交易明細帳號選單沒有此帳戶。', 'FUBON_FORMAT');
        const r = await queryAccountHistory(s, entry, m.option, now, who(account)); frame = r.frame; return r.pages;
      });
      if (pages) depositTransactions.push({ accountNo: account.accountNo, currency: 'TWD', pages });
    }
  }
  log('讀取信用卡額度與繳款');
  const statusHtml = await attempt('信用卡額度與繳款', async () => frameHtml(await openContentPage(s, PAGES.cardStatus)));
  let noCard = false; if (statusHtml !== undefined) { try { noCard = parseFubonCardStatus(statusHtml).hasCreditCard === false; } catch { noCard = false; } }
  let card;
  if (noCard) { log('沒有信用卡，略過帳單與未出帳消費'); card = { hasCreditCard: false }; } else {
    log('讀取信用卡帳單');
    const billHtmls = []; let billFrame;
    for (const period of s.full ? FULL_BILL_PERIODS : BILL_PERIODS) {
      let mismatch = false;
      const html = await attempt(`信用卡第 ${period} 期帳單`, async () => {
        try {
          if (!billFrame) { billFrame = await openContentPage(s, PAGES.cardBills); if (period !== '1') billFrame = await changeBillPeriod(s, billFrame, period); } // a fresh bill page shows period 1
          else billFrame = await changeBillPeriod(s, billFrame, period);
          const h = await frameHtml(billFrame); if (fubonBillPeriodIndex(h) !== period) { mismatch = true; throw new BankError('台北富邦信用卡帳單期別切換結果不符。', 'FUBON_FORMAT'); }
          return h;
        } catch (e) { billFrame = undefined; throw e; }
      });
      // --full stops at the first period the bank does not have; periods older than a normal sync reads also stop on failure
      const older = Number(period) > BILL_PERIODS.length;
      if (html === undefined) { if (s.full && (mismatch || older)) break; continue; }
      if (s.full) {
        let bill; try { bill = parseFubonBill(html); } catch (e) { if (older) { log(`停止讀取更舊的信用卡帳單（${e.message}）`); break; } billHtmls.push(html); continue; }
        if (!bill) break;
      }
      billHtmls.push(html);
    }
    log('讀取信用卡未出帳消費');
    const unbilledHtml = await attempt('信用卡未出帳消費', async () => frameHtml(await openContentPage(s, PAGES.cardUnbilled)));
    card = { hasCreditCard: true, statusHtml, billHtmls, unbilledHtml };
  }
  if (!overview && statusHtml === undefined && !(card.billHtmls?.length) && card.unbilledHtml === undefined) throw new BankError('台北富邦銀行沒有讀到任何存款或信用卡資料，可能是網銀改版，請稍後再試。', 'FUBON_EMPTY');
  return { depositOverviewHtml: overview?.html, depositTransactions, card };
}

// Best-effort logout before the window closes: never changes the sync's own result or error.
async function logoutFubon(page, { timeoutMs, waitMs }) {
  const onDialog = d => { Promise.resolve().then(() => d.accept()).catch(() => undefined); };
  page.on?.('dialog', onDialog);
  try {
    await Promise.race([(async () => {
      const context = findContextFrame(page);
      const method = context ? await context.evaluate(pageLogout, CONTEXT_FRAME_PATH).catch(() => 'unavailable') : 'unavailable';
      if (method === 'unavailable') await page.goto(`${ORIGIN}${CONTEXT_FRAME_PATH}?logout=true`, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => undefined);
      else await delay(waitMs); // let the bank's logout request finish
    })(), delay(timeoutMs)]);
  } catch { /* best effort */ } finally { page.off?.('dialog', onDialog); }
}

const step = (log, s) => log?.(`台北富邦銀行：${s}`);
function requireCredentials(cfg) {
  if (!hasText(cfg?.userId) || !hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('請先執行 node cli.mjs add fubon 儲存台北富邦身分證字號、使用者代號與使用者密碼。', 'FUBON_SETUP');
}

// onRaw(raw): called with the bank's own pages before parsing (for output/raw-fubon.json); never gets the login, ID or cookies.
// launch and the timings are for tests; the default opens a visible Edge window with a throw-away profile.
export function createFubon({ log, onRaw, launch = launchBankBrowser, loginTimeoutMs = LOGIN_WAIT_MS, loginPollMs = 1200, pollMs = 300, pageTimeoutMs = 30000, markerGraceMs = 10000, homeWaitMs = 8000, logoutTimeoutMs = 10000, logoutWaitMs = 1500, full = false, autoLogin } = {}) {
  return {
    id: 'fubon', name: '台北富邦銀行', manual: true,
    async sync(cfg, now = new Date()) {
      requireCredentials(cfg);
      const { browser, page, close } = await launch('fubon', { headless: false, viewport: VIEWPORT });
      let loggedIn = false, raw;
      try {
        step(log, '開啟網路銀行'); await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForSelector?.('#login_div', { timeout: LOGIN_FORM_MS }).catch(() => undefined);
        await page.evaluate(pageRevealLogin, 'CMF06').catch(() => false);
        await page.waitForFunction?.(pageLoginReady, { timeout: LOGIN_FORM_MS }, LOGIN_INPUTS, CODE_INPUT).catch(() => undefined);
        const filled = await page.evaluate(pageFillLogin, { userId: cfg.userId.trim().toUpperCase(), account: cfg.account, password: cfg.password }, LOGIN_INPUTS, CODE_INPUT).catch(() => false);
        if (filled !== true) step(log, '找不到完整的登入欄位，請在視窗中自行輸入身分證字號、使用者代號與使用者密碼');
        log?.('台北富邦銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（若有雙重驗證或重複登入提示也請在視窗中完成，等待最多 3 分鐘）…');
        await (autoLogin ? autoLogin({ page, check: () => readFubonLoggedIn(page), filled: filled === true }) : waitForManualLogin(browser, () => readFubonLoggedIn(page), { timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '台北富邦銀行' }));
        loggedIn = true;
        step(log, '登入成功，讀取存款與信用卡（請不要關閉視窗）');
        const s = { page, browser, log, full, menuHrefs: new Map(), pollMs, pageTimeoutMs, markerGraceMs, homeWaitMs };
        await collectMenuHrefs(s);
        step(log, `選單就緒（找到 ${s.menuHrefs.size} 個功能連結）`);
        raw = maskIdentity(await fetchFubon(s, now), [cfg.userId]); // bank pages only: no ID, password or cookies
      } catch (e) {
        if (e?.needUser || e instanceof BankError) throw e;
        if (browser?.connected === false) throw new NeedUserError('已取消台北富邦銀行登入。', 'LOGIN_CANCELLED');
        throw new BankError(`台北富邦網銀頁面和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`);
      } finally {
        if (loggedIn && browser?.connected !== false) { step(log, '登出並關閉視窗'); await logoutFubon(page, { timeoutMs: logoutTimeoutMs, waitMs: logoutWaitMs }).catch(() => undefined); }
        await close();
      }
      await onRaw?.(raw);
      return parseFubon(raw, now, { full });
    },
  };
}
