-- Fix ambiguous output-column references in the admin recharge request listing.
begin;

create or replace function public.admin_list_recharge_requests()
returns table(
  id uuid,
  user_id uuid,
  handle text,
  display_name text,
  phone text,
  coins integer,
  price_yer bigint,
  payment_method text,
  transfer_reference text,
  payer_wallet_or_note text,
  receipt_path text,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
  if not exists (
    select 1
    from public.profiles as admin_profile
    where admin_profile.id = auth.uid()
      and admin_profile.role = 'admin'
  ) then
    raise exception 'ليس لديك صلاحية الإدارة';
  end if;

  return query
  select
    recharge.id,
    recharge.user_id,
    profile.handle,
    profile.display_name,
    contact.phone,
    recharge.coins,
    recharge.price_yer,
    recharge.payment_method,
    recharge.transfer_reference,
    recharge.payer_wallet_or_note,
    recharge.receipt_path,
    recharge.status,
    recharge.created_at
  from public.recharge_requests as recharge
  join public.profiles as profile
    on profile.id = recharge.user_id
  left join public.user_contact_info as contact
    on contact.user_id = recharge.user_id
  order by recharge.created_at desc;
end;
$$;

revoke all on function public.admin_list_recharge_requests() from public, anon;
grant execute on function public.admin_list_recharge_requests() to authenticated;

commit;
