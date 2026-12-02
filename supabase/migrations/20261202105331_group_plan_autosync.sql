-- Group plans are shared catalogue data; personal rows and grades stay private.
-- Existing members are repaired lazily by sync_group_plan() on the next study
-- read. Never impersonate another user or backfill arbitrary archive years.
create function private.sync_current_group_plan() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid(); target_group text; course smallint;
  local_today date := (current_timestamp at time zone 'Asia/Almaty')::date;
  start_year integer; target_year text; active_semesters smallint[] := '{}';
  added integer := 0; pending integer := 0;
begin
  if uid is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  start_year := extract(year from local_today)::integer - case when extract(month from local_today) < 8 then 1 else 0 end;
  target_year := start_year::text || '-' || (start_year + 1)::text;

  -- One user's retries and profile group changes serialize on their own row.
  select p.group_id into target_group from public.profiles p where p.id = uid for update;
  if not found then raise exception 'Own profile unavailable' using errcode = '42501'; end if;
  if target_group is not null then
    select g.year into course from public.study_groups g where g.id = target_group for share;
    select coalesce(array_agg(s.number order by s.number), '{}'::smallint[]) into active_semesters
      from public.semesters s where s.is_active and s.number in (course * 2 - 1, course * 2);

    with ready as materialized (
      select i.subject_id, i.semester from public.study_plan_items i
      join public.subjects s on s.id = i.subject_id
      join public.semesters sm on sm.number = i.semester
      where i.group_id = target_group and i.semester = any(active_semesters)
        and s.archived_at is null and s.credits is not null and sm.is_active
      order by i.semester, i.subject_id
      for share of s, sm
    ), inserted as (
      insert into public.student_subjects(subject_id, academic_year, semester)
      select r.subject_id, target_year, r.semester from ready r
      on conflict (student_id, subject_id, academic_year, semester) do nothing returning id
    ) select count(*)::integer into added from inserted;

    select count(*)::integer into pending from public.study_plan_items i
    join public.subjects s on s.id = i.subject_id
    join public.semesters sm on sm.number = i.semester
    where i.group_id = target_group and i.semester = any(active_semesters)
      and sm.is_active and s.archived_at is null and s.credits is null
      and not exists (select 1 from public.student_subjects personal
        where personal.student_id = uid and personal.subject_id = i.subject_id
          and personal.academic_year = target_year and personal.semester = i.semester);
  end if;
  return jsonb_build_object('academic_year', target_year, 'group_id', target_group,
    'semesters', active_semesters, 'added_count', added, 'pending_count', pending);
end;
$$;

create function public.sync_group_plan() returns jsonb
language sql security invoker set search_path = '' as $$
  select private.sync_current_group_plan();
$$;

create function private.sync_own_profile_group_plan() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  -- Owner/admin SQL which edits someone else's profile must never impersonate
  -- that account. Its own next authenticated study read will perform the sync.
  if tg_table_schema = 'public' and tg_table_name = 'profiles' and tg_op = 'UPDATE'
    and new.id = auth.uid() and new.group_id is distinct from old.group_id then
    perform private.sync_current_group_plan();
  end if;
  return new;
end;
$$;
create trigger sync_own_profile_group_plan after update of group_id on public.profiles
  for each row execute function private.sync_own_profile_group_plan();

revoke all on function private.sync_current_group_plan(), private.sync_own_profile_group_plan(),
  public.sync_group_plan() from public, anon, authenticated;
-- Invoker wrappers need EXECUTE on the checked private entry. The schema stays
-- outside PostgREST; the entry has no user parameter and always checks auth.uid.
grant usage on schema private to authenticated;
grant execute on function private.sync_current_group_plan(), public.sync_group_plan() to authenticated;
notify pgrst, 'reload schema';
