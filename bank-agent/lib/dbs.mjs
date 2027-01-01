// 帳小簿銀行同步 — 星展銀行 (DBS Taiwan) connector: logs in to https://internet-banking.dbs.com.tw/digitw/ in an
// isolated Edge window with username and password (no picture captcha), reads deposit accounts/transactions and
// credit card summaries via the web bank's own API calls in the same window, then logs out and closes.
import { assertLoginPageAvailable, launchBankBrowser, openLoginPage, waitForManualLogin } from './browser.mjs';
import { arr, BankError, dateChunks, hasText, hhmm, isoDate, isRecord, last4, maskDigits, NeedUserError, num, rec, str, taipeiDate, taipeiNow, uniqueId, TEXT_TAIL } from './util.mjs';

export const ORIGIN = 'https://internet-banking.dbs.com.tw';
export const LOGIN_URL = `${ORIGIN}/digitw/`;
export const API_BASE = `${ORIGIN}/api/tw/v1`;
export const LOGOUT_URL = `${ORIGIN}/iam/v1/realms/tw/sessions?_action=logout`;
const MONTHS = 3, FULL_MONTHS = 24, STEP_MONTHS = 3;
const LOGIN_WAIT_MS = 35000, MANUAL_WAIT_MS = 180000, VIEWPORT = { width: 1280, height: 800 };

const wait = ms => new Promise(r => setTimeout(r, ms));
const step = (log, s) => log?.(`星展：${s}`);
const round2 = v => { const x = Math.round(v * 100) / 100; return x === 0 ? 0 : x; };
const normAcct = v => str(v).replace(/\D/g, '').replace(/^0+/, '');

export function maskDbsIdentity(value) {
  const walk = v => {
    if (typeof v === 'string') return v.replace(/(?<![A-Z0-9])[A-Z][12]\d{8}(?![0-9])/gi, '[身分證已遮罩]').replace(/\d[\d*-]{6,}\d/g, m => { if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(m)) return m; const d = m.replace(/\D/g, ''); return d.length >= 6 ? `****${d.slice(-4)}` : m; });
    if (Array.isArray(v)) return v.map(walk);
    return isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  };
  return walk(value);
}

export function isDbsAuthenticatedUrl(value) {
  try {
    const p = new URL(str(value)).pathname.toLowerCase();
    return p.startsWith('/digitw/overview') || p.startsWith('/digitw/pay-and-transfer') || p.startsWith('/digitw/card');
  } catch { return false; }
}

// The web bank asks for one calendar month at a time (this month up to today, then whole months), newest first.
export function monthChunks(months, now = new Date()) {
  const today = taipeiDate(now), [y, m] = today.split('-').map(Number), out = [];
  for (let k = 0; k <= months; k++) {
    const first = new Date(Date.UTC(y, m - 1 - k, 1)), last = new Date(Date.UTC(y, m - k, 0)), ym = first.toISOString().slice(0, 7);
    out.push({ startDay: `${ym}-01`, endDay: k === 0 ? today : last.toISOString().slice(0, 10), current: k === 0 });
  }
  return out;
}

const dbsCutoff = (full, now = new Date()) => {
  if (full) return '';
  const t = taipeiNow(now), y = t.getUTCFullYear(), m = t.getUTCMonth() - MONTHS, last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(t.getUTCDate(), last))).toISOString().slice(0, 10);
};

// { value, format } → value; { textValue } → textValue
const dv = v => (isRecord(v) ? v.value : v);
const tv = v => (isRecord(v) ? v.textValue : v);
const pickNum = v => {
  if (isRecord(v)) return num(v.value ?? v.amount ?? v.balance);
  return num(v);
};

