-- Wateeno Boost migration v7
-- Automatic rewards on return, per-user task exclusion, and private recharge receipts.
-- Additive only: existing users, balances, tasks, and transactions are preserved.
begin;

-- Return a user's available tasks from the database, excluding every task
-- for which that user already has a completion record (pending/approved/rejected).
create or replace function public.get_available_tasks()
returns setof jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare v_uid uuid:=auth.uid();
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  return query
  select to_jsonb(t) || jsonb_build_object(
    'owner',jsonb_build_object(
      'handle',p.handle,
      'display_name',p.display_name,
      'avatar_url',p.avatar_url
    )
  )
  from public.tasks t
  join public.profiles p on p.id=t.owner_id
  where t.status='open'
    and t.owner_id<>v_uid
    and not exists(
      select 1 from public.task_completions c
      where c.task_id=t.id and c.worker_id=v_uid
    )
  order by t.created_at desc;
end;
$$;
revoke all on function public.get_available_tasks() from public,anon;
grant execute on function public.get_available_tasks() to authenticated;

-- The enum-like check gains an explicit auto_return value; do not label a return event as official API verification.
alter table public.task_completions
  drop constraint if exists task_completions_verification_method_check;
alter table public.task_completions
  add constraint task_completions_verification_method_check
  check (verification_method in ('owner_review','official_api','admin_review','auto_return'));

-- Atomic, idempotent automatic completion for ordinary tasks.
-- The return-from-link event is trusted because no official Wateeno API is available yet.
create or replace function public.claim_task_auto_reward(p_task_id uuid,p_return_note text default null)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_uid uuid:=auth.uid();
  v_task public.tasks%rowtype;
  v_completion public.task_completions%rowtype;
  v_id uuid;
  v_bonus integer:=0;
  v_approved_count integer;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  select * into v_task from public.tasks where id=p_task_id for update;
  if not found or v_task.status<>'open' then raise exception 'المهمة غير متاحة حالياً'; end if;
  if v_task.owner_id=v_uid then raise exception 'لا يمكنك تنفيذ طلبك بنفسك'; end if;

  select * into v_completion from public.task_completions
    where task_id=p_task_id and worker_id=v_uid for update;
  if found then
    if v_completion.status='approved' then return v_completion.id; end if;
    if v_completion.status='rejected' then raise exception 'سبق تسجيل هذه المهمة كمرفوضة ولا يمكن تكرار مكافأتها'; end if;
    update public.task_completions
      set status='approved',verification_method='auto_return',
          note=coalesce(nullif(left(trim(coalesce(p_return_note,'')),1500),''),'عاد المستخدم من رابط المهمة'),
          reviewed_at=now()
      where id=v_completion.id;
    v_id:=v_completion.id;
  else
    if v_task.remaining_count<=0 then raise exception 'اكتمل عدد هذه المهمة'; end if;
    if (select count(*) from public.task_completions
        where task_id=p_task_id and status='pending')>=v_task.remaining_count then
      raise exception 'اكتمل عدد أماكن التنفيذ لهذه المهمة';
    end if;
    insert into public.task_completions(task_id,worker_id,status,verification_method,note,reviewed_at)
    values(p_task_id,v_uid,'approved','auto_return',
      coalesce(nullif(left(trim(coalesce(p_return_note,'')),1500),''),'عاد المستخدم من رابط المهمة'),now())
    returning id into v_id;
  end if;

  select count(*) into v_approved_count from public.task_completions
    where worker_id=v_uid and status='approved';
  if mod(v_approved_count,10)=0 then v_bonus:=10; end if;

  update public.wallets
    set balance=balance+v_task.reward_per_completion+v_bonus,
        earned=earned+v_task.reward_per_completion+v_bonus,updated_at=now()
    where user_id=v_uid;
  if not found then raise exception 'محفظتك غير موجودة'; end if;

  insert into public.wallet_transactions(user_id,amount,reason,related_task_id)
    values(v_uid,v_task.reward_per_completion,'مكافأة إكمال مهمة تلقائياً عند العودة',v_task.id);
  if v_bonus>0 then
    insert into public.wallet_transactions(user_id,amount,reason,related_task_id)
      values(v_uid,v_bonus,'مكافأة إكمال 10 مهام',v_task.id);
  end if;

  update public.tasks
    set remaining_count=greatest(remaining_count-1,0),
        status=case when remaining_count-1<=0 then 'completed' else status end
    where id=v_task.id;
  return v_id;
end;
$$;
revoke all on function public.claim_task_auto_reward(uuid,text) from public,anon;
grant execute on function public.claim_task_auto_reward(uuid,text) to authenticated;

