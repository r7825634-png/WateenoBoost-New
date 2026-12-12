-- Wateeno Boost migration v9
-- Automatically remove reviewed recharge receipt images while retaining financial records.
begin;

-- Storage deletion is allowed only to admins and only after the linked request
-- has reached a final decision (approved or rejected).
drop policy if exists "admins delete reviewed recharge receipts" on storage.objects;
create policy "admins delete reviewed recharge receipts"
on storage.objects for delete to authenticated
using (
  bucket_id='recharge-receipts'
  and exists (
    select 1
    from public.recharge_requests as recharge
    where recharge.receipt_path=storage.objects.name
      and recharge.status in ('approved','rejected')
  )
  and exists (
    select 1
    from public.profiles as admin_profile
    where admin_profile.id=auth.uid()
      and admin_profile.role='admin'
  )
);

-- Clear the database pointer only after the storage object was successfully removed.
-- The request, decision, reviewer, wallet balance and transaction history remain intact.
create or replace function public.admin_clear_recharge_receipt(p_request_id uuid)
returns boolean
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_uid uuid:=auth.uid();
  v_request public.recharge_requests%rowtype;
begin
  if v_uid is null or not exists (
    select 1
    from public.profiles as admin_profile
    where admin_profile.id=v_uid
      and admin_profile.role='admin'
  ) then
    raise exception 'ليس لديك صلاحية حذف صورة الإيصال';
  end if;

  select *
  into v_request
  from public.recharge_requests as recharge
  where recharge.id=p_request_id
  for update;

  if not found then
    raise exception 'طلب الشحن غير موجود';
  end if;

  if v_request.status not in ('approved','rejected') then
    raise exception 'لا يمكن حذف صورة طلب لم تتم مراجعته';
  end if;

  update public.recharge_requests as recharge
  set receipt_path=null
  where recharge.id=p_request_id;

  return true;
end;
$$;

revoke all on function public.admin_clear_recharge_receipt(uuid) from public,anon;
grant execute on function public.admin_clear_recharge_receipt(uuid) to authenticated;

commit;
