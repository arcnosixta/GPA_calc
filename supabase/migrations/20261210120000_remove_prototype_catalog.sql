-- Remove only the original, unused prototype catalogue. Existing personal rows
-- and any customized catalogue branch are deliberately preserved for review.
-- Apply after the published migrations as the database owner; no cloud call is
-- performed by this file. Re-running it is safe.
begin;

lock table public.universities, public.programs, public.study_groups,
  public.subjects, public.study_plan_items, public.profiles,
  public.moderator_groups, public.student_subjects, public.academic_sources,
  public.academic_calendars, public.calendar_terms, public.calendar_periods
  in share row exclusive mode;

create temporary table unused_prototype_universities(id text primary key) on commit drop;
insert into unused_prototype_universities(id)
with original_universities(id,name) as (values
  ('central','Центральный технический университет'),
  ('digital','Университет цифровых технологий')
), original_programs(id,university_id,name) as (values
  ('program-is-24-1','central','Информационные системы'),
  ('program-vt-24-1','central','Вычислительная техника'),
  ('program-se-25-1','digital','Программная инженерия')
), original_groups(id,program_id,name,year) as (values
  ('is-24-1','program-is-24-1','ИС-24-1',2),
  ('vt-24-1','program-vt-24-1','ВТ-24-1',2),
  ('se-25-1','program-se-25-1','SE-25-1',1)
), original_subjects(id,program_id,code,title,credits) as (values
  ('math','program-is-24-1','MAT 201','Математика',3),
  ('programming','program-is-24-1','CS 201','Программирование',2),
  ('english','program-is-24-1','ENG 201','Английский язык',3),
  ('networks','program-vt-24-1','NET 201','Компьютерные сети',4),
  ('systems','program-vt-24-1','SYS 201','Операционные системы',3),
  ('design','program-se-25-1','SE 101','Введение в разработку',5)
), original_plans(group_id,subject_id,semester) as (values
  ('is-24-1','math',3),('is-24-1','programming',3),('is-24-1','english',3),
  ('vt-24-1','networks',3),('vt-24-1','systems',3),('se-25-1','design',1)
)
select u.id from public.universities u
join original_universities original on original.id=u.id and original.name=u.name
where u.created_by is null and u.max_study_years=6
  -- A real profile, staff assignment or personal snapshot keeps the whole
  -- university branch, including its group plan and published calendar.
  and not exists (select 1 from public.profiles profile
    join public.study_groups g on g.id=profile.group_id
    join public.programs p on p.id=g.program_id where p.university_id=u.id)
  and not exists (select 1 from public.moderator_groups assignment
    join public.study_groups g on g.id=assignment.group_id
    join public.programs p on p.id=g.program_id where p.university_id=u.id)
  and not exists (select 1 from public.student_subjects personal
    join public.subjects s on s.id=personal.subject_id
    join public.programs p on p.id=s.program_id where p.university_id=u.id)
  and not exists (select 1 from public.academic_sources s where s.university_id=u.id)
  -- Any added or edited catalogue item is user work and preserves the branch.
  and not exists (select 1 from public.programs p where p.university_id=u.id
    and not exists (select 1 from original_programs seed
      where (seed.id,seed.university_id,seed.name)=(p.id,p.university_id,p.name)))
  and not exists (select 1 from public.study_groups g
    join public.programs p on p.id=g.program_id where p.university_id=u.id
    and not exists (select 1 from original_groups seed
      where (seed.id,seed.program_id,seed.name,seed.year)=(g.id,g.program_id,g.name,g.year)))
  and not exists (select 1 from public.subjects s
    join public.programs p on p.id=s.program_id where p.university_id=u.id
    and (s.archived_at is not null or not exists (select 1 from original_subjects seed
      where (seed.id,seed.program_id,seed.code,seed.title,seed.credits)=
        (s.id,s.program_id,s.code,s.title,s.credits))))
  and not exists (select 1 from public.study_plan_items plan
    join public.programs p on p.id=plan.program_id where p.university_id=u.id
    and not exists (select 1 from original_plans seed
      where (seed.group_id,seed.subject_id,seed.semester)=(plan.group_id,plan.subject_id,plan.semester)))
  and not exists (select 1 from public.academic_calendars c where c.university_id=u.id
    and not (c.id='central-2026-2027-example' and c.university_id='central'
      and c.academic_year='2026-2027' and c.scope='Демонстрационный пример для учебного проекта'
      and c.status='demo' and c.source_id is null))
  and not exists (select 1 from public.calendar_terms t
    join public.academic_calendars c on c.id=t.calendar_id where c.university_id=u.id
    and (t.id='central-2026-2027-example-' || t.season
      and t.period is null
      and t.rk1='{"kind":"weeks","start":7,"end":7}'::jsonb
      and t.rk2='{"kind":"weeks","start":14,"end":14}'::jsonb) is not true)
  and not exists (select 1 from public.calendar_periods period
    join public.calendar_terms t on t.id=period.term_id
    join public.academic_calendars c on c.id=t.calendar_id where c.university_id=u.id
    and not (period.range_kind='weeks' and period.starts_on is null and period.ends_on is null
      and ((period.kind='rk1' and period.start_week=7 and period.end_week=7)
        or (period.kind='rk2' and period.start_week=14 and period.end_week=14))));

-- Delete only public catalogue rows selected above, in foreign-key order.
delete from public.calendar_terms t using public.academic_calendars c, unused_prototype_universities u
where t.calendar_id=c.id and c.university_id=u.id;
delete from public.academic_calendars c using unused_prototype_universities u where c.university_id=u.id;
delete from public.study_plan_items plan using public.programs p, unused_prototype_universities u
where plan.program_id=p.id and p.university_id=u.id;
delete from public.subjects s using public.programs p, unused_prototype_universities u
where s.program_id=p.id and p.university_id=u.id;
delete from public.study_groups g using public.programs p, unused_prototype_universities u
where g.program_id=p.id and p.university_id=u.id;
delete from public.programs p using unused_prototype_universities u where p.university_id=u.id;
delete from public.universities target using unused_prototype_universities u where target.id=u.id;

-- Retain every surviving calendar and all its dates; the retired status becomes
-- a local catalogue entry, never an unverified official source.
update public.academic_calendars set status='local' where status='demo';
alter table public.academic_calendars drop constraint if exists academic_calendars_status_check;
alter table public.academic_calendars add constraint academic_calendars_status_check
  check (status in ('official','local'));

notify pgrst, 'reload schema';
commit;
