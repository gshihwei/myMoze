// 帳小簿 Edge Function「reimburse」— 報帳審核網頁後端、撥款紀錄、LINE Messaging API 與 Web Push 通知。
// Deploy: supabase functions deploy reimburse --no-verify-jwt
// 安全設計：
// - owner_* 指令必須攜帶有效的 Supabase Auth JWT（由本函式向 /auth/v1/user 驗證）。
// - portal_* 指令（會計端）必須攜帶有效的 256-bit 私密連結 token（以 SHA-256 比對資料庫，且僅能存取該使用者的報帳表）。
// - 完全不讀取或寫入 public.moze_records，私人帳本完全隔離。

import {
  allowOrigin,
  buildAppDeepLink,
  buildLinePayoutMessage,
  cleanDate,
  cleanText,
  formatMoney,
  generateToken,
  sanitizeItem,
  sha256Hex,
  validatePayoutInput,
} from './logic.js';
import { sendWebPush } from './webpush.js';

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const VAPID_PUBLIC_KEY = (Deno.env.get('VAPID_PUBLIC_KEY') || '').trim();
const VAPID_PRIVATE_KEY = (Deno.env.get('VAPID_PRIVATE_KEY') || '').trim();
const VAPID_SUBJECT = (Deno.env.get('VAPID_SUBJECT') || 'mailto:moze-pwa@users.noreply.github.com').trim();
const LINE_TOKEN = (Deno.env.get('LINE_CHANNEL_ACCESS_TOKEN') || '').trim();
const LINE_USER_ID = (Deno.env.get('LINE_USER_ID') || '').trim();
const APP_URL = (Deno.env.get('APP_URL') || 'https://gshihwei.github.io/myMoze/').trim();

async function rest(path, { method = 'GET', body, prefer } = {}) {
  const headers: Record<string, string> = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && typeof data === 'object' && 'message' in data) ? String((data as Record<string, unknown>).message) : `REST HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function verifyOwner(req: Request): Promise<{ id: string; email?: string }> {
  const auth = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) throw Object.assign(new Error('請先登入帳小簿雲端帳號'), { httpStatus: 401 });
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${m[1]}` },
  });
  if (!res.ok) throw Object.assign(new Error('登入驗證已過期，請重新登入'), { httpStatus: 401 });
  const user = await res.json();
  if (!user?.id) throw Object.assign(new Error('無法識別登入使用者'), { httpStatus: 401 });
  return user;
}

async function verifyPortalToken(token: unknown) {
  const raw = String(token || '').trim();
  if (raw.length < 24 || raw.length > 128) throw Object.assign(new Error('私密連結無效或格式錯誤'), { httpStatus: 403 });
  const hash = await sha256Hex(raw);
  const rows = await rest(`reimbursement_portals?token_hash=eq.${encodeURIComponent(hash)}&limit=1`) as Array<Record<string, unknown>>;
  const portal = rows?.[0];
  if (!portal) throw Object.assign(new Error('此報帳連結無效或已重設，請向報帳人索取新連結'), { httpStatus: 403 });
  if (!portal.enabled) throw Object.assign(new Error('報帳網頁目前已暫停開放'), { httpStatus: 403 });
  return portal;
}

async function sendLinePush(messages: unknown[]) {
  if (!LINE_TOKEN || !LINE_USER_ID) return { configured: false, sent: false };
  try {
    const res = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${LINE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to: LINE_USER_ID, messages }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { configured: true, sent: false, error: `LINE HTTP ${res.status}: ${errText.slice(0, 120)}` };
    }
    return { configured: true, sent: true };
  } catch (e) {
    return { configured: true, sent: false, error: String((e as Error)?.message || e) };
  }
}

