// 帳小簿銀行同步 — 聯邦銀行 New New Bank (UBOT) mobile API connector.
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, © 2026 Kuan-Yin Chen, Zih-Jian Lin):
// apps/worker/src/sources/ubot/{mobile-api,protocol}.ts. Changes: Node.js node:crypto instead of node-forge, no zod or other
// packages, output in 帳小簿's feed shape, no loans or autopay accounts yet. See bank-agent/LICENSE-ALLSET.txt.
import crypto from 'node:crypto';
import { arr, BankError, hhmm, isoDate, isRecord, last4, NeedUserError, num, rec, rsaFromPem, rsaPkcs1Encrypt, sha256Hex, str, taipeiNow, uniqueId } from './util.mjs';

const ORIGIN = 'https://newnewbank.ubot.com.tw';
const REFERER = 'https://newnewbank.ubot.com.tw/nnbank/';
const SVC_PREFIX = '/NNBank/svc/';
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 15; google-husky Build/AP3A.241005.015) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const APP_VERSION = '4.6.0', DEVICE_MODEL = 'google-husky', DEVICE_OS_VER = 'Android15';
const TIMEOUT = 30000, MAX_RESPONSE_BYTES = 1024 * 1024, MAX_TX_SPLIT_DEPTH = 8;
export const MONTHS = 3;

export const API = {
  rsaKey: 'NNBCM000007', reqecKey: 'NNBCM000011', login: 'NNBI010101', logout: 'NNBI010103',
  twdSummary: 'NNBN020101', twdTx: 'NNBN010201', twdTimeDeposit: 'NNBN030101',
  fxSummary: 'NNBF010201', fxTx: 'NNBF050201', fxTimeDeposit: 'NNBF020301',
  cardList: 'NNBC010105', cardSummary: 'NNBC010101', cardUnbilled: 'NNBC010102', statementHeaders: 'NNBC080201', statementDetail: 'NNBC010104', realtimeAuth: 'NNBC080101',
};
const LOGIN_ACCEPT_CODES = new Set(['0000', 'NS161', 'NS164']);
const CREDENTIAL_ERROR_CODES = new Set(['NS169', 'NS168', 'NM92']);
const SESSION_EXPIRED_CODES = new Set(['NS888', 'NS02', 'NS03']);
const NO_PRIMARY_CARD_CODES = new Set(['0021', '0023', 'F101', 'F102', 'F103']);

const FORMAT = () => new BankError('聯邦 New New Bank 回應格式已變更，暫時無法同步。', 'UBOT_FORMAT');
const SESSION_EXPIRED = () => new BankError('聯邦 New New Bank 登入狀態已失效，請稍後再同步。', 'UBOT_SESSION');
const VERIFY_IN_APP = msg => new NeedUserError(`${msg}完成後再執行同步。`, 'UBOT_VERIFY_IN_APP');

// ---- crypto (protocol.ts) ----
/** Full-width letters, digits and symbols to half-width, trimmed. */
export function normalizeHalfWidth(value) {
  return str(value).replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/　/g, ' ').trim();
}
/** Login `sid`: upper-case half-width ID number with a trailing "A" (A123456789 → A123456789A). */
export function formatUbotSid(userId) {
  const s = normalizeHalfWidth(userId).toUpperCase();
  return !s ? '' : s.endsWith('A') ? s : `${s}A`;
}
/** Stable 64-hex `deviceUuid` for NNBI010101, derived from the sid so every run looks like the same device. */
export const deriveUbotDeviceUuid = userId => sha256Hex(`tfh-ubot-${formatUbotSid(userId)}`);

