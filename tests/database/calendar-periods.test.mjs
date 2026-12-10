import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = "20261202131408_calendar_periods.sql";
const migrations = new URL("../../supabase/migrations/", import.meta.url);
const [student, otherStudent, moderator, admin] = Array.from({ length: 4 }, (_, index) =>
  "89000000-0000-4000-8000-00000000000" + (index + 1));
let db;
let originalMetadata;
let originalResults;

const readMetadata = async () => (await db.query(
  "select to_jsonb(c) as calendar, to_jsonb(s) as source from public.academic_calendars c left join public.academic_sources s on s.id=c.source_id order by c.id",
)).rows;
const readResults = async () => (await db.query(
  "select r.academic_year,r.credits,r.grade,f.grade as forecast from public.student_results r join public.grade_forecasts f on f.student_subject_id=r.id",
)).rows;
const periods = async (id) => (await db.query(
  "select to_jsonb(p) as data from public.calendar_periods p where term_id=$1 order by kind", [id],
)).rows.map(({ data }) => data);
const legacy = async (id) => (await db.query(
  "select period,rk1,rk2 from public.calendar_terms where id=$1", [id],
)).rows[0];
const legacyRange = (kind, start, end) => ({ kind, start, end });
const dates = (kind, starts_on, ends_on) => ({ kind, range_kind: "dates", starts_on, ends_on });
const weeks = (kind, start_week, end_week) => ({ kind, range_kind: "weeks", start_week, end_week });
const save = async (items, term = "calendar-local-term", calendar = "calendar-local") => (await db.query(
  "select to_jsonb(p) as data from public.calendar_periods_save($1,$2,$3) p order by kind",
  [term, calendar, JSON.stringify(items)],
)).rows.map(({ data }) => data);
const rejects = (action, [first, ...rest] = ["23514"]) =>
  assert.rejects(action, (error) => [first, ...rest].includes(error.code));

