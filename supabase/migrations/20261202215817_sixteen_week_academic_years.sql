begin;

-- One server-owned academic-year catalogue. Keep existing identifiers so all
-- historical personal snapshots and published calendar references remain valid.
create table public.academic_years (
  id text primary key check (private.valid_academic_year(id)),
  label text not null check (length(btrim(label)) between 1 and 120),
  starts_on date not null,
  ends_on date not null,
  check (starts_on = make_date(substring(id from 1 for 4)::integer, 8, 1)),
  check (ends_on = make_date(substring(id from 6 for 4)::integer, 7, 31))
);
alter table public.academic_years enable row level security;
revoke all on public.academic_years from public, anon, authenticated;
grant select on public.academic_years to authenticated;
create policy academic_years_read on public.academic_years for select to authenticated
  using ((select auth.uid()) is not null);

with existing as (
  select academic_year as id from public.student_subjects
  union select academic_year from public.academic_calendars
  union select academic_year from public.academic_sources
), current_start as (
  select substring(academic_year from 1 for 4)::integer as year
  from private.weekly_ranking_calendar(statement_timestamp())
), years as (
  select id from existing
  union select (year + delta)::text || '-' || (year + delta + 1)::text
    from current_start cross join generate_series(-1,1) offsets(delta)
)
insert into public.academic_years(id,label,starts_on,ends_on)
select id, id || ' учебный год', make_date(substring(id from 1 for 4)::integer,8,1),
  make_date(substring(id from 6 for 4)::integer,7,31) from years;

alter table public.student_subjects add constraint student_subjects_academic_year_entity
  foreign key (academic_year) references public.academic_years(id);
alter table public.academic_calendars add constraint academic_calendars_academic_year_entity
  foreign key (academic_year) references public.academic_years(id);
alter table public.academic_sources add constraint academic_sources_academic_year_entity
  foreign key (academic_year) references public.academic_years(id);

-- No previous mark is moved or copied. The additional weeks are unknown until
-- entered by the owner; completing a former 14-week book now needs weeks 15/16.
alter table public.weekly_assessments drop constraint weekly_assessments_week_number_check;
alter table public.weekly_assessments add constraint weekly_assessments_week_number_check
  check (week_number between 1 and 16);
insert into public.weekly_assessments(student_subject_id,week_number)
  select b.student_subject_id,w.week from public.weekly_gradebooks b cross join generate_series(15,16) w(week)
  on conflict (student_subject_id,week_number) do nothing;

create or replace view private.weekly_gradebook_totals with (security_invoker = true) as
with sums as (
  select b.student_subject_id, b.rk1, b.rk2, b.exam,
    count(w.lecture) filter (where w.week_number <= 8)
      + count(w.practice) filter (where w.week_number <= 8)
      + count(w.srsp) filter (where w.week_number <= 8) as count1,
    count(w.lecture) filter (where w.week_number >= 9)
      + count(w.practice) filter (where w.week_number >= 9)
      + count(w.srsp) filter (where w.week_number >= 9) as count2,
    coalesce(sum(w.lecture) filter (where w.week_number <= 8), 0)
      + coalesce(sum(w.practice) filter (where w.week_number <= 8), 0)
      + coalesce(sum(w.srsp) filter (where w.week_number <= 8), 0) as sum1,
    coalesce(sum(w.lecture) filter (where w.week_number >= 9), 0)
      + coalesce(sum(w.practice) filter (where w.week_number >= 9), 0)
      + coalesce(sum(w.srsp) filter (where w.week_number >= 9), 0) as sum2
  from public.weekly_gradebooks b left join public.weekly_assessments w on w.student_subject_id = b.student_subject_id
  group by b.student_subject_id
)
select student_subject_id, rk1, rk2, exam,
  case when count1 = 24 and rk1 is not null then (sum1 + 24 * rk1) / 48 end as half1,
  case when count2 = 24 and rk2 is not null then (sum2 + 24 * rk2) / 48 end as half2,
  case when count1 = 24 and count2 = 24 and rk1 is not null and rk2 is not null and exam is not null
    -- All marks are nonnegative: exact half-up rounding avoids division scale rounding near .5.
    then div(sum1 + sum2 + 24 * (rk1 + rk2) + 64 * exam + 80, 160) end as final_score
