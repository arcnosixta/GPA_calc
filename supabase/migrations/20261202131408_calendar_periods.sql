-- Keep legacy clients working while typed period rows become the source of truth.
begin;

-- Existing writers must finish before backfill and wait until the bridge is active.
lock table public.calendar_terms in share row exclusive mode;

create table public.calendar_periods (
  id uuid primary key default gen_random_uuid(),
  term_id text not null references public.calendar_terms(id) on delete cascade,
  kind text not null check (kind in ('study', 'rk1', 'rk2', 'session')),
  range_kind text not null check (range_kind in ('dates', 'weeks')),
  starts_on date,
  ends_on date,
  start_week smallint,
  end_week smallint,
  unique (term_id, kind),
  constraint calendar_period_range check (
    (range_kind = 'dates' and starts_on is not null and ends_on is not null
      and isfinite(starts_on) and isfinite(ends_on) and starts_on <= ends_on
      and start_week is null and end_week is null)
    or
    (range_kind = 'weeks' and start_week is not null and end_week is not null
      and start_week between 1 and 53 and end_week between start_week and 53
      and starts_on is null and ends_on is null)
  )
);

alter table public.calendar_periods enable row level security;
revoke all on public.calendar_periods from public, anon, authenticated, service_role;
grant select on public.calendar_periods to authenticated;
create policy calendar_period_read on public.calendar_periods for select to authenticated using (exists (
  select 1
  from public.calendar_terms term
  join public.academic_calendars calendar on calendar.id = term.calendar_id
  where term.id = calendar_periods.term_id
));

-- Existing USING allowed a moderator to demote an official calendar and change its source.
alter policy calendar_update on public.academic_calendars
  using (private.can_manage_university(university_id)
    and (status <> 'official' or (select private.current_role()) = 'admin'));

create function private.legacy_calendar_periods(p_study jsonb, p_rk1 jsonb, p_rk2 jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'kind', kind,
    'range_kind', value -> 'kind',
    'starts_on', case when value ->> 'kind' = 'dates' then value -> 'start' end,
    'ends_on', case when value ->> 'kind' = 'dates' then value -> 'end' end,
    'start_week', case when value ->> 'kind' = 'weeks' then value -> 'start' end,
    'end_week', case when value ->> 'kind' = 'weeks' then value -> 'end' end
  )), '[]'::jsonb)
  from (values ('study', p_study), ('rk1', p_rk1), ('rk2', p_rk2)) as range(kind, value)
  where value is not null and value <> 'null'::jsonb;
$$;

create function private.decode_calendar_periods(p_periods jsonb)
returns table (kind text, range_kind text, starts_on date, ends_on date, start_week smallint, end_week smallint)
language plpgsql immutable set search_path = '' as $$
declare
  item jsonb;
  seen text[] := '{}';
  first_week numeric;
  last_week numeric;
begin
  if jsonb_typeof(p_periods) is distinct from 'array' then
    raise exception 'Expected an array of calendar periods' using errcode = '23514';
  end if;

  for item in select value from jsonb_array_elements(p_periods) loop
    kind := item ->> 'kind';
    range_kind := item ->> 'range_kind';
    if kind is null or kind not in ('study', 'rk1', 'rk2', 'session') or kind = any(seen) then
      raise exception 'Expected a distinct kind for each calendar period' using errcode = '23514';
    end if;
    seen := array_append(seen, kind);

    starts_on := null;
    ends_on := null;
    start_week := null;
    end_week := null;
    if range_kind = 'dates' then
      if jsonb_typeof(item -> 'starts_on') is distinct from 'string'
        or jsonb_typeof(item -> 'ends_on') is distinct from 'string'
        or item ->> 'starts_on' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or item ->> 'ends_on' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or item ->> 'start_week' is not null or item ->> 'end_week' is not null then
        raise exception 'Expected a calendar date range in ISO format' using errcode = '23514';
      end if;
      starts_on := (item ->> 'starts_on')::date;
      ends_on := (item ->> 'ends_on')::date;
    elsif range_kind = 'weeks' then
      if jsonb_typeof(item -> 'start_week') is distinct from 'number'
        or jsonb_typeof(item -> 'end_week') is distinct from 'number'
        or item ->> 'starts_on' is not null or item ->> 'ends_on' is not null then
        raise exception 'Expected a numeric week range' using errcode = '23514';
      end if;
      first_week := (item ->> 'start_week')::numeric;
      last_week := (item ->> 'end_week')::numeric;
      if first_week <> trunc(first_week) or last_week <> trunc(last_week)
        or first_week not between 1 and 53 or last_week not between 1 and 53 then
        raise exception 'Expected whole calendar weeks between 1 and 53' using errcode = '23514';
      end if;
      start_week := first_week::smallint;
      end_week := last_week::smallint;
    else
      raise exception 'Expected a date or week range' using errcode = '23514';
    end if;
    return next;
  end loop;
end;
$$;

-- Fail the transaction on an unrepresentable legacy range so it can be reviewed.
insert into public.calendar_periods (term_id, kind, range_kind, starts_on, ends_on, start_week, end_week)
select term.id, period.*
from public.calendar_terms term
cross join lateral private.decode_calendar_periods(private.legacy_calendar_periods(term.period, term.rk1, term.rk2)) period;

create function private.lock_calendar_periods_parent(p_term_id text, p_calendar_id text) returns text
language plpgsql set search_path = '' as $$
declare
  parent public.academic_calendars%rowtype;
