// 帳小簿銀行同步 — 國泰世華銀行 (Cathay United Bank) connector, semi-automatic: opens the personal web bank (MyBank) in a visible
// Edge window on this computer and fills in the ID, user code and password. The USER checks them and presses the login button
// by hand, and finishes any picture code, e-mail / SMS one-time code, "未完成正常的登出程序" page or system notice in the window.
// This file never reads, solves or fills in any verification code, never calls the bank's own login handler and never presses
// the login button, and it never sends or types a one-time code or sets up a trusted device. Once the window reaches a logged-in
// address, the TWD deposit, foreign-currency deposit and credit-card pages are read one by one in the same window, the user is
// logged out through the bank's own logout page and the window is closed.
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, © 2026 Kuan-Yin Chen, Zih-Jian Lin):
// apps/worker/src/sources/cathaybk/{connector,protocol}.ts. Changes: local puppeteer-core + a visible Edge window with a manual
// login instead of Cloudflare Browser Run (the automatic login, one-time-code and trusted-device paths were left out on purpose),
// no loans, no stored sessions, no extra npm packages (hashes with node:crypto, hand-written response checks), output in 帳小簿's feed shape.
// See bank-agent/LICENSE-ALLSET.txt.
import { createHash } from 'node:crypto';
import { assertLoginPageAvailable, launchBankBrowser, openLoginPage, waitForManualLogin } from './browser.mjs';
import { arr, BankError, hasText, hhmm, isoDate, isRecord, NeedUserError, num, rec, str, taipeiNow, uniqueId, TEXT_TAIL } from './util.mjs';

export const ORIGIN = 'https://www.cathaybk.com.tw';
export const LOGIN_URL = `${ORIGIN}/MyBank/`;
export const DEPOSIT_OVERVIEW_URL = `${ORIGIN}/OnlineBanking/AcctInq/B0101_DepInq`;
export const FOREIGN_DEPOSIT_OVERVIEW_URL = `${ORIGIN}/OnlineBanking/FAcctInq/R0101_FDepInq`;
export const CREDIT_CARD_OVERVIEW_URL = `${ORIGIN}/OnlineBanking/CQuery/C0101_BillOverview`;
export const CREDIT_CARD_BILL_URL = `${ORIGIN}/OnlineBanking/CQuery/C0102_BillInq`;
export const LOGOUT_URL = `${ORIGIN}/OnlineBanking/Logout/Index`;
export const API = { depositTx: 'B_ACCT_Q_TransferDetail', foreignOverview: 'R_ACCT_Q_OverView', cardStatus: 'C_COM_Q_CardStatus', cardLatestBill: 'C_CardInfo_Q_LatestBill' };
export const LOOKBACK_DAYS = 90;
const INITIAL_DAYS = 30, PERIOD_LABEL = '近 90 天', BILL_MONTHS = 3, MONTHS = 3;
// --full: the longest period the web bank's menu offers, and every statement it lists (at most twelve).
export const LOOKBACK_FULL_DAYS = 365;
const PERIOD_FULL_LABEL = '近 1 年', FULL_BILL_MONTHS = 12;
const LOGIN_WAIT_MS = 180000, LOGIN_FORM_MS = 15000, DIALOG_WAIT_MS = 60000;
const VIEWPORT = { width: 1280, height: 800 };
const LOGIN_FIELDS = ['#CustID', '#UserIdKeyin', '#PasswordKeyin'];

const formatError = what => new BankError(`國泰世華${what}格式已變更，暫時無法同步。`, 'CATHAY_FORMAT');
const sessionEnded = () => Object.assign(new NeedUserError('國泰世華網銀已登出或逾時，請重新執行 node cli.mjs sync cathay。', 'CATHAY_SESSION'), { fatal: true });
const delay = ms => new Promise(r => setTimeout(r, ms));
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
const sha16 = s => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const digitsOnly = v => str(v).replace(/\D/g, '');
const normAcct = v => digitsOnly(v).replace(/^0+/, '');

// ---- small checks ----
// Logged in: /OnlineBanking, /OnlineBanking/... or /MyBank/Quicklinks/Home (case-insensitive, trailing slashes ignored).
export function isCathayAuthenticatedUrl(value) {
  try {
    const p = new URL(str(value)).pathname.replace(/\/+$/, '').toLowerCase();
    return p === '/onlinebanking' || p.startsWith('/onlinebanking/') || p === '/mybank/quicklinks/home';
  } catch { return false; }
}
// Account, card and ID numbers in bank text: only the last four digits stay.
export const maskCathayText = (v, keep = 4) => str(v).replace(/\b[A-Z][12]\d{8}\b/gi, '**********').replace(/\d[\d*-]{6,}\d/g, m => { const d = digitsOnly(m); return d.length >= 6 ? `****${d.slice(-keep)}` : m; }).replace(/\s+/g, ' ').trim();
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
// The last three months including today (Taiwan date, YYYY-MM-DD).
export function cathayCutoff(now = new Date()) {
  const t = taipeiNow(now), y = t.getUTCFullYear(), m = t.getUTCMonth() - MONTHS, last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(t.getUTCDate(), last))).toISOString().slice(0, 10);
}
// The bank returns account numbers with leading zeros: "000012345678901" matches "12345678901".
const matchesAccount = (returned, expected) => { const r = str(returned), e = str(expected); return e.length > 0 && r.endsWith(e) && /^0*$/.test(r.slice(0, -e.length)); };
const isDigits = v => typeof v === 'string' && /^\d+$/.test(v);

// ---- bank API responses ----
// C_COM_Q_CardStatus: 'UnKnow' | 'Valid' | 'Positive' | 'Invalid'. The bank's own page shows a returnCode ending in 702 as
// "no credit card", the same as Invalid. Anything else is an error.
export function parseCathayCardStatus(value) {
  const v = rec(value), s = rec(v.content).cardStatus;
  if (v.returnCode === '0000' && ['UnKnow', 'Valid', 'Positive', 'Invalid'].includes(s)) return s;
  if (typeof v.returnCode === 'string' && v.returnCode.endsWith('702')) return 'Invalid';
  throw new BankError('國泰世華信用卡狀態回應無法辨識，未更新資料。', 'CATHAY_FORMAT');
}

