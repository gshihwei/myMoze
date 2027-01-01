// 帳小簿銀行同步 — 台新銀行 (Taishin) connector, semi-automatic: opens the RWD web bank in a visible Edge window on this
// computer, fills in the ID, user code and password, and then the USER types the picture verification code and presses the
// login button by hand. This file never reads, solves, fills in or submits the verification code. Once the bank confirms the
// login, it reads deposits and credit cards with the bank page's own API calls.
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, © 2026 Kuan-Yin Chen, Zih-Jian Lin):
// apps/worker/src/sources/taishin/{connector,protocol,deposit-protocol,authorizations}.ts. Changes: local puppeteer-core +
// a visible Edge window with a manual login instead of Cloudflare Browser Run (the automatic verification-code path was left
// out on purpose), no stored cookies, no zod or node-forge, output in 帳小簿's feed shape. See bank-agent/LICENSE-ALLSET.txt.
import { launchBankBrowser, waitForManualLogin } from './browser.mjs';
import { arr, BankError, dateChunks, hasText, hhmm, isoDate, isRecord, NeedUserError, rec, str, taipeiNow, uniqueId, walkBack, TEXT_TAIL } from './util.mjs';

export const RWD_URL = 'https://my.taishinbank.com.tw/TIBNetBank/svc/rwd/index.html';
const BANK_ORIGIN = 'https://my.taishinbank.com.tw';
const ROOT = '/TIBNetBank/svc';
export const MONTHS = 3;
export const API = {
  sessionCheck: `${ROOT}/web/common/sessioncheck`,
  twdAccounts: `${ROOT}/web1/rb0100/query`, twdBalance: `${ROOT}/web1/rb0101/query`, twdOptions: `${ROOT}/web1/rb0102/listaccount`, twdTx: `${ROOT}/web1/rb0102/query`,
  fxAccounts: `${ROOT}/web2/rb0800/getRB08000100Data`, fxBalance: `${ROOT}/web2/rb0800/getRB08000100QueryRealtimeBalance`, fxOptions: `${ROOT}/web2/rb0812/getRB08120100Options`, fxTx: `${ROOT}/web2/rb0802/getRB08020100ForeignTranDetail`,
  summary: `${ROOT}/web4/rb0708rwd/doXTPA`, overview: `${ROOT}/web4/rb0760/getCardOverviewData`, bill: `${ROOT}/web4/rb0708rwd/init`, realtime: `${ROOT}/web4/rb0708rwd/queryRealTime`, unbilled: `${ROOT}/web4/rb0708rwd/qryUnposted`,
};
// Online banking may list a deposit account it cannot query (a securities settlement account, a query-only member):
// the per-account balance and detail queries then answer EBF0015.
const NO_PERMISSION_PATHS = [API.twdBalance, API.fxBalance, API.fxTx];
const CARD_PATHS = [API.realtime, API.unbilled, API.summary, API.overview, API.bill];
const LOGIN_WAIT_MS = 180000, REQUIRED_TIMEOUT = 8000, OPTIONAL_TIMEOUT = 4000, REALTIME_RETRIES = 3, REMINDER_WAIT_MS = 15000;
const VIEWPORT = { width: 960, height: 820, isMobile: false };
// --full: how far back deposits and statements are asked for; this many empty periods in a row mean there is nothing older.
const FULL_MONTHS = 24, FULL_BILL_MONTHS = 12, EMPTY_PERIODS = 2;

const wait = ms => new Promise(r => setTimeout(r, ms));
const FORMAT = what => new BankError(`台新銀行${what}格式已變更，暫時無法同步。`, 'TAISHIN_FORMAT');
const SESSION_EXPIRED = () => new NeedUserError('台新銀行登入狀態已失效，請重新執行 node cli.mjs sync taishin。', 'TAISHIN_SESSION');
class NoCreditCard extends Error { constructor() { super('台新銀行沒有信用卡。'); this.name = 'TaishinNoCreditCard'; } }
class NoPermission extends Error { constructor() { super('台新存款帳戶沒有網銀查詢權限。'); this.name = 'TaishinNoPermission'; } }
const apiError = (message, transient = false) => Object.assign(new BankError(message, transient ? 'TAISHIN_BUSY' : 'TAISHIN_API'), { transient });

