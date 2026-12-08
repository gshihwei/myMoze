// 帳小簿 — 會計報帳審核與撥款網頁（獨立於主 App，只透過私密連結 Token 呼叫 reimburse Edge Function）.
(function () {
  'use strict';

  const LS_REVIEWER = 'moze-reimburse-reviewer-v1';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const round2 = n => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : 0);
  const todayIso = () => {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const fmtMoney = (amt, cur = 'TWD') => {
    const n = round2(amt);
    const s = n.toLocaleString('zh-TW', { maximumFractionDigits: 2 });
    return (cur || 'TWD') === 'TWD' ? `NT$${s}` : `${cur} ${s}`;
  };
  const fmtTime = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const st = {
    token: '',
    tab: 'pending',
    portal: { title: '報帳審核清單' },
    pendingItems: [],
    payouts: [],
    selected: new Set(),
    edits: new Map(), // loan_id -> { approvedAmount, reviewerNote }
    filterMonth: '',
    filterPerson: '',
    filterQuery: '',
    busy: false,
  };

  function readToken() {
    const hash = String(location.hash || '').replace(/^#/, '');
    const hp = new URLSearchParams(hash);
    if (hp.get('t')) return hp.get('t').trim();
    const sp = new URLSearchParams(location.search || '');
    if (sp.get('t')) return sp.get('t').trim();
    return '';
  }

  function endpointUrl() {
    const cfg = window.MOZE_SUPABASE_CONFIG || {};
    const base = String(cfg.url || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('尚未設定 Supabase 連線（js/sync-config.js）');
    return { url: `${base}/functions/v1/reimburse`, key: String(cfg.publishableKey || '').trim() };
  }

  async function api(action, payload = {}) {
    const { url, key } = endpointUrl();
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.apikey = key;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, token: st.token, ...payload }),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!data || typeof data !== 'object') throw new Error(`伺服器回傳格式異常（HTTP ${res.status}）`);
    if (!res.ok || data.error) throw new Error(data.error || `請求失敗（HTTP ${res.status}）`);
    return data;
  }

  function showBanner(msg, kind = 'info') {
    const el = $('rpBanner');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.className = `rp-banner ${kind}`;
    el.innerHTML = `<span>${esc(msg)}</span><button type="button" class="rp-icon-btn" data-rp-close-banner aria-label="關閉">×</button>`;
    el.hidden = false;
  }

  function showFatal(title, msg) {
    $('rpMain').hidden = true;
    $('rpPayoutBar').hidden = true;
    $('rpErrorTitle').textContent = title;
    $('rpErrorMsg').textContent = msg;
    $('rpErrorBox').hidden = false;
  }

  function itemBaseAmt(it) {
    return Number(it.outstanding) > 0 ? round2(it.outstanding) : round2(it.amount);
  }

  function getEdit(it) {
    let e = st.edits.get(it.loan_id);
    if (!e) {
      e = { approvedAmount: itemBaseAmt(it), reviewerNote: String(it.reviewer_note || '') };
      st.edits.set(it.loan_id, e);
    }
    return e;
  }

  function filteredPending() {
    const q = st.filterQuery.trim().toLowerCase();
    return st.pendingItems.filter(it => {
      if (st.filterMonth && !String(it.tx_date || '').startsWith(st.filterMonth)) return false;
      if (st.filterPerson && String(it.person || '') !== st.filterPerson) return false;
      if (q) {
        const hay = `${it.tx_date} ${it.name} ${it.merchant} ${it.person} ${it.invoice_no} ${it.note} ${it.reviewer_note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function selectedList() {
    return st.pendingItems.filter(it => st.selected.has(it.loan_id));
  }

  function renderFilterOptions() {
    const months = [...new Set(st.pendingItems.map(i => String(i.tx_date || '').slice(0, 7)).filter(Boolean))].sort().reverse();
    const persons = [...new Set(st.pendingItems.map(i => String(i.person || '').trim()).filter(Boolean))].sort();
    const ms = $('rpFilterMonth');
    const ps = $('rpFilterPerson');
    if (ms) {
      ms.innerHTML = '<option value="">全部月份</option>' + months.map(m => `<option value="${esc(m)}"${m === st.filterMonth ? ' selected' : ''}>${esc(m)}</option>`).join('');
    }
    if (ps) {
      ps.innerHTML = '<option value="">全部對象</option>' + persons.map(p => `<option value="${esc(p)}"${p === st.filterPerson ? ' selected' : ''}>${esc(p)}</option>`).join('');
    }
  }

  function sumByCurrency(items, getAmt) {
    const map = new Map();
    for (const it of items) {
      const cur = it.currency || 'TWD';
      map.set(cur, round2((map.get(cur) || 0) + round2(getAmt(it))));
    }
    return [...map.entries()];
  }

  function fmtCurrencyTotals(entries) {
    if (!entries.length) return 'NT$0';
    return entries.map(([c, v]) => fmtMoney(v, c)).join(' + ');
  }

  function renderKpisAndBar() {
    const pendingTotals = sumByCurrency(st.pendingItems, itemBaseAmt);
    const sel = selectedList();
    const selTotals = sumByCurrency(sel, it => getEdit(it).approvedAmount);
    const paidTotals = sumByCurrency(st.payouts, p => p.total_amount);

    $('rpKpis').innerHTML = `
      <div class="rp-kpi">
        <small>待審核／待撥款</small>
        <strong>${esc(fmtCurrencyTotals(pendingTotals))}</strong>
        <span>共 ${st.pendingItems.length} 筆待處理</span>
      </div>
      <div class="rp-kpi highlight">
        <small>本次勾選撥款</small>
        <strong>${esc(fmtCurrencyTotals(selTotals))}</strong>
        <span>已勾選 ${sel.length} 筆${selTotals.length > 1 ? '（不同幣別請分開撥款）' : ''}</span>
      </div>
      <div class="rp-kpi">
        <small>累計已撥款</small>
        <strong>${esc(fmtCurrencyTotals(paidTotals))}</strong>
        <span>共 ${st.payouts.length} 次撥款批次</span>
      </div>`;

    $('rpPendingBadge').textContent = String(st.pendingItems.length);
    $('rpHistoryBadge').textContent = String(st.payouts.length);
    $('rpSelCount').textContent = String(sel.length);
    $('rpSelTotal').textContent = fmtCurrencyTotals(selTotals);

    const hasInvalid = sel.some(it => !(Number(getEdit(it).approvedAmount) > 0));
    const multiCur = selTotals.length > 1;
    $('rpOpenConfirm').disabled = st.busy || !sel.length || hasInvalid || multiCur;
    $('rpPayoutBar').hidden = st.tab !== 'pending' || !st.pendingItems.length;
  }

  function renderPending() {
    const list = filteredPending();
    const box = $('rpPendingList');
    if (!st.pendingItems.length) {
      box.innerHTML = `<div class="rp-empty-card"><div class="rp-empty-ico">🎉</div><h2>目前沒有待撥款的報帳項目</h2><p>所有報帳皆已處理完畢，可切換至「已撥款紀錄」查看歷史明細。</p></div>`;
      return;
    }
    if (!list.length) {
      box.innerHTML = `<div class="rp-empty-card"><div class="rp-empty-ico">🔍</div><h2>沒有符合篩選條件的項目</h2><p>請清除搜尋或切換月份／對象篩選。</p></div>`;
      return;
    }

    box.innerHTML = list.map(it => {
      const checked = st.selected.has(it.loan_id);
      const edit = getEdit(it);
      const base = itemBaseAmt(it);
      const diff = round2(edit.approvedAmount - base);
      const atts = Array.isArray(it.attachments) ? it.attachments : [];
      return `
        <article class="rp-item${checked ? ' checked' : ''}" data-rp-item="${esc(it.loan_id)}">
          <input type="checkbox" class="rp-check no-print" data-rp-check="${esc(it.loan_id)}"${checked ? ' checked' : ''} aria-label="勾選 ${esc(it.name || it.loan_id)}">
          <div class="rp-item-main">
            <div class="rp-item-head">
              <span class="rp-item-name">${esc(it.name || '未命名報帳')}</span>
              ${it.label ? `<span class="rp-chip">${esc(it.label)}</span>` : ''}
              ${it.invoice_no ? `<span class="rp-chip">發票 ${esc(it.invoice_no)}</span>` : ''}
              ${diff !== 0 ? `<span class="rp-chip rp-chip-warn">核准金額已調整</span>` : ''}
            </div>
            <div class="rp-meta">
              <span>📅 ${esc(it.tx_date || '未填日期')}${it.tx_time ? ' ' + esc(it.tx_time) : ''}</span>
              ${it.merchant ? `<span>🏪 ${esc(it.merchant)}</span>` : ''}
              ${it.person ? `<span>👤 ${esc(it.person)}</span>` : ''}
              ${it.account_name ? `<span>💳 代墊帳戶：${esc(it.account_name)}</span>` : ''}
            </div>
            ${it.note ? `<div class="rp-note">報帳備註：${esc(it.note)}</div>` : ''}
            ${atts.length ? `<div class="rp-thumbs">${atts.map((src, idx) => `<img src="${esc(src)}" alt="收據附件 ${idx + 1}" data-rp-zoom>`).join('')}</div>` : ''}
            <div class="rp-review-row no-print">
              <input type="text" maxlength="300" data-rp-note="${esc(it.loan_id)}" value="${esc(edit.reviewerNote)}" placeholder="會計備註（例如：缺統編收據、下期再撥、核准上限說明）">
              <button type="button" class="rp-btn rp-btn-ghost rp-btn-sm" data-rp-save-note="${esc(it.loan_id)}">儲存備註</button>
            </div>
          </div>
          <div class="rp-item-right">
            <div class="rp-orig-amt">申請金額：${esc(fmtMoney(base, it.currency))}</div>
            <label class="rp-amt-field">
              <span>核准 ${esc(it.currency || 'TWD')}</span>
              <input type="number" min="0" step="any" inputmode="decimal" class="rp-amt-input" data-rp-amt="${esc(it.loan_id)}" value="${esc(edit.approvedAmount)}">
            </label>
            ${diff !== 0 ? `<span class="rp-amt-diff">${diff < 0 ? `核減 ${esc(fmtMoney(Math.abs(diff), it.currency))}` : `增加 ${esc(fmtMoney(diff, it.currency))}`}</span>` : ''}
          </div>
        </article>`;
    }).join('');
  }

  function renderHistory() {
    const box = $('rpHistoryList');
    if (!st.payouts.length) {
      box.innerHTML = `<div class="rp-empty-card"><div class="rp-empty-ico">📄</div><h2>尚無已撥款紀錄</h2><p>在「待撥款」分頁勾選核准項目並按下「確認已撥款」後，撥款紀錄會顯示在這裡。</p></div>`;
      return;
    }

    box.innerHTML = st.payouts.map((p, idx) => {
      const items = Array.isArray(p.items) ? p.items : [];
      return `
        <details class="rp-payout-card"${idx === 0 ? ' open' : ''}>
          <summary>
            <div>
              <b>${esc(p.paid_date)} 撥款（${p.item_count || items.length} 筆）</b>
              <div class="rp-meta">
                ${p.reviewer_name ? `<span>審核人：${esc(p.reviewer_name)}</span>` : ''}
                ${p.transfer_note ? `<span>備註：${esc(p.transfer_note)}</span>` : ''}
                <span>送出時間：${esc(fmtTime(p.paid_at))}</span>
              </div>
            </div>
            <div style="text-align:right">
              <div style="font-size:19px;font-weight:700;color:#15803d">${esc(fmtMoney(p.total_amount, p.currency))}</div>
              <span class="rp-chip ${p.applied_at ? 'rp-chip-ok' : ''}">${p.applied_at ? '帳小簿已收款入帳' : '已通知帳小簿待確認'}</span>
            </div>
          </summary>
          <div class="rp-payout-body">
            <div style="display:flex;justify-content:flex-end;margin-bottom:8px" class="no-print">
              <button type="button" class="rp-btn rp-btn-ghost rp-btn-sm" data-rp-csv-payout="${esc(p.id)}">匯出此批 CSV</button>
            </div>
            <table class="rp-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>項目／店名</th>
                  <th>對象</th>
                  <th>發票／備註</th>
                  <th class="num">申請金額</th>
                  <th class="num">核准金額</th>
                </tr>
              </thead>
              <tbody>
                ${items.map(it => `
                  <tr>
                    <td style="white-space:nowrap">${esc(it.tx_date || '')}</td>
                    <td>
                      <b>${esc(it.name || '')}</b>
                      ${it.merchant ? `<div style="color:#64748b;font-size:12px">${esc(it.merchant)}</div>` : ''}
                      ${Array.isArray(it.attachments) && it.attachments.length ? `<div class="rp-thumbs">${it.attachments.map(src => `<img src="${esc(src)}" alt="憑證" data-rp-zoom>`).join('')}</div>` : ''}
                    </td>
                    <td>${esc(it.person || '')}</td>
                    <td>
                      ${it.invoice_no ? `<div>發票：${esc(it.invoice_no)}</div>` : ''}
                      ${it.note ? `<div>${esc(it.note)}</div>` : ''}
                      ${it.reviewer_note ? `<div style="color:#b45309">會計：${esc(it.reviewer_note)}</div>` : ''}
                    </td>
                    <td class="num">${esc(fmtMoney(it.amount, it.currency))}</td>
                    <td class="num"><b>${esc(fmtMoney(it.approved_amount ?? it.amount, it.currency))}</b></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </details>`;
    }).join('');
  }

  function renderAll() {
    $('rpTitle').textContent = st.portal.title || '報帳審核清單';
    document.title = `${st.portal.title || '報帳審核清單'} · 帳小簿`;
    document.querySelectorAll('[data-rp-tab]').forEach(b => b.classList.toggle('active', b.dataset.rpTab === st.tab));
    $('rpPendingPane').hidden = st.tab !== 'pending';
    $('rpHistoryPane').hidden = st.tab !== 'history';
    renderFilterOptions();
    renderPending();
    renderHistory();
    renderKpisAndBar();
  }

  function csvCell(v) {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function downloadCsv(filename, rows) {
    const header = ['狀態', '撥款日期', '消費日期', '消費時間', '品項', '店名', '對象', '幣別', '申請金額', '核准金額', '發票號碼', '報帳備註', '會計備註', '帳小簿ID'];
    const lines = [header, ...rows].map(r => r.map(csvCell).join(','));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function exportCurrentCsv() {
    if (st.tab === 'pending') {
      const rows = filteredPending().map(it => [
        '待撥款', '', it.tx_date, it.tx_time, it.name, it.merchant, it.person, it.currency,
        itemBaseAmt(it), getEdit(it).approvedAmount, it.invoice_no, it.note, getEdit(it).reviewerNote, it.loan_id,
      ]);
      downloadCsv(`待撥款報帳_${todayIso()}.csv`, rows);
    } else {
      const rows = [];
      for (const p of st.payouts) {
        for (const it of (p.items || [])) {
          rows.push([
            '已撥款', p.paid_date, it.tx_date, it.tx_time, it.name, it.merchant, it.person, it.currency,
            it.amount, it.approved_amount ?? it.amount, it.invoice_no, it.note, it.reviewer_note, it.loan_id,
          ]);
        }
      }
      downloadCsv(`已撥款報帳紀錄_${todayIso()}.csv`, rows);
    }
  }

  function openConfirmModal() {
    const sel = selectedList();
    if (!sel.length) return;
    const paidDate = $('rpPaidDate').value || todayIso();
    const reviewerName = $('rpReviewerName').value.trim();
    const transferNote = $('rpTransferNote').value.trim();
    const cur = sel[0].currency || 'TWD';
    const total = round2(sel.reduce((s, it) => s + round2(getEdit(it).approvedAmount), 0));

    $('rpConfirmBody').innerHTML = `
      <p style="margin-top:0">確認撥款後，系統將立即鎖定以下項目為「已撥款」，並透過 <b>LINE</b> 與 <b>推播通知</b> 通知帳小簿進行收款入帳：</p>
      <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:12px;padding:12px 14px;margin-bottom:14px">
        <div style="font-size:13px;color:#166534">撥款日期：<b>${esc(paidDate)}</b>　筆數：<b>${sel.length} 筆</b></div>
        <div style="font-size:24px;font-weight:700;color:#15803d;margin-top:4px">${esc(fmtMoney(total, cur))}</div>
        ${reviewerName ? `<div style="font-size:13px;color:#334155;margin-top:4px">審核人：${esc(reviewerName)}</div>` : ''}
        ${transferNote ? `<div style="font-size:13px;color:#334155;margin-top:2px">匯款備註：${esc(transferNote)}</div>` : ''}
      </div>
      <table class="rp-table">
        <thead><tr><th>日期</th><th>項目</th><th class="num">核准金額</th></tr></thead>
        <tbody>
          ${sel.map(it => {
            const e = getEdit(it);
            return `<tr><td>${esc(it.tx_date || '')}</td><td><b>${esc(it.name || '')}</b>${e.reviewerNote ? `<div style="font-size:12px;color:#b45309">${esc(e.reviewerNote)}</div>` : ''}</td><td class="num"><b>${esc(fmtMoney(e.approvedAmount, it.currency))}</b></td></tr>`;
          }).join('')}
        </tbody>
      </table>`;
    $('rpConfirmBg').hidden = false;
  }

  async function submitPayout() {
    if (st.busy) return;
    const sel = selectedList();
    if (!sel.length) return;
    const paidDate = $('rpPaidDate').value || todayIso();
    const reviewerName = $('rpReviewerName').value.trim();
    const transferNote = $('rpTransferNote').value.trim();
    try { localStorage.setItem(LS_REVIEWER, reviewerName); } catch {}

    st.busy = true;
    const btn = $('rpConfirmSubmit');
    btn.disabled = true;
    btn.textContent = '撥款與通知送出中…';
    try {
      const payload = {
        paidDate,
        reviewerName,
        transferNote,
        items: sel.map(it => {
          const e = getEdit(it);
          return { loanId: it.loan_id, approvedAmount: round2(e.approvedAmount), reviewerNote: e.reviewerNote };
        }),
      };
      const res = await api('portal_payout', payload);
      $('rpConfirmBg').hidden = true;
      st.selected.clear();
      $('rpTransferNote').value = '';
      const nInfo = [];
      if (res.notify?.line?.sent) nInfo.push('LINE');
      if (res.notify?.push?.sent > 0) nInfo.push(`推播 ${res.notify.push.sent} 台裝置`);
      showBanner(`已完成撥款（${res.payout.item_count} 筆，共 ${fmtMoney(res.payout.total_amount, res.payout.currency)}）！${nInfo.length ? `已通知帳小簿（${nInfo.join('、')}）。` : '已寫入帳小簿通知中心。'}`, 'ok');
      await loadData(false);
    } catch (err) {
      alert('撥款失敗：' + (err.message || err));
    } finally {
      st.busy = false;
      btn.disabled = false;
      btn.textContent = '確定已撥款並通知';
      renderKpisAndBar();
    }
  }

  async function loadData(clearBanner = true) {
    if (clearBanner) showBanner('');
    try {
      const data = await api('portal_list');
      st.portal = data.portal || { title: '報帳審核清單' };
      st.pendingItems = Array.isArray(data.pendingItems) ? data.pendingItems : [];
      st.payouts = Array.isArray(data.payouts) ? data.payouts : [];
      const liveIds = new Set(st.pendingItems.map(i => i.loan_id));
      for (const id of [...st.selected]) if (!liveIds.has(id)) st.selected.delete(id);
      for (const id of [...st.edits.keys()]) if (!liveIds.has(id)) st.edits.delete(id);
      $('rpErrorBox').hidden = true;
      $('rpMain').hidden = false;
      renderAll();
    } catch (err) {
      showFatal('無法載入報帳清單', err.message || String(err));
    }
  }

  function bindEvents() {
    $('rpRefresh').onclick = () => loadData(true);
    $('rpPrint').onclick = () => window.print();
    $('rpExportCsv').onclick = exportCurrentCsv;
    $('rpSelectAll').onclick = () => { filteredPending().forEach(it => st.selected.add(it.loan_id)); renderPending(); renderKpisAndBar(); };
    $('rpSelectNone').onclick = () => { filteredPending().forEach(it => st.selected.delete(it.loan_id)); renderPending(); renderKpisAndBar(); };
    $('rpFilterMonth').onchange = e => { st.filterMonth = e.target.value; renderPending(); };
    $('rpFilterPerson').onchange = e => { st.filterPerson = e.target.value; renderPending(); };
    $('rpFilterQuery').oninput = e => { st.filterQuery = e.target.value; renderPending(); };
    $('rpOpenConfirm').onclick = openConfirmModal;
    $('rpConfirmClose').onclick = () => { $('rpConfirmBg').hidden = true; };
    $('rpConfirmCancel').onclick = () => { $('rpConfirmBg').hidden = true; };
    $('rpConfirmSubmit').onclick = submitPayout;
    $('rpLightbox').onclick = () => { $('rpLightbox').hidden = true; };

    document.addEventListener('click', async e => {
      const c = sel => e.target.closest?.(sel);
      if (c('[data-rp-close-banner]')) { showBanner(''); return; }
      const tab = c('[data-rp-tab]');
      if (tab) { st.tab = tab.dataset.rpTab; renderAll(); return; }
      const zoom = c('[data-rp-zoom]');
      if (zoom) { $('rpLightboxImg').src = zoom.src; $('rpLightbox').hidden = false; return; }
      const saveNote = c('[data-rp-save-note]');
      if (saveNote) {
        const id = saveNote.dataset.rpSaveNote;
        const it = st.pendingItems.find(x => x.loan_id === id);
        if (!it) return;
        const note = getEdit(it).reviewerNote;
        saveNote.disabled = true;
        saveNote.textContent = '儲存中…';
        try {
          await api('portal_note', { loanId: id, reviewerNote: note });
          it.reviewer_note = note;
          showBanner(`已儲存「${it.name || id}」的會計備註`, 'info');
        } catch (err) {
          alert('儲存備註失敗：' + (err.message || err));
        } finally {
          saveNote.disabled = false;
          saveNote.textContent = '儲存備註';
        }
        return;
      }
      const csvP = c('[data-rp-csv-payout]');
      if (csvP) {
        const p = st.payouts.find(x => String(x.id) === String(csvP.dataset.rpCsvPayout));
        if (!p) return;
        const rows = (p.items || []).map(it => [
          '已撥款', p.paid_date, it.tx_date, it.tx_time, it.name, it.merchant, it.person, it.currency,
          it.amount, it.approved_amount ?? it.amount, it.invoice_no, it.note, it.reviewer_note, it.loan_id,
        ]);
        downloadCsv(`撥款明細_${p.paid_date}.csv`, rows);
      }
    });

    document.addEventListener('change', e => {
      const cb = e.target.closest?.('[data-rp-check]');
      if (cb) {
        const id = cb.dataset.rpCheck;
        if (cb.checked) st.selected.add(id); else st.selected.delete(id);
        cb.closest('.rp-item')?.classList.toggle('checked', cb.checked);
        renderKpisAndBar();
      }
    });

    document.addEventListener('input', e => {
      const amt = e.target.closest?.('[data-rp-amt]');
      if (amt) {
        const id = amt.dataset.rpAmt;
        const it = st.pendingItems.find(x => x.loan_id === id);
        if (it) {
          getEdit(it).approvedAmount = round2(Number(amt.value || 0));
          renderKpisAndBar();
        }
        return;
      }
      const note = e.target.closest?.('[data-rp-note]');
      if (note) {
        const id = note.dataset.rpNote;
        const it = st.pendingItems.find(x => x.loan_id === id);
        if (it) getEdit(it).reviewerNote = note.value;
      }
    });
  }

  function init() {
    $('rpPaidDate').value = todayIso();
    try { $('rpReviewerName').value = localStorage.getItem(LS_REVIEWER) || ''; } catch {}
    bindEvents();
    st.token = readToken();
    if (!st.token) {
      showFatal('缺少私密連結金鑰', '請使用報帳人從帳小簿複製的完整網址（結尾包含 #t=...）開啟本頁面。');
      return;
    }
    loadData(true);
  }

  init();
})();