from sums;
create or replace function private.weekly_gradebook_payload(p_student_subject_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select jsonb_build_object(
    'enabled', b.student_subject_id is not null,
    'weeks', (select jsonb_agg(jsonb_build_object('week_number', n.week_number,
      'lecture', w.lecture, 'practice', w.practice, 'srsp', w.srsp) order by n.week_number)
      from generate_series(1,16) n(week_number) left join public.weekly_assessments w
        on w.student_subject_id = p_student_subject_id and w.week_number = n.week_number),
    'rk1', b.rk1, 'rk2', b.rk2, 'exam', b.exam, 'final_score', totals.final_score,
    'grade', g.grade,
    'grade_points', case g.grade when 'A' then 4.00 when 'A−' then 3.67 when 'B+' then 3.33 when 'B' then 3.00
      when 'B−' then 2.67 when 'C+' then 2.33 when 'C' then 2.00 when 'C−' then 1.67
      when 'D+' then 1.33 when 'D' then 1.00 when 'FX' then 0.50 when 'F' then 0.00 end,
    'half1', totals.half1, 'half2', totals.half2
  )
  from (select p_student_subject_id as id) target
  left join public.weekly_gradebooks b on b.student_subject_id = target.id
  left join private.weekly_gradebook_totals totals on totals.student_subject_id = target.id
  cross join lateral (select public.grade_from_score(totals.final_score::integer) as grade) g;
$$;

create or replace function private.weekly_gradebook_save(p_student_subject_id uuid, p_weeks jsonb, p_rk1 numeric, p_rk2 numeric, p_exam numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); item jsonb; key text; week numeric; seen integer[] := '{}'; canonical jsonb; previous jsonb;
begin
  if uid is null then raise exception 'Требуется вход.' using errcode = '42501'; end if;
  perform 1 from public.student_subjects where id = p_student_subject_id and student_id = uid for update;
  if not found then raise exception 'Личный предмет недоступен.' using errcode = '42501'; end if;
  if jsonb_typeof(p_weeks) is distinct from 'array' or jsonb_array_length(p_weeks) <> 16 then
    raise exception 'Нужны ровно 16 недель.' using errcode = '22023';
  end if;
  if (p_rk1 is not null and p_rk1 not between 0 and 100) or (p_rk2 is not null and p_rk2 not between 0 and 100)
    or (p_exam is not null and p_exam not between 0 and 100) then
    raise exception 'РК и сессия должны быть от 0 до 100 или пустыми.' using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(p_weeks) loop
    if jsonb_typeof(item) is distinct from 'object' then
      raise exception 'Некорректная строка недели.' using errcode = '22023';
    end if;
    if (select count(*) from jsonb_object_keys(item)) <> 4 or not (item ?& array['week_number','lecture','practice','srsp'])
      or jsonb_typeof(item -> 'week_number') is distinct from 'number' then
      raise exception 'Неделя должна содержать номер и три балла.' using errcode = '22023';
    end if;
    week := (item ->> 'week_number')::numeric;
    if week not between 1 and 16 or week <> trunc(week) or week::integer = any(seen) then
      raise exception 'Номера недель должны быть уникальными от 1 до 16.' using errcode = '22023';
    end if;
    seen := array_append(seen, week::integer);
    foreach key in array array['lecture','practice','srsp'] loop
      if jsonb_typeof(item -> key) not in ('number','null') then
        raise exception 'Баллы недели должны быть числами или пустыми.' using errcode = '22023';
      end if;
      if jsonb_typeof(item -> key) = 'number' and (item ->> key)::numeric not between 0 and 100 then
        raise exception 'Баллы недели должны быть от 0 до 100.' using errcode = '22023';
      end if;
    end loop;
  end loop;
  select jsonb_agg(value order by (value ->> 'week_number')::integer) into canonical from jsonb_array_elements(p_weeks);
  previous := private.weekly_gradebook_payload(p_student_subject_id);
  if (previous ->> 'enabled')::boolean and previous -> 'weeks' = canonical
    and (previous ->> 'rk1')::numeric is not distinct from p_rk1
    and (previous ->> 'rk2')::numeric is not distinct from p_rk2
    and (previous ->> 'exam')::numeric is not distinct from p_exam then
    return previous;
  end if;
  insert into public.weekly_gradebooks(student_subject_id, rk1, rk2, exam) values (p_student_subject_id, p_rk1, p_rk2, p_exam)
    on conflict (student_subject_id) do update set rk1 = excluded.rk1, rk2 = excluded.rk2,
      exam = excluded.exam, updated_at = clock_timestamp();
  insert into public.weekly_assessments(student_subject_id, week_number, lecture, practice, srsp)
    select p_student_subject_id, rows.week_number, rows.lecture, rows.practice, rows.srsp
      from jsonb_to_recordset(canonical) rows(week_number smallint, lecture numeric, practice numeric, srsp numeric)
    on conflict (student_subject_id, week_number) do update set lecture = excluded.lecture,
      practice = excluded.practice, srsp = excluded.srsp;
  -- A single observation of the final full-state save, never intermediate weeks.
  perform private.capture_gpa_snapshot(uid);
  return private.weekly_gradebook_payload(p_student_subject_id);
end;
$$;

create or replace function private.weekly_gamification_home(
  p_academic_year text default null, p_term integer default null, p_week integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  selected_year text;
  selected_term integer;
  selected_week integer;
  available_weeks integer[];
  response jsonb;
begin
  if actor is null or not exists (select 1 from public.profiles where id = actor) then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  select coalesce(p_academic_year, c.academic_year), coalesce(p_term, c.term)
    into selected_year, selected_term
    from private.weekly_ranking_calendar(statement_timestamp()) c;
  if not exists (select 1 from public.academic_years where id = selected_year) or selected_term not in (1, 2)
    or (p_week is not null and p_week not between 1 and 16) then
    raise exception 'Choose a valid academic year, term and week (1–16)' using errcode = '22023';
  end if;

  -- Prefer the caller's latest complete week, then the latest published week.
  -- A hidden account never determines another user's default selection.
  select coalesce(p_week,
    max(w.week_number) filter (where s.student_id = actor),
    max(w.week_number) filter (where preference.weekly_ranking_enabled), 1),
    coalesce(array_agg(distinct w.week_number::integer order by w.week_number::integer), '{}'::integer[])
  into selected_week, available_weeks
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
    'basis', 'weekly_v1', 'available_weeks', to_jsonb(available_weeks),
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

-- weekly_gpa_totals already aggregates every stored week, so extending the
-- table constraint extends XP and experience_summary to weeks 15/16 as well.
-- capture_gpa_snapshot and its advisory lock are intentionally unchanged.
-- CREATE OR REPLACE preserves existing grants and invoker/definer boundaries.
notify pgrst, 'reload schema';
commit;
