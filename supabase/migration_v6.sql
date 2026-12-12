-- Wateeno Boost migration v6: global announcements and in-app notifications.
begin;

create table if not exists public.app_announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(trim(title)) between 3 and 100),
  body text not null check (char_length(trim(body)) between 3 and 1000),
  target_url text,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  active boolean not null default true
);

create index if not exists app_announcements_active_created_idx
  on public.app_announcements(active, created_at desc);

alter table public.app_announcements enable row level security;
drop policy if exists "authenticated users read active announcements" on public.app_announcements;
create policy "authenticated users read active announcements"
  on public.app_announcements for select to authenticated using (active = true);
grant select on public.app_announcements to authenticated;
revoke insert, update, delete on public.app_announcements from anon, authenticated;

create or replace function public.admin_send_announcement(
  p_title text,
  p_body text,
  p_target_url text default null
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

  insert into public.app_announcements(title, body, target_url, created_by)
  values (trim(p_title), trim(p_body), v_url, v_uid)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.admin_send_announcement(text, text, text) from public, anon;
grant execute on function public.admin_send_announcement(text, text, text) to authenticated;

-- Enable realtime delivery while the app is open.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'app_announcements'
  ) then
    alter publication supabase_realtime add table public.app_announcements;
  end if;
end $$;

commit;
