import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = ["96000000-0000-4000-8000-000000000001", "96000000-0000-4000-8000-000000000002"];
let db, subjectId, beforeMigration, period, semester;
async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint sixteen_actor");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) { await db.exec("rollback to savepoint sixteen_actor"); throw error; }
  finally {
    await db.exec("release savepoint sixteen_actor; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const weeks = (value = null, count = 16) => Array.from({ length: count }, (_, index) => ({ week_number: index + 1, lecture: value, practice: value, srsp: value }));
const get = (user = users[0], id = subjectId) => asUser(user, async () => (await db.query("select public.weekly_gradebook_get($1) as data", [id])).rows[0].data);
const save = (rows, rk1 = null, rk2 = null, exam = null, user = users[0], id = subjectId) => asUser(user,
  async () => (await db.query("select public.weekly_gradebook_save($1,$2,$3,$4,$5) as data", [id, JSON.stringify(rows), rk1, rk2, exam])).rows[0].data);
const home = (user = users[0], week = null) => asUser(user,
  async () => (await db.query("select public.weekly_gamification_home($1,$2,$3) as data", [period.academic_year, period.term, week])).rows[0].data);
const denied = (action, code = "42501") => assert.rejects(action, (error) => error.code === code);

describe("historical sixteen-week learning migration before the fifteen-week model", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      grant usage on schema auth to anon,authenticated,service_role;
      grant execute on function auth.uid() to anon,authenticated,service_role;
    `);
    const directory = new URL("../../supabase/migrations/", import.meta.url);
    const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    const target = names.find((name) => name.endsWith("_sixteen_week_academic_years.sql"));
    assert.ok(target);
    for (const name of names.filter((name) => name < target)) await db.exec(await readFile(new URL(name, directory), "utf8"));
    await loadTestCatalog(db);
    period = (await db.query("select * from private.weekly_ranking_calendar(statement_timestamp())")).rows[0];
    semester = period.term === 1 ? 5 : 6;
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.invalid`]);
    await db.exec("begin");
    subjectId = await asUser(users[0], async () => {
      const id = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('math',$1,$2) returning id", [period.academic_year, semester])).rows[0].id;
      await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,80,80,80)", [id]);
      await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('math','2022-2023',3)");
      return id;
    });
    await save(weeks(80, 14), 80, 80, 80);
    await db.query("update private.quiz_wallets set coins=7 where user_id=$1", [users[0]]);
    await db.exec("insert into public.academic_calendars(id,university_id,academic_year,scope) select 'sixteen-calendar',id,'2023-2024','Historical' from public.universities limit 1");
    beforeMigration = {
      book: await get(),
      legacy: (await db.query("select * from public.assessments where student_subject_id=$1", [subjectId])).rows[0],
      wallet: (await db.query("select * from private.quiz_wallets where user_id=$1", [users[0]])).rows[0],
      history: (await db.query("select * from public.gamification_gpa_snapshots order by snapshot_id")).rows,
    };
    await db.exec("commit");
    await db.exec(await readFile(new URL(target, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("academic years backfill historical references and server current/prior/next with real date boundaries", async () => {
    const catalog = await asUser(users[0], async () => (await db.query("select id,label,starts_on::text as starts_on,ends_on::text as ends_on from public.academic_years order by id")).rows);
    const current = Number(period.academic_year.slice(0, 4));
    for (const id of ["2022-2023", "2023-2024", ...[-1, 0, 1].map((offset) => `${current + offset}-${current + offset + 1}`)]) {
      const year = catalog.find((row) => row.id === id); assert.ok(year, id);
      assert.equal(String(year.starts_on).slice(0, 10), id.slice(0, 4) + "-08-01");
      assert.equal(String(year.ends_on).slice(0, 10), id.slice(5) + "-07-31");
    }
    await denied(asUser(users[0], () => db.query("insert into public.academic_years(id,label,starts_on,ends_on) values('2399-2400','Forged','2399-08-01','2400-07-31')")));
    await denied(asUser(null, () => db.query("select * from public.academic_years"), "anon"));
    await denied(asUser(users[0], () => db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('english','2399-2400',3)")), "23503");
  });

  test("old fourteen-week rows and historical marks remain intact; weeks 15/16 are unknown without XP or history rewrites", async () => {
    const book = await get();
    assert.equal(book.weeks.length, 16); assert.deepEqual(book.weeks.slice(0, 14), beforeMigration.book.weeks);
    assert.deepEqual(book.weeks.slice(14), weeks().slice(14));
    assert.equal(book.half1, 80); assert.equal(book.half2, null); assert.equal(book.final_score, null);
    assert.deepEqual((await db.query("select * from public.assessments where student_subject_id=$1", [subjectId])).rows[0], beforeMigration.legacy);
    assert.deepEqual((await db.query("select * from private.quiz_wallets where user_id=$1", [users[0]])).rows[0], beforeMigration.wallet);
    assert.deepEqual((await db.query("select * from public.gamification_gpa_snapshots order by snapshot_id")).rows, beforeMigration.history);
  });

  test("eight weeks feed each half, preserving approved 30/30/40 weighting and exact final result", async () => {
    const input = weeks().map((row) => row.week_number <= 8 ? { ...row, lecture: 100, practice: 80, srsp: 60 } : { ...row, lecture: 0, practice: 20, srsp: 40 });
    let result = await save(input, 70, 90, 50);
    assert.equal(result.half1, 75); assert.equal(result.half2, 55); assert.equal(result.final_score, 59); assert.equal(result.grade, "D+");
    const boundary = weeks(0); boundary[7] = { week_number: 8, lecture: 100, practice: 100, srsp: 100 }; boundary[8] = { week_number: 9, lecture: 80, practice: 80, srsp: 80 };
    result = await save(boundary, 0, 0, 0);
    assert.equal(result.half1, 6.25); assert.equal(result.half2, 5); assert.equal(result.final_score, 3);
    assert.equal(Number((await db.query("select final_score from public.student_results where id=$1", [subjectId])).rows[0].final_score), 3);
  });

  test("zero is known while any missing week-16 component or standalone assessment prevents completion", async () => {
    assert.equal((await save(weeks(0), 0, 0, 0)).final_score, 0);
    const incomplete = weeks(0); incomplete[15].srsp = null;
    const result = await save(incomplete, 0, 0, 0);
    assert.equal(result.half1, 0); assert.equal(result.half2, null); assert.equal(result.final_score, null);
    assert.equal((await save(weeks(100), null, 100, 100)).half1, null);
    assert.equal((await save(weeks(100), 100, 100, null)).final_score, null);
    assert.equal((await save(weeks(100), 100, 100, 100)).final_score, 100);
  });

  test("the new denominator 160 does not round a decimal tail across the 74.5 grade boundary", async () => {
    const scores = [0.09999999999999999, 69.9, ...Array(8).fill(80), 10, ...Array(37).fill(0)];
    const input = weeks().map((row, i) => ({ ...row, lecture: scores[i * 3], practice: scores[i * 3 + 1], srsp: scores[i * 3 + 2] }));
    let result = await save(input, 100, 100, 100);
    assert.equal(result.final_score, 74); assert.equal(result.grade, "C+");
    input[0].lecture = 0.1; result = await save(input, 100, 100, 100);
    assert.equal(result.final_score, 75); assert.equal(result.grade, "B−");
  });

  test("save requires sixteen unique weeks atomically and preserves owner-only access", async () => {
    const initial = await get();
    await denied(save(weeks(100, 14), 100, 100, 100), "22023");
    const duplicate = weeks(0); duplicate[15].week_number = 1;
    await denied(save(duplicate), "22023"); assert.deepEqual(await get(), initial);
    await denied(get(users[1])); await denied(save(weeks(100), 100, 100, 100, users[1]));
    await denied(asUser(null, () => db.query("select public.weekly_gradebook_get($1)", [subjectId]), "anon"));
    assert.deepEqual(await asUser(users[1], async () => (await db.query("select * from public.weekly_assessments where student_subject_id=$1", [subjectId])).rows), []);
  });

  test("weeks 15/16 power ranking availability and XP, excluding hidden strangers and unfilled weeks", async () => {
    const input = weeks(); input[14] = { week_number: 15, lecture: 0, practice: 0, srsp: 0 }; input[15] = { week_number: 16, lecture: 100, practice: 100, srsp: 100 };
    await save(input);
    const other = await asUser(users[1], async () => (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('math',$1,$2) returning id", [period.academic_year, semester])).rows[0].id);
    const hidden = weeks(); hidden[12] = { week_number: 13, lecture: 100, practice: 100, srsp: 100 };
    await save(hidden, null, null, null, users[1], other);
    let data = await home();
    assert.deepEqual(data.available_weeks, [15, 16]); assert.equal(data.period.week, 16); assert.equal(data.me.gpa, 4); assert.equal(data.me.growth, 4);
    assert.equal((await home(users[0], 14)).me.gpa, null);
    assert.deepEqual((await home(users[1])).available_weeks, [13]);
    await asUser(users[0], () => db.query("select public.weekly_gamification_set_ranking(true,$1,$2,16)", [period.academic_year, period.term]));
    data = await home(users[1]); assert.deepEqual(data.available_weeks, [13, 15, 16]);
    const xp = await asUser(users[0], async () => (await db.query("select public.experience_summary() as data")).rows[0].data);
    assert.equal(xp.week, 16); assert.equal(xp.current_gpa, 4); assert.equal(xp.gpa_xp, 500);
    assert.equal(Number((await db.query("select coins from private.quiz_wallets where user_id=$1", [users[0]])).rows[0].coins), 7);
    await save(input); assert.equal((await asUser(users[0], async () => (await db.query("select public.experience_summary() as data")).rows[0].data)).gpa_xp, 500);
    const capture = (await db.query("select prosrc from pg_proc where oid='private.capture_gpa_snapshot(uuid)'::regprocedure")).rows[0].prosrc;
    assert.ok(capture.indexOf("pg_advisory_xact_lock") < capture.indexOf("select sum"));
  });
});