// ---- text, numbers, dates ----
const plain = v => str(v).replace(/<br\s*\/?\s*>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ').trim();
// Bank text without HTML, ID numbers or long account/card numbers (only the last four digits stay).
export const taishinText = (v, keep = 4) => plain(v).replace(/[A-Z][12]\d{8}/gi, '[身分證已遮罩]').replace(/\d(?:[ -]?\d){7,}/g, m => `****${m.replace(/\D/g, '').slice(-keep)}`);
// Strict deposit amounts: "1,234", 56.7.
function money(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : undefined; const t = plain(v).replace(/,/g, ''); return /^[+-]?\d+(?:\.\d+)?$/.test(t) ? Number(t) : undefined; }
// Card amounts as printed: "NT$1,234", "(50)", "-50".
function loose(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  const t = plain(v).replace(/,/g, '').replace(/[^\d().+-]/g, ''); if (!t) return undefined;
  const x = Number(t.replace(/[()]/g, '')); if (!Number.isFinite(x)) return undefined;
  return /^\(.*\)$/.test(t) ? -Math.abs(x) : x;
}
const absNum = v => { const x = loose(v); return x == null ? undefined : Math.abs(x); };
const isDash = v => plain(v) === '-';
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
// "2026/11/27", "20261127", "2026-11-27 10:05:00", "2026/11/27 10050012" (RB0102 HHmmssSS) → { date, time }
function whenOf(v) {
  const m = plain(v).match(/^(\d{4})(?:[/-](\d{1,2})[/-](\d{1,2})|(\d{2})(\d{2}))(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?| (\d{1,8})|(\d{6})(?:\d{2})?)?$/);
  if (!m) return undefined;
  const date = isoDate(`${m[1]}-${m[2] ?? m[4]}-${m[3] ?? m[5]}`); if (!date) return undefined;
  const clock = m[9]?.padStart(8, '0') ?? m[10], hh = clock ? clock.slice(0, 2) : m[6]?.padStart(2, '0'), mm = clock ? clock.slice(2, 4) : m[7];
  return { date, time: hh && mm && Number(hh) < 24 && Number(mm) < 60 ? `${hh}:${mm}` : '' };
}
// A date anywhere in card text: "2026/11/27", "20261127".
function cardDate(v) { const m = plain(v).match(/(\d{4})(?:[/-](\d{1,2})[/-](\d{1,2})|(\d{2})(\d{2}))/); return m ? isoDate(`${m[1]}-${m[2] ?? m[4]}-${m[3] ?? m[5]}`) : undefined; }
function period(v) {
  const t = plain(v), m = t.match(/(\d{4})[/-]?(\d{1,2})/) || t.match(/^(\d{3})[/-]?(\d{1,2})$/); if (!m) return undefined; // ROC years have 3 digits
  const y = m[1].length === 3 ? Number(m[1]) + 1911 : Number(m[1]), mo = Number(m[2]);
  return mo >= 1 && mo <= 12 ? `${y}-${String(mo).padStart(2, '0')}` : undefined;
}
function accountIdentity(v) { const d = str(v).replace(/[ -]/g, ''); if (!/^\d{8,14}$/.test(d)) return undefined; return d.length === 13 ? d.padStart(14, '0') : d; } // the bank pads 13 digits to 14

// The query window: the same day three months ago (clamped to the month's end) through today, Taipei time.
export function taishinRange(now = new Date()) {
  const end = taipeiNow(now), endDay = end.toISOString().slice(0, 10);
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - MONTHS, 1));
  start.setUTCDate(Math.min(end.getUTCDate(), new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()));
  return { startDay: start.toISOString().slice(0, 10), endDay };
}

const NUMERIC_CURRENCIES = { '000': 'TWD', 901: 'TWD', 840: 'USD', 392: 'JPY', 978: 'EUR', 156: 'CNY', 344: 'HKD', '036': 'AUD', 826: 'GBP', 124: 'CAD', 756: 'CHF', 702: 'SGD', 554: 'NZD', 710: 'ZAR', 752: 'SEK', 764: 'THB' };
const NAMED_CURRENCIES = [[/新臺幣|新台幣|臺幣|台幣/, 'TWD'], [/美元|美金/, 'USD'], [/日圓|日元|日幣/, 'JPY'], [/歐元/, 'EUR'], [/人民幣/, 'CNY'], [/港幣|港元/, 'HKD'], [/澳幣|澳元/, 'AUD'], [/英鎊/, 'GBP'], [/加幣|加元/, 'CAD'], [/瑞士法郎|瑞郎/, 'CHF'], [/新加坡幣|新幣/, 'SGD'], [/紐幣|紐元/, 'NZD'], [/南非幣/, 'ZAR'], [/瑞典幣|瑞典克朗/, 'SEK'], [/泰銖|泰幣/, 'THB']];
// "USD", " usd ", "840", "美元" → "USD". Every clue (letters, ISO number, Chinese name) must agree, otherwise undefined.
export function normalizeTaishinCurrency(value) {
  const raw = str(value), text = raw.trim().toUpperCase(), found = new Set();
  for (const m of text.matchAll(/(?<![A-Z])([A-Z]{3})(?![A-Z])/g)) found.add(m[1] === 'NTD' ? 'TWD' : m[1]);
  for (const m of text.matchAll(/(?<!\d)(\d{1,3})(?!\d)/g)) { const c = NUMERIC_CURRENCIES[m[1].padStart(3, '0')]; if (!c) return undefined; found.add(c); }
  for (const [p, c] of NAMED_CURRENCIES) if (p.test(raw)) found.add(c);
  return found.size === 1 ? [...found][0] : undefined;
}
const cardCurrency = v => { const t = plain(v).toUpperCase(); if (!t || /新臺幣|台幣|臺幣|TWD|NTD/.test(t)) return 'TWD'; if (/美元|USD/.test(t)) return 'USD'; if (/日圓|日幣|JPY/.test(t)) return 'JPY'; if (/歐元|EUR/.test(t)) return 'EUR'; return /^[A-Z]{3}$/.test(t) ? t : 'TWD'; };

export const isTaishinNoConsumption = v => plain(isRecord(v) ? v.message : v) === '(CRXTIKE004)無消費資料';
export const isNoCreditCardMessage = v => /(?:無|未持有|尚未持有|沒有|查無)(?:任何)?(?:有效)?(?:之)?(?:本行)?信用卡|非(?:本行)?(?:信用卡)?持卡人|無有效卡|查無卡片/.test(plain(isRecord(v) ? v.message : v));