begin
  -- Both the old UPDATE and the replacement RPC acquire these locks in this order.
  perform 1 from public.calendar_terms
    where id = p_term_id and calendar_id = p_calendar_id for no key update;
  if not found then
    raise exception 'Calendar term not found in this calendar' using errcode = 'P0002';
  end if;

  select * into strict parent from public.academic_calendars where id = p_calendar_id for share;
  if auth.uid() is not null and (
    private.can_manage_university(parent.university_id) is not true
    or (parent.status = 'official' and private.current_role() is distinct from 'admin'::public.app_role)
  ) then
    raise exception 'You cannot edit this calendar' using errcode = '42501';
  end if;
  return parent.academic_year;
end;
$$;

create function private.write_calendar_periods(
  p_term_id text, p_academic_year text, p_periods jsonb, p_include_session boolean
) returns void
language plpgsql set search_path = '' as $$
begin
  with input as materialized (select * from private.decode_calendar_periods(p_periods)),
  removed as (
    delete from public.calendar_periods current
    where current.term_id = p_term_id and (p_include_session or current.kind <> 'session')
      and not exists (select 1 from input where input.kind = current.kind)
  )
  insert into public.calendar_periods as current (term_id, kind, range_kind, starts_on, ends_on, start_week, end_week)
  select p_term_id, input.* from input
  on conflict (term_id, kind) do update set
    range_kind = excluded.range_kind, starts_on = excluded.starts_on, ends_on = excluded.ends_on,
    start_week = excluded.start_week, end_week = excluded.end_week
  where (current.range_kind, current.starts_on, current.ends_on, current.start_week, current.end_week)
    is distinct from (excluded.range_kind, excluded.starts_on, excluded.ends_on, excluded.start_week, excluded.end_week);

  if exists (
    select 1 from public.calendar_periods
    where term_id = p_term_id and range_kind = 'dates'
      and (extract(year from starts_on) < left(p_academic_year, 4)::integer
        or extract(year from ends_on) > right(p_academic_year, 4)::integer)
  ) then
    raise exception 'Dates must belong to the academic year' using errcode = '23514';
  end if;

  if exists (
    select 1 from public.calendar_periods study
    join public.calendar_periods control using (term_id, range_kind)
    where study.term_id = p_term_id and study.kind = 'study' and control.kind in ('rk1', 'rk2')
      and (control.starts_on < study.starts_on or control.ends_on > study.ends_on
        or control.start_week < study.start_week or control.end_week > study.end_week)
  ) then
    raise exception 'Assessment periods must be inside the study period' using errcode = '23514';
  end if;

  if exists (
    select 1 from public.calendar_periods first
    join public.calendar_periods second using (term_id, range_kind)
    where first.term_id = p_term_id and first.kind = 'rk1' and second.kind = 'rk2'
      and (first.ends_on >= second.starts_on or first.end_week >= second.start_week)
  ) then
    raise exception 'RK1 must finish before RK2 starts' using errcode = '23514';
  end if;
end;
$$;

create function private.sync_legacy_calendar_periods() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  school_year text;
begin
  if tg_op = 'UPDATE' and
    (new.period, new.rk1, new.rk2) is not distinct from (old.period, old.rk1, old.rk2) then
    return new;
  end if;

  school_year := private.lock_calendar_periods_parent(new.id, new.calendar_id);
  perform private.write_calendar_periods(
    new.id, school_year, private.legacy_calendar_periods(new.period, new.rk1, new.rk2), false
  );
  return new;
end;
$$;

create trigger sync_legacy_calendar_periods
after insert or update of period, rk1, rk2 on public.calendar_terms
for each row execute function private.sync_legacy_calendar_periods();

create function private.calendar_periods_save(p_term_id text, p_calendar_id text, p_periods jsonb)
returns setof public.calendar_periods
language plpgsql security definer set search_path = '' as $$
declare
  school_year text;
  legacy_ranges jsonb;
begin
  if auth.uid() is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  school_year := private.lock_calendar_periods_parent(p_term_id, p_calendar_id);
  perform private.write_calendar_periods(p_term_id, school_year, p_periods, true);

  select jsonb_object_agg(kind, jsonb_build_object(
    'kind', range_kind,
    'start', case when range_kind = 'dates' then to_jsonb(starts_on) else to_jsonb(start_week) end,
    'end', case when range_kind = 'dates' then to_jsonb(ends_on) else to_jsonb(end_week) end
  )) into legacy_ranges
  from public.calendar_periods
  where term_id = p_term_id and kind <> 'session';

  -- The legacy trigger sees the same set and performs no row changes.
  update public.calendar_terms
  set period = legacy_ranges -> 'study', rk1 = legacy_ranges -> 'rk1', rk2 = legacy_ranges -> 'rk2'
  where id = p_term_id and (period, rk1, rk2)
    is distinct from (legacy_ranges -> 'study', legacy_ranges -> 'rk1', legacy_ranges -> 'rk2');

  return query select * from public.calendar_periods where term_id = p_term_id order by kind;
end;
$$;

create function public.calendar_periods_save(p_term_id text, p_calendar_id text, p_periods jsonb)
returns setof public.calendar_periods
language sql security invoker set search_path = '' as $$
  select * from private.calendar_periods_save(p_term_id, p_calendar_id, p_periods);
$$;

revoke all on function private.legacy_calendar_periods(jsonb, jsonb, jsonb),
  private.decode_calendar_periods(jsonb), private.lock_calendar_periods_parent(text, text),
  private.write_calendar_periods(text, text, jsonb, boolean), private.sync_legacy_calendar_periods(),
  private.calendar_periods_save(text, text, jsonb), public.calendar_periods_save(text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function private.calendar_periods_save(text, text, jsonb),
  public.calendar_periods_save(text, text, jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
