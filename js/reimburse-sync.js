// 帳小簿 V27.6.0 — 報帳審核網頁同步、撥款通知中心、確認收款帳戶入帳與 Web Push 訂閱.
// Bundled after js/bank-feed.js. Function declarations / var only.

function reimburseSt() {
  return window.__reimburse || (window.__reimburse = {
    loaded: false,
    loading: false,
    syncing: false,
    lastSig: '',
    lastPollAt: 0,
    portal: { enabled: false, hasToken: false, title: '報帳審核清單', sinceDate: '', updatedAt: null },
    pendingItemCount: 0,
    notedItems: [],
    pendingPayouts: [],
    appliedPayouts: [],
    notifyConfig: { vapidPublicKey: '', webPushReady: false, pushSubscriptionCount: 0, lineReady: false },
    activePayoutId: '',
    pushSubscribed: false,
    error: '',
  });
}

function reimburseTokenKey() {
  const who = window.MozeSync?.account?.() || 'anon';
  return `moze-reimburse-token-v1|${who}`;
}

function reimburseSavedToken() {
  try { return localStorage.getItem(reimburseTokenKey()) || ''; } catch { return ''; }
}

function reimburseSaveToken(tok) {
  try {
    if (tok) localStorage.setItem(reimburseTokenKey(), tok);
    else localStorage.removeItem(reimburseTokenKey());
  } catch {}
}

function reimbursePortalUrl(tok) {
  const t = tok || reimburseSavedToken();
  if (!t) return '';
  try {
    const base = new URL('./reimburse.html', location.href).href;
    return `${base}#t=${encodeURIComponent(t)}`;
  } catch {
    return `./reimburse.html#t=${encodeURIComponent(t)}`;
  }
}

// Same matching rule as bank-agent/lib/baozhang.mjs so 帳小簿 and legacy scripts agree 100%.
function reimburseIsLoan(loan, catMap, linkedTx) {
  if (!loan || loanDirection(loan) === 'payable') return false;
  if (String(loan.label || '').trim() === '報帳') return true;
  if (String(loan.subcategory || '').trim() === '報帳') return true;
  const cid = linkedTx?.category;
  if (cid !== undefined && cid !== null && cid !== '') {
    const c = catMap?.get(String(cid));
    if (String(c?.name || '').trim() === '報帳') return true;
  }
  return false;
}

function reimburseCollect(st, sinceDate) {
  const s = st || state || {};
  const since = String(sinceDate || '').trim();
  const acctMap = new Map((s.accounts || []).map(a => [String(a.id), a]));
  const catMap = new Map((s.categories || []).map(c => [String(c.id), c]));
  const txByLoanId = new Map();
  for (const t of (s.transactions || [])) {
    if (t && t.kind === 'loan' && t.loanId !== undefined && t.loanId !== null) {
      txByLoanId.set(String(t.loanId), t);
    }
  }
  const active = [];
  const settledLoanIds = [];
  for (const loan of (s.loans || [])) {
    const lid = String(loan?.id ?? '');
    if (!lid) continue;
    const tx = txByLoanId.get(lid);
    if (!reimburseIsLoan(loan, catMap, tx)) continue;
    const out = loanOutstanding(loan);
    const isActive = loanStatus(loan) === 'active' && out > 0;
    if (!isActive) {
      settledLoanIds.push(lid);
      continue;
    }
    const date = String(loan.date || '');
    if (since && date && date < since) continue;
    const a = loan.account !== undefined && loan.account !== null && loan.account !== '' ? acctMap.get(String(loan.account)) : null;
    const atts = typeof attachList === 'function' && tx ? attachList(tx) : [];
    active.push({
      loanId: lid,
      txDate: date,
      txTime: String(tx?.time || loan.time || ''),
      name: String(loan.name || ''),
      merchant: String(loan.merchant || tx?.merchant || ''),
      person: String(loan.person || ''),
      amount: Math.round(Number(loan.amount || 0) * 100) / 100,
      outstanding: Math.round(out * 100) / 100,
      currency: String(loan.currency || (a ? acctCur(a) : 'TWD') || 'TWD'),
      accountName: String(a?.name || ''),
      label: String(loan.label || loan.subcategory || '報帳'),
      invoiceNo: String(tx?.invoiceNo || ''),
      note: String(loan.note || ''),
      attachments: atts,
    });
  }
  active.sort((a, b) => a.txDate.localeCompare(b.txDate) || a.txTime.localeCompare(b.txTime) || a.loanId.localeCompare(b.loanId));
  return { active, settledLoanIds };
}