// ---- bank API responses ----
const label = p => { const [program = '', action = p] = p.split('/').slice(-2); return `${program} ${action.replace(/^getRB\d{8}/, '')}`.trim(); };
const summarize = v => taishinText(typeof v === 'string' ? v : isRecord(v) && typeof v.message === 'string' ? v.message : '銀行回傳未識別的錯誤').replace(/[。.!！]+$/, '').slice(0, 120);
// Turns one page fetch result ({ ok, status, contentType, text, timedOut }) into the payload, or throws the right error.
export function readTaishinResponse(apiPath, r) {
  const name = label(apiPath);
  if (r.timedOut) throw apiError(`台新銀行 API ${name} 請求逾時。`, true);
  if (r.status === 0) throw apiError(`台新銀行 API ${name} 網路請求失敗。`, true);
  if (!r.ok) throw apiError(`台新銀行 API ${name} 回應 HTTP ${r.status}。`, r.status >= 500);
  if (!str(r.contentType).includes('application/json')) { if (/登入|login/i.test(str(r.text))) throw SESSION_EXPIRED(); throw apiError(`台新銀行 API ${name} 回應不是 JSON。`); }
  let p; try { p = JSON.parse(r.text); } catch { throw FORMAT(`API ${name} 回應`); }
  if (isRecord(p) && (p.RESULT === 'EXPIRED' || p.RESULT === 'RESUME')) throw SESSION_EXPIRED();
  if (isRecord(p) && p.error) {
    const detail = summarize(p.error);
    if (/請重新登入|登入逾時|session.*(?:失效|expired)/i.test(detail)) throw SESSION_EXPIRED();
    if (NO_PERMISSION_PATHS.includes(apiPath) && detail.startsWith('(EBF0015)')) throw new NoPermission();
    if (apiPath === API.realtime && isTaishinNoConsumption(p.error)) return { error: null, value: { fmtRealTxListMap: [] } };
    if (apiPath === API.unbilled && isTaishinNoConsumption(p.error)) return { error: null, value: { unpostedTx: {} } };
    if (CARD_PATHS.includes(apiPath) && isNoCreditCardMessage(p.error)) throw new NoCreditCard();
    throw apiError(`台新銀行 API ${name} 回傳錯誤：${detail}。`, /系統忙碌|無法取得資料/.test(detail));
  }
  if (isRecord(p) && typeof p.RESULT === 'string' && p.RESULT !== 'NORMAL' && p.ERRORMSG) {
    const detail = summarize(p.ERRORMSG);
    if (/請重新登入|登入逾時/.test(detail)) throw SESSION_EXPIRED();
    if (NO_PERMISSION_PATHS.includes(apiPath) && detail.startsWith('(EBF0015)')) throw new NoPermission();
    throw apiError(`台新銀行 API ${name} 回傳錯誤：${detail}。`);
  }
  return p;
}

// POST from inside the bank page (same origin, the page's own cookies). A string body is form-encoded, an object is JSON.
async function postJson(frame, apiPath, body, timeoutMs = REQUIRED_TIMEOUT) {
  const r = await frame.evaluate(async input => {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), input.timeoutMs);
    try {
      const res = await fetch(input.path, { method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { Accept: 'application/json, text/plain, */*', 'Content-Type': typeof input.body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json' },
        body: typeof input.body === 'string' ? input.body : input.body ? JSON.stringify(input.body) : undefined });
      return { ok: res.ok, status: res.status, contentType: res.headers.get('content-type') ?? '', text: await res.text(), timedOut: false };
    } catch (e) { return { ok: false, status: 0, contentType: '', text: '', timedOut: controller.signal.aborted || e?.name === 'AbortError' }; } finally { clearTimeout(timer); }
  }, { path: apiPath, body, timeoutMs });
  return readTaishinResponse(apiPath, r);
}
const skipNoPermission = e => { if (e instanceof NoPermission) return null; throw e; };

// ---- deposits (RB0100/0101/0102 臺幣, RB0800/0802/0812 外幣) ----
const twdData = p => { if (!isRecord(p) || p.RESULT !== 'NORMAL') throw FORMAT('存款回應'); return p.OUTPUTDATA; };
const fxData = p => { if (!isRecord(p) || p.error != null) throw FORMAT('外幣回應'); return p.data; };
function twdAccountsOf(p) { const l = rec(twdData(p)).SavingAccount; if (!Array.isArray(l)) throw FORMAT('臺幣帳戶清單'); return l.filter(a => isRecord(a) && accountIdentity(a.accountNo)); }
function fxGroupsOf(p) {
  const f = rec(fxData(p)).FCS_ACCOUNT, groups = Array.isArray(f) ? f : isRecord(f) ? Object.values(f) : f == null ? [] : null;
  if (!groups) throw FORMAT('外幣帳戶清單');
  return groups.filter(g => isRecord(g) && accountIdentity(g.ACCOUNT_NO)).flatMap(g => {
    const details = arr(g.FCS_ACCOUNT_DETAIL).filter(isRecord).filter(d => {
      // a blank placeholder row (no foreign currency opened yet) is skipped; a balance without a currency cannot be placed
      if (!plain(d.CURRENCY_CODE)) { if (money(d.BALANCE) || (plain(d.BALANCE) && money(d.BALANCE) == null)) throw FORMAT('外幣帳戶幣別'); return false; }
      if (!normalizeTaishinCurrency(d.CURRENCY_CODE)) throw FORMAT('外幣帳戶幣別');
      return true;
    });
    return details.length ? [{ ...g, details }] : [];
  });
}
function twdComplete(p) { const d = rec(twdData(p)), i = money(d.inNo), o = money(d.outNo); return !Array.isArray(d.userList) || i == null || o == null || i + o === d.userList.length; }

