begin;

-- Install after the existing GPA-XP ledger and the weekly ranking migration.
-- Preserve all earned rewards, coins, purchases and game XP.
lock table public.student_subjects, public.assessments, public.weekly_gradebooks,
  public.weekly_assessments in share row exclusive mode;
lock table private.quiz_wallets in share row exclusive mode;

create function private.weekly_gpa_totals(target_user_id uuid, p_academic_year text, p_term integer)
returns table(week integer, weighted_grade_points numeric, graded_credits bigint)
language sql stable security invoker set search_path = '' as $$
  with scores as (
    select w.week_number, s.credits,
      public.grade_from_score(div(w.lecture + w.practice + w.srsp + 1.5, 3)::integer) as grade
    from public.student_subjects s
    join public.weekly_assessments w on w.student_subject_id = s.id
    where s.student_id = target_user_id and s.academic_year = p_academic_year
      and (s.semester % 2) = (2 - p_term) and s.credits > 0
      and w.lecture is not null and w.practice is not null and w.srsp is not null
  ), points as (
    select scores.*, case grade
      when 'A' then 4.00 when 'A−' then 3.67 when 'B+' then 3.33 when 'B' then 3.00
      when 'B−' then 2.67 when 'C+' then 2.33 when 'C' then 2.00 when 'C−' then 1.67
      when 'D+' then 1.33 when 'D' then 1.00 when 'FX' then 0.50 when 'F' then 0.00 end as points
    from scores
  )
  select week_number::integer, sum(points * credits), sum(credits)::bigint
  from points group by week_number;
$$;

create function private.award_weekly_gpa_xp(target_user_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare calendar record; factual record;
begin
  -- Also protects the installation backfill. The capture caller already owns
  -- this same re-entrant transaction lock before its final-history aggregate.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('scholarpath:gpa:' || target_user_id::text, 0)
  );
  select * into calendar from private.weekly_ranking_calendar(statement_timestamp());
  for factual in
    select * from private.weekly_gpa_totals(target_user_id, calendar.academic_year, calendar.term) order by week
  loop
    -- The existing ledger key (user,milestone) enforces the same lifetime cap
    -- of 50+100+150+200=500. A later week cannot award an earned threshold twice.
    perform private.award_gpa_xp(target_user_id, factual.weighted_grade_points, factual.graded_credits);
  end loop;
end;
$$;

create or replace function private.capture_gpa_snapshot(target_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare weighted_grade_points numeric; graded_credit_count bigint;
begin
  if target_user_id is null or not exists (select 1 from auth.users where id = target_user_id) then return; end if;
  -- Keep the lock BEFORE every aggregate: concurrent saves of different
  -- subjects must see the preceding commit when constructing history and XP.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('scholarpath:gpa:' || target_user_id::text, 0)
  );
  select sum(r.grade_points * r.credits), coalesce(sum(r.credits), 0)
    into weighted_grade_points, graded_credit_count
    from public.student_results r where r.student_id = target_user_id and r.grade_points is not null;
  insert into public.gamification_gpa_snapshots(user_id, gpa, graded_credits)
    values (target_user_id, weighted_grade_points / nullif(graded_credit_count, 0), graded_credit_count);
  -- New GPA rewards are based on confirmed weekly scores. The historical final
  -- snapshot remains factual history; prior ledger awards remain untouched.
  perform private.award_weekly_gpa_xp(target_user_id);
end;
$$;

-- Existing completed weeks qualify once on rollout, without inventing earlier
-- grade history or changing anyone's publication consent.
do $$
declare target_user_id uuid;
begin
  for target_user_id in
    select distinct s.student_id from public.student_subjects s
    join public.weekly_assessments w on w.student_subject_id = s.id
    cross join private.weekly_ranking_calendar(statement_timestamp()) calendar
    where s.academic_year = calendar.academic_year and (s.semester % 2) = (2 - calendar.term)
      and w.lecture is not null and w.practice is not null and w.srsp is not null
    order by s.student_id
  loop
    perform private.award_weekly_gpa_xp(target_user_id);
  end loop;
end;
$$;

create or replace function private.experience_summary() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); response jsonb;
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Требуется вход.' using errcode = '42501';
  end if;
  with calendar as (
    select * from private.weekly_ranking_calendar(statement_timestamp())
  ), factual as (
    select calendar.academic_year, calendar.term, latest.week,
      latest.weighted_grade_points / nullif(latest.graded_credits, 0) as gpa,
      coalesce(latest.graded_credits, 0) as credits
    from calendar left join lateral (
      select * from private.weekly_gpa_totals(actor, calendar.academic_year, calendar.term)
      order by week desc limit 1
    ) latest on true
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
    'user_id', actor, 'basis', 'weekly_v1', 'academic_year', factual.academic_year,
    'term', factual.term, 'week', factual.week,
    'total_xp', balances.total_xp,
    'quiz_xp', greatest(balances.quiz_journal_xp, balances.total_xp - milestones.xp),
    'gpa_xp', milestones.xp, 'current_gpa', factual.gpa,
    'graded_credits', factual.credits, 'milestones', milestones.items)
  into response from factual cross join milestones cross join balances;
  if (response ->> 'total_xp')::numeric <> (response ->> 'quiz_xp')::numeric + (response ->> 'gpa_xp')::numeric then
    raise exception 'История начислений не совпадает с балансом опыта.' using errcode = '23514';
  end if;
  return response;
end;
$$;

revoke all on function private.weekly_gpa_totals(uuid, text, integer), private.award_weekly_gpa_xp(uuid),
  private.capture_gpa_snapshot(uuid), private.experience_summary()
  from public, anon, authenticated, service_role;
grant execute on function private.experience_summary() to authenticated;

notify pgrst, 'reload schema';
commit;