async function usingRole(user, action, role = "authenticated") {
  await db.exec("savepoint calendar_role");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    if (role) await db.exec("set local role " + role);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint calendar_role");
    throw error;
  } finally {
    await db.exec("release savepoint calendar_role; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

describe("calendar period migration, legacy bridge and role-scoped API", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(
      "create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;" +
      "create schema auth;" +
      "create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');" +
      "create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;" +
      "grant usage on schema auth to anon,authenticated,service_role;" +
      "grant execute on function auth.uid() to anon,authenticated,service_role;"
    );
    for (const file of (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort()) {
      if (file === migration) {
        for (const user of [student, otherStudent, moderator, admin]) {
          await db.query("insert into auth.users(id,email) values($1,$2)", [user, user + "@example.com"]);
        }
        await db.query("update public.user_roles set role='moderator' where user_id=$1", [moderator]);
        await db.query("update public.user_roles set role='admin' where user_id=$1", [admin]);
        await db.query("insert into public.universities(id,name,created_by) values('calendar-fixture','Calendar QA',$1)", [moderator]);
        await db.exec(
          "insert into public.academic_sources(id,university_id,academic_year,title,url,checked_at,scope) " +
          "values('calendar-source','calendar-fixture','2027-2028','Verified fixture','https://example.com/calendar.pdf','2027-08-30','First year');" +
          "insert into public.academic_calendars(id,university_id,academic_year,scope,status,source_id) values " +
          "('calendar-official','calendar-fixture','2027-2028','First year','official','calendar-source')," +
          "('calendar-local','calendar-fixture','2027-2028','Local fixture','local',null)," +
          "('calendar-unrelated','central','2027-2028','Unrelated fixture','local',null);" +
          "insert into public.calendar_terms(id,calendar_id,season,period,rk1,rk2) values " +
          "('calendar-official-term','calendar-official','spring','{\"kind\":\"dates\",\"start\":\"2028-02-01\",\"end\":\"2028-03-31\"}'," +
          "'{\"kind\":\"dates\",\"start\":\"2028-02-29\",\"end\":\"2028-02-29\"}',null)," +
          "('calendar-local-term','calendar-local','spring','{\"kind\":\"weeks\",\"start\":1.0,\"end\":16}'," +
          "'{\"kind\":\"weeks\",\"start\":7,\"end\":8}','null')," +
          "('calendar-unrelated-term','calendar-unrelated','spring',null,null,null);"
        );
        await db.exec("begin");
        await usingRole(student, async () => {
          const { rows: [subject] } = await db.query(
            "insert into public.student_subjects(subject_id,academic_year,semester) values('math','2025-2026',3) returning id",
          );
          await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,80,90,100)", [subject.id]);
          await db.query("insert into public.grade_forecasts(student_subject_id,grade) values($1,'A')", [subject.id]);
          originalResults = await readResults();
        });
        await db.exec("commit");
        originalMetadata = await readMetadata();
      }
      await db.exec(await readFile(new URL(file, migrations), "utf8"));
      if (file.endsWith("_scholarpath_catalog_seed.sql")) await loadTestCatalog(db);
    }
    assert.ok(originalMetadata, "calendar migration was applied after legacy fixture creation");
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("backfills real dates and whole weeks while retaining source, status and personal records", async () => {
    assert.deepEqual(await readMetadata(), originalMetadata);
    assert.deepEqual(await usingRole(student, readResults), originalResults);
    const fixtureRanges = (await db.query(
      "select term_id,kind,range_kind,starts_on::text,ends_on::text,start_week,end_week " +
      "from public.calendar_periods where term_id like 'calendar-%' order by term_id,kind",
    )).rows;
    assert.deepEqual(fixtureRanges, [
      ["calendar-local-term", "rk1", "weeks", null, null, 7, 8],
      ["calendar-local-term", "study", "weeks", null, null, 1, 16],
      ["calendar-official-term", "rk1", "dates", "2028-02-29", "2028-02-29", null, null],
      ["calendar-official-term", "study", "dates", "2028-02-01", "2028-03-31", null, null],
    ].map(([term_id, kind, range_kind, starts_on, ends_on, start_week, end_week]) =>
      ({ term_id, kind, range_kind, starts_on, ends_on, start_week, end_week })));
    assert.deepEqual((await db.query(
      "select count(*)::int as count from public.calendar_periods p join public.calendar_terms t on t.id=p.term_id " +
      "join public.academic_calendars c on c.id=t.calendar_id where c.status='local' and c.university_id='central'",
    )).rows, [{ count: 4 }]);
    assert.deepEqual((await db.query(
      "select count(*)::int as count from public.academic_calendars where university_id='aiu'",
    )).rows, [{ count: 0 }]);
    assert.deepEqual((await db.query(
      "select pg_typeof(starts_on)::text as date_type,pg_typeof(start_week)::text as week_type from public.calendar_periods limit 1",
    )).rows, [{ date_type: "date", week_type: "smallint" }]);
  });

  test("typed save and legacy writes keep one schedule; students reread it unchanged across time zones", async () => {
    const first = await usingRole(moderator, () => save([
      weeks("study", 1, 16), weeks("rk1", 8, 8), weeks("rk2", 14, 14), weeks("session", 17, 18),
    ]));
    assert.deepEqual(await legacy("calendar-local-term"), {
      period: legacyRange("weeks", 1, 16), rk1: legacyRange("weeks", 8, 8), rk2: legacyRange("weeks", 14, 14),
    });

    const term = await usingRole(moderator, () => db.query(
      "update public.calendar_terms set rk1=$1,rk2=null where id='calendar-local-term' returning id",
      [JSON.stringify(legacyRange("weeks", 7, 7))],
    ));
    assert.equal(term.rows.length, 1);
    const projected = await usingRole(student, () => periods("calendar-local-term"));
    assert.deepEqual(projected.map(({ kind, start_week }) => [kind, start_week]), [
      ["rk1", 7], ["session", 17], ["study", 1],
    ]);
    assert.equal(projected.find(({ kind }) => kind === "session").id, first.find(({ kind }) => kind === "session").id);

    await usingRole(moderator, () => db.query(
      "insert into public.calendar_terms(calendar_id, season, period) values ('calendar-local','autumn',$1)",
      [JSON.stringify(legacyRange("weeks", 1, 14))],
    ));
    assert.deepEqual((await db.query(
      "select p.kind,p.start_week,p.end_week from public.calendar_periods p join public.calendar_terms t on t.id=p.term_id " +
      "where t.calendar_id='calendar-local' and t.season='autumn'",
    )).rows, [{ kind: "study", start_week: 1, end_week: 14 }]);

    const typed = await usingRole(moderator, () => save([
      dates("study", "2028-02-01", "2028-02-29"), weeks("rk1", 7, 8), dates("session", "2028-03-01", "2028-03-09"),
    ]));
    assert.equal(typed.find(({ kind }) => kind === "study").id, first.find(({ kind }) => kind === "study").id);
    assert.deepEqual((await legacy("calendar-local-term")).period, legacyRange("dates", "2028-02-01", "2028-02-29"));

    await db.exec("set local time zone 'Pacific/Kiritimati'");
    assert.deepEqual(await usingRole(student, () => periods("calendar-local-term")), typed);
    await db.exec("set local time zone 'America/Los_Angeles'");
    assert.deepEqual(await usingRole(otherStudent, () => periods("calendar-local-term")), typed);
    assert.deepEqual(await usingRole(moderator, () => save([])), []);
    assert.deepEqual(await legacy("calendar-local-term"), { period: null, rk1: null, rk2: null });
  });

  test("rejects invalid combinations atomically and enforces storage FK, bounds and uniqueness", async () => {
    const before = await periods("calendar-local-term");
    const oldBefore = await legacy("calendar-local-term");
    const invalidCases = [
      [[dates("study", "2027-02-29", "2027-03-01")], ["22008"]],
      [[dates("study", "29 февраля", "2028-03-01")]],
      [[dates("study", "2028-02-03", "2028-02-02")]],
      [[dates("session", "2029-01-01", "2029-01-31")]],
      [[weeks("study", 2, 14), weeks("rk1", 1, 2)]],
      [[weeks("rk1", 7, 8), weeks("rk2", 8, 9)]],
      [[dates("study", "2028-02-01", "2028-02-28"), dates("rk2", "2028-02-29", "2028-02-29")]],
      [[weeks("study", 1, 53), weeks("rk2", 53, 54)]],
      [[weeks("session", 1.5, 2)]],
      [[weeks("study", 0, 14)]],
      [[weeks("study", "1", 14)]],
      [[weeks("study", 1, 14), weeks("study", 1, 15)]],
      [[{ ...weeks("study", 1, 14), starts_on: "2028-01-01" }]],
    ];
    for (const [items, codes] of invalidCases) {
      await rejects(usingRole(moderator, () => save(items)), codes);
    }
    assert.deepEqual(await periods("calendar-local-term"), before);
    assert.deepEqual(await legacy("calendar-local-term"), oldBefore);

    const insert = (term, kind, start, end) => db.query(
      "insert into public.calendar_periods(term_id,kind,range_kind,start_week,end_week) values($1,$2,'weeks',$3,$4)",
      [term, kind, start, end],
    );
    await rejects(usingRole(null, () => insert("unknown-term", "study", 1, 16), null), ["23503"]);
    await rejects(usingRole(null, () => insert("calendar-local-term", "study", 1, 16), null), ["23505"]);
    await rejects(usingRole(null, () => insert("calendar-local-term", "session", 18, 17), null));
  });

  test("read scope follows the parent; writes require the proper role and protect official attribution", async () => {
    const official = "calendar-official-term";
    const viewerPeriods = await usingRole(student, () => periods(official));
    assert.equal(viewerPeriods.length, 2);
    assert.deepEqual(await usingRole(otherStudent, () => periods(official)), viewerPeriods);
    await rejects(usingRole(null, () => periods(official), "anon"), ["42501"]);
    await rejects(usingRole(null, () => save([]), "anon"), ["42501"]);
    await rejects(usingRole(null, () => save([])), ["42501"]);
    await rejects(usingRole(student, () => save([])), ["42501"]);
    await rejects(usingRole(otherStudent, () => save([])), ["42501"]);
    await rejects(usingRole(moderator, () => save([], official, "calendar-official")), ["42501"]);
    await rejects(usingRole(moderator, () => save([], "calendar-unrelated-term", "calendar-unrelated")), ["42501"]);
    await rejects(usingRole(admin, () => save([], official, "calendar-local")), ["P0002"]);

    await usingRole(moderator, async () => {
      const demotion = await db.query(
        "update public.academic_calendars set status='local',source_id=null where id='calendar-official' returning id",
      );
      assert.equal(demotion.rows.length, 0);
      const source = await db.query("update public.academic_sources set scope='Changed' where id='calendar-source' returning id");
      assert.equal(source.rows.length, 0);
      const oldClient = await db.query("update public.calendar_terms set rk1=null where id=$1 returning id", [official]);
      assert.equal(oldClient.rows.length, 0);
    });
    assert.deepEqual(await readMetadata(), originalMetadata);

    for (const statement of [
      "insert into public.calendar_periods(term_id,kind,range_kind,start_week,end_week) values('calendar-local-term','session','weeks',17,18)",
      "update public.calendar_periods set start_week=2 where term_id='calendar-local-term' and kind='study'",
      "delete from public.calendar_periods where term_id='calendar-local-term'",
    ]) {
      await rejects(usingRole(admin, () => db.query(statement)), ["42501"]);
    }
    const published = await usingRole(admin, () => save([dates("session", "2028-04-01", "2028-04-14")], official, "calendar-official"));
    assert.deepEqual(await usingRole(student, () => periods(official)), published);
    assert.deepEqual(await readMetadata(), originalMetadata);
  });
});
