begin;

create table public.gamification_ranking_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  ranking_enabled boolean not null default false
);

create table public.gamification_gpa_snapshots (
  snapshot_id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  recorded_at timestamptz not null default clock_timestamp(),
  gpa numeric,
  graded_credits bigint not null check (graded_credits >= 0),
  check ((gpa is null and graded_credits = 0)
    or (gpa is not null and gpa between 0 and 4 and graded_credits > 0))
);
create index gamification_gpa_snapshots_user_time
  on public.gamification_gpa_snapshots(user_id, recorded_at desc, snapshot_id desc);

revoke all on public.gamification_ranking_preferences, public.gamification_gpa_snapshots
  from public, anon, authenticated;
revoke all on sequence public.gamification_gpa_snapshots_snapshot_id_seq
  from public, anon, authenticated;
grant select on public.gamification_ranking_preferences, public.gamification_gpa_snapshots
  to authenticated;
alter table public.gamification_ranking_preferences enable row level security;
alter table public.gamification_gpa_snapshots enable row level security;
create policy ranking_preferences_read on public.gamification_ranking_preferences
  for select to authenticated using (user_id = (select auth.uid()));
create policy gpa_snapshots_read on public.gamification_gpa_snapshots
  for select to authenticated using (user_id = (select auth.uid()));