function reimburseDigest(col) {
  const rows = (col?.active || []).map(x => [x.loanId, x.txDate, x.txTime, x.name, x.merchant, x.person, x.amount, x.outstanding, x.currency, x.accountName, x.invoiceNo, x.note, (x.attachments || []).map(a => a.length).join(',')]);
  return JSON.stringify({ rows, settled: (col?.settledLoanIds || []).slice().sort() });
}

async function reimburseCall(body) {
  if (!window.MozeSync?.invoke) throw new Error('雲端同步尚未載入');
  const r = await window.MozeSync.invoke('reimburse', body);
  if (r.error) throw new Error(r.error);
  if (r.data?.error) throw new Error(r.data.error);
  return r.data || {};
}

async function reimburseCheckPushLocal() {
  const s = reimburseSt();
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) { s.pushSubscribed = false; return false; }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    s.pushSubscribed = !!sub;
    return s.pushSubscribed;
  } catch {
    s.pushSubscribed = false;
    return false;
  }
}

async function reimburseRefreshStatus(silent = true) {
  const s = reimburseSt();
  if (s.loading) return s;
  if (!window.MozeSync?.isLoggedIn?.() || window.MozeSync?.offline?.()) {
    s.loaded = false;
    renderReimburseSettings();
    return s;
  }
  s.loading = true;
  try {
    const data = await reimburseCall({ action: 'owner_status' });
    s.portal = data.portal || s.portal;
    s.pendingItemCount = Number(data.pendingItemCount || 0);
    s.notedItems = Array.isArray(data.notedItems) ? data.notedItems : [];
    s.pendingPayouts = Array.isArray(data.pendingPayouts) ? data.pendingPayouts : [];
    s.appliedPayouts = Array.isArray(data.appliedPayouts) ? data.appliedPayouts : [];
    s.notifyConfig = data.notifyConfig || s.notifyConfig;
    s.loaded = true;
    s.error = '';
    s.lastPollAt = Date.now();
    await reimburseCheckPushLocal();
    if (typeof noticeBadge === 'function') noticeBadge();
    if (typeof appBadge === 'function') appBadge();
    if (typeof renderNotice === 'function') renderNotice();
    renderReimburseSettings();
    renderReimburseSheet();
    return s;
  } catch (err) {
    s.error = err?.message || String(err);
    renderReimburseSettings();
    if (!silent) throw err;
    return s;
  } finally {
    s.loading = false;
  }
}

async function reimburseSyncItems(force = false) {
  const s = reimburseSt();
  if (s.syncing) return null;
  if (!window.MozeSync?.isLoggedIn?.() || window.MozeSync?.offline?.()) return null;
  if (!force && (!s.portal?.hasToken || !s.portal?.enabled)) return null;
  const col = reimburseCollect(state, s.portal?.sinceDate || '');
  const sig = reimburseDigest(col);
  if (!force && sig === s.lastSig) return null;
  s.syncing = true;
  try {
    const res = await reimburseCall({ action: 'owner_sync_items', items: col.active, settledLoanIds: col.settledLoanIds });
    s.lastSig = sig;
    if (force) await reimburseRefreshStatus(true);
    return res;
  } catch (err) {
    if (force) throw err;
    console.warn('reimburse auto sync', err);
    return null;
  } finally {
    s.syncing = false;
  }
}

function reimburseScheduleSync() {
  const s = reimburseSt();
  if (!s.portal?.hasToken || !s.portal?.enabled) return;
  if (window.__reimburseSyncTimer) clearTimeout(window.__reimburseSyncTimer);
  window.__reimburseSyncTimer = setTimeout(() => { reimburseSyncItems(false); }, 2500);
}

