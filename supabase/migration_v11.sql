-- Wateeno Boost migration v11: announcement expiry and floating announcement duration.
begin;

alter table public.app_announcements
  add column if not exists expires_at timestamptz;

-- Existing announcements receive the default 24-hour lifetime.
update public.app_announcements
set expires_at = created_at + interval '24 hours'
where expires_at is null;

create index if not exists app_announcements_active_expiry_created_idx
  on public.app_announcements(active, expires_at, created_at desc);

drop policy if exists "authenticated users read active announcements" on public.app_announcements;
create policy "authenticated users read active announcements"
  on public.app_announcements
  for select
  to authenticated
  using (
    active = true
    and (expires_at is null or expires_at > now())
  );

-- Replace the previous RPC signature with one that accepts a duration in hours.
drop function if exists public.admin_send_announcement(text, text, text);
drop function if exists public.admin_send_announcement(text, text, text, integer);

create function public.admin_send_announcement(
  p_title text,
  p_body text,
  p_target_url text default null,
  p_duration_hours integer default 24
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_url text := nullif(trim(coalesce(p_target_url, '')), '');
begin
  if v_uid is null or not exists (
    select 1 from public.profiles where id = v_uid and role = 'admin'
  ) then
    raise exception 'هذه الميزة مخصصة للمالك أو المطور فقط';
  end if;

  if p_title is null or char_length(trim(p_title)) not between 3 and 100 then
    raise exception 'عنوان الإشعار يجب أن يكون بين 3 و100 حرف';
  end if;

  if p_body is null or char_length(trim(p_body)) not between 3 and 1000 then
    raise exception 'نص الإشعار يجب أن يكون بين 3 و1000 حرف';
  end if;

  if v_url is not null and v_url !~* '^https?://' then
    raise exception 'رابط الإشعار يجب أن يبدأ بـ https:// أو http://';
  end if;

  if p_duration_hours is null or p_duration_hours not between 1 and 720 then
    raise exception 'مدة الإعلان يجب أن تكون من ساعة إلى 720 ساعة';
  end if;

  insert into public.app_announcements(title, body, target_url, created_by, expires_at)
  values (
    trim(p_title),
    trim(p_body),
    v_url,
    v_uid,
    now() + make_interval(hours => p_duration_hours)
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.admin_send_announcement(text, text, text, integer) from public, anon;
grant execute on function public.admin_send_announcement(text, text, text, integer) to authenticated;

commit;
