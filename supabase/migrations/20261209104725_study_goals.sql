begin;

-- Composite ownership prevents binding a goal to another student's record.
alter table public.student_subjects add constraint student_subjects_id_owner_unique unique (id, student_id);

create table public.subject_goals (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  student_subject_id uuid not null unique,
  target_gpa numeric(3,2) not null check (target_gpa between 0 and 4),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (student_subject_id, student_id) references public.student_subjects(id, student_id) on delete cascade
);
create table public.semester_goals (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  academic_year text not null references public.academic_years(id),
  semester smallint not null references public.semesters(number),
  target_gpa numeric(3,2) not null check (target_gpa between 0 and 4),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (student_id, academic_year, semester)
);
create index subject_goals_owner on public.subject_goals(student_id);
create index semester_goals_year on public.semester_goals(academic_year);
create index semester_goals_semester on public.semester_goals(semester);

create function private.guard_study_goal() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := clock_timestamp();
    new.updated_at := new.created_at;
  else
    if new.id is distinct from old.id or new.student_id is distinct from old.student_id
      or new.created_at is distinct from old.created_at then
      raise exception 'STUDY_GOAL_IMMUTABLE' using errcode = '23514';
    end if;
    if tg_table_name = 'subject_goals' then
      if new.student_subject_id is distinct from old.student_subject_id then
        raise exception 'STUDY_GOAL_IMMUTABLE' using errcode = '23514';
      end if;
    elsif new.academic_year is distinct from old.academic_year or new.semester is distinct from old.semester then
      raise exception 'STUDY_GOAL_IMMUTABLE' using errcode = '23514';
    end if;
    new.updated_at := case when new.target_gpa is distinct from old.target_gpa
      then greatest(clock_timestamp(), old.updated_at + interval '1 microsecond') else old.updated_at end;
  end if;
  return new;
end;
$$;
create trigger subject_goals_guard before insert or update on public.subject_goals
  for each row execute function private.guard_study_goal();
create trigger semester_goals_guard before insert or update on public.semester_goals
  for each row execute function private.guard_study_goal();

alter table public.subject_goals enable row level security;
alter table public.semester_goals enable row level security;
create policy subject_goals_own on public.subject_goals for all to authenticated
  using (student_id = (select auth.uid()) and exists (
    select 1 from public.student_subjects personal where personal.id = student_subject_id and personal.student_id = (select auth.uid())))
  with check (student_id = (select auth.uid()) and exists (
    select 1 from public.student_subjects personal where personal.id = student_subject_id and personal.student_id = (select auth.uid())));
create policy semester_goals_own on public.semester_goals for all to authenticated
  using (student_id = (select auth.uid())) with check (student_id = (select auth.uid()));

-- Direct numeric(3,2) assignments round before CHECK/trigger evaluation.
-- Writes therefore go through raw-numeric validation and conflict checks below.
revoke all on public.subject_goals, public.semester_goals from public, anon, authenticated;
grant select on public.subject_goals, public.semester_goals to authenticated;