function publicKeyOf(base64, what) {
  const clean = str(base64).replace(/\s+/g, '');
  let key;
  try { if (clean) key = rsaFromPem(clean); } catch { key = undefined; }
  if (!key || typeof key.modulus !== 'bigint' || key.modulus.toString(2).length < 512 || key.exponent < 3n) throw new BankError(`聯邦 New New Bank ${what}格式已變更，暫時無法同步。`, 'UBOT_FORMAT');
  return key;
}
/** RSA-PKCS#1 v1.5 encrypts the password with NNBCM000007's PublicKey (PKCS#1 or SPKI, base64). */
export function encryptUbotPassword(password, publicKeyBase64) {
  const { modulus, exponent } = publicKeyOf(publicKeyBase64, '登入公鑰');
  return rsaPkcs1Encrypt(modulus, exponent, Buffer.from(normalizeHalfWidth(password), 'utf8')).toString('base64');
}
function randomDigitString(n) {
  let s = '';
  while (s.length < n) for (const b of crypto.randomBytes(n)) if (b < 250 && s.length < n) s += String(b % 10);
  return s;
}
/**
 * The New New Bank SPA's `reqec` request encryption:
 * p1 = base64(AES-OFB(k2, iv, PKCS#7-padded UTF-8 JSON)) — bit-identical to CryptoJS AES + OFB + Pkcs7;
 * p2 = base64(RSA-PKCS#1 v1.5(k1, iv)) where iv is 16 random digits.
 */
export function encryptUbotRequest(sendData, k1Base64, k2Base64, iv = randomDigitString(16)) {
  if (!/^\d{16}$/.test(iv)) throw new Error('UBOT request IV must be 16 digits.');
  const cleanK2 = str(k2Base64).replace(/\s+/g, ''), aesKey = Buffer.from(cleanK2, 'base64');
  if (!cleanK2 || ![16, 24, 32].includes(aesKey.length)) throw new BankError('聯邦 New New Bank 請求加密金鑰長度已變更，暫時無法同步。', 'UBOT_FORMAT');
  const { modulus, exponent } = publicKeyOf(k1Base64, '請求加密金鑰');
  const payload = Buffer.from(JSON.stringify(sendData), 'utf8'), padLen = 16 - (payload.length % 16);
  const padded = Buffer.concat([payload, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv(`aes-${aesKey.length * 8}-ofb`, aesKey, Buffer.from(iv, 'utf8')); cipher.setAutoPadding(false);
  const p1 = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
  const p2 = rsaPkcs1Encrypt(modulus, exponent, Buffer.from(iv, 'utf8')).toString('base64');
  return { p1, p2 };
}

// ---- session (mobile-api.ts) ----
function readEnvelope(payload) {
  const rc = rec(payload.ResCode);
  return {
    rtnCode: (str(rc.RtnCode) || str(payload.RtnCode)).trim(),
    rtnMsg: (str(rc.RtnDesc) || str(rc.RtnMsg) || str(payload.RtnMsg) || str(payload.RtnDesc)).trim(),
    resBody: rec(payload.ResBody),
  };
}
async function readLimitedJson(response) {
  let bytes;
  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => undefined); throw new BankError('聯邦 New New Bank 回應過大，暫時無法同步。', 'UBOT_FORMAT'); }
      chunks.push(Buffer.from(value));
    }
    bytes = Buffer.concat(chunks);
  } else {
    bytes = Buffer.from(typeof response.text === 'function' ? await response.text() : '', 'utf8');
    if (bytes.length > MAX_RESPONSE_BYTES) throw new BankError('聯邦 New New Bank 回應過大，暫時無法同步。', 'UBOT_FORMAT');
  }
  try { return JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
}
const compact = d => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
function parseCompact(v) { if (!/^\d{8}$/.test(v)) return undefined; const y = +v.slice(0, 4), m = +v.slice(4, 6), d = +v.slice(6, 8), x = new Date(Date.UTC(y, m - 1, d)); return x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? x : undefined; }
// Taipei today and MONTHS months before it (YYYYMMDD / YYYY-MM-DD).
export function dateRange(now = new Date()) {
  const t = taipeiNow(now), start = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - MONTHS, t.getUTCDate()));
  return { beginDate: compact(start), endDate: compact(t), cutoff: start.toISOString().slice(0, 10) };
}
export function splitCompactDateRange(beginDate, endDate) {
  const s = parseCompact(beginDate), e = parseCompact(endDate); if (!s || !e) return undefined;
  const days = Math.round((e - s) / 864e5); if (days < 1) return undefined;
  const firstEnd = new Date(s.getTime() + Math.floor(days / 2) * 864e5);
  return { firstBegin: beginDate, firstEnd: compact(firstEnd), secondBegin: compact(new Date(firstEnd.getTime() + 864e5)), secondEnd: endDate };
}

