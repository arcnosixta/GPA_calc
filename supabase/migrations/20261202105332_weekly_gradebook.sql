begin;

create table public.weekly_gradebooks (
  student_subject_id uuid primary key references public.student_subjects(id) on delete cascade,
  rk1 numeric check (rk1 between 0 and 100),
  rk2 numeric check (rk2 between 0 and 100),
  exam numeric check (exam between 0 and 100),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
create table public.weekly_assessments (
  student_subject_id uuid not null references public.weekly_gradebooks(student_subject_id) on delete cascade,
  week_number smallint not null check (week_number between 1 and 14),
  lecture numeric check (lecture between 0 and 100),
  practice numeric check (practice between 0 and 100),
  srsp numeric check (srsp between 0 and 100),
  primary key (student_subject_id, week_number)
);
alter table public.weekly_gradebooks enable row level security;
alter table public.weekly_assessments enable row level security;
revoke all on public.weekly_gradebooks, public.weekly_assessments from public, anon, authenticated;
grant select on public.weekly_gradebooks, public.weekly_assessments to authenticated;
create policy weekly_gradebooks_read on public.weekly_gradebooks for select to authenticated using (exists (
  select 1 from public.student_subjects s where s.id = student_subject_id and s.student_id = (select auth.uid())
));
create policy weekly_assessments_read on public.weekly_assessments for select to authenticated using (exists (
  select 1 from public.student_subjects s where s.id = student_subject_id and s.student_id = (select auth.uid())
));

-- The invoker calculation reads the same owner-only tables as student_results.
-- It is not exposed through the Data API and contains no definer functions.
create view private.weekly_gradebook_totals with (security_invoker = true) as
with sums as (
  select b.student_subject_id, b.rk1, b.rk2, b.exam,
    count(w.lecture) filter (where w.week_number <= 7)
      + count(w.practice) filter (where w.week_number <= 7)
      + count(w.srsp) filter (where w.week_number <= 7) as count1,
    count(w.lecture) filter (where w.week_number >= 8)
      + count(w.practice) filter (where w.week_number >= 8)
      + count(w.srsp) filter (where w.week_number >= 8) as count2,
    coalesce(sum(w.lecture) filter (where w.week_number <= 7), 0)
      + coalesce(sum(w.practice) filter (where w.week_number <= 7), 0)
      + coalesce(sum(w.srsp) filter (where w.week_number <= 7), 0) as sum1,
    coalesce(sum(w.lecture) filter (where w.week_number >= 8), 0)
      + coalesce(sum(w.practice) filter (where w.week_number >= 8), 0)
      + coalesce(sum(w.srsp) filter (where w.week_number >= 8), 0) as sum2
  from public.weekly_gradebooks b left join public.weekly_assessments w on w.student_subject_id = b.student_subject_id
  group by b.student_subject_id
)
select student_subject_id, rk1, rk2, exam,
  case when count1 = 21 and rk1 is not null then (sum1 + 21 * rk1) / 42 end as half1,
  case when count2 = 21 and rk2 is not null then (sum2 + 21 * rk2) / 42 end as half2,
  case when count1 = 21 and count2 = 21 and rk1 is not null and rk2 is not null and exam is not null
    -- All marks are nonnegative: exact half-up rounding avoids division scale rounding near .5.
    then div(sum1 + sum2 + 21 * (rk1 + rk2) + 56 * exam + 70, 140) end as final_score
from sums;
revoke all on private.weekly_gradebook_totals from public, anon, authenticated;
grant select on private.weekly_gradebook_totals to authenticated;

create or replace view public.student_results with (security_invoker = true) as
select s.*, result.rk1, result.rk2, result.exam, result.final_score, g.grade,
  case g.grade when 'A' then 4.00 when 'A−' then 3.67 when 'B+' then 3.33 when 'B' then 3.00
    when 'B−' then 2.67 when 'C+' then 2.33 when 'C' then 2.00 when 'C−' then 1.67
    when 'D+' then 1.33 when 'D' then 1.00 when 'FX' then 0.50 when 'F' then 0.00 end as grade_points,
  a.practice_rk1, a.srsp_rk1, a.practice_rk2, a.srsp_rk2,
  a.rk1 as legacy_rk1, a.rk2 as legacy_rk2,
  case when weekly.student_subject_id is null then 'legacy' else 'weekly_v1' end as grading_model,
  weekly.half1, weekly.half2
from public.student_subjects s
left join public.assessments a on a.student_subject_id = s.id
left join private.weekly_gradebook_totals weekly on weekly.student_subject_id = s.id
cross join lateral (select
  case when weekly.student_subject_id is not null then weekly.rk1
    when a.practice_rk1 is null and a.srsp_rk1 is null then a.rk1 else (a.practice_rk1 + a.srsp_rk1) / 2 end as rk1,
  case when weekly.student_subject_id is not null then weekly.rk2
    when a.practice_rk2 is null and a.srsp_rk2 is null then a.rk2 else (a.practice_rk2 + a.srsp_rk2) / 2 end as rk2,
  case when weekly.student_subject_id is not null then weekly.exam else a.exam end as exam,
  case when weekly.student_subject_id is not null then weekly.final_score else a.final_score end as final_score
) result
cross join lateral (select public.grade_from_score(result.final_score::integer) as grade) g;

create function private.guard_weekly_legacy_assessment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if (actor is null and current_setting('role', true) in ('authenticated', 'anon'))
    or (actor is not null and not exists (select 1 from public.student_subjects where id = new.student_subject_id and student_id = actor)) then
    raise exception 'new row violates row-level security policy for table "assessments"' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and old.student_subject_id is distinct from new.student_subject_id and actor is not null
    and not exists (select 1 from public.student_subjects where id = old.student_subject_id and student_id = actor) then
    raise exception 'new row violates row-level security policy for table "assessments"' using errcode = '42501';
  end if;
  -- Match the weekly save lock. A stale client cannot slip a legacy write
  -- through while the first weekly gradebook is being created.
  perform 1 from public.student_subjects s
    where s.id = new.student_subject_id or (tg_op = 'UPDATE' and s.id = old.student_subject_id)
    order by s.id for update;
  if exists (select 1 from public.weekly_gradebooks b
    where b.student_subject_id = new.student_subject_id or (tg_op = 'UPDATE' and b.student_subject_id = old.student_subject_id)) then
    raise exception 'Для предмета включена недельная ведомость. Обновите страницу и сохраните баллы в ней.' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger guard_weekly_legacy_assessment before insert or update on public.assessments
  for each row execute function private.guard_weekly_legacy_assessment();

create function private.weekly_gradebook_payload(p_student_subject_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select jsonb_build_object(
    'enabled', b.student_subject_id is not null,
    'weeks', (select jsonb_agg(jsonb_build_object('week_number', n.week_number,
      'lecture', w.lecture, 'practice', w.practice, 'srsp', w.srsp) order by n.week_number)
      from generate_series(1,14) n(week_number) left join public.weekly_assessments w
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

create function private.weekly_gradebook_get(p_student_subject_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not exists (select 1 from public.student_subjects where id = p_student_subject_id and student_id = auth.uid()) then
    raise exception 'Личный предмет недоступен.' using errcode = '42501';
  end if;
  return private.weekly_gradebook_payload(p_student_subject_id);
end;
$$;

create function private.weekly_gradebook_save(p_student_subject_id uuid, p_weeks jsonb, p_rk1 numeric, p_rk2 numeric, p_exam numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); item jsonb; key text; week numeric; seen integer[] := '{}'; canonical jsonb; previous jsonb;
begin
  if uid is null then raise exception 'Требуется вход.' using errcode = '42501'; end if;
  perform 1 from public.student_subjects where id = p_student_subject_id and student_id = uid for update;
  if not found then raise exception 'Личный предмет недоступен.' using errcode = '42501'; end if;
  if jsonb_typeof(p_weeks) is distinct from 'array' or jsonb_array_length(p_weeks) <> 14 then
    raise exception 'Нужны ровно 14 недель.' using errcode = '22023';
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
    if week not between 1 and 14 or week <> trunc(week) or week::integer = any(seen) then
      raise exception 'Номера недель должны быть уникальными от 1 до 14.' using errcode = '22023';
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

create function public.weekly_gradebook_get(p_student_subject_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$ select private.weekly_gradebook_get(p_student_subject_id); $$;
create function public.weekly_gradebook_save(p_student_subject_id uuid, p_weeks jsonb, p_rk1 numeric, p_rk2 numeric, p_exam numeric) returns jsonb
language sql security invoker set search_path = '' as $$
  select private.weekly_gradebook_save(p_student_subject_id, p_weeks, p_rk1, p_rk2, p_exam);
$$;
revoke all on function private.guard_weekly_legacy_assessment(), private.weekly_gradebook_payload(uuid),
  private.weekly_gradebook_get(uuid), private.weekly_gradebook_save(uuid,jsonb,numeric,numeric,numeric),
  public.weekly_gradebook_get(uuid), public.weekly_gradebook_save(uuid,jsonb,numeric,numeric,numeric) from public, anon, authenticated;
grant execute on function private.weekly_gradebook_get(uuid), private.weekly_gradebook_save(uuid,jsonb,numeric,numeric,numeric),
  public.weekly_gradebook_get(uuid), public.weekly_gradebook_save(uuid,jsonb,numeric,numeric,numeric) to authenticated;

notify pgrst, 'reload schema';
commit;
