// 帳小簿 V26.126 — 銀行同步: shows what the computer program bank-agent/ read from the banks (hidden category records
// __bank_<source>__ written to the user's own cloud rows), maps bank accounts to 帳小簿 accounts, pairs bank rows with
// records (same account, same amount, within 3 days, unique on both sides), records the rest in one tap, and compares
// balances. Bundled after js/inv-match.js. Function declarations / var only.

function bankFeeds() { return (state?.categories || []).filter(c => c?.kind === 'prefs' && /^__bank_[a-z0-9]+__$/.test(String(c.id)) && c.bank && Array.isArray(c.bank.tx)).map(c => c.bank); }
function bankLinked(id) { return (state.accounts || []).find(a => a.bankLink === id) || null; }
// A consolidated card account's row belongs to `<acct>:<末四碼>` when that card is mapped on its own, else to the account.
function bankKey(acctId, card) { const k = `${acctId}:${card}`; return /^\d{4}$/.test(String(card || '')) && bankLinked(k) ? k : acctId; }
// The words that tell a card apart in a bank row: its 帳小簿 name without the bank, digits and 卡／虛擬／實體…, and the full name.
// Too short, or simply part of the bank's own account name, tells nothing.
function bankCardWords(f, b, a) {
  const flat = s => bankNormText(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''), full = flat(a?.name), w = bankWords(f?.source), own = flat(b?.name);
  const core = (w ? full.replace(new RegExp(w.source, 'gi'), '') : full).replace(/銀行|聯名卡|信用卡|虛擬|實體|附卡|正卡|末四碼|\d{4,}|卡/g, '');
  return [...new Set([core, full])].filter(s => s.length >= (/[^\x00-\x7f]/.test(s) ? 2 : 3) && !own.includes(s));
}
// The key a row belongs to. A row without a card number (回饋, 年費) on an account mapped card by card goes to the one card its
// words name (OPEN POSSIBLE聯名卡現金回饋); none or several named → stays with the main account. Payments always do.
function bankRowKey(f, x) {
  const k = bankKey(x.acct, x.card); if (k !== x.acct || /^\d{4}$/.test(String(x.card || '')) || bankLinked(k)) return k;
  const b = (f?.accounts || []).find(y => y.id === x.acct); if (b?.type !== 'card' || bankIsMainPay(f, b, x)) return k;
  const subs = (state.accounts || []).filter(a => !a.archived && String(a.bankLink || '').startsWith(`${b.id}:`)); if (!subs.length) return k;
  const txt = bankNormText(`${x.desc || ''} ${x.party || ''}`).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const hit = subs.filter(a => bankCardWords(f, b, a).some(w => txt.includes(w)));
  return hit.length === 1 ? hit[0].bankLink : k;
}
// Last four digits of the cards behind one card account (its rows, its name, existing links);
// empty unless there are two or more, or one is already mapped on its own.
function bankCardCodes(f, b) {
  if (b?.type !== 'card') return [];
  const pre = `${b.id}:`, four = c => /^\d{4}$/.test(c);
  const codes = [...new Set([
    ...(f?.tx || []).filter(x => x.acct === b.id && four(String(x.card || ''))).map(x => String(x.card)),
    ...(String(b.name || '').match(/\d{4}/g) || []),
    ...(state.accounts || []).map(a => String(a.bankLink || '')).filter(k => k.startsWith(pre)).map(k => k.slice(pre.length)).filter(four)])];
  return codes.length >= 2 || codes.some(c => bankLinked(pre + c)) ? codes : [];
}
// Mapped as a whole, or at least one of its cards is.
function bankFeedMapped(f, b) { return !!bankLinked(b.id) || bankCardCodes(f, b).some(c => bankLinked(`${b.id}:${c}`)); }
// Feed values come from the cloud: only plain currency codes reach the page.
function bankCur(c) { return /^[A-Z]{3}$/.test(String(c || '')) ? c : 'TWD'; }
// A card's bill as the bank shows it; only plain numbers and dates reach the page. → { amount, min, due, closing, period, paid } | null
function bankBillClean(x) {
  if (!x || typeof x !== 'object') return null;
  const n = v => v != null && v !== '' && Number.isFinite(Number(v)) ? Math.abs(Number(v)) : undefined, d = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : undefined;
  const r = { amount: n(x.amount), min: n(x.min), due: d(x.due), closing: d(x.closing), period: /^\d{4}-\d{2}$/.test(String(x.period || '')) ? String(x.period) : undefined, paid: typeof x.paid === 'boolean' ? x.paid : undefined };
  return r.amount != null || r.due ? r : null;
}
// The bank's latest bill for a 帳小簿 card. A bill several cards share (mapped by 末四碼) belongs to the card mapped as a
// whole, else to the first open card mapped to it, so it is counted once. → { f, b, bill } | null
function bankBillOf(card) {
  if (!card || card.type !== 'card') return null;
  for (const f of bankFeeds()) for (const b of f.accounts || []) {
    if (b?.type !== 'card' || bankCur(b.currency) !== acctCur(card)) continue; const bill = bankBillClean(b.bill); if (!bill) continue;
    const l = (state.accounts || []).filter(a => a.type === 'card' && !a.archived && String(a.bankLink || '').replace(/:\d{4}$/, '') === String(b.id));
    const owner = l.find(a => String(a.bankLink) === String(b.id)) || l[0];
    if (owner && String(owner.id) === String(card.id)) return { f, b, bill };
  }
  return null;
}
// The balance the bank last reported for a cash / bank account mapped as a whole, in its own currency; null if none.
function bankBalanceOf(a) {
  if (!a || a.type === 'card') return null;
  for (const f of bankFeeds()) for (const b of f.accounts || []) if (b?.type !== 'card' && String(b.id) === String(a.bankLink || '') && b.balance != null && Number.isFinite(Number(b.balance)) && bankCur(b.currency) === acctCur(a)) return Number(b.balance);
  return null;
}
function bankSt() { return window.__bank || (window.__bank = { tab: 'todo', link: null, bank: '', workerCfg: false }); }
// ---- Cloudflare Worker one-click sync (Option A: user's own Worker + Cloudflare Queues) ----
function bankWork() { return window.__bankWork || (window.__bankWork = { status: null, run: null, challenge: null, capBusy: false, busy: false, error: '', timer: null, doneCount: 0, dismissedRunId: '', ctbcApprove: false, ctbcMsg: '', traceOpen: false, obs: null }); }
function bankFmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const m = Math.floor(n / 60000), s = Math.round((n % 60000) / 1000);
  return `${m}m${String(s).padStart(2, '0')}s`;
}
function bankObsEnsure(runId) {
  const w = bankWork();
  if (!runId) return w.obs;
  if (!w.obs || w.obs.runId !== runId) w.obs = { runId, syncClickedAt: 0, pulledAt: 0, banks: {} };
  return w.obs;
}
function bankObsBank(obs, bank) {
  if (!obs || !bank) return null;
  if (!obs.banks[bank]) obs.banks[bank] = {};
  return obs.banks[bank];
}
function bankObsUpdate(run, challenge) {
  if (!run?.id) return;
  const obs = bankObsEnsure(run.id), nowMs = Date.now();
  for (const k of run.banks || []) {
    const it = run.items?.[k]; if (!it) continue;
    const b = bankObsBank(obs, k);
    if (it.state === 'running' && !b.firstRunningAt) b.firstRunningAt = nowMs;
    if (it.phase === 'fetching' && !b.fetchingAt) b.fetchingAt = nowMs;
    if (['done', 'error', 'skipped', 'paused', 'cancelled'].includes(it.state) && !b.finishedAt) b.finishedAt = nowMs;
  }
  if (challenge?.id && challenge?.bank) {
    const b = bankObsBank(obs, challenge.bank);
    if (!b.captchaShownAt) b.captchaShownAt = nowMs;
    if (b.lastCapId !== challenge.id) { b.lastCapId = challenge.id; b.lastCapShownAt = nowMs; }
  }
}
function bankFormatTraceText(run, obs, statusBanks) {
  const lines = ['=== 帳小簿銀行同步耗時紀錄 ==='];
  const entries = [];
  if (run?.banks?.length) {
    let browserSum = 0;
    for (const k of run.banks) {
      const it = run.items?.[k] || {};
      if (it.timing?.browserMs > 0) browserSum += Number(it.timing.browserMs) || 0;
      entries.push({ key: k, name: it.name || k, state: it.state || '', phase: it.phase || '', error: it.error || '', timing: it.timing || statusBanks?.[k]?.last?.timing || null });
    }
    const startTxt = run.startedAt ? bankAge(run.startedAt) : '';
    lines.push(`批次：${startTxt || '—'}${browserSum > 0 ? `｜瀏覽器合計 ${bankFmtMs(browserSum)}` : ''}`);
  } else if (statusBanks) {
    for (const [k, info] of Object.entries(statusBanks)) {
      if (!info?.last?.timing) continue;
      entries.push({ key: k, name: info.name || k, state: info.last.ok ? 'done' : (info.last.skipped ? 'skipped' : 'error'), phase: '', error: info.last.error || '', timing: info.last.timing });
    }
  }
  for (const e of entries) {
    const tm = e.timing;
    const parts = [`狀態 ${e.state || '—'}`];
    if (tm?.totalMs != null) parts.push(`總耗時 ${bankFmtMs(tm.totalMs)}`);
    if (tm?.workMs != null && tm.queueWaitMs > 0) parts.push(`執行 ${bankFmtMs(tm.workMs)}（排隊 ${bankFmtMs(tm.queueWaitMs)}）`);
    if (tm?.browserMs > 0) parts.push(`瀏覽器 ${bankFmtMs(tm.browserMs)}${tm.browserLaunchMs != null ? `／啟動 ${bankFmtMs(tm.browserLaunchMs)}` : ''}`);
    if (tm?.egressStats) {
      const g = tm.egressStats;
      parts.push(`代發 proxied=${g.proxied} cached=${g.cached} aborted=${g.aborted} failed=${g.failed}`);
    }
    lines.push('', `[${e.name}] ${parts.join('｜')}`);
    if (e.error) lines.push(`  錯誤：${String(e.error).replace(/\s+/g, ' ').slice(0, 140)}`);
    for (const ev of tm?.trace || []) {
      const msTxt = `+${(Number(ev.ms || 0) / 1000).toFixed(1)}s`.padStart(6);
      const dtTxt = `(+${(Number(ev.dt || 0) / 1000).toFixed(1)}s)`.padStart(8);
      const stepTxt = String(ev.step || '').padEnd(18);
      lines.push(`  ${ev.at || ''} ${msTxt} ${dtTxt}  ${stepTxt} ${ev.detail || ''}`.trimEnd());
    }
    const bo = obs && (!run?.id || obs.runId === run.id) ? obs.banks?.[e.key] : null;
    if (bo) {
      const op = [];
      if (obs.syncClickedAt && bo.captchaShownAt) op.push(`送出→見圖 ${bankFmtMs(bo.captchaShownAt - obs.syncClickedAt)}`);
      if (bo.captchaSubmittedAt && bo.fetchingAt && bo.fetchingAt >= bo.captchaSubmittedAt) op.push(`送圖→讀取中 ${bankFmtMs(bo.fetchingAt - bo.captchaSubmittedAt)}`);
      if (obs.syncClickedAt && bo.finishedAt) op.push(`送出→App顯示完成 ${bankFmtMs(bo.finishedAt - obs.syncClickedAt)}`);
      if (bo.finishedAt && obs.pulledAt && obs.pulledAt >= bo.finishedAt) op.push(`雲端拉回 ${bankFmtMs(obs.pulledAt - bo.finishedAt)}`);
      if (op.length) lines.push(`  [App 觀測] ${op.join('｜')}`);
    }
  }
  return lines.join('\n');
}
async function bankCopyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch { return false; }
}
function bankWorkerUrlClean(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s?#]*)?$/i.test(s)) return s;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(?:\/[^\s?#]*)?$/i.test(s)) return s;
  return null;
}
function bankWorkerUrl() { return bankWorkerUrlClean(typeof prefs === 'function' ? prefs().bankWorkerUrl : '') || ''; }
function bankWorkerUrlSave(v) {
  const clean = bankWorkerUrlClean(v);
  if (clean === null) throw new Error('Worker 網址必須是 https:// 開頭的正確網址');
  if (typeof setPref === 'function') setPref('bankWorkerUrl', clean);
  return clean;
}
function bankWorkerOwner() { return typeof prefSyncUser === 'function' ? prefSyncUser() : ''; }
function bankWorkerToken() {
  try {
    const raw = JSON.parse(localStorage.getItem('moze-bank-worker-token-v1') || 'null');
    return raw && String(raw.owner || '') === bankWorkerOwner() ? String(raw.token || '') : '';
  } catch { return ''; }
}
function bankWorkerTokenSave(tok) {
  const t = String(tok || '').trim();
  try {
    if (!t) localStorage.removeItem('moze-bank-worker-token-v1');
    else localStorage.setItem('moze-bank-worker-token-v1', JSON.stringify({ owner: bankWorkerOwner(), token: t }));
  } catch { /* private mode */ }
}
async function bankWorkerCall(path, { method = 'GET', body, contentType } = {}) {
  const base = bankWorkerUrl();
  if (!base) throw new Error('尚未設定 Cloudflare Worker 網址');
  const token = bankWorkerToken() || (await window.MozeSync?.getAccessToken?.()) || '';
  if (!token) throw new Error('請先登入帳小簿雲端同步，或在連線設定填入存取權杖');
  const headers = { authorization: `Bearer ${token}`, ...(contentType ? { 'content-type': contentType } : {}) };
  let r;
  try { r = await fetch(base + path, { method, headers, ...(body !== undefined ? { body } : {}) }); }
  catch (e) { throw new Error(`無法連線到 Worker（請確認網址正確、已開啟 workers_dev 且允許目前網域）：${e?.message || e}`); }
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) throw new Error(data?.error || (r.status === 404 ? 'Worker 回應 404（請確認網址與驗證設定）' : `Worker 回應錯誤（HTTP ${r.status}）`));
  return data || {};
}
function bankRunActive(run) {
  return !!run && !run.finishedAt && !run.cancelled && (run.banks || []).some(k => {
    const st = run.items?.[k]?.state;
    return st === 'queued' || st === 'running';
  });
}
function bankRunCounts(run) {
  const banks = run?.banks || [];
  let done = 0, failed = 0, paused = 0, active = 0, cancelled = 0, skipped = 0;
  for (const k of banks) {
    const st = run.items?.[k]?.state;
    if (st === 'done') done++;
    else if (st === 'paused') paused++;
    else if (st === 'error') failed++;
    else if (st === 'cancelled') cancelled++;
    else if (st === 'skipped') skipped++;
    else if (st === 'queued' || st === 'running') active++;
  }
  return { total: banks.length, done, failed, paused, active, cancelled, skipped, finished: done + failed + paused + cancelled + skipped };
}
function bankPhaseLabel(it) {
  if (!it) return '';
  if (it.state === 'queued') return it.phase === 'waiting_quota' ? `等待額度（重試 ${it.retries || 1}）` : '排隊中';
  if (it.state === 'running') {
    if (it.phase === 'waiting_captcha') return '請輸入驗證碼';
    if (it.phase === 'verifying') return '驗證登入中…';
    if (it.phase === 'fetching') return '讀取明細中…';
    if (it.phase === 'saving') return '寫入雲端…';
    return '登入讀取中…';
  }
  if (it.state === 'done') return `✓ ${it.accounts || 0} 帳戶・${it.tx || 0} 筆`;
  if (it.state === 'skipped') return '已略過';
  if (it.state === 'paused') return '已暫停';
  if (it.state === 'cancelled') return '已取消';
  return '失敗';
}
function bankWorkerPollStop() {
  const w = bankWork();
  if (w.timer) { clearInterval(w.timer); w.timer = null; }
}
function bankWorkerPollStart() {
  const w = bankWork();
  bankWorkerPollStop();
  w.timer = setInterval(() => {
    const bg = document.getElementById('bankBg');
    if (!bg || bg.hidden) { bankWorkerPollStop(); return; }
    bankWorkerFetchStatus({ quiet: true, fromPoll: true });
  }, 2000);
}
async function bankWorkerFetchStatus({ quiet = false, fromPoll = false } = {}) {
  if (!bankWorkerUrl()) return null;
  const w = bankWork();
  try {
    const data = await bankWorkerCall('/status');
    const prevActive = bankRunActive(w.run), prevDone = w.doneCount || 0, prevCapId = w.challenge?.id || '';
    w.status = data;
    w.run = data.run || null;
    w.challenge = data.challenge || null;
    bankObsUpdate(w.run, w.challenge);
    if ((w.challenge?.id || '') !== prevCapId || !w.challenge) w.capBusy = false;
    w.error = '';
    const c = bankRunCounts(w.run);
    w.doneCount = c.done;
    const nowActive = bankRunActive(w.run);
    if (nowActive) {
      w.dismissedRunId = '';
      if (!w.timer) bankWorkerPollStart();
      if (fromPoll && c.done > prevDone) await bankPull(false);
    } else if (fromPoll || prevActive) {
      bankWorkerPollStop();
      w.challenge = null;
      w.capBusy = false;
      if (prevActive && w.run) {
        await bankPull(false);
        if (w.obs && w.obs.runId === w.run.id) w.obs.pulledAt = Date.now();
        const parts = [];
        if (c.done) parts.push(`${c.done} 家成功`);
        if (c.skipped) parts.push(`${c.skipped} 家已略過`);
        if (c.paused) parts.push(`${c.paused} 家已暫停`);
        if (c.failed) parts.push(`${c.failed} 家失敗`);
        if (c.cancelled) parts.push(`${c.cancelled} 家已取消`);
        if (parts.length) toast(`銀行同步完成：${parts.join('、')}`);
      }
    }
    renderBank();
    return data;
  } catch (e) {
    if (!quiet) { w.error = e?.message || String(e); renderBank(); }
    if (fromPoll) bankWorkerPollStop();
    return null;
  }
}
async function bankChallengeReply(action, code) {
  const w = bankWork(), ch = w.challenge;
  if (!ch?.id || w.capBusy) return;
  const clean = action === 'submit' ? String(code || '').trim() : '';
  if (action === 'submit' && !/^[0-9A-Za-z-]{1,16}$/.test(clean)) { toast('請輸入正確的驗證碼'); return; }
  w.capBusy = true; w.error = ''; renderBank();
  try {
    const bo = bankObsBank(bankObsEnsure(ch.runId || w.run?.id), ch.bank);
    if (bo && action === 'submit') bo.captchaSubmittedAt = Date.now();
    await bankWorkerCall('/challenge', { method: 'POST', contentType: 'application/json; charset=utf-8', body: JSON.stringify({ id: ch.id, action, code: clean }) });
    if (action === 'skip') toast(`已略過 ${ch.name}`);
    else if (action === 'refresh') toast('正在重新取得驗證碼圖片…');
    else if (action === 'email' || action === 'sms') toast(`正在寄送 ${action === 'sms' ? '簡訊' : 'Email'} 驗證碼…`);
    else toast('已送出驗證碼，等待銀行登入…');
    setTimeout(() => bankWorkerFetchStatus({ quiet: true, fromPoll: true }), 500);
  } catch (e) {
    w.capBusy = false;
    toast(e?.message || String(e));
    renderBank();
  }
}
async function bankWorkerSync(bank = '') {
  const w = bankWork();
  if (w.busy) return;
  w.busy = true; w.error = ''; renderBank();
  try {
    const clickedAt = Date.now();
    const q = bank ? `?bank=${encodeURIComponent(bank)}` : '';
    const res = await bankWorkerCall(`/sync${q}`, { method: 'POST' });
    w.run = res.run || null;
    if (w.run?.id) {
      const obs = bankObsEnsure(w.run.id);
      if (!obs.syncClickedAt) obs.syncClickedAt = clickedAt;
    }
    w.dismissedRunId = '';
    w.doneCount = bankRunCounts(w.run).done;
    if (res.alreadyRunning) toast('已有銀行同步正在進行中');
    else toast(bank ? `已排入同步：${w.run?.items?.[bank]?.name || bank}` : `已排入一鍵同步（${w.run?.banks?.length || 0} 家銀行）`);
    if (bankRunActive(w.run)) bankWorkerPollStart();
  } catch (e) {
    w.error = e?.message || String(e);
    toast(w.error);
  } finally {
    w.busy = false;
    renderBank();
  }
}
async function bankWorkerCancel() {
  const w = bankWork();
  try {
    const res = await bankWorkerCall('/cancel', { method: 'POST' });
    if (res.run) w.run = res.run;
    if (!bankRunActive(w.run)) bankWorkerPollStop();
    toast('已送出停止同步');
  } catch (e) {
    w.error = e?.message || String(e);
    toast(w.error);
  }
  renderBank();
}
async function bankWorkerResume(bank, andSync) {
  const w = bankWork();
  try {
    await bankWorkerCall(`/resume?bank=${encodeURIComponent(bank)}`, { method: 'POST' });
    toast(bank === 'all' ? '已解除所有銀行暫停' : '已解除暫停');
    await bankWorkerFetchStatus({ quiet: true });
    if (andSync) await bankWorkerSync(bank === 'all' ? '' : bank);
  } catch (e) {
    w.error = e?.message || String(e);
    toast(w.error);
    renderBank();
  }
}
async function bankCtbcApproveStart() {
  const w = bankWork();
  if (w.ctbcApprove) return;
  w.ctbcApprove = true; w.error = '';
  w.ctbcMsg = '正在連線中國信託…請在手機中信 App 按「確認」（約 2 分半）；若收到 Email 驗證碼，請在下方輸入四位數字。';
  renderBank();
  try {
    const res = await bankWorkerCall('/sync?bank=ctbc&approve=1', { method: 'POST' });
    const item = res?.results?.[0];
    w.ctbcApprove = false; w.ctbcMsg = '';
    if (item?.ok) {
      await bankPull(false);
      await bankWorkerFetchStatus({ quiet: true });
      toast(`中國信託核准並同步完成（${item.accounts} 個帳戶、${item.tx} 筆明細）`);
    } else {
      w.error = item?.error || '中國信託核准未成功，請稍後再試';
      toast(w.error);
    }
  } catch (e) {
    w.ctbcApprove = false; w.ctbcMsg = '';
    w.error = e?.message || String(e);
    toast(w.error);
  }
  renderBank();
}
async function bankCtbcSendOtp(code) {
  const clean = String(code || '').trim();
  if (!/^\d{4}$/.test(clean)) { toast('請輸入四位數 Email 驗證碼'); return; }
  const w = bankWork();
  try {
    await bankWorkerCall('/otp?bank=ctbc', { method: 'POST', body: clean, contentType: 'text/plain; charset=utf-8' });
    w.ctbcMsg = '已送出四位數驗證碼，等待中國信託回應…';
    toast('已送出驗證碼');
  } catch (e) {
    toast(e?.message || String(e));
  }
  renderBank();
}
function bankDayDiff(a, b) { const x = invDayNum(a), y = invDayNum(b); return x === null || y === null ? null : x - y; }
// Each record's effect on each account (the same numbers the balances use), indexed by account.
function bankIndex() {
  const by = new Map(), ids = new Set(), acctOf = new Map(), rowOf = new Map(), groups = new Map();
  for (const f of bankFeeds()) for (const x of f.tx) { ids.add(x.id); acctOf.set(x.id, bankRowKey(f, x)); rowOf.set(x.id, x); }
  const used = new Map();
  for (const t of state.transactions || []) {
    for (const k of bankTxIds(t)) if (ids.has(k) && !used.has(k)) used.set(k, t);
    for (const [aid, eff] of ledgerEffects(t)) {
      const k = String(aid), c = Math.round(Number(eff) * 100);
      if (!by.has(k)) by.set(k, []);
      if (t.splitGroup?.id) {
        const gk = `${k}:${t.splitGroup.id}`;
        if (groups.has(gk)) { const g = groups.get(gk); g.eff += c; g.group.push(t); continue; }
        const g = { t, eff: c, group: [t] }; groups.set(gk, g); by.get(k).push(g);
      } else by.get(k).push({ t, eff: c });
    }
  }
  return { by, ids, used, acctOf, rowOf };
}
// A record can be paired with up to one bank row per bank account (a transfer with both ends): t.bankId, plus t.bankIds when two.
function bankTxIds(t) { return [...new Set([t?.bankId, ...(Array.isArray(t?.bankIds) ? t.bankIds : [])].filter(k => k != null && k !== '').map(String))]; }
function bankGroupPeers(t, sameAcct) {
  if (!t?.splitGroup || t.kind === 'transfer' || typeof splitGroupOf !== 'function') return [t];
  const g = splitGroupOf(t).filter(m => !sameAcct || String(m.account) === String(t.account));
  return g.length ? g : [t];
}
function bankLinkOne(t, k, sig) {
  // rows no longer in any feed are dropped (as a single bankId used to be overwritten)
  const live = new Set(bankFeeds().flatMap(f => f.tx.map(x => String(x.id)))), all = [...new Set([...bankTxIds(t).filter(x => live.has(x)), k])];
  t.bankId = all[0]; if (all.length > 1) t.bankIds = all; else delete t.bankIds;
  if (t.bankNo) t.bankNo = t.bankNo.filter(x => x !== k);
  if (sig && !t.bankSig) t.bankSig = sig;
}
function bankLinkTx(t, bankId, sig) {
  const k = String(bankId);
  for (const m of bankGroupPeers(t, true)) bankLinkOne(m, k, sig);
  return t;
}
function bankUnlinkOne(t, k) {
  const all = bankTxIds(t).filter(x => x !== k);
  // no bank row left: forget the words too, so a wrong pairing is not learned from
  if (all.length) t.bankId = all[0]; else { delete t.bankId; delete t.bankSig; }
  if (all.length > 1) t.bankIds = all; else delete t.bankIds;
  t.bankNo = [...new Set([...(t.bankNo || []), k])].slice(-10);
}
function bankUnlinkTx(t, bankId) {
  const k = String(bankId);
  for (const m of bankGroupPeers(t, false)) bankUnlinkOne(m, k);
  return t;
}
function bankItems(ix = bankIndex()) {
  const out = [];
  for (const f of bankFeeds()) for (const x of f.tx) { const a = bankLinked(ix.acctOf.get(x.id)); out.push({ f, x, a, t: ix.used.get(x.id) || null, skip: !!a && (a.bankSkip || []).includes(x.id), early: !!a && !!a.bankFrom && x.date < a.bankFrom }); }
  bankMainPays(out, ix);
  return out;
}
function bankIsCardPay(txt) { return /繳款|扣繳|自扣|自動轉帳|payment/i.test(String(txt || '')); }
// A payment of the combined bill of a card account mapped card by card: it carries no card number and belongs to the main
// account, so no card has to be mapped for it.
function bankIsMainPay(f, b, x) {
  const txt = `${x.desc || ''} ${x.party || ''}`;
  return b?.type === 'card' && x.acct === b.id && Number(x.amount) > 0 && !/^\d{4}$/.test(String(x.card || '')) && bankIsCardPay(txt) && !/退款|退貨|刷退|回饋|折抵|手續費/.test(txt)
    && !bankLinked(b.id) && (state.accounts || []).some(a => String(a.bankLink || '').startsWith(`${b.id}:`));
}
// Marks those rows (pay) and finds where the money came from (from), display only: the bank account's own card-payment row
// { x, a }, else a transfer to one of the cards { t }. Same currency and amount, within 3 days, unique on both sides.
function bankMainPays(items, ix) {
  const pays = items.filter(i => !i.a && !i.t && bankIsMainPay(i.f, (i.f.accounts || []).find(b => b.id === i.x.acct), i.x)); if (!pays.length) return;
  const cents = v => Math.round(Number(v) * 100), near = (d, x) => { const g = bankDayDiff(d, x.date); return g !== null && Math.abs(g) <= 3; };
  const outs = items.filter(o => o.a && o.a.type !== 'card' && Number(o.x.amount) < 0);
  const rows = p => {
    const src = `${p.x.acct}:`, mine = a => String(a?.bankLink || '').startsWith(src);
    return outs.filter(o => cents(o.x.amount) === -cents(p.x.amount) && bankCur(o.x.currency) === bankCur(p.x.currency) && near(o.x.date, p.x)
      && (o.t ? o.t.kind === 'transfer' && mine(acct(o.t.toAccount)) : /信用卡|卡費|卡款|卡扣|繳卡|卡.{0,4}(?:扣款|自扣|扣繳)/.test(`${o.x.desc || ''} ${o.x.party || ''}`)));
  };
  const txs = p => {
    const src = `${p.x.acct}:`;
    return (state.transactions || []).filter(t => t.kind === 'transfer' && near(t.date, p.x) && cents(t.toAmount ?? t.amount) === cents(p.x.amount)
      && String(acct(t.toAccount)?.bankLink || '').startsWith(src) && acctCur(acct(t.toAccount)) === bankCur(p.x.currency) && !bankTxIds(t).some(k => String(ix.acctOf.get(k) || '').startsWith(src)));
  };
  const pair = (find, wrap) => {
    const open = pays.filter(p => !p.from), c = open.map(find), n = new Map();
    for (const l of c) for (const e of l) n.set(e, (n.get(e) || 0) + 1);
    open.forEach((p, k) => { if (c[k].length === 1 && n.get(c[k][0]) === 1) p.from = wrap(c[k][0]); });
  };
  for (const p of pays) p.pay = true;
  pair(rows, o => ({ x: o.x, a: o.a })); pair(txs, t => ({ t }));
}
function bankTodo(l) { return l.filter(i => i.a && !i.t && !i.skip && !i.early); }
// What a bank row is waiting for, shown in the 「全部明細」 and 「未列入」 lists. Every row has exactly one kind, so the tab counts add up.
function bankKind(i) { return i.t || i.from ? 'done' : i.pay ? 'pay' : !i.a ? 'unmapped' : i.skip ? 'skip' : i.early ? 'early' : 'todo'; }
function bankNewest(l) { return l.slice().sort((p, q) => (q.x.date + (q.x.time || '')).localeCompare(p.x.date + (p.x.time || ''))); }
// 帳小簿 accounts a bank account can map to: cards to cards, everything else to non-cards.
function bankMapOpts(b) { return (state.accounts || []).filter(x => !x.archived && (b.type === 'card' ? x.type === 'card' : x.type !== 'card')); }
// Common Taiwan bank names, by the bank-agent source key.
function bankAllWords() {
  return { esun: /玉山|e\.?sun/i, ctbc: /中信|中國信託|ctbc/i, cathay: /國泰|世華|cube|koko/i, fubon: /富邦|北富銀|北富/i, taishin: /台新|richart|飛狗|黑狗|太陽|玫瑰/i, sinopac: /永豐|大戶|dawho/i,
    linebank: /line\s*bank|連線/i, dbs: /星展|dbs/i, ubot: /聯邦/i, first: /第一銀行|第一商銀|一銀/i, hncb: /華南/i, mega: /兆豐/i, feib: /遠東|遠銀/i, hsbc: /匯豐|hsbc/i, sc: /渣打/i, post: /郵局|中華郵政|郵政/i,
    bot: /台灣銀行|臺灣銀行|台銀|臺銀/i, landbank: /土地銀行|土銀/i, tcb: /合作金庫|合庫/i, chb: /彰化銀行|彰銀/i, scsb: /上海商銀|上海銀行/i, yuanta: /元大/i, kgi: /凱基/i,
    nextbank: /將來銀行|將來/i, rakuten: /樂天銀行|樂天/i, bankee: /bankee/i, jkos: /街口/i, ipass: /一卡通\s*money|ipass\s*money/i };
}
// Every bank named in the text, as bankAllWords() keys.
function bankHits(txt) { const w = bankAllWords(), s = String(txt || ''); return Object.keys(w).filter(k => w[k].test(s)); }
function bankWords(src) { return bankAllWords()[src] || null; }
// Full-width letters and digits (ＣＤ轉收, ＡＴＭ) as half-width.
// Masked account numbers keep four or five digits; accounts are linked by the last four.
function bankTail4(txt) { return String(txt || '').replace(/([*＊]{2,}|…)\d(\d{4})(?!\d)/g, '$1$2'); }
function bankNormText(txt) { return String(txt || '').replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)); }
// What turns a bank's name into an insurer / securities firm / holding company when it comes right after it.
function bankFirmTail() { return '(?:金?(?:人壽|產險|產物|證券|投信)|產(?=\\s|$)|金控|金(?=\\s|$))'; }
// An explicit 「<銀行A>轉<銀行B>」 (中信轉聯邦, 中信銀行 轉入 聯邦銀行, 中信→聯邦) → { from, to, text } | null
function bankPairInText(txt) {
  const s = bankNormText(txt), words = Object.entries(bankAllWords()), firm = new RegExp('^' + bankFirmTail());
  // the longest bank name matching the (anchored) pattern around it
  const find = (part, pat, not) => words.reduce((best, [key, w]) => {
    const m = key === not ? null : part.match(new RegExp(pat(`(?:台北|臺北)?(?:${w.source})+`), 'i'));
    return m && (!best || m[0].length > best.text.length) ? { key, text: m[0] } : best;
  }, null);
  for (const m of s.matchAll(/轉帳?[入出到給至]?|→|->/g)) {
    const head = s.slice(0, m.index).trimEnd(), tail = s.slice(m.index + m[0].length).trimStart();
    const from = find(head.slice(-12), name => `${name}(?:銀行|銀)?$`); if (!from) continue;
    const to = find(tail.slice(0, 12), name => '^' + name, from.key); if (!to || firm.test(tail.slice(to.text.length))) continue;
    return { from: from.key, to: to.key, text: s.slice(head.length - from.text.length, s.length - tail.length + to.text.length) };
  }
  return null;
}
// One unmapped 帳小簿 account whose name names this bank (and the last four digits, when several do), in the same currency.
function bankSuggest(f, b) {
  const w = bankWords(f?.source); if (!w || bankLinked(b.id)) return null;
  const l4 = (String(b.id).match(/:(\d{4})(?::|$)/) || [])[1], l = bankMapOpts(b).filter(x => !x.bankLink && acctCur(x) === bankCur(b.currency) && w.test(String(x.name || '')));
  const hit = l4 ? l.filter(x => String(x.name || '').includes(l4)) : [];
  // one card of several is never offered an account named after another card's number
  const other = x => b.type === 'card' && !!l4 && /\d{4}/.test(String(x.name || ''));
  return hit.length === 1 ? hit[0] : l.length === 1 && !other(l[0]) ? l[0] : null;
}
// How far the 帳小簿 balance (without future-dated records) is from the bank's, or null when they cannot be compared.
function bankDiff(a, b, fut) { if (!a || b.balance == null || acctCur(a) !== bankCur(b.currency)) return null; return Math.round((Number(b.balance) - acctNow(a, fut || acctFuture())) * 100) / 100; }
// A record is free for this bank row when it is not paired with another row that still exists.
// A transfer may also hold one row of the other bank account it touches.
function bankFree(t, x, ix) {
  if ((t.bankNo || []).includes(x.id)) return false;
  const active = bankTxIds(t).filter(k => k !== x.id && ix.ids.has(k));
  if (!active.length) return true;
  if (t.kind === 'transfer') return !active.some(k => ix.acctOf?.get(k) === (ix.acctOf?.get(x.id) ?? bankKey(x.acct, x.card)));
  return false;
}
function bankCandFree(e, x, ix) { return (e.group || [e.t]).every(m => bankFree(m, x, ix)); }
function bankCands(i, ix, wide) {
  const amt = Math.round(Number(i.x.amount) * 100), seen = new Set(), me = String(i.a.id);
  const same = (ix.by.get(me) || []).filter(e => { const g = bankDayDiff(e.t.date, i.x.date); if (g === null || seen.has(e.t) || !bankCandFree(e, i.x, ix)) return false; const ok = wide ? Math.abs(g) <= 30 : e.eff === amt && Math.abs(g) <= 3; if (ok) seen.add(e.t); return ok; });
  if (!wide) return same;
  const other = [];
  for (const [aid, list] of ix.by) {
    if (aid === me) continue;
    const oa = acct(aid); if (!oa || oa.archived) continue;
    for (const e of list) {
      if (e.t.kind === 'transfer' || e.eff !== amt || seen.has(e.t) || !bankCandFree(e, i.x, ix)) continue;
      const g = bankDayDiff(e.t.date, i.x.date); if (g === null || Math.abs(g) > 14) continue;
      seen.add(e.t); other.push({ ...e, otherAcct: oa });
    }
  }
  return [...same, ...other];
}
function bankAutoPairs(ix = bankIndex()) {
  const todo = bankTodo(bankItems(ix)), c = todo.map(i => bankCands(i, ix)), n = new Map();
  // unique per account: a transfer can pair with one row on each of its two accounts in the same pass
  const per = t => { if (!n.has(t)) n.set(t, new Map()); return n.get(t); };
  todo.forEach((i, k) => { for (const e of c[k]) { const m = per(e.t), a = String(i.a.id); m.set(a, (m.get(a) || 0) + 1); } });
  return todo.flatMap((i, k) => (c[k].length === 1 && n.get(c[k][0].t).get(String(i.a.id)) === 1 ? [[i, c[k][0].t]] : []));
}
function bankAutoMatch() { const p = bankAutoPairs(); for (const [i, t] of p) bankLinkTx(t, i.x.id, bankSig(i.x.desc, i.x.party)); return p.length; }
function bankItemById(k) { return bankItems().find(i => i.x.id === k) || null; }