class Session {
  constructor(fetcher) { this.fetcher = fetcher; this.ssid = ''; this.loggedIn = false; this.cookies = new Map(); }
  async login(c, deviceUuid) {
    const keyRes = await this.rawPost(API.rsaKey, {});
    if (keyRes.rtnCode !== '0000') throw new BankError(`聯邦 New New Bank 連線失敗（${API.rsaKey}）${keyRes.rtnMsg ? `：${keyRes.rtnMsg.slice(0, 100)}` : ''}（${keyRes.rtnCode || '未知'}）`);
    const publicKey = str(keyRes.resBody.PublicKey).trim();
    const reqec = await this.rawPost(API.reqecKey, {});
    if (reqec.rtnCode !== '0000') throw new BankError(`聯邦 New New Bank 連線失敗（${API.reqecKey}）${reqec.rtnMsg ? `：${reqec.rtnMsg.slice(0, 100)}` : ''}（${reqec.rtnCode || '未知'}）`);
    const sendData = { sid: formatUbotSid(c.userId), nickName: c.account, miMa: encryptUbotPassword(c.password, publicKey), serial: '', deviceUuid, appVer: APP_VERSION, deviceModel: DEVICE_MODEL, deviceOSVer: DEVICE_OS_VER };
    const res = await this.rawPost(API.login, encryptUbotRequest(sendData, str(reqec.resBody.k1).trim(), str(reqec.resBody.k2).trim()), { allowHttpError: true });
    const why = `${res.rtnMsg ? `：${res.rtnMsg.slice(0, 100)}` : ''}${res.rtnCode ? `（${res.rtnCode}）` : ''}`;
    const rejected = () => new NeedUserError(`聯邦 New New Bank 拒絕登入${why}。請確認身分證字號、使用者代號與使用者密碼（執行 node cli.mjs add ubot 更新）。`, 'UBOT_LOGIN_FAILED');
    // Wrong credentials may come back as HTTP 4xx: stop and let the user check, instead of retrying the same password.
    if (res.httpStatus >= 400) throw rejected();
    if (!LOGIN_ACCEPT_CODES.has(res.rtnCode)) {
      if (res.rtnCode === 'NS090') throw VERIFY_IN_APP('聯邦 New New Bank 要求先在官方 App 完成身分核驗，');
      if (CREDENTIAL_ERROR_CODES.has(res.rtnCode) || /密碼|代號|使用者/.test(res.rtnMsg)) throw rejected();
      throw new BankError(`聯邦 New New Bank 登入未完成${why}。`);
    }
    if (!this.ssid) throw new BankError('聯邦 New New Bank 登入成功回應缺少 ssid，暫時無法同步。', 'UBOT_FORMAT');
    this.loggedIn = true;
    const flags = rec(res.resBody.FlagList);
    if (str(flags.MissingUserFlag).trim() === '2' || str(flags.KycFlag).trim().toUpperCase() === 'Y') throw VERIFY_IN_APP('聯邦 New New Bank 要求先在官方 App 更新基本資料或完成 KYC 審查，');
  }
  async postRequired(api, body) {
    if (!this.ssid) throw SESSION_EXPIRED();
    const e = await this.rawPost(api, body);
    if (e.rtnCode === '0000') return e.resBody;
    if (SESSION_EXPIRED_CODES.has(e.rtnCode)) throw SESSION_EXPIRED();
    throw new BankError(`聯邦 New New Bank 查詢失敗（${api}）${e.rtnMsg ? `：${e.rtnMsg.slice(0, 100)}` : ''}（${e.rtnCode || '未知'}）`);
  }
  // Optional data: missing or failing endpoints are skipped, but an expired session or a needed user action stops the sync.
  async postOptional(api, body, emptyCodes = [], quiet = false) {
    if (!this.ssid) return undefined;
    try {
      const e = await this.rawPost(api, body);
      if (e.rtnCode === '0000') return e.resBody;
      if (emptyCodes.includes(e.rtnCode) || quiet) return undefined;
      if (SESSION_EXPIRED_CODES.has(e.rtnCode)) throw SESSION_EXPIRED();
      return undefined;
    } catch (err) { if (err?.needUser || err?.code === 'UBOT_SESSION') throw err; return undefined; }
  }
  async fetchTwdTransactions(beginDate, endDate, depth = 0) {
    const e = await this.rawPost(API.twdTx, { beginDate, endDate });
    if (e.rtnCode !== '0000') {
      if (SESSION_EXPIRED_CODES.has(e.rtnCode)) throw SESSION_EXPIRED();
      if (e.rtnMsg.includes('查無')) return [];
      throw new BankError(`聯邦 New New Bank 臺幣明細查詢失敗（${e.rtnCode || '未知'}）。`);
    }
    // MFOB: too many rows for one query — split the date range in half and ask again.
    if (str(e.resBody.WarnCode).trim() === 'MFOB' && beginDate < endDate && depth < MAX_TX_SPLIT_DEPTH) {
      const s = splitCompactDateRange(beginDate, endDate);
      if (s) return [...await this.fetchTwdTransactions(s.firstBegin, s.firstEnd, depth + 1), ...await this.fetchTwdTransactions(s.secondBegin, s.secondEnd, depth + 1)];
    }
    return arr(e.resBody.Details);
  }
  async logout() {
    if (!this.loggedIn || !this.ssid) return;
    try { await this.rawPost(API.logout, {}); } catch { /* logging out is best effort */ } finally { this.ssid = ''; this.loggedIn = false; this.cookies.clear(); }
  }
  async rawPost(api, body, { allowHttpError = false } = {}) {
    const p = `${SVC_PREFIX}${api}`, url = new URL(p, ORIGIN);
    if (url.origin !== ORIGIN || url.pathname !== p) throw new BankError('聯邦 New New Bank 連線網址不正確。');
    const headers = { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/json;charset=UTF-8', 'User-Agent': USER_AGENT, Origin: ORIGIN, Referer: REFERER };
    if (this.ssid) headers.Authorization = this.ssid;
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); if (cookie) headers.Cookie = cookie;
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), TIMEOUT);
    try {
      let r; try { r = await this.fetcher(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: ctl.signal }); } catch { throw new BankError(`聯邦 New New Bank 服務暫時無法連線（${api}）。`); }
      this.captureHeaders(r.headers);
      if (r.status >= 300 && r.status < 400) throw new BankError(`聯邦 New New Bank 回傳轉址 HTTP ${r.status}（${api}）。`);
      const payload = await readLimitedJson(r), env = isRecord(payload) ? readEnvelope(payload) : undefined, ok = r.ok ?? (r.status >= 200 && r.status < 300);
      if (!ok) {
        if (allowHttpError && r.status < 500 && (env?.rtnCode || r.status === 401 || r.status === 403)) return { httpStatus: r.status, rtnCode: '', rtnMsg: '', resBody: {}, ...env };
        if (r.status === 401 || r.status === 403) throw SESSION_EXPIRED();
        throw new BankError(`聯邦 New New Bank 伺服器錯誤 HTTP ${r.status}（${api}）${env?.rtnCode ? `：${env.rtnMsg.slice(0, 100)}（${env.rtnCode}）` : ''}。`);
      }
      if (!env) throw FORMAT();
      return { httpStatus: r.status, ...env };
    } finally { clearTimeout(timer); }
  }
  captureHeaders(h) {
    if (!h || typeof h.get !== 'function') return;
    const ssid = str(h.get('ssid')).trim(); if (ssid) this.ssid = ssid;
    const set = typeof h.getSetCookie === 'function' ? h.getSetCookie() : h.get('set-cookie') ? [h.get('set-cookie')] : [];
    for (const raw of set) {
      const pair = str(raw).split(';')[0].trim(), i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
}

function requireCredentials(cfg) {
  const userId = normalizeHalfWidth(cfg?.userId).toUpperCase(), account = normalizeHalfWidth(cfg?.account), password = normalizeHalfWidth(cfg?.password);
  if (!/^[A-Z][A-Z0-9]{7,10}$/.test(userId) || !/^[A-Za-z0-9]{6,12}$/.test(account) || !/^[A-Za-z0-9]{6,12}$/.test(password)) {
    throw new NeedUserError('請先執行 node cli.mjs add ubot 儲存聯邦 New New Bank 身分證字號、使用者代號與使用者密碼（代號與密碼須為 6 至 12 碼英數字）。', 'UBOT_SETUP');
  }
  return { userId, account, password };
}

// onRaw(raw): called with the bank's ResBody payloads before parsing (for output/raw-ubot.json); never gets the login, ssid or cookies.
export function createUbot({ fetcher = globalThis.fetch.bind(globalThis), onRaw } = {}) {
  return {
    id: 'ubot', name: '聯邦銀行',
    async sync(cfg, now = new Date()) {
      const c = requireCredentials(cfg), s = new Session(fetcher), range = dateRange(now);
      try {
        await s.login(c, deriveUbotDeviceUuid(c.userId));
        // 1. 臺幣活存、明細、定存
        const twdSummary = await s.postRequired(API.twdSummary, {});
        const twdTransactions = await s.fetchTwdTransactions(range.beginDate, range.endDate);
        const twdTimeDeposit = await s.postOptional(API.twdTimeDeposit, {});
        // 2. 外幣活存、逐幣別明細、外幣定存（NS102：沒有外幣帳戶）
        const fxSummary = await s.postOptional(API.fxSummary, {}, ['NS102']), fxTransactions = [];
        if (fxSummary) {
          const acctNo = normalizeHalfWidth(fxSummary.Account).replace(/\D/g, '');
          for (const item of arr(fxSummary.FTList)) {
            if (!isRecord(item)) continue;
            const currencyNum = str(item.CurrencyNum).trim(), currency = str(item.CurrencyEnglish).trim().toUpperCase();
            if (!acctNo || !currencyNum || !/^[A-Z]{3}$/.test(currency)) continue;
            const payload = await s.postOptional(API.fxTx, { acctNo, beginDate: range.beginDate, endDate: range.endDate, currency: currencyNum }, [], true);
            if (payload) fxTransactions.push({ accountNumber: acctNo, currency, payload });
          }
        }
        const fxTimeDeposit = await s.postOptional(API.fxTimeDeposit, {}, ['NS102']);
        // 3. 信用卡：帳務總覽、未出帳、最近幾期帳單、即時授權（0002：沒有授權資料）
        const cardList = await s.postRequired(API.cardList, {});
        let cardSummary, cardUnbilled, statementHeaders, realtimeAuth; const statements = [];
        if (hasUbotCreditCard(cardList)) {
          cardSummary = await s.postOptional(API.cardSummary, {});
          cardUnbilled = await s.postRequired(API.cardUnbilled, {});
          statementHeaders = await s.postRequired(API.statementHeaders, {});
          realtimeAuth = await s.postOptional(API.realtimeAuth, {}, ['0002']);
          // Settled rows replace pending ones by position, so a partial statement list would give wrong results: all or nothing.
          if (!Array.isArray(cardUnbilled.UnbillList) || !Array.isArray(statementHeaders.HeaderInfo)) throw FORMAT();
          const periods = statementHeaders.HeaderInfo.map(h => { const p = isRecord(h) ? str(h.Date).trim() : ''; if (!/^\d{5,6}$/.test(p)) throw FORMAT(); return p; }).slice(0, MONTHS);
          for (const period of periods) {
            const payload = await s.postRequired(API.statementDetail, { date: period });
            if (!Array.isArray(payload.BillList)) throw FORMAT();
            statements.push({ period, payload });
          }
        }
        const raw = { twdSummary, twdTransactions, twdTimeDeposit, fxSummary, fxTransactions, fxTimeDeposit, cardList, cardSummary, cardUnbilled, statementHeaders, statements, realtimeAuth };
        await onRaw?.(raw);
        return parseUbot(raw, now);
      } finally { await s.logout(); }
    },
  };
}

// ---- parsing (protocol.ts), output in 帳小簿's feed shape ----
const TWD = 'TWD';
const n = v => (typeof v === 'number' ? num(v) : num(normalizeHalfWidth(v)));
const date = v => { const t = normalizeHalfWidth(v); return t === '99999999' || t === '00000000' ? undefined : isoDate(t); };
const optText = v => normalizeHalfWidth(v) || undefined;
const digitsOf = v => normalizeHalfWidth(v).replace(/\D/g, '');
const body = v => (isRecord(v) && isRecord(v.ResBody) ? v.ResBody : rec(v));
// Drops the account's own number; long digit runs are masked to their last four later by feed.mjs.
const cleanText = (v, acct) => { let t = optText(v); if (t && acct) t = t.split(acct).join('').trim(); return t || undefined; };
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };

export function hasUbotCreditCard(cardListPayload) {
  const b = body(cardListPayload), e1 = str(b.ErCode_1).trim().toUpperCase(), e2 = str(b.ErCode_2).trim().toUpperCase();
  if (e1 === 'NSCRD' && NO_PRIMARY_CARD_CODES.has(e2)) return false;
  if (e1 && e1 !== '0000') throw new BankError(`聯邦信用卡清單回應無法辨識（${e1}）。`, 'UBOT_FORMAT');
  return Array.isArray(b.CardTypeList) && b.CardTypeList.length > 0;
}
// "202611" or ROC "11511" → "2026-11"
export function billingPeriod(v) {
  const t = normalizeHalfWidth(v).replace(/[./-]/g, '');
  if (/^\d{6}$/.test(t)) { const y = +t.slice(0, 4), m = +t.slice(4); if (y >= 1911 && y <= 2100 && m >= 1 && m <= 12) return `${y}-${String(m).padStart(2, '0')}`; }
  if (/^\d{5}$/.test(t)) { const y = +t.slice(0, 3) + 1911, m = +t.slice(3); if (m >= 1 && m <= 12) return `${y}-${String(m).padStart(2, '0')}`; }
  return undefined;
}

export function parseUbot(raw, now = new Date()) {
  const p = rec(raw), used = new Set(), accounts = [], tx = [], { cutoff } = dateRange(now);
  const keep = t => t.date && t.date >= cutoff && Number.isFinite(t.amount) && t.amount !== 0;
  // 臺幣活存 (NNBN020101)
  const twd = body(p.twdSummary), twdNo = digitsOf(twd.Account), twdBal = n(twd.AccountBal);
  if (!twdNo || twdBal == null) throw FORMAT();
  const twdId = uniqueId(used, `ubot:dep:${last4(twdNo) || 'x'}`);
  accounts.push({ id: twdId, name: `聯邦 New New Bank 末四碼 ${last4(twdNo) || ''}`.trim(), type: 'bank', currency: TWD, balance: twdBal });
  // 臺幣明細 (NNBN010201)
  const occ = new Map(), push = (prefix, t) => { if (!keep(t)) return; const o = (occ.get(t.key) ?? 0) + 1; occ.set(t.key, o); tx.push({ ...t, key: `${prefix}:${t.key}:${o}` }); };
  for (const d of arr(p.twdTransactions)) {
    if (!isRecord(d)) continue;
    const type = str(d.TraType).trim(), out = n(d.Expenditure) ?? 0, inc = n(d.Income) ?? 0;
    const amount = type === '1' ? -Math.abs(out) : type === '2' ? Math.abs(inc) : out > 0 ? -Math.abs(out) : inc > 0 ? Math.abs(inc) : undefined;
    if (amount === undefined) continue;
    const traSum = cleanText(d.TraSum, twdNo), ps = cleanText(d.PS, twdNo), cp4 = digitsOf(str(d.Summary).replace(/^\(|\)$/g, '')).slice(-4);
    const toBank = str(d.is1400).trim().toUpperCase() === 'N' ? optText(d.ToBankCode) : undefined;
    const counterparty = cp4 ? `${toBank ? `${toBank} ` : ''}…${cp4}` : undefined, desc = traSum || ps || '聯邦 New New Bank 交易';
    const party = [ps && ps !== desc ? ps : undefined, counterparty].filter(Boolean).join(' ') || undefined;
    const when = date(d.TraDate) ?? date(d.TraDateTime), time = hhmm(normalizeHalfWidth(d.TraDateTime));
    push('ubot-dep', { key: [twdId, when ?? '', time, amount, n(d.Balance) ?? '', traSum ?? '', ps ?? '', cp4].join(':'), acct: twdId, date: when, time, amount, currency: TWD, desc, party });
  }
  // 臺幣定存 (NNBN030101)
  if (p.twdTimeDeposit !== undefined) {
    const b = body(p.twdTimeDeposit), to = digitsOf(b.ToAccount) || twdNo;
    for (const it of arr(b.CtList)) {
      if (!isRecord(it)) continue; const slip = optText(it.CtIdNo), amt = n(it.CtAmt);
      if (!slip || amt == null || amt <= 0) continue;
      const s4 = slip.replace(/\s+/g, '').slice(-4), id = uniqueId(used, `ubot:td:${last4(to) || 'x'}:${s4}`);
      accounts.push({ id, name: `${optText(it.CtType) || '聯邦臺幣定存'} 存單末四碼 ${s4}`, type: 'bank', currency: TWD, balance: amt });
    }
  }
  // 外幣活存 (NNBF010201) and 外幣明細 (NNBF050201)
  const fxIds = new Map();
  if (p.fxSummary !== undefined) {
    const b = body(p.fxSummary), no = digitsOf(b.Account) || twdNo;
    for (const it of arr(b.FTList)) {
      if (!isRecord(it)) continue; const cur = str(it.CurrencyEnglish).trim().toUpperCase(), bal = n(it.Balance);
      if (!/^[A-Z]{3}$/.test(cur) || bal == null || fxIds.has(`${no}:${cur}`)) continue;
      const id = uniqueId(used, `ubot:dep:${last4(no) || 'x'}:${cur}`); fxIds.set(`${no}:${cur}`, id);
      accounts.push({ id, name: `聯邦外幣（${cur}） 末四碼 ${last4(no) || ''}`.trim(), type: 'bank', currency: cur, balance: bal });
    }
  }
  for (const f of arr(p.fxTransactions)) {
    if (!isRecord(f)) continue; const no = digitsOf(f.accountNumber), cur = str(f.currency).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) continue;
    const acct = fxIds.get(`${no}:${cur}`) ?? `ubot:dep:${last4(no) || 'x'}:${cur}`;
    for (const d of arr(body(f.payload).FTDetailList)) {
      if (!isRecord(d)) continue; const out = n(d.Expenditure) ?? 0, inc = n(d.Income) ?? 0, amount = out > 0 ? -Math.abs(out) : inc > 0 ? Math.abs(inc) : undefined;
      if (amount === undefined) continue;
      const traSum = cleanText(d.TraSum, no), memo = cleanText(d.Memo, no), desc = traSum || memo || `聯邦外幣交易（${cur}）`, when = date(d.TxnDate);
      push('ubot-fx', { key: [acct, when ?? '', amount, n(d.Balance) ?? '', traSum ?? '', memo ?? ''].join(':'), acct, date: when, time: '', amount, currency: cur, desc, party: memo && memo !== desc ? memo : undefined });
    }
  }
  // 外幣定存 (NNBF020301)
  if (p.fxTimeDeposit !== undefined) {
    const b = body(p.fxTimeDeposit), to = digitsOf(b.ToAccount) || twdNo;
    for (const it of arr(b.FCTList)) {
      if (!isRecord(it)) continue; const slip = optText(it.VchrNo), cur = str(it.Currency).trim().toUpperCase(), amt = n(it.Amt);
      if (!slip || !/^[A-Z]{3}$/.test(cur) || amt == null || amt <= 0) continue;
      const s4 = slip.replace(/\s+/g, '').slice(-4), id = uniqueId(used, `ubot:td:${last4(to) || 'x'}:${cur}`);
      accounts.push({ id, name: `聯邦外幣定存（${cur}） 存單末四碼 ${s4}`, type: 'bank', currency: cur, balance: amt });
    }
  }
  if (hasUbotCreditCard(p.cardList)) parseCards(p, accounts, tx, used, keep);
  return { accounts, tx };
}