// ---- Apply accountant payout to 帳小簿 loans & account balance ----
function reimburseLoanAlreadyHasPayout(loan, payoutId) {
  return (loan?.payments || []).some(p => String(p.payoutId || '') === String(payoutId));
}

// opts: { accountId, date, underMap: { [loanId]: 'writeoff'|'settle'|'track' } }
function reimburseApplyPayout(payout, opts) {
  if (!payout?.id) return { error: '無效的撥款單' };
  const a = (state.accounts || []).find(x => String(x.id) === String(opts?.accountId) && x.type !== 'card' && !x.archived);
  if (!a) return { error: '請選擇有效的收款帳戶（現金或銀行帳戶）' };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(opts?.date || '')) ? String(opts.date) : (payout.paid_date || isoDate(new Date()));
  const underMap = opts?.underMap || {};
  const groupId = `reimburse-${payout.id}`;
  const items = Array.isArray(payout.items) ? payout.items : [];
  let appliedCount = 0;
  let totalApplied = 0;
  const skipped = [];

  for (const it of items) {
    const lid = String(it.loan_id || '');
    const loan = typeof loanFind === 'function' ? loanFind(lid) : (state.loans || []).find(l => String(l.id) === lid);
    if (!loan) { skipped.push({ name: it.name || lid, reason: '帳小簿找不到此筆報帳' }); continue; }
    if (reimburseLoanAlreadyHasPayout(loan, payout.id)) { skipped.push({ name: loan.name || lid, reason: '已套用過這筆撥款' }); continue; }
    const out = loanOutstanding(loan);
    if (!(out > 0)) { skipped.push({ name: loan.name || lid, reason: '此筆報帳原本就已結清' }); continue; }

    const approved = Math.round(Number(it.approved_amount ?? it.amount ?? 0) * 100) / 100;
    if (!(approved > 0)) { skipped.push({ name: loan.name || lid, reason: '核准金額為 0' }); continue; }

    const note = ['報帳撥款', payout.reviewer_name, payout.transfer_note, it.reviewer_note].filter(Boolean).join(' · ');
    const payAmt = Math.min(approved, out);
    const tx = loanPay(loan, payAmt, a.id, date, note);
    if (tx) {
      tx.splitGroup = { id: groupId };
      tx.reimbursePayoutId = String(payout.id);
    }
    const lastPay = (loan.payments || [])[loan.payments.length - 1];
    if (lastPay) lastPay.payoutId = String(payout.id);

    const extra = Math.round((approved - payAmt) * 100) / 100;
    if (extra > 0) {
      const incCat = entryEnsureCategory(state, '其他', 'income');
      const incTx = {
        id: id(), date, time: '', kind: 'income', amount: extra, account: a.id,
        category: incCat.id, name: `報帳多收 · ${loan.name || loan.person}`,
        person: loan.person || '', merchant: '', project: '', note, tags: [],
        splitGroup: { id: groupId }, reimbursePayoutId: String(payout.id),
      };
      state.transactions.push(incTx);
      adjust(incTx, 1);
    } else if (loanOutstanding(loan) > 0) {
      const under = underMap[lid] || 'writeoff';
      if (under === 'writeoff') {
        loanWriteOff(loan, { account: a.id, date, name: `報帳核減差額 · ${loan.name || loan.person}` });
      } else if (under === 'settle') {
        loan.status = 'stopped';
      }
    }

    appliedCount++;
    totalApplied = Math.round((totalApplied + approved) * 100) / 100;
  }

  return { ok: true, appliedCount, totalApplied, skipped, accountName: a.name };
}

// ---- Notification Center hooks (called from js/notify.js) ----
function reimburseNoticeList() {
  return reimburseSt().pendingPayouts || [];
}

