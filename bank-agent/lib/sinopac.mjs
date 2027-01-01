// 帳小簿銀行同步 — 永豐銀行 (SinoPac) connector, semi-automatic: opens the mobile web bank in a visible Edge window on this
// computer, fills in the ID, user code and password, and then the USER types the picture verification code and presses the
// login button by hand. This file never reads, solves, fills in or submits the verification code. Once the bank confirms the
// login, the window is closed and the session cookies are used with Node's own fetch to read deposits and credit cards
// through the mobile bank's JSON APIs.
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, © 2026 Kuan-Yin Chen, Zih-Jian Lin):
// apps/worker/src/sources/sinopac/{connector,protocol,deposit-protocol,authorizations,matching}.ts. Changes: local
// puppeteer-core + a visible Edge window with a manual login instead of Cloudflare Browser Run (the automatic
// verification-code path was left out on purpose), no stored cookies, no loans, no zod or node-forge, output in 帳小簿's feed
// shape. See bank-agent/LICENSE-ALLSET.txt.
import { randomUUID } from 'node:crypto';
import { assertLoginPageAvailable, launchBankBrowser, openLoginPage, waitForManualLogin } from './browser.mjs';
import { addDays, arr, BankError, dateChunks, hasText, hhmm, isoDate, isRecord, NeedUserError, rec, shiftMonths, str, taipeiDate, taipeiNow, uniqueId, walkBack, TEXT_TAIL } from './util.mjs';

export const MOBILE_HOST = 'https://m.sinopac.com';
export const LOGIN_URL = `${MOBILE_HOST}/m/member/login/m_login.aspx`;
export const MONTHS = 3;
export const API = {
  depositAccounts: '/ws/bank/bankbal/ws_bankbal.ashx', depositTx: '/ws/bank/transdetail/ws_transdetailMerge.ashx',
  cardSummary: '/ws/card/cardqry/ws_cardsum.ashx', cardBills: '/ws/card/cardqry/ws_cardbilling_sp.ashx',
  cardSso: '/m/SinoCard/api/security/sso', cardAuth: '/m/SinoCard/api/security/auth', cardLatest: '/m/SinoCard/api/Accounting/LatestTx',
  cardOutstanding: '/m/SinoCard/api/Accounting/OutstandingDetail', cardAccounting: '/m/SinoCard/api/accounting/accountinginfo',
};
const LABELS = {
  [API.depositAccounts]: '存款總覽', [API.depositTx]: '存款交易', [API.cardSummary]: '信用卡總覽', [API.cardBills]: '信用卡帳單',
  [API.cardSso]: '信用卡單一登入', [API.cardAuth]: '信用卡授權', [API.cardLatest]: '最新消費', [API.cardOutstanding]: '已請款消費明細', [API.cardAccounting]: '帳務資訊',
};
export const ANDROID_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A.231105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const VIEWPORT = { width: 430, height: 860, isMobile: true };
const LOGIN_WAIT_MS = 180000, REQUEST_TIMEOUT = 20000, PAGE_READY_MS = 8000;
// A busy answer is retried this many times, waiting longer each time.
const BUSY_RETRIES = 2, RETRY_DELAY_MS = 1500, POST_LOGIN_WAIT_MS = 800;
const delay = ms => new Promise(r => setTimeout(r, ms));
// --full: how far back deposits and statements are asked for; this many empty periods in a row mean there is nothing older.
// The bank refuses deposit queries starting more than one year back.
const FULL_MONTHS = 12, FULL_BILL_MONTHS = 12, EMPTY_PERIODS = 2;
const USER_ID_SELECTOR = 'input[placeholder="ID"], input[placeholder*="身分證"]';

const FORMAT = what => new BankError(`永豐銀行${what}格式已變更，暫時無法同步。`, 'SINOPAC_FORMAT');
const SESSION_EXPIRED = () => new NeedUserError('永豐銀行登入狀態已失效，請重新執行 node cli.mjs sync sinopac。', 'SINOPAC_SESSION');
const apiError = (message, transient = false) => Object.assign(new BankError(message, transient ? 'SINOPAC_BUSY' : 'SINOPAC_API'), { transient });

// ---- text, numbers, dates ----
const plain = v => str(v).replace(/<br\s*\/?\s*>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
// Bank text without HTML, ID numbers or long account/card numbers (only the last four digits stay).
export const sinopacText = (v, keep = 4) => plain(v).replace(/[A-Z][12]\d{8}/gi, '[身分證已遮罩]').replace(/\d(?:[ -]?\d){7,}/g, m => `****${m.replace(/\D/g, '').slice(-keep)}`);
// Strict deposit amounts: "1,234", -56.7.
function money(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : undefined; const t = plain(v).replace(/,/g, ''); return /^[+-]?\d+(?:\.\d+)?$/.test(t) ? Number(t) : undefined; }
// Card amounts as printed: "NT$1,234", "(50)", "-50 元". Percentages are not amounts.
export function parseAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  const t = str(v); if (!t || /%/.test(t)) return undefined;
  const n = t.replace(/新臺幣|臺幣|台幣|人民幣|美元|日圓|日幣|港幣|歐元|NT\$|US\$|HK\$|TWD|NTD|USD|JPY|EUR|CNY|RMB|HKD|元/gi, '').replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(n)) return undefined;
  const x = Number(n); return Number.isFinite(x) ? x : undefined;
}
function dateParts(y, m, d) { return isoDate(`${y < 1911 ? y + 1911 : y}-${m}-${d}`); }
// A date anywhere in the text: "2026/11/27", "115年11月27日" (ROC), "20261127", "1151127".
export function parseDate(v) {
  const t = str(v).trim(); if (!t) return undefined;
  const s = t.match(/(\d{3,4})\s*(?:年|[/-])\s*(\d{1,2})\s*(?:月|[/-])\s*(\d{1,2})/); if (s) return dateParts(Number(s[1]), Number(s[2]), Number(s[3]));
  const c = t.match(/(?:^|\D)(20\d{6}|1\d{6})(?:\D|$)/); if (!c) return undefined;
  const yl = c[1].length === 7 ? 3 : 4; return dateParts(Number(c[1].slice(0, yl)), Number(c[1].slice(yl, yl + 2)), Number(c[1].slice(yl + 2, yl + 4)));
}
function periodOf(y, m) { const yy = y < 1911 ? y + 1911 : y; return m >= 1 && m <= 12 && yy >= 2000 && yy <= 2200 ? `${yy}-${String(m).padStart(2, '0')}` : undefined; }
function parsePeriod(v) {
  const t = str(v).trim(); if (!t) return undefined;
  const s = t.match(/(\d{2,4})\s*(?:年|[/-])\s*(\d{1,2})(?:\s*月)?/); if (s) return periodOf(Number(s[1]), Number(s[2]));
  const c = t.match(/(?:^|\D)(20\d{2}|1\d{2})(0[1-9]|1[0-2])(?:\D|$)/); if (c) return periodOf(Number(c[1]), Number(c[2]));
  return parseDate(t)?.slice(0, 7);
}
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
function hashString(value) { let h = 0x811c9dc5; for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, '0'); }

