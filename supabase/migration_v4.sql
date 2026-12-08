

-- Wateeno Boost - Migration V4
-- Run AFTER schema.sql, migration_v2.sql and migration_v3.sql.
-- Additive update: preserves existing users, balances, tasks and transactions.

begin;

-- 1) Coin packages
create table if not exists public.coin_packages (
  id uuid primary key default gen_random_uuid(),
  coins integer not null unique check (coins > 0),
  price_yer bigint not null check (price_yer > 0),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

insert into public.coin_packages(coins, price_yer, sort_order)
values
  (500, 250, 1),
  (1000, 400, 2),
  (2000, 700, 3),
  (4000, 1200, 4),
  (5000, 2000, 5)
on conflict (coins) do update
set price_yer = excluded.price_yer,
    sort_order = excluded.sort_order;

alter table public.coin_packages enable row level security;

drop policy if exists "active packages readable" on public.coin_packages;
create policy "active packages readable"
on public.coin_packages for select
to authenticated
using (active = true);

grant select on public.coin_packages to authenticated;


-- 2) Recharge requests
create table if not exists public.recharge_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  package_id uuid not null references public.coin_packages(id),
  coins integer not null check (coins > 0),
  price_yer bigint not null check (price_yer > 0),
  payment_method text not null
    check (payment_method in ('جيب','جوالي')),
  transfer_reference text,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id)
);

create index if not exists recharge_requests_user_idx
on public.recharge_requests(user_id, created_at desc);

create index if not exists recharge_requests_status_idx
on public.recharge_requests(status, created_at desc);

alter table public.recharge_requests enable row level security;

drop policy if exists "users read own recharge requests" on public.recharge_requests;
create policy "users read own recharge requests"
on public.recharge_requests for select
to authenticated
using (
  user_id = auth.uid()
  or exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  )
);

grant select on public.recharge_requests to authenticated;


-- Create a recharge request. Coins are NOT credited here.
create or replace function public.create_recharge_request(
  p_package_id uuid,
  p_payment_method text,
  p_transfer_reference text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_package public.coin_packages%rowtype;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'يجب تسجيل الدخول أولاً';
  end if;

  if p_payment_method not in ('جيب','جوالي') then
    raise exception 'طريقة الدفع غير صحيحة';
  end if;

  if p_transfer_reference is not null
     and length(trim(p_transfer_reference)) > 200 then
    raise exception 'بيانات الحوالة طويلة جداً';
  end if;

  select * into v_package
  from public.coin_packages
  where id = p_package_id and active = true;

  if not found then
    raise exception 'الباقة غير متاحة حالياً';
  end if;

  insert into public.recharge_requests(
    user_id, package_id, coins, price_yer,
    payment_method, transfer_reference
  )
  values (
    v_uid, v_package.id, v_package.coins, v_package.price_yer,
    p_payment_method, nullif(trim(p_transfer_reference), '')
  )
  returning id into v_id;

  return v_id;
end;
$$;


-- 3) Admin reviews recharge requests
create or replace function public.admin_review_recharge(
  p_request_id uuid,
  p_approve boolean
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_request public.recharge_requests%rowtype;
begin
  if v_uid is null or not exists (
    select 1 from public.profiles
    where id = v_uid and role = 'admin'
  ) then
    raise exception 'هذه العملية مخصصة للأدمن';
  end if;

  if p_approve is null then
    raise exception 'قرار المراجعة غير صحيح';
  end if;

  select * into v_request
  from public.recharge_requests
  where id = p_request_id
  for update;

  if not found then
    raise exception 'طلب الشحن غير موجود';
  end if;

  if v_request.status <> 'pending' then
    raise exception 'تمت مراجعة طلب الشحن سابقاً';
  end if;

  if p_approve then
    perform 1 from public.wallets
    where user_id = v_request.user_id
    for update;

    if not found then
      raise exception 'محفظة المستخدم غير موجودة';
    end if;

    update public.wallets
    set balance = balance + v_request.coins,
        updated_at = now()
    where user_id = v_request.user_id;

    insert into public.wallet_transactions(user_id, amount, reason)
    values (
      v_request.user_id,
      v_request.coins,
      'شحن رصيد عبر ' || v_request.payment_method
    );

    update public.recharge_requests
    set status = 'approved',
        reviewed_at = now(),
        reviewed_by = v_uid
    where id = p_request_id;
  else
    update public.recharge_requests
    set status = 'rejected',
        reviewed_at = now(),
        reviewed_by = v_uid
    where id = p_request_id;
  end if;

  return true;
end;
$$;


-- 4) Vouchers
create table if not exists public.vouchers (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  coins integer not null check (coins > 0),
  max_uses integer not null default 1 check (max_uses > 0),
  uses_count integer not null default 0 check (uses_count >= 0),
  active boolean not null default true,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  check (uses_count <= max_uses)
);