async function sendAllWebPushes(userId: string, payloadObj: Record<string, unknown>) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return { configured: false, sent: 0, failed: 0 };
  const subs = await rest(`push_subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=id,endpoint,p256dh,auth`) as Array<Record<string, string>>;
  let sent = 0, failed = 0;
  for (const s of subs || []) {
    try {
      const r = await sendWebPush(s, payloadObj, {
        publicKey: VAPID_PUBLIC_KEY,
        privateKey: VAPID_PRIVATE_KEY,
        subject: VAPID_SUBJECT,
      });
      if (r.ok) sent++;
      else {
        failed++;
        if (r.gone) {
          await rest(`push_subscriptions?id=eq.${encodeURIComponent(s.id)}`, { method: 'DELETE' }).catch(() => {});
        }
      }
    } catch {
      failed++;
    }
  }
  return { configured: true, sent, failed };
}

async function loadPayoutsWithItems(userId: string, limit = 40) {
  const payouts = await rest(`reimbursement_payouts?user_id=eq.${encodeURIComponent(userId)}&order=paid_at.desc&limit=${limit}`) as Array<Record<string, unknown>>;
  if (!payouts?.length) return [];
  const ids = payouts.map(p => String(p.id));
  const inList = ids.map(i => `"${i.replace(/"/g, '')}"`).join(',');
  const items = await rest(
    `reimbursement_items?user_id=eq.${encodeURIComponent(userId)}&payout_id=in.(${encodeURIComponent(inList)})&order=tx_date.asc,tx_time.asc`
  ) as Array<Record<string, unknown>>;
  const byPayout = new Map<string, Array<Record<string, unknown>>>();
  for (const it of items || []) {
    const k = String(it.payout_id || '');
    if (!byPayout.has(k)) byPayout.set(k, []);
    byPayout.get(k)!.push(it);
  }
  return payouts.map(p => ({ ...p, items: byPayout.get(String(p.id)) || [] }));
}