// Extracts deposit accounts from DASHBOARD-ASSET response.
function extractCasaAccounts(assets) {
  const root = rec(assets);
  const lists = [rec(root.casa).accounts, root.casaAccounts, root.depositAccounts, root.savingsAccounts, root.accounts, rec(root.data).casaAccounts, rec(root.assets).casaAccounts];
  const out = [], seen = new Set();
  for (const list of lists) {
    for (const a of arr(list)) {
      if (!isRecord(a)) continue;
      if (a.masterAccountFlag === 'Y' && !a.availableBalance?.currency) continue;
      const acctNo = str(a.accountNumber || a.accountId || a.globalAccountId);
      const cur = str(a.availableBalance?.currency || a.ledgerBalance?.currency || a.currencyCode || a.currency || a.accountCurrency).toUpperCase();
      const bal = pickNum(a.availableBalance ?? a.currentBalance ?? a.ledgerBalance ?? a.balance ?? a.amount);
      if (!acctNo || !cur || bal === undefined) continue;
      const numPart = normAcct(acctNo) || last4(a.displayAccountNumber) || acctNo;
      const k = `${numPart}:${cur}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const baseName = str(a.accountNickname || a.schemeName || a.formattedSchemeName || a.accountName || a.productName || '星展活存');
      const l4 = last4(a.displayAccountNumber || acctNo);
      const name = `${baseName}${cur !== 'TWD' ? ` (${cur})` : ''}${l4 ? ` 末四碼 ${l4}` : ''}`;
      out.push({ id: `dbs:dep:${k}`, acctNo, globalAccountId: str(a.globalAccountId || acctNo), currency: cur, name, balance: round2(bal) });
    }
  }
  return out;
}

// Extracts credit card accounts from DASHBOARD-LIABILITY response.
function extractCardAccounts(liabilities) {
  const root = rec(liabilities), out = [], seen = new Set();
  // Real DBS Taiwan shape: { creditCard: { cards: [...], paymentDetails: { amount, dueDate, minimumAmount, alreadyPaid, currency } } }
  const cc = rec(root.creditCard);
  if (arr(cc.cards).length || isRecord(cc.paymentDetails)) {
    const nowYm = taipeiDate().slice(0, 7).replace('-', '');
    const active = arr(cc.cards).filter(c => {
      const exp = str(c?.cardExpiryDate);
      if (/^\d{6}$/.test(exp)) return `${exp.slice(2)}${exp.slice(0, 2)}` >= nowYm;
      return c?.isDisplayImg !== false;
    });
    const usedCards = active.length ? active : arr(cc.cards);
    const codes = [...new Set(usedCards.map(c => last4(c?.cardNumber)).filter(Boolean))];
    const pd = rec(cc.paymentDetails);
    const cur = (str(pd.currency || 'TWD') || 'TWD').toUpperCase();
    const billAmt = num(pd.amount) ?? 0, alreadyPaid = num(pd.alreadyPaid) ?? 0;
    const paid = billAmt > 0 && alreadyPaid < 0 && Math.abs(alreadyPaid) >= billAmt;
    const owed = paid ? 0 : Math.max(0, round2(billAmt + alreadyPaid));
    const due = isoDate(pd.dueDate), min = num(pd.minimumAmount);
    out.push({
      id: 'dbs:card', key: 'main', card: codes[0] || '',
      name: `星展信用卡${codes.length ? `（末四碼 ${codes.join('、')}）` : ''}`,
      type: 'card', currency: cur, balance: round2(-owed),
      ...(billAmt > 0 || due ? { bill: { period: (due || taipeiDate()).slice(0, 7), amount: Math.abs(billAmt), ...(min != null ? { min: Math.abs(min) } : {}), ...(due ? { due } : {}), ...(paid ? { paid: true } : {}) } } : {}),
    });
    return out;
  }
  const lists = [root.creditCardAccounts, root.creditCards, root.cards, rec(root.data).creditCards, rec(root.liabilities).creditCards];
  for (const list of lists) {
    for (const c of arr(list)) {
      if (!isRecord(c)) continue;
      const cardNo = str(c.cardNumber || c.maskedCardNumber || c.accountNumber || c.accountId);
      const cur = (str(c.currencyCode || c.currency || 'TWD') || 'TWD').toUpperCase();
      const owed = pickNum(c.currentBalance ?? c.outstandingBalance ?? c.statementBalance ?? c.balance ?? c.amount) ?? 0;
      const key = last4(cardNo) || normAcct(cardNo) || 'main';
      const id = `dbs:card:${key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const billAmt = pickNum(c.statementAmount ?? c.billAmount ?? c.currentStatementAmount);
      const minPay = pickNum(c.minimumPaymentDue ?? c.minimumAmountDue ?? c.minPayment);
      const due = isoDate(c.paymentDueDate ?? c.dueDate);
      const closing = isoDate(c.statementDate ?? c.billingDate);
      const name = str(c.cardName || c.productName || c.formattedSchemeName || c.accountNickname || '星展信用卡');
      out.push({
        id, key, card: last4(cardNo), name: last4(cardNo) && !name.includes(last4(cardNo)) ? `${name} ${last4(cardNo)}` : name,
        type: 'card', currency: cur, balance: round2(-Math.abs(owed)),
        ...(billAmt != null || due ? { bill: { period: (closing || due || '').slice(0, 7), amount: billAmt != null ? Math.abs(billAmt) : Math.abs(owed), ...(minPay != null ? { min: Math.abs(minPay) } : {}), ...(due ? { due } : {}), ...(closing ? { closing } : {}) } } : {}),
      });
    }
  }
  return out;
}

// Pure parser: raw { assets, liabilities, depositTx, cardTx } -> { accounts, tx }.
export function parseDbs(raw, { full = false } = {}) {
  const r = rec(raw), cutoff = dbsCutoff(full), seenKeys = new Set(), nextKey = base => uniqueId(seenKeys, base);
  const accounts = [], tx = [], used = new Set();

  for (const a of extractCasaAccounts(r.assets)) {
    used.add(a.id);
    accounts.push({ id: a.id, name: a.name, type: 'bank', currency: a.currency, balance: a.balance });
  }
  const cards = extractCardAccounts(r.liabilities);
  for (const c of cards) {
    used.add(c.id);
    accounts.push({ id: c.id, name: c.name, type: 'card', currency: c.currency, balance: c.balance, ...(c.bill ? { bill: c.bill } : {}) });
  }

  for (const batch of arr(r.depositTx)) {
    const acctId = str(batch?.acctId);
    if (!acctId || !used.has(acctId)) continue;
    const batchCur = str(batch?.currency || 'TWD').toUpperCase();
    for (const d of arr(batch?.records)) {
      if (!isRecord(d)) continue;
      // the web bank now sends dates as { value, format }, the amount as { currency, balance, displayBalance } and the text as { textValue }
      const date = isoDate(dv(d.valueDate) ?? dv(d.transactionDate) ?? dv(d.postedDate) ?? dv(d.postingDate) ?? d.txnDate ?? d.date);
      if (!date || (cutoff && date < cutoff)) continue;
      const rawAmt = isRecord(d.amount) && !('value' in d.amount) ? num(d.amount.balance) ?? num(d.amount.displayBalance) : pickNum(d.transactionAmount ?? d.amount ?? d.txnAmount);
      if (rawAmt === undefined) continue;
      const ind = str(d.creditDebitIndicator ?? d.debitCredit ?? d.drCr ?? d.side).toUpperCase();
      const amount = ind === 'DBIT' || ind === 'DR' || ind === 'D' ? -Math.abs(rawAmt) : ind === 'CRDT' || ind === 'CR' || ind === 'C' ? Math.abs(rawAmt) : rawAmt;
      const text = str(d.transactionDescription || tv(d.description) || d.narrative || d.remarks || '星展交易'), desc = maskDigits(text, TEXT_TAIL).slice(0, 80), keyDesc = maskDigits(text).slice(0, 80);
      const party = maskDigits(str(d.customerEnrichedDescription || d.remarks || d.counterpartyName || ''), TEXT_TAIL).slice(0, 80);
      // the posted time only means something when the bank posted it on that same day
      const posted = dv(d.postedDate), time = hhmm(d.transactionTime ?? d.txnTime ?? d.time) || (posted && isoDate(posted) === date ? hhmm(posted) : '');
      const cur = (str(d.currencyCode || d.currency || batchCur) || batchCur).toUpperCase();
      const ref = str(d.transactionReferenceNumber || d.referenceNumber || d.transactionId);
      const key = nextKey(ref ? `dbs-dep:${acctId}:${ref}:${date}:${Math.round(amount * 100)}` : `dbs-dep:${acctId}:${date}:${Math.round(amount * 100)}:${keyDesc}`);
      tx.push({ key, acct: acctId, date, ...(time ? { time } : {}), amount: round2(amount), currency: cur, desc, ...(party && party !== desc ? { party } : {}) });
    }
  }

  for (const batch of arr(r.cardTx)) {
    const cardId = str(batch?.acctId) || cards[0]?.id;
    if (!cardId || !used.has(cardId)) continue;
    for (const d of arr(batch?.records)) {
      if (!isRecord(d)) continue;
      const date = isoDate(d.transactionDate ?? d.postingDate ?? d.date);
      if (!date || (cutoff && date < cutoff)) continue;
      const rawAmt = pickNum(d.transactionAmount ?? d.billedAmount ?? d.amount);
      if (rawAmt === undefined) continue;
      const ind = str(d.creditDebitIndicator ?? d.debitCredit).toUpperCase();
      const amount = ind === 'CRDT' || ind === 'CR' || ind === 'C' ? Math.abs(rawAmt) : ind === 'DBIT' || ind === 'DR' || ind === 'D' ? -Math.abs(rawAmt) : -Math.abs(rawAmt);
      const desc = maskDigits(str(d.merchantName || d.description || d.transactionDescription || '星展信用卡消費')).slice(0, 80);
      const cur = (str(d.currencyCode || d.currency || 'TWD') || 'TWD').toUpperCase();
      const card = last4(d.cardNumber || batch?.card);
      const ref = str(d.transactionReferenceNumber || d.referenceNumber);
      const key = ref ? `dbs-card:${cardId}:${ref}` : nextKey(`dbs-card:${cardId}:${date}:${Math.round(amount * 100)}:${desc}`);
      tx.push({ key, acct: cardId, date, amount: round2(amount), currency: cur, desc, ...(card ? { card } : {}), ...(batch?.pending ? { status: 'pending' } : {}) });
    }
  }

  return { accounts, tx };
}

async function fillLoginForm(page, cfg) {
  try { await page.waitForSelector('input[type="password"]', { timeout: 25000 }); } catch (e) {
    if (e?.name !== 'TimeoutError') throw e;
    await assertLoginPageAvailable(page, '星展銀行');
    const seen = str(await page.evaluate(() => `${document.title}：${document.body?.innerText || ''}`.replace(/\s+/g, ' ').slice(0, 160)).catch(() => ''));
    throw new BankError(`星展登入頁等不到密碼欄位，沒有送出帳號密碼，請稍後再試。（畫面：${maskDbsIdentity(seen) || '空白'}）`, 'DBS_FORM');
  }
  await page.waitForFunction(() => [...document.querySelectorAll('input')].filter(i => { const r = i.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !/^(hidden|checkbox|radio|submit|button)$/.test(i.type); }).length >= 2, { timeout: 15000 }).catch(() => undefined);

  // Tag the visible username input, password input, and exact 登入 button inside the same form/container.
  const found = await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const isField = i => vis(i) && !/^(hidden|checkbox|radio|submit|button)$/.test(i.type);
    const pws = [...document.querySelectorAll('input[type="password"]')].filter(vis);
    const anchor = pws[0] || document.querySelector('input[type="password"]');
    if (!anchor) return { ok: false, reason: 'no-pw' };
    let box = anchor.closest('form') || anchor.parentElement;
    while (box && box !== document.body && [...box.querySelectorAll('input')].filter(isField).length < 2) box = box.parentElement;
    const scope = box || document;
    const fields = [...scope.querySelectorAll('input')].filter(isField).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const uid = fields[0], pw = fields[1];
    if (!uid || !pw) return { ok: false, reason: 'no-uid' };
    const btns = [...document.querySelectorAll('button, input[type="submit"], [role="button"], a')].filter(vis);
    const txt = b => (b.textContent || b.value || '').replace(/\s+/g, ' ').trim();
    const hit = btns.find(b => /^(?:登入|log\s*in|login)$/i.test(txt(b)))
      || btns.find(b => b.type === 'submit' && !/註冊|register|忘記|forgot/i.test(txt(b)))
      || btns.find(b => /登入|login/i.test(txt(b)) && !/註冊|register|忘記|forgot/i.test(txt(b)));
    if (!hit) return { ok: false, reason: 'no-btn', btns: btns.map(txt).filter(Boolean).slice(0, 12) };
    uid.setAttribute('data-zxb-dbs', 'uid');
    pw.setAttribute('data-zxb-dbs', 'pw');
    hit.setAttribute('data-zxb-dbs', 'btn');
    return { ok: true };
  });
  if (!found.ok) throw new BankError(`找不到星展登入欄位（${found.reason}${found.btns ? ': ' + found.btns.join(',') : ''}），網站可能已改版。`, 'DBS_FORM');

  const uidEl = await page.$('[data-zxb-dbs="uid"]');
  const pwEl = await page.$('[data-zxb-dbs="pw"]');
  const btnEl = await page.$('[data-zxb-dbs="btn"]');
  if (!uidEl || !pwEl || !btnEl) throw new BankError('找不到星展登入元件，網站可能已改版。', 'DBS_FORM');

  await uidEl.click({ clickCount: 3 });
  await uidEl.type(str(cfg.account), { delay: 20 });
  await pwEl.click({ clickCount: 3 });
  await pwEl.type(str(cfg.password), { delay: 20 });
  await wait(300);
  await btnEl.click();
}

