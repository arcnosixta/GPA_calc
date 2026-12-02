begin;

-- The former consent covered a different (cumulative, 30-day) metric. Weekly
-- publication is a separate explicit opt-in, including for existing accounts.
alter table public.gamification_ranking_preferences
  add column weekly_ranking_enabled boolean not null default false;

create index student_subjects_weekly_ranking_period
  on public.student_subjects(academic_year, semester, student_id);

-- Kept closed to clients; the timestamp argument permits deterministic calendar
-- tests without exposing a client-controlled server clock in either public RPC.
create function private.weekly_ranking_calendar(p_observed_at timestamptz)
returns table(academic_year text, term integer)
language sql stable security invoker set search_path = '' as $$
  with local_date as (
    select (p_observed_at at time zone 'Asia/Almaty')::date as day
  ), year_start as (
    select extract(year from day)::integer - case when extract(month from day) < 8 then 1 else 0 end as year,
      case when extract(month from day) >= 8 then 1 else 2 end as term
    from local_date
  )
  select year::text || '-' || (year + 1)::text, term from year_start;
$$;

create function private.weekly_gamification_home(
  p_academic_year text default null, p_term integer default null, p_week integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  selected_year text;
  selected_term integer;
  selected_week integer;
  response jsonb;
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  select coalesce(p_academic_year, c.academic_year), coalesce(p_term, c.term)
    into selected_year, selected_term
    from private.weekly_ranking_calendar(statement_timestamp()) c;
  if not private.valid_academic_year(selected_year) or selected_term not in (1, 2)
    or (p_week is not null and p_week not between 1 and 14) then
    raise exception 'Choose a valid academic year, term and week (1–14)' using errcode = '22023';
  end if;

  -- Prefer the caller's latest complete week, then the latest published week.
  -- A hidden account never determines another user's default selection.
  select coalesce(p_week,
    max(w.week_number) filter (where s.student_id = actor),
    max(w.week_number) filter (where preference.weekly_ranking_enabled), 1)
  into selected_week
  from public.student_subjects s
  join public.weekly_assessments w on w.student_subject_id = s.id
  left join public.gamification_ranking_preferences preference on preference.user_id = s.student_id
  where s.academic_year = selected_year and (s.semester % 2) = (2 - selected_term)
    and s.credits > 0 and w.lecture is not null and w.practice is not null and w.srsp is not null
    and (s.student_id = actor or preference.weekly_ranking_enabled);

  with weekly_scores as (
    select s.id, s.student_id, s.credits, w.week_number,
      -- For nonnegative marks, this is exact half-up rounding of mean(3).
      -- Avoid a rounded numeric division crossing a grade boundary near .5.
      public.grade_from_score(div(w.lecture + w.practice + w.srsp + 1.5, 3)::integer) as grade
    from public.student_subjects s
    join public.weekly_assessments w on w.student_subject_id = s.id
    where s.academic_year = selected_year and (s.semester % 2) = (2 - selected_term)
      and s.credits > 0 and w.week_number in (selected_week, selected_week - 1)
      and w.lecture is not null and w.practice is not null and w.srsp is not null
      and (s.student_id = actor or exists (
        select 1 from public.gamification_ranking_preferences preference
        where preference.user_id = s.student_id and preference.weekly_ranking_enabled
      ))
  ), points as (
    select weekly_scores.*, case grade
      when 'A' then 4.00 when 'A−' then 3.67 when 'B+' then 3.33 when 'B' then 3.00
      when 'B−' then 2.67 when 'C+' then 2.33 when 'C' then 2.00 when 'C−' then 1.67
      when 'D+' then 1.33 when 'D' then 1.00 when 'FX' then 0.50 when 'F' then 0.00 end as grade_points
    from weekly_scores
  ), factual as (
    select student_id, sum(grade_points * credits) as numerator,
      sum(credits) as graded_credits, count(*) as graded_subjects
    from points where week_number = selected_week group by student_id
  ), paired as (
    select current.student_id, sum(current.grade_points * current.credits) as current_numerator,
      sum(previous.grade_points * current.credits) as previous_numerator,
      sum(current.credits) as comparison_credits, count(*) as compared_subjects
    from points current join points previous
      on previous.id = current.id and previous.week_number = selected_week - 1
    where current.week_number = selected_week group by current.student_id
  ), metrics as (
    select p.id as user_id,
      coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'Студент') as display_name,
      g.name as group_name, university.name as university_name,
      coalesce(preference.weekly_ranking_enabled, false) as ranking_enabled,
      f.numerator / nullif(f.graded_credits, 0) as gpa,
      coalesce(f.graded_credits, 0) as graded_credits, coalesce(f.graded_subjects, 0) as graded_subjects,
      coalesce(f.numerator = 4 * f.graded_credits, false) as perfect_gpa,
      (paired.current_numerator - paired.previous_numerator) / nullif(paired.comparison_credits, 0) as growth,
      paired.previous_numerator / nullif(paired.comparison_credits, 0) as baseline_gpa,
      paired.current_numerator / nullif(paired.comparison_credits, 0) as comparison_gpa,
      coalesce(paired.comparison_credits, 0) as comparison_credits,
      coalesce(paired.compared_subjects, 0) as compared_subjects
    from public.profiles p
    left join public.gamification_ranking_preferences preference on preference.user_id = p.id
    left join factual f on f.student_id = p.id
    left join paired on paired.student_id = p.id
    left join public.study_groups g on g.id = p.group_id
    left join public.programs program on program.id = g.program_id
    left join public.universities university on university.id = program.university_id
    where p.id = actor or preference.weekly_ranking_enabled
  ), gpa_ranking as (
    select m.*, row_number() over (order by gpa desc, graded_credits desc, user_id) as rank
    from metrics m where ranking_enabled and gpa is not null
    order by gpa desc, graded_credits desc, user_id limit 100
  ), growth_ranking as (
    select m.*, row_number() over (order by growth desc, comparison_gpa desc, comparison_credits desc, user_id) as rank
    from metrics m where ranking_enabled and growth > 0
    order by growth desc, comparison_gpa desc, comparison_credits desc, user_id limit 100
  )
  select jsonb_build_object(
    'basis', 'weekly_v1',
    'period', jsonb_build_object('academic_year', selected_year, 'term', selected_term,
      'week', selected_week, 'previous_week', case when selected_week > 1 then selected_week - 1 end),
    'me', (select jsonb_build_object(
      'user_id', user_id, 'display_name', display_name, 'ranking_enabled', ranking_enabled,
      'gpa', gpa, 'graded_credits', graded_credits, 'graded_subjects', graded_subjects, 'perfect_gpa', perfect_gpa,
      'growth', growth, 'baseline_gpa', baseline_gpa, 'comparison_gpa', comparison_gpa,
      'comparison_credits', comparison_credits, 'compared_subjects', compared_subjects
    ) from metrics where user_id = actor),
    'rankings', jsonb_build_object(
      'gpa', coalesce((select jsonb_agg(jsonb_build_object(
        'rank', rank, 'user_id', user_id, 'display_name', display_name,
        'group_name', group_name, 'university_name', university_name,
        'gpa', gpa, 'graded_credits', graded_credits, 'graded_subjects', graded_subjects, 'perfect_gpa', perfect_gpa,
        'growth', growth, 'baseline_gpa', baseline_gpa, 'comparison_gpa', comparison_gpa,
        'comparison_credits', comparison_credits, 'compared_subjects', compared_subjects
      ) order by rank) from gpa_ranking), '[]'::jsonb),
      'growth', coalesce((select jsonb_agg(jsonb_build_object(
        'rank', rank, 'user_id', user_id, 'display_name', display_name,
        'group_name', group_name, 'university_name', university_name,
        'gpa', gpa, 'graded_credits', graded_credits, 'graded_subjects', graded_subjects, 'perfect_gpa', perfect_gpa,
        'growth', growth, 'baseline_gpa', baseline_gpa, 'comparison_gpa', comparison_gpa,
        'comparison_credits', comparison_credits, 'compared_subjects', compared_subjects
      ) order by rank) from growth_ranking), '[]'::jsonb)
    )
  ) into response;
  return response;