-- Owner promotional task: same automatic/idempotent reward policy.
create or replace function public.claim_owner_promo_auto_reward(p_promo_task_id uuid,p_return_note text default null)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_uid uuid:=auth.uid();
  v_promo public.owner_promo_tasks%rowtype;
  v_completion public.owner_promo_completions%rowtype;
  v_id uuid;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  select * into v_promo from public.owner_promo_tasks
    where id=p_promo_task_id and active=true for update;
  if not found then raise exception 'المهمة الترويجية غير متاحة حالياً'; end if;
  if v_promo.created_by=v_uid then raise exception 'لا يمكنك تنفيذ مهمتك الترويجية بنفسك'; end if;

  select * into v_completion from public.owner_promo_completions
    where promo_task_id=p_promo_task_id and worker_id=v_uid for update;
  if found then
    if v_completion.status='approved' then return v_completion.id; end if;
    if v_completion.status='rejected' then raise exception 'سبق رفض إنجاز هذه المهمة'; end if;
    update public.owner_promo_completions
      set status='approved',
          proof=coalesce(nullif(left(trim(coalesce(p_return_note,'')),1500),''),'عاد المستخدم من رابط المهمة'),
          reviewed_at=now()
      where id=v_completion.id;
    v_id:=v_completion.id;
  else
    insert into public.owner_promo_completions(promo_task_id,worker_id,status,proof,reviewed_at)
    values(p_promo_task_id,v_uid,'approved',
      coalesce(nullif(left(trim(coalesce(p_return_note,'')),1500),''),'عاد المستخدم من رابط المهمة'),now())
    returning id into v_id;
  end if;

  update public.wallets
    set balance=balance+v_promo.reward,earned=earned+v_promo.reward,updated_at=now()
    where user_id=v_uid;
  if not found then raise exception 'محفظتك غير موجودة'; end if;
  insert into public.wallet_transactions(user_id,amount,reason)
    values(v_uid,v_promo.reward,'مكافأة المهمة الترويجية تلقائياً عند العودة');
  return v_id;
end;
$$;
revoke all on function public.claim_owner_promo_auto_reward(uuid,text) from public,anon;
grant execute on function public.claim_owner_promo_auto_reward(uuid,text) to authenticated;

-- Keep owner-promo review lock order consistent: promo task first, completion second.
create or replace function public.review_owner_promo_completion(p_completion_id uuid,p_approve boolean)
returns boolean
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_uid uuid:=auth.uid();
  v_promo_id uuid;
  v_row public.owner_promo_completions%rowtype;
  v_promo public.owner_promo_tasks%rowtype;
begin
  if v_uid is null or not exists(select 1 from public.profiles where id=v_uid and role='admin') then
    raise exception 'ليس لديك صلاحية المراجعة';
  end if;
  select promo_task_id into v_promo_id
    from public.owner_promo_completions where id=p_completion_id;
  if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
  select * into v_promo from public.owner_promo_tasks where id=v_promo_id for update;
  if not found or v_promo.created_by<>v_uid then raise exception 'ليس لديك صلاحية المراجعة'; end if;
  select * into v_row from public.owner_promo_completions where id=p_completion_id for update;
  if not found then raise exception 'طلب الإنجاز غير موجود'; end if;
  if v_row.status<>'pending' then raise exception 'تمت مراجعة هذا الإنجاز سابقاً'; end if;
  if p_approve then
    update public.wallets
      set balance=balance+v_promo.reward,earned=earned+v_promo.reward,updated_at=now()
      where user_id=v_row.worker_id;
    if not found then raise exception 'محفظة المستخدم غير موجودة'; end if;
    insert into public.wallet_transactions(user_id,amount,reason)
      values(v_row.worker_id,v_promo.reward,'مكافأة المهمة الترويجية الخاصة بالمالك');
    update public.owner_promo_completions
      set status='approved',reviewed_at=now() where id=p_completion_id;
  else
    update public.owner_promo_completions
      set status='rejected',reviewed_at=now() where id=p_completion_id;
  end if;
  return true;
end;
$$;

-- Optional payer wallet/note and receipt image path.
alter table public.recharge_requests
  add column if not exists payer_wallet_or_note text,
  add column if not exists receipt_path text;

