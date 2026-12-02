-- Catalogue drafts may have no credits. Personal subject snapshots remain
-- required and immutable; existing records and GPA are never rewritten here.
alter table public.subjects alter column credits drop not null;
alter table public.subjects drop constraint if exists subjects_credits_check;
alter table public.subjects add constraint subjects_credits_check
  check (credits is null or credits between 1 and 30);

-- The maximum belongs to a university record, not its editable name or ID.
-- Other universities retain the existing six-course limit.
alter table public.universities add column if not exists max_study_years smallint not null default 6;
alter table public.universities drop constraint if exists universities_max_study_years_check;
alter table public.universities add constraint universities_max_study_years_check
  check (max_study_years between 1 and 6);

create or replace function private.check_group_study_year() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare allowed_years smallint;
begin
  select u.max_study_years into allowed_years from public.programs p
    join public.universities u on u.id = p.university_id where p.id = new.program_id;
  if new.year > allowed_years then
    raise exception 'Курс группы не может превышать максимум вуза: %.', allowed_years using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function private.check_group_study_year() from public, anon, authenticated;
drop trigger if exists check_group_study_year on public.study_groups;
create trigger check_group_study_year before insert or update of year, program_id on public.study_groups
  for each row execute function private.check_group_study_year();

create or replace function private.check_university_study_years() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if exists (select 1 from public.study_groups g join public.programs p on p.id = g.program_id
    where p.university_id = new.id and g.year > new.max_study_years) then
    raise exception 'Существующий курс группы превышает новый максимум вуза.' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function private.check_university_study_years() from public, anon, authenticated;
drop trigger if exists check_university_study_years on public.universities;
create trigger check_university_study_years before update of max_study_years on public.universities
  for each row execute function private.check_university_study_years();

create or replace function private.prepare_student_subject() returns trigger
language plpgsql security definer set search_path = '' as $$
declare source public.subjects%rowtype;
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if not exists (select 1 from public.semesters where number = new.semester and is_active) then
    raise exception 'Semester is closed for new student records' using errcode = '23514';
  end if;
  select * into source from public.subjects where id = new.subject_id and archived_at is null for share;
  if not found then raise exception 'Only active subjects can be selected' using errcode = '23514'; end if;
  if source.credits is null then
    raise exception 'Кредиты предмета не заданы. Администратор или модератор должен назначить кредиты перед добавлением в личный план.'
      using errcode = '23514';
  end if;
  new.student_id := auth.uid();
  new.code := source.code; new.title := source.title; new.credits := source.credits;
  return new;
end;
$$;

-- Reuse exact named catalogue entries when present. Never overwrite staff
-- credits on rerun. The confirmed real group is ВТиПО 24А, course 3.
-- Its five subjects belong to term 1 (global semester 5); codes were not given.
do $$
declare target_university_id text; target_program_id text; target_group_id text; existing_year smallint;
begin
  insert into public.universities(id, name)
  values ('aiu', 'Astana International University')
  on conflict (name) do nothing;
  select u.id into strict target_university_id from public.universities u
    where u.name = 'Astana International University';
  update public.universities set max_study_years = 4
    where id = target_university_id and max_study_years is distinct from 4;

  insert into public.programs(id, university_id, name)
  values ('aiu-vtipo', target_university_id, 'ВТиПО')
  on conflict (university_id, name) do nothing;
  select p.id into strict target_program_id from public.programs p
    where p.university_id = target_university_id and p.name = 'ВТиПО';

  insert into public.study_groups(id, program_id, name, year)
  values ('aiu-vtipo-24a', target_program_id, 'ВТиПО 24А', 3)
  on conflict (program_id, name) do nothing;
  select g.id, g.year into strict target_group_id, existing_year from public.study_groups g
    where g.program_id = target_program_id and g.name = 'ВТиПО 24А';
  if existing_year <> 3 then
    raise exception 'Группа ВТиПО 24А уже существует с другим курсом (%). Требуется явная проверка администратора.', existing_year
      using errcode = '23514';
  end if;

  insert into public.subjects(id, program_id, code, title, credits)
  select seed.id, target_program_id, '', seed.title, null::smallint from (values
    ('aiu-vtipo-frontend-backend', 'Frontend и Backend разработка'),
    ('aiu-vtipo-java', 'Программирование на языке Java'),
    ('aiu-vtipo-system-administration', 'Системное администрирование'),
    ('aiu-vtipo-system-programming', 'Системное программирование'),
    ('aiu-vtipo-machine-learning', 'Машинное обучение')
  ) as seed(id, title)
  where not exists (select 1 from public.subjects s
    where s.program_id = target_program_id and lower(btrim(s.title)) = lower(seed.title))
  on conflict (id) do nothing;

  insert into public.study_plan_items(group_id, subject_id, semester)
  select target_group_id, subject.id, 5 from (values
    ('aiu-vtipo-frontend-backend', 'Frontend и Backend разработка'),
    ('aiu-vtipo-java', 'Программирование на языке Java'),
    ('aiu-vtipo-system-administration', 'Системное администрирование'),
    ('aiu-vtipo-system-programming', 'Системное программирование'),
    ('aiu-vtipo-machine-learning', 'Машинное обучение')
  ) as seed(id, title)
  cross join lateral (select s.id from public.subjects s
    where s.program_id = target_program_id and (s.id = seed.id or lower(btrim(s.title)) = lower(seed.title))
    order by (s.id = seed.id) desc, s.id limit 1) subject
  on conflict (group_id, subject_id, semester) do nothing;
end;
$$;

notify pgrst, 'reload schema';
