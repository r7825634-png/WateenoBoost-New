-- Wateeno Boost / Supabase production-oriented starter schema
-- Run this entire file in Supabase SQL Editor on a NEW project.
-- Do not expose the service_role key in the web app.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  handle text not null unique,
  display_name text not null default 'مستخدم',
  avatar_url text,
  role text not null default 'user' check (role in ('user','admin')),
  created_at timestamptz not null default now()
);
create unique index if not exists profiles_handle_lower_uidx on public.profiles (lower(handle));

create table if not exists public.wallets (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  balance bigint not null default 100 check (balance >= 0),
  earned bigint not null default 0 check (earned >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id),
  task_type text not null check (task_type in ('follow','like','comment')),
  target_handle text not null,
  target_url text not null,
  preview_image_url text,
  requested_count integer not null check (requested_count between 1 and 5000),
  remaining_count integer not null check (remaining_count between 0 and requested_count),
  reward_per_completion integer not null check (reward_per_completion between 1 and 100),
  status text not null default 'open' check (status in ('open','paused','completed','cancelled')),
  created_at timestamptz not null default now()
);
create index if not exists tasks_open_created_idx on public.tasks(status, created_at desc);
create index if not exists tasks_owner_idx on public.tasks(owner_id);

create table if not exists public.task_completions (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.tasks(id) on delete cascade,
  worker_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  verification_method text not null default 'owner_review' check (verification_method in ('owner_review','official_api','admin_review')),
  note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  unique(task_id, worker_id)
);
create index if not exists task_completions_status_idx on public.task_completions(status, created_at desc);
create index if not exists task_completions_worker_idx on public.task_completions(worker_id);