// The query window: the same day three months ago (clamped to the month's end) through today, Taipei time.
export function sinopacRange(now = new Date()) {
  const end = taipeiNow(now), endDay = end.toISOString().slice(0, 10);
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - MONTHS, 1));
  start.setUTCDate(Math.min(end.getUTCDate(), new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()));
  return { startDay: start.toISOString().slice(0, 10), endDay };
}

// "TWD", "000", "840", "美元" → ISO code (unknown → TWD, like the bank's own pages).
export function normalizeSinopacCurrency(value) {
  const raw = str(value), c = raw.trim().toUpperCase();
  if (!c || c === '000' || c === 'NTD' || /新臺幣|台幣|臺幣/.test(raw)) return 'TWD';
  if (c === '840' || /美元/.test(raw)) return 'USD';
  if (c === '978' || /歐元/.test(raw)) return 'EUR';
  if (c === '392' || /日圓|日幣/.test(raw)) return 'JPY';
  if (c === 'RMB' || /人民幣/.test(raw)) return 'CNY';
  return /^(TWD|USD|JPY|EUR|CNY|HKD|AUD|GBP|CAD|CHF|SGD|NZD|ZAR|SEK|THB)$/.test(c) ? c : 'TWD';
}

export const isNoCreditCardMessage = v => /(?:無|未持有|尚未持有|沒有|查無)(?:任何)?(?:有效)?(?:之)?(?:本行)?信用卡|非(?:本行)?(?:信用卡)?持卡人|無有效卡|查無卡片/.test(plain(v));

// ---- JSON helpers (the bank mixes plain records, label/value pairs and HeadInfo/SubInfo tables) ----
function flatten(value) { const out = []; const visit = v => { if (Array.isArray(v)) return v.forEach(visit); if (!isRecord(v)) return; out.push(v); Object.values(v).forEach(visit); }; visit(value); return out; }
const primitives = r => Object.values(r).filter(v => v != null && typeof v !== 'object').map(v => str(v).trim()).filter(Boolean);
const normLabel = v => str(v).replace(/[\s_／/：:()（）]/g, '').toLowerCase();
function pairs(r) {
  const out = [], paired = new Set();
  const suffixes = Object.keys(r).map(k => k.match(/^DataText(\d*)$/)?.[1]).filter(s => s != null).sort((a, b) => Number(a || 0) - Number(b || 0));
  for (const s of suffixes) { const label = str(r[`DataText${s}`]).trim(), value = str(r[`DataValue${s}`]).trim(); if (label && value) { out.push({ label, value }); paired.add(`DataText${s}`); paired.add(`DataValue${s}`); } }
  for (const [k, v] of Object.entries(r)) { if (paired.has(k) || v == null || typeof v === 'object') continue; const t = str(v).trim(); if (t) out.push({ label: k, value: t }); }
  return out;
}
const isPair = v => isRecord(v) && typeof v.DataText === 'string' && v.DataValue != null && typeof v.DataValue !== 'object';
function tableRecords(c) {
  if (!Array.isArray(c.HeadInfo) || !Array.isArray(c.SubInfo)) return [];
  const heads = c.HeadInfo.filter(isRecord).map(h => ({ key: str(h.FieldKey).trim(), label: str(h.HeadText).trim() })).filter(h => h.key && h.label);
  if (!heads.length) return [];
  return c.SubInfo.filter(isRecord).map(row => {
    const r = {}, used = new Set(); let i = 1;
    for (const h of heads) { const v = row[h.key]; if (v == null || typeof v === 'object') continue; r[`DataText${i}`] = h.label; r[`DataValue${i}`] = v; used.add(h.key); i++; }
    for (const [k, v] of Object.entries(row)) { if (used.has(k) || v == null || typeof v === 'object') continue; r[`DataText${i}`] = k; r[`DataValue${i}`] = v; i++; }
    return r;
  });
}
function logicalRecords(value) {
  const out = [];
  const visit = v => {
    if (Array.isArray(v)) { if (v.length && v.every(isPair)) { out.push(Object.fromEntries(v.flatMap((p, i) => [[`DataText${i + 1}`, p.DataText], [`DataValue${i + 1}`, p.DataValue]]))); return; } v.forEach(visit); return; }
    if (!isRecord(v)) return;
    const table = tableRecords(v); out.push(...table);
    if (Object.keys(v).some(k => /^Data(?:Text|Value)\d*$/.test(k))) out.push(v);
    for (const [k, n] of Object.entries(v)) { if (k === 'HeadInfo' || (k === 'SubInfo' && table.length)) continue; visit(n); }
  };
  visit(value); return out;
}
function recordValue(r, re, parse, fallback) {
  for (const p of pairs(r)) { if (!re.test(normLabel(p.label))) continue; const x = parse(p.value); if (x != null) return x; }
  return fallback ? fallback(r) : undefined;
}
const labeled = (records, re, parse) => { for (const r of records) { const x = recordValue(r, re, parse); if (x != null) return x; } return undefined; };
const amountFallback = r => primitives(r).filter(v => !parseDate(v) && !parsePeriod(v) && !/\d{12,19}/.test(v)).map(parseAmount).filter(x => x != null).at(-1);
const dateFallback = r => primitives(r).map(parseDate).find(Boolean);
const periodFallback = r => primitives(r).map(parsePeriod).find(Boolean);
function recordCurrency(r) {
  for (const p of pairs(r)) if (/幣別|currency|curr/i.test(normLabel(p.label))) return normalizeSinopacCurrency(p.value);
  return normalizeSinopacCurrency(primitives(r).find(v => /^(000|840|978|392|TWD|NTD|USD|JPY|EUR|CNY|RMB|HKD)$/i.test(v)));
}