create table if not exists public.voucher_redemptions (
  id uuid primary key default gen_random_uuid(),
  voucher_id uuid not null references public.vouchers(id),
  user_id uuid not null references public.profiles(id) on delete cascade,
  coins integer not null check (coins > 0),
  redeemed_at timestamptz not null default now(),
  unique(voucher_id, user_id)
);

create index if not exists voucher_redemptions_user_idx
on public.voucher_redemptions(user_id, redeemed_at desc);

alter table public.vouchers enable row level security;
alter table public.voucher_redemptions enable row level security;

drop policy if exists "admins read vouchers" on public.vouchers;
create policy "admins read vouchers"
on public.vouchers for select
to authenticated
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  )
);

drop policy if exists "users read own voucher redemptions" on public.voucher_redemptions;
create policy "users read own voucher redemptions"
on public.voucher_redemptions for select
to authenticated
using (
  user_id = auth.uid()
  or exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  )
);

grant select on public.vouchers, public.voucher_redemptions to authenticated;


-- Admin creates a random voucher code.
create or replace function public.admin_create_voucher(
  p_coins integer,
  p_max_uses integer default 1
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_code text;
begin
  if v_uid is null or not exists (
    select 1 from public.profiles
    where id = v_uid and role = 'admin'
  ) then
    raise exception 'هذه الميزة مخصصة للأدمن';
  end if;

  if p_coins is null or p_coins < 1 or p_coins > 1000000 then
    raise exception 'عدد العملات غير صحيح';
  end if;

  if p_max_uses is null or p_max_uses < 1 or p_max_uses > 100000 then
    raise exception 'عدد مرات الاستخدام غير صحيح';
  end if;

  loop
    v_code := 'WB-' || upper(encode(gen_random_bytes(6), 'hex'));

    exit when not exists (
      select 1 from public.vouchers where code = v_code
    );
  end loop;

  insert into public.vouchers(code, coins, max_uses, created_by)
  values (v_code, p_coins, p_max_uses, v_uid);

  return v_code;
end;
$$;


-- User redeems a voucher once. Wallet credit is atomic.
create or replace function public.redeem_voucher(p_code text)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_voucher public.vouchers%rowtype;
begin
  if v_uid is null then
    raise exception 'يجب تسجيل الدخول أولاً';
  end if;

  if p_code is null or length(trim(p_code)) < 5
     or length(trim(p_code)) > 50 then
    raise exception 'أدخل كود قسيمة صحيحاً';
  end if;

  select * into v_voucher
  from public.vouchers
  where code = upper(trim(p_code))
  for update;

  if not found or not v_voucher.active then
    raise exception 'القسيمة غير صحيحة أو غير مفعلة';
  end if;

  if v_voucher.expires_at is not null
     and v_voucher.expires_at <= now() then
    raise exception 'انتهت صلاحية القسيمة';
  end if;

  if v_voucher.uses_count >= v_voucher.max_uses then
    raise exception 'اكتمل عدد مرات استخدام هذه القسيمة';
  end if;

  perform 1 from public.wallets
  where user_id = v_uid
  for update;

  if not found then
    raise exception 'محفظتك غير موجودة';
  end if;

  insert into public.voucher_redemptions(voucher_id, user_id, coins)
  values (v_voucher.id, v_uid, v_voucher.coins);

  update public.vouchers
  set uses_count = uses_count + 1
  where id = v_voucher.id;

  update public.wallets
  set balance = balance + v_voucher.coins,
      updated_at = now()
  where user_id = v_uid;

  insert into public.wallet_transactions(user_id, amount, reason)
  values (v_uid, v_voucher.coins, 'استرداد قسيمة');

  return v_voucher.coins;

exception
  when unique_violation then
    raise exception 'لقد استخدمت هذه القسيمة من قبل';
end;
$$;


-- 5) Function permissions
revoke all on function public.create_recharge_request(uuid,text,text)
from public, anon;
grant execute on function public.create_recharge_request(uuid,text,text)
to authenticated;

revoke all on function public.admin_review_recharge(uuid,boolean)
from public, anon;
grant execute on function public.admin_review_recharge(uuid,boolean)
to authenticated;

revoke all on function public.admin_create_voucher(integer,integer)
from public, anon;
grant execute on function public.admin_create_voucher(integer,integer)
to authenticated;

revoke all on function public.redeem_voucher(text)
from public, anon;
grant execute on function public.redeem_voucher(text)
to authenticated;

commit;