// ---- what a bank row is: learned from earlier records first, then common Taiwan bank wording ----
// The row's words without dates, times, long numbers (card / account numbers) and punctuation, to recognise the same payee again.
function bankSig(desc, party) {
  const d = String(desc || '').trim(), p = String(party || '').trim(), s = !p || d.includes(p) ? d : !d || p.includes(d) ? p : `${d} ${p}`;
  const v = s.toLowerCase().replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ').replace(/\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{1,4})?/g, ' ').replace(/[*＊]+\d*|\d{4,}/g, ' ').replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
  return v.replace(/\s/g, '').length < 2 ? '' : v.slice(0, 40);
}
// Earlier records by the bank-row words they came from, newest first (built once per index).
function bankLearnIndex(ix) {
  if (ix.learn) return ix.learn;
  const m = new Map(), l = state.transactions || [];
  for (let k = l.length - 1; k >= 0; k--) {
    const t = l[k]; if (!t || ['loan', 'loanPayment', 'balance_adjustment'].includes(t.kind)) continue;
    const s = new Set(t.bankSig ? [t.bankSig] : []);
    for (const b of bankTxIds(t)) { const r = ix.rowOf?.get(b), g = r ? bankSig(r.desc, r.party) : ''; if (g) s.add(g); }
    for (const g of s) { if (!m.has(g)) m.set(g, []); m.get(g).push(t); }
  }
  ix.learn = m; return m;
}
function bankTransferLabel(out, other, name) { return `${name || '轉帳'} ${out ? '→' : '←'} ${other.name}`; }
function bankLearn(i, ix) {
  const sig = bankSig(i?.x?.desc, i?.x?.party); if (!sig || !i.a) return null;
  const out = Number(i.x.amount) < 0, me = String(i.a.id);
  for (const ht of bankLearnIndex(ix || bankIndex()).get(sig) || []) {
    if (ht.kind === 'transfer') {
      // only a transfer recorded on this same account, in the same direction
      const from = String(ht.account) === me, to = String(ht.toAccount) === me;
      if (!(out ? from : to)) continue;
      const other = acct(out ? ht.toAccount : ht.account);
      if (other.id == null || other.archived || String(other.id) === me || acctCur(other) !== acctCur(i.a)) continue;
      return { kind: 'transfer', account: out ? i.a.id : other.id, toAccount: out ? other.id : i.a.id, category: '', name: ht.name || '轉帳', merchant: '', note: '', label: bankTransferLabel(out, other, ht.name), reason: 'history', ready: true };
    }
    if ((ht.kind === 'expense' && out) || (ht.kind === 'income' && !out)) {
      const c = (state.categories || []).find(x => String(x.id) === String(ht.category));
      if (!ht.category || !c || c.hidden) continue;
      return { kind: ht.kind, account: i.a.id, toAccount: '', category: String(ht.category), name: ht.name || '', merchant: bankPayee(i.x) || bankNoAcct(ht.merchant) || (bankNoAcct(i.x.party) || bankNoAcct(i.x.desc)).slice(0, 40), note: '', label: `${ht.kind === 'income' ? '收入' : '支出'} · ${cat(ht.category).name}`, reason: 'history', ready: true };
    }
  }
  return null;
}
// The bank named in the text, as a bankAllWords() key, or ''.
function bankHit(txt) { const w = bankAllWords(); return Object.keys(w).find(k => w[k].test(String(txt || ''))) || ''; }
function bankIsBank(src, a) { const w = bankWords(src); return !!src && ((!!w && w.test(String(a.name || ''))) || String(a.bankLink || '').startsWith(src + ':')); }
function bankOpenAccts(cur, ok) { return (state.accounts || []).filter(a => !a.archived && acctCur(a) === cur && ok(a)); }
// The cash account a withdrawal goes to: the only one, else the one last transferred with, else the only 錢包/現金; null when unsure.
function bankCashAcct(from, cur) {
  const l = bankOpenAccts(cur, a => a.type === 'cash'); if (l.length <= 1) return l[0] || null;
  const ids = new Set(l.map(a => String(a.id))), f = String(from?.id ?? ''); let best = null, at = '';
  for (const t of state.transactions || []) {
    if (t?.kind !== 'transfer') continue; const s = String(t.account), d = String(t.toAccount), o = s === f && ids.has(d) ? d : d === f && ids.has(s) ? s : null;
    const when = `${t.date || ''} ${t.time || ''}`; if (o && when >= at) { best = o; at = when; }
  }
  if (best) return l.find(a => String(a.id) === best);
  const w = l.filter(a => /錢包|現金/.test(String(a.name || ''))); return w.length === 1 ? w[0] : null;
}
// The credit card a bank-side card payment goes to; null unless exactly one fits.
function bankFindCard(txt, feedSrc, from, cur) {
  const cards = bankOpenAccts(cur, a => a.type === 'card'), hit = bankHit(txt), fid = String(from?.id ?? ''), payer = a => a.payFrom != null && String(a.payFrom) === fid;
  let l = hit ? cards.filter(a => bankIsBank(hit, a)) : cards.filter(a => payer(a) || bankIsBank(feedSrc, a));
  if (l.length > 1) { const d4 = bankTail4(txt).match(/\d{4}/g) || [], n = l.filter(a => d4.some(d => String(a.name || '').includes(d) || String(a.bankLink || '').includes(d))); if (n.length) l = n; }
  if (l.length > 1) { const n = l.filter(payer); if (n.length) l = n; }
  if (l.length === 1) return l[0];
  // Consolidated bank bill: multiple subcards sharing one bank feed are billed together, so any of them settles the bill.
  if (l.length > 1) {
    const base = a => String(a.bankLink || '').replace(/:\d{4}$/, ''), b0 = base(l[0]);
    if (b0 && l.every(a => base(a) === b0)) {
      const parent = l.find(a => String(a.bankLink || '') === b0); if (parent) return parent;
      const ids = new Set(l.map(a => String(a.id))); let best = null, at = '';
      for (const t of state.transactions || []) {
        if (t?.kind !== 'transfer' || String(t.account) !== fid || !ids.has(String(t.toAccount))) continue;
        const when = `${t.date || ''} ${t.time || ''}`; if (when >= at) { best = String(t.toAccount); at = when; }
      }
      return (best && l.find(a => String(a.id) === best)) || l[0];
    }
  }
  return null;
}
// Cards to offer when a bank-side card payment has no clear card. A foreign-currency account may also pay a card kept in TWD
// (雙幣卡, 永豐幣倍卡); those need the entry form, as the TWD amount is not in the bank row.
function bankPayCards(i) {
  const cur = acctCur(i.a), fx = cur !== 'TWD', hit = bankHit(`${i.x.desc || ''} ${i.x.party || ''}`), fid = String(i.a.id), src = i.f?.source || '';
  const dual = a => fx && /幣倍|雙幣|多幣/.test(String(a.name || '')), payer = a => a.payFrom != null && String(a.payFrom) === fid;
  const paid = new Set((state.transactions || []).filter(t => t?.kind === 'transfer' && String(t.account) === fid).map(t => String(t.toAccount)));
  const rank = a => (paid.has(String(a.id)) ? 4 : 0) + (dual(a) ? 2 : 0) + (acctCur(a) === cur ? 1 : 0);
  return (state.accounts || []).filter(a => a.type === 'card' && !a.archived && (acctCur(a) === cur || (fx && acctCur(a) === 'TWD')) && (hit ? bankIsBank(hit, a) : payer(a) || dual(a) || bankIsBank(src, a)))
    .sort((p, q) => rank(q) - rank(p)).slice(0, 6);
}
function bankPayName(card) { return card ? `繳${card.name}${/卡$/.test(card.name) ? '' : '卡'}費` : '繳卡費'; }
// The account a card payment (seen on the card side) came from; null unless clear.
function bankFindPayFrom(card, txt, feedSrc, cur) {
  const pool = bankOpenAccts(cur, a => a.type !== 'card');
  const p = card?.payFrom != null && card.payFrom !== '' ? pool.find(a => String(a.id) === String(card.payFrom)) : null; if (p) return p;
  const hit = bankHit(txt); if (hit) { const l = pool.filter(a => bankIsBank(hit, a)); if (l.length === 1) return l[0]; }
  if (feedSrc) { const l = pool.filter(a => String(a.bankLink || '').startsWith(feedSrc + ':')); if (l.length === 1) return l[0]; }
  return null;
}
// The user's own accounts that can be the other end of a bank transfer.
function bankXferPool(fromAcct, cur) { return bankOpenAccts(cur, a => a.type !== 'card' && a.type !== 'cash' && String(a.id) !== String(fromAcct?.id)); }
// Several candidates: the ones whose name or link has four digits from the text, then the one the other bank's row is on.
function bankNarrow(l, txt, item, ix) {
  if (l.length > 1) { const d4 = bankTail4(txt).match(/\d{4}/g) || [], n = l.filter(a => d4.some(d => String(a.name || '').includes(d) || String(a.bankLink || '').includes(d))); if (n.length) l = n; }
  if (l.length > 1 && item) { const m = bankMirrorAcct(item, ix), n = m ? l.filter(a => String(a.id) === String(m.id)) : []; if (n.length) l = n; }
  return l;
}
// The user's account at this bank (a bankAllWords() key); null unless one.
function bankFindBankAcct(bankKey, fromAcct, cur, txt, item, ix) {
  const l = bankNarrow(bankXferPool(fromAcct, cur).filter(a => bankIsBank(bankKey, a)), bankNormText(txt), item, ix);
  return l.length === 1 ? l[0] : null;
}
// The user's other bank account named in the text (bank words, else the account name, else a masked account number;
// last four digits or the mirrored row when several); null unless one.
function bankFindOtherAcct(txt, fromAcct, cur, item, ix) {
  const s = bankNormText(txt), pool = bankXferPool(fromAcct, cur), tail = bankFirmTail();
  // 國泰人壽, 永豐金 … are not the user's bank
  const names = Object.values(bankAllWords()).map(w => w.source).join('|'), hits = bankHits(s.replace(new RegExp(`(?:${names})+${tail}`, 'gi'), ' ')); let keys = hits;
  if (hits.length > 1) { const k = hits.filter(h => !bankIsBank(h, fromAcct || {})); if (k.length) keys = k; }
  let l = keys.length ? pool.filter(a => keys.some(k => bankIsBank(k, a))) : [];
  if (!l.length) {
    const low = s.toLowerCase(), firm = new RegExp('^' + tail);
    l = pool.filter(a => { const n = bankNormText(a.name).trim().toLowerCase(); return n.length >= 2 && low.split(n).slice(1).some(rest => !firm.test(rest)); });
  }
  // ACH存入****4632: the account number's last four digits, as linked by the bank
  if (!l.length) { const d4 = [...bankTail4(s).matchAll(/[*＊]{2,}(\d{4})/g)].map(m => m[1]); l = pool.filter(a => d4.some(d => new RegExp(`:${d}(?::|$)`).test(String(a.bankLink || '')))); }
  l = bankNarrow(l, s, item, ix);
  return l.length === 1 ? l[0] : null;
}
// The other end of a transfer seen on another synced bank account: an unpaired row of the opposite amount, same currency,
// within a day; the account only when exactly one account has such a row.
function bankMirrorAcct(i, ix) {
  if (!i?.a || !i?.x) return null; ix = ix || bankIndex(); if (!ix?.rowOf) return null;
  const want = -Math.round(Number(i.x.amount) * 100), cur = acctCur(i.a), me = String(i.a.id), hit = new Map();
  for (const r of ix.rowOf.values()) {
    if (ix.used.has(r.id)) continue;
    const oa = bankLinked(r.acct);
    if (!oa || oa.archived || oa.type === 'card' || String(oa.id) === me || acctCur(oa) !== cur) continue;
    if ((oa.bankSkip || []).includes(r.id) || (oa.bankFrom && r.date < oa.bankFrom)) continue;
    if (Math.round(Number(r.amount) * 100) !== want) continue;
    const g = bankDayDiff(r.date, i.x.date); if (g === null || Math.abs(g) > 1) continue;
    hit.set(String(oa.id), oa);
  }
  return hit.size === 1 ? [...hit.values()][0] : null;
}
// A visible category of this kind: same name, else a sub-category containing the name, else a main category containing it.
function bankCatByNames(kind, names) {
  const l = (state.categories || []).filter(c => (c.kind || 'expense') === kind && !c.hidden), n = c => String(c.name || '');
  for (const w of names) { const c = l.find(x => n(x) === w) || l.find(x => x.parentId && n(x).includes(w)) || l.find(x => !x.parentId && n(x).includes(w)); if (c) return c; }
  return null;
}
// The row's words without the way the money was sent: 手機轉帳 says nothing about buying a 手機.
function bankNoRail(txt) {
  return String(txt || '').replace(/(?:(?:ATM|ＡＴＭ|CD|ＣＤ|手機|行動|網路|網銀|跨行|自行)\s*)+(?:轉帳|跨轉|自轉|轉(?=$|\s|\p{P}))/giu, ' ').replace(/\s+/g, ' ').trim();
}
// The row's words without a masked account number (and 轉出／轉給 right before it): that goes into the note, not the shop or name.
function bankNoAcct(txt) { return String(txt || '').replace(/(?:轉[出入給自]\s*)?(?:[*＊]{2,}|…)\d{4,5}(?!\d)/g, ' ').replace(/\s+/g, ' ').trim(); }
function bankHasAcct(txt) { return /(?:[*＊]{2,}|…)\d{4,5}(?!\d)/.test(String(txt || '')); }
// ---- 帳號對應商家: the user's own list of other people's accounts, last five digits → shop name ----
// One hidden record in `categories`, like the preferences, so it syncs to every device. list: [{ no: '13379', name }]
function bankPayeeHost() { return (state?.categories || []).find(c => c?.id === '__payees__') || null; }
function bankPayees() { const l = bankPayeeHost()?.list; return Array.isArray(l) ? l.filter(x => /^\d{5}$/.test(String(x?.no || '')) && String(x?.name || '').trim()) : []; }
// Adds, renames or (empty name) removes an account; a full number may be given. → false when it has fewer than five digits
function bankPayeeSet(no, name) {
  const n = bankNormText(no).replace(/\D/g, '').slice(-5), v = String(name || '').trim().slice(0, 40); if (n.length < 5) return false;
  const list = bankPayees().filter(x => x.no !== n); if (v) list.push({ no: n, name: v });
  const rec = { id: '__payees__', kind: 'prefs', name: '帳號對應商家（同步用）', icon: '⚙', hidden: true, order: 1e9, list, at: Date.now() }, h = bankPayeeHost();
  if (h) Object.assign(h, rec); else (state.categories = state.categories || []).push(rec);
  return true;
}
// The five digits of the other side's account in a row; '' when it shows only four (too few to tell people apart) or the
// account is one of the user's own.
function bankRowNo(x) {
  const own = (state.accounts || []).map(a => String(a.bankLink || ''));
  for (const m of bankNormText(`${x?.desc || ''} ${x?.party || ''}`).matchAll(/(?:[*＊]{2,}|…)(\d{5})(?!\d)/g)) if (!own.some(k => new RegExp(`:dep:${m[1].slice(-4)}(?::|$)`).test(k))) return m[1];
  return '';
}
function bankPayee(x) { const n = bankRowNo(x); return n ? String(bankPayees().find(p => p.no === n)?.name || '').trim() : ''; }
function bankPayeeHTML(s) {
  const l = bankPayees().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')), cur = s.payeeNo || '';
  return `<div class="recon-sheet">${sheetHead('帳號對應商家', '<button type="button" class="ghost" data-bank-payee-back>返回</button>')}<div class="recon-list notice-list"><div class="bank-setup">
    <p class="hint">明細裡對方帳號的末五碼在清單內時，自動把名稱帶入「商家」，並視為別人的帳戶，不當成自己帳戶間的轉帳。只顯示末四碼的明細不會比對，以免認錯人。</p>
    <div class="bank-worker-form">
      <label class="bank-wf"><span>帳號末五碼</span><input id="bankPayeeNo" inputmode="numeric" autocomplete="off" placeholder="例如 13379" value="${esc(cur)}"></label>
      <label class="bank-wf"><span>商家（對方名稱）</span><input id="bankPayeeName" autocomplete="off" maxlength="40" value="${esc(l.find(x => x.no === cur)?.name || '')}"></label>
      <div class="bank-worker-btns"><button type="button" class="primary bank-auto-btn" data-bank-payee-save>儲存</button></div>
    </div>
    ${l.map(x => `<div class="bank-run-row"><div class="bank-run-main"><b>${esc(x.name)}</b><span>${esc(x.no)}</span></div><div class="bank-err-acts"><button type="button" class="ghost bank-adj" data-bank-payee="${esc(x.no)}">編輯</button> <button type="button" class="ghost bank-adj" data-bank-payee-del="${esc(x.no)}">刪除</button></div></div>`).join('') || '<div class="recon-empty">還沒有帳號</div>'}
  </div></div></div>`;
}
// [pattern, category names, record name]; no 「其他」 here, so only a real category makes a row ready.
function bankOutRules() {
  return [[/(保費|保險|人壽|產險|產物|健保|勞保|國泰人壽|富邦人壽|南山人壽|新光人壽|台灣人壽|凱基人壽|中國人壽|三商美邦|全球人壽|遠雄人壽|元大人壽|安聯|保誠|宏泰|富邦產|國泰產|明台|新安東京|和泰產|旺旺友聯)/i, ['保險', '保費', '醫療保險', '人身保險', '車險', '健保', '勞保'], t => (/健保/.test(t) ? '健保費' : /勞保/.test(t) ? '勞保費' : '保費')],
    [/(手續費|跨行手續|轉帳費|匯費|年費|掛失費|國外交易服務費|海外手續費)/i, ['手續費', '銀行手續費', '金融', '雜費'], '手續費'],
    [/(台電|台灣電力|電費)/i, ['電費', '水電', '水電瓦斯', '居家', '生活繳費'], '電費'],
    [/(自來水|水費)/i, ['水費', '水電', '水電瓦斯', '居家', '生活繳費'], '水費'],
    [/(瓦斯|天然氣)/i, ['瓦斯', '水電', '水電瓦斯', '居家', '生活繳費'], '瓦斯費'],
    [/(寬頻|光世代|hinet|凱擘|中嘉|網路費)/i, ['網路費', '寬頻', '電信', '通訊', '生活繳費'], '網路費'],
    [/(中華電信|遠傳|台灣大哥大|台哥大|台灣之星|亞太電信|電信費|電話費|手機費|通話費)/i, ['通話費', '電話費', '手機費', '電信', '通訊', '網路費', '生活繳費'], '電信費'],
    [/(房租|租金|管理費|大樓管理)/i, ['房租', '租金', '管理費', '居住', '居家'], '房租／管理費'],
    [/(房貸|貸款扣款|本息攤還|信貸|車貸|學貸)/i, ['貸款', '房貸', '還款', '金融'], '貸款'],
    [/(綜所稅|所得稅|牌照稅|燃料稅|房屋稅|地價稅|稅款|規費|罰鍰|監理)/i, ['稅金', '稅務', '規費', '政府', '生活繳費'], '稅金'],
    [/(門票(?!據)|球票(?![券據])|演唱會|電影票)/, ['門票', '票券', '娛樂', '休閒'], t => bankNoAcct(bankNoRail(t)).slice(0, 30)]];
}
function bankInRules() {
  return [[/(薪資|薪水|發薪|薪轉|獎金|年終|津貼|salary|payroll)/i, ['薪資', '薪水', '獎金', '收入'], '薪資'],
    [/(利息|活存息|定存息|存款息|interest)/i, ['利息', '存款利息', '理財', '投資', '其他收入'], '利息'],
    [/(股利|股息|配息|現金股利|dividend)/i, ['股利', '股息', '配息', '投資', '理財', '其他收入'], '股利'],
    [/(回饋|現金回饋|折抵|折讓|退款|退貨|cashback|refund)/i, ['回饋', '現金回饋', '退款', '其他收入'], '回饋／退款']];
}
// What a bank row most likely is → { kind, account, toAccount, category, name, merchant, note, label, reason, ready }.
// ready: everything needed to record it in one tap is known.
function bankClassify(i, ix) {
  const x = i?.x || {}, a = i?.a, amt = Number(x.amount), out = amt < 0, shop = bankPayee(x) || (bankNoAcct(x.party) || bankNoAcct(x.desc)).slice(0, 40);
  const P = o => ({ kind: out ? 'expense' : 'income', account: a ? a.id : '', toAccount: '', category: '', name: '', merchant: '', note: '', label: '', reason: 'rule', ready: false, ...o });
  if (!a) return P({ merchant: shop, reason: 'fallback' });
  const memo = ix && (ix.plans || (ix.plans = new Map())); if (memo?.has(x.id)) return memo.get(x.id);
  const plan = bankLearn(i, ix) || bankRules(i, x, a, amt, out, shop, P, ix);
  if (memo) memo.set(x.id, plan);
  return plan;
}
function bankRules(i, x, a, amt, out, shop, P, ix) {
  const txt = `${x.desc || ''} ${x.party || ''}`.trim(), cur = acctCur(a), src = i.f?.source || '';
  const payee = bankPayee(x); // someone else's account: never a transfer between the user's own accounts
  const norm = bankNormText(txt), nonXferIncome = /(股息|股利|配息|利息|薪資|薪水)/.test(norm);
  if (a.type === 'card' && amt > 0 && bankIsCardPay(txt)) {
    const from = bankFindPayFrom(a, txt, src, cur);
    return P({ kind: 'transfer', account: from ? from.id : '', toAccount: a.id, name: '繳卡費', ready: !!from, label: from ? `繳卡費 ← ${from.name}` : '繳卡費（請選扣款帳戶）' });
  }
  // fees (提款手續費, 信用卡年費) belong to the fee rule below; stored-value and debit cards are not credit cards
  const fee = /手續費|年費|掛失費|服務費/.test(txt), notCredit = /悠遊卡|一卡通|愛金卡|icash|金融卡|簽帳卡|提款卡|debit/i.test(txt);
  if (a.type !== 'card' && out && !fee && !notCredit && (/(信用卡|卡費|卡款|卡扣|刷卡款|繳卡|卡.{0,4}(?:扣款|自扣|扣繳)|credit\s*card)/i.test(txt) || (/(委代扣|委託代扣|代扣繳)/.test(txt) && /卡(?:\s|$|費|款)/.test(txt)))) {
    const card = bankFindCard(txt, src, a, cur);
    return P({ kind: 'transfer', toAccount: card ? card.id : '', name: bankPayName(card), pickCard: !card, ready: !!card, label: card ? `繳卡費 → ${card.name}` : '繳卡費（請選信用卡）' });
  }
  if (a.type !== 'card' && a.type !== 'cash' && out && !fee && /(現金提|提款|提現|跨提|跨行提|無卡提|atm.*提|cash\s*withdraw)/i.test(txt)) {
    const cash = bankCashAcct(a, cur);
    return P({ kind: 'transfer', toAccount: cash ? cash.id : '', name: '提款', ready: !!cash, label: cash ? `提款 → ${cash.name}` : '提款（請選現金帳戶）' });
  }
  // 轉帳存入 is a bank transfer, not cash: the transfer wording below handles it
  if (a.type !== 'card' && a.type !== 'cash' && amt > 0 && !fee && !(payee && /轉帳存/.test(txt)) && /(現金存|現存|轉帳存(?!入)|atm.*存|無卡存|存入現金|跨行存|cash\s*deposit)/i.test(txt)) {
    // 轉帳存 from another bank account of the user's (named, or its row seen on that bank) is a transfer in
    const other = /轉帳存/.test(txt) ? bankFindOtherAcct(txt, a, cur) || bankMirrorAcct(i, ix) : null;
    if (other) return P({ kind: 'transfer', account: other.id, toAccount: a.id, name: '轉帳', ready: true, label: `轉入 ← ${other.name}` });
    const cash = bankCashAcct(a, cur);
    return P({ kind: 'transfer', account: cash ? cash.id : '', toAccount: a.id, name: '存款', ready: !!cash, label: cash ? `存款 ← ${cash.name}` : '存款（請選現金帳戶）' });
  }
  // 中信轉聯邦: both banks written out; this row's account is the sending end when money leaves, else the receiving end
  const pair = a.type !== 'card' && !payee && !fee && !nonXferIncome ? bankPairInText(norm) : null;
  if (pair) {
    const other = bankFindBankAcct(out ? pair.to : pair.from, a, cur, norm, i, ix);
    return out ? P({ kind: 'transfer', toAccount: other ? other.id : '', name: pair.text, ready: !!other, label: other ? `轉帳 → ${other.name}` : '轉帳（請選轉入帳戶）' })
      : P({ kind: 'transfer', account: other ? other.id : '', toAccount: a.id, name: pair.text, ready: !!other, label: other ? `轉入 ← ${other.name}` : '轉入（請選轉出帳戶）' });
  }
  // transfers between the user's own bank accounts: the other account when it is clear
  const isXfer = a.type !== 'card' && !payee && !fee && /(跨行轉|跨轉|網銀轉|自行轉|行動轉|轉帳提|轉帳出|轉帳入)/i.test(norm);
  // wording also used for payments to others: a transfer only when the other account is found
  const isSoftXfer = a.type !== 'card' && !payee && !fee && !nonXferIncome && /(手機轉帳|行動自轉|行動跨轉|CD轉入|CD轉收|CD轉出|ATMF\s*(?:轉入|轉出|延轉)|連動轉|ACH存入|ACH扣款|轉帳支取|轉帳存入)/i.test(norm);
  if (isXfer || isSoftXfer) {
    const hasMask = /[*＊]{2,}\d{4}/.test(norm);
    const other = bankFindOtherAcct(norm, a, cur, i, ix) || (isSoftXfer && hasMask ? null : bankMirrorAcct(i, ix));
    if (other) return out ? P({ kind: 'transfer', toAccount: other.id, name: '轉帳', ready: true, label: `轉帳 → ${other.name}` })
      : P({ kind: 'transfer', account: other.id, toAccount: a.id, name: '轉帳', ready: true, label: `轉入 ← ${other.name}` });
  }
  const kind = out ? 'expense' : 'income', word = out ? '支出' : '收入';
  for (const [re, names, nm] of out ? bankOutRules() : amt > 0 ? bankInRules() : []) {
    if (!re.test(txt)) continue;
    const c = bankCatByNames(kind, names), name = typeof nm === 'function' ? nm(txt) : nm;
    return P({ kind, category: c ? String(c.id) : '', name, merchant: shop, ready: !!c, label: c ? `${word} · ${c.name}` : `${word} · ${name}（請選分類）` });
  }
  // a transfer whose other account is unknown: the entry form opens as a transfer to pick it
  if (isXfer) return out ? P({ kind: 'transfer', toAccount: '', name: '轉帳', ready: false, label: '轉帳（請選轉入帳戶）' })
    : P({ kind: 'transfer', account: '', toAccount: a.id, name: '轉帳', ready: false, label: '轉入（請選轉出帳戶）' });
  // 委代扣 / ACH not for a card or a known payee: money moved to another bank account of the user's
  if (a.type !== 'card' && out && !payee && !fee && /(委代扣|委託代扣|代扣繳|\be?ach\b)/i.test(txt)) {
    const other = bankFindOtherAcct(txt, a, cur) || bankMirrorAcct(i, ix);
    return P({ kind: 'transfer', toAccount: other ? other.id : '', name: '轉帳', ready: !!other, label: other ? `轉帳 → ${other.name}` : '轉帳（請選轉入帳戶）' });
  }
  if (out && typeof invCatRules === 'function') for (const [re, names] of invCatRules()) {
    if (!re.test(bankNoRail(txt))) continue;
    const c = bankCatByNames('expense', names.filter(n => n !== '其他')); if (c) return P({ category: String(c.id), merchant: shop, ready: true, label: `支出 · ${c.name}` });
  }
  const f = P({ merchant: shop, reason: 'fallback' });
  if (out && typeof invGuessCat === 'function') { const g = invGuessCat({ items: [[bankNoRail(x.desc), 1, Math.abs(amt)]], sellerName: payee || bankNoAcct(bankNoRail(x.party)) || bankNoRail(x.desc) }); if (g) f.category = g; }
  return f;
}