// ---- bank API responses ----
const labelOf = p => LABELS[str(p).split('?')[0]] || str(p);
const isLoginPage = t => /m_login|尚未登入|登入\/Login/i.test(t);
const isHtml = (t, type) => str(type).toLowerCase().includes('text/html') || /^\s*<!doctype\s+html\b/i.test(t) || /^\s*<html\b/i.test(t);
function readJson(apiPath, r) {
  const name = labelOf(apiPath), text = str(r.text);
  if (r.timedOut) throw apiError(`永豐銀行 ${name} API 請求逾時。`, true);
  if (r.status === 0) throw apiError(`永豐銀行 ${name} API 網路請求失敗。`, true);
  if (!r.ok) throw apiError(`永豐銀行 ${name} API 回應 HTTP ${r.status}。`, r.status >= 500);
  if (isLoginPage(text)) throw SESSION_EXPIRED();
  if (isHtml(text, r.contentType)) throw apiError(`永豐銀行 ${name} API 回應不是 JSON。`);
  try { return JSON.parse(text); } catch { throw FORMAT(` ${name} API 回應`); }
}
// The deposit list says 查無資料 (FAIL) when an account has no transactions in the period.
export function isSinopacDepositEmpty(p) {
  return Array.isArray(p) && p.length === 1 && isRecord(p[0]) && p[0].Header === 'FAIL' && p[0].Message === '查無資料' && Array.isArray(p[0].SubInfo) && p[0].SubInfo.length === 0;
}
// Form APIs under /ws/: [{ Header: 'SUCCESS' | 'FAIL' | 'TIMEOUT', Message, SubInfo }]. Returns the payload, or undefined when
// a credit-card API says the user holds no credit card.
export function readSinopacResponse(apiPath, r) {
  const p = readJson(apiPath, r), name = labelOf(apiPath), card = apiPath.startsWith('/ws/card/');
  if (apiPath === API.depositTx && isSinopacDepositEmpty(p)) return p;
  const env = flatten(p).find(x => typeof x.Header === 'string'); if (!env) throw FORMAT(` ${name} API 回應`);
  const header = str(env.Header).toUpperCase(), message = sinopacText(env.Message) || '銀行未提供錯誤訊息';
  if (header === 'TIMEOUT' || /尚未登入|登入逾時|session/i.test(message)) throw SESSION_EXPIRED();
  if (card && flatten(p).some(x => isNoCreditCardMessage(x.Message))) return undefined;
  if (card && message === '查無消費紀錄') return p;
  if (header !== 'SUCCESS') throw apiError(`永豐銀行 ${name} API 回傳錯誤：${message.slice(0, 120)}。`, /系統忙[碌線]|稍後再試/.test(message));
  return p;
}
// SinoCard JSON APIs: { ResultCode: '00', ResultMessage, Result }. undefined: LatestTx says the user holds no credit card.
export function readSinoCardResponse(apiPath, r) {
  const p = readJson(apiPath, r), name = labelOf(apiPath); if (!isRecord(p)) throw FORMAT(` ${name} API 回應`);
  if (apiPath === API.cardLatest && isNoCreditCardMessage(p.ResultMessage)) return undefined;
  if (str(p.ResultCode) === '00') return p;
  const message = sinopacText(p.ResultMessage) || sinopacText(p.Error) || '銀行未提供錯誤訊息';
  if (/尚未登入|登入|逾時|session|授權|驗證/i.test(message) || apiPath === API.cardSso || apiPath === API.cardAuth) throw SESSION_EXPIRED();
  throw apiError(`永豐銀行 ${name} API 回傳錯誤：${message.slice(0, 120)}。`);
}

// ---- cookies ----
// The browser's cookies (page.cookies()) → "a=1; b=2" for *.sinopac.com, skipping expired ones.
export function sinopacCookieHeader(cookies, nowMs = Date.now()) {
  return arr(cookies).filter(isRecord).filter(c => {
    const d = str(c.domain).replace(/^\./, '').toLowerCase(); if (d && d !== 'sinopac.com' && !d.endsWith('.sinopac.com')) return false;
    const exp = typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : undefined; return exp == null || exp <= 0 || exp > nowMs / 1000;
  }).map(c => (str(c.name) && str(c.value) ? `${str(c.name)}=${str(c.value)}` : '')).filter(Boolean).join('; ');
}
function cookieMap(header) { return new Map(header.split(';').flatMap(part => { const i = part.indexOf('='); if (i <= 0) return []; const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim(); return k && v ? [[k, v]] : []; })); }
function storeSetCookies(map, headers) {
  const list = typeof headers?.getSetCookie === 'function' ? headers.getSetCookie() : str(headers?.get?.('set-cookie')).split(/,(?=\s*[^;,=]+=[^;,]+)/g).map(s => s.trim()).filter(Boolean);
  for (const v of list) { const [pair] = v.split(';'), i = pair.indexOf('='); if (i <= 0) continue; const k = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim(); if (val) map.set(k, val); else map.delete(k); }
}