function parseCards(p, accounts, tx, used, keep) {
  const cardIds = [...new Set(arr(body(p.cardList).CardTypeList).flatMap(c => { const l = isRecord(c) ? digitsOf(c.CardNo).slice(-4) : ''; return l ? [l] : []; }))];
  const settled = [], pending = [];
  // 已出帳 (NNBC010104) and 未出帳 (NNBC010102). The bank's sign: purchases positive, refunds and payments negative.
  const statements = arr(p.statements).flatMap(s => { const period = isRecord(s) ? billingPeriod(s.period) : undefined; return period ? [{ period, b: body(s.payload) }] : []; }).sort((a, b) => b.period.localeCompare(a.period));
  const settle = (row, fallback) => {
    const amt = n(row.TxAmt), eff = date(row.EffectiveDate), posted = date(row.PostingDate) ?? eff;
    if (amt == null || !posted) return;
    settled.push({ date: eff ?? posted, time: '', amount: -amt, desc: optText(row.TxDesc) || optText(row.TypeName) || fallback, card: digitsOf(row.CardNo).slice(-4) || undefined });
  };
  for (const s of [...statements].reverse()) for (const row of arr(s.b.BillList)) if (isRecord(row)) settle(row, '聯邦信用卡交易');
  for (const row of arr(body(p.cardUnbilled).UnbillList)) {
    if (!isRecord(row)) continue; const code = str(row.TxCode).trim();
    if (code === '05' || code === '07' || str(row.EffectiveDate).trim() === '99999999') continue; // 查證中款項小計列
    settle(row, '聯邦信用卡消費');
  }
  // 即時授權 (NNBC080101)
  for (const row of arr(body(p.realtimeAuth).CardBillList)) {
    if (!isRecord(row)) continue; const amt = n(row.Amt), when = date(row.DateTime);
    if (amt == null || !when) continue;
    pending.push({ date: when, time: hhmm(normalizeHalfWidth(row.DateTime)), amount: -amt, desc: optText(row.StoreName) || '聯邦信用卡即時消費', card: digitsOf(row.CardNo).slice(-4) || undefined, status: 'pending' });
  }
  // A settled row takes the place (and key) of a pending authorisation with the same card, day and amount: within a group,
  // the n-th row keeps key n while it moves from pending to unbilled to a statement, and only extra authorisations stay pending.
  const groups = new Map(), idOf = t => [t.card || 'x', t.date, t.amount].join(':');
  for (const t of [...settled, ...pending]) { if (!keep(t)) continue; const k = idOf(t), g = groups.get(k) || { s: [], p: [] }; (t.status ? g.p : g.s).push(t); groups.set(k, g); }
  for (const [k, g] of groups) {
    [...g.s.map((t, i) => ({ ...t, time: t.time || g.p[i]?.time || '' })), ...g.p.slice(g.s.length)].forEach((t, i) => tx.push({ key: `ubot-card:${k}:${i + 1}`, acct: 'ubot:card', date: t.date, time: t.time, amount: t.amount, currency: TWD, desc: t.desc, card: t.card, status: t.status }));
  }
  // Card account: balance = -(remaining statement balance + unbilled spending); bill from the newest statement.
  const bill0 = isRecord(arr(body(p.cardSummary).BillList)[0]) ? arr(body(p.cardSummary).BillList)[0] : undefined;
  const sumBal = bill0 ? n(bill0.CurrBal) : undefined, sumPaid = bill0 ? n(bill0.CTDPayAmt) : undefined, unsettled = bill0 ? n(bill0.UnsettleAmt) : undefined, hasBill = bill0 ? str(bill0.HasBill).trim().toUpperCase() : '';
  const newest = statements[0], header = newest ? arr(newest.b.HeaderInfo).find(isRecord) : undefined;
  let owed;
  if (sumBal != null && unsettled != null) owed = (hasBill === 'N' ? 0 : sumBal <= 0 ? sumBal : Math.max(sumBal - (sumPaid ?? 0), 0)) + unsettled;
  else owed = Math.max(n(header?.CurrBal) ?? 0, 0) + unbilledSum(p);
  const a = { id: uniqueId(used, 'ubot:card'), name: `聯邦信用卡${cardIds.length ? `（末四碼 ${cardIds.join('、')}）` : ''}`, type: 'card', currency: TWD, balance: round2(-owed) };
  if (newest) {
    const amount = header && n(header.CurrBal) != null ? n(header.CurrBal) : hasBill === 'Y' ? sumBal : undefined, paidAmt = Math.max(n(header?.CTDPayAmt) ?? -Infinity, hasBill === 'Y' ? sumPaid ?? -Infinity : -Infinity);
    a.bill = {
      period: newest.period, amount: amount == null ? undefined : Math.max(amount, 0), min: header && n(header.DueAmt) != null ? Math.max(n(header.DueAmt), 0) : undefined,
      due: date(header?.DueDate) ?? (bill0 ? date(bill0.DueDate) : undefined), closing: date(header?.StmtDate),
      paid: amount == null ? undefined : amount <= 0 ? true : Number.isFinite(paidAmt) ? paidAmt >= amount : undefined,
    };
  }
  accounts.push(a);
}
// Sum of unbilled amounts as the bank prints them (purchases positive), for when the summary endpoint gave nothing.
function unbilledSum(p) {
  let s = 0;
  for (const row of arr(body(p.cardUnbilled).UnbillList)) { if (!isRecord(row)) continue; const code = str(row.TxCode).trim(); if (code === '05' || code === '07' || str(row.EffectiveDate).trim() === '99999999') continue; s += n(row.TxAmt) ?? 0; }
  return s;
}