// launch: see createEsun (the Worker passes Cloudflare Browser Run).
export function createDbs({ log, show = false, onRaw, full = false, launch = launchBankBrowser } = {}) {
  return {
    async sync(cfg) {
      if (!hasText(cfg?.account) || !hasText(cfg?.password)) throw new NeedUserError('星展需要使用者名稱與網銀密碼，請執行 node cli.mjs add dbs。', 'DBS_FORM');
      step(log, '開啟瀏覽器登入星展網銀…');
      const { browser, page, close } = await launch('dbs', { headless: !show, viewport: VIEWPORT });
      let authHeader = '';
      let assets = null, liabilities = null;
      let authFail = null, needOtp = false;
      const depositTx = [];
      const seenApi = new Set(), diag = []; // per deposit query: status and shape only, never contents (logged by the Worker when onRaw is given)

      const onReq = req => {
        const h = req.headers();
        if (req.url().includes('/api/tw/v1/') && h.authorization) authHeader = h.authorization;
        if (req.url().includes('/api/tw/v1/')) { const k = `${req.method()} ${new URL(req.url()).pathname.replace(/\d{6,}/g, '#').slice(0, 110)}`; if (seenApi.size < 25) seenApi.add(k); }
      };
      const onResp = async resp => {
        const u = resp.url();
        try {
          if (u.includes('/realms/tw/authenticate') && resp.status() >= 400) {
            const j = await resp.json().catch(() => ({}));
            authFail = str(j.message || j.error_description || '帳號或密碼錯誤');
          } else if (u.includes('authIndexValue=2fa-sms-otp')) {
            needOtp = true;
          } else if (u.includes('/dashboard/channels/customerFinancialOverview/assets') && resp.ok()) {
            assets = await resp.json();
          } else if (u.includes('/dashboard/channels/customerFinancialOverview/liabilities') && resp.ok()) {
            liabilities = await resp.json();
          }
        } catch { /* ignore response parse errors */ }
      };
      page.on('request', onReq);
      page.on('response', onResp);

      try {
        await openLoginPage(page, LOGIN_URL, '星展銀行', { log, browser });
        await assertLoginPageAvailable(page, '星展銀行', { blockedOnly: true });
        await fillLoginForm(page, cfg);

        const waitLogin = async ms => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            if (authFail) throw new NeedUserError(`星展登入失敗：${authFail}。請執行 node cli.mjs add dbs 更新帳密。`, 'DBS_LOGIN');
            if (needOtp && !show) throw new NeedUserError('星展這次需要簡訊／App 驗證，請執行 node cli.mjs sync dbs --show 在視窗中完成驗證。', 'DBS_2FA');
            if (isDbsAuthenticatedUrl(page.url()) || assets) return true;
            await wait(500);
          }
          return false;
        };

        let ok = await waitLogin(LOGIN_WAIT_MS);
        if (!ok && show) {
          step(log, '請在視窗中完成星展驗證後繼續…');
          ok = await waitForManualLogin(browser, () => isDbsAuthenticatedUrl(page.url()) || Boolean(assets), { timeoutMs: MANUAL_WAIT_MS, label: '星展網銀' });
        }
        if (!ok) {
          // what the page said when the login did not finish (masked), so a failure in the cloud can be diagnosed without a window
          const seen = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160)).catch(() => '');
          throw new NeedUserError(`星展登入逾時，請執行 node cli.mjs sync dbs --show 確認畫面狀態。（停在 ${new URL(page.url()).pathname}：${maskDbsIdentity(seen)}）`, 'DBS_TIMEOUT');
        }

        // Give the overview page a moment to receive assets & liabilities if only URL matched first.
        for (let i = 0; i < 20 && (!assets || !liabilities); i++) await wait(400);

        if (assets && authHeader) {
          const casa = extractCasaAccounts(assets);
          const chunks = monthChunks(full ? FULL_MONTHS : MONTHS);
          for (const a of casa) {
            step(log, `讀取 ${a.name} 明細…`);
            const records = [];
            for (const { startDay: fromDate, endDay: toDate, current } of chunks) {
              const r = await page.evaluate(async (base, auth, gid, cur, from, to, isCurrent) => {
                // one calendar month, 20 rows a page (what the web bank asks for); follows pageInfo.nextCursor for more
                const all = []; let cursor = 0, last = null, pages = 0, firstRef = '';
                for (;;) {
                  const reqId = `${Math.random().toString(36).slice(2, 5)}-${Math.random().toString(36).slice(2, 11)}`;
                  const res = await fetch(`${base}/deposit-accounts-transactions-service/banking/deposit-accounts/transactions-history/inquiry`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: auth, channelId: 'DIB', clientId: 'web', region: 'TW', locale: 'zh', adrum: 'isAjax:true', 'Cache-Control': 'no-cache', actionId: 'DEPOSIT-TXN-HISTORY', 'X-Version': '1.2.0', correlationId: '32462934698', requestUUID: reqId,
                      // same odd format as the web bank's own call: UTC, milliseconds after a colon
                      requestDateTime: new Date().toISOString().replace('Z', '').replace(/\.(\d{3})$/, ':$1'), ...(isCurrent ? { isCurrentMonthHeader: 'true' } : {}) },
                    body: JSON.stringify({
                      fromDate: { value: `${from}T00:00:00+0800`, format: "yyyy-MM-dd'T'HH:mm:ssZ" },
                      toDate: { value: `${to}T23:59:59+0800`, format: "yyyy-MM-dd'T'HH:mm:ssZ" },
                      globalAccountId: gid,
                      currencyWallet: cur,
                      previouscursor: '',
                      cursorID: cursor,
                      cursorId: cursor,
                      isCurrentMonth: isCurrent,
                      countPerPage: 20,
                    }),
                  });
                  const body = await res.json().catch(() => null);
                  last = { status: res.status, body };
                  if (res.status !== 200 || !Array.isArray(body?.transactions)) return pages ? { ...last, status: 200, body: { ...(body || {}), transactions: all }, pages } : last;
                  // a cursor the bank does not honour would repeat page one: stop then
                  const ref = String(body.transactions[0]?.transactionReferenceNumber ?? '');
                  if (pages && ref && ref === firstRef) break;
                  if (!pages) firstRef = ref;
                  all.push(...body.transactions); pages++;
                  const next = body.pageInfo?.nextCursor;
                  if (next == null || next === '' || next === cursor || pages >= 15) break;
                  cursor = next;
                }
                return { status: 200, body: { ...last.body, transactions: all }, pages };
              }, `${ORIGIN}/prd/api/tw/v1`, authHeader, a.globalAccountId, a.currency, fromDate, toDate, Boolean(current)).catch(() => null);
              const list = arr(r?.body?.records || r?.body?.transactions);
              diag.push({ acct: last4(a.acctNo), from: fromDate, to: toDate, status: r?.status ?? null, keys: isRecord(r?.body) ? Object.keys(r.body).slice(0, 8) : typeof r?.body, n: list.length, ...(r?.status === 200 && isRecord(r.body) ? { shape: { tx: Array.isArray(r.body.transactions) ? `array(${r.body.transactions.length})` : isRecord(r.body.transactions) ? Object.keys(r.body.transactions).slice(0, 8) : typeof r.body.transactions, first: Array.isArray(r.body.transactions) && isRecord(r.body.transactions[0]) ? Object.keys(r.body.transactions[0]).slice(0, 20) : undefined, pageInfo: r.body.pageInfo } } : {}), ...(r?.status >= 400 && isRecord(r.body) ? { code: str(r.body.code).slice(0, 40), message: maskDbsIdentity(str(r.body.message || r.body.error)).slice(0, 120), reason: maskDbsIdentity(str(typeof r.body.reason === 'object' ? JSON.stringify(r.body.reason) : r.body.reason)).slice(0, 200), gid: { len: str(a.globalAccountId).length, sameAsAcctNo: str(a.globalAccountId) === str(a.acctNo) } } : {}) });
              if (list.length) records.push(...list);
              else if (full && r?.status === 200) break;
            }
            depositTx.push({ acctId: a.id, currency: a.currency, records });
          }
        }

        const raw = { assets, liabilities, depositTx, cardTx: [], diag: { hasAuth: Boolean(authHeader), pageApi: [...seenApi], casa: extractCasaAccounts(assets).length, queries: diag } };
        await onRaw?.(maskDbsIdentity(raw));
        if (!assets && !liabilities) throw new BankError('星展未回傳帳戶總覽資料，網站可能已改版。', 'DBS_FORMAT');
        return parseDbs(raw, { full });
      } finally {
        await page.evaluate(u => fetch(u, { method: 'POST' }).catch(() => undefined), LOGOUT_URL).catch(() => undefined);
        await close();
      }
    },
  };
}
