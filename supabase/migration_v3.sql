-- Wateeno Boost v0.3 additive migration. Run AFTER schema.sql and migration_v2.sql.
-- Does not delete users, balances, tasks or transaction history.
begin;

-- Server-enforced fixed prices: follow=5, like=4, comment=4.
create or replace function public.create_task(
  p_task_type text, p_target_handle text, p_target_url text,
  p_preview_image_url text, p_requested_count integer, p_reward_per_completion integer
) returns uuid
language plpgsql security definer set search_path=public as $$
declare v_uid uuid:=auth.uid(); v_cost bigint; v_task_id uuid; v_tx_id uuid; v_price integer;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  v_price:=case p_task_type when 'follow' then 5 when 'like' then 4 when 'comment' then 4 else null end;
  if v_price is null then raise exception 'نوع الطلب غير مسموح'; end if;
  if p_reward_per_completion is distinct from v_price then raise exception 'تكلفة الخدمة غير صحيحة؛ أعد تحميل التطبيق'; end if;
  if p_target_handle is null or length(trim(p_target_handle))<2 or length(trim(p_target_handle))>40 then raise exception 'اسم الحساب مطلوب وغير صحيح'; end if;
  if p_task_type<>'follow' and (p_target_url is null or p_target_url !~ '^https://(www[.])?wateeno[.]com/') then raise exception 'أدخل رابط منشور صحيحاً من ووتينو'; end if;
  if p_requested_count is null or p_requested_count<1 or p_requested_count>5000 then raise exception 'العدد المطلوب خارج النطاق'; end if;
  v_cost:=p_requested_count::bigint*v_price::bigint;
  perform 1 from public.wallets where user_id=v_uid for update;
  if not found then raise exception 'المحفظة غير موجودة'; end if;
  if (select balance from public.wallets where user_id=v_uid)<v_cost then raise exception 'رصيدك لا يكفي لهذا الطلب'; end if;
  update public.wallets set balance=balance-v_cost,updated_at=now() where user_id=v_uid;
  insert into public.wallet_transactions(user_id,amount,reason) values(v_uid,-v_cost,'حجز ميزانية طلب جديد') returning id into v_tx_id;
  insert into public.tasks(owner_id,task_type,target_handle,target_url,preview_image_url,requested_count,remaining_count,reward_per_completion)
  values(v_uid,p_task_type,trim(both '@' from trim(p_target_handle)),nullif(p_target_url,''),null,p_requested_count,p_requested_count,v_price) returning id into v_task_id;
  update public.wallet_transactions set related_task_id=v_task_id where id=v_tx_id;
  return v_task_id;
end; $$;

create table if not exists public.owner_promo_tasks(
 id uuid primary key default gen_random_uuid(),
 created_by uuid not null references public.profiles(id),
 task_type text not null check(task_type in ('follow','like','comment')),
 target_handle text not null check(length(trim(target_handle)) between 2 and 40),
 target_url text,
 reward integer not null default 10 check(reward between 1 and 100),
 active boolean not null default false,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 check((task_type='follow') or (target_url like 'https://wateeno.com/%' or target_url like 'https://www.wateeno.com/%'))
);
create unique index if not exists one_active_owner_promo on public.owner_promo_tasks(active) where active=true;
create table if not exists public.owner_promo_completions(
 id uuid primary key default gen_random_uuid(), promo_task_id uuid not null references public.owner_promo_tasks(id) on delete cascade,
 worker_id uuid not null references public.profiles(id), status text not null default 'pending' check(status in ('pending','approved','rejected')),
 proof text not null check(length(trim(proof)) between 5 and 1500), created_at timestamptz not null default now(), reviewed_at timestamptz,
 unique(promo_task_id,worker_id)
);
alter table public.owner_promo_tasks enable row level security;
alter table public.owner_promo_completions enable row level security;
drop policy if exists "active owner promo visible" on public.owner_promo_tasks;
create policy "active owner promo visible" on public.owner_promo_tasks for select to authenticated using(active or created_by=auth.uid());
drop policy if exists "promo completion read own or owner" on public.owner_promo_completions;
create policy "promo completion read own or owner" on public.owner_promo_completions for select to authenticated using(worker_id=auth.uid() or exists(select 1 from public.owner_promo_tasks p where p.id=promo_task_id and p.created_by=auth.uid()));
grant select on public.owner_promo_tasks,public.owner_promo_completions to authenticated;
revoke all on public.owner_promo_tasks,public.owner_promo_completions from anon;