function reimburseNoticeHTML(list) {
  return (list || []).map(p => {
    const cur = p.currency || 'TWD';
    const amt = acctMoney(Number(p.total_amount || 0), { currency: cur });
    const sub = [p.paid_date ? `撥款日 ${fmtDate(p.paid_date)}` : '', p.reviewer_name, p.transfer_note].filter(Boolean).join(' · ');
    return `<button type="button" class="notice-row" data-reimburse-open="${esc(p.id)}"><div class="notice-ico">💸</div><div class="day-main"><b>會計已撥款 ${p.item_count || (p.items || []).length} 筆（待確認收款）</b><small>${esc(sub || '點此選擇收款帳戶並標記已收款')}</small></div><div class="day-side"><b class="income-text">+${amt}</b></div></button>`;
  }).join('');
}

// ---- Payout Confirmation & History Sheet ----
function reimburseFindPayout(payoutId) {
  const s = reimburseSt();
  return s.pendingPayouts.find(p => String(p.id) === String(payoutId))
    || s.appliedPayouts.find(p => String(p.id) === String(payoutId))
    || null;
}

function reimburseRecvAccounts() {
  return (state.accounts || []).filter(a => a.type !== 'card' && !a.archived);
}

function renderReimburseSheet() {
  const el = document.getElementById('reimburseBg');
  if (!el || el.hidden) return;
  const s = reimburseSt();
  const payout = s.activePayoutId ? reimburseFindPayout(s.activePayoutId) : (s.pendingPayouts[0] || null);
  const accs = reimburseRecvAccounts();
  const defAcct = prefs().reimburseAccount || (accs[0]?.id ?? '');

  if (payout && !payout.applied_at) {
    const cur = payout.currency || 'TWD';
    const items = Array.isArray(payout.items) ? payout.items : [];
    const rowsHtml = items.map(it => {
      const lid = String(it.loan_id || '');
      const loan = typeof loanFind === 'function' ? loanFind(lid) : null;
      const out = loan ? loanOutstanding(loan) : Number(it.amount || 0);
      const appr = Math.round(Number(it.approved_amount ?? it.amount ?? 0) * 100) / 100;
      const diff = Math.round((appr - out) * 100) / 100;
      const done = !loan || !(out > 0) || reimburseLoanAlreadyHasPayout(loan, payout.id);
      const statusHint = !loan ? '（帳小簿找不到此筆，將略過）' : reimburseLoanAlreadyHasPayout(loan, payout.id) ? '（已套用過）' : !(out > 0) ? '（已結清，將略過）' : '';
      return `<div class="notice-row rb-item-row">
        <div class="day-main">
          <b>${esc(it.name || loan?.name || '報帳項目')}</b>
          <small>${esc([fmtDate(it.tx_date), it.merchant, it.person].filter(Boolean).join(' · '))}${statusHint ? ` <span class="expense-text">${esc(statusHint)}</span>` : ''}</small>
          ${it.reviewer_note ? `<small class="hint">會計備註：${esc(it.reviewer_note)}</small>` : ''}
          ${!done && diff < 0 ? `<label class="rb-under-row"><span>核准少於原未收（差 ${acctMoney(Math.abs(diff), { currency: cur })}）：</span><select data-rb-under="${esc(lid)}"><option value="writeoff">差額轉為個人支出</option><option value="settle">視為已結清（停止追蹤）</option><option value="track">保留差額繼續追蹤</option></select></label>` : ''}
        </div>
        <div class="day-side">
          <b class="income-text">${acctMoney(appr, { currency: cur })}</b>
          ${!done && diff !== 0 ? `<small>原未收 ${acctMoney(out, { currency: cur })}</small>` : ''}
        </div>
      </div>`;
    }).join('');

    el.innerHTML = `<div class="recon-sheet">
      ${sheetHead('確認報帳收款', `<button type="button" class="ghost" data-rb-refresh>重新整理</button>`)}
      <div class="recon-list notice-list">
        <div class="rb-summary-card">
          <small>會計已撥款 · ${esc(fmtDate(payout.paid_date))}</small>
          <strong class="income-text">+${acctMoney(Number(payout.total_amount || 0), { currency: cur })}</strong>
          <span>共 ${items.length} 筆核准項目${payout.reviewer_name ? ` · 審核人：${esc(payout.reviewer_name)}` : ''}${payout.transfer_note ? ` · ${esc(payout.transfer_note)}` : ''}</span>
        </div>
        <div class="rb-confirm-form">
          <label><span>收款帳戶（錢匯進哪裡）</span><select id="rbRecvAccount">${accs.map(a => `<option value="${esc(a.id)}"${String(a.id) === String(defAcct) ? ' selected' : ''}>${acctName(a)}</option>`).join('')}</select></label>
          <label><span>收款入帳日期</span><input id="rbRecvDate" type="date" value="${esc(payout.paid_date || isoDate(new Date()))}"></label>
        </div>
        <h3 class="notice-h">核准項目明細</h3>
        ${rowsHtml}
        <div class="form-actions rb-actions">
          <button type="button" class="secondary" data-rb-show-all>查看全部撥款紀錄</button>
          <button type="button" class="primary" data-rb-apply="${esc(payout.id)}">確認已收款入帳</button>
        </div>
      </div>
    </div>`;
    return;
  }

  // Overview / history list of all payouts
  const pend = s.pendingPayouts || [];
  const done = s.appliedPayouts || [];
  el.innerHTML = `<div class="recon-sheet">
    ${sheetHead('報帳撥款紀錄', `<button type="button" class="ghost" data-rb-refresh>重新整理</button>`)}
    <div class="recon-list notice-list">
      <h3 class="notice-h">待確認收款（${pend.length}）</h3>
      ${pend.length ? reimburseNoticeHTML(pend) : '<div class="recon-empty">目前沒有待確認的撥款通知</div>'}
      <h3 class="notice-h">已完成入帳（${done.length}）</h3>
      ${done.length ? done.map(p => `<div class="notice-row"><div class="notice-ico">✓</div><div class="day-main"><b>${esc(fmtDate(p.paid_date))} · ${p.item_count || (p.items || []).length} 筆</b><small>${esc([p.reviewer_name, p.transfer_note, p.applied_account_id ? `入帳至 ${acct(p.applied_account_id)?.name || ''}` : ''].filter(Boolean).join(' · '))}</small></div><div class="day-side"><b class="income-text">${acctMoney(Number(p.total_amount || 0), { currency: p.currency || 'TWD' })}</b></div></div>`).join('') : '<div class="recon-empty">尚無已入帳的撥款紀錄</div>'}
    </div>
  </div>`;
}

async function openReimbursePayout(payoutId) {
  const s = reimburseSt();
  s.activePayoutId = payoutId && payoutId !== 'test' ? String(payoutId) : '';
  const n = document.getElementById('noticeBg');
  if (n) n.hidden = true;
  sheetEl('reimburseBg').hidden = false;
  renderReimburseSheet();
  try {
    await reimburseRefreshStatus(true);
    if (s.activePayoutId && !reimburseFindPayout(s.activePayoutId)) s.activePayoutId = '';
    renderReimburseSheet();
  } catch {}
}

// ---- Web Push subscribe / unsubscribe ----
function reimbursePushSupportMsg() {
  if (typeof window === 'undefined') return '此環境不支援推播';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    if (isIOS) return 'iPhone／iPad 請先按 Safari 分享按鈕 →「加入主畫面」，再從桌面圖示開啟帳小簿才能啟用推播通知。';
    return '這個瀏覽器不支援 Web Push 推播通知。';
  }
  return '';
}

async function reimburseTogglePush() {
  const s = reimburseSt();
  const unsupported = reimbursePushSupportMsg();
  if (unsupported) { alert(unsupported); return; }
  if (!s.notifyConfig?.webPushReady || !s.notifyConfig?.vapidPublicKey) {
    alert('Supabase 尚未設定 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY，請參考 supabase/functions/reimburse/README.md 完成設定。');
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  if (existing) {
    const ep = existing.endpoint;
    await existing.unsubscribe();
    await reimburseCall({ action: 'owner_save_push', endpoint: ep, remove: true });
    s.pushSubscribed = false;
    await reimburseRefreshStatus(true);
    toast('已關閉這台裝置的推播通知');
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { alert('瀏覽器未允許通知權限，請到網站設定開啟通知。'); return; }
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: unb64u(s.notifyConfig.vapidPublicKey),
  });
  const json = sub.toJSON();
  await reimburseCall({
    action: 'owner_save_push',
    endpoint: json.endpoint,
    p256dh: json.keys?.p256dh || '',
    auth: json.keys?.auth || '',
    userAgent: navigator.userAgent || '',
  });
  s.pushSubscribed = true;
  await reimburseRefreshStatus(true);
  toast('已開啟這台裝置的推播通知');
}

