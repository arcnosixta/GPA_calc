-- Serialise history capture across different subjects of the same account.
-- This lock is independent of profile/group-plan locks. The aggregate is a
-- separate statement after the wait, so READ COMMITTED sees the prior writer.
create or replace function private.capture_gpa_snapshot(target_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if target_user_id is null or not exists (select 1 from auth.users where id = target_user_id) then
    return;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('scholarpath:gpa:' || target_user_id::text, 0)
  );
  insert into public.gamification_gpa_snapshots(user_id, gpa, graded_credits)
  select target_user_id,
    sum(grade_points * credits) / nullif(sum(credits) filter (where grade_points is not null), 0),
    coalesce(sum(credits) filter (where grade_points is not null), 0)
  from public.student_results where student_id = target_user_id;
end;
$$;
