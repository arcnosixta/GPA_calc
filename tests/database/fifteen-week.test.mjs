import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = [1, 2, 3].map((id) => `99000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
let db, subjectId, partialId, otherId, period, semester, original;
async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint fifteen_actor");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) { await db.exec("rollback to savepoint fifteen_actor"); throw error; }
  finally {
    await db.exec("release savepoint fifteen_actor; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const weeks = (score = null, count = 15) => Array.from({ length: count }, (_, index) => ({ week_number: index + 1, lecture: score, practice: score, srsp: score }));
const get = () => asUser(users[0], async () => (await db.query("select public.weekly_gradebook_get($1) as data", [subjectId])).rows[0].data);
const save = (input, rk1 = null, rk2 = null, exam = null, user = users[0], id = subjectId) => asUser(user,
  async () => (await db.query("select public.weekly_gradebook_save($1,$2,$3,$4,$5) as data", [id, JSON.stringify(input), rk1, rk2, exam])).rows[0].data);
const home = (user = users[0], week = null) => asUser(user,
  async () => (await db.query("select public.weekly_gamification_home($1,$2,$3) as data", [period.academic_year, period.term, week])).rows[0].data);
const denied = (action, code = "42501") => assert.rejects(action, (error) => error.code === code);

describe("fifteen-week semester, asymmetric halves and lossless owner-only week-16 archive", { concurrency: false }, () => {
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
    const target = names.find((name) => name.endsWith("_fifteen_week_gradebook.sql")); assert.ok(target);
    for (const name of names.filter((name) => name !== target)) await db.exec(await readFile(new URL(name, directory), "utf8"));
    await loadTestCatalog(db);
    period = (await db.query("select * from private.weekly_ranking_calendar(statement_timestamp())")).rows[0];
    semester = period.term === 1 ? 5 : 6;
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.invalid`]);
    await db.query("update public.user_roles set role='admin' where user_id=$1", [users[2]]);
    await db.exec("begin");
    async function add(user, catalogue) {
      return asUser(user, async () => (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values($1,$2,$3) returning id", [catalogue, period.academic_year, semester])).rows[0].id);
    }
    subjectId = await add(users[0], "math"); partialId = await add(users[0], "english"); otherId = await add(users[1], "math");
    const complete = weeks(40, 16); complete[15] = { week_number: 16, lecture: 100, practice: 100, srsp: 100 };
    const partial = weeks(null, 16); partial[15] = { week_number: 16, lecture: 0, practice: 88.5, srsp: null };
    await save(complete, 80, 90, 100); await save(partial, null, null, null, users[0], partialId);
    await save(weeks(null, 16), null, null, null, users[1], otherId);
    await db.query("update private.quiz_wallets set coins=37 where user_id=$1", [users[0]]);
    original = {
      book: await get(),
      rows: (await db.query("select student_subject_id,week_number,lecture,practice,srsp from public.weekly_assessments order by student_subject_id,week_number")).rows,
      wallets: (await db.query("select * from private.quiz_wallets order by user_id")).rows,
      rewards: (await db.query("select * from private.gpa_xp_rewards order by user_id,milestone_key")).rows,
      history: (await db.query("select * from public.gamification_gpa_snapshots order by snapshot_id")).rows,
    };
    await db.exec("commit");
    await db.exec(await readFile(new URL(target, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("migration preserves every week-16 value in the archive and leaves weeks 1–15, controls, wallets and factual history untouched", async () => {
    const active = (await db.query("select student_subject_id,week_number,lecture,practice,srsp from public.weekly_assessments order by student_subject_id,week_number")).rows;
    const archive = (await db.query("select student_subject_id,week_number,lecture,practice,srsp from public.weekly_assessment_archives order by student_subject_id,week_number")).rows;
    assert.deepEqual(active, original.rows.filter((row) => row.week_number <= 15));
    assert.deepEqual(archive, original.rows.filter((row) => row.week_number === 16));
    assert.equal(archive.length, 3);
    const partial = archive.find((row) => row.student_subject_id === partialId);
    assert.equal(Number(partial.lecture), 0); assert.equal(Number(partial.practice), 88.5); assert.equal(partial.srsp, null);
    const book = await get(); assert.equal(book.weeks.length, 15); assert.deepEqual(book.weeks, original.book.weeks.slice(0, 15));
    assert.deepEqual([book.rk1, book.rk2, book.exam], [80, 90, 100]);
    assert.deepEqual((await db.query("select * from private.quiz_wallets order by user_id")).rows, original.wallets);
    assert.deepEqual((await db.query("select * from private.gpa_xp_rewards order by user_id,milestone_key")).rows, original.rewards);
    assert.deepEqual((await db.query("select * from public.gamification_gpa_snapshots order by snapshot_id")).rows, original.history);
  });

  test("seven-week and eight-week halves each receive exactly thirty percent of the final grade", async () => {
    const firstHigh = weeks().map((row) => ({ ...row, lecture: row.week_number <= 7 ? 100 : 0, practice: row.week_number <= 7 ? 100 : 0, srsp: row.week_number <= 7 ? 100 : 0 }));
    let result = await save(firstHigh, 0, 0, 0);
    assert.deepEqual([result.half1, result.half2, result.final_score], [50, 0, 15]);
    const secondHigh = firstHigh.map((row) => ({ ...row, lecture: 100 - row.lecture, practice: 100 - row.practice, srsp: 100 - row.srsp }));
    result = await save(secondHigh, 0, 0, 0);
    assert.deepEqual([result.half1, result.half2, result.final_score], [0, 50, 15]);
    const mixed = weeks().map((row) => row.week_number <= 7 ? { ...row, lecture: 100, practice: 80, srsp: 60 } : { ...row, lecture: 0, practice: 20, srsp: 40 });
    result = await save(mixed, 70, 90, 50);
    assert.deepEqual([result.half1, result.half2, result.final_score, result.grade], [75, 55, 59, "D+"]);
  });

  test("week 7 belongs to RK1 and week 8 belongs to RK2 without shifting saved marks", async () => {
    const input = weeks(0); input[6] = { week_number: 7, lecture: 100, practice: 100, srsp: 100 }; input[7] = { week_number: 8, lecture: 100, practice: 100, srsp: 100 };
    const result = await save(input, 0, 0, 0);
    assert.ok(Math.abs(result.half1 - 300 / 42) < 1e-12); assert.equal(result.half2, 6.25); assert.equal(result.final_score, 4);
    assert.equal(Number((await db.query("select final_score from public.student_results where id=$1", [subjectId])).rows[0].final_score), 4);
  });

  test("known zero counts, but one missing weekly mark or required control leaves its half or final unknown", async () => {
    assert.deepEqual([(await save(weeks(0), 0, 0, 0)).final_score, (await get()).grade], [0, "F"]);
    const partial = weeks(0); partial[14].srsp = null;
    const result = await save(partial, 0, 0, 0);
    assert.deepEqual([result.half1, result.half2, result.final_score], [0, null, null]);
    assert.equal((await save(weeks(100), null, 100, 100)).half1, null);
    assert.equal((await save(weeks(100), 100, 100, null)).final_score, null);
    assert.equal((await save(weeks(100), 100, 100, 100)).final_score, 100);
  });

  test("the exact 1120 denominator preserves decimal tails below a 74.5 score boundary", async () => {
    const scores = [0.09999999999999999, 69.9, ...Array(7).fill(80), ...Array(36).fill(0)];
    const input = weeks().map((row, index) => ({ ...row, lecture: scores[index * 3], practice: scores[index * 3 + 1], srsp: scores[index * 3 + 2] }));
    let result = await save(input, 100, 100, 100);
    assert.deepEqual([result.final_score, result.grade], [74, "C+"]);
    input[0].lecture = 0.1; result = await save(input, 100, 100, 100);
    assert.deepEqual([result.final_score, result.grade], [75, "B−"]);
  });

  test("fifteen unique rows are mandatory and retries never modify the archive or add history", async () => {
    const initial = await get();
    await denied(save(weeks(100, 16), 100, 100, 100), "22023");
    const duplicate = weeks(0); duplicate[14].week_number = 1;
    await denied(save(duplicate), "22023"); assert.deepEqual(await get(), initial);
    const archive = (await db.query("select * from public.weekly_assessment_archives order by student_subject_id")).rows;
    await save(weeks(80), 80, 80, 80);
    const count = Number((await db.query("select count(*) from public.gamification_gpa_snapshots")).rows[0].count);
    await save(weeks(80).reverse(), 80, 80, 80);
    assert.equal(Number((await db.query("select count(*) from public.gamification_gpa_snapshots")).rows[0].count), count);
    assert.deepEqual((await db.query("select * from public.weekly_assessment_archives order by student_subject_id")).rows, archive);
  });

  test("ranking availability and current XP exclude archived week 16 without revoking its earned rewards", async () => {
    const data = await home(); assert.equal(data.period.week, 15); assert.deepEqual(data.available_weeks, Array.from({ length: 15 }, (_, index) => index + 1));
    await denied(home(users[0], 16), "22023");
    const xp = await asUser(users[0], async () => (await db.query("select public.experience_summary() as data")).rows[0].data);
    assert.equal(xp.week, 15); assert.equal(xp.current_gpa, 0.5); assert.equal(xp.gpa_xp, 500);
    assert.equal((await db.query("select * from private.weekly_gpa_totals($1,$2,$3) where week=16", [users[0], period.academic_year, period.term])).rows.length, 0);
    const capture = (await db.query("select prosrc from pg_proc where oid='private.capture_gpa_snapshot(uuid)'::regprocedure")).rows[0].prosrc;
    assert.ok(capture.indexOf("pg_advisory_xact_lock") < capture.indexOf("select sum"));
    assert.equal(Number((await db.query("select coins from private.quiz_wallets where user_id=$1", [users[0]])).rows[0].coins), 37);
  });

  test("only the owner can read archived scores, including against administrators; client writes remain forbidden", async () => {
    const ownerRows = await asUser(users[0], async () => (await db.query("select * from public.weekly_assessment_archives order by student_subject_id")).rows);
    assert.equal(ownerRows.length, 2);
    for (const user of [users[1], users[2]]) {
      assert.deepEqual(await asUser(user, async () => (await db.query("select * from public.weekly_assessment_archives where student_subject_id=$1", [subjectId])).rows), []);
    }
    await denied(asUser(users[0], () => db.query("update public.weekly_assessment_archives set lecture=100 where student_subject_id=$1", [subjectId])));
    await denied(asUser(users[0], () => db.query("delete from public.weekly_assessment_archives where student_subject_id=$1", [subjectId])));
    await denied(asUser(null, () => db.query("select * from public.weekly_assessment_archives"), "anon"));
    await denied(save(weeks(100), 100, 100, 100, users[1]));
  });
});