// ---- Settings Panel UI ----
function renderReimburseSettings() {
  const box = document.getElementById('reimburseSettings');
  if (!box) return;
  const loggedIn = !!window.MozeSync?.isLoggedIn?.();
  if (!loggedIn) {
    box.innerHTML = '<p class="hint">請先在上方「雲端同步」登入帳號，即可啟用獨立的報帳審核網頁與撥款通知。</p>';
    return;
  }
  const s = reimburseSt();
  const p = s.portal || {};
  const url = reimbursePortalUrl();
  const col = reimburseCollect(state, p.sinceDate || '');
  const pushReady = !!s.notifyConfig?.webPushReady;
  const lineReady = !!s.notifyConfig?.lineReady;

  box.innerHTML = `
    ${s.error ? `<p class="hint expense-text">連線提示：${esc(s.error)}</p>` : ''}
    <label class="setting">
      <span>啟用報帳審核網頁</span>
      <input type="checkbox" id="rbEnabled"${p.enabled ? ' checked' : ''}>
    </label>
    <label class="setting">
      <span>網頁標題</span>
      <input id="rbTitle" type="text" maxlength="80" value="${esc(p.title || '報帳審核清單')}" placeholder="報帳審核清單">
    </label>
    <label class="setting">
      <span>只同步此日期之後的報帳（留空為全部未收款）</span>
      <input id="rbSinceDate" type="date" value="${esc(p.sinceDate || '')}">
    </label>
    <div class="rb-link-box">
      <div class="rb-link-head">
        <b>會計專用私密連結</b>
        <small>${p.hasToken ? (url ? '連結已保存在本機，可複製給會計' : '雲端已啟用（本機未存明文連結，如需連結請按重設）') : '尚未建立私密連結'}</small>
      </div>
      ${url ? `<input type="text" class="rb-link-input" readonly value="${esc(url)}" aria-label="報帳審核私密連結">` : ''}
      <div class="setting-actions">
        ${url ? '<button type="button" class="primary" data-rb-copy>複製連結</button><a class="secondary rb-open-a" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">預覽網頁</a>' : ''}
        <button type="button" class="${url ? 'secondary' : 'primary'}" data-rb-rotate>${p.hasToken ? '重新產生連結（作廢舊連結）' : '產生私密連結'}</button>
        <button type="button" class="secondary" data-rb-sync-now${p.hasToken ? '' : ' disabled'}>立即同步（${col.active.length} 筆待報帳）</button>
        <button type="button" class="secondary" data-rb-open-history>撥款紀錄${s.pendingPayouts.length ? `（${s.pendingPayouts.length} 筆待確認）` : ''}</button>
      </div>
    </div>
    <div class="rb-notify-box">
      <b>撥款即時通知</b>
      <div class="rb-status-row">
        <span>LINE Messaging API：<b>${lineReady ? '✓ 雲端已設定' : '尚未設定 Secrets'}</b></span>
        <span>Web Push：<b>${pushReady ? (s.pushSubscribed ? '✓ 本裝置已開啟' : `已就緒（已訂閱 ${s.notifyConfig.pushSubscriptionCount || 0} 台裝置）`) : '尚未設定 VAPID'}</b></span>
      </div>
      <div class="setting-actions">
        <button type="button" class="secondary" data-rb-push-toggle>${s.pushSubscribed ? '關閉本裝置推播' : '開啟本裝置推播通知'}</button>
        <button type="button" class="secondary" data-rb-test-notify>發送測試通知</button>
      </div>
      <p class="hint">設定 LINE 與 Web Push 金鑰步驟請見 <code>supabase/functions/reimburse/README.md</code>。</p>
    </div>`;
}

