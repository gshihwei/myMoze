-- 帳小簿 V27.6.0：報帳審核網頁、撥款通知與 Web Push 訂閱資料表
-- 與既有 public.moze_records 完全隔離，會計端無法讀取私人帳本。
-- 請在 Supabase Dashboard → SQL Editor 執行本檔案（可重複執行，具備冪等性）。

create table if not exists public.reimbursement_portals (
  user_id uuid primary key references auth.users(id) on delete cascade,
  token_hash text not null unique,
  enabled boolean not null default true,
  title text not null default '報帳審核清單',
  since_date text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.reimbursement_payouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  paid_date text not null,
  total_amount numeric(14,2) not null default 0,
  currency text not null default 'TWD',
  item_count integer not null default 0,
  reviewer_name text not null default '',
  transfer_note text not null default '',
  paid_at timestamptz not null default now(),
  applied_at timestamptz,
  applied_account_id text
);

create index if not exists reimbursement_payouts_user_paid_idx
  on public.reimbursement_payouts(user_id, paid_at desc);

create table if not exists public.reimbursement_items (
  user_id uuid not null references auth.users(id) on delete cascade,
  loan_id text not null,
  tx_date text not null default '',
  tx_time text not null default '',
  name text not null default '',
  merchant text not null default '',
  person text not null default '',
  amount numeric(14,2) not null default 0,
  outstanding numeric(14,2) not null default 0,
  currency text not null default 'TWD',
  account_name text not null default '',
  label text not null default '報帳',
  invoice_no text not null default '',
  note text not null default '',
  attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments) = 'array'),
  status text not null default 'pending' check (status in ('pending', 'paid', 'settled_manually', 'deleted')),
  approved_amount numeric(14,2),
  reviewer_note text not null default '',
  payout_id uuid references public.reimbursement_payouts(id) on delete set null,
  paid_at timestamptz,
  synced_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, loan_id)
);

create index if not exists reimbursement_items_user_status_idx
  on public.reimbursement_items(user_id, status, tx_date);
create index if not exists reimbursement_items_payout_idx
  on public.reimbursement_items(payout_id);

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  user_agent text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, endpoint)
);

-- 嚴格權限隔離：不開放任何 anon 存取；所有讀寫皆由 Edge Function 驗證 JWT 或私密連結 token 後以 service_role 執行。
alter table public.reimbursement_portals enable row level security;
alter table public.reimbursement_payouts enable row level security;
alter table public.reimbursement_items enable row level security;
alter table public.push_subscriptions enable row level security;

revoke all on table public.reimbursement_portals from public, anon, authenticated;
revoke all on table public.reimbursement_payouts from public, anon, authenticated;
revoke all on table public.reimbursement_items from public, anon, authenticated;
revoke all on table public.push_subscriptions from public, anon, authenticated;