create table if not exists public.wallet_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  amount bigint not null,
  reason text not null,
  related_task_id uuid references public.tasks(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists wallet_transactions_user_idx on public.wallet_transactions(user_id, created_at desc);

-- Automatically create a profile and starter wallet when a user signs up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_handle text;
  v_name text;
begin
  v_handle := lower(regexp_replace(coalesce(new.raw_user_meta_data->>'handle', split_part(coalesce(new.email,'member'),'@',1)), '[^a-zA-Z0-9_]', '', 'g'));
  if length(v_handle) < 3 then
    v_handle := 'user_' || substr(replace(new.id::text,'-',''),1,8);
  end if;
  if exists(select 1 from public.profiles p where lower(p.handle)=lower(v_handle)) then
    v_handle := v_handle || '_' || substr(replace(new.id::text,'-',''),1,6);
  end if;
  v_name := coalesce(nullif(new.raw_user_meta_data->>'display_name',''), v_handle);
  insert into public.profiles(id,handle,display_name)
  values(new.id,v_handle,v_name)
  on conflict(id) do nothing;
  insert into public.wallets(user_id,balance,earned)
  values(new.id,100,0)
  on conflict(user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_wateeno on auth.users;
create trigger on_auth_user_created_wateeno
after insert on auth.users
for each row execute procedure public.handle_new_user();

-- Atomic order creation: reserve the full task budget before publishing.
create or replace function public.create_task(
  p_task_type text,
  p_target_handle text,
  p_target_url text,
  p_preview_image_url text,
  p_requested_count integer,
  p_reward_per_completion integer
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_cost bigint;
  v_task_id uuid;
  v_tx_id uuid;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  if p_task_type not in ('follow','like','comment') then raise exception 'نوع المهمة غير صحيح'; end if;
  if p_target_handle is null or length(trim(p_target_handle)) < 2 then raise exception 'اسم الحساب مطلوب'; end if;
  if p_target_url is null or p_target_url !~ '^https?://' then raise exception 'رابط الهدف غير صحيح'; end if;
  if p_requested_count < 1 or p_requested_count > 5000 then raise exception 'العدد المطلوب خارج النطاق'; end if;
  if p_reward_per_completion < 1 or p_reward_per_completion > 100 then raise exception 'قيمة المكافأة خارج النطاق'; end if;

  v_cost := p_requested_count::bigint * p_reward_per_completion::bigint;
  perform 1 from public.wallets where user_id=v_uid for update;
  if not found then raise exception 'المحفظة غير موجودة'; end if;
  if (select balance from public.wallets where user_id=v_uid) < v_cost then raise exception 'رصيدك لا يكفي لهذا الطلب'; end if;

  update public.wallets set balance=balance-v_cost, updated_at=now() where user_id=v_uid;
  insert into public.wallet_transactions(user_id,amount,reason)
  values(v_uid,-v_cost,'حجز ميزانية طلب جديد') returning id into v_tx_id;

  insert into public.tasks(owner_id,task_type,target_handle,target_url,preview_image_url,requested_count,remaining_count,reward_per_completion)
  values(v_uid,p_task_type,trim(p_target_handle),p_target_url,nullif(p_preview_image_url,''),p_requested_count,p_requested_count,p_reward_per_completion)
  returning id into v_task_id;

  update public.wallet_transactions set related_task_id=v_task_id where id=v_tx_id;
  return v_task_id;
end;
$$;

-- Worker submits a completion for the task owner to review.
create or replace function public.claim_task(p_task_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_task public.tasks%rowtype;
  v_pending integer;
  v_completion uuid;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  select * into v_task from public.tasks where id=p_task_id for update;
  if not found or v_task.status <> 'open' then raise exception 'المهمة غير متاحة'; end if;
  if v_task.owner_id=v_uid then raise exception 'لا يمكنك تنفيذ طلبك بنفسك'; end if;
  if v_task.remaining_count <= 0 then raise exception 'اكتمل الطلب'; end if;
  select count(*) into v_pending from public.task_completions
    where task_id=p_task_id and status='pending';
  if v_pending >= v_task.remaining_count then raise exception 'اكتمل عدد طلبات التنفيذ المعلقة لهذه المهمة'; end if;
  insert into public.task_completions(task_id,worker_id,status,verification_method)
  values(p_task_id,v_uid,'pending','owner_review')
  returning id into v_completion;
  return v_completion;
exception
  when unique_violation then raise exception 'لقد أرسلت طلب تنفيذ لهذه المهمة من قبل';
end;
$$;

-- Task owner approves or rejects. Credits are only issued on approval.
create or replace function public.review_completion(p_completion_id uuid,p_approve boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_completion public.task_completions%rowtype;
  v_task public.tasks%rowtype;
  v_approved_count integer;
  v_bonus integer := 0;
begin
  if auth.uid() is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  select * into v_completion from public.task_completions where id=p_completion_id for update;
  if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
  select * into v_task from public.tasks where id=v_completion.task_id for update;
  if v_task.owner_id <> auth.uid() then raise exception 'ليس لديك صلاحية مراجعة هذا الإنجاز'; end if;
  if v_completion.status <> 'pending' then raise exception 'تمت مراجعة هذا الطلب سابقاً'; end if;

  if p_approve then
    if v_task.status <> 'open' or v_task.remaining_count <= 0 then raise exception 'لم تعد هناك أماكن متاحة في الطلب'; end if;
    update public.task_completions set status='approved',reviewed_at=now() where id=p_completion_id;
    select count(*) into v_approved_count from public.task_completions
      where worker_id=v_completion.worker_id and status='approved';
    if mod(v_approved_count,10)=0 then v_bonus:=10; end if;
    update public.wallets
      set balance=balance+v_task.reward_per_completion+v_bonus,
          earned=earned+v_task.reward_per_completion+v_bonus,updated_at=now()
      where user_id=v_completion.worker_id;
    insert into public.wallet_transactions(user_id,amount,reason,related_task_id)
      values(v_completion.worker_id,v_task.reward_per_completion,'مكافأة مهمة معتمدة',v_task.id);
    if v_bonus>0 then
      insert into public.wallet_transactions(user_id,amount,reason,related_task_id)
        values(v_completion.worker_id,v_bonus,'مكافأة إكمال 10 مهام',v_task.id);
    end if;
    update public.tasks
      set remaining_count=remaining_count-1,
          status=case when remaining_count-1=0 then 'completed' else status end
      where id=v_task.id;
  else
    update public.task_completions set status='rejected',reviewed_at=now() where id=p_completion_id;
  end if;
  return true;
end;
$$;

-- Cancel an order and return the unspent escrow to its owner.
create or replace function public.cancel_task(p_task_id uuid)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task public.tasks%rowtype;
  v_refund bigint;
begin
  if auth.uid() is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  select * into v_task from public.tasks where id=p_task_id for update;
  if not found or v_task.owner_id<>auth.uid() then raise exception 'الطلب غير موجود أو ليس ملكك'; end if;
  if v_task.status not in ('open','paused') then raise exception 'لا يمكن إلغاء هذا الطلب'; end if;
  v_refund := v_task.remaining_count::bigint * v_task.reward_per_completion::bigint;
  update public.tasks set status='cancelled' where id=p_task_id;
  update public.task_completions set status='rejected',reviewed_at=now()
    where task_id=p_task_id and status='pending';
  if v_refund>0 then
    update public.wallets set balance=balance+v_refund,updated_at=now() where user_id=auth.uid();
    insert into public.wallet_transactions(user_id,amount,reason,related_task_id)
      values(auth.uid(),v_refund,'استرداد رصيد طلب ملغى',p_task_id);
  end if;
  return v_refund;
end;
$$;

-- RLS: all money-moving writes happen only through the SECURITY DEFINER RPCs above.
alter table public.profiles enable row level security;
alter table public.wallets enable row level security;
alter table public.tasks enable row level security;
alter table public.task_completions enable row level security;
alter table public.wallet_transactions enable row level security;

drop policy if exists "profiles public read" on public.profiles;
create policy "profiles public read" on public.profiles for select to authenticated using (true);
drop policy if exists "profiles owner update" on public.profiles;
create policy "profiles owner update" on public.profiles for update to authenticated using (id=auth.uid()) with check (id=auth.uid());

drop policy if exists "wallet owner read" on public.wallets;
create policy "wallet owner read" on public.wallets for select to authenticated using (user_id=auth.uid());

drop policy if exists "tasks open or owner read" on public.tasks;
create policy "tasks open or owner read" on public.tasks for select to authenticated using (status='open' or owner_id=auth.uid());

drop policy if exists "completion worker or task owner read" on public.task_completions;
create policy "completion worker or task owner read" on public.task_completions for select to authenticated
using (worker_id=auth.uid() or exists(select 1 from public.tasks t where t.id=task_id and t.owner_id=auth.uid()));

drop policy if exists "transactions owner read" on public.wallet_transactions;
create policy "transactions owner read" on public.wallet_transactions for select to authenticated using (user_id=auth.uid());

-- Explicit grants: prevent direct wallet, task, completion, ledger or role writes from clients.
revoke all on public.profiles, public.wallets, public.tasks, public.task_completions, public.wallet_transactions from anon, authenticated;
grant select on public.profiles, public.wallets, public.tasks, public.task_completions, public.wallet_transactions to authenticated;
grant update(handle,display_name,avatar_url) on public.profiles to authenticated;

revoke all on function public.create_task(text,text,text,text,integer,integer) from public, anon;
revoke all on function public.claim_task(uuid) from public, anon;
revoke all on function public.review_completion(uuid,boolean) from public, anon;
revoke all on function public.cancel_task(uuid) from public, anon;
grant execute on function public.create_task(text,text,text,text,integer,integer) to authenticated;
grant execute on function public.claim_task(uuid) to authenticated;
grant execute on function public.review_completion(uuid,boolean) to authenticated;
grant execute on function public.cancel_task(uuid) to authenticated;

-- Public task-media bucket: users can upload only into their own UUID folder.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('task-media','task-media',true,5242880,array['image/jpeg','image/png','image/webp'])
on conflict(id) do update set public=true,file_size_limit=5242880,allowed_mime_types=array['image/jpeg','image/png','image/webp'];

drop policy if exists "task media public read" on storage.objects;
create policy "task media public read" on storage.objects for select using (bucket_id='task-media');
drop policy if exists "task media owner upload" on storage.objects;
create policy "task media owner upload" on storage.objects for insert to authenticated
with check (bucket_id='task-media' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists "task media owner delete" on storage.objects;
create policy "task media owner delete" on storage.objects for delete to authenticated
using (bucket_id='task-media' and (storage.foldername(name))[1]=auth.uid()::text);

-- Enable realtime publication for shared app data (safe if already added).
do $$
declare t text;
begin
  foreach t in array array['tasks','task_completions','wallets','wallet_transactions'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname='supabase_realtime' and schemaname='public' and tablename=t
    ) then
      execute format('alter publication supabase_realtime add table public.%I',t);
    end if;
  end loop;
end $$;