async function handleOwner(action: string, body: Record<string, unknown>, req: Request) {
  const user = await verifyOwner(req);
  const uid = user.id;

  if (action === 'owner_status') {
    const [portals, payouts, items, subs] = await Promise.all([
      rest(`reimbursement_portals?user_id=eq.${encodeURIComponent(uid)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
      loadPayoutsWithItems(uid, 30),
      rest(`reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&select=loan_id,status,outstanding,currency,reviewer_note`) as Promise<Array<Record<string, unknown>>>,
      rest(`push_subscriptions?user_id=eq.${encodeURIComponent(uid)}&select=id,endpoint,updated_at`) as Promise<Array<Record<string, unknown>>>,
    ]);
    const portal = portals?.[0] || null;
    const pendingItems = (items || []).filter(i => i.status === 'pending');
    const pendingPayouts = payouts.filter(p => !p.applied_at);
    const appliedPayouts = payouts.filter(p => !!p.applied_at);
    return {
      ok: true,
      portal: portal ? {
        enabled: !!portal.enabled,
        hasToken: true,
        title: String(portal.title || '報帳審核清單'),
        sinceDate: String(portal.since_date || ''),
        updatedAt: portal.updated_at,
      } : { enabled: false, hasToken: false, title: '報帳審核清單', sinceDate: '', updatedAt: null },
      pendingItemCount: pendingItems.length,
      notedItems: pendingItems.filter(i => String(i.reviewer_note || '').trim()),
      pendingPayouts,
      appliedPayouts,
      notifyConfig: {
        vapidPublicKey: VAPID_PUBLIC_KEY || '',
        webPushReady: Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
        pushSubscriptionCount: (subs || []).length,
        lineReady: Boolean(LINE_TOKEN && LINE_USER_ID),
      },
    };
  }

  if (action === 'owner_rotate_token') {
    const token = generateToken(32);
    const hash = await sha256Hex(token);
    const title = cleanText(body.title || '報帳審核清單', 80) || '報帳審核清單';
    const sinceDate = cleanDate(body.sinceDate);
    const enabled = body.enabled !== false;
    const now = new Date().toISOString();
    const existing = await rest(`reimbursement_portals?user_id=eq.${encodeURIComponent(uid)}&limit=1`) as Array<Record<string, unknown>>;
    if (existing?.length) {
      await rest(`reimbursement_portals?user_id=eq.${encodeURIComponent(uid)}`, {
        method: 'PATCH',
        body: { token_hash: hash, enabled, title, since_date: sinceDate, updated_at: now },
      });
    } else {
      await rest('reimbursement_portals', {
        method: 'POST',
        body: { user_id: uid, token_hash: hash, enabled, title, since_date: sinceDate, created_at: now, updated_at: now },
      });
    }
    return { ok: true, token, enabled, title, sinceDate };
  }

  if (action === 'owner_update_portal') {
    const existing = await rest(`reimbursement_portals?user_id=eq.${encodeURIComponent(uid)}&limit=1`) as Array<Record<string, unknown>>;
    if (!existing?.length) return { error: '請先產生報帳私密連結' };
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (body.title !== undefined) patch.title = cleanText(body.title, 80) || '報帳審核清單';
    if (body.sinceDate !== undefined) patch.since_date = cleanDate(body.sinceDate);
    await rest(`reimbursement_portals?user_id=eq.${encodeURIComponent(uid)}`, { method: 'PATCH', body: patch });
    return { ok: true };
  }

  if (action === 'owner_sync_items') {
    const rawList = Array.isArray(body.items) ? body.items : [];
    const activeIds = new Set<string>();
    const cleanRows = [];
    for (const raw of rawList) {
      const c = sanitizeItem(raw);
      if (!c) continue;
      if (activeIds.has(c.loan_id)) continue;
      activeIds.add(c.loan_id);
      cleanRows.push(c);
    }

    // Fetch existing rows so we NEVER overwrite items already marked 'paid' by accountant!
    const existing = await rest(
      `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&select=loan_id,status,payout_id`
    ) as Array<Record<string, unknown>>;
    const existingMap = new Map((existing || []).map(r => [String(r.loan_id), r]));
    const now = new Date().toISOString();

    const toUpsert = [];
    for (const c of cleanRows) {
      const prev = existingMap.get(c.loan_id);
      if (prev && prev.status === 'paid') continue; // accountant already disbursed; keep locked
      toUpsert.push({
        user_id: uid,
        ...c,
        status: 'pending',
        synced_at: now,
        updated_at: now,
      });
    }

    if (toUpsert.length) {
      // Chunk upserts to keep payload sizes comfortable when attachments exist
      for (let i = 0; i < toUpsert.length; i += 25) {
        await rest('reimbursement_items?on_conflict=user_id,loan_id', {
          method: 'POST',
          prefer: 'resolution=merge-duplicates',
          body: toUpsert.slice(i, i + 25),
        });
      }
    }

    // Any previously 'pending' row no longer in active unpaid list → mark as settled_manually
    const staleIds = (existing || [])
      .filter(r => r.status === 'pending' && !activeIds.has(String(r.loan_id)))
      .map(r => String(r.loan_id));
    if (staleIds.length) {
      const settledIds = new Set(Array.isArray(body.settledLoanIds) ? body.settledLoanIds.map(String) : []);
      const settled = staleIds.filter(i => settledIds.has(i));
      const deleted = staleIds.filter(i => !settledIds.has(i));
      for (const [list, st] of [[settled, 'settled_manually'], [deleted, 'deleted']] as const) {
        for (let i = 0; i < list.length; i += 50) {
          const chunk = list.slice(i, i + 50).map(x => `"${x.replace(/"/g, '')}"`).join(',');
          await rest(
            `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&status=eq.pending&loan_id=in.(${encodeURIComponent(chunk)})`,
            { method: 'PATCH', body: { status: st, updated_at: now } }
          );
        }
      }
    }

    return { ok: true, synced: toUpsert.length, archived: staleIds.length };
  }

  if (action === 'owner_mark_applied') {
    const payoutId = cleanText(body.payoutId, 80);
    if (!payoutId) return { error: '缺少撥款單編號' };
    const accountId = cleanText(body.accountId, 120);
    const rows = await rest(
      `reimbursement_payouts?id=eq.${encodeURIComponent(payoutId)}&user_id=eq.${encodeURIComponent(uid)}&limit=1`
    ) as Array<Record<string, unknown>>;
    const payout = rows?.[0];
    if (!payout) return { error: '找不到這筆撥款單' };
    if (payout.applied_at) return { ok: true, alreadyApplied: true, payout };
    const now = new Date().toISOString();
    await rest(
      `reimbursement_payouts?id=eq.${encodeURIComponent(payoutId)}&user_id=eq.${encodeURIComponent(uid)}&applied_at=is.null`,
      { method: 'PATCH', body: { applied_at: now, applied_account_id: accountId } }
    );
    return { ok: true, alreadyApplied: false, appliedAt: now };
  }

  if (action === 'owner_save_push') {
    const endpoint = String(body.endpoint || '').trim();
    if (!/^https:\/\//.test(endpoint) || endpoint.length > 2000) return { error: '無效的推播端點' };
    if (body.remove) {
      await rest(`push_subscriptions?user_id=eq.${encodeURIComponent(uid)}&endpoint=eq.${encodeURIComponent(endpoint)}`, { method: 'DELETE' });
      return { ok: true, removed: true };
    }
    const p256dh = cleanText(body.p256dh, 200);
    const auth = cleanText(body.auth, 100);
    if (!p256dh || !auth) return { error: '缺少推播加密金鑰' };
    const now = new Date().toISOString();
    await rest('push_subscriptions?on_conflict=user_id,endpoint', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates',
      body: [{
        user_id: uid,
        endpoint,
        p256dh,
        auth,
        user_agent: cleanText(body.userAgent, 200),
        updated_at: now,
      }],
    });
    return { ok: true };
  }

  if (action === 'owner_test_notify') {
    const pushRes = await sendAllWebPushes(uid, {
      title: '帳小簿 · 推播測試成功',
      body: '會計按下已撥款時，你會在這台裝置收到像這樣的即時通知。',
      url: buildAppDeepLink(APP_URL, 'test'),
      tag: 'moze-reimburse-test',
    });
    const lineRes = await sendLinePush([{
      type: 'text',
      text: '【帳小簿測試通知】LINE Messaging API 連線正常！會計完成報帳撥款時會即時通知你。',
    }]);
    return { ok: true, push: pushRes, line: lineRes };
  }

  return { error: `不支援的操作：${action}` };
}

