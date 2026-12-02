begin;

-- Hold writes to real results until the new capture path and the backfill commit together.
lock table public.student_subjects, public.assessments, public.weekly_gradebooks,
  public.weekly_assessments in share row exclusive mode;
-- A live duel can update two wallets in player order. Finish game and shop
-- writes before the backfill starts holding wallet rows for several accounts.
lock table private.quiz_wallets in share row exclusive mode;

create table private.gpa_xp_rewards (
  user_id uuid not null references auth.users(id) on delete cascade,
  milestone_key text not null,
  xp integer not null,
  gpa numeric not null check (gpa between 0 and 4),
  graded_credits bigint not null check (graded_credits > 0),
  awarded_at timestamptz not null default clock_timestamp(),
  primary key (user_id, milestone_key),
  check ((milestone_key, xp) in (('2', 50), ('3', 100), ('3.5', 150), ('4', 200)))
);

alter table private.gpa_xp_rewards enable row level security;
revoke all on private.gpa_xp_rewards from public, anon, authenticated;

create function private.gpa_xp_milestones()
returns table (milestone_key text, threshold numeric, xp integer)
language sql immutable set search_path = '' as $$
  values ('2', 2.0, 50), ('3', 3.0, 100), ('3.5', 3.5, 150), ('4', 4.0, 200);
$$;

create function private.award_gpa_xp(target_user_id uuid, weighted_grade_points numeric, graded_credit_count bigint)
returns void language sql volatile set search_path = '' as $$
  with earned as (
    insert into private.gpa_xp_rewards (user_id, milestone_key, xp, gpa, graded_credits)
    select target_user_id, m.milestone_key, m.xp,
      weighted_grade_points / nullif(graded_credit_count, 0), graded_credit_count
    from private.gpa_xp_milestones() m
    where graded_credit_count > 0
      -- Compare the exact numerator with the threshold times the denominator.
      and ((m.milestone_key <> '4' and weighted_grade_points >= m.threshold * graded_credit_count)
        or (m.milestone_key = '4' and weighted_grade_points = 4 * graded_credit_count::numeric))
    order by m.threshold
    on conflict (user_id, milestone_key) do nothing
    returning user_id, xp
  )
  insert into private.quiz_wallets (user_id, xp)
  select user_id, sum(xp) from earned group by user_id
  on conflict (user_id) do update set xp = quiz_wallets.xp + excluded.xp;
$$;

create or replace function private.capture_gpa_snapshot(target_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  weighted_grade_points numeric;
  graded_credit_count bigint;
begin
  if target_user_id is null or not exists (select 1 from auth.users where id = target_user_id) then
    return;
  end if;
  -- Retain the history lock, so another committed subject save is visible to
  -- the aggregate below and history and XP use the same factual result.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('scholarpath:gpa:' || target_user_id::text, 0)
  );
  select sum(r.grade_points * r.credits), coalesce(sum(r.credits), 0)
  into weighted_grade_points, graded_credit_count
  from public.student_results r
  where r.student_id = target_user_id and r.grade_points is not null;

  insert into public.gamification_gpa_snapshots (user_id, gpa, graded_credits)
  values (target_user_id, weighted_grade_points / nullif(graded_credit_count, 0), graded_credit_count);
  perform private.award_gpa_xp(target_user_id, weighted_grade_points, graded_credit_count);
end;
$$;

-- Backfill the current result once, without inserting ranking history.
do $$
declare factual record;
begin
  for factual in
    select r.student_id, sum(r.grade_points * r.credits) as points, sum(r.credits) as credits
    from public.student_results r
    where r.grade_points is not null
    group by r.student_id
    order by r.student_id
  loop
    perform private.award_gpa_xp(factual.student_id, factual.points, factual.credits);
  end loop;
end;
$$;

create function private.experience_summary() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  response jsonb;
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Требуется вход.' using errcode = '42501';
  end if;
  with factual as (
    select sum(r.grade_points * r.credits) / nullif(sum(r.credits), 0) as gpa,
      coalesce(sum(r.credits), 0) as credits
    from public.student_results r
    where r.student_id = actor and r.grade_points is not null
  ), milestones as (
    select jsonb_agg(jsonb_build_object('milestone_key', m.milestone_key,
        'threshold', m.threshold, 'xp', m.xp, 'awarded_at', r.awarded_at) order by m.threshold) as items,
      coalesce(sum(r.xp), 0) as xp
    from private.gpa_xp_milestones() m
    left join private.gpa_xp_rewards r on r.user_id = actor and r.milestone_key = m.milestone_key
  ), balances as (
    select coalesce((select w.xp from private.quiz_wallets w where w.user_id = actor), 0) as total_xp,
      coalesce((select sum(r.xp) from private.quiz_rewards r where r.user_id = actor), 0) as quiz_journal_xp
  )
  select jsonb_build_object(
    'user_id', actor,
    'total_xp', balances.total_xp,
    -- A deleted opponent's match cascades its quiz journal rows. Earned game XP
    -- remains in the survivor's wallet, where quiz and GPA are the only XP sources.
    'quiz_xp', greatest(balances.quiz_journal_xp, balances.total_xp - milestones.xp),
    'gpa_xp', milestones.xp,
    'current_gpa', factual.gpa,
    'graded_credits', factual.credits,
    'milestones', milestones.items)
  into response from factual cross join milestones cross join balances;

  if (response ->> 'total_xp')::numeric <> (response ->> 'quiz_xp')::numeric + (response ->> 'gpa_xp')::numeric then
    raise exception 'История начислений не совпадает с балансом опыта.' using errcode = '23514';
  end if;
  return response;
end;
$$;

create function public.experience_summary() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select private.experience_summary();
$$;

revoke all on function private.gpa_xp_milestones(), private.award_gpa_xp(uuid, numeric, bigint),
  private.capture_gpa_snapshot(uuid), private.experience_summary(), public.experience_summary()
  from public, anon, authenticated;
grant execute on function private.experience_summary(), public.experience_summary() to authenticated;

notify pgrst, 'reload schema';

commit;