-- Replace admin listing RPC with a result that includes the new fields.
drop function if exists public.admin_list_recharge_requests();
create function public.admin_list_recharge_requests()
returns table(
  id uuid,user_id uuid,handle text,display_name text,phone text,
  coins integer,price_yer bigint,payment_method text,transfer_reference text,
  payer_wallet_or_note text,receipt_path text,status text,created_at timestamptz
)
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
  if not exists(select 1 from public.profiles where id=auth.uid() and role='admin') then
    raise exception 'ليس لديك صلاحية الإدارة';
  end if;
  return query
  select r.id,r.user_id,p.handle,p.display_name,c.phone,r.coins,r.price_yer,
    r.payment_method,r.transfer_reference,r.payer_wallet_or_note,r.receipt_path,r.status,r.created_at
  from public.recharge_requests r
  join public.profiles p on p.id=r.user_id
  left join public.user_contact_info c on c.user_id=r.user_id
  order by r.created_at desc;
end;
$$;
revoke all on function public.admin_list_recharge_requests() from public,anon;
grant execute on function public.admin_list_recharge_requests() to authenticated;

-- Keep the existing 3-argument RPC compatible; add the optional note in a 4-argument overload.
create or replace function public.create_recharge_request(
  p_package_id uuid,p_payment_method text,p_transfer_reference text,
  p_payer_wallet_or_note text
)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_uid uuid:=auth.uid();
  v_package public.coin_packages%rowtype;
  v_id uuid;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  if not exists(select 1 from public.user_contact_info where user_id=v_uid) then
    raise exception 'أضف رقم هاتفك الحقيقي واحفظه قبل شراء الباقة';
  end if;
  if p_payment_method not in ('جيب','جوالي') then raise exception 'طريقة الدفع غير صحيحة'; end if;
  if p_transfer_reference is not null and length(trim(p_transfer_reference))>200 then
    raise exception 'بيانات الحوالة طويلة جداً';
  end if;
  if p_payer_wallet_or_note is not null and length(trim(p_payer_wallet_or_note))>300 then
    raise exception 'الملاحظة طويلة جداً (الحد 300 حرف)';
  end if;
  select * into v_package from public.coin_packages where id=p_package_id and active=true;
  if not found then raise exception 'الباقة غير متاحة حالياً'; end if;
  insert into public.recharge_requests(
    user_id,package_id,coins,price_yer,payment_method,transfer_reference,payer_wallet_or_note
  ) values(
    v_uid,v_package.id,v_package.coins,v_package.price_yer,p_payment_method,
    nullif(trim(p_transfer_reference),''),nullif(trim(p_payer_wallet_or_note),'')
  ) returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.create_recharge_request(uuid,text,text,text) from public,anon;
grant execute on function public.create_recharge_request(uuid,text,text,text) to authenticated;

-- Private bucket: receipt images are never publicly addressable.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('recharge-receipts','recharge-receipts',false,5242880,array['image/jpeg','image/png','image/webp'])
on conflict(id) do update set public=false,file_size_limit=5242880,allowed_mime_types=array['image/jpeg','image/png','image/webp'];

drop policy if exists "users upload own recharge receipts" on storage.objects;
create policy "users upload own recharge receipts"
on storage.objects for insert to authenticated
with check (
  bucket_id='recharge-receipts'
  and (storage.foldername(name))[1]=auth.uid()::text
);
drop policy if exists "admins read recharge receipts" on storage.objects;
create policy "admins read recharge receipts"
on storage.objects for select to authenticated
using (
  bucket_id='recharge-receipts'
  and exists(select 1 from public.profiles where id=auth.uid() and role='admin')
);
drop policy if exists "users read own recharge receipts" on storage.objects;
create policy "users read own recharge receipts"
on storage.objects for select to authenticated
using (
  bucket_id='recharge-receipts'
  and (storage.foldername(name))[1]=auth.uid()::text
);

-- Attach only a path owned by the caller and belonging to their request.
create or replace function public.attach_recharge_receipt(p_request_id uuid,p_receipt_path text)
returns boolean
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare v_uid uuid:=auth.uid(); v_request public.recharge_requests%rowtype;
begin
  if v_uid is null then raise exception 'يجب تسجيل الدخول أولاً'; end if;
  if p_receipt_path is null or length(p_receipt_path)>500
     or split_part(p_receipt_path,'/',1)<>v_uid::text
     or split_part(p_receipt_path,'/',2)<>p_request_id::text then
    raise exception 'مسار صورة الإيصال غير صحيح';
  end if;
  select * into v_request from public.recharge_requests
    where id=p_request_id and user_id=v_uid for update;
  if not found then raise exception 'طلب الشحن غير موجود'; end if;
  if v_request.status<>'pending' then raise exception 'لا يمكن تعديل إيصال طلب تمت مراجعته'; end if;
  update public.recharge_requests set receipt_path=p_receipt_path where id=p_request_id;
  return true;
end;
$$;
revoke all on function public.attach_recharge_receipt(uuid,text) from public,anon;
grant execute on function public.attach_recharge_receipt(uuid,text) to authenticated;

commit;