async function reimburseCreateOrRotatePortal() {
  const s = reimburseSt();
  const title = document.getElementById('rbTitle')?.value.trim() || s.portal?.title || '報帳審核清單';
  const sinceDate = document.getElementById('rbSinceDate')?.value || s.portal?.sinceDate || '';
  const res = await reimburseCall({ action: 'owner_rotate_token', title, sinceDate, enabled: true });
  reimburseSaveToken(res.token);
  s.portal = { ...s.portal, hasToken: true, enabled: true, title: res.title, sinceDate: res.sinceDate };
  renderReimburseSettings();
  await reimburseSyncItems(true);
  return res;
}

// ---- Events & Lifecycle ----
document.addEventListener('click', async e => {
  const c = q => e.target.closest?.(q);
  let b;
  if ((b = c('[data-reimburse-open]'))) { await openReimbursePayout(b.dataset.reimburseOpen); return; }
  if (c('[data-rb-open-history]')) { await openReimbursePayout(''); return; }
  if (c('[data-rb-show-all]')) { reimburseSt().activePayoutId = ''; renderReimburseSheet(); return; }
  if (c('[data-rb-refresh]')) {
    try { await reimburseRefreshStatus(false); toast('已更新報帳撥款狀態'); } catch (err) { alert('更新失敗：' + (err.message || err)); }
    return;
  }
  if (c('[data-rb-copy]')) {
    const url = reimbursePortalUrl();
    if (!url) return;
    navigator.clipboard?.writeText(url).then(() => toast('已複製報帳私密連結')).catch(() => prompt('請手動複製連結：', url));
    return;
  }
  if (c('[data-rb-rotate]')) {
    const s = reimburseSt();
    if (s.portal?.hasToken && !confirm('重新產生私密連結後，原本給會計的舊連結會立刻失效。\n確定要產生新連結嗎？')) return;
    try {
      await reimburseCreateOrRotatePortal();
      toast('已建立私密連結並同步待報帳項目');
    } catch (err) {
      alert('建立連結失敗：' + (err.message || err));
    }
    return;
  }
  if (c('[data-rb-sync-now]')) {
    try {
      const res = await reimburseSyncItems(true);
      toast(`報帳清單同步完成（同步 ${res?.synced || 0} 筆）`);
    } catch (err) {
      alert('同步失敗：' + (err.message || err));
    }
    return;
  }
  if (c('[data-rb-push-toggle]')) {
    try { await reimburseTogglePush(); } catch (err) { alert('設定推播失敗：' + (err.message || err)); }
    return;
  }
  if (c('[data-rb-test-notify]')) {
    try {
      const r = await reimburseCall({ action: 'owner_test_notify' });
      const parts = [];
      parts.push(r.line?.configured ? (r.line.sent ? 'LINE：成功' : `LINE：失敗（${r.line.error || ''}）`) : 'LINE：尚未設定');
      parts.push(r.push?.configured ? `Web Push：送出 ${r.push.sent} 台${r.push.failed ? `、失敗 ${r.push.failed} 台` : ''}` : 'Web Push：尚未設定');
      alert('測試通知結果：\n' + parts.join('\n'));
    } catch (err) {
      alert('測試通知失敗：' + (err.message || err));
    }
    return;
  }
  if ((b = c('[data-rb-apply]'))) {
    const pid = b.dataset.rbApply;
    const payout = reimburseFindPayout(pid);
    if (!payout || payout.applied_at) { renderReimburseSheet(); return; }
    const acctId = document.getElementById('rbRecvAccount')?.value;
    const date = document.getElementById('rbRecvDate')?.value || payout.paid_date;
    const underMap = {};
    document.querySelectorAll('#reimburseBg [data-rb-under]').forEach(sel => { underMap[sel.dataset.rbUnder] = sel.value; });

    b.disabled = true;
    b.textContent = '入帳處理中…';
    try {
      // Confirm cloud status first to guard against another device already applying this payout.
      const fresh = await reimburseCall({ action: 'owner_status' });
      const stillPending = (fresh.pendingPayouts || []).find(p => String(p.id) === String(pid));
      if (!stillPending) {
        await reimburseRefreshStatus(true);
        toast('這筆撥款已在其他裝置確認入帳過了');
        return;
      }
      const res = reimburseApplyPayout(stillPending, { accountId: acctId, date, underMap });
      if (res.error) { alert(res.error); return; }
      setPref('reimburseAccount', acctId);
      await save();
      render();
      try { await window.MozeSync?.syncNow?.('silent'); } catch {}
      await reimburseCall({ action: 'owner_mark_applied', payoutId: pid, accountId: acctId });
      await reimburseRefreshStatus(true);
      reimburseSt().activePayoutId = '';
      renderReimburseSheet();
      const skipNote = res.skipped.length ? `（略過 ${res.skipped.length} 筆）` : '';
      toast(`已將 ${res.appliedCount} 筆報帳標記已收款（+${acctMoney(res.totalApplied, { currency: stillPending.currency || 'TWD' })} → ${res.accountName}）${skipNote}`);
    } catch (err) {
      alert('確認入帳失敗：' + (err.message || err));
    } finally {
      b.disabled = false;
      b.textContent = '確認已收款入帳';
    }
  }
});