// ---- actions ----
// Records a ready bank row and pairs it (no save / render). → the new record or null
function bankApply(i, plan) {
  plan = plan || bankClassify(i); if (!plan?.ready || !i?.a) return null;
  const x = i.x, abs = Math.abs(Number(x.amount)); if (!(abs > 0)) return null;
  // only rows with an account number get a note: an empty one is filled with the items of a matching invoice later
  const note = plan.note || (i.a.type !== 'card' && bankHasAcct(`${x.desc || ''} ${x.party || ''}`) ? bankNote(x.desc, x.party) : '');
  let t;
  if (plan.kind === 'transfer') {
    const src = acct(plan.account), dst = acct(plan.toAccount);
    if (src.id == null || dst.id == null || String(src.id) === String(dst.id) || acctCur(src) !== acctCur(dst)) return null;
    if (String(src.id) !== String(i.a.id) && String(dst.id) !== String(i.a.id)) return null;
    t = { id: id(), date: x.date, time: x.time || '', kind: 'transfer', amount: abs, account: src.id, toAccount: dst.id, toAmount: abs, category: '', project: '', merchant: '', person: '', name: plan.name || '轉帳', note, tags: [], pending: false };
  } else if (plan.kind === 'expense' || plan.kind === 'income') {
    if (!plan.category || !(state.categories || []).some(c => String(c.id) === String(plan.category))) return null;
    t = { id: id(), date: x.date, time: x.time || '', kind: plan.kind, amount: abs, account: i.a.id, toAccount: '', category: String(plan.category), project: '', merchant: plan.merchant || '', person: '', name: plan.name || (bankNoAcct(x.party) || bankNoAcct(x.desc)).slice(0, 30) || cat(plan.category).name, note, tags: [], pending: false };
  } else return null;
  bankLinkTx(t, x.id, bankSig(x.desc, x.party));
  state.transactions.push(t); adjust(t, 1);
  return t;
}
// One tap for many rows: a transfer's other bank row is paired right away instead of being recorded twice.
function bankApplyBatch(items) {
  let added = 0, matched = 0;
  for (const i of items || []) {
    if (!i?.x || bankIndex().used.has(i.x.id)) continue;
    const t = bankApply(i); if (!t) continue; added++;
    if (t.kind === 'transfer') matched += bankAutoMatch();
  }
  matched += bankAutoMatch();
  return { added, matched };
}
// The note of a record made from a bank row. What the user wrote on the transfer comes first, the bank's wording and the
// masked account after it: 跨行轉帳 + ****5095爸爸長照險 → 爸爸長照險（跨行轉帳 ****5095）
function bankNote(desc, party) {
  const flat = s => bankNormText(s).replace(/\s+/g, ' ').trim(), d = flat(desc), p = flat(party);
  const s = !p || d.includes(p) ? d : !d || p.includes(d) ? p : '';
  const m = (s || p).match(/^([^*＊…]*)((?:[*＊]{2,}|…)\d{4,5})(?!\d)([^*＊…]*)$/); if (!m) return s || `${d} · ${p}`;
  const trim = v => v.replace(/^[\s\-_/,，:：;；]+|[\s\-_/,，:：;；]+$/g, ''), pre = trim(m[1]), rest = trim(m[3]);
  // words before the account are the bank's own when they only say which way the money went
  const bank = !pre || /^(?:(?:跨行|網銀|自行|行動|手機)?轉帳?(?:存入|支取|出|入|給|自)?|ACH(?:存入|扣款))$/i.test(pre);
  const words = bank ? rest : [pre, rest].filter(Boolean).join(' '), from = [s ? '' : d, bank ? pre : '', m[2]].filter(Boolean).join(' ');
  return words ? `${words}（${from}）` : from;
}
// card: the card picked on the row for a card payment
function bankRecord(i, card) {
  const x = i.x, plan = card ? { ...bankClassify(i), kind: 'transfer', account: i.a.id, toAccount: card.id, name: bankPayName(card) } : bankClassify(i), kind = plan.kind;
  const base = { kind, date: x.date, time: x.time || nowTime(), amount: Math.abs(Number(x.amount)), name: plan.name || '', merchant: plan.merchant || '', tags: [], person: '', note: plan.note || bankNote(x.desc, x.party), account: plan.account, ...(kind === 'transfer' ? { toAccount: plan.toAccount } : {}) };
  if (plan.category) base.category = plan.category;
  bankSt().scroll = bankListTop(); sheetEl('bankBg').hidden = true; window.openTx(kind, base); window.__savedTx = null; window.__bankSave = x.id; window.__bankAcct = i.a?.id || null;
}
// called from closeModals() after the entry form closes
function bankAfterSave() {
  const k = window.__bankSave; window.__bankSave = null; window.__bankAcct = null; const t = window.__savedTx && txById(window.__savedTx.id);
  if (k && t) { const item = bankItemById(k); bankLinkTx(t, k, bankSig(item?.x?.desc, item?.x?.party)); bankAutoMatch(); save(); }
  const el = sheetEl('bankBg'); el.hidden = false; renderBank();
}
function bankMap(bankId, value, feed) {
  for (const a of state.accounts || []) if (a.bankLink === bankId) { delete a.bankLink; delete a.bankFrom; }
  if (!value) return null;
  const b = (feed?.accounts || []).find(x => x.id === bankId), tomorrow = isoDate(new Date(Date.now() + 864e5)), ago = isoDate(new Date(Date.now() - 30 * 864e5));
  if (value === '__new' && !b && /:\d{4}$/.test(bankId)) {
    // One card of a consolidated card account: the bank's balance stays with the parent, so it starts at 0.
    const parent = (feed?.accounts || []).find(x => x.id === bankId.slice(0, -5));
    if (parent) {
      const a = { id: id(), name: `${String(parent.name || '信用卡').replace(/（末四碼.*$/, '')} 末四碼 ${bankId.slice(-4)}`.slice(0, 40), currency: parent.currency || 'TWD', type: 'card', balance: 0, bankLink: bankId, bankFrom: tomorrow };
      state.accounts.push(a); return a;
    }
  }
  if (value === '__new') {
    // A new account starts at today's bank balance, so only later bank rows need recording.
    const type = b?.type === 'card' ? 'card' : b?.currency && b.currency !== 'TWD' ? 'foreign' : 'bank', a = { id: id(), name: String(b?.name || '銀行帳戶').slice(0, 40), currency: b?.currency || 'TWD', type, balance: Number(b?.balance) || 0, bankLink: bankId, bankFrom: tomorrow };
    state.accounts.push(a); return a;
  }
  const a = acct(value); if (!a) return null; a.bankLink = bankId; a.bankFrom = a.bankFrom || ago; return a;
}