async function fetchDeposits(request, now, { full, log }) {
  // newest first: one three-month period, or with --full one after another going back
  const periods = full ? dateChunks({ months: FULL_MONTHS, stepMonths: MONTHS, now }) : [taishinRange(now)], compact = d => d.replace(/-/g, '');
  const history = (who, read) => walkBack(periods, async (c, i) => {
    if (full) step(log, `查詢${who}：${c.startDay}～${c.endDay}`);
    return read(c, i);
  }, { emptyLimit: EMPTY_PERIODS, onStop: e => step(log, `${who}：停止往更舊查詢（${e.message}）`) });
  const raw = { twdAccounts: await request(API.twdAccounts, ''), fxAccounts: await request(API.fxAccounts, ''), twd: [], fx: [] };
  const twd = twdAccountsOf(raw.twdAccounts);
  if (twd.length) {
    raw.twdOptions = await request(API.twdOptions, {});
    const options = arr(twdData(raw.twdOptions)).map(o => accountIdentity(rec(o).value)).filter(Boolean);
    // A long period can come back incomplete (the counts do not match the list): split it in halves, like the bank page.
    const rows = async (account, from, to, depth = 0) => {
      const p = await request(API.twdTx, { account, start: compact(from), end: compact(to) });
      if (twdComplete(p) || from === to || depth >= 8) return [p];
      const mid = new Date(Math.floor((Date.parse(from) + Date.parse(to)) / 2 / 864e5) * 864e5), next = new Date(mid.getTime() + 864e5);
      return [...await rows(account, from, mid.toISOString().slice(0, 10), depth + 1), ...await rows(account, next.toISOString().slice(0, 10), to, depth + 1)];
    };
    for (const a of twd) {
      const entry = { accountNo: a.accountNo, balance: null, transactions: [] }; raw.twd.push(entry);
      // EBF0015: keep the account with the overview balance and skip its details
      entry.balance = await request(API.twdBalance, { account: a.accountNo }).catch(skipNoPermission);
      if (!entry.balance || !options.includes(accountIdentity(a.accountNo))) continue;
      await history(`臺幣帳戶末四碼 ${accountIdentity(a.accountNo).slice(-4)}`, async ({ startDay, endDay }, older) => {
        const got = await rows(a.accountNo, startDay, endDay);
        if (older && !got.every(p => Array.isArray(rec(twdData(p)).userList))) throw FORMAT('臺幣交易清單');
        entry.transactions.push(...got); return got.reduce((n, p) => n + arr(rec(rec(p).OUTPUTDATA).userList).length, 0);
      });
    }
  }
  const fx = fxGroupsOf(raw.fxAccounts);
  if (fx.length) {
    raw.fxOptions = await request(API.fxOptions, ''); // RB0802 initialises through RB0812 first
    const o = rec(fxData(raw.fxOptions)), options = arr(o.ACCOUNT_OPTION).filter(isRecord);
    for (const g of fx) {
      const option = options.find(x => accountIdentity(x.value) === accountIdentity(g.ACCOUNT_NO));
      for (const d of g.details) {
        const entry = { accountNo: g.ACCOUNT_NO, currencyCode: d.CURRENCY_CODE, balance: null, transactions: null }; raw.fx.push(entry);
        entry.balance = await request(API.fxBalance, { requestAccount: d.ACCOUNT_NO ?? g.ACCOUNT_NO, requestAccountAlias: d.ACCOUNT_ALIAS ?? '', requestCcyCode: d.CURRENCY_CODE }).catch(skipNoPermission);
        if (!entry.balance || !option) continue;
        await history(`外幣帳戶末四碼 ${accountIdentity(g.ACCOUNT_NO).slice(-4)}（${normalizeTaishinCurrency(d.CURRENCY_CODE)}）`, async ({ startDay, endDay }, older) => {
          const p = await request(API.fxTx, { requestAcctNo: option.value, requestCurrency: d.CURRENCY_CODE, requestStartDate: compact(startDay), requestEndDate: compact(endDay), requestDateType: 'I', nextNextWorkDay: o.NEXT_NEXT_WORK_DAY ?? '', requestEmail: o.EMAIL ?? '', rb0802OrderType: String(o.RB0802_ORDER_TYPE ?? 0) }).catch(skipNoPermission);
          if (older && p) fxData(p);
          // one response without --full, a list of them with it
          if (!full) entry.transactions = p; else if (p) (entry.transactions ??= []).push(p);
          return p ? arr(rec(rec(p).data).TRANS_DETAILS).length : undefined;
        });
      }
    }
  }
  return raw;
}

// ---- credit cards (RB0708 帳單／即時／未出帳, RB0760 繳款總覽) ----
function recentMonths(count, anchor) { return Array.from({ length: count }, (_, i) => { const d = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - i, 1)); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 }; }); }
function billingContext(summary, now) {
  const v = isRecord(summary) && isRecord(summary.value) ? summary.value : undefined;
  const org = ['001', '055', '100'].find(c => isRecord(v?.[c])) ?? '001', m = /^(\d{4})(\d{2})\d{2}$/.exec(str(rec(v?.[org])['OUT-DTE-LST-STMT']));
  const y = Number(m?.[1]), mo = Number(m?.[2]);
  return { org, anchor: y >= 2000 && mo >= 1 && mo <= 12 ? new Date(Date.UTC(y, mo - 1, 1)) : taipeiNow(now) };
}
const hasBill = p => hasText(rec(rec(p).value).showAccoutnYM);
async function fetchRealtime(frame, log) {
  for (let i = 1; ; i++) {
    try { return await postJson(frame, API.realtime, '', REQUIRED_TIMEOUT); } catch (e) {
      if (!e?.transient || i >= REALTIME_RETRIES) throw e;
      log?.(`台新銀行：即時消費查詢忙碌，重試 ${i}/${REALTIME_RETRIES}`); await wait(i * 250);
    }
  }
}
async function fetchCardholder(frame, log, now, full) {
  let summary = null, overview = null, months = [], fetchBill, currentRead = false; const bills = [];
  try { // optional: summary, current bill and payment overview
    summary = await postJson(frame, API.summary, {}, OPTIONAL_TIMEOUT);
    const ctx = billingContext(summary, now); months = recentMonths(full ? FULL_BILL_MONTHS : MONTHS, ctx.anchor);
    fetchBill = ({ year, month }) => postJson(frame, API.bill, { org: ctx.org, byear: String(year), bmonth: String(month).padStart(2, '0'), cardHolderFlagSelected: '1', cardNo: '' }, OPTIONAL_TIMEOUT);
    const current = await fetchBill(months[0]); currentRead = true;
    overview = await postJson(frame, API.overview, {}, OPTIONAL_TIMEOUT).catch(e => { if (e instanceof NoCreditCard || e?.needUser || !(e instanceof BankError)) throw e; log?.(`台新銀行：略過繳款總覽（${e.message}）`); return null; });
    if (hasBill(current)) bills.push(current);
  } catch (e) { if (e instanceof NoCreditCard || e?.needUser || !(e instanceof BankError)) throw e; log?.(`台新銀行：略過信用卡帳單（${e.message}）`); }
  // required, after the summary like the bank page
  const realtime = await fetchRealtime(frame, log);
  const unbilled = await postJson(frame, API.unbilled, '', REQUIRED_TIMEOUT);
  if (fetchBill && (full ? currentRead : bills.length)) {
    let empty = bills.length ? 0 : 1;
    for (const [i, m] of months.entries()) {
      if (!i) continue;
      if (full) step(log, `查詢信用卡 ${m.year}/${String(m.month).padStart(2, '0')} 帳單`);
      try {
        const b = await fetchBill(m); if (hasBill(b)) bills.push(b);
        empty = hasBill(b) ? 0 : empty + 1; if (full && empty >= EMPTY_PERIODS) break;
      } catch (e) {
        if (e instanceof NoCreditCard || e?.needUser || !(e instanceof BankError)) throw e;
        if (i >= MONTHS) { step(log, `停止讀取更舊的信用卡帳單（${e.message}）`); break; }
      }
    }
  }
  return { hasCreditCard: true, summary, overview, bills, realtime, unbilled };
}
async function fetchCreditCard(frame, log, now, full) {
  try { return await fetchCardholder(frame, log, now, full); } catch (e) {
    if (e instanceof NoCreditCard) return { hasCreditCard: false, summary: null, overview: null, bills: [], realtime: null, unbilled: null };
    throw e;
  }
}

