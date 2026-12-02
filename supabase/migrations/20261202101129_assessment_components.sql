begin;

-- Keep manually entered RK values as a fallback for historical records.
-- Starting either component switches that RK to component-based grading.
alter table public.assessments
  add column practice_rk1 numeric check (practice_rk1 between 0 and 100),
  add column srsp_rk1 numeric check (srsp_rk1 between 0 and 100),
  add column practice_rk2 numeric check (practice_rk2 between 0 and 100),
  add column srsp_rk2 numeric check (srsp_rk2 between 0 and 100);

alter table public.assessments alter column final_score set expression as (
  round((
    (case when practice_rk1 is null and srsp_rk1 is null then rk1 else (practice_rk1 + srsp_rk1) / 2 end) * 30
    + (case when practice_rk2 is null and srsp_rk2 is null then rk2 else (practice_rk2 + srsp_rk2) / 2 end) * 30
    + exam * 40
  ) / 100)
);

grant insert (practice_rk1, srsp_rk1, practice_rk2, srsp_rk2) on public.assessments to authenticated;
grant update (practice_rk1, srsp_rk1, practice_rk2, srsp_rk2) on public.assessments to authenticated;

-- Preserve existing view columns, names and order. RK columns expose the
-- effective values; explicit legacy columns keep the original inputs available
-- to previews without ever copying computed RK values into historical storage.
create or replace view public.student_results with (security_invoker = true) as
select s.*,
  case when a.practice_rk1 is null and a.srsp_rk1 is null then a.rk1 else (a.practice_rk1 + a.srsp_rk1) / 2 end as rk1,
  case when a.practice_rk2 is null and a.srsp_rk2 is null then a.rk2 else (a.practice_rk2 + a.srsp_rk2) / 2 end as rk2,
  a.exam, a.final_score, g.grade,
  case g.grade when 'A' then 4.00 when 'A−' then 3.67 when 'B+' then 3.33 when 'B' then 3.00
    when 'B−' then 2.67 when 'C+' then 2.33 when 'C' then 2.00 when 'C−' then 1.67
    when 'D+' then 1.33 when 'D' then 1.00 when 'FX' then 0.50 when 'F' then 0.00 end as grade_points,
  a.practice_rk1, a.srsp_rk1, a.practice_rk2, a.srsp_rk2,
  a.rk1 as legacy_rk1, a.rk2 as legacy_rk2
from public.student_subjects s left join public.assessments a on a.student_subject_id = s.id
cross join lateral (select public.grade_from_score(a.final_score::integer) as grade) g;

notify pgrst, 'reload schema';
commit;