end;
$$;

create function private.weekly_gamification_set_ranking(
  p_enabled boolean, p_academic_year text default null, p_term integer default null, p_week integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'Weekly ranking consent is required' using errcode = '22004';
  end if;
  insert into public.gamification_ranking_preferences(user_id, weekly_ranking_enabled)
    values (actor, p_enabled)
    on conflict (user_id) do update set weekly_ranking_enabled = excluded.weekly_ranking_enabled;
  return private.weekly_gamification_home(p_academic_year, p_term, p_week);
end;
$$;

create function public.weekly_gamification_home(
  p_academic_year text default null, p_term integer default null, p_week integer default null
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.weekly_gamification_home(p_academic_year, p_term, p_week);
$$;
create function public.weekly_gamification_set_ranking(
  p_enabled boolean, p_academic_year text default null, p_term integer default null, p_week integer default null
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.weekly_gamification_set_ranking(p_enabled, p_academic_year, p_term, p_week);
$$;

revoke all on function private.weekly_ranking_calendar(timestamptz),
  private.weekly_gamification_home(text, integer, integer), private.weekly_gamification_set_ranking(boolean, text, integer, integer),
  public.weekly_gamification_home(text, integer, integer), public.weekly_gamification_set_ranking(boolean, text, integer, integer)
  from public, anon, authenticated;
grant execute on function private.weekly_gamification_home(text, integer, integer),
  private.weekly_gamification_set_ranking(boolean, text, integer, integer),
  public.weekly_gamification_home(text, integer, integer), public.weekly_gamification_set_ranking(boolean, text, integer, integer)
  to authenticated;

notify pgrst, 'reload schema';
commit;