create function private.save_study_goal(
  p_kind text, p_student_subject_id uuid, p_academic_year text, p_semester smallint,
  p_target_gpa numeric, p_expected_id uuid, p_expected_updated_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  saved jsonb;
begin
  if actor is null or not exists (select 1 from auth.users where id = actor) then
    raise exception 'STUDY_GOAL_FORBIDDEN' using errcode = '42501';
  end if;
  if p_target_gpa is null or not (p_target_gpa between 0 and 4) or p_target_gpa <> round(p_target_gpa, 2)
    or ((p_expected_id is null) <> (p_expected_updated_at is null))
    or p_kind is null or p_kind not in ('subject', 'semester') then
    raise exception 'STUDY_GOAL_INVALID' using errcode = '22023';
  end if;
  -- Serialize only this user's goals, including creation of an absent scope.
  perform pg_advisory_xact_lock(hashtextextended('study-goals:' || actor::text, 0));
  if p_kind = 'subject' then
    if p_student_subject_id is null or p_academic_year is not null or p_semester is not null then
      raise exception 'STUDY_GOAL_INVALID' using errcode = '22023';
    end if;
    if not exists (select 1 from public.student_subjects where id = p_student_subject_id and student_id = actor) then
      raise exception 'STUDY_GOAL_FORBIDDEN' using errcode = '42501';
    end if;
    select to_jsonb(goal) into saved from public.subject_goals goal
      where student_subject_id = p_student_subject_id and student_id = actor for update;
  else
    if p_student_subject_id is not null or p_academic_year is null or p_semester is null then
      raise exception 'STUDY_GOAL_INVALID' using errcode = '22023';
    end if;
    select to_jsonb(goal) into saved from public.semester_goals goal
      where student_id = actor and academic_year = p_academic_year and semester = p_semester for update;
  end if;

  if saved is not null then
    if p_expected_id is not null and (saved ->> 'id')::uuid <> p_expected_id then
      raise exception 'STUDY_GOAL_CONFLICT' using errcode = '40001';
    end if;
    -- Identical retry is already fulfilled and does not change the timestamp.
    if (saved ->> 'target_gpa')::numeric <> p_target_gpa then
      if p_expected_id is null or (saved ->> 'updated_at')::timestamptz <> p_expected_updated_at then
        raise exception 'STUDY_GOAL_CONFLICT' using errcode = '40001';
      end if;
      if p_kind = 'subject' then
        update public.subject_goals goal set target_gpa = p_target_gpa
          where id = p_expected_id and student_id = actor returning to_jsonb(goal) into saved;
      else
        update public.semester_goals goal set target_gpa = p_target_gpa
          where id = p_expected_id and student_id = actor returning to_jsonb(goal) into saved;
      end if;
    end if;
  else
    if p_expected_id is not null then
      raise exception 'STUDY_GOAL_NOT_FOUND' using errcode = 'P0002';
    end if;
    if p_kind = 'subject' then
      insert into public.subject_goals(student_id, student_subject_id, target_gpa)
        values (actor, p_student_subject_id, p_target_gpa) returning to_jsonb(subject_goals) into saved;
    else
      insert into public.semester_goals(student_id, academic_year, semester, target_gpa)
        values (actor, p_academic_year, p_semester, p_target_gpa) returning to_jsonb(semester_goals) into saved;
    end if;
  end if;
  return jsonb_build_object(
    'id', saved ->> 'id', 'userId', actor,
    'scope', case when p_kind = 'subject' then jsonb_build_object('kind', 'subject', 'studentSubjectId', p_student_subject_id)
      else jsonb_build_object('kind', 'semester', 'academicYearId', p_academic_year, 'semester', p_semester) end,
    'targetGpa', saved -> 'target_gpa', 'createdAt', saved -> 'created_at', 'updatedAt', saved -> 'updated_at'
  );
end;
$$;

create function private.delete_study_goal(p_goal_id uuid, p_expected_updated_at timestamptz) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  saved jsonb;
  subject_goal boolean := true;
  deleted uuid;
begin
  if actor is null or not exists (select 1 from auth.users where id = actor) then
    raise exception 'STUDY_GOAL_FORBIDDEN' using errcode = '42501';
  end if;
  if p_goal_id is null or p_expected_updated_at is null then
    raise exception 'STUDY_GOAL_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('study-goals:' || actor::text, 0));
  select to_jsonb(goal) into saved from public.subject_goals goal where id = p_goal_id and student_id = actor for update;
  if saved is null then
    subject_goal := false;
    select to_jsonb(goal) into saved from public.semester_goals goal where id = p_goal_id and student_id = actor for update;
  end if;
  if saved is null then raise exception 'STUDY_GOAL_NOT_FOUND' using errcode = 'P0002'; end if;
  if (saved ->> 'updated_at')::timestamptz <> p_expected_updated_at then
    raise exception 'STUDY_GOAL_CONFLICT' using errcode = '40001';
  end if;
  if subject_goal then
    delete from public.subject_goals where id = p_goal_id and student_id = actor returning id into deleted;
  else
    delete from public.semester_goals where id = p_goal_id and student_id = actor returning id into deleted;
  end if;
  if deleted is null then raise exception 'STUDY_GOAL_NOT_FOUND' using errcode = 'P0002'; end if;
  return deleted;
end;
$$;

create function public.save_study_goal(
  p_kind text, p_student_subject_id uuid, p_academic_year text, p_semester smallint,
  p_target_gpa numeric, p_expected_id uuid, p_expected_updated_at timestamptz
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.save_study_goal(p_kind, p_student_subject_id, p_academic_year, p_semester,
    p_target_gpa, p_expected_id, p_expected_updated_at);
$$;
create function public.delete_study_goal(p_goal_id uuid, p_expected_updated_at timestamptz) returns uuid
language sql security invoker set search_path = '' as $$
  select private.delete_study_goal(p_goal_id, p_expected_updated_at);
$$;

revoke all on function private.guard_study_goal(),
  private.save_study_goal(text, uuid, text, smallint, numeric, uuid, timestamptz),
  private.delete_study_goal(uuid, timestamptz),
  public.save_study_goal(text, uuid, text, smallint, numeric, uuid, timestamptz),
  public.delete_study_goal(uuid, timestamptz) from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.save_study_goal(text, uuid, text, smallint, numeric, uuid, timestamptz),
  private.delete_study_goal(uuid, timestamptz),
  public.save_study_goal(text, uuid, text, smallint, numeric, uuid, timestamptz),
  public.delete_study_goal(uuid, timestamptz) to authenticated;

commit;