// ---- the logged-in session, used with Node's fetch (the Edge window is already closed) ----
export class SinopacClient {
  constructor(cookieHeader, userId, fetchImpl = fetch, { retryDelayMs = RETRY_DELAY_MS, log } = {}) { this.cookie = cookieHeader; this.cardCookies = cookieMap(cookieHeader); this.userId = userId; this.customerId = userId; this.fetch = fetchImpl; this.retryDelayMs = retryDelayMs; this.log = log; }
  async send(apiPath, init) {
    let res; try { res = await this.fetch.call(globalThis, `${MOBILE_HOST}${apiPath}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT) }); } catch (e) {
      return { ok: false, status: 0, timedOut: e?.name === 'TimeoutError' || e?.name === 'AbortError' };
    }
    return { res, ok: res.ok, status: res.status, contentType: res.headers?.get?.('content-type') ?? '', text: await res.text() };
  }
  // Read-only queries: a busy or unreachable bank (e.transient) is asked again.
  async post(apiPath, body = '') {
    for (let attempt = 0; ; attempt++) {
      const r = await this.send(apiPath, { method: 'POST', body, headers: { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Cookie: this.cookie, Referer: `${MOBILE_HOST}/m/m_home.aspx`, 'User-Agent': ANDROID_USER_AGENT, 'X-Requested-With': 'XMLHttpRequest' } });
      try { return readSinopacResponse(apiPath, r); } catch (e) {
        if (e?.transient !== true || attempt >= BUSY_RETRIES) throw e;
        step(this.log, `${labelOf(apiPath)} 暫時忙線，稍後重試…`);
        await delay(this.retryDelayMs * (attempt + 1));
      }
    }
  }
  async postSinoCard(apiPath, content, userId = this.customerId) {
    const r = await this.send(apiPath, { method: 'POST', headers: { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/json', Cookie: [...this.cardCookies].map(([k, v]) => `${k}=${v}`).join('; '), Referer: `${MOBILE_HOST}/m/SinoCard/Account/UnbilledTxInquiry`, 'User-Agent': ANDROID_USER_AGENT },
      body: JSON.stringify({ Content: content, Header: { ApplicationName: 'MWEB', UserID: userId, ClientRefNo: randomUUID().replaceAll('-', ''), ClientTimestamp: new Date().toISOString() } }) });
    if (r.res) storeSetCookies(this.cardCookies, r.res.headers);
    return readSinoCardResponse(apiPath, r);
  }
}

// ---- deposits ----
function depositEnvelope(p, what) { if (!Array.isArray(p) || p.length !== 1 || !isRecord(p[0]) || typeof p[0].Header !== 'string' || !Array.isArray(p[0].SubInfo)) throw FORMAT(what); return p[0]; }
function depositAccountsOf(p) {
  const env = depositEnvelope(p, '存款帳戶清單'); if (env.Header !== 'SUCCESS') throw FORMAT('存款帳戶清單');
  return env.SubInfo.map(a => { if (!isRecord(a) || !hasText(a.AcctValue) || !/^[A-Z]{3}$/.test(str(a.Curr)) || !/^\d{8,}$/.test(str(a.AcctValue).replace(/[ -]/g, ''))) throw FORMAT('存款帳戶'); return a; });
}
// The bank's RecordCount is the last row index; a list that ends early must be fetched in smaller periods.
function depositComplete(p) {
  if (isSinopacDepositEmpty(p)) return true;
  const env = depositEnvelope(p, '存款交易'), last = Number(env.RecordCount);
  if (env.RecordCount == null || str(env.RecordCount).trim() === '' || !Number.isInteger(last)) return true;
  return env.SubInfo.length ? last === env.SubInfo.length - 1 : last <= 0;
}
// --full periods, none starting before the oldest day the bank accepts: the day after the same day a year ago.
function fullDepositPeriods(now) {
  const minStart = addDays(shiftMonths(taipeiDate(now), -FULL_MONTHS), 1);
  return dateChunks({ months: FULL_MONTHS, stepMonths: MONTHS, now })
    .map(({ startDay, endDay }) => ({ startDay: startDay < minStart ? minStart : startDay, endDay }))
    .filter(({ startDay, endDay }) => startDay <= endDay);
}
async function fetchDeposits(client, now, { full, log }) {
  // newest first: one three-month period, or with --full one after another going back
  const periods = full ? fullDepositPeriods(now) : [sinopacRange(now)], compact = d => d.replace(/-/g, '');
  const accounts = await client.post(API.depositAccounts, ''), transactions = [];
  const rows = async (a, from, to, depth = 0) => {
    const p = await client.post(API.depositTx, new URLSearchParams({ AcctValue: a.AcctValue, Curr: a.Curr, QueryType: '3', StartDate: compact(from), EndDate: compact(to) }).toString());
    if (depositComplete(p) || from === to || depth >= 8) return [p];
    const mid = new Date(Math.floor((Date.parse(from) + Date.parse(to)) / 2 / 864e5) * 864e5), next = new Date(mid.getTime() + 864e5);
    return [...await rows(a, from, mid.toISOString().slice(0, 10), depth + 1), ...await rows(a, next.toISOString().slice(0, 10), to, depth + 1)];
  };
  for (const a of depositAccountsOf(accounts)) {
    const responses = [], who = `存款末四碼 ${digitsOf(a.AcctValue).slice(-4)}（${a.Curr}）`;
    await walkBack(periods, async ({ startDay, endDay }, older) => {
      if (full) step(log, `查詢${who}：${startDay}～${endDay}`);
      const got = await rows(a, startDay, endDay), listed = got.filter(p => !isSinopacDepositEmpty(p));
      if (older) for (const p of listed) if (depositEnvelope(p, '存款交易').Header !== 'SUCCESS') throw FORMAT('存款交易');
      responses.push(...got); return listed.reduce((n, p) => n + arr(p?.[0]?.SubInfo).length, 0);
    }, { fatal: e => e?.needUser, emptyLimit: EMPTY_PERIODS, onStop: e => step(log, `${who}：停止往更舊查詢（${e.message}）`) });
    transactions.push({ AcctValue: a.AcctValue, Curr: a.Curr, responses });
  }
  return { accounts, transactions };
}

// ---- credit cards ----
function advertisedBillMonths(p) { for (const r of flatten(p)) { const m = [r.Last1Mon, r.Last2Mon, r.Last3Mon].map(str).filter(v => /^\d{6}$/.test(v)); if (m.length) return m; } return []; }
// --full: asks month by month, backwards from the newest statement, for those the bank does not advertise.
async function fetchOlderBills(client, first, bills, log) {
  const advertised = advertisedBillMonths(first), newest = advertised[0] ?? parseBills([first])[0]?.period.replace('-', '');
  if (!newest) return;
  const read = new Set(advertised.length ? advertised.slice(0, MONTHS) : [newest]), y = Number(newest.slice(0, 4)), m = Number(newest.slice(4));
  let empty = 0;
  for (let back = 1; back < FULL_BILL_MONTHS; back++) {
    const month = new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 7).replace('-', ''); if (read.has(month)) continue;
    step(log, `查詢信用卡 ${month} 帳單`);
    let b;
    try { b = await client.post(`${API.cardBills}?TxDate=${month}&TxType=01`, ''); } catch (e) { if (e?.needUser) throw e; step(log, `停止讀取更舊的信用卡帳單（${e.message}）`); return; }
    if (b === undefined) return;
    bills.push(b);
    empty = parseBills([b]).length ? 0 : empty + 1; if (empty >= EMPTY_PERIODS) return;
  }
}
async function fetchCreditCard(client, { full, log }) {
  const summary = await client.post(API.cardSummary, ''); if (summary === undefined) return { hasValidCard: false };
  const first = await client.post(`${API.cardBills}?TxDate=default&TxType=01`, ''); if (first === undefined) return { hasValidCard: false, summary };
  const bills = [first];
  for (const m of advertisedBillMonths(first).slice(1, MONTHS)) { const b = await client.post(`${API.cardBills}?TxDate=${m}&TxType=01`, ''); if (b !== undefined) bills.push(b); }
  if (full) await fetchOlderBills(client, first, bills, log);
  // SinoCard sign-on: the answers carry the customer id, so they are not kept in the raw output.
  const sso = await client.postSinoCard(API.cardSso, {});
  const id = str(rec(rec(sso).Result).ID); if (id) client.customerId = id;
  await client.postSinoCard(API.cardAuth, {});
  const latest = await client.postSinoCard(API.cardLatest, { ID: client.customerId }); if (latest === undefined) return { hasValidCard: false, summary, bills };
  const outstanding = await client.postSinoCard(API.cardOutstanding, { IsExcludePaidUp: false, ID: client.customerId, DateYYYYMMDD: '' });
  const accountingInfo = await client.postSinoCard(API.cardAccounting, { ID: client.customerId });
  return { hasValidCard: true, summary, bills, latest, outstanding, accountingInfo };
}
// Takes ID numbers (and the SinoCard customer id) out of everything kept as raw output.
function maskIdentity(value, ids) {
  const secret = ids.filter(hasText).map(s => s.trim().toUpperCase());
  const walk = v => {
    if (typeof v === 'string') return secret.includes(v.trim().toUpperCase()) ? '[身分證已遮罩]' : v.replace(/(?<![A-Z0-9])[A-Z][12]\d{8}(?![0-9])/gi, '[身分證已遮罩]');
    if (Array.isArray(v)) return v.map(walk);
    return isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  };
  return walk(value);
}

// ---- parsing ----
export function parseSinopac(raw, now = new Date(), { full = false } = {}) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], cutoff = full ? '' : sinopacRange(now).startDay;
  if (isRecord(p.deposits)) parseDeposits(p.deposits, used, accounts, tx, cutoff);
  if (isRecord(p.creditCard)) parseCard(p.creditCard, used, accounts, tx, cutoff, full);
  return { accounts, tx };
}

const digitsOf = v => str(v).replace(/[ -]/g, '');
function accountName(text, cur, l4) {
  const t = sinopacText(text).replace(/\*{2,}\d{4}/g, '').replace(/\s+/g, ' ').trim(), base = t ? (t.startsWith('永豐') ? t : `永豐${t}`) : cur === 'TWD' ? '永豐臺幣存款' : '永豐外幣存款';
  return `${base}${cur === 'TWD' ? '' : `（${cur}）`} 末四碼 ${l4}`;
}
function parseDeposits(d, used, accounts, tx, cutoff) {
  const occ = new Map();
  for (const a of depositAccountsOf(d.accounts)) {
    const ident = digitsOf(a.AcctValue), l4 = ident.slice(-4), cur = str(a.Curr), balance = money(a.AvailBalInt); if (balance == null) throw FORMAT('存款餘額');
    const id = uniqueId(used, cur === 'TWD' ? `sinopac:dep:${l4}` : `sinopac:dep:${l4}:${cur}`);
    accounts.push({ id, name: accountName(a.AcctText, cur, l4), type: 'bank', currency: cur, balance });
    const entry = arr(d.transactions).find(e => isRecord(e) && digitsOf(e.AcctValue) === ident && str(e.Curr) === cur);
    for (const payload of arr(entry?.responses)) {
      if (isSinopacDepositEmpty(payload)) continue;
      const env = depositEnvelope(payload, '存款交易'); if (env.Header !== 'SUCCESS') throw FORMAT('存款交易');
      for (const r of env.SubInfo.filter(isRecord)) {
        const when = plain(r.DataText1), date = isoDate(when), amount = money(r.DataText4);
        if (!date || date < cutoff || amount == null || amount === 0) continue;
        const time = hhmm(when), desc = sinopacText(r.DataText3, TEXT_TAIL) || sinopacText(r.DataText8, TEXT_TAIL) || (amount < 0 ? '永豐存款支出' : '永豐存款存入'), memo = sinopacText(r.DataText8, TEXT_TAIL);
        const base = ['sinopac-dep', ident, cur, date, amount, str(money(r.DataText5)), plain(r.DataText6)].join(':'), o = (occ.get(base) ?? 0) + 1; occ.set(base, o);
        const t = { key: `${base}:${o}`, acct: id, date, time, amount, currency: cur, desc }; if (memo && memo !== desc) t.party = memo;
        tx.push(t);
      }
    }
  }
}

function parseSummary(payload) {
  const records = flatten(payload), abs = v => { const x = parseAmount(v); return x == null ? undefined : Math.abs(x); };
  return {
    statementAmount: labeled(records, /本期應繳(?:金額)?|本期帳單(?:金額)?|帳單總額|statementamount/i, parseAmount),
    minimumPayment: labeled(records, /最低應繳(?:金額)?|最低繳款(?:金額)?|minimumpayment/i, abs),
    recentPaymentAmount: labeled(records, /最近繳款金額|recentpaymentamount/i, abs),
    recentPaymentDate: labeled(records, /最近繳款日期|recentpaymentdate/i, parseDate),
    due: labeled(records, /繳款截止日|繳費截止日|繳款期限|paymentdue/i, parseDate),
    closing: labeled(records, /帳單截止日|結帳日|結帳日期|statement(?:closing|date)/i, parseDate),
    noPaymentNeeded: /無需繳(?:費|款)|本期無應繳|免繳/.test(records.flatMap(primitives).join(' ')),
    cardLast4: labeled(records, /卡號|card(?:no|number)/i, v => str(v).match(/(\d{4})\D*$/)?.[1]),
  };
}
function parseBills(payloads, full = false) {
  const out = new Map();
  for (const r of logicalRecords(payloads)) {
    const period = recordValue(r, /帳單年月|帳單月份|帳單期|billing|bill(?:month|period|date)|statement(?:month|period)/i, parsePeriod, periodFallback);
    const amount = recordValue(r, /本期應繳(?:金額)?|帳單金額|帳單總額|應繳金額|statementamount|billamount/i, parseAmount, amountFallback);
    if (!period || amount == null) continue;
    const currency = recordCurrency(r), status = recordValue(r, /繳款狀態|付款狀態|paymentstatus/i, v => v), min = recordValue(r, /最低應繳|最低繳款|minimumpayment/i, parseAmount);
    const k = `${period}:${currency}`; if (out.has(k)) continue; // the same statement fetched twice is one bill
    out.set(k, { period, currency, amount, min: min == null ? undefined : Math.abs(min), due: recordValue(r, /繳款截止|繳費截止|到期日|paymentdue/i, parseDate), closing: recordValue(r, /結帳日|帳單截止|statement(?:closing|date)|billdate/i, parseDate),
      paid: status == null ? undefined : /已繳|繳清|無需繳|免繳/.test(status) ? true : /未繳|待繳/.test(status) ? false : undefined });
  }
  return [...out.values()].sort((a, b) => b.period.localeCompare(a.period)).slice(0, full ? undefined : MONTHS);
}
function parseAccounting(p) {
  if (p == null) return [];
  const res = rec(p).Result; if (!isRecord(res) || !isRecord(res.BaseData) || !Array.isArray(res.BillAmounts)) throw FORMAT('帳務資訊');
  const closing = parseDate(res.BaseData.STMTDATE), due = parseDate(res.BaseData.DUEDATE);
  return res.BillAmounts.map(row => {
    if (!isRecord(row)) throw FORMAT('帳務資訊金額');
    const cv = str(row.CurrencyCode) || str(row.CurrencyName);
    if (!/^(000|840|978|392|TWD|NTD|USD|JPY|EUR|臺幣|台幣|新臺幣|美元|日圓|日幣|歐元)$/.test(cv)) throw FORMAT('帳務資訊幣別');
    const amount = parseAmount(row.CURRBAL), pv = str(row.TotalPaymentAmt).trim(), paidAmount = pv === '-' ? 0 : parseAmount(pv); // "-": nothing paid yet
    if (!closing || amount == null || (paidAmount != null && paidAmount < 0)) throw FORMAT('帳務資訊日期或金額');
    const min = parseAmount(row.DUEAMT);
    return { period: closing.slice(0, 7), currency: normalizeSinopacCurrency(cv), amount, min: min == null ? undefined : Math.abs(min), due, closing, paidAmount, paid: amount <= 0 ? true : paidAmount == null ? undefined : paidAmount >= amount };
  });
}

// A bill payment is filed under any card from one query to the next, so it is keyed by its description instead of a card.
const isPayment = (amount, desc) => amount > 0 && /自扣|繳款/.test(desc);
const CREDIT = /退款|退貨|折讓|回饋|沖銷|貸方|繳款|自扣|payment|credit|refund/i;
function cardRows(payload, key) {
  if (payload == null) return [];
  const list = rec(rec(payload).Result)[key]; if (!Array.isArray(list) || !list.every(isRecord)) throw FORMAT(`信用卡 ${key} 清單`);
  return list;
}
function cardCandidate(o) {
  const card = isPayment(o.amount, o.desc) ? `payment-${hashString(o.desc)}` : o.card || 'unknown';
  return { ...o, card: isPayment(o.amount, o.desc) ? undefined : o.card, matchKey: [o.currency, o.date, o.amount, card].join(':') };
}
// LatestTx: authorisations, the bank prints purchases positive. Only the description and the result decide a credit: the whole
// record holds the card name (e.g. 「DAWHO現金回饋信用卡」), which would turn every purchase into a refund.
function pendingOf(payload) {
  return cardRows(payload, 'Items').flatMap(r => {
    const date = parseDate(r.AuthDate), x = parseAmount(r.AuthAmt) ?? parseAmount(r.AuthAmtDesc); if (!date || x == null || x === 0) return [];
    const desc = sinopacText(r.Memo) || '永豐信用卡消費', amount = x < 0 || CREDIT.test(`${desc} ${plain(r.AuthResult)}`) ? Math.abs(x) : -Math.abs(x);
    return [cardCandidate({ date, time: hhmm(` ${plain(r.AuthTime)}`), amount, currency: 'TWD', desc, card: str(r.CardNo).match(/(\d{4})\D*$/)?.[1], status: 'pending' })];
  });
}
// OutstandingDetail: posted rows carry the bank's sign (positive spending, negative refund/reward/payment), used as is:
// 「回饋金入帳戶」 moves a reward off the card, so its text says 回饋 but it is a debit.
function postedOf(payload) {
  return cardRows(payload, 'Detail').flatMap(r => {
    const date = parseDate(r.TXDATE), x = parseAmount(r.AMT) ?? parseAmount(r.TXAMT); if (!date || x == null || x === 0) return [];
    return [cardCandidate({ date, time: '', amount: -x, currency: normalizeSinopacCurrency(str(r.CurrencyCode) || str(r.TXCUR)), desc: sinopacText(r.MEMO) || '永豐信用卡消費', card: (str(r.CardNoLast4) || str(r.CardLast4)).match(/(\d{4})\D*$/)?.[1] })];
  });
}
// Unbilled liability per currency (bank sign: positive is owed), without payments. With the bank's subtotal it is used only
// when the subtotal adds up to the rows (with or without payments); otherwise that currency is unknown (undefined).
function unbilledTotals(payload) {
  const totals = new Map(); if (payload == null) return totals;
  const sums = new Map();
  for (const r of cardRows(payload, 'Detail')) {
    const x = parseAmount(r.AMT) ?? parseAmount(r.TXAMT); if (x == null) throw FORMAT('信用卡明細金額');
    const cur = normalizeSinopacCurrency(str(r.CurrencyCode) || str(r.TXCUR)), s = sums.get(cur) ?? { all: 0, net: 0 };
    s.all += x; if (!isPayment(-x, sinopacText(r.MEMO))) s.net += x; sums.set(cur, s);
  }
  const subtotals = rec(rec(payload).Result).SubTotal, same = (a, b) => Math.abs(a - b) < 0.005;
  if (!Array.isArray(subtotals)) { for (const [c, s] of sums) totals.set(c, round2(s.net)); return totals; }
  for (const row of subtotals) {
    if (!isRecord(row)) throw FORMAT('未出帳小計');
    const cur = normalizeSinopacCurrency(row.CurrencyCode), x = parseAmount(row.SubTotalAmt); if (x == null) throw FORMAT('未出帳小計金額');
    const s = sums.get(cur) ?? { all: 0, net: 0 }; totals.set(cur, same(x, s.all) || same(x, s.net) ? round2(s.net) : undefined);
  }
  for (const c of sums.keys()) if (!totals.has(c)) totals.set(c, undefined);
  return totals;
}

function parseCard(c, used, accounts, tx, cutoff, full) {
  if (c.hasValidCard === false) return;
  const summary = parseSummary(c.summary), accounting = parseAccounting(c.accountingInfo), bills = parseBills(arr(c.bills), full);
  const posted = postedOf(c.outstanding), pending = pendingOf(c.latest), id = uniqueId(used, 'sinopac:card');
  // A posted row takes the place (and key) of a pending authorisation with the same currency, day, amount and card: in a
  // group the n-th row keeps key n when it moves from pending to posted; only extra authorisations stay pending.
  const groups = new Map();
  for (const t of [...posted, ...pending]) { if (t.date < cutoff) continue; const g = groups.get(t.matchKey) || { s: [], p: [] }; (t.status ? g.p : g.s).push(t); groups.set(t.matchKey, g); }
  for (const [k, g] of groups) {
    [...g.s.map((t, i) => ({ ...t, time: t.time || g.p[i]?.time || '' })), ...g.p.slice(g.s.length)].forEach((t, i) => {
      const row = { key: `sinopac-card:${k}:${i + 1}`, acct: id, date: t.date, time: t.time, amount: t.amount, currency: t.currency, desc: t.desc };
      if (t.card) row.card = t.card; if (t.status) row.status = t.status; tx.push(row);
    });
  }
  // The newest statement: SinoCard's accounting info, else the statement list, else the summary.
  const acc = accounting.find(b => b.currency === 'TWD'), latest = bills.find(b => b.currency === 'TWD');
  if (!accounting.some(b => b.currency === 'TWD') && latest && latest.amount != null && summary.recentPaymentAmount != null && summary.recentPaymentDate && summary.recentPaymentAmount >= latest.amount && (!latest.closing || summary.recentPaymentDate >= latest.closing)) latest.paid = true;
  const statement = acc?.amount ?? summary.statementAmount ?? latest?.amount;
  const matches = latest && statement != null && latest.amount === statement && (!latest.due || !summary.due || latest.due === summary.due);
  const settled = (statement != null && statement <= 0) || summary.noPaymentNeeded || (matches && latest.paid === true);
  const remaining = acc && acc.paidAmount != null ? acc.amount - acc.paidAmount : statement == null ? undefined : statement < 0 ? statement : settled ? 0 : statement;
  const unbilled = c.outstanding == null ? 0 : unbilledTotals(c.outstanding).has('TWD') ? unbilledTotals(c.outstanding).get('TWD') : 0;
  const cards = [...new Set([summary.cardLast4, ...posted.map(t => t.card), ...pending.map(t => t.card)].filter(Boolean))].sort();
  const a = { id, name: `永豐信用卡${cards.length ? `（末四碼 ${cards.join('、')}）` : ''}`, type: 'card', currency: 'TWD' };
  // Negative: owed on the statement plus unbilled spending. Unknown (a subtotal that does not add up) → no balance.
  if (unbilled !== undefined && (remaining != null || c.outstanding != null)) a.balance = round2(-((remaining ?? 0) + unbilled));
  const src = acc ?? latest;
  if (src || statement != null) {
    const closing = src?.closing ?? summary.closing, period = src?.period ?? closing?.slice(0, 7);
    if (period) a.bill = { period, amount: statement, min: src?.min ?? summary.minimumPayment, due: src?.due ?? summary.due, closing, paid: acc ? acc.paid : settled ? true : latest?.paid };
  }
  accounts.push(a);
}

// ---- login in a visible window (the user types the verification code) ----
// Fills ID, user code and password, then only puts the cursor in the verification-code box. Never types into it or presses login.
function fillLogin(page, cfg) {
  return page.evaluate(values => {
    const pick = sel => Array.from(document.querySelectorAll(sel)).find(i => !i.disabled && i.type !== 'hidden');
    const setValue = (i, v) => {
      if (!i || !v) return false;
      i.focus(); Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(i, v); if (i.value !== v) i.value = v;
      i.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: v, inputType: 'insertText' })); i.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const userId = setValue(pick('input[placeholder="ID"], input[placeholder*="身分證"]'), values.userId);
    const account = setValue(pick('input[placeholder="User Code"], input[placeholder*="使用者"]'), values.account);
    const password = setValue(pick('input[placeholder="Password"], input[placeholder*="密碼"]'), values.password);
    const code = document.querySelector('#CheckValidateNumber');
    if (code) { code.scrollIntoView({ block: 'center' }); code.focus(); }
    return { userId, account, password, code: !!code };
  }, { userId: cfg.userId.trim().toUpperCase(), account: cfg.account, password: cfg.password });
}
// The login form (form#m_login) is still showing.
export function needsMobileLogin(page) {
  return page.evaluate(() => {
    const form = document.querySelector('form#m_login'); if (!form) return false;
    const s = getComputedStyle(form), r = form.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  });
}
// Logged in: the page has left m_login.aspx for another sinopac page (e.g. m_home.aspx) and shows no login form.
async function isLoggedIn(page) {
  if (page.isClosed?.()) return false;
  const url = str(page.url());
  if (!url.startsWith(MOBILE_HOST) || /m_login\.aspx/i.test(url)) return false;
  return (await needsMobileLogin(page)) === false;
}

const step = (log, s) => log?.(`永豐銀行：${s}`);
function requireCredentials(cfg) {
  if (!hasText(cfg?.userId) || !hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('請先執行 node cli.mjs add sinopac 儲存永豐身分證字號、使用者代碼與網路密碼。', 'SINOPAC_SETUP');
}

// onRaw(raw): called with the bank's own responses before parsing (for output/raw-sinopac.json); never gets the login, ID or cookies.
// launch and fetch are for tests; the default opens a visible Edge window with a throw-away profile and uses Node's fetch.
export function createSinopac({ log, onRaw, launch = launchBankBrowser, fetch: fetchImpl = globalThis.fetch, loginTimeoutMs = LOGIN_WAIT_MS, loginPollMs = 1200, retryDelayMs = RETRY_DELAY_MS, postLoginWaitMs = POST_LOGIN_WAIT_MS, full = false, autoLogin } = {}) {
  // waits (a while, never failing) for the page's own scripts to finish
  const pageReady = page => page.waitForFunction?.(() => document.readyState === 'complete', { timeout: PAGE_READY_MS }).catch(() => undefined);
  async function login(cfg) {
    const { browser, page, close } = await launch('sinopac', { headless: false, viewport: VIEWPORT, userAgent: ANDROID_USER_AGENT });
    try {
      step(log, '開啟行動網銀'); await openLoginPage(page, LOGIN_URL, '永豐銀行', { log, browser, retryDelayMs });
      await page.waitForSelector?.(USER_ID_SELECTOR, { timeout: 30000 }).catch(() => undefined);
      await pageReady(page); // the login page's own ready handlers would undo or miss an earlier fill
      const filled = await fillLogin(page, cfg).catch(() => ({}));
      if (!filled.userId && !filled.account && !filled.password) await assertLoginPageAvailable(page, '永豐銀行');
      if (!filled.userId || !filled.account || !filled.password) step(log, '找不到完整的登入欄位，請在視窗中自行輸入身分證字號、使用者代碼與網路密碼');
      log?.('永豐銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（等待最多 3 分鐘）…');
      await (autoLogin ? autoLogin({ page, check: () => isLoggedIn(page), filled: Boolean(filled.userId && filled.account && filled.password) }) : waitForManualLogin(browser, () => isLoggedIn(page), { timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '永豐銀行' }));
      // the home page finishes setting up the session cookies after it appears
      await pageReady(page);
      if (postLoginWaitMs > 0) await delay(postLoginWaitMs);
      return await page.cookies();
    } catch (e) {
      if (e?.needUser || e instanceof BankError) throw e;
      if (browser?.connected === false) throw new NeedUserError('已取消永豐銀行登入。', 'LOGIN_CANCELLED');
      throw new BankError(`永豐行動網銀頁面和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`);
    } finally { await close(); }
  }
  return {
    id: 'sinopac', name: '永豐銀行', manual: true,
    async sync(cfg, now = new Date()) {
      requireCredentials(cfg);
      const cookie = sinopacCookieHeader(await login(cfg));
      if (!cookie) throw SESSION_EXPIRED();
      step(log, '登入成功，已關閉視窗，讀取存款與信用卡');
      const client = new SinopacClient(cookie, cfg.userId.trim().toUpperCase(), fetchImpl, { retryDelayMs, log });
      // Deposits and cards are read separately: one that the bank refuses is skipped; both failing fails the sync.
      const failed = [], parts = {};
      const read = async (key, what, fn) => {
        try { parts[key] = await fn(); } catch (e) {
          if (e?.needUser || !(e instanceof BankError)) throw e;
          failed.push(e); step(log, `${what}讀取失敗，已略過（${e.message}）`);
        }
      };
      let raw;
      try {
        await read('deposits', '存款', () => fetchDeposits(client, now, { full, log }));
        await read('creditCard', '信用卡', () => fetchCreditCard(client, { full, log }));
        // Also fail when the deposits failed and there is no card: an empty account list must not replace the last good one.
        if (failed.length === 2 || (failed.length && parts.creditCard?.hasValidCard === false)) throw failed[0];
        raw = maskIdentity(parts, [client.userId, client.customerId]); // bank responses only: no ID, password or cookies
      } catch (e) {
        if (e?.needUser || e instanceof BankError) throw e;
        throw new BankError(`永豐銀行資料格式和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`, 'SINOPAC_FORMAT');
      }
      await onRaw?.(raw);
      return parseSinopac(raw, now, { full });
    },
  };
}