-- Only the migration owner and the checked table triggers can record history.
-- The invoker view is read as the definer, then restricted to the affected user.
create function private.capture_gpa_snapshot(target_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if target_user_id is null or not exists (select 1 from auth.users where id = target_user_id) then
    return;
  end if;
  insert into public.gamification_gpa_snapshots(user_id, gpa, graded_credits)
  select target_user_id,
    sum(grade_points * credits) / nullif(sum(credits) filter (where grade_points is not null), 0),
    coalesce(sum(credits) filter (where grade_points is not null), 0)
  from public.student_results where student_id = target_user_id;
end;
$$;

-- Transition tables observe the final statement result, rather than intermediate
-- row states of one batch insert/update/delete.
create function private.capture_assessment_gpa() returns trigger
language plpgsql security definer set search_path = '' as $$
declare target_user_id uuid;
begin
  if tg_table_schema <> 'public' or tg_table_name <> 'assessments' or tg_level <> 'STATEMENT' then
    raise exception 'Invalid GPA history trigger context' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    for target_user_id in
      select distinct s.student_id from new_assessments a
      join public.student_subjects s on s.id = a.student_subject_id
    loop
      perform private.capture_gpa_snapshot(target_user_id);
    end loop;
  elsif tg_op = 'UPDATE' then
    for target_user_id in
      select distinct s.student_id from (
        select student_subject_id from new_assessments
        union select student_subject_id from old_assessments
      ) a join public.student_subjects s on s.id = a.student_subject_id
    loop
      perform private.capture_gpa_snapshot(target_user_id);
    end loop;
  elsif tg_op = 'DELETE' then
    for target_user_id in
      select distinct s.student_id from old_assessments a
      join public.student_subjects s on s.id = a.student_subject_id
    loop
      perform private.capture_gpa_snapshot(target_user_id);
    end loop;
  else
    raise exception 'Unsupported GPA history operation' using errcode = '42501';
  end if;
  return null;
end;
$$;

create function private.capture_deleted_subject_gpa() returns trigger
language plpgsql security definer set search_path = '' as $$
declare target_user_id uuid;
begin
  if tg_table_schema <> 'public' or tg_table_name <> 'student_subjects'
    or tg_op <> 'DELETE' or tg_level <> 'STATEMENT' then
    raise exception 'Invalid GPA history trigger context' using errcode = '42501';
  end if;
  for target_user_id in select distinct student_id from deleted_subjects
  loop
    perform private.capture_gpa_snapshot(target_user_id);
  end loop;
  return null;
end;
$$;

create trigger gamification_assessment_insert after insert on public.assessments
  referencing new table as new_assessments
  for each statement execute function private.capture_assessment_gpa();
create trigger gamification_assessment_update after update on public.assessments
  referencing old table as old_assessments new table as new_assessments
  for each statement execute function private.capture_assessment_gpa();
create trigger gamification_assessment_delete after delete on public.assessments
  referencing old table as old_assessments
  for each statement execute function private.capture_assessment_gpa();
create trigger gamification_subject_delete after delete on public.student_subjects
  referencing old table as deleted_subjects
  for each statement execute function private.capture_deleted_subject_gpa();

-- Existing grades establish one real starting observation. No earlier GPA is
-- inferred and no user is enrolled into the leaderboard by this backfill.
insert into public.gamification_gpa_snapshots(user_id, gpa, graded_credits)
select student_id, sum(grade_points * credits) / sum(credits), sum(credits)
from public.student_results where grade_points is not null group by student_id;

create function private.gamification_home() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  observed_at timestamptz := statement_timestamp();
  response jsonb;
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  with factual as (
    select r.student_id,
      sum(r.grade_points * r.credits) / nullif(sum(r.credits) filter (where r.grade_points is not null), 0) as gpa,
      coalesce(sum(r.credits) filter (where r.grade_points is not null), 0) as graded_credits,
      coalesce(sum(r.grade_points * r.credits) =
        4 * sum(r.credits) filter (where r.grade_points is not null), false) as perfect_gpa
    from public.student_results r
    where r.student_id = actor or exists (
      select 1 from public.gamification_ranking_preferences p
      where p.user_id = r.student_id and p.ranking_enabled
    )
    group by r.student_id
  ), metrics as (
    select p.id as user_id,
      coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'Студент') as display_name,
      g.name as group_name, u.name as university_name,
      coalesce(preference.ranking_enabled, false) as ranking_enabled,
      f.gpa, coalesce(f.graded_credits, 0) as graded_credits,
      coalesce(f.perfect_gpa, false) as perfect_gpa,
      case when f.gpa is not null and baseline.snapshot_id <> latest.snapshot_id
        then f.gpa - baseline.gpa end as growth,
      case when f.gpa is not null and baseline.snapshot_id <> latest.snapshot_id
        then baseline.gpa end as baseline_gpa,
      history.started_at as history_started_at
    from public.profiles p
    left join public.gamification_ranking_preferences preference on preference.user_id = p.id
    left join factual f on f.student_id = p.id
    left join public.study_groups g on g.id = p.group_id
    left join public.programs program on program.id = g.program_id
    left join public.universities u on u.id = program.university_id
    left join lateral (
      select min(s.recorded_at) as started_at from public.gamification_gpa_snapshots s
      where s.user_id = p.id and s.gpa is not null
    ) history on true
    left join lateral (
      select s.snapshot_id from public.gamification_gpa_snapshots s
      where s.user_id = p.id and s.gpa is not null and s.recorded_at <= observed_at
      order by s.recorded_at desc, s.snapshot_id desc limit 1
    ) latest on true
    left join lateral (
      select candidate.snapshot_id, candidate.gpa from (
        (select s.snapshot_id, s.gpa, 0 as priority, s.recorded_at
         from public.gamification_gpa_snapshots s
         where s.user_id = p.id and s.gpa is not null
           and s.recorded_at <= observed_at - interval '30 days'
         order by s.recorded_at desc, s.snapshot_id desc limit 1)
        union all
        (select s.snapshot_id, s.gpa, 1 as priority, s.recorded_at
         from public.gamification_gpa_snapshots s
         where s.user_id = p.id and s.gpa is not null
           and s.recorded_at > observed_at - interval '30 days' and s.recorded_at <= observed_at
         order by s.recorded_at, s.snapshot_id limit 1)
      ) candidate order by candidate.priority limit 1
    ) baseline on true
    where p.id = actor or preference.ranking_enabled
  ), gpa_ranking as (
    select m.*, row_number() over (order by gpa desc, graded_credits desc, user_id) as rank
    from metrics m where ranking_enabled and gpa is not null
    order by gpa desc, graded_credits desc, user_id limit 100
  ), growth_ranking as (
    select m.*, row_number() over (order by growth desc, gpa desc, user_id) as rank
    from metrics m where ranking_enabled and growth > 0
    order by growth desc, gpa desc, user_id limit 100
  )
  select jsonb_build_object(
    'period_days', 30,
    'me', (select jsonb_build_object(
      'user_id', user_id, 'display_name', display_name, 'ranking_enabled', ranking_enabled,
      'gpa', gpa, 'graded_credits', graded_credits, 'perfect_gpa', perfect_gpa,
      'growth', growth, 'baseline_gpa', baseline_gpa, 'history_started_at', history_started_at
    ) from metrics where user_id = actor),
    'rankings', jsonb_build_object(
      'gpa', coalesce((select jsonb_agg(jsonb_build_object(
        'rank', rank, 'user_id', user_id, 'display_name', display_name,
        'group_name', group_name, 'university_name', university_name,
        'gpa', gpa, 'graded_credits', graded_credits, 'perfect_gpa', perfect_gpa,
        'growth', growth, 'baseline_gpa', baseline_gpa
      ) order by rank) from gpa_ranking), '[]'::jsonb),
      'growth', coalesce((select jsonb_agg(jsonb_build_object(
        'rank', rank, 'user_id', user_id, 'display_name', display_name,
        'group_name', group_name, 'university_name', university_name,
        'gpa', gpa, 'graded_credits', graded_credits, 'perfect_gpa', perfect_gpa,
        'growth', growth, 'baseline_gpa', baseline_gpa
      ) order by rank) from growth_ranking), '[]'::jsonb)
    )
  ) into response;
  return response;
end;
$$;

create function private.gamification_set_ranking(p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'Ranking consent is required' using errcode = '22004';
  end if;
  insert into public.gamification_ranking_preferences(user_id, ranking_enabled)
    values (actor, p_enabled)
    on conflict (user_id) do update set ranking_enabled = excluded.ranking_enabled;
  return private.gamification_home();
end;
$$;

create function public.gamification_home() returns jsonb
language sql security invoker set search_path = '' as $$
  select private.gamification_home();
$$;
create function public.gamification_set_ranking(p_enabled boolean) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.gamification_set_ranking(p_enabled);
$$;

revoke all on function private.capture_gpa_snapshot(uuid), private.capture_assessment_gpa(),
  private.capture_deleted_subject_gpa(), private.gamification_home(),
  private.gamification_set_ranking(boolean), public.gamification_home(),
  public.gamification_set_ranking(boolean) from public, anon, authenticated;
grant execute on function private.gamification_home(), private.gamification_set_ranking(boolean),
  public.gamification_home(), public.gamification_set_ranking(boolean) to authenticated;

commit;