document.addEventListener('change', async e => {
  const t = e.target;
  if (!t) return;
  if (t.id === 'rbEnabled' || t.id === 'rbTitle' || t.id === 'rbSinceDate') {
    const s = reimburseSt();
    if (!s.portal?.hasToken) {
      if (t.id === 'rbTitle') {
        s.portal = { ...s.portal, title: t.value.trim() || '報帳審核清單' };
        return;
      }
      if (t.id === 'rbSinceDate') {
        s.portal = { ...s.portal, sinceDate: t.value || '' };
        renderReimburseSettings();
        return;
      }
      if (t.id === 'rbEnabled') {
        if (!t.checked) return;
        t.disabled = true;
        try {
          await reimburseCreateOrRotatePortal();
          toast('已啟用報帳審核網頁並建立私密連結');
        } catch (err) {
          t.checked = false;
          t.disabled = false;
          alert('啟用報帳網頁失敗：' + (err.message || err));
          renderReimburseSettings();
        }
      }
      return;
    }
    try {
      const patch = {};
      if (t.id === 'rbEnabled') patch.enabled = !!t.checked;
      if (t.id === 'rbTitle') patch.title = t.value.trim() || '報帳審核清單';
      if (t.id === 'rbSinceDate') patch.sinceDate = t.value || '';
      await reimburseCall({ action: 'owner_update_portal', ...patch });
      Object.assign(s.portal, patch);
      if (t.id === 'rbSinceDate' || (t.id === 'rbEnabled' && patch.enabled)) await reimburseSyncItems(true);
      toast('已更新報帳網頁設定');
    } catch (err) {
      alert('更新設定失敗：' + (err.message || err));
      renderReimburseSettings();
    }
  }
});

// Listen for Web Push notification clicks sent from sw.js when the app is already open
if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type === 'moze-open-reimburse') openReimbursePayout(e.data.payoutId || '');
  });
}

// Background polling for incoming accountant payouts when visible & logged in
function reimburseOnSync() {
  const s = reimburseSt();
  if (!window.MozeSync?.isLoggedIn?.() || window.MozeSync?.offline?.()) {
    renderReimburseSettings();
    return;
  }
  const now = Date.now();
  if (!s.loaded || now - s.lastPollAt > 45000) {
    reimburseRefreshStatus(true).then(() => {
      if (s.portal?.hasToken && s.portal?.enabled) reimburseSyncItems(false);
    }).catch(() => {});
  } else if (s.portal?.hasToken && s.portal?.enabled) {
    reimburseSyncItems(false);
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && window.MozeSync?.isLoggedIn?.()) {
      reimburseRefreshStatus(true);
    }
  });
}
