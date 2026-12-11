-- Wateeno Boost migration v5.
-- Run after schema.sql, migration_v2.sql and migration_v3.sql. It is compatible with migration_v4.sql.
-- Preserves existing accounts, balances and transaction history.
begin;

-- Package catalogue, including the new 250-coin option.
create table if not exists public.coin_packages (
  id uuid primary key default gen_random_uuid(),
  coins integer not null unique check (coins > 0),
  price_yer bigint not null check (price_yer > 0),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);
insert into public.coin_packages(coins,price_yer,sort_order)
values (250,150,0),(500,250,1),(1000,400,2),(2000,700,3),(4000,1200,4),(5000,2000,5)
on conflict (coins) do update set price_yer=excluded.price_yer,sort_order=excluded.sort_order;
alter table public.coin_packages enable row level security;
drop policy if exists "active packages readable" on public.coin_packages;
create policy "active packages readable" on public.coin_packages for select to authenticated using(active=true);
grant select on public.coin_packages to authenticated;

-- Recharge requests; no coins are added until an administrator approves the transfer.
create table if not exists public.recharge_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  package_id uuid not null references public.coin_packages(id),
  coins integer not null check(coins>0),
  price_yer bigint not null check(price_yer>0),
  payment_method text not null check(payment_method in ('جيب','جوالي')),
  transfer_reference text,
  status text not null default 'pending' check(status in ('pending','approved','rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id)
);
create index if not exists recharge_requests_user_idx on public.recharge_requests(user_id,created_at desc);
create index if not exists recharge_requests_status_idx on public.recharge_requests(status,created_at desc);
alter table public.recharge_requests enable row level security;
drop policy if exists "users read own recharge requests" on public.recharge_requests;
create policy "users read own recharge requests" on public.recharge_requests for select to authenticated
using(user_id=auth.uid() or exists(select 1 from public.profiles p where p.id=auth.uid() and p.role='admin'));
grant select on public.recharge_requests to authenticated;
revoke insert,update,delete on public.recharge_requests from anon,authenticated;

-- Store contact numbers separately so the existing shared profiles-read policy cannot expose them.
create table if not exists public.user_contact_info (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  phone text not null check(phone ~ '^\+[1-9][0-9]{7,14}$'),
  updated_at timestamptz not null default now()
);
alter table public.user_contact_info enable row level security;
drop policy if exists "users read own contact info" on public.user_contact_info;
create policy "users read own contact info" on public.user_contact_info for select to authenticated using(user_id=auth.uid());
grant select on public.user_contact_info to authenticated;
revoke insert,update,delete on public.user_contact_info from anon,authenticated;

create or replace function public.save_contact_phone(p_phone text)
returns text language plpgsql security definer set search_path=public,pg_temp as $$
declare v_uid uuid:=auth.uid(); v_phone text:=nullif(regexp_replace(coalesce(p_phone,''),'[[:space:]()-]','','g'),'');
begin
 if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
 if v_phone is null then delete from public.user_contact_info where user_id=v_uid; return null; end if;
 if v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'أدخل رقم الهاتف بالصيغة الدولية، مثال: +9677XXXXXXXX'; end if;
 insert into public.user_contact_info(user_id,phone,updated_at) values(v_uid,v_phone,now())
 on conflict(user_id) do update set phone=excluded.phone,updated_at=now();
 return v_phone;
end; $$;

-- Require a saved phone number before a purchase request can be created.
create or replace function public.create_recharge_request(p_package_id uuid,p_payment_method text,p_transfer_reference text default null)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare v_uid uuid:=auth.uid(); v_package public.coin_packages%rowtype; v_id uuid;
begin
 if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
 if not exists(select 1 from public.user_contact_info where user_id=v_uid) then raise exception 'أضف رقم هاتفك الحقيقي واحفظه قبل شراء الباقة'; end if;
 if p_payment_method not in ('جيب','جوالي') then raise exception 'طريقة الدفع غير صحيحة'; end if;
 if p_transfer_reference is not null and length(trim(p_transfer_reference))>200 then raise exception 'بيانات الحوالة طويلة جداً'; end if;
 select * into v_package from public.coin_packages where id=p_package_id and active=true;
 if not found then raise exception 'الباقة غير متاحة حالياً'; end if;
 insert into public.recharge_requests(user_id,package_id,coins,price_yer,payment_method,transfer_reference)
 values(v_uid,v_package.id,v_package.coins,v_package.price_yer,p_payment_method,nullif(trim(p_transfer_reference),''))
 returning id into v_id;
 return v_id;
end; $$;

create or replace function public.admin_review_recharge(p_request_id uuid,p_approve boolean)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare v_uid uuid:=auth.uid(); v_request public.recharge_requests%rowtype;
begin
 if v_uid is null or not exists(select 1 from public.profiles where id=v_uid and role='admin') then raise exception 'هذه العملية مخصصة للأدمن'; end if;
 if p_approve is null then raise exception 'قرار المراجعة غير صحيح'; end if;
 select * into v_request from public.recharge_requests where id=p_request_id for update;
 if not found then raise exception 'طلب الشحن غير موجود'; end if;
 if v_request.status<>'pending' then raise exception 'تمت مراجعة طلب الشحن سابقاً'; end if;
 if p_approve then
  perform 1 from public.wallets where user_id=v_request.user_id for update;
  if not found then raise exception 'محفظة المستخدم غير موجودة'; end if;
  update public.wallets set balance=balance+v_request.coins,updated_at=now() where user_id=v_request.user_id;
  insert into public.wallet_transactions(user_id,amount,reason) values(v_request.user_id,v_request.coins,'شحن رصيد عبر '||v_request.payment_method);
  update public.recharge_requests set status='approved',reviewed_at=now(),reviewed_by=v_uid where id=p_request_id;
 else
  update public.recharge_requests set status='rejected',reviewed_at=now(),reviewed_by=v_uid where id=p_request_id;
 end if;
 return true;
end; $$;

-- Admin-only list including account name, username and saved phone number.
create or replace function public.admin_list_recharge_requests()
returns table(id uuid,user_id uuid,handle text,display_name text,phone text,coins integer,price_yer bigint,payment_method text,transfer_reference text,status text,created_at timestamptz)
language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then raise exception 'ليس لديك صلاحية الإدارة'; end if;
 return query
 select r.id,r.user_id,p.handle,p.display_name,c.phone,r.coins,r.price_yer,r.payment_method,r.transfer_reference,r.status,r.created_at
 from public.recharge_requests r
 join public.profiles p on p.id=r.user_id
 left join public.user_contact_info c on c.user_id=r.user_id
 order by r.created_at desc;
end; $$;

-- One-time 100-coin welcome reward for accounts created after this migration.
-- Existing wallets are not modified.
alter table public.wallets alter column balance set default 100;
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_handle text; v_name text;
begin
 v_handle:=lower(regexp_replace(coalesce(new.raw_user_meta_data->>'handle',split_part(coalesce(new.email,'member'),'@',1)),'[^a-zA-Z0-9_]','','g'));
 if length(v_handle)<3 then v_handle:='user_'||substr(replace(new.id::text,'-',''),1,8); end if;
 if exists(select 1 from public.profiles p where lower(p.handle)=lower(v_handle)) then v_handle:=v_handle||'_'||substr(replace(new.id::text,'-',''),1,6); end if;
 v_name:=coalesce(nullif(new.raw_user_meta_data->>'display_name',''),v_handle);
 insert into public.profiles(id,handle,display_name) values(new.id,v_handle,v_name) on conflict(id) do nothing;
 insert into public.wallets(user_id,balance,earned) values(new.id,100,0) on conflict(user_id) do nothing;
 if found then
  insert into public.wallet_transactions(user_id,amount,reason) values(new.id,100,'مكافأة ترحيبية لأول تسجيل');
 end if;
 return new;
end; $$;

revoke all on function public.save_contact_phone(text) from public,anon;
grant execute on function public.save_contact_phone(text) to authenticated;
revoke all on function public.create_recharge_request(uuid,text,text) from public,anon;
grant execute on function public.create_recharge_request(uuid,text,text) to authenticated;
revoke all on function public.admin_review_recharge(uuid,boolean) from public,anon;
grant execute on function public.admin_review_recharge(uuid,boolean) to authenticated;
revoke all on function public.admin_list_recharge_requests() from public,anon;
grant execute on function public.admin_list_recharge_requests() to authenticated;
commit;