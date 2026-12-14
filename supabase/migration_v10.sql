-- Wateeno Boost migration v10
-- Clear completion notes/proofs and prevent storing them again.
-- Minimal completion rows remain solely to prevent duplicate task rewards.
begin;
create or replace function public.clear_task_completion_details()
returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  new.note := null;
  return new;
end;
$$;
drop trigger if exists clear_task_completion_details_trigger on public.task_completions;
create trigger clear_task_completion_details_trigger
before insert or update on public.task_completions
for each row execute function public.clear_task_completion_details();

create or replace function public.clear_owner_promo_completion_details()
returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  new.proof := null;
  return new;
end;
$$;
drop trigger if exists clear_owner_promo_completion_details_trigger on public.owner_promo_completions;
create trigger clear_owner_promo_completion_details_trigger
before insert or update on public.owner_promo_completions
for each row execute function public.clear_owner_promo_completion_details();

update public.task_completions set note = null where note is not null;
update public.owner_promo_completions set proof = null where proof is not null;
commit;