// ---- parsing ----
export function parseTaishin(raw, now = new Date(), { full = false } = {}) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], cutoff = full ? '' : taishinRange(now).startDay;
  if (isRecord(p.deposits)) parseDeposits(p.deposits, used, accounts, tx, cutoff);
  if (isRecord(p.creditCard)) parseCard(p.creditCard, used, accounts, tx, cutoff);
  return { accounts, tx };
}

function parseDeposits(d, used, accounts, tx, cutoff) {
  const occ = new Map(), push = t => {
    if (!t.date || t.date < cutoff || !Number.isFinite(t.amount) || t.amount === 0) return;
    const o = (occ.get(t.key) ?? 0) + 1; occ.set(t.key, o); tx.push({ ...t, key: `${t.key}:${o}` });
  };
  for (const a of twdAccountsOf(d.twdAccounts)) {
    const ident = accountIdentity(a.accountNo), l4 = ident.slice(-4), entry = arr(d.twd).find(e => isRecord(e) && accountIdentity(e.accountNo) === ident);
    const live = entry?.balance ? rec(twdData(entry.balance)) : undefined, balance = money(live?.balance) ?? money(a.balance);
    if (balance == null) throw FORMAT('臺幣餘額');
    const type = taishinText(a.accountTypeName), id = uniqueId(used, `taishin:dep:${l4}`);
    accounts.push({ id, name: `${type.startsWith('台新') ? type : `台新${type || '臺幣存款'}`} 末四碼 ${l4}`, type: 'bank', currency: 'TWD', balance });
    for (const payload of arr(entry?.transactions)) {
      const list = rec(twdData(payload)).userList; if (!Array.isArray(list)) throw FORMAT('臺幣交易清單');
      for (const r of list.filter(isRecord)) {
        const when = whenOf(r.sysdate) ?? whenOf(r.dateNew); if (!when) continue;
        // the bank prints "-" in the unused column: no withdrawal → a deposit, no deposit → a withdrawal
        const noOut = isDash(r.txnamtOut), noIn = isDash(r.txnamtIn), size = Math.abs(money(r.txnamt) ?? money(noOut ? r.txnamtIn : r.txnamtOut) ?? NaN);
        const amount = noOut && !noIn ? size : !noOut && noIn ? -size : (money(r.txnamtOut) ?? 0) > 0 ? -money(r.txnamtOut) : (money(r.txnamtIn) ?? 0) > 0 ? money(r.txnamtIn) : NaN;
        const desc = taishinText(r.memo, TEXT_TAIL) || '台新存款交易', keyDesc = taishinText(r.memo) || '台新存款交易', party = taishinText(r.message, TEXT_TAIL) || undefined;
        push({ key: ['taishin-dep', ident, 'TWD', when.date, when.time, amount, str(money(r.newbal)), str(r.procSeq), keyDesc].join(':'), acct: id, date: when.date, time: when.time, amount, currency: 'TWD', desc, party });
      }
    }
  }
  for (const g of fxGroupsOf(d.fxAccounts)) for (const det of g.details) {
    const cur = normalizeTaishinCurrency(det.CURRENCY_CODE), ident = accountIdentity(g.ACCOUNT_NO), l4 = ident.slice(-4);
    const entry = arr(d.fx).find(e => isRecord(e) && accountIdentity(e.accountNo) === ident && normalizeTaishinCurrency(e.currencyCode) === cur);
    const live = entry?.balance ? arr(fxData(entry.balance)).find(b => isRecord(b) && normalizeTaishinCurrency(b.CURRENCY_CODE) === cur) : undefined;
    const balance = money(live?.BALANCE) ?? money(det.BALANCE); if (balance == null) throw FORMAT('外幣餘額');
    const alias = taishinText(det.ACCOUNT_ALIAS) || taishinText(g.ACCOUNT_NAME), id = uniqueId(used, `taishin:dep:${l4}:${cur}`);
    accounts.push({ id, name: `${alias || '台新外幣'}（${cur}） 末四碼 ${l4}`, type: 'bank', currency: cur, balance });
    // one response, or a list of them (--full); {} when there is nothing
    const details = [entry?.transactions].flat().filter(Boolean).flatMap(p => arr(rec(fxData(p)).TRANS_DETAILS));
    for (const r of details.filter(isRecord)) {
      if (normalizeTaishinCurrency(r.CCY_CODE) !== cur) continue;
      const when = whenOf(r.TRANSACTION_DATE_TIME_DSC) ?? whenOf(r.TRANSACTION_DATE_TIME) ?? whenOf(r.TX_DATE); if (!when) continue;
      const out = isDash(r.DRWAMT), inc = isDash(r.DEPAMT);
      const amount = out && !inc ? Math.abs(money(r.DEPAMT) ?? NaN) : !out && inc ? -Math.abs(money(r.DRWAMT) ?? NaN) : NaN; // both "-": a zero interest row
      const none = amount < 0 ? '台新外幣支出' : '台新外幣存入', desc = taishinText(r.REMARKS, TEXT_TAIL) || none, keyDesc = taishinText(r.REMARKS) || none;
      push({ key: ['taishin-fx', ident, cur, when.date, when.time, amount, str(money(r.ACCT_BAL)), keyDesc].join(':'), acct: id, date: when.date, time: when.time, amount, currency: cur, desc });
    }
  }
}