async function handlePortal(action: string, body: Record<string, unknown>) {
  const portal = await verifyPortalToken(body.token);
  const uid = String(portal.user_id);

  if (action === 'portal_list') {
    const [pendingItems, payouts] = await Promise.all([
      rest(
        `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&status=eq.pending&order=tx_date.asc,tx_time.asc`
      ) as Promise<Array<Record<string, unknown>>>,
      loadPayoutsWithItems(uid, 50),
    ]);
    return {
      ok: true,
      portal: {
        title: String(portal.title || '報帳審核清單'),
        updatedAt: portal.updated_at,
      },
      pendingItems: pendingItems || [],
      payouts,
    };
  }

  if (action === 'portal_note') {
    const loanId = cleanText(body.loanId, 120);
    if (!loanId) return { error: '缺少項目編號' };
    const reviewerNote = cleanText(body.reviewerNote, 300);
    await rest(
      `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&loan_id=eq.${encodeURIComponent(loanId)}&status=eq.pending`,
      { method: 'PATCH', body: { reviewer_note: reviewerNote, updated_at: new Date().toISOString() } }
    );
    return { ok: true };
  }

  if (action === 'portal_payout') {
    const pendingRows = await rest(
      `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&status=eq.pending`
    ) as Array<Record<string, unknown>>;
    const pendingMap = new Map((pendingRows || []).map(r => [String(r.loan_id), r]));

    const validated = validatePayoutInput(body, pendingMap);
    if ('error' in validated) return { error: validated.error };

    const now = new Date().toISOString();
    const createdPayouts = await rest('reimbursement_payouts', {
      method: 'POST',
      prefer: 'return=representation',
      body: [{
        user_id: uid,
        paid_date: validated.paidDate,
        total_amount: validated.totalAmount,
        currency: validated.currency,
        item_count: validated.approved.length,
        reviewer_name: validated.reviewerName,
        transfer_note: validated.transferNote,
        paid_at: now,
      }],
    }) as Array<Record<string, unknown>>;
    const payout = createdPayouts?.[0];
    if (!payout?.id) throw new Error('建立撥款紀錄失敗');

    const updatedItems: Array<Record<string, unknown>> = [];
    for (const entry of validated.approved) {
      const patched = await rest(
        `reimbursement_items?user_id=eq.${encodeURIComponent(uid)}&loan_id=eq.${encodeURIComponent(entry.loan_id)}&status=eq.pending`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: {
            status: 'paid',
            approved_amount: entry.approved_amount,
            reviewer_note: entry.reviewer_note,
            payout_id: payout.id,
            paid_at: now,
            updated_at: now,
          },
        }
      ) as Array<Record<string, unknown>>;
      if (patched?.[0]) updatedItems.push(patched[0]);
    }

    if (!updatedItems.length) {
      // Concurrent double-submit guard: remove empty payout row
      await rest(`reimbursement_payouts?id=eq.${encodeURIComponent(String(payout.id))}`, { method: 'DELETE' }).catch(() => {});
      return { error: '勾選的項目已被其他操作撥款，請重新整理頁面確認' };
    }

    // Recompute exact total if concurrent race skipped any row
    const exactTotal = Math.round(updatedItems.reduce((s, x) => s + Number(x.approved_amount || 0), 0) * 100) / 100;
    if (updatedItems.length !== validated.approved.length) {
      await rest(`reimbursement_payouts?id=eq.${encodeURIComponent(String(payout.id))}`, {
        method: 'PATCH',
        body: { item_count: updatedItems.length, total_amount: exactTotal },
      });
      payout.item_count = updatedItems.length;
      payout.total_amount = exactTotal;
    }

    // Dispatch notifications in parallel (never block payout success if notification fails)
    const totalLabel = formatMoney(payout.total_amount, String(payout.currency || 'TWD'));
    const pushPayload = {
      title: `報帳已撥款 ${totalLabel}`,
      body: `會計核准 ${updatedItems.length} 筆（${payout.paid_date}）${payout.transfer_note ? `・${payout.transfer_note}` : ''}，點此在帳小簿確認收款`,
      url: buildAppDeepLink(APP_URL, payout.id),
      payoutId: String(payout.id),
      tag: `moze-reimburse-${payout.id}`,
    };
    const lineMsg = buildLinePayoutMessage(payout, updatedItems, APP_URL);
    const [pushRes, lineRes] = await Promise.all([
      sendAllWebPushes(uid, pushPayload),
      sendLinePush([lineMsg]),
    ]);

    return {
      ok: true,
      payout: { ...payout, items: updatedItems },
      notify: { push: pushRes, line: lineRes },
    };
  }

  return { error: `不支援的操作：${action}` };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') || '';
  const allowed = allowOrigin(origin, Deno.env.get('ALLOWED_ORIGINS') || '');
  const cors: Record<string, string> = {
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  if (allowed) cors['Access-Control-Allow-Origin'] = allowed;
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
    });

  if (origin && !allowed) return reply({ error: '不允許的來源網站' }, 403);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: '只接受 POST' }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY) return reply({ error: 'Edge Function 缺少 Supabase 環境變數' }, 500);

  let body: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > 6_000_000) return reply({ error: '請求資料過大' }, 413);
    body = JSON.parse(text);
  } catch {
    return reply({ error: '請求格式錯誤' }, 400);
  }

  const action = String(body?.action || '');
  try {
    if (action.startsWith('owner_')) return reply(await handleOwner(action, body, req));
    if (action.startsWith('portal_')) return reply(await handlePortal(action, body));
    return reply({ error: '未知的操作類型' }, 400);
  } catch (e) {
    const err = e as { message?: string; httpStatus?: number };
    // Always return 200 with { error } for client-friendly parsing via supabase.functions.invoke, except 401/403 on portal
    return reply({ error: err?.message || '發生未知錯誤' }, action.startsWith('portal_') && err?.httpStatus ? err.httpStatus : 200);
  }
});