create or replace function public.admin_save_owner_promo(p_task_type text,p_target_handle text,p_target_url text,p_reward integer,p_active boolean)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_uid uuid:=auth.uid(); v_id uuid;
begin
 if not exists(select 1 from public.profiles where id=v_uid and role='admin') then raise exception 'هذه الميزة مخصصة لمالك التطبيق فقط'; end if;
 if p_task_type not in('follow','like','comment') then raise exception 'نوع المهمة غير صحيح'; end if;
 if p_target_handle is null or length(trim(p_target_handle))<2 or length(trim(p_target_handle))>40 then raise exception 'اسم الحساب مطلوب'; end if;
 if p_task_type<>'follow' and (p_target_url is null or p_target_url !~ '^https://(www[.])?wateeno[.]com/') then raise exception 'رابط منشور ووتينو مطلوب'; end if;
 if p_reward is null or p_reward<1 or p_reward>100 then raise exception 'المكافأة غير صحيحة'; end if;
 update public.owner_promo_tasks set active=false,updated_at=now() where created_by=v_uid;
 select id into v_id from public.owner_promo_tasks where created_by=v_uid order by created_at desc limit 1 for update;
 if v_id is null then
  insert into public.owner_promo_tasks(created_by,task_type,target_handle,target_url,reward,active)
  values(v_uid,p_task_type,trim(both '@' from trim(p_target_handle)),nullif(p_target_url,''),p_reward,coalesce(p_active,false)) returning id into v_id;
 else
  update public.owner_promo_tasks set task_type=p_task_type,target_handle=trim(both '@' from trim(p_target_handle)),target_url=nullif(p_target_url,''),reward=p_reward,active=coalesce(p_active,false),updated_at=now() where id=v_id;
 end if;
 return v_id;
end; $$;

create or replace function public.admin_delete_owner_promo()
returns boolean language plpgsql security definer set search_path=public as $$
begin
 if not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then raise exception 'هذه الميزة مخصصة لمالك التطبيق فقط'; end if;
 delete from public.owner_promo_tasks where created_by=auth.uid(); return true;
end; $$;

create or replace function public.claim_owner_promo_with_proof(p_promo_task_id uuid,p_proof text)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_uid uuid:=auth.uid(); v_id uuid;
begin
 if v_uid is null then raise exception 'سجّل الدخول أولاً'; end if;
 if p_proof is null or length(trim(p_proof))<5 or length(p_proof)>1500 then raise exception 'أدخل إثباتاً واضحاً من 5 إلى 1500 حرف'; end if;
 perform 1 from public.owner_promo_tasks where id=p_promo_task_id and active=true for update;
 if not found then raise exception 'المهمة الترويجية غير متاحة حالياً'; end if;
 insert into public.owner_promo_completions(promo_task_id,worker_id,proof) values(p_promo_task_id,v_uid,trim(p_proof)) returning id into v_id;
 return v_id;
exception when unique_violation then raise exception 'سبق أن أرسلت إنجازاً لهذه المهمة';
end; $$;

create or replace function public.review_owner_promo_completion(p_completion_id uuid,p_approve boolean)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_row public.owner_promo_completions%rowtype; v_promo public.owner_promo_tasks%rowtype;
begin
 select * into v_row from public.owner_promo_completions where id=p_completion_id for update;
 if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
 select * into v_promo from public.owner_promo_tasks where id=v_row.promo_task_id for update;
 if not found or v_promo.created_by<>auth.uid() or not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then raise exception 'ليس لديك صلاحية المراجعة'; end if;
 if v_row.status<>'pending' then raise exception 'تمت مراجعة هذا الإنجاز سابقاً'; end if;
 if p_approve then
  update public.wallets set balance=balance+v_promo.reward,earned=earned+v_promo.reward,updated_at=now() where user_id=v_row.worker_id;
  if not found then raise exception 'محفظة المستخدم غير موجودة'; end if;
  insert into public.wallet_transactions(user_id,amount,reason) values(v_row.worker_id,v_promo.reward,'مكافأة المهمة الترويجية الخاصة بالمالك');
  update public.owner_promo_completions set status='approved',reviewed_at=now() where id=p_completion_id;
 else update public.owner_promo_completions set status='rejected',reviewed_at=now() where id=p_completion_id;
 end if;
 return true;
end; $$;
revoke all on function public.admin_save_owner_promo(text,text,text,integer,boolean) from public,anon;
revoke all on function public.admin_delete_owner_promo() from public,anon;
revoke all on function public.claim_owner_promo_with_proof(uuid,text) from public,anon;
revoke all on function public.review_owner_promo_completion(uuid,boolean) from public,anon;
grant execute on function public.admin_save_owner_promo(text,text,text,integer,boolean) to authenticated;
grant execute on function public.admin_delete_owner_promo() to authenticated;
grant execute on function public.claim_owner_promo_with_proof(uuid,text) to authenticated;
grant execute on function public.review_owner_promo_completion(uuid,boolean) to authenticated;
commit;