const value = v => (isRecord(v) && !v.error && isRecord(v.value) ? v.value : undefined);
const cardLast4 = v => plain(v).match(/(?:末四碼\s*[:：]?\s*|[*xX])(\d{4})\D*$/)?.[1];
const REFUND = /退款|退貨|折抵|折讓|回饋|沖銷|繳款|自動轉帳扣繳|refund|credit|payment/i;
// The bank prints purchases positive: spending becomes negative, refunds, rewards and payments positive.
const signed = (rawAmount, desc) => (rawAmount < 0 || REFUND.test(desc) ? Math.abs(rawAmount) : -Math.abs(rawAmount));
const merchant = v => str(v).normalize('NFKC').toLowerCase().replace(/[\s()[\]{}（）【】〈〉《》,，.。:：/\\_-]+/g, '');
function candidate(o) { const matchKey = [o.currency, o.date, o.amount, o.card || 'x'].join(':'); return { ...o, matchKey, identityKey: `${matchKey}:${merchant(o.desc) || 'unknown'}` }; }

function postedOf(v) {
  const out = [];
  for (const g of arr(v.newAcctDetailList).filter(isRecord)) {
    const card = cardLast4(g.order);
    for (const d of arr(g.detail).filter(isRecord)) {
      const date = cardDate(d.showOutTXNDate), x = loose(d.showOutAmt); if (!date || x == null || x === 0) continue;
      const desc = taishinText(d.showOutDesc) || '台新信用卡交易';
      out.push(candidate({ date, time: '', amount: signed(x, desc), currency: cardCurrency(d.showOutCurrency), desc, card }));
    }
  }
  return out;
}
function realtimeOf(payload) {
  if (payload == null || (isRecord(payload) && isTaishinNoConsumption(payload.error))) return [];
  const list = value(payload)?.fmtRealTxListMap; if (!Array.isArray(list)) throw FORMAT('即時消費');
  const out = [];
  for (const g of list.filter(isRecord)) {
    const card = cardLast4(g.cardname);
    for (const r of arr(g.txlist)) {
      // only exact 成功 counts, like the bank page; 未成功 is never spending
      if (!Array.isArray(r) || r.length < 7 || plain(r[5]) !== '成功') continue;
      const date = cardDate(r[0]), x = loose(r[3]); if (!date || x == null || x === 0) continue;
      const idDesc = taishinText(r[2]) || '台新信用卡交易', desc = taishinText(r[6]) || idDesc;
      out.push(candidate({ date, time: hhmm(plain(r[1])), amount: signed(x, idDesc), currency: 'TWD', desc, card, status: 'pending' }));
    }
  }
  return out;
}
function unbilledOf(payload) {
  if (payload == null || (isRecord(payload) && isTaishinNoConsumption(payload.error))) return { tx: [], total: 0 };
  const v = value(payload), u = v?.unpostedTx;
  if (Array.isArray(u) && u.length === 0) return { tx: [], total: 0 };
  if (!isRecord(u)) throw FORMAT('未出帳消費');
  const out = [];
  for (const [key, g] of Object.entries(u)) {
    if (!isRecord(g)) continue;
    if (g.ErrMsg) { if (isTaishinNoConsumption(g.ErrMsg)) continue; throw new BankError('台新未出帳消費查詢失敗，請稍後再同步。', 'TAISHIN_API'); }
    const currency = key.match(/^(?:\d{3})?([A-Z]{3})$/)?.[1]; if (!currency) continue;
    for (const c of arr(g.data).filter(isRecord)) {
      const card = cardLast4(c.cardname);
      for (const r of arr(c.txlist)) {
        if (!Array.isArray(r) || r.length < 4) continue;
        const date = cardDate(r[0]) ?? cardDate(r[1]), x = loose(r[3]); if (!date || x == null || x === 0) continue;
        const desc = taishinText(r[2]) || '台新信用卡交易';
        out.push(candidate({ date, time: '', amount: signed(x, desc), currency, desc, card }));
      }
    }
  }
  // The bank's TWD subtotal includes refunds and excludes payments; without spending it holds the no-consumption message.
  const sub = isTaishinNoConsumption(v.showRB0712_SUBTOTAL) ? 0 : loose(v.showRB0712_SUBTOTAL);
  return { tx: out, total: sub ?? -out.filter(t => t.currency === 'TWD').reduce((s, t) => s + t.amount, 0) };
}
// Statements and the unbilled list can repeat a purchase: the n-th copy of one purchase in each feed is the same row.
function mergePosted(feeds) {
  const merged = new Map();
  for (const feed of feeds) { const occ = new Map(); for (const t of feed) { const o = (occ.get(t.identityKey) ?? 0) + 1; occ.set(t.identityKey, o); const k = `${t.identityKey}:${o}`; if (!merged.has(k)) merged.set(k, t); } }
  return [...merged.values()];
}
function billOf(v) {
  const p = period(v.showAccoutnYM); if (!p) return undefined;
  return { period: p, amount: absNum(v.showCbalance), min: absNum(v.showMinPay), due: cardDate(v.showDueDate), closing: cardDate(v.showStmtDate) };
}
function overviewOf(v) {
  const twd = rec(rec(v?.carInfoList)['001']), y = plain(twd.BillYear), m = Number(plain(twd.BillMon));
  if (!/^\d{4}$/.test(y) || !(m >= 1 && m <= 12)) return undefined;
  return { period: `${y}-${String(m).padStart(2, '0')}`, statementAmount: absNum(twd.StmtBalance), paid: absNum(twd.LstPymtAmt) };
}

