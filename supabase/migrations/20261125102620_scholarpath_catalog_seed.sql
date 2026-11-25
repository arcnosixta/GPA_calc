-- Shared semester directory. Real institution catalogues have dedicated migrations.
-- Synthetic universities, groups, subjects and calendars belong in tests/fixtures/catalog.sql.
insert into public.semesters(number, title)
select number, number || ' семестр' from generate_series(1, 8) as number
on conflict (number) do nothing;
