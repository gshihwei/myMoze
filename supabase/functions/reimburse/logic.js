// 帳小簿 — 報帳網頁共用純函式（CORS、Token 雜湊、資料驗證、撥款計算、LINE Messaging API 訊息格式）.
// Plain ES module (no Deno / Node specifics) so the Edge Function and Node unit tests share it.

const enc = s => new TextEncoder().encode(String(s ?? ''));

export function b64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function allowOrigin(origin, extra = '') {
  if (!origin) return '';
  const list = ['https://gshihwei.github.io', ...String(extra || '').split(',').map(s => s.trim()).filter(Boolean)];
  if (list.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return '';
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', enc(text));
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

export function generateToken(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

export function cleanText(v, max = 200) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, max);
}

export function cleanDate(v) {
  const s = String(v ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

export function cleanTime(v) {
  const s = String(v ?? '').trim();
  return /^\d{2}:\d{2}(:\d{2})?$/.test(s) ? s : '';
}

export function cleanCurrency(v) {
  const s = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(s) ? s : 'TWD';
}

export function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

export function validAttachmentUrl(s) {
  return typeof s === 'string' && s.length <= 160000 && /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
}

export function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const loanId = cleanText(raw.loanId ?? raw.loan_id, 120);
  if (!loanId) return null;
  const amount = round2(Math.abs(Number(raw.amount || 0)));
  const outstanding = round2(Math.max(0, Number(raw.outstanding ?? amount)));
  if (!(amount > 0)) return null;
  const attachments = (Array.isArray(raw.attachments) ? raw.attachments : []).filter(validAttachmentUrl).slice(0, 3);
  return {
    loan_id: loanId,
    tx_date: cleanDate(raw.txDate ?? raw.tx_date ?? raw.date),
    tx_time: cleanTime(raw.txTime ?? raw.tx_time ?? raw.time),
    name: cleanText(raw.name, 160),
    merchant: cleanText(raw.merchant, 120),
    person: cleanText(raw.person, 80),
    amount,
    outstanding,
    currency: cleanCurrency(raw.currency),
    account_name: cleanText(raw.accountName ?? raw.account_name ?? raw.account, 80),
    label: cleanText(raw.label || '報帳', 40) || '報帳',
    invoice_no: cleanText(raw.invoiceNo ?? raw.invoice_no, 20).toUpperCase(),
    note: cleanText(raw.note, 500),
    attachments,
  };
}

export function validatePayoutInput(body, pendingMap) {
  const paidDate = cleanDate(body?.paidDate);
  if (!paidDate) return { error: '請選擇有效的撥款日期（YYYY-MM-DD）' };
  const rawItems = Array.isArray(body?.items) ? body.items : [];
  if (!rawItems.length) return { error: '請至少勾選一筆要撥款的項目' };
  if (rawItems.length > 500) return { error: '單次撥款項目過多（上限 500 筆）' };

  const seen = new Set();
  const approved = [];
  const currencies = new Set();
  let total = 0;

  for (const entry of rawItems) {
    const loanId = cleanText(entry?.loanId ?? entry?.loan_id, 120);
    if (!loanId || seen.has(loanId)) continue;
    seen.add(loanId);
    const existing = pendingMap.get(loanId);
    if (!existing) return { error: `項目「${loanId}」不存在或已撥款，請重新整理頁面後再試` };
    const defaultAmt = Number(existing.outstanding) > 0 ? Number(existing.outstanding) : Number(existing.amount);
    const amt = entry?.approvedAmount === undefined || entry?.approvedAmount === null || entry?.approvedAmount === ''
      ? round2(defaultAmt)
      : round2(Number(entry.approvedAmount));
    if (!(amt > 0)) return { error: `「${existing.name || loanId}」的核准金額必須大於 0` };
    if (amt > Math.max(Number(existing.amount), defaultAmt) * 2 + 100000) {
      return { error: `「${existing.name || loanId}」的核准金額異常，請確認後再送出` };
    }
    const cur = cleanCurrency(existing.currency);
    currencies.add(cur);
    total = round2(total + amt);
    approved.push({
      loan_id: loanId,
      approved_amount: amt,
      reviewer_note: cleanText(entry?.reviewerNote ?? entry?.reviewer_note, 300),
      item: existing,
    });
  }

  if (!approved.length) return { error: '請至少勾選一筆要撥款的項目' };
  if (currencies.size > 1) return { error: '單次撥款請選擇相同幣別的項目，不同幣別請分開撥款' };

  return {
    paidDate,
    currency: [...currencies][0] || 'TWD',
    totalAmount: total,
    reviewerName: cleanText(body?.reviewerName, 60),
    transferNote: cleanText(body?.transferNote, 200),
    approved,
  };
}

export function formatMoney(amount, currency = 'TWD') {
  const n = round2(amount);
  const formatted = n.toLocaleString('zh-TW', { maximumFractionDigits: 2 });
  return currency === 'TWD' ? `NT$${formatted}` : `${currency} ${formatted}`;
}

export function buildAppDeepLink(appUrl, payoutId) {
  const base = String(appUrl || 'https://gshihwei.github.io/myMoze/').trim().replace(/\/+$/, '');
  const url = base.endsWith('.html') ? base : `${base}/index.html`;
  return `${url}?reimburse=${encodeURIComponent(String(payoutId || ''))}`;
}

export function buildLinePayoutMessage(payout, items, appUrl) {
  const totalText = formatMoney(payout.total_amount, payout.currency);
  const count = items.length;
  const link = buildAppDeepLink(appUrl, payout.id);
  const altText = `報帳已撥款：${count} 筆，共 ${totalText}（${payout.paid_date}），請至帳小簿確認收款。`;

  const previewRows = items.slice(0, 6).map(it => ({
    type: 'box',
    layout: 'horizontal',
    spacing: 'sm',
    contents: [
      {
        type: 'text',
        text: `${it.tx_date ? it.tx_date.slice(5) + ' ' : ''}${it.name || it.merchant || '報帳項目'}`.slice(0, 36),
        size: 'sm',
        color: '#334155',
        flex: 3,
        wrap: true,
      },
      {
        type: 'text',
        text: formatMoney(it.approved_amount ?? it.amount, it.currency || payout.currency),
        size: 'sm',
        color: '#0f172a',
        weight: 'bold',
        align: 'end',
        flex: 2,
      },
    ],
  }));

  if (items.length > 6) {
    previewRows.push({
      type: 'text',
      text: `…以及其他 ${items.length - 6} 筆項目`,
      size: 'xs',
      color: '#64748b',
      margin: 'sm',
    });
  }

  const metaLines = [`撥款日期：${payout.paid_date}`];
  if (payout.reviewer_name) metaLines.push(`審核人：${payout.reviewer_name}`);
  if (payout.transfer_note) metaLines.push(`備註：${payout.transfer_note}`);

  return {
    type: 'flex',
    altText,
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#166534',
        paddingAll: '16px',
        contents: [
          { type: 'text', text: '帳小簿 · 報帳已撥款', color: '#bbf7d0', size: 'xs', weight: 'bold' },
          { type: 'text', text: totalText, color: '#ffffff', size: 'xxl', weight: 'bold', margin: 'xs' },
          { type: 'text', text: `共核准 ${count} 筆報帳項目`, color: '#dcfce7', size: 'sm', margin: 'xs' },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '16px',
        contents: [
          { type: 'text', text: metaLines.join('\n'), size: 'xs', color: '#475569', wrap: true },
          { type: 'separator', margin: 'md' },
          ...previewRows,
        ],
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '12px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#2563eb',
            action: {
              type: 'uri',
              label: '前往帳小簿確認收款',
              uri: link,
            },
          },
        ],
      },
    },
  };
}