function parseCard(c, used, accounts, tx, cutoff) {
  if (c.hasCreditCard === false) return;
  const summary = Object.values(rec(value(c.summary))).find(isRecord) ?? {}, overview = overviewOf(value(c.overview));
  const bills = arr(c.bills).map(value).filter(Boolean).flatMap(v => { const b = billOf(v); return b ? [{ v, b }] : []; }).sort((x, y) => y.b.period.localeCompare(x.b.period));
  const unbilled = unbilledOf(c.unbilled), posted = mergePosted([...bills.map(x => postedOf(x.v)), unbilled.tx]), pending = realtimeOf(c.realtime);
  const id = uniqueId(used, 'taishin:card');
  // A posted row takes the place (and key) of a pending authorisation with the same currency, day, amount and card: in a group
  // the n-th row keeps key n while it moves from pending to unbilled to a statement; only extra authorisations stay pending.
  const groups = new Map();
  for (const t of [...posted, ...pending]) { if (t.date < cutoff) continue; const g = groups.get(t.matchKey) || { s: [], p: [] }; (t.status ? g.p : g.s).push(t); groups.set(t.matchKey, g); }
  for (const [k, g] of groups) {
    [...g.s.map((t, i) => ({ ...t, time: t.time || g.p[i]?.time || '' })), ...g.p.slice(g.s.length)].forEach((t, i) => tx.push({ key: `taishin-card:${k}:${i + 1}`, acct: id, date: t.date, time: t.time, amount: t.amount, currency: t.currency, desc: t.desc, card: t.card, status: t.status }));
  }
  const cards = [...new Set([...posted, ...pending].map(t => t.card).filter(Boolean))].sort();
  const current = bills[0]?.b, limit = loose(summary['OUT-CRLIMIT-PERM']), available = loose(summary['OUT-AVAIL-CREDIT']);
  const statement = current?.amount ?? absNum(summary['OUT-STMT-BALANCE']);
  // What is still owed on the newest statement is known only when the payment overview is for that same statement.
  const remaining = overview && current && overview.period === current.period && overview.statementAmount != null ? Math.max(overview.statementAmount - (overview.paid ?? 0), 0) : undefined;
  const owed = remaining != null ? remaining + unbilled.total : limit != null && available != null ? Math.max(limit - available, 0) : statement != null ? statement + unbilled.total : undefined;
  const a = { id, name: `台新信用卡${cards.length ? `（末四碼 ${cards.join('、')}）` : ''}`, type: 'card', currency: 'TWD' };
  if (owed != null) a.balance = round2(-owed);
  if (current) a.bill = { period: current.period, amount: current.amount, min: current.min, due: current.due, closing: current.closing, paid: remaining != null ? remaining === 0 : current.amount === 0 ? true : undefined };
  accounts.push(a);
}