// R_ACCT_Q_OverView → [{ account, currencyCode, balance }] (one account can hold several currencies).
export function parseCathayForeignDeposits(value) {
  const v = rec(value), c = v.content;
  if (v.returnCode !== '0000' || !isRecord(c) || typeof c.isGetDemandAccountSuccess !== 'boolean') throw new BankError('國泰世華外幣活存回應格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
  if (!c.isGetDemandAccountSuccess) throw new BankError('國泰世華外幣活存查詢失敗，未更新資料。', 'CATHAY_FAILED');
  if (c.demandAccounts != null && !Array.isArray(c.demandAccounts)) throw new BankError('國泰世華外幣活存回應格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
  const out = [];
  for (const a of arr(c.demandAccounts)) {
    if (!isRecord(a) || !isDigits(a.account) || (a.details != null && !Array.isArray(a.details))) throw new BankError('國泰世華外幣活存回應格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
    for (const d of arr(a.details)) {
      const balance = typeof d?.balance === 'number' ? d.balance : typeof d?.balance === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(d.balance) ? Number(d.balance) : NaN;
      if (!/^[A-Z]{3}$/.test(str(d?.currencyCode)) || !Number.isFinite(balance)) throw new BankError('國泰世華外幣活存回應格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
      out.push({ account: a.account, currencyCode: d.currencyCode, balance });
    }
  }
  return out;
}

// The B_ACCT_Q_TransferDetail request the page sent: one account (ours) and a period of exactly periodDays days (both ends
// included; one year may also be 366 days, across a leap day).
export function assertCathayDepositQuery(value, accountNumber, periodDays) {
  const f = rec(value)?.content?.queryFilters;
  const one = Array.isArray(f) && f.length === 1 && isRecord(f[0]) ? f[0] : undefined;
  if (!one || !isDigits(one.accountNumber) || !/^\d{4}-\d{2}-\d{2}$/.test(str(one.startDate)) || !/^\d{4}-\d{2}-\d{2}$/.test(str(one.endDate))) throw new BankError('國泰世華存款交易查詢格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
  const start = Date.parse(one.startDate), end = Date.parse(one.endDate), days = (end - start) / 864e5 + 1;
  const wrongPeriod = days !== periodDays && !(periodDays === LOOKBACK_FULL_DAYS && days === LOOKBACK_FULL_DAYS + 1);
  if (!matchesAccount(one.accountNumber, accountNumber) || !Number.isFinite(start) || !Number.isFinite(end) || wrongPeriod) {
    throw new BankError('國泰世華存款交易查詢帳號或期間不符，未更新資料。', 'CATHAY_FORMAT');
  }
}

const TX_STATUS = new Set(['Success', 'NoData', 'Fail']);
// The B_ACCT_Q_TransferDetail response → its detail rows, after checking the code, the account and the query status.
export function parseCathayDepositTransactions(value, accountNumber) {
  const v = rec(value), datas = rec(v.content).datas;
  const ok = v.returnCode === '0000' && Array.isArray(datas) && datas.length > 0
    && datas.every(d => isRecord(d) && isDigits(d.accountNumber) && TX_STATUS.has(d.queryStatus) && Array.isArray(d.details) && d.details.every(isRecord));
  if (!ok) throw new BankError('國泰世華存款交易回應格式無法辨識，未更新資料。', 'CATHAY_FORMAT');
  if (!datas.every(d => matchesAccount(d.accountNumber, accountNumber))) throw new BankError('國泰世華存款交易回應帳號不符，未更新資料。', 'CATHAY_FORMAT');
  if (datas.some(d => d.queryStatus === 'Fail')) throw new BankError('國泰世華存款交易查詢失敗，未更新資料。', 'CATHAY_FAILED');
  if (datas.some(d => d.queryStatus === 'NoData' && d.details.length > 0)) throw new BankError('國泰世華存款交易狀態與明細不符，未更新資料。', 'CATHAY_FORMAT');
  return datas.flatMap(d => d.details);
}

// ---- credit cards ----
// C0101 page text → overview. cardDetected only when 「卡片末四碼：1234」 is on the page.
export function parseCathayCardOverview(text) {
  const t = str(text), amt = s => (s === undefined ? 0 : Number(s.replace(/[^\d]/g, '')) || 0);
  const last4 = t.match(/卡片末四碼[：:]\s*(\d{4})/)?.[1] ?? '';
  const cardNameLine = t.match(/([^\n]+?(?:MasterCard|VISA|JCB|銀聯)[^\n]*)/i)?.[1]?.trim();
  const due = t.match(/繳款截止日[\s\S]{0,10}?(\d{4}[/-]\d{2}[/-]\d{2})/)?.[1];
  const noPaymentNeeded = t.includes('無需繳費');
  // The page shows the latest statement as 「臺幣帳單 TWD 12,345」 without an 應繳金額 label; the older wording comes first.
  const unpaid = noPaymentNeeded ? undefined : (t.match(/(?:應繳|未繳)(?:金額|餘額)?[\s\S]{0,20}?(?:TWD\s*)?([\d,]+)/) ?? t.match(/臺幣帳單\s*(?:TWD\s*)?([\d,]+)/))?.[1];
  return {
    cardDetected: Boolean(last4), last4, cardName: last4 ? `國泰信用卡 末四碼 ${last4}` : cardNameLine ? maskCathayText(cardNameLine) : '國泰信用卡',
    creditLimit: amt(t.match(/永久信用額度\s*(?:TWD\s*)?([\d,]+)/)?.[1]), availableCredit: amt(t.match(/剩餘可用額度[\s\S]{0,20}?(?:TWD\s*)?([\d,]+)/)?.[1]),
    unpaidAmount: noPaymentNeeded ? 0 : amt(unpaid), paymentDueDate: due ? isoDate(due) : undefined, noPaymentNeeded,
  };
}
const NO_CARD = /(?:無|未持有|尚未持有|沒有|查無)(?:任何)?(?:有效)?(?:之)?(?:本行)?信用卡|非(?:本行)?(?:信用卡)?持卡人|無有效卡|查無卡片/;
export const isCathayNoCardPage = text => NO_CARD.test(str(text).replace(/\s+/g, '')) || (/信用卡(?:帳戶)?總覽/.test(str(text)) && /立即(?:線上)?辦卡/.test(str(text)));

// "2026-11-15", "2026/11/15", "20261115", "2026-11-15T00:00:00+08:00" → "2026-11-15".
function billDate(value) {
  const m = /^(\d{4})(?:[-/](\d{1,2})[-/](\d{1,2})|(\d{2})(\d{2}))(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(str(value).trim());
  if (!m) return undefined;
  const y = Number(m[1]), mo = Number(m[2] ?? m[4]), d = Number(m[3] ?? m[5]), x = new Date(Date.UTC(y, mo - 1, d));
  if (x.getUTCFullYear() !== y || x.getUTCMonth() !== mo - 1 || x.getUTCDate() !== d) return undefined;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// An API envelope ({ success, returnCode, content }) → content; an already-unwrapped record stays as it is.
function apiContent(value) {
  if (!isRecord(value)) return undefined;
  if (!('content' in value)) return value;
  return value.success === true && value.returnCode === '0000' && isRecord(value.content) ? value.content : undefined;
}
const nonNegative = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

// The current statement per currency from C_BILL_Q_RecentBillInfo (amounts), C_BILL_Q_BillInfo (minimum payment) and
// C_CardInfo_Q_LatestBill (due date, TWD payment status) → [{ currency, period, closingDate, statementAmount, minimumPayment, paidAmount, isPaid, dueDate }].
export function parseCathayCurrentBills(recentBillInfoValue, billInfoValue, latestBillValue) {
  const recent = apiContent(recentBillInfoValue), info = apiContent(billInfoValue), latest = apiContent(latestBillValue);
  const rows = arr(info?.currencyBillInfoList).filter(isRecord), closingDate = billDate(recent?.recentBillDate);
  if (!closingDate) return [];
  const dueDate = billDate(latest?.dueDate), twdPayStatus = rec(latest?.twdBillDetail).payBillStatus;
  const summaries = [];
  if (isRecord(recent?.twBillInfo)) summaries.push(['TWD', recent.twBillInfo]);
  const foreign = recent?.foreignBillInfo, fc = rec(foreign).currency;
  if (isRecord(foreign) && /^[A-Z]{3}$/.test(str(fc)) && fc !== 'TWD' && rows.some(r => r.currency === fc && r.currencyDataType === fc)) summaries.push([fc, foreign]);
  return summaries.map(([currency, s]) => {
    const match = rows.filter(r => r.currency === currency && r.currencyDataType === currency), row = match.length === 1 ? match[0] : undefined;
    const unpaid = nonNegative(s.unPaidAmount), paidAmount = nonNegative(s.paidAmount);
    const isPaid = currency === 'TWD' && twdPayStatus === 'Payed' ? (unpaid !== undefined && unpaid > 0 ? undefined : true) : unpaid !== undefined && unpaid > 0 ? false : undefined;
    return {
      currency, period: closingDate.slice(0, 7), closingDate, statementAmount: unpaid !== undefined && paidAmount !== undefined ? round2(unpaid + paidAmount) : undefined,
      minimumPayment: nonNegative(row?.currentMinPaymentAmount), paidAmount, isPaid, dueDate: currency === 'TWD' ? dueDate : undefined,
    };
  });
}
// C_BILL_Q_HistoryBillList rows → TWD statements. A row after the current closing date without an amount is not out yet.
export function parseCathayHistoryBills(bills, recentBillDate) {
  const anchor = billDate(recentBillDate), out = [];
  for (const b of arr(bills).filter(isRecord)) {
    const closingDate = billDate(b.billDate); if (!closingDate) continue;
    const statementAmount = typeof b.twdAmount === 'number' && Number.isFinite(b.twdAmount) ? b.twdAmount : undefined;
    if (anchor && closingDate > anchor && statementAmount === undefined) continue;
    out.push({ currency: 'TWD', period: closingDate.slice(0, 7), closingDate, statementAmount });
  }
  return out;
}
// The current statements replace the history row of the same currency and period (keeping the history amount if they lack one).
export function mergeCathayCurrentBills(historyBills, currentBills) {
  const merged = arr(historyBills).map(b => ({ ...b }));
  for (const c of arr(currentBills)) {
    const i = merged.findIndex(b => b.currency === c.currency && b.period === c.period);
    if (i < 0) merged.push({ ...c }); else merged[i] = { ...merged[i], ...c, statementAmount: c.statementAmount ?? merged[i].statementAmount };
  }
  return merged;
}

// ---- parsing into 帳小簿's feed shape ----
// raw: { deposits?: { accounts: [{ acctNo, accountTypeName, balance, availableBalance, currency }], transactions: [{ acctNo, response }] },
// foreignDeposits?: R_ACCT_Q_OverView response, card?: { hasCreditCard: false } | { hasCreditCard: true, overviewText?, latestBill?,
// recentBillInfo?, billInfo?, allBills?, monthDetails? } }. A part that does not parse only drops its own data.
export function parseCathay(raw, now = new Date(), { full = false } = {}) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], errors = [], cutoff = full ? '' : cathayCutoff(now);
  const attempt = fn => { try { return fn(); } catch (e) { if (!(e instanceof BankError)) throw e; errors.push(e); return undefined; } };
  const ids = new Map(), dep = rec(p.deposits);
  for (const a of arr(dep.accounts).filter(isRecord)) {
    const n = normAcct(a.acctNo); if (!n || ids.has(n) || typeof a.balance !== 'number') continue;
    const last4 = digitsOnly(a.acctNo).slice(-4), type = str(a.accountTypeName).trim(), id = uniqueId(used, `cathay:dep:${last4}`);
    ids.set(n, id);
    accounts.push({ id, name: `${type ? (type.startsWith('國泰') ? type : `國泰${type}`) : '國泰臺幣活存'} 末四碼 ${last4}`, type: 'bank', currency: 'TWD', balance: a.balance });
  }
  if (p.foreignDeposits !== undefined) {
    for (const f of attempt(() => parseCathayForeignDeposits(p.foreignDeposits)) ?? []) {
      const last4 = f.account.slice(-4);
      accounts.push({ id: uniqueId(used, `cathay:dep:${last4}:${f.currencyCode}`), name: `國泰外幣活存（${f.currencyCode}） 末四碼 ${last4}`, type: 'bank', currency: f.currencyCode, balance: f.balance });
    }
  }
  for (const e of arr(dep.transactions).filter(isRecord)) {
    const n = normAcct(e.acctNo), acct = ids.get(n); if (!acct) continue;
    const details = attempt(() => parseCathayDepositTransactions(e.response, digitsOnly(e.acctNo))); if (!details) continue;
    const occ = new Map(), cur = 'TWD';
    for (const d of details) {
      const source = d.txnDateTime ?? d.accountDate, date = isoDate(source); if (!date || date < cutoff) continue;
      const income = num(d.incomeAmt) ?? 0, expend = num(d.expendAmt) ?? 0;
      const amount = income > 0 ? round2(income) : expend > 0 ? round2(-expend) : 0; if (amount === 0) continue;
      const time = d.txnDateTime ? hhmm(d.txnDateTime) : '', memo = maskCathayText(d.memo, TEXT_TAIL);
      const desc = maskCathayText(d.description, TEXT_TAIL) || memo || '國泰世華交易', keyDesc = maskCathayText(d.description) || maskCathayText(d.memo) || '國泰世華交易';
      const identity = [n, cur, date, time, amount.toFixed(2), keyDesc].join('|'), o = (occ.get(identity) ?? 0) + 1; occ.set(identity, o);
      const t = { key: `cathay-dep:${sha16(identity)}:${o}`, acct, date, time, amount, currency: cur, desc };
      if (memo && memo !== desc) t.party = memo; tx.push(t);
    }
  }
  if (isRecord(p.card) && p.card.hasCreditCard !== false) parseCard(p.card, used, accounts, tx, cutoff);
  if (!accounts.length && errors.length) throw errors[0];
  return { accounts, tx };
}

function parseCard(c, used, accounts, tx, cutoff) {
  const parsed = c.overviewText === undefined ? undefined : parseCathayCardOverview(c.overviewText), overview = parsed?.cardDetected ? parsed : undefined;
  const recent = apiContent(c.recentBillInfo);
  const bills = mergeCathayCurrentBills(parseCathayHistoryBills(c.allBills, recent?.recentBillDate), parseCathayCurrentBills(c.recentBillInfo, c.billInfo, c.latestBill));
  const months = arr(c.monthDetails).filter(isRecord);
  if (!overview && !bills.length && !months.length) return;
  const id = uniqueId(used, 'cathay:card');
  const a = { id, name: overview?.last4 ? `國泰信用卡（末四碼 ${overview.last4}）` : (overview?.cardName || '國泰信用卡'), type: 'card', currency: 'TWD' };
  // Negative: still owed on the latest statement.
  const unpaid = nonNegative(rec(recent?.twBillInfo).unPaidAmount) ?? overview?.unpaidAmount;
  if (unpaid !== undefined) a.balance = overview?.noPaymentNeeded && unpaid === 0 ? 0 : round2(-unpaid) || 0;
  const twd = bills.filter(b => b.currency === 'TWD').sort((x, y) => y.period.localeCompare(x.period)), latest = twd[0];
  if (latest) {
    let paid = latest.isPaid; if (paid === undefined && overview?.noPaymentNeeded) paid = true;
    a.bill = { period: latest.period, amount: latest.statementAmount, min: latest.minimumPayment, due: latest.dueDate ?? overview?.paymentDueDate, closing: latest.closingDate, paid };
  }
  accounts.push(a);
  const occ = new Map();
  for (const m of months) {
    for (const section of arr(m.sections).filter(isRecord)) {
      if (section.detailType === 'LastBillAmount') continue; // the previous statement's carried-forward total
      for (const trade of arr(section.tradeData).filter(isRecord)) {
        const date = isoDate(trade.consumeDate ?? m.billDate), bankAmount = num(trade.amount);
        if (!date || bankAmount === undefined || date < cutoff || bankAmount === 0) continue;
        // On the statement spending is positive and payments / refunds negative: spending becomes an outflow.
        const amount = round2(-bankAmount), desc = maskCathayText(trade.transDesc) || '國泰信用卡消費';
        const identity = [date, amount.toFixed(2), desc].join('|'), o = (occ.get(identity) ?? 0) + 1; occ.set(identity, o);
        tx.push({ key: `cathay-card:${sha16(identity)}:${o}`, acct: id, date, time: '', amount, currency: 'TWD', desc });
      }
    }
  }
}

// ---- functions that run inside the bank's pages (self-contained: no outside variables) ----
// Fills ID, user code and password on the MyBank login form. Nothing else: the user checks them and presses login.
function pageFillLogin(values) {
  const fields = [['#CustID', values.userId], ['#UserIdKeyin', values.account], ['#PasswordKeyin', values.password]];
  const inputs = fields.map(([sel]) => document.querySelector(sel));
  if (inputs.some(i => !i)) return false;
  fields.forEach(([, value], i) => {
    const input = inputs[i]; input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return true;
}
function pageHasAccountButtons() { return Array.from(document.querySelectorAll('button')).some(b => /^\d{10,}$/.test((b.textContent || '').trim())); }
// B0101: each TWD account is a button with its number; the row around it shows "$balance" (and "$available").
function pageScrapeDomAccounts() {
  const accounts = [], seen = new Set(); let unparsedCount = 0;
  for (const btn of Array.from(document.querySelectorAll('button'))) {
    const text = (btn.textContent || '').trim(); if (!/^\d{10,}$/.test(text) || seen.has(text)) continue;
    seen.add(text); let parsed = false, el = btn;
    for (let i = 0; i < 10; i++) {
      el = el && el.parentElement; if (!el) break;
      const row = (el.innerText || '').trim();
      if (row.includes('$') && row.length < 200) {
        const amounts = Array.from(row.matchAll(/\$\s*([\d,]+(?:\.\d+)?)/g)).map(m => Number(m[1].replace(/,/g, '')));
        if (!amounts.length || !Number.isFinite(amounts[0])) break; // "$—" is not 0
        accounts.push({ acctNo: text, accountTypeName: (row.split(text)[0] || '').replace(/[●\s]+/g, ' ').trim(), balance: amounts[0], availableBalance: amounts[1], currency: 'TWD' });
        parsed = true; break;
      }
    }
    if (!parsed) unparsedCount += 1;
  }
  return { accounts, unparsedCount };
}
function pageClickAccountButton(acctNo) {
  const b = Array.from(document.querySelectorAll('button')).find(x => (x.textContent || '').trim() === acctNo);
  if (b) b.click(); return Boolean(b);
}
function pageClickQueryButton() {
  const b = Array.from(document.querySelectorAll('button')).find(x => (x.textContent || '').trim() === '查詢');
  if (b) b.click(); return Boolean(b);
}
// Marks the account or period menu (react-select comboboxes) so it can be focused.
function pageMarkCombobox(kind) {
  for (const input of Array.from(document.querySelectorAll("input[role='combobox']"))) {
    let control = input.parentElement;
    for (let depth = 0; depth < 5 && control; depth++) {
      const label = (control.innerText || '').replace(/\s+/g, '');
      if (!label) { control = control.parentElement; continue; }
      if (kind === 'period' ? /^近\d+(?:天|個?月|年)$/.test(label) : /\d{10,}/.test(label)) {
        input.dataset.cathayCombobox = kind; control.dataset.cathayComboboxControl = kind; return true;
      }
      break;
    }
  }
  return false;
}
function pageHasOptions() { return document.querySelectorAll("[role='option'], [id*='-option-']").length > 0; }
function pageSelectOption(kind, match) {
  const option = Array.from(document.querySelectorAll("[role='option'], [id*='-option-']")).find(el => {
    const text = (el.textContent || '').replace(/\s+/g, '');
    return kind === 'account' ? (text.match(/\d{10,}/) || [])[0] === match : text === match.replace(/\s+/g, '');
  });
  if (option) option.click(); return Boolean(option);
}
function pageComboboxShows(kind, match) {
  const text = (document.querySelector(`[data-cathay-combobox-control="${kind}"]`)?.innerText || '').replace(/\s+/g, '');
  return kind === 'account' ? (text.match(/\d{10,}/) || [])[0] === match : text === match.replace(/\s+/g, '');
}
// A notice (e.g. 系統維護公告) may cover the detail page's menus. Only an acknowledge / close button is pressed, and never on
// a dialog about login, devices, verification, authorization, takeover, passwords or transfers. Returns no dialog text; when
// no button is recognised, only a few short button labels (without long numbers) for the log.
function pageDismissDetailDialog() {
  const dialog = Array.from(document.querySelectorAll("[role='dialog'], [aria-modal='true'], .modal.show, .modal.in")).find(el => el.offsetParent !== null);
  if (!dialog) return null;
  if (/登入|裝置|驗證|授權|接管|密碼|轉帳/.test((dialog.innerText || '').replace(/\s+/g, ''))) return { clicked: false, blocked: true };
  // in order of preference: closing or postponing first, then agreeing, and "never remind me again" last
  const allowed = ['我知道了', '知道了', '關閉', '我已了解', '了解', '下次再提醒', '略過', '×', '✕', '✖', 'X', 'x', 'close', 'Close', '取消', '確定', '確認', '好', '好的', 'OK', 'ok', 'Ok', '不再提醒'];
  const textOf = b => (b.innerText || '').replace(/\s+/g, ''), labelOf = b => (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, '');
  const buttons = Array.from(dialog.querySelectorAll("button, a, [role='button']"));
  let button; for (const word of allowed) if ((button = buttons.find(b => labelOf(b) === word))) break;
  // a close icon: no text, or a single symbol
  button ??= Array.from(dialog.querySelectorAll('button.close, [aria-label*="close" i], [aria-label*="關閉"], .modal-header button, .close-btn'))
    .find(b => /^(?:[^\p{L}\p{N}?？])?$/u.test(textOf(b)));
  if (!button) return { clicked: false, blocked: false, buttons: buttons.map(b => labelOf(b).replace(/\d(?:[-*]?\d){3,}/g, '').slice(0, 12)).filter(Boolean).slice(0, 4) };
  button.click(); return { clicked: true, blocked: false };
}
// Would a mouse click on the menu land on something covering it (an overlay, a dialog's button) instead?
function pageComboboxCovered(kind) {
  const control = document.querySelector(`[data-cathay-combobox-control="${kind}"]`); if (!control) return false;
  control.scrollIntoView({ block: 'center' });
  const r = control.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return Boolean(top) && !control.contains(top);
}
function pageNoDialog() { return !Array.from(document.querySelectorAll("[role='dialog'], [aria-modal='true'], .modal.show, .modal.in")).some(el => el.offsetParent !== null); }
function pageHasCardLast4() { return /卡片末四碼[：:]\s*\d{4}/.test(document.body?.innerText || ''); }
function pageBodyText() { return document.body?.innerText || ''; }
// C0102: asks the bank's page for a short-lived JWT (POST /MyBank/Customized/GetJWT) and calls the card bill APIs with it.
// The token and customer id stay inside this function: only the bill data is returned, and the full autopay account never
// leaves the page.
async function pageReadCardBills(maxMonths) {
  const post = (url, headers, body) => new Promise(resolve => {
    const xhr = new XMLHttpRequest(); xhr.open('POST', url); xhr.withCredentials = true;
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.onload = () => { try { resolve(JSON.parse(xhr.responseText)); } catch { resolve(null); } };
    xhr.onerror = () => resolve(null); xhr.send(body);
  });
  const jwt = await post('/MyBank/Customized/GetJWT', {}, null);
  const token = jwt && jwt.Data && typeof jwt.Data.JwtToken === 'string' ? jwt.Data.JwtToken : '', customerId = jwt && jwt.Data ? jwt.Data.CustomerId : '';
  if (!token) return null;
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const functionSeqNo = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${crypto.randomUUID()}`;
  const call = (endpoint, extra = {}) => post(`/OnlineBankingApi/ClientCard/Api/ClientCard/${endpoint}`, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify({ functionSeqNo, content: { customerId, ...extra } }));
  const content = v => (v && v.success === true && v.returnCode === '0000' && v.content && typeof v.content === 'object' && !Array.isArray(v.content) ? v.content : null);
  const n = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const summary = v => (v && typeof v === 'object' && !Array.isArray(v) ? { unPaidAmount: n(v.unPaidAmount), paidAmount: n(v.paidAmount), currency: typeof v.currency === 'string' ? v.currency : null, autoDebitStatus: typeof v.autoDebitStatus === 'string' ? v.autoDebitStatus : null } : null);
  const recent = content(await call('C_BILL_Q_RecentBillInfo'));
  const recentBillInfo = recent ? { recentBillDate: typeof recent.recentBillDate === 'string' ? recent.recentBillDate : null, twBillInfo: summary(recent.twBillInfo), foreignBillInfo: summary(recent.foreignBillInfo) } : null;
  const info = content(await call('C_BILL_Q_BillInfo'));
  const billInfo = { currencyBillInfoList: (Array.isArray(info && info.currencyBillInfoList) ? info.currencyBillInfoList : []).filter(r => r && typeof r === 'object')
    .map(r => ({ currency: typeof r.currency === 'string' ? r.currency : null, currencyDataType: typeof r.currencyDataType === 'string' ? r.currencyDataType : null, currentMinPaymentAmount: n(r.currentMinPaymentAmount) })) };
  const history = await call('C_BILL_Q_HistoryBillList');
  const allBills = (Array.isArray(history && history.content && history.content.historyBillInfoList) ? history.content.historyBillInfoList : []).filter(b => b && typeof b === 'object').slice(0, maxMonths)
    .map(b => ({ billDate: b.billDate, twdAmount: n(b.twdAmount), billStatus: b.billStatus }));
  const monthDetails = [];
  for (const b of allBills) {
    const detail = await call('C_BILL_Q_RecentBillDetail', { billDate: b.billDate });
    monthDetails.push({ billDate: b.billDate, twdAmount: b.twdAmount, sections: Array.isArray(detail && detail.content && detail.content.twdBillDetailInfo) ? detail.content.twdBillDetailInfo : [] });
  }
  return { recentBillInfo, billInfo, allBills, monthDetails };
}

// ---- steps after login. s: { page, browser, log, pollMs, pageTimeoutMs, queryTimeoutMs, optionalTimeoutMs, settleQuietMs, settleTimeoutMs, billSettleMs, dialogWaitMs } ----
const BROWSER_GONE = /Target closed|Session closed|Connection closed|WebSocket is not open|browser has disconnected|Browser closed|frame was detached/i;
// Logged out (the bank's /Logout/ page): stop the whole sync at once.
function assertNotLoggedOut(page) { if (str(page.url()).toLowerCase().includes('/logout/')) throw sessionEnded(); }
function assertOpen(s) { if (s.browser?.connected === false) throw new NeedUserError('已取消國泰世華銀行同步（視窗已關閉）。', 'LOGIN_CANCELLED'); }
async function open(s, url) {
  await s.page.goto(url, { waitUntil: 'domcontentloaded', timeout: s.pageTimeoutMs });
  assertNotLoggedOut(s.page);
}
// Runs action() and waits for the first POST response of each API it sends (registered before the action, so an older
// response never counts). Required APIs must answer within queryTimeoutMs; optional ones are given optionalTimeoutMs.
async function readQueryResponses(s, required, optional, action) {
  const { page } = s, apis = [...required, ...optional], requests = new Map(), responses = new Map();
  const onRequest = r => { if (r.method() !== 'POST') return; const api = apis.find(a => str(r.url()).includes(a)); if (api && !requests.has(api)) requests.set(api, r); };
  const onResponse = res => { for (const [api, r] of requests) if (!responses.has(api) && res.request() === r) responses.set(api, res); };
  page.on('request', onRequest); page.on('response', onResponse);
  try {
    await action();
    const start = Date.now();
    for (;;) {
      assertNotLoggedOut(page); assertOpen(s);
      const missing = required.filter(a => !responses.has(a)), waited = Date.now() - start;
      if (!missing.length && (optional.every(a => responses.has(a)) || waited >= s.optionalTimeoutMs)) return responses;
      if (missing.length && waited >= s.queryTimeoutMs) throw new BankError(`國泰世華查詢沒有在期限內回應（${missing.join('、')}）。`, 'CATHAY_TIMEOUT');
      await delay(s.pollMs);
    }
  } finally { page.off('request', onRequest); page.off('response', onResponse); }
}
const responseJson = async (res, what) => {
  if (res.status() !== 200) throw new BankError(`國泰世華${what}查詢失敗，未更新資料。`, 'CATHAY_FAILED');
  try { return await res.json(); } catch { throw new BankError(`國泰世華${what}回應不是有效 JSON，未更新資料。`, 'CATHAY_FORMAT'); }
};
async function readDepositQuery(s, acctNo, periodDays, action) {
  const res = (await readQueryResponses(s, [API.depositTx], [], action)).get(API.depositTx);
  let body; try { body = JSON.parse(res.request().postData() ?? ''); } catch { throw new BankError('國泰世華存款交易查詢不是有效 JSON，未更新資料。', 'CATHAY_FORMAT'); }
  assertCathayDepositQuery(body, acctNo, periodDays);
  const json = await responseJson(res, '存款交易');
  parseCathayDepositTransactions(json, acctNo);
  return json;
}
// Choosing a menu option makes the page send its own queries: wait until those have finished and the page is quiet.
async function settleCathayDepositSelectors(s, action) {
  const { page } = s, pending = new Set(); let last = Date.now(), failed = false;
  const onRequest = r => { if (r.method() === 'POST' && str(r.url()).includes(API.depositTx)) { pending.add(r); last = Date.now(); } };
  const onFinished = r => { if (pending.delete(r)) last = Date.now(); };
  const onFailed = r => { if (pending.has(r)) failed = true; onFinished(r); };
  page.on('request', onRequest); page.on('requestfinished', onFinished); page.on('requestfailed', onFailed);
  try {
    await action();
    const end = Date.now() + s.settleTimeoutMs;
    while (pending.size > 0 || Date.now() - last < s.settleQuietMs) {
      if (Date.now() >= end) throw new BankError('國泰世華存款選單查詢尚未完成，未更新資料。', 'CATHAY_TIMEOUT');
      assertOpen(s); await delay(s.pollMs);
    }
    assertNotLoggedOut(page);
    if (failed) throw new BankError('國泰世華存款選單查詢失敗，未更新資料。', 'CATHAY_FAILED');
  } finally { page.off('request', onRequest); page.off('requestfinished', onFinished); page.off('requestfailed', onFailed); }
}
// A notice that must not or cannot be closed here is left to the user: wait until it is gone from the window.
async function dismissCathayDetailDialog(s) {
  const r = await s.page.evaluate(pageDismissDetailDialog);
  if (!r) return;
  if (r.clicked) {
    s.log?.('國泰世華銀行：明細頁有公告，已按關閉');
    await s.page.waitForFunction(pageNoDialog, { timeout: 5000 }).catch(() => { throw new BankError('國泰世華明細頁公告未能關閉，未更新資料。', 'CATHAY_DIALOG'); });
    return;
  }
  const seconds = Math.ceil(s.dialogWaitMs / 1000), found = arr(r.buttons).length ? `，畫面上的按鈕：${r.buttons.join('、')}` : '';
  s.log?.(`國泰世華銀行：明細頁有公告（${r.blocked ? '內容涉及登入或驗證，不會替你操作，請在視窗中關閉或處理' : `找不到可關閉的按鈕${found}；請在視窗中關閉`}，等待最多 ${seconds} 秒）…`);
  const end = Date.now() + s.dialogWaitMs;
  for (;;) {
    assertOpen(s); assertNotLoggedOut(s.page);
    // the page may be reloading while the user handles the notice: ask again
    if (await s.page.evaluate(pageNoDialog).catch(e => { if (BROWSER_GONE.test(str(e?.message))) throw e; return false; })) return;
    if (Date.now() >= end) throw new BankError('國泰世華明細頁公告尚未關閉，已逾時。', 'CATHAY_DIALOG');
    await delay(s.pollMs);
  }
}
async function chooseCathayComboboxOption(s, kind, expected) {
  const { page } = s;
  if (!(await page.evaluate(pageMarkCombobox, kind))) throw new BankError('國泰世華交易頁面找不到帳號或期間選單，未更新資料。', 'CATHAY_FORMAT');
  await dismissCathayDetailDialog(s);
  await page.focus(`[data-cathay-combobox="${kind}"]`);
  await page.keyboard.press('ArrowDown'); // opens the menu (an account / period list, not a login control)
  try { await page.waitForFunction(pageHasOptions, { timeout: 4000 }); } catch {
    // a late notice may have taken the focus: close it, then open the same menu with the mouse
    await dismissCathayDetailDialog(s);
    if ((await page.evaluate(pageComboboxCovered, kind)) !== true) await page.click(`[data-cathay-combobox-control="${kind}"]`);
    await page.waitForFunction(pageHasOptions, { timeout: 5000 });
  }
  if (!(await page.evaluate(pageSelectOption, kind, expected))) throw new BankError('國泰世華交易頁面找不到指定帳號或期間，未更新資料。', 'CATHAY_FORMAT');
  await page.waitForFunction(pageComboboxShows, { timeout: 5000 }, kind, expected);
}

async function scrapeDeposits(s) {
  const { page } = s;
  await open(s, DEPOSIT_OVERVIEW_URL);
  try { await page.waitForFunction(pageHasAccountButtons, { timeout: 15000 }); } catch (e) {
    assertNotLoggedOut(page); if (BROWSER_GONE.test(str(e?.message))) throw e;
    throw new BankError('國泰世華存款總覽沒有載入帳戶清單，未更新資料。', 'CATHAY_FORMAT');
  }
  const { accounts, unparsedCount } = rec(await page.evaluate(pageScrapeDomAccounts));
  if (unparsedCount > 0) throw new BankError('國泰世華存款總覽有帳戶無法讀取餘額，未更新資料。', 'CATHAY_FORMAT');
  const list = arr(accounts), transactions = []; let onDetail = false;
  const period = s.full ? PERIOD_FULL_LABEL : PERIOD_LABEL, days = s.full ? LOOKBACK_FULL_DAYS : LOOKBACK_DAYS;
  for (const acct of list) {
    let initialResponse; // this account's 30 days, kept in case the longer period cannot be read
    try {
      if (!onDetail) {
        // The detail page sends its own 30-day query when it opens: take that one first.
        initialResponse = await readDepositQuery(s, acct.acctNo, INITIAL_DAYS, async () => {
          if (!(await page.evaluate(pageClickAccountButton, acct.acctNo))) throw new BankError('國泰世華存款帳戶無法開啟，未更新資料。', 'CATHAY_FORMAT');
          await page.waitForSelector("input[role='combobox']", { timeout: 15000 });
        });
        onDetail = true;
        await settleCathayDepositSelectors(s, () => chooseCathayComboboxOption(s, 'period', period));
      } else {
        // Stay on the detail page: reopening the overview can end the session.
        await settleCathayDepositSelectors(s, async () => { await chooseCathayComboboxOption(s, 'account', acct.acctNo); await chooseCathayComboboxOption(s, 'period', period); });
      }
      if (s.full) s.log?.(`國泰世華銀行：查詢臺幣帳戶末四碼 ${str(acct.acctNo).slice(-4)}：${period}`);
      const response = await readDepositQuery(s, acct.acctNo, days, async () => {
        if (!(await page.evaluate(pageClickQueryButton))) throw new BankError('國泰世華存款交易查詢按鈕不存在，未更新資料。', 'CATHAY_FORMAT');
      });
      transactions.push({ acctNo: acct.acctNo, response });
    } catch (e) {
      if (e?.needUser || e?.fatal || s.browser?.connected === false || BROWSER_GONE.test(str(e?.message))) throw e;
      const why = e instanceof BankError ? e.message : `${str(e?.name || 'Error')}${e?.message ? `: ${maskCathayText(e.message).slice(0, 80)}` : ''}`;
      const who = `臺幣帳戶末四碼 ${str(acct.acctNo).slice(-4)}`;
      if (initialResponse) {
        s.log?.(`國泰世華銀行：${who} 查詢「${period}」失敗，改用開啟明細頁時的近 ${INITIAL_DAYS} 天交易（${why}）`);
        transactions.push({ acctNo: acct.acctNo, response: initialResponse });
      } else s.log?.(`國泰世華銀行：${who} 的交易明細讀取失敗，已略過（${why}）`);
    }
  }
  return { accounts: list, transactions };
}

async function scrapeForeignDeposits(s) {
  const res = (await readQueryResponses(s, [API.foreignOverview], [], () => open(s, FOREIGN_DEPOSIT_OVERVIEW_URL))).get(API.foreignOverview);
  const json = await responseJson(res, '外幣活存');
  parseCathayForeignDeposits(json);
  return json;
}

async function scrapeCreditCards(s) {
  const { page } = s;
  const got = await readQueryResponses(s, [API.cardStatus], [API.cardLatestBill], () => open(s, CREDIT_CARD_OVERVIEW_URL));
  const status = parseCathayCardStatus(await responseJson(got.get(API.cardStatus), '信用卡狀態'));
  if (status === 'Invalid') { s.log?.('國泰世華銀行：沒有信用卡，略過信用卡帳單'); return { hasCreditCard: false }; }
  const lb = got.get(API.cardLatestBill), latestJson = lb?.status() === 200 ? await lb.json().catch(() => null) : null, latest = apiContent(latestJson);
  await page.waitForFunction(pageHasCardLast4, { timeout: 15000 }).catch(() => undefined);
  assertNotLoggedOut(page);
  const overviewText = str(await page.evaluate(pageBodyText));
  if (!parseCathayCardOverview(overviewText).cardDetected) {
    if (isCathayNoCardPage(overviewText)) { s.log?.('國泰世華銀行：沒有信用卡，略過信用卡帳單'); return { hasCreditCard: false }; }
    throw new BankError('國泰世華信用卡總覽無法辨識，未更新資料。', 'CATHAY_FORMAT');
  }
  const card = { hasCreditCard: true, overviewText, latestBill: latest ? { dueDate: latest.dueDate, twdBillDetail: { payBillStatus: rec(latest.twdBillDetail).payBillStatus } } : undefined };
  await open(s, CREDIT_CARD_BILL_URL);
  await delay(s.billSettleMs);
  if (s.full) s.log?.(`國泰世華銀行：查詢最多 ${FULL_BILL_MONTHS} 期信用卡帳單`);
  const bills = await page.evaluate(pageReadCardBills, s.full ? FULL_BILL_MONTHS : BILL_MONTHS);
  assertNotLoggedOut(page);
  if (!isRecord(bills)) { s.log?.('國泰世華銀行：信用卡帳單資料暫時無法取得，只更新總覽'); return card; }
  return { ...card, recentBillInfo: bills.recentBillInfo, billInfo: bills.billInfo, allBills: arr(bills.allBills), monthDetails: arr(bills.monthDetails) };
}

async function fetchCathay(s) {
  // One failing part is logged and skipped; a session that ended or a closed window stops the whole sync.
  const attempt = async (what, fn) => {
    try { assertNotLoggedOut(s.page); return await fn(); } catch (e) {
      if (e?.needUser || e?.fatal || s.browser?.connected === false || BROWSER_GONE.test(str(e?.message))) throw e;
      s.log?.(`國泰世華銀行：${what}讀取失敗，已略過（${e instanceof BankError ? e.message : str(e?.name || 'Error')}）`); return undefined;
    }
  };
  const deposits = await attempt('臺幣存款', () => scrapeDeposits(s));
  const foreignDeposits = await attempt('外幣活存', () => scrapeForeignDeposits(s));
  const card = await attempt('信用卡', () => scrapeCreditCards(s));
  if (!deposits?.accounts.length && foreignDeposits === undefined && !(card && card.hasCreditCard !== false)) {
    throw new BankError('國泰世華銀行沒有讀到任何存款或信用卡資料，可能是網銀改版，請稍後再試。', 'CATHAY_EMPTY');
  }
  return { deposits, foreignDeposits, card };
}

// Best-effort logout through the bank's own logout page (so the next login does not show 「未完成正常的登出程序」):
// never changes the sync's own result or error.
async function logoutCathay(page, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => page.goto(LOGOUT_URL, { waitUntil: 'domcontentloaded', timeout: timeoutMs })).catch(() => undefined),
      new Promise(r => { timer = setTimeout(r, timeoutMs); }),
    ]);
  } catch { /* best effort */ } finally { clearTimeout(timer); }
}

const step = (log, s) => log?.(`國泰世華銀行：${s}`);
function requireCredentials(cfg) {
  if (!hasText(cfg?.userId) || !hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('請先執行 node cli.mjs add cathay 儲存國泰世華身分證字號、使用者代號與網銀密碼。', 'CATHAY_SETUP');
}
async function fillLogin(page, cfg) {
  return page.evaluate(pageFillLogin, { userId: cfg.userId.trim().toUpperCase(), account: cfg.account, password: cfg.password }).catch(() => false);
}

// onRaw(raw): called with the bank's own responses before parsing (for output/raw-cathay.json); never gets the login, ID, JWT
// or cookies. launch and the timings are for tests; the default opens a visible Edge window with a throw-away profile.
export function createCathay({ log, onRaw, launch = launchBankBrowser, loginTimeoutMs = LOGIN_WAIT_MS, loginPollMs = 1200, pollMs = 100, pageTimeoutMs = 60000, queryTimeoutMs = 60000, optionalTimeoutMs = 8000, settleQuietMs = 500, settleTimeoutMs = 10000, billSettleMs = 2000, dialogWaitMs = DIALOG_WAIT_MS, logoutTimeoutMs = 12000, retryDelayMs, full = false, autoLogin } = {}) {
  return {
    id: 'cathay', name: '國泰世華銀行', manual: true,
    async sync(cfg, now = new Date()) {
      requireCredentials(cfg);
      const { browser, page, close } = await launch('cathay', { headless: false, viewport: VIEWPORT });
      let loggedIn = false, raw;
      try {
        step(log, '開啟網路銀行'); await openLoginPage(page, LOGIN_URL, '國泰世華銀行', { log, browser, retryDelayMs });
        await Promise.all(LOGIN_FIELDS.map(sel => page.waitForSelector?.(sel, { timeout: LOGIN_FORM_MS })?.catch(() => undefined)));
        const filled = (await fillLogin(page, cfg)) === true;
        if (!filled) await assertLoginPageAvailable(page, '國泰世華銀行');
        if (!filled) step(log, '還沒看到登入欄位（可能被公告擋住），請在視窗中自行輸入身分證字號、使用者代號與網銀密碼');
        log?.('國泰世華銀行：請在剛開啟的 Edge 視窗中確認帳密並按登入（若有 Email／簡訊驗證或系統提示也請在視窗中完成，等待最多 3 分鐘）…');
        await (autoLogin ? autoLogin({ page, check: () => isCathayAuthenticatedUrl(page.url()), filled }) : waitForManualLogin(browser, () => isCathayAuthenticatedUrl(page.url()), { timeoutMs: loginTimeoutMs, pollMs: loginPollMs, label: '國泰世華銀行' }));
        loggedIn = true;
        step(log, '登入成功，讀取存款與信用卡（請不要關閉視窗）');
        const s = { page, browser, log, full, pollMs, pageTimeoutMs, queryTimeoutMs, optionalTimeoutMs, settleQuietMs, settleTimeoutMs, billSettleMs, dialogWaitMs };
        raw = maskIdentity(await fetchCathay(s), [cfg.userId]); // bank responses only: no ID, password, JWT or cookies
      } catch (e) {
        if (e?.needUser || e instanceof BankError) throw e;
        if (browser?.connected === false) throw new NeedUserError('已取消國泰世華銀行登入。', 'LOGIN_CANCELLED');
        throw new BankError(`國泰世華網銀頁面和預期的不一樣（${str(e?.name || 'Error')}）。可能是網銀改版，請稍後再試。`);
      } finally {
        if (loggedIn && browser?.connected !== false) { step(log, '登出並關閉視窗'); await logoutCathay(page, logoutTimeoutMs).catch(() => undefined); }
        await close();
      }
      await onRaw?.(raw);
      return parseCathay(raw, now, { full });
    },
  };
}