// ---- page ----
function bankAge(iso) { const t = Date.parse(iso || ''); if (!Number.isFinite(t)) return ''; const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
// Which cloud account this device reads: the computer program must sign in to the same one.
function bankWhereHTML() {
  const m = window.MozeSync, who = m?.account?.() || '', at = m?.lastSyncAt?.() || '';
  if (m?.offline?.()) return '<div class="bank-err">這台裝置在「離線模式」，不會讀取雲端資料。請到「設定 → 雲端同步」關閉離線模式。</div>';
  if (!m?.isLoggedIn?.()) return '<div class="bank-err">這台裝置還沒登入雲端同步，讀不到電腦程式寫進雲端的資料。請先到「設定 → 雲端同步」登入，電腦程式要用同一個帳號。</div>';
  return `<div class="bank-where"><small>這台裝置的雲端帳號</small><b>${esc(who)}</b><small>上次同步 ${at ? esc(bankAge(at)) : '—'}</small><button type="button" class="ghost bank-adj" data-bank-refresh>立即同步</button>
  <p class="hint">如果電腦已經同步成功，這裡還是沒有資料：請在電腦執行 <code>node cli.mjs status</code>，看「雲端帳號」是否跟上面一樣。不一樣的話，執行 <code>node cli.mjs login</code> 改登入這個帳號，再執行 <code>node cli.mjs sync</code>。</p></div>`;
}
function bankSetupHTML() {
  const hasW = !!bankWorkerUrl();
  const workerBox = window.MozeSync?.isLoggedIn?.()
    ? `<div class="bank-where"><b>雲端一鍵同步（Cloudflare Worker + Queues）</b><p class="hint">${hasW ? '已連結你的 Cloudflare Worker，按一下就能排程佇列逐家登入網銀同步全部 8 家銀行。' : '部署你自己的 Cloudflare Worker（<code>bank-agent/worker</code>）後，在手機或電腦上按一下就能自動登入銀行同步明細。'}</p><div class="bank-worker-btns">${hasW ? '<button type="button" class="primary bank-auto-btn" data-bank-sync-all>立即一鍵同步所有銀行</button><button type="button" class="ghost bank-adj" data-bank-worker-cfg>連線設定</button>' : '<button type="button" class="primary bank-auto-btn" data-bank-worker-cfg>設定雲端一鍵同步</button>'}</div></div>`
    : '';
  return `<div class="bank-setup"><b>還沒有銀行資料</b>${bankWhereHTML()}${workerBox}<p>銀行同步要在你的 Windows 電腦上執行一支小程式：它在電腦上登入銀行，讀取最近三個月的明細和餘額，再寫進你的帳小簿雲端，這一頁就會出現。銀行密碼只用 Windows 加密存在那台電腦，不會上傳。</p>
  <ol><li>安裝 Node.js 22 以上（nodejs.org）</li><li>下載帳小簿程式碼，在 <code>bank-agent</code> 資料夾執行 <code>npm install</code></li><li>執行 <code>node cli.mjs setup</code>，依提示登入雲端、輸入銀行帳密</li><li>執行 <code>node cli.mjs schedule</code> 設定每天自動同步</li></ol>
  <p class="hint">目前支援玉山銀行、中國信託、聯邦銀行、台新銀行、永豐銀行、台北富邦銀行、國泰世華銀行、星展銀行（聯邦、台新、永豐、台北富邦、國泰世華需在電腦上手動完成登入驗證，不會每天自動同步）。詳細說明在 <a href="https://github.com/gshihwei/myMoze/blob/main/bank-agent/README.md" target="_blank" rel="noopener noreferrer">bank-agent/README.md</a>。</p></div>`;
}
// Live Cloudflare Queues progress panel + manual captcha / OTP input + CTBC inline approval panel.
function bankChallengeHTML() {
  const w = bankWork(), ch = w.challenge;
  if (!ch?.id) return '';
  const busy = !!ch.submitting || !!w.capBusy;
  const tries = ch.attempt > 1 ? `（第 ${Number(ch.attempt)}/${Number(ch.maxAttempts) || 3} 次）` : '';
  if (ch.kind === 'otp_channel') {
    return `<div class="bank-run bank-cap-box"><div class="bank-run-head"><div><b>🔐 ${esc(ch.name || ch.bank)}・請選擇雙重驗證方式</b><small>${esc(ch.hint || '請選擇接收驗證碼的方式（有效時間約 2 分鐘）')}</small></div></div>${ch.error ? `<div class="bank-err">${esc(ch.error)}</div>` : ''}<div class="bank-worker-btns"><button type="button" class="primary bank-auto-btn" data-bank-cap-action="email"${busy ? ' disabled' : ''}>寄送 Email 驗證碼</button><button type="button" class="ghost bank-adj" data-bank-cap-action="sms"${busy ? ' disabled' : ''}>寄送簡訊驗證碼</button><button type="button" class="ghost" data-bank-cap-skip${busy ? ' disabled' : ''}>略過這家</button></div></div>`;
  }
  if (ch.kind === 'otp') {
    return `<div class="bank-run bank-cap-box"><div class="bank-run-head"><div><b>🔐 ${esc(ch.name || ch.bank)}・請輸入雙重驗證碼${tries}</b><small>${esc(ch.hint || '請輸入收到的驗證碼')}</small></div></div>${ch.error ? `<div class="bank-err">${esc(ch.error)}</div>` : ''}<div class="bank-otp-row"><input id="bankCapIn" data-cap-id="${esc(ch.id)}" type="text" autocomplete="one-time-code" placeholder="輸入驗證碼（後 6 位數字）" aria-label="輸入雙重驗證碼"${busy ? ' disabled' : ''}><button type="button" class="primary bank-auto-btn" data-bank-cap-submit${busy ? ' disabled' : ''}>${busy ? '驗證中…' : '送出'}</button></div><div class="bank-err-acts"><button type="button" class="ghost" data-bank-cap-skip${busy ? ' disabled' : ''}>略過這家</button></div></div>`;
  }
  if (!ch.imageDataUrl || !/^data:image\/(png|jpeg);base64,/.test(String(ch.imageDataUrl))) return '';
  return `<div class="bank-run bank-cap-box"><div class="bank-run-head"><div><b>🔐 ${esc(ch.name || ch.bank)}・請輸入圖形驗證碼${tries}</b><small>由你親手輸入後送出，不會透過 AI 辨識（有效時間約 2 分鐘）</small></div></div>${ch.error ? `<div class="bank-err">${esc(ch.error)}</div>` : ''}<div class="bank-cap-preview"><img class="bank-cap-img" src="${esc(ch.imageDataUrl)}" alt="圖形驗證碼"><button type="button" class="ghost bank-adj" data-bank-cap-refresh${busy ? ' disabled' : ''}>換一張</button></div><div class="bank-otp-row"><input id="bankCapIn" data-cap-id="${esc(ch.id)}" type="text" autocomplete="off" autocapitalize="off" placeholder="輸入圖形驗證碼（${esc(ch.hint || '英數字')}）" aria-label="輸入圖形驗證碼"${busy ? ' disabled' : ''}><button type="button" class="primary bank-auto-btn" data-bank-cap-submit${busy ? ' disabled' : ''}>${busy ? '處理中…' : '送出'}</button></div><div class="bank-err-acts"><button type="button" class="ghost" data-bank-cap-skip${busy ? ' disabled' : ''}>略過這家</button></div></div>`;
}
function bankRunHTML() {
  const w = bankWork(), run = w.run, active = bankRunActive(run);
  const showRun = !!run && (active || run.id !== w.dismissedRunId);
  const capBox = bankChallengeHTML();
  const ctbcBox = w.ctbcApprove
    ? `<div class="bank-run bank-ctbc-box"><div class="bank-run-head"><b>中國信託裝置核准</b></div><p class="hint">${esc(w.ctbcMsg)}</p><div class="bank-otp-row"><input id="bankCtbcOtp" type="text" inputmode="numeric" maxlength="4" placeholder="Email 四位數驗證碼" aria-label="Email 四位數驗證碼"><button type="button" class="primary bank-auto-btn" data-bank-ctbc-otp>送出驗證碼</button></div></div>`
    : '';
  const errBox = w.error ? `<div class="bank-run"><div class="bank-err">${esc(w.error)}</div></div>` : '';
  if (!showRun) return capBox + ctbcBox + errBox;
  const c = bankRunCounts(run), pct = c.total ? Math.round((c.finished / c.total) * 100) : 0;
  let totalBrowserMs = 0, hasTrace = false;
  const rows = (run.banks || []).map(k => {
    const it = run.items?.[k] || { name: k, state: 'queued', phase: 'queued' };
    const tm = it.timing;
    if (tm?.browserMs > 0) totalBrowserMs += Number(tm.browserMs) || 0;
    if (tm?.trace?.length) hasTrace = true;
    const stCls = it.state === 'done' ? 'ok' : it.state === 'running' ? 'run' : it.state === 'paused' || it.state === 'error' ? 'err' : 'wait';
    const timingNote = tm?.totalMs > 0
      ? `<small class="bank-run-meta">耗時 ${esc(bankFmtMs(tm.totalMs))}${tm.browserMs > 0 ? `（瀏覽器 ${esc(bankFmtMs(tm.browserMs))}）` : ''}</small>`
      : '';
    const note = (it.state === 'error' || it.state === 'paused' || it.phase === 'waiting_quota') && it.error ? `<small class="bank-run-err">${esc(it.error)}</small>` : '';
    const isPaused = it.state === 'paused' || !!w.status?.banks?.[k]?.paused;
    const rowActs = !active && !w.busy ? [
      isPaused ? `<button type="button" class="ghost bank-adj" data-bank-resume-sync="${esc(k)}">解除暫停並同步</button>` : `<button type="button" class="ghost bank-one-btn" data-bank-sync-one="${esc(k)}">單獨同步</button>`,
      k === 'ctbc' && (isPaused || it.needUser) ? '<button type="button" class="ghost bank-adj" data-bank-ctbc-approve>核准中信裝置</button>' : '',
    ].filter(Boolean).join(' ') : '';
    return `<div class="bank-run-row"><div class="bank-run-main"><b>${esc(it.name || k)}</b><span class="bank-run-pill ${stCls}">${esc(bankPhaseLabel(it))}</span></div>${timingNote}${note}${rowActs ? `<div class="bank-err-acts">${rowActs}</div>` : ''}</div>`;
  }).join('');
  const actBtn = active
    ? '<button type="button" class="ghost bank-adj" data-bank-cancel>停止</button>'
    : '<button type="button" class="ghost" data-bank-run-dismiss aria-label="關閉進度">關閉</button>';
  const traceHtml = hasTrace
    ? `<div class="bank-err-acts"><button type="button" class="ghost bank-adj" data-bank-trace-toggle>${w.traceOpen ? '收合耗時紀錄' : '查看耗時紀錄'}</button><button type="button" class="ghost bank-adj" data-bank-trace-copy>複製耗時紀錄</button></div>${w.traceOpen ? `<pre class="bank-trace-pre">${esc(bankFormatTraceText(run, w.obs, w.status?.banks))}</pre>` : ''}`
    : '';
  const browserSumTxt = totalBrowserMs > 0 ? `・瀏覽器合計 ${bankFmtMs(totalBrowserMs)}` : '';
  return `${capBox}${ctbcBox}${errBox}<div class="bank-run"><div class="bank-run-head"><div><b>${active ? '正在同步銀行…' : '最近一次同步結果'}</b><small>進度 ${c.finished}/${c.total}${esc(browserSumTxt)}（Cloudflare Queues 逐家執行）</small></div>${actBtn}</div><div class="bank-run-bar"><span style="width:${pct}%"></span></div><div class="bank-run-list">${rows}</div>${traceHtml}</div>`;
}
function bankWorkerSetupHTML() {
  const w = bankWork(), url = bankWorkerUrl(), tok = bankWorkerToken(), st = w.status;
  const configured = Array.isArray(st?.configured) ? st.configured : [];
  const bankMap = st?.banks || {};
  const pausedList = Object.entries(bankMap).filter(([, v]) => v?.paused);
  const running = bankRunActive(w.run) || w.busy;
  const bankRows = configured.map(k => {
    const info = bankMap[k] || { name: k };
    const isPaused = !!info.paused, last = info.last;
    const stCls = isPaused ? 'err' : last ? (last.ok ? 'ok' : 'err') : 'wait';
    const dur = last?.timing?.totalMs > 0 ? `・${bankFmtMs(last.timing.totalMs)}` : '';
    const stTxt = isPaused ? '已暫停' : last ? (last.ok ? `✓ ${last.accounts || 0} 帳戶・${last.tx || 0} 筆${dur}` : `上次失敗${dur}`) : '尚未同步';
    const acts = [
      isPaused
        ? `<button type="button" class="ghost bank-adj" data-bank-resume-sync="${esc(k)}"${running ? ' disabled' : ''}>解除暫停並同步</button>`
        : `<button type="button" class="ghost bank-one-btn" data-bank-sync-one="${esc(k)}"${running ? ' disabled' : ''}>單獨同步</button>`,
      k === 'ctbc' ? `<button type="button" class="ghost bank-adj" data-bank-ctbc-approve${running || w.ctbcApprove ? ' disabled' : ''}>核准中信裝置</button>` : '',
    ].filter(Boolean).join(' ');
    return `<div class="bank-run-row"><div class="bank-run-main"><b>${esc(info.name || k)}</b><span class="bank-run-pill ${stCls}">${esc(stTxt)}</span></div><div class="bank-err-acts">${acts}</div></div>`;
  }).join('');
  const hasLastTrace = configured.some(k => bankMap[k]?.last?.timing?.trace?.length);
  const statusCard = st
    ? `<div class="bank-where"><b>已連線到 Worker</b><small>已設定銀行（${configured.length} 家）：${configured.length ? esc(configured.map(k => bankMap[k]?.name || k).join('、')) : '尚未設定任何銀行 Secrets'}</small>${pausedList.length ? `<div class="bank-err">目前暫停：${esc(pausedList.map(([, v]) => v.name).join('、'))} <button type="button" class="ghost bank-adj" data-bank-resume="all">全部解除暫停</button></div>` : ''}<div class="bank-worker-btns"><button type="button" class="primary bank-auto-btn" data-bank-sync-all${!configured.length || running ? ' disabled' : ''}>立即一鍵同步全部</button>${hasLastTrace ? '<button type="button" class="ghost bank-adj" data-bank-trace-copy-last>複製上次耗時紀錄</button>' : ''}</div>${bankRows ? `<div class="bank-run-list bank-cfg-banks">${bankRows}</div>` : ''}</div>`
    : '';
  return `<div class="recon-sheet">${sheetHead('雲端一鍵同步設定', '<button type="button" class="ghost" data-bank-worker-back>返回</button>')}<div class="recon-list notice-list"><div class="bank-setup">
    <p class="hint">連結你自己部署的 Cloudflare Worker（<code>bank-agent/worker</code>）。銀行帳密只存在你自己的 Cloudflare Secrets，帳小簿不會儲存銀行密碼。網址會隨「偏好同步」同步到你的手機與電腦。</p>
    ${w.error ? `<div class="bank-err">${esc(w.error)}</div>` : ''}
    ${statusCard}
    <div class="bank-worker-form">
      <label class="bank-wf"><span>Worker 網址</span><input id="bankWorkerUrlIn" type="url" placeholder="https://zxb-bank-agent.你的子網域.workers.dev" value="${esc(url)}"></label>
      <label class="bank-wf"><span>存取權杖（選填）</span><input id="bankWorkerTokIn" type="password" autocomplete="off" placeholder="留空則自動使用帳小簿雲端登入驗證" value="${esc(tok)}"></label>
      <div class="bank-worker-btns">
        <button type="button" class="primary bank-auto-btn" data-bank-worker-save>儲存並測試連線</button>
        ${url ? '<button type="button" class="ghost" data-bank-worker-clear>清除設定</button>' : ''}
      </div>
    </div>
    <div class="bank-where"><b>首次部署步驟（個人 Cloudflare 免費方案）</b><ol>
      <li>在 <code>bank-agent/worker</code> 執行 <code>npx wrangler queues create zxb-bank-sync</code></li>
      <li>用 <code>wrangler secret put</code> 設定帳小簿雲端帳號與各銀行帳密（支援全部 8 家，設幾家就自動同步幾家）</li>
      <li>執行 <code>npx wrangler deploy</code>，將產生的 <code>https://….workers.dev</code> 網址貼在上方</li>
    </ol><p class="hint">詳細說明見 <a href="https://github.com/gshihwei/myMoze/blob/main/bank-agent/worker/README.md" target="_blank" rel="noopener noreferrer">bank-agent/worker/README.md</a>。</p></div>
  </div></div></div>`;
}
// 「對應到…」 button for an unmapped bank account (or one of its cards).
function bankSugHTML(f, b) {
  const sug = bankSuggest(f, b);
  return sug ? `　<button type="button" class="ghost bank-adj" data-bank-sug="${esc(b.id)}" data-bank-src="${esc(f.source)}" data-bank-to="${esc(sug.id)}">對應到「${esc(sug.name)}」</button>` : '';
}
// The account select (and start date once mapped) for the bank account or card `key`.
function bankMapHTML(f, key, a, opts, label, note = '', title = '對應帳戶') {
  return `<div class="bank-map"><label class="bank-f"><span>${title}</span><select data-bank-map="${esc(key)}" data-bank-src="${esc(f.source)}" aria-label="${label}"><option value="">不對應</option>${opts.map(x => `<option value="${esc(x.id)}"${a && String(a.id) === String(x.id) ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__new">＋ 建立新帳戶</option></select></label>${a ? `<label class="bank-f"><span>起對帳日</span><input type="date" readonly data-dp="1" data-bank-from="${esc(a.id)}" value="${esc(a.bankFrom || '')}" aria-label="從這天起的銀行明細才需要記帳"></label>` : ''}${note}</div>`;
}
function bankSubcardHTML(f, b, code, opts) {
  const key = `${b.id}:${code}`, a = bankLinked(key), n = (f.tx || []).filter(x => x.acct === b.id && (String(x.card || '') === code || (a && bankRowKey(f, x) === key))).length;
  const sug = a ? '' : bankSugHTML(f, { id: key, name: `${b.name} ${code}`, type: 'card', currency: b.currency });
  return `<div class="bank-subcard"><div class="day-main"><b>末四碼 ${code}</b><small>${n} 筆明細${sug}</small></div>${bankMapHTML(f, key, a, opts, `末四碼 ${code} 對應的帳小簿帳戶`)}</div>`;
}
// Several cards share one bank balance: compare it with the total of every 帳小簿 card mapped to it.
function bankSumCmpHTML(b, list, fut) {
  if (b.balance == null) return '';
  const cur = bankCur(b.currency); if (list.some(a => acctCur(a) !== cur)) return `<small class="hint">幣別不同，無法比對餘額</small>`;
  const sum = Math.round(list.reduce((s, a) => s + acctNow(a, fut), 0) * 100) / 100, d = Math.round((Number(b.balance) - sum) * 100) / 100;
  return `<small>合計帳小簿 ${acctMoney(sum, { currency: cur })}　${Math.abs(d) < 1 ? '<span class="income-text">✓ 餘額一致</span>' : `<span class="expense-text">相差 ${acctMoney(Math.abs(d), { currency: cur })}</span>`}</small>`;
}
function bankAcctHTML(f, b, fut) {
  const a = bankLinked(b.id), opts = bankMapOpts(b), n = (f.tx || []).filter(x => x.acct === b.id).length;
  const codes = bankCardCodes(f, b), subs = codes.map(c => bankLinked(`${b.id}:${c}`)).filter(Boolean);
  const uncarded = codes.length ? (f.tx || []).filter(x => x.acct === b.id && !/^\d{4}$/.test(String(x.card || '')) && bankRowKey(f, x) === b.id && !bankIsMainPay(f, b, x)).length : 0, pays = codes.length ? (f.tx || []).filter(x => bankIsMainPay(f, b, x)).length : 0;
  const bl = bankBillClean(b.bill), bm = v => acctMoney(v, { currency: bankCur(b.currency) });
  const bill = bl && bl.amount != null ? `　本期帳單 ${bm(bl.amount)}${bl.min != null ? `（最低應繳 ${bm(bl.min)}）` : ''}${bl.closing ? `，${esc(fmtDate(bl.closing))} 結帳` : ''}${bl.due ? `，${esc(fmtDate(bl.due))} 前繳` : ''}${bl.paid ? '（已繳）' : ''}` : '';
  let cmp = '';
  if (subs.length) cmp = bankSumCmpHTML(b, [...new Set([a, ...subs].filter(Boolean))], fut);
  else if (a && b.balance != null) {
    const d = bankDiff(a, b, fut);
    if (d === null) cmp = `<small class="hint">幣別不同，無法比對餘額</small>`;
    else cmp = `<small>帳小簿 ${acctMoney(acctNow(a, fut), a)}　${Math.abs(d) < 1 ? '<span class="income-text">✓ 餘額一致</span>' : `<span class="expense-text">相差 ${acctMoney(Math.abs(d), a)}</span> <button type="button" class="ghost bank-adj" data-bank-adj="${esc(b.id)}" data-bank-src="${esc(f.source)}">調成銀行餘額</button>`}</small>`;
  } else if (!a) cmp = `<small class="hint">${n ? `${n} 筆明細，` : ''}${codes.length ? '請在下方依末四碼選擇對應的帳小簿帳戶' : `選擇對應的帳小簿帳戶後才能比對餘額、記帳${bankSugHTML(f, b)}`}</small>`;
  const showParent = !codes.length || a || uncarded > 0;
  // the main account is not one more card: its title counts the cards listed below instead of repeating their numbers
  const title = codes.length ? `${bankBaseName(b)}　主帳戶（${codes.length} 張卡）` : b.name;
  const note = codes.length && showParent ? `<small class="hint">${uncarded ? `這一欄用於 ${uncarded} 筆未標示卡號的明細，以及下面還沒對應的卡` : '這一欄用於未標示卡號的明細，以及下面還沒對應的卡'}</small>` : '';
  return `<div class="bank-acct"><div class="day-main"><b>${esc(title)}</b><small>銀行 ${b.balance != null ? acctMoney(Number(b.balance), { currency: bankCur(b.currency) }) : '—'}${bill}</small>${cmp}</div>
    ${showParent ? bankMapHTML(f, b.id, a, opts, codes.length ? '未標示卡號的明細對應的帳小簿帳戶' : '對應的帳小簿帳戶', note, codes.length ? '無卡號明細' : undefined) : ''}${pays ? `<small class="hint">${pays} 筆主帳戶繳款（從銀行帳戶扣款）不需對應信用卡</small>` : ''}${codes.length ? `<div class="bank-subcards">${codes.map(c => bankSubcardHTML(f, b, c, opts)).join('')}</div>` : ''}</div>`;
}
function bankKindName(k) { return { done: '已對應', unmapped: '帳戶未對應', pay: '主帳戶繳款', skip: '已略過', early: '對帳起始日前', todo: '待處理' }[k] || ''; }
function bankTimeMin(t) { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
// Unlinked invoices whose date/time and amount match (or are close to) this bank expense row.
function bankInvCands(i) {
  if (!i?.a || i.t || Number(i.x.amount) >= 0 || typeof invDb !== 'function') return [];
  const amt = Math.abs(Number(i.x.amount)), tm = bankTimeMin(i.x.time), tol = Math.max(5, amt * 0.05), out = [];
  for (const inv of invDb().list || []) {
    if (!inv || inv.hidden || !(Number(inv.total) > 0)) continue;
    const g = bankDayDiff(inv.date, i.x.date); if (g === null || Math.abs(g) > 5) continue;
    const diff = Math.abs(Number(inv.total) - amt), exact = diff < 0.005;
    if (!exact && (Math.abs(g) > 2 || diff > tol)) continue;
    const itm = bankTimeMin(inv.time), tdiff = tm !== null && itm !== null && g === 0 ? Math.abs(itm - tm) : 9999;
    out.push({ inv, g, diff, exact, tdiff });
  }
  return out.sort((a, b) => Number(b.exact) - Number(a.exact) || a.diff - b.diff || Math.abs(a.g) - Math.abs(b.g) || a.tdiff - b.tdiff).slice(0, 8);
}
function bankInvLabel(c) {
  const { inv, g, exact } = c, shop = typeof invShop === 'function' ? invShop(inv) : (inv.sellerName || '');
  const when = g === 0 ? (inv.time ? inv.time.slice(0, 5) : '同天') : `${g > 0 ? '+' : ''}${g}天`;
  return `🧾 ${inv.no}・${shop || '發票'} $${Number(inv.total).toLocaleString()}（${when}${exact ? '' : '・金額相近'}）`;
}
async function bankInvApply(i, inv) {
  if (!i?.a || !inv) return;
  const amt = Math.abs(Number(i.x.amount)), diff = Math.round(Math.abs(Number(inv.total) - amt) * 100) / 100;
  if (diff >= 0.005 && typeof uiAsk === 'function') {
    const ok = await uiAsk({ icon: '🧾', title: '金額相近的發票', text: `銀行明細 ${acctMoney(amt, i.a)} 與發票 ${inv.no}（$${inv.total}）相差 ${acctMoney(diff, i.a)}。\n確定要以銀行金額記帳並連結這張發票嗎？`, options: [['ok', '記帳並連結發票']] });
    if (ok !== 'ok') return;
  }
  const plan = bankClassify(i), shop = (typeof invSellerName === 'function' && invSellerName(inv)) || plan.merchant || String(i.x.party || i.x.desc || '').slice(0, 40);
  const catId = plan.category || (typeof invGuessCat === 'function' ? invGuessCat(inv) : '') || '';
  const name = (typeof invTxName === 'function' ? invTxName(inv) : '') || plan.name || shop || '發票消費';
  const note = typeof invNote === 'function' ? invNote(inv) : '';
  const time = i.x.time || (typeof invTimeVal === 'function' ? invTimeVal(inv) : '') || '';
  if (catId && (state.categories || []).some(c => String(c.id) === String(catId))) {
    const t = { id: id(), date: i.x.date, time, kind: 'expense', amount: amt, account: i.a.id, toAccount: '', category: String(catId), project: '', merchant: shop, person: '', name, note, tags: [], pending: false };
    bankLinkTx(t, i.x.id, bankSig(i.x.desc, i.x.party));
    invLink(inv, t, '');
    state.transactions.push(t); adjust(t, 1); bankAutoMatch();
    await save(); render(); renderBank(); toast(`已記帳並連結發票 ${inv.no}`);
    return;
  }
  const base = { kind: 'expense', date: i.x.date, time: time || nowTime(), amount: amt, name, merchant: shop, tags: [], person: '', note, account: i.a.id, invoiceNo: inv.no || '', invoiceCode: inv.code || '' };
  bankSt().scroll = bankListTop(); sheetEl('bankBg').hidden = true; window.openTx('expense', base); window.__savedTx = null; window.__bankSave = i.x.id; window.__invSave = inv;
}
function bankTxCands(i, ix) {
  if (!i?.a || i.t) return [];
  const amt = Math.round(Number(i.x.amount) * 100);
  return bankCands(i, ix || bankIndex(), true)
    .filter(e => e.eff === amt)
    .sort((p, q) => !!p.otherAcct - !!q.otherAcct || Math.abs(bankDayDiff(p.t.date, i.x.date)) - Math.abs(bankDayDiff(q.t.date, i.x.date)))
    .slice(0, 3);
}
function bankTxLabel(e, i) {
  const raw = e.t.name || cat(e.t.category)?.name || '記錄', name = raw.length > 28 ? `${raw.slice(0, 28)}…` : raw;
  const g = bankDayDiff(e.t.date, i.x.date), when = g === 0 ? '同天' : `${g > 0 ? '+' : ''}${g}天`;
  const extra = [e.otherAcct ? e.otherAcct.name : '', when].filter(Boolean).join('・');
  return `🔗 連結：${name}${extra ? `（${extra}）` : ''}`;
}
function bankLoanCands(i, matchedOnly) {
  if (!i?.a || i.t || typeof loanDirection !== 'function' || typeof loanOutstanding !== 'function') return [];
  const amt = Number(i.x.amount); if (!(Math.abs(amt) > 0)) return [];
  const want = amt < 0 ? 'payable' : 'receivable', txt = bankNormText(`${i.x.desc || ''} ${i.x.party || ''}`).toLowerCase();
  const hit = l => [l.name, l.person].some(w => { const s = bankNormText(w || '').trim().toLowerCase(); return s.length >= 2 && txt.includes(s); });
  const list = (state.loans || []).filter(l => l && loanDirection(l) === want && loanStatus(l) !== 'stopped' && loanOutstanding(l) > 0)
    .map(l => ({ loan: l, hit: hit(l), out: loanOutstanding(l) }))
    .filter(x => !matchedOnly || x.hit)
    .sort((p, q) => Number(q.hit) - Number(p.hit) || Number(q.out >= Math.abs(amt)) - Number(p.out >= Math.abs(amt)) || String(q.loan.date || '').localeCompare(String(p.loan.date || '')));
  return list.slice(0, matchedOnly ? 2 : 20);
}
function bankLoanLabel(c) {
  const l = c.loan, dir = loanDirection(l), title = [l.person, l.name].filter(Boolean).join('・') || '借還款';
  return `🤝 ${loanActionLabel(dir)}並連結：${title}（剩 ${money(c.out)}）`;
}
async function bankLoanApply(i, loan) {
  if (!i?.a || !loan || typeof loanSettle !== 'function') return false;
  const abs = Math.abs(Number(i.x.amount)), out = loanOutstanding(loan), dir = loanDirection(loan), actLabel = loanActionLabel(dir);
  const title = [loan.person, loan.name].filter(Boolean).join('・') || '借還款';
  if (abs > out && typeof uiAsk === 'function') {
    const ok = await uiAsk({ icon: '🤝', title: `金額大於剩餘${loanLabel(dir)}`, text: `銀行明細 ${acctMoney(abs, i.a)} 大於「${title}」剩餘款項 ${money(out)}。\n確定要結清並將差額記為${dir === 'receivable' ? '其他收入' : '其他支出'}嗎？`, options: [['ok', `${actLabel}並連結`]] });
    if (ok !== 'ok') return false;
  }
  const note = bankNote(i.x.desc, i.x.party);
  const prevLen = (state.transactions || []).length;
  const r = loanSettle(loan, { amount: abs, account: i.a.id, date: i.x.date, note, over: 'income', under: 'track' });
  if (r?.error) { toast(r.error); return false; }
  const added = (state.transactions || []).slice(prevLen), payTx = added.find(t => t.kind === 'loanPayment') || added[0];
  if (payTx) {
    if (i.x.time && !payTx.time) payTx.time = i.x.time;
    bankLinkTx(payTx, i.x.id, bankSig(i.x.desc, i.x.party));
  }
  const s = bankSt(); s.scroll = s.link ? (s.listScroll ?? 0) : bankListTop(); s.link = null; s.listScroll = null;
  bankAutoMatch(); await save(); render(); toast(`已${actLabel}並連結：${title}`);
  return true;
}
// A bank account's name without the card numbers the last sync happened to see.
function bankBaseName(b) { return String(b?.name || (b?.type === 'card' ? '信用卡' : '')).replace(/\s*（末四碼[^）]*）/, ''); }
// Where an unmapped row comes from. The numbers in a card account's name are not this row's card, so they are left out.
function bankRowFrom(i) {
  const b = (i.f.accounts || []).find(y => y.id === i.x.acct); if (b?.type !== 'card') return b?.name || '';
  return `${bankBaseName(b)}${i.x.card ? '' : `${bankCardCodes(i.f, b).length ? '　主帳戶' : ''}（無卡號）`}`;
}
function bankRowHTML(i, view, ix) {
  const k = bankKind(i), mixed = view === 'all' || view === 'out', kind = mixed ? (['unmapped', 'early', 'pay'].includes(k) || (k === 'done' && !i.t) ? 'none' : k) : view === 'done' && !i.t ? 'none' : view, chip = mixed ? `<span class="bank-chip bank-${k}">${bankKindName(k)}</span>` : '';
  const x = i.x, cls = x.amount < 0 ? 'expense-text' : 'income-text', sub = [`${fmtDate(x.date)}${x.time ? ' ' + x.time : ''}`, i.a ? i.a.name : bankRowFrom(i), x.card ? `卡 ${x.card}` : '', x.status === 'pending' ? '未入帳' : ''].filter(Boolean).join('・');
  const plan = kind === 'todo' && i.a ? bankClassify(i, ix) : null, xid = esc(x.id);
  const txs = kind === 'todo' ? bankTxCands(i, ix) : [];
  const txHtml = txs.length ? `<div class="bank-inv-cands">${txs.map(e => `<button type="button" class="ghost bank-inv-btn exact" data-bank-pick="${esc(e.t.id)}" data-bank-row="${xid}">${esc(bankTxLabel(e, i))}</button>`).join('')}</div>` : '';
  const cards = plan?.pickCard ? bankPayCards(i) : [];
  const cardHtml = cards.length ? `<div class="bank-inv-cands">${cards.map(a => `<button type="button" class="ghost bank-inv-btn exact" data-bank-paycard="${esc(a.id)}" data-bank-row="${xid}">💳 繳卡費 → ${acctName(a)}</button>`).join('')}</div>` : '';
  const loans = kind === 'todo' ? bankLoanCands(i, true) : [];
  const loanHtml = loans.length ? `<div class="bank-inv-cands">${loans.map(c => `<button type="button" class="ghost bank-inv-btn exact" data-bank-loan="${esc(c.loan.id)}" data-bank-row="${xid}">${esc(bankLoanLabel(c))}</button>`).join('')}</div>` : '';
  const invs = kind === 'todo' ? bankInvCands(i).slice(0, 3) : [];
  const invHtml = invs.length ? `<div class="bank-inv-cands">${invs.map(c => `<button type="button" class="ghost bank-inv-btn${c.exact ? ' exact' : ''}" data-bank-inv-row="${xid}" data-bank-inv-no="${esc(c.inv.no)}">${esc(bankInvLabel(c))}</button>`).join('')}</div>` : '';
  const no = bankRowNo(x), who = no ? bankPayee(x) : '', payeeHtml = who ? `<small class="hint">👤 ${esc(who)}</small>` : no && kind === 'todo' ? `<button type="button" class="ghost bank-adj" data-bank-payee="${no}">＋ 設定 ${no} 是誰</button>` : '';
  const guess = plan?.label ? `<small class="bank-guess${plan.ready ? ' ok' : ''}">${plan.reason === 'history' ? '依歷史：' : '建議：'}${esc(plan.label)}</small>` : '';
  const act = kind === 'todo' ? `${plan?.ready ? `<button type="button" class="ghost bank-apply" data-bank-apply="${xid}">一鍵入帳</button><button type="button" class="ghost" data-bank-rec="${xid}">編輯</button>` : `<button type="button" class="ghost" data-bank-rec="${xid}">記帳</button>`}<button type="button" class="ghost" data-bank-link="${xid}">連結</button><button type="button" class="ghost" data-bank-skip="${xid}">略過</button>`
    : kind === 'done' ? `<button type="button" class="ghost" data-bank-unlink="${xid}">取消對應</button>` : `<button type="button" class="ghost" data-bank-unskip="${xid}">恢復</button>`;
  return `<div class="notice-row bank-row"><div class="day-main"><b>${chip}${esc(x.desc)}</b><small>${esc(sub)}${x.party ? `<br>${esc(x.party)}` : ''}</small>${payeeHtml}${guess}${cardHtml}${txHtml}${loanHtml}${invHtml}${kind === 'done' && i.t ? `<small class="hint">↔ ${esc(i.t.name || cat(i.t.category)?.name || '記錄')}　${fmtDate(i.t.date)}</small>` : ''}${i.from ? `<small class="hint">↔ 主帳戶繳款：${esc(i.from.x ? i.from.a.name : acct(i.from.t.account)?.name || i.from.t.name || '轉帳')}　${fmtDate((i.from.x || i.from.t).date)}</small>` : ''}</div><div class="day-side"><b class="${cls}">${x.amount < 0 ? '−' : '+'}${acctMoney(Math.abs(x.amount), i.a || { currency: bankCur(x.currency) })}</b></div>${kind === 'none' ? '' : `<span class="bank-act">${act}</span>`}</div>`;
}
function bankLinkHTML(i, ix) {
  const amt = Math.round(Number(i.x.amount) * 100), xid = esc(i.x.id);
  const invs = bankInvCands(i);
  const invSec = invs.length ? `<p class="hint">時間／金額相同或相近的未歸帳發票（點選可記帳並連結）：</p>${invs.map(c => `<button type="button" class="notice-row bank-row" data-bank-inv-row="${xid}" data-bank-inv-no="${esc(c.inv.no)}"><div class="day-main"><b>🧾 ${esc(c.inv.no)}・${esc((typeof invShop === 'function' ? invShop(c.inv) : '') || c.inv.sellerName || '發票')}</b><small>${fmtDate(c.inv.date)}${c.inv.time ? ' ' + esc(c.inv.time.slice(0, 5)) : ''}${c.exact ? '　<span class="inv-cand">金額相同</span>' : `　相差 $${Math.round(c.diff)}`}</small></div><div class="day-side"><b>$${Number(c.inv.total).toLocaleString()}</b></div></button>`).join('')}` : '';
  const loans = bankLoanCands(i, false), actWord = Number(i.x.amount) < 0 ? '還款' : '收款';
  const loanSec = loans.length ? `<p class="hint">現有借還款項目（點選直接記一筆${actWord}並連結）：</p>${loans.map(c => { const l = c.loan; return `<button type="button" class="notice-row bank-row" data-bank-loan="${esc(l.id)}"><div class="day-main"><b>🤝 ${esc(l.person || '未指定對象')}${l.name ? `・${esc(l.name)}` : ''}</b><small>${actWord}並連結・剩餘 ${money(c.out)}${c.hit ? '　<span class="inv-cand">名稱相符</span>' : ''}</small></div><div class="day-side"><b>${money(c.out)}</b></div></button>`; }).join('')}` : '';
  const l = bankCands(i, ix, true).sort((p, q) => !!p.otherAcct - !!q.otherAcct || (q.eff === amt) - (p.eff === amt) || Math.abs(bankDayDiff(p.t.date, i.x.date)) - Math.abs(bankDayDiff(q.t.date, i.x.date))).slice(0, 40);
  const meta = e => [fmtDate(e.t.date), e.t.merchant ? esc(e.t.merchant) : '', e.otherAcct ? `原帳戶：${esc(e.otherAcct.name)}` : '', e.group?.length > 1 ? `拆帳 ${e.group.length} 筆` : '', typeof invOfTx === 'function' && invOfTx(e.t).length ? '含發票' : ''].filter(Boolean).join('・');
  return `<div class="recon-sheet">${sheetHead('連結到記錄', '<button type="button" class="ghost" data-bank-back>返回</button>')}<div class="recon-list notice-list">${bankRowHTML(i, 'none')}${invSec}${loanSec}<p class="hint">同一個帳戶前後 30 天內還沒對應的記錄，以及其他帳戶前後 14 天內金額相同的記錄；同帳戶、金額相同的排在前面。</p>${l.map(e => `<button type="button" class="notice-row bank-row" data-bank-pick="${esc(e.t.id)}"><div class="day-main"><b>${esc(e.t.name || cat(e.t.category)?.name || '記錄')}</b><small>${meta(e)}${e.eff === amt ? '　<span class="inv-cand">金額相同</span>' : ''}</small></div><div class="day-side"><b>${acctMoney(Math.abs(e.eff / 100), e.otherAcct || i.a)}</b></div></button>`).join('') || '<div class="recon-empty">找不到可以連結的記錄</div>'}</div></div>`;
}
function renderBank() {
  const el = document.getElementById('bankBg'); if (!el || el.hidden) return; const s = bankSt();
  const view = bankViewHTML(s); bankPut(el, s, view[0], view[1]);
}
// Rewrites the page only when its HTML changed, keeping the list's scroll position and any typed verification code.
function bankPut(el, s, view, html) {
  const prev = el.querySelector?.('.recon-list') || null, same = el.__bankView === view;
  if (prev && same && el.__bankHtml === html) { if (s.scroll != null) { prev.scrollTop = s.scroll; s.scroll = null; } return; }
  const oldCap = el.querySelector?.('#bankCapIn');
  const savedCap = oldCap ? { id: oldCap.dataset?.capId || '', val: oldCap.value || '', focused: document.activeElement === oldCap } : null;
  const top = s.scroll != null ? s.scroll : prev && same ? prev.scrollTop : 0;
  el.innerHTML = html; el.__bankHtml = html; el.__bankView = view; s.scroll = null;
  const next = el.querySelector?.('.recon-list'); if (next) next.scrollTop = top;
  if (savedCap?.id) {
    const newCap = el.querySelector?.('#bankCapIn');
    if (newCap && newCap.dataset?.capId === savedCap.id) {
      newCap.value = savedCap.val;
      if (savedCap.focused && !newCap.disabled) newCap.focus();
    }
  }
}
function bankHeadRightHTML() {
  if (!window.MozeSync?.isLoggedIn?.()) return '';
  const hasW = !!bankWorkerUrl(), w = bankWork(), active = bankRunActive(w.run), c = bankRunCounts(w.run);
  if (!hasW) return '<span class="bank-head-acts"><button type="button" class="ghost bank-adj" data-bank-worker-cfg>一鍵同步</button><button type="button" class="ghost" data-bank-refresh>重新整理</button></span>';
  const label = w.busy ? '排隊中…' : active ? `同步中 ${c.finished}/${c.total}` : '一鍵同步';
  return `<span class="bank-head-acts"><button type="button" class="primary bank-sync-all" data-bank-sync-all${w.busy || active ? ' disabled' : ''}>${label}</button><button type="button" class="ghost" data-bank-worker-cfg title="雲端一鍵同步設定">設定</button><button type="button" class="ghost" data-bank-refresh>重新整理</button></span>`;
}
function bankViewHTML(s) {
  const feeds = bankFeeds(), ix = bankIndex();
  if (s.workerCfg) return ['worker-cfg', bankWorkerSetupHTML()];
  if (s.payees) return ['payees', bankPayeeHTML(s)];
  if (s.link) { const i = bankItemById(s.link); if (i?.a) return ['link:' + s.link, bankLinkHTML(i, ix)]; s.link = null; }
  const head = sheetHead('銀行同步', bankHeadRightHTML()), runHtml = bankRunHTML();
  if (!feeds.length) return ['setup', `<div class="recon-sheet">${head}<div class="recon-list notice-list">${runHtml}${bankSetupHTML()}</div></div>`];
  const fut = acctFuture(), allRaw = bankItems(ix), hasW = !!bankWorkerUrl(), w = bankWork(), running = bankRunActive(w.run) || w.busy;
  if (s.bank && !feeds.some(f => f.source === s.bank)) s.bank = '';
  const byBank = l => (s.bank ? l.filter(i => i.f.source === s.bank) : l);
  const all = byBank(allRaw), todo = byBank(bankTodo(allRaw)), done = byBank(allRaw.filter(i => bankKind(i) === 'done')), skip = byBank(allRaw.filter(i => i.skip && !i.t)), out = all.filter(i => ['unmapped', 'early', 'pay'].includes(bankKind(i))), outN = k => out.filter(i => bankKind(i) === k).length, unmapped = outN('unmapped'), early = outN('early'), pays = outN('pay');
  const opened = bankOpened(), heads = feeds.map(f => {
    const shut = !opened.includes(f.source), l = f.accounts || [], open = l.filter(b => !bankFeedMapped(f, b)).length;
    const wst = w.status?.banks?.[f.source], isPaused = !!wst?.paused;
    const oneBtn = hasW ? `<button type="button" class="ghost bank-one-btn" data-bank-sync-one="${esc(f.source)}"${running ? ' disabled' : ''} title="只同步${esc(f.name)}">同步</button>` : '';
    const errActs = hasW ? [
      isPaused ? `<button type="button" class="ghost bank-adj" data-bank-resume-sync="${esc(f.source)}">解除暫停並同步</button>` : '',
      f.source === 'ctbc' && (f.need || isPaused) ? '<button type="button" class="ghost bank-adj" data-bank-ctbc-approve>核准中信裝置</button>' : '',
    ].filter(Boolean).join(' ') : '';
    const errHtml = !f.ok
      ? `<div class="bank-err">${f.need ? '需要你處理：' : '同步失敗：'}${esc(f.error || '')}${errActs ? `<div class="bank-err-acts">${errActs}</div>` : ''}</div>`
      : isPaused ? `<div class="bank-err">Worker 已暫停自動登入此銀行。${errActs ? `<div class="bank-err-acts">${errActs}</div>` : ''}</div>` : '';
    return `<div class="bank-feed${shut ? ' shut' : ''}"><div class="bank-head-row"><button type="button" class="bank-head" data-bank-fold="${esc(f.source)}" aria-expanded="${!shut}"><span class="bank-caret" aria-hidden="true"></span><b>${esc(f.name)}</b><small>${f.ok ? `${bankAge(f.at)} 同步` : `上次成功 ${bankAge(f.okAt) || '—'}`}</small></button>${oneBtn}</div>
    ${errHtml}
    ${shut ? `<small class="bank-sum">${l.length} 個帳戶${open ? `，${open} 個還沒對應` : ''}</small>` : l.map(b => bankAcctHTML(f, b, fut)).join('')}</div>`;
  }).join('');
  const list = bankNewest(s.tab === 'done' ? done : s.tab === 'skip' ? skip : s.tab === 'out' ? out : s.tab === 'all' ? all : todo);
  const tabs = `<div class="entry-tabs">${[['todo', `待處理 ${todo.length || ''}`], ['done', `已對應 ${done.length || ''}`], ['skip', `已略過 ${skip.length || ''}`], ...(out.length || s.tab === 'out' ? [['out', `未列入 ${out.length || ''}`]] : []), ['all', `全部明細 ${all.length || ''}`]].map(([k, l]) => `<button type="button" data-bank-tab="${k}" class="${k === s.tab ? 'active' : ''}">${l}</button>`).join('')}</div>`;
  const bankBar = feeds.length > 1 ? `<div class="bank-filter">${[['', '全部銀行'], ...feeds.map(f => [f.source, f.name])].map(([k, l]) => `<button type="button" data-bank-src-filter="${esc(k)}" class="${(s.bank || '') === k ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>` : '';
  const ready = s.tab === 'todo' ? todo.filter(i => bankClassify(i, ix).ready) : [];
  const hint = s.tab === 'todo' ? `<p class="hint">同一個帳戶、金額相同、前後 3 天內只有一筆的記錄，會自動對應。${unmapped ? `還有 ${unmapped} 筆明細的帳戶沒有對應，請先在上面選擇帳小簿帳戶。` : ''}</p>${ready.length ? `<div class="bank-auto-bar"><span>已辨識 <b>${ready.length}</b> 筆可一鍵入帳</span><button type="button" class="primary bank-auto-btn" data-bank-apply-all>全部一鍵入帳</button></div>` : ''}`
    : s.tab === 'out' ? `<p class="hint">這些明細不列入待處理：${[early ? `早於起對帳日 ${early} 筆` : '', unmapped ? `帳戶未對應 ${unmapped} 筆` : '', pays ? `主帳戶繳款 ${pays} 筆` : ''].filter(Boolean).join('、') || '沒有'}。${early || unmapped ? '要處理的話，請在上面把起對帳日往前調，或選擇對應的帳小簿帳戶。' : ''}${pays ? '主帳戶繳款不需對應信用卡，但找不到唯一一筆同金額、前後 3 天內的銀行扣款或轉帳記錄，請確認繳款已記帳。' : ''}</p>` : '';
  const more = list.length > 300 ? `<p class="hint">只顯示最新 300 筆，共 ${list.length} 筆。</p>` : '';
  return ['list', `<div class="recon-sheet">${head}<div class="recon-list notice-list">${runHtml}${heads}<div class="bank-worker-btns"><button type="button" class="ghost bank-adj" data-bank-payees>帳號對應商家${bankPayees().length ? `（${bankPayees().length}）` : ''}</button></div>${tabs}${bankBar}${hint}${list.slice(0, 300).map(i => bankRowHTML(i, s.tab, ix)).join('') || '<div class="recon-empty">沒有項目</div>'}${more}</div></div>`];
}
function bankListTop() { return document.querySelector?.('#bankBg .recon-list')?.scrollTop || 0; }
// Banks expanded on this device (default collapsed), kept in localStorage only.
function bankOpened() { try { const l = JSON.parse(localStorage.getItem('moze-bank-open') || '[]'); return Array.isArray(l) ? l.map(String) : []; } catch { return []; } }
function bankFold(src) { const l = bankOpened(), on = !l.includes(src), n = on ? [...l, src] : l.filter(x => x !== src); try { localStorage.setItem('moze-bank-open', JSON.stringify(n.slice(-50))); } catch { /* private mode */ } return on; }
// Until any bank account is mapped there is nothing to do yet, so the page opens on every bank row.
function bankAnyMapped() { return bankFeeds().some(f => (f.accounts || []).some(b => bankFeedMapped(f, b))); }
async function bankPull(manual) {
  const m = window.MozeSync; if (!m?.isLoggedIn?.()) return false;
  try { await m.syncNow(manual ? 'manual' : 'silent'); } catch { return false; }
  const n = bankAutoMatch(); if (n) { await save(); render(); toast(`已自動對應 ${n} 筆銀行明細`); }
  return true;
}
async function openBank() {
  const bg = sheetEl('bankBg'); bg.hidden = false; bg.__bankView = null; const s = bankSt(); s.link = null; s.workerCfg = false; s.payees = false; s.scroll = null; s.listScroll = null; if (!s.picked) s.tab = bankAnyMapped() ? 'todo' : 'all';
  const n = bankAutoMatch(); if (n) { await save(); render(); toast(`已自動對應 ${n} 筆銀行明細`); }
  renderBank();
  if (bankWorkerUrl() && window.MozeSync?.isLoggedIn?.()) bankWorkerFetchStatus({ quiet: true });
  // fetch what the computer program or worker wrote since the last sync
  if (await bankPull(false)) { if (!s.picked) s.tab = bankAnyMapped() ? 'todo' : 'all'; renderBank(); }
}
// 通知中心: failed syncs and rows still to record.
function bankNoticeList() {
  const out = [], feeds = bankFeeds(); if (!feeds.length) return out;
  for (const f of feeds) { if (!f.ok) out.push({ f, text: `${f.name}${f.need ? '需要你處理' : '同步失敗'}`, sub: f.error || '' }); }
  const ix = bankIndex(), n = bankTodo(bankItems(ix)).length - bankAutoPairs(ix).length; if (n > 0) out.push({ text: `${n} 筆銀行明細還沒記帳`, sub: '打開「銀行同步」記帳、連結或略過' });
  return out;
}
function bankNoticeHTML(l) { return l.map(x => `<button type="button" class="notice-row${x.f ? ' overdue' : ''}" data-bank-open><div class="notice-ico">🏦</div><div class="day-main"><b>${esc(x.text)}</b><small>${esc(x.sub)}</small></div></button>`).join(''); }

document.addEventListener('click', async e => {
  const c = q => e.target.closest?.(q); let b;
  if (c('#moreBank,#navBank') || c('[data-bank-open]')) { document.getElementById('moreBg')?.classList.remove('open'); const n = document.getElementById('noticeBg'); if (n) n.hidden = true; await openBank(); return; }
  if (!c('#bankBg')) return; const s = bankSt();
  if ((b = c('[data-bank-fold]'))) { bankFold(b.dataset.bankFold); renderBank(); return; }
  if ((b = c('[data-bank-tab]'))) { s.tab = b.dataset.bankTab; s.picked = true; s.scroll = null; s.listScroll = null; renderBank(); return; }
  if ((b = c('[data-bank-src-filter]'))) { s.bank = b.dataset.bankSrcFilter || ''; s.scroll = null; s.listScroll = null; renderBank(); return; }
  if ((b = c('[data-bank-refresh]'))) { const label = b.textContent; b.disabled = true; b.textContent = '更新中…'; try { if (await bankPull(true)) toast('已更新銀行資料'); } finally { b.disabled = false; b.textContent = label; } renderBank(); return; }
  if (c('[data-bank-payees]') || (b = c('[data-bank-payee]'))) { if (!s.payees) s.listScroll = bankListTop(); s.payees = true; s.link = null; s.payeeNo = b?.dataset.bankPayee || ''; s.scroll = 0; renderBank(); document.getElementById(s.payeeNo ? 'bankPayeeName' : 'bankPayeeNo')?.focus(); return; }
  if (c('[data-bank-payee-back]')) { s.payees = false; s.scroll = s.listScroll ?? 0; s.listScroll = null; renderBank(); return; }
  if (c('[data-bank-payee-save]')) {
    const no = document.getElementById('bankPayeeNo')?.value || '', name = (document.getElementById('bankPayeeName')?.value || '').trim();
    if (!name) { toast('請輸入商家名稱'); return; }
    if (!bankPayeeSet(no, name)) { toast('請輸入帳號末五碼'); return; }
    s.payeeNo = ''; await save(); document.getElementById('bankBg').__bankHtml = ''; renderBank(); toast(`已儲存「${name}」`); return;
  }
  if ((b = c('[data-bank-payee-del]'))) {
    const p = bankPayees().find(x => x.no === b.dataset.bankPayeeDel); if (!p) { renderBank(); return; }
    if ((await uiAsk({ icon: '🗑', title: `刪除「${p.name}」？`, text: `末五碼 ${p.no} 之後不再自動帶入商家，已記的帳不會改。`, options: [['ok', '刪除']] })) !== 'ok') return;
    bankPayeeSet(p.no, ''); s.payeeNo = ''; await save(); renderBank(); toast('已刪除'); return;
  }
  if (c('[data-bank-worker-cfg]')) { s.workerCfg = true; s.link = null; bankWork().error = ''; renderBank(); if (bankWorkerUrl()) bankWorkerFetchStatus({ quiet: false }); return; }
  if (c('[data-bank-worker-back]')) { s.workerCfg = false; renderBank(); return; }
  if (c('[data-bank-worker-save]')) {
    const u = document.getElementById('bankWorkerUrlIn')?.value || '', t = document.getElementById('bankWorkerTokIn')?.value || '';
    try {
      const clean = bankWorkerUrlSave(u); bankWorkerTokenSave(t);
      bankWork().error = '';
      if (clean) {
        const st = await bankWorkerFetchStatus({ quiet: false });
        if (st) toast(`已連線到 Worker（${st.configured?.length || 0} 家銀行可用）`);
      } else { bankWork().status = null; bankWork().run = null; bankWorkerPollStop(); toast('已清除 Worker 設定'); }
    } catch (err) { bankWork().error = err?.message || String(err); toast(bankWork().error); }
    renderBank(); return;
  }
  if (c('[data-bank-worker-clear]')) {
    bankWorkerUrlSave(''); bankWorkerTokenSave(''); bankWorkerPollStop();
    Object.assign(bankWork(), { status: null, run: null, error: '', dismissedRunId: '' });
    toast('已清除 Worker 設定'); renderBank(); return;
  }
  if (c('[data-bank-sync-all]')) { s.workerCfg = false; await bankWorkerSync(''); return; }
  if ((b = c('[data-bank-sync-one]'))) { s.workerCfg = false; await bankWorkerSync(b.dataset.bankSyncOne); return; }
  if (c('[data-bank-cancel]')) { await bankWorkerCancel(); return; }
  if (c('[data-bank-run-dismiss]')) { const w = bankWork(); w.dismissedRunId = w.run?.id || ''; w.error = ''; renderBank(); return; }
  if (c('[data-bank-trace-toggle]')) { const w = bankWork(); w.traceOpen = !w.traceOpen; renderBank(); return; }
  if (c('[data-bank-trace-copy]')) { const w = bankWork(); const ok = await bankCopyText(bankFormatTraceText(w.run, w.obs, w.status?.banks)); toast(ok ? '已複製同步耗時紀錄' : '複製失敗，請改點「查看耗時紀錄」手動複製'); return; }
  if (c('[data-bank-trace-copy-last]')) { const w = bankWork(); const ok = await bankCopyText(bankFormatTraceText(null, null, w.status?.banks)); toast(ok ? '已複製上次耗時紀錄' : '複製失敗'); return; }
  if ((b = c('[data-bank-resume]'))) { await bankWorkerResume(b.dataset.bankResume, false); return; }
  if ((b = c('[data-bank-resume-sync]'))) { s.workerCfg = false; await bankWorkerResume(b.dataset.bankResumeSync, true); return; }
  if (c('[data-bank-ctbc-approve]')) { s.workerCfg = false; await bankCtbcApproveStart(); return; }
  if (c('[data-bank-ctbc-otp]')) { await bankCtbcSendOtp(document.getElementById('bankCtbcOtp')?.value || ''); return; }
  if (c('[data-bank-cap-submit]')) { await bankChallengeReply('submit', document.getElementById('bankCapIn')?.value || ''); return; }
  if (c('[data-bank-cap-refresh]')) { await bankChallengeReply('refresh'); return; }
  if (c('[data-bank-cap-skip]')) { await bankChallengeReply('skip'); return; }
  if ((b = c('[data-bank-cap-action]'))) { await bankChallengeReply(b.dataset.bankCapAction); return; }
  if ((b = c('[data-bank-sug]'))) { const f = bankFeeds().find(x => x.source === b.dataset.bankSrc); if (f && acct(b.dataset.bankTo)) { bankMap(b.dataset.bankSug, b.dataset.bankTo, f); const n = bankAutoMatch(); await save(); render(); toast(n ? `已對應，並自動對應 ${n} 筆明細` : '已對應'); } renderBank(); return; }
  if ((b = c('[data-bank-adj]'))) {
    const f = bankFeeds().find(x => x.source === b.dataset.bankSrc), bk = f?.accounts.find(x => x.id === b.dataset.bankAdj), a = bk && bankLinked(bk.id), d = a ? bankDiff(a, bk) : null;
    if (d === null || Math.abs(d) < 0.005) { renderBank(); return; }
    const left = bankTodo(bankItems()).filter(i => i.a === a).length;
    if ((await uiAsk({ icon: '＄', title: '調成銀行餘額', text: `在「${a.name}」記一筆 ${d < 0 ? '−' : '+'}${acctMoney(Math.abs(d), a)} 的餘額調整，讓餘額跟銀行一樣。${left ? `\n\n這個帳戶還有 ${left} 筆銀行明細沒記帳，建議先記帳或連結，再調整剩下的差額。` : ''}`, options: [['ok', '記一筆餘額調整']] })) !== 'ok') return;
    acctAdjustTo(a, Math.round((Number(a.balance || 0) + d) * 1e4) / 1e4, '', '銀行同步對帳'); await save(); render(); toast('已調整餘額'); renderBank(); return;
  }
  if (c('[data-bank-back]')) { s.link = null; s.scroll = s.listScroll ?? 0; s.listScroll = null; renderBank(); return; }
  if ((b = c('[data-bank-apply-all]'))) {
    const ix = bankIndex(), ready = bankTodo(bankItems(ix)).filter(i => bankClassify(i, ix).ready); if (!ready.length) { renderBank(); return; }
    const l = bankNewest(ready), shown = l.slice(0, 8).map(i => `${fmtDate(i.x.date)} ${i.x.desc || ''} → ${bankClassify(i, ix).label} (${acctMoney(Math.abs(i.x.amount), i.a)})`).join('\n');
    if ((await uiAsk({ icon: '✓', title: '全部一鍵入帳', text: `${shown}${l.length > 8 ? `\n…還有 ${l.length - 8} 筆` : ''}`, options: [['ok', `確定入帳 ${ready.length} 筆`]] })) !== 'ok') return;
    const r = bankApplyBatch(ready); await save(); render(); renderBank(); toast(`已入帳 ${r.added} 筆${r.matched ? `，另自動對應 ${r.matched} 筆` : ''}`); return;
  }
  if ((b = c('[data-bank-apply]'))) {
    const i = bankItemById(b.dataset.bankApply), t = i?.a && !i.t ? bankApply(i) : null;
    if (!t) { toast('無法一鍵入帳，請用「編輯」記帳'); renderBank(); return; }
    s.scroll = bankListTop(); const m = bankAutoMatch(); await save(); render(); renderBank(); toast(`已入帳：${t.name}${m ? `，另自動對應 ${m} 筆` : ''}`); return;
  }
  if ((b = c('[data-bank-rec]'))) { const i = bankItemById(b.dataset.bankRec); if (i?.a) bankRecord(i); return; }
  if ((b = c('[data-bank-paycard]'))) { const i = bankItemById(b.dataset.bankRow), a = acct(b.dataset.bankPaycard); if (i?.a && !i.t && a.type === 'card') bankRecord(i, a); return; }
  if ((b = c('[data-bank-inv-no]'))) { const i = bankItemById(b.dataset.bankInvRow), inv = typeof invDb === 'function' ? (invDb().list || []).find(x => x.no === b.dataset.bankInvNo) : null; if (i?.a && inv) { s.link = null; await bankInvApply(i, inv); } return; }
  if ((b = c('[data-bank-loan]'))) { const rowId = b.dataset.bankRow || s.link, i = bankItemById(rowId), loan = (state.loans || []).find(l => String(l.id) === String(b.dataset.bankLoan)); if (i?.a && loan) await bankLoanApply(i, loan); renderBank(); return; }
  if ((b = c('[data-bank-link]'))) { s.listScroll = bankListTop(); s.link = b.dataset.bankLink; renderBank(); return; }
  if ((b = c('[data-bank-pick]'))) {
    const rowId = b.dataset.bankRow || s.link, i = bankItemById(rowId), t = txById(b.dataset.bankPick);
    if (i && t) {
      if (t.kind !== 'transfer' && String(t.account) !== String(i.a.id) && typeof uiAsk === 'function') {
        const orig = acct(t.account), name = t.name || cat(t.category)?.name || '記錄';
        const pick = await uiAsk({ icon: '🏦', title: '記錄在其他帳戶', text: `「${name}」目前記在「${orig?.name || '其他帳戶'}」，要一起改到「${i.a.name}」並連結嗎？`, options: [['move', `改到「${i.a.name}」並連結`], ['keep', '只連結不改帳戶']] });
        if (!pick) { renderBank(); return; }
        if (pick === 'move') for (const m of bankGroupPeers(t, true)) { adjust(m, -1); m.account = i.a.id; adjust(m, 1); }
      }
      bankLinkTx(t, i.x.id, bankSig(i.x.desc, i.x.party));
      s.scroll = s.link ? (s.listScroll ?? 0) : bankListTop();
      s.link = null; s.listScroll = null; await save(); render(); toast('已連結');
    }
    renderBank(); return;
  }
  if ((b = c('[data-bank-skip]'))) { const i = bankItemById(b.dataset.bankSkip); if (i?.a) { i.a.bankSkip = [...new Set([...(i.a.bankSkip || []), i.x.id])].slice(-500); await save(); } renderBank(); return; }
  if ((b = c('[data-bank-unskip]'))) { const i = bankItemById(b.dataset.bankUnskip); if (i?.a) { i.a.bankSkip = (i.a.bankSkip || []).filter(k => k !== i.x.id); await save(); } renderBank(); return; }
  // unpairing remembers "not this one", so the automatic pairing does not put it back
  if ((b = c('[data-bank-unlink]'))) { const i = bankItemById(b.dataset.bankUnlink); if (i?.t) { bankUnlinkTx(i.t, i.x.id); await save(); render(); } renderBank(); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target?.id === 'bankCapIn') { e.preventDefault(); bankChallengeReply('submit', e.target.value || ''); }
});
document.addEventListener('change', async e => {
  const t = e.target; if (!t?.closest?.('#bankBg')) return;
  if (t.matches('[data-bank-map]')) { const f = bankFeeds().find(x => x.source === t.dataset.bankSrc), a = bankMap(t.dataset.bankMap, t.value, f); const n = bankAutoMatch(); await save(); render(); if (a && t.value === '__new') toast(`已建立「${a.name}」，餘額 ${acctMoney(a.balance, a)}`); else if (n) toast(`已自動對應 ${n} 筆`); renderBank(); return; }
  if (t.matches('[data-bank-from]')) { const a = acct(t.dataset.bankFrom); if (a && /^\d{4}-\d{2}-\d{2}$/.test(t.value)) { a.bankFrom = t.value; await save(); } renderBank(); }
});
