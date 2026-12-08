-- Wateeno Boost v2 additive migration.
-- Safe to run after the original schema.sql. Does not delete existing users,
-- wallet balances, tasks, or transaction history.
begin;

-- Follow requests need only a Wateeno handle; Ring interactions still require a URL.
alter table public.tasks alter column target_url drop not null;

-- Do not issue arbitrary starter coins to newly registered users.
-- Existing wallet balances are intentionally preserved.
alter table public.wallets alter column balance set default 0;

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
  values(new.id,0,0)
  on conflict(user_id) do nothing;
  return new;
end;
$$;

-- Use one lock order (task then completion) to avoid review/cancel deadlocks.
create or replace function public.review_completion(p_completion_id uuid,p_approve boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task_id uuid;
  v_completion public.task_completions%rowtype;
  v_task public.tasks%rowtype;
  v_approved_count integer;
  v_bonus integer := 0;
begin
  if auth.uid() is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  if p_approve is null then raise exception 'قرار المراجعة غير صحيح'; end if;
  select task_id into v_task_id from public.task_completions where id=p_completion_id;
  if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
  select * into v_task from public.tasks where id=v_task_id for update;
  if not found then raise exception 'الطلب الأصلي غير موجود'; end if;
  select * into v_completion from public.task_completions where id=p_completion_id for update;
  if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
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
    if not found then raise exception 'محفظة المنفذ غير موجودة'; end if;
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

-- A follow order may omit a direct URL. For like/comment, require an HTTPS Wateeno URL.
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
  if p_task_type <> 'follow' and (p_target_url is null or p_target_url !~ '^https://(www[.])?wateeno[.]com/') then
    raise exception 'أدخل رابط منشور صحيحاً من ووتينو';
  end if;
  if p_requested_count is null or p_requested_count < 1 or p_requested_count > 5000 then raise exception 'العدد المطلوب خارج النطاق'; end if;
  if p_reward_per_completion is null or p_reward_per_completion < 1 or p_reward_per_completion > 100 then raise exception 'قيمة المكافأة خارج النطاق'; end if;

  v_cost := p_requested_count::bigint * p_reward_per_completion::bigint;
  perform 1 from public.wallets where user_id=v_uid for update;
  if not found then raise exception 'المحفظة غير موجودة'; end if;
  if (select balance from public.wallets where user_id=v_uid) < v_cost then raise exception 'رصيدك لا يكفي لهذا الطلب'; end if;

  update public.wallets set balance=balance-v_cost, updated_at=now() where user_id=v_uid;
  insert into public.wallet_transactions(user_id,amount,reason)
  values(v_uid,-v_cost,'حجز ميزانية طلب جديد') returning id into v_tx_id;

  insert into public.tasks(owner_id,task_type,target_handle,target_url,preview_image_url,requested_count,remaining_count,reward_per_completion)
  values(v_uid,p_task_type,trim(p_target_handle),nullif(p_target_url,''),nullif(p_preview_image_url,''),p_requested_count,p_requested_count,p_reward_per_completion)
  returning id into v_task_id;

  update public.wallet_transactions set related_task_id=v_task_id where id=v_tx_id;
  return v_task_id;
end;
$$;

-- Allow authenticated users to read completed task details for their own completion history.
-- Completed tasks are non-sensitive task listings; cancelled/private rows remain owner-only.
drop policy if exists "tasks open or owner read" on public.tasks;
create policy "tasks open completed or owner read" on public.tasks for select to authenticated
using (status in ('open','completed') or owner_id=auth.uid());

-- Require a human-readable completion note/proof before creating a review request.
create or replace function public.claim_task_with_proof(p_task_id uuid,p_proof_note text)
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
  if p_proof_note is null or length(trim(p_proof_note)) < 5 then
    raise exception 'اكتب وصفاً واضحاً للإنجاز أو رابط الإثبات';
  end if;
  if length(p_proof_note) > 1500 then raise exception 'وصف الإثبات طويل جداً'; end if;
  select * into v_task from public.tasks where id=p_task_id for update;
  if not found or v_task.status <> 'open' then raise exception 'المهمة غير متاحة'; end if;
  if v_task.owner_id=v_uid then raise exception 'لا يمكنك تنفيذ طلبك بنفسك'; end if;
  if v_task.remaining_count <= 0 then raise exception 'اكتمل الطلب'; end if;
  select count(*) into v_pending from public.task_completions
    where task_id=p_task_id and status='pending';
  if v_pending >= v_task.remaining_count then raise exception 'اكتمل عدد طلبات التنفيذ المعلقة لهذه المهمة'; end if;
  insert into public.task_completions(task_id,worker_id,status,verification_method,note)
  values(p_task_id,v_uid,'pending','owner_review',trim(p_proof_note))
  returning id into v_completion;
  return v_completion;
exception
  when unique_violation then raise exception 'لقد أرسلت طلب تنفيذ لهذه المهمة من قبل';
end;
$$;

-- Disable the old proof-free RPC so clients cannot bypass the new proof requirement.
revoke all on function public.claim_task(uuid) from public, anon, authenticated;
revoke all on function public.claim_task_with_proof(uuid,text) from public, anon;
grant execute on function public.claim_task_with_proof(uuid,text) to authenticated;


-- Admin-only user listing and wallet adjustments. A trusted owner must bootstrap
-- the first admin manually in SQL Editor using the email-based statement in README.
create or replace function public.admin_list_users()
returns table(user_id uuid,handle text,display_name text,balance bigint,earned bigint,role text,created_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then
    raise exception 'ليس لديك صلاحية الإدارة';
  end if;
  return query
    select p.id,p.handle,p.display_name,coalesce(w.balance,0),coalesce(w.earned,0),p.role,p.created_at
    from public.profiles p left join public.wallets w on w.user_id=p.id
    order by p.created_at desc;
end;
$$;

create or replace function public.admin_adjust_wallet(p_user_id uuid,p_amount bigint,p_reason text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare v_balance bigint;
begin
  if not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then
    raise exception 'ليس لديك صلاحية الإدارة';
  end if;
  if p_amount is null or p_amount=0 or p_amount < -1000000 or p_amount > 1000000 then
    raise exception 'قيمة التعديل غير صحيحة';
  end if;
  if p_reason is null or length(trim(p_reason))<3 or length(p_reason)>250 then
    raise exception 'اكتب سبباً واضحاً للتعديل';
  end if;
  select balance into v_balance from public.wallets where user_id=p_user_id for update;
  if not found then raise exception 'محفظة المستخدم غير موجودة'; end if;
  if v_balance+p_amount<0 then raise exception 'لا يمكن أن يصبح الرصيد سالباً'; end if;
  update public.wallets set balance=balance+p_amount,updated_at=now() where user_id=p_user_id;
  insert into public.wallet_transactions(user_id,amount,reason)
    values(p_user_id,p_amount,'تعديل إداري: '||trim(p_reason));
  return v_balance+p_amount;
end;
$$;
revoke all on function public.admin_list_users() from public,anon;
revoke all on function public.admin_adjust_wallet(uuid,bigint,text) from public,anon;
grant execute on function public.admin_list_users() to authenticated;
grant execute on function public.admin_adjust_wallet(uuid,bigint,text) to authenticated;

commit;