// ---- login in a visible window (the user types the verification code) ----
async function findLoginFrame(page) {
  for (let i = 0; i < 60; i++) {
    for (const f of page.frames()) {
      const s = await f.evaluate(() => ({ text: document.body?.innerText ?? '', inputs: document.querySelectorAll('input').length })).catch(() => ({ text: '', inputs: 0 }));
      if (s.text.includes('帳戶總覽') || s.inputs >= 4) return f;
    }
    await wait(500);
  }
  return page.mainFrame();
}
// Fills ID, user code and password, then only puts the cursor in the verification-code box. Never types into it or clicks login.
function fillLogin(frame, cfg) {
  return frame.evaluate(values => {
    const inputs = Array.from(document.querySelectorAll('input'));
    const rendered = inputs.filter(i => { const r = i.getBoundingClientRect(); return !i.disabled && i.type !== 'hidden' && r.width > 0 && r.height > 0; });
    const cands = rendered.length >= 4 ? rendered : inputs.filter(i => !i.disabled && i.type !== 'hidden');
    const labelText = i => {
      const explicit = i.id ? document.querySelector(`label[for="${CSS.escape(i.id)}"]`)?.innerText : '';
      const parent = i.parentElement?.innerText ?? '';
      return [i.id, i.name, i.placeholder, i.getAttribute('aria-label'), i.getAttribute('aria-placeholder'), explicit, i.closest('label')?.innerText, parent.length <= 20 ? parent : ''].filter(Boolean).join(' ');
    };
    const setValue = (i, v) => {
      if (!i || !v) return;
      i.focus(); Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(i, v); if (i.value !== v) i.value = v;
      i.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: v, inputType: 'insertText' })); i.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const find = re => cands.find(i => re.test(labelText(i)));
    const password = find(/使用者密碼|password|passwd/i) ?? cands.find(i => i.type === 'password');
    const code = find(/驗證碼|captcha|validate|check.?code/i) ?? cands.find(i => i !== password && i.maxLength >= 4 && i.maxLength <= 8 && (i.inputMode === 'numeric' || i.pattern.includes('\\d')));
    const ids = cands.filter(i => i !== password && i !== code && ['', 'text', 'tel'].includes(i.type));
    const mu = find(/身分證|統一編號|cust(?:omer)?id/i), userId = mu && mu !== password && mu !== code ? mu : ids[0];
    const ma = find(/使用者代(?:號|碼)|登入代(?:號|碼)|user(?:id|code)/i), account = ma && ma !== userId && ma !== password && ma !== code ? ma : ids.find(i => i !== userId);
    setValue(userId, values.userId); setValue(account, values.account); setValue(password, values.password);
    if (code) { code.scrollIntoView({ block: 'center' }); code.focus(); }
    return { userId: !!userId, account: !!account, password: !!password, code: !!code };
  }, { userId: cfg.userId.trim().toUpperCase(), account: cfg.account, password: cfg.password });
}
async function hasValidSession(frame) {
  try { const p = await postJson(frame, API.sessionCheck, {}, REQUIRED_TIMEOUT); return isRecord(p) && p.RESULT !== 'EXPIRED' && hasText(p.DBSESSIONID); } catch { return false; }
}
// The bank frame that holds a logged-in session, or undefined. The bank is asked only once the login form is gone or
// the account overview shows, so the page the user is typing in is left alone.
async function findSessionFrame(page) {
  if (page.isClosed?.()) return undefined;
  const frames = page.frames().filter(f => f.url().startsWith(BANK_ORIGIN));
  const states = await Promise.all(frames.map(f => f.evaluate(() => {
    const shown = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return { form: Array.from(document.querySelectorAll('input[type="password"]')).some(shown), overview: (document.body?.innerText ?? '').includes('帳戶總覽') };
  }).catch(() => null)));
  const formShown = states.some(s => s?.form);
  for (const [i, f] of frames.entries()) { const s = states[i]; if (!s || (formShown && !s.overview)) continue; if (await hasValidSession(f)) return f; }
  return undefined;
}
// After login the bank may show a "please change your password" reminder; close it when it shows, then use that frame.
async function dismissPasswordReminder(page, fallback, log) {
  const end = Date.now() + REMINDER_WAIT_MS;
  while (Date.now() < end) {
    for (const f of page.frames()) {
      if (!f.url().startsWith(BANK_ORIGIN)) continue;
      const state = await f.evaluate(() => {
        const popup = document.getElementById('popupLoginChangePwd'); if (!popup) return 'loading';
        if (popup.classList.contains('active')) return 'reminder';
        return document.cookie.split(';').some(c => c.trim().startsWith('PwdExpired=')) ? 'pending' : 'ready';
      }).catch(() => 'loading');
      if (state === 'ready') return f;
      if (state !== 'reminder') continue;
      const closed = await f.evaluate(() => { const b = document.querySelector('#popupLoginChangePwd.active button[data-action="hide"]'); b?.click(); return !!b; }).catch(() => false);
      if (closed) await f.waitForFunction(() => { const p = document.getElementById('popupLoginChangePwd'); return p && !p.classList.contains('active'); }, { timeout: 5000, polling: 100 }).catch(() => undefined);
      log?.('台新銀行：已關閉登入後的密碼變更提醒');
      return f;
    }
    await wait(200);
  }
  return fallback; // the APIs only need the logged-in cookies, so carry on from the frame that passed the session check
}

const step = (log, s) => log?.(`台新銀行：${s}`);
function requireCredentials(cfg) {
  if (!hasText(cfg?.userId) || !hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('請先執行 node cli.mjs add taishin 儲存台新身分證字號、使用者代號與網銀密碼。', 'TAISHIN_SETUP');
}

// onRaw(raw): called with the bank's own responses before parsing (for output/raw-taishin.json); never gets the login.
// launch is for tests; the default opens a visible Edge window with a throw-away profile.
export function createTaishin({ log, onRaw, launch = launchBankBrowser, loginTimeoutMs = LOGIN_WAIT_MS, full = false, autoLogin } = {}) {
  return {
    id: 'taishin', name: '台新銀行', manual: true,
    async sync(cfg, now = new Date()) {
      requireCredentials(cfg);
      const { browser, page, close } = await launch('taishin', { headless: false, viewport: VIEWPORT });
      try {
        let raw;
        try {
          step(log, '開啟網銀'); await page.goto(RWD_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
          const frame = await findLoginFrame(page), filled = await fillLogin(frame, cfg).catch(() => ({}));
          if (!filled.userId || !filled.account || !filled.password) step(log, '找不到完整的登入欄位，請在視窗中自行輸入身分證字號、使用者代號與網銀密碼');
          log?.('台新銀行：請在剛開啟的 Edge 視窗中輸入圖形驗證碼並按登入（若有密碼提醒請一併關閉，等待最多 3 分鐘）…');
          const session = await (autoLogin ? autoLogin({ page, target: frame, check: () => findSessionFrame(page), filled: Boolean(filled.userId && filled.account && filled.password) }) : waitForManualLogin(browser, () => findSessionFrame(page), { timeoutMs: loginTimeoutMs, label: '台新銀行' }));
          step(log, '登入成功，讀取存款與信用卡（請不要關閉視窗）');
          const ctx = await dismissPasswordReminder(page, session, log);
          const deposits = await fetchDeposits((p, b) => postJson(ctx, p, b), now, { full, log });
          const creditCard = await fetchCreditCard(ctx, log, now, full);
          raw = { deposits, creditCard }; // bank responses only: no ID, user code, password or cookies
        } catch (e) {
          if (e?.needUser || e instanceof BankError) throw e;
          if (browser?.connected === false) throw new NeedUserError('已取消台新銀行登入。', 'LOGIN_CANCELLED');
          throw new BankError(`台新網銀頁面和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`);
        }
        await onRaw?.(raw);
        return parseTaishin(raw, now, { full });
      } finally { await close(); }
    },
  };
}
