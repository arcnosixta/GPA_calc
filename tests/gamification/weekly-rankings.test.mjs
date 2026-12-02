import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = [1, 2, 3, 4].map((id) => `91000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
let db, beforeMigration;
async function asUser(id, action, role = "authenticated") {
  await db.exec("savepoint weekly_rank_actor");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [id ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) { await db.exec("rollback to savepoint weekly_rank_actor"); throw error; }
  finally {
    await db.exec("release savepoint weekly_rank_actor; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const home = (user = users[0], year = "2026-2027", term = 1, week = 1) => asUser(user,
  async () => (await db.query("select public.weekly_gamification_home($1,$2,$3) as data", [year, term, week])).rows[0].data);
const toggle = (user, enabled = true, year = "2026-2027", term = 1, week = 1) => asUser(user,
  async () => (await db.query("select public.weekly_gamification_set_ranking($1,$2,$3,$4) as data", [enabled, year, term, week])).rows[0].data);
async function addBook(user, subject = "weekly-rank-3", scores = {}, semester = 5, year = "2026-2027") {
  return asUser(user, async () => {
    const id = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values($1,$2,$3) returning id", [subject, year, semester])).rows[0].id;
    const weeks = Array.from({ length: 14 }, (_, index) => {
      const score = scores[index + 1];
      const [lecture, practice, srsp] = Array.isArray(score) ? score : [score ?? null, score ?? null, score ?? null];
      return { week_number: index + 1, lecture, practice, srsp };
    });
    await db.query("select public.weekly_gradebook_save($1,$2,null,null,null)", [id, JSON.stringify(weeks)]);
    return id;
  });
}
const denied = (action, codes = ["42501"]) => assert.rejects(action, (error) => codes.includes(error.code));

describe("historical 14-week model before 16: rankings, neighbouring weeks and publication consent", { concurrency: false }, () => {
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
    const allNames = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    const cutoff = allNames.find((name) => name.endsWith("_sixteen_week_academic_years.sql"));
    assert.ok(cutoff, "The 16-week transition must remain a separate migration");
    // Archived 14-week contract. Current behaviour is covered by sixteen-week.test.mjs.
    const names = allNames.filter((name) => name < cutoff);
    const target = names.find((name) => name.endsWith("_weekly_gamification_rankings.sql"));
    assert.ok(target);
    // Teammates' existing migrations currently have later local timestamps.
    // Production history is reconciled by the integrator before applying this.
    const weeklyExperience = names.find((name) => name.endsWith("_weekly_gpa_experience.sql"));
    for (const name of names.filter((name) => name !== target && name !== weeklyExperience)) await db.exec(await readFile(new URL(name, directory), "utf8"));
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.invalid`]);
    await db.exec(`
      insert into public.universities(id,name) values('weekly-rank-university','Weekly University');
      insert into public.programs(id,university_id,name) values('weekly-rank-program','weekly-rank-university','Weekly Program');
      insert into public.study_groups(id,program_id,name,year) values('weekly-rank-group','weekly-rank-program','Weekly Group',3);
      insert into public.subjects(id,program_id,title,credits) values
        ('weekly-rank-3','weekly-rank-program','Three',3),('weekly-rank-2','weekly-rank-program','Two',2),
        ('weekly-rank-5','weekly-rank-program','Five',5),('weekly-rank-1','weekly-rank-program','One',1),
        ('weekly-rank-30a','weekly-rank-program','Thirty A',30),('weekly-rank-30b','weekly-rank-program','Thirty B',30),
        ('weekly-rank-30c','weekly-rank-program','Thirty C',30),('weekly-rank-10','weekly-rank-program','Ten',10);
    `);
    await db.exec("begin");
    await asUser(users[0], async () => {
      const id = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('weekly-rank-1','2025-2026',3) returning id")).rows[0].id;
      await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,95,95,95)", [id]);
      await db.query("select public.gamification_set_ranking(true)");
    });
    await db.query("insert into private.quiz_wallets(user_id,coins,xp) values($1,123,200) on conflict(user_id) do update set coins=quiz_wallets.coins+123,xp=quiz_wallets.xp+200", [users[0]]);
    beforeMigration = {
      wallet: (await db.query("select * from private.quiz_wallets where user_id=$1", [users[0]])).rows[0],
      snapshots: (await db.query("select * from public.gamification_gpa_snapshots where user_id=$1 order by snapshot_id", [users[0]])).rows,
    };
    await db.exec("commit");
    await db.exec(await readFile(new URL(target, directory), "utf8"));
    if (weeklyExperience) await db.exec(await readFile(new URL(weeklyExperience, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("old publication consent does not publish weekly results, without altering games or historical GPA", async () => {
    const data = await home();
    assert.equal(data.basis, "weekly_v1"); assert.equal(data.me.ranking_enabled, false);
    assert.equal(data.me.gpa, null); assert.equal(data.me.graded_subjects, 0); assert.equal(data.me.graded_credits, 0);
    assert.equal(data.me.display_name, "Студент"); assert.deepEqual(data.rankings, { gpa: [], growth: [] });
    assert.deepEqual((await db.query("select * from private.quiz_wallets where user_id=$1", [users[0]])).rows[0], beforeMigration.wallet);
    assert.deepEqual((await db.query("select * from public.gamification_gpa_snapshots where user_id=$1 order by snapshot_id", [users[0]])).rows, beforeMigration.snapshots);
    const prefs = (await db.query("select * from public.gamification_ranking_preferences where user_id=$1", [users[0]])).rows[0];
    assert.equal(prefs.ranking_enabled, true); assert.equal(prefs.weekly_ranking_enabled, false);
    const old = await asUser(users[0], async () => (await db.query("select public.gamification_home() as data")).rows[0].data);
    assert.equal(old.me.gpa, 4); assert.equal(old.me.ranking_enabled, true);
  });

  test("a complete zero week is factual GPA before any RK, session or final result exists", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 0 });
    await addBook(users[0], "weekly-rank-2", { 1: [100, null, 100] });
    await addBook(users[0], "weekly-rank-5");
    const data = await home();
    assert.equal(data.me.gpa, 0); assert.equal(data.me.graded_credits, 3); assert.equal(data.me.graded_subjects, 1);
    assert.equal(data.me.perfect_gpa, false); assert.equal(data.me.growth, null); assert.equal(data.period.previous_week, null);
    assert.equal(Number((await db.query("select count(*) from public.student_results where student_id=$1 and academic_year='2026-2027' and final_score is not null", [users[0]])).rows[0].count), 0);
  });

  test("selected-week GPA weights only completed subjects by saved credits and reports coverage", async () => {
    await addBook(users[0], "weekly-rank-3", { 2: 100 });
    await addBook(users[0], "weekly-rank-2", { 2: 80 });
    await addBook(users[0], "weekly-rank-5", { 2: [100, 100, null] });
    await db.exec("update public.subjects set credits=30 where id='weekly-rank-3'");
    const data = await home(users[0], "2026-2027", 1, 2);
    assert.equal(data.me.gpa, 3.6); assert.equal(data.me.graded_credits, 5); assert.equal(data.me.graded_subjects, 2);
    assert.equal(data.me.perfect_gpa, false);
  });

  test("growth uses only the same subjects completed in both adjacent weeks, independently of current coverage", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 20, 2: 80 });
    await addBook(users[0], "weekly-rank-2", { 2: 100 });
    await addBook(users[0], "weekly-rank-5", { 1: 0 });
    const data = await home(users[0], "2026-2027", 1, 2);
    assert.equal(data.me.gpa, 3.4); assert.equal(data.me.graded_credits, 5); assert.equal(data.me.graded_subjects, 2);
    assert.equal(data.me.baseline_gpa, 0); assert.equal(data.me.comparison_gpa, 3); assert.equal(data.me.growth, 3);
    assert.equal(data.me.comparison_credits, 3); assert.equal(data.me.compared_subjects, 1);
  });

  test("missing previous weeks and disjoint subject coverage never invent a growth baseline", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 40, 3: 100 });
    let data = await home(users[0], "2026-2027", 1, 3);
    assert.equal(data.me.growth, null); assert.equal(data.me.baseline_gpa, null); assert.equal(data.me.comparison_gpa, null);
    await addBook(users[1], "weekly-rank-3", { 1: 40 });
    await addBook(users[1], "weekly-rank-2", { 2: 100 });
    data = await home(users[1], "2026-2027", 1, 2);
    assert.equal(data.me.gpa, 4); assert.equal(data.me.growth, null); assert.equal(data.me.comparison_credits, 0); assert.equal(data.me.compared_subjects, 0);
  });

  test("zero and negative growth remain visible personally while only positive growth is ranked", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 80, 2: 70 });
    await addBook(users[1], "weekly-rank-3", { 1: 80, 2: 80 });
    await addBook(users[2], "weekly-rank-3", { 1: 40, 2: 80 });
    for (const user of users.slice(0, 3)) await toggle(user, true, "2026-2027", 1, 2);
    const negative = await home(users[0], "2026-2027", 1, 2), zero = await home(users[1], "2026-2027", 1, 2);
    assert.equal(negative.me.growth, -0.67); assert.equal(zero.me.growth, 0);
    assert.deepEqual(negative.rankings.growth.map((row) => row.user_id), [users[2]]);
    assert.equal(negative.rankings.gpa.length, 3);
  });

  test("the exact three-mark mean preserves a long decimal tail below a grade threshold", async () => {
    const id = await addBook(users[0], "weekly-rank-3", { 1: [0.09999999999999999, 69.9, 3.5], 2: [0.1, 69.9, 3.5] });
    assert.equal((await home()).me.gpa, 0);
    assert.equal((await home(users[0], "2026-2027", 1, 2)).me.gpa, 0.5);
    assert.equal((await db.query("select lecture::text from public.weekly_assessments where student_subject_id=$1 and week_number=1", [id])).rows[0].lecture, "0.09999999999999999");
  });

  test("a displayed 4.00 is not a perfect-GPA achievement unless its exact numerator is four times all credits", async () => {
    for (const subject of ["weekly-rank-30a", "weekly-rank-30b", "weekly-rank-30c", "weekly-rank-10"]) await addBook(users[0], subject, { 1: 100 });
    await addBook(users[0], "weekly-rank-1", { 1: 90, 2: 100 });
    const data = await home();
    assert.equal(data.me.gpa.toFixed(2), "4.00"); assert.equal(data.me.perfect_gpa, false);
    assert.equal((await home(users[0], "2026-2027", 1, 2)).me.perfect_gpa, true);
  });

  test("a year and autumn/spring term are shared across courses without mixing old years or the other term", async () => {
    for (const semester of [1, 3, 5, 7]) await addBook(users[0], "weekly-rank-3", { 2: 80 }, semester);
    await addBook(users[0], "weekly-rank-3", { 2: 100 }, 6);
    await addBook(users[0], "weekly-rank-3", { 2: 0 }, 5, "2025-2026");
    const autumn = await home(users[0], "2026-2027", 1, 2), spring = await home(users[0], "2026-2027", 2, 2);
    assert.equal(autumn.me.gpa, 3); assert.equal(autumn.me.graded_credits, 12); assert.equal(autumn.me.graded_subjects, 4);
    assert.equal(spring.me.gpa, 4); assert.equal(spring.me.graded_credits, 3);
    assert.equal((await home(users[0], "2025-2026", 1, 2)).me.gpa, 0);
    assert.equal(autumn.me.growth, null);
  });

  test("default week prefers the actor, then an opted-in account, and ignores private or wrong-period data", async () => {
    await addBook(users[0], "weekly-rank-3", { 2: 80 });
    await addBook(users[1], "weekly-rank-3", { 5: 80 });
    await addBook(users[2], "weekly-rank-3", { 14: 100 });
    await addBook(users[1], "weekly-rank-3", { 13: 100 }, 6);
    await toggle(users[1]);
    assert.equal((await home(users[0], "2026-2027", 1, null)).period.week, 2);
    assert.equal((await home(users[3], "2026-2027", 1, null)).period.week, 5);
    await toggle(users[1], false);
    assert.equal((await home(users[3], "2026-2027", 1, null)).period.week, 1);
    assert.equal((await home(users[3], "2026-2027", 2, null)).period.week, 1);
  });

  test("calendar defaults switch at Almaty August 1 and spring January 1, independently of session timezone", async () => {
    const calendar = async (date) => (await db.query("select * from private.weekly_ranking_calendar($1)", [date])).rows[0];
    assert.deepEqual(await calendar("2027-07-31T18:59:59Z"), { academic_year: "2026-2027", term: 2 });
    assert.deepEqual(await calendar("2027-07-31T19:00:00Z"), { academic_year: "2027-2028", term: 1 });
    assert.deepEqual(await calendar("2026-12-31T19:00:00Z"), { academic_year: "2026-2027", term: 2 });
    await db.exec("set local timezone='America/Los_Angeles'");
    const expected = (await db.query("select * from private.weekly_ranking_calendar(statement_timestamp())")).rows[0];
    const data = await home(users[3], null, null, null);
    assert.equal(data.period.academic_year, expected.academic_year); assert.equal(data.period.term, expected.term);
  });

  test("weekly toggle changes only the caller's weekly consent and removes publication immediately", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 100 });
    await db.query("update public.profiles set first_name='Ada',last_name='Example',group_id='weekly-rank-group' where id=$1", [users[0]]);
    const first = await toggle(users[0]);
    assert.equal(first.me.ranking_enabled, true); assert.equal(first.rankings.gpa[0].group_name, "Weekly Group");
    assert.equal(first.rankings.gpa[0].university_name, "Weekly University");
    const other = await home(users[1]);
    assert.deepEqual(other.rankings.gpa.map((row) => row.user_id), [users[0]]);
    assert.deepEqual(Object.keys(other.rankings.gpa[0]).sort(), ["rank", "user_id", "display_name", "group_name", "university_name", "gpa", "graded_credits", "graded_subjects", "perfect_gpa", "growth", "baseline_gpa", "comparison_gpa", "comparison_credits", "compared_subjects"].sort());
    assert.ok(!JSON.stringify(other).includes("example.invalid"));
    await toggle(users[0], false);
    assert.deepEqual((await home(users[1])).rankings.gpa, []);
    const prefs = (await db.query("select * from public.gamification_ranking_preferences where user_id=$1", [users[0]])).rows[0];
    assert.equal(prefs.ranking_enabled, true); assert.equal(prefs.weekly_ranking_enabled, false);
    await toggle(users[1]);
    assert.equal((await db.query("select ranking_enabled from public.gamification_ranking_preferences where user_id=$1", [users[1]])).rows[0].ranking_enabled, false);
  });

  test("authenticated wrappers execute with real permissions, while direct writes, raw foreign marks and anonymous reads are denied", async () => {
    const id = await addBook(users[0], "weekly-rank-3", { 1: 100 });
    await toggle(users[0]);
    await asUser(users[1], async () => {
      assert.deepEqual((await db.query("select * from public.weekly_assessments where student_subject_id=$1", [id])).rows, []);
      assert.deepEqual((await db.query("select * from public.gamification_ranking_preferences where user_id=$1", [users[0]])).rows, []);
    });
    await denied(asUser(users[0], () => db.query("update public.gamification_ranking_preferences set weekly_ranking_enabled=false where user_id=$1", [users[0]])));
    await denied(asUser(users[0], () => db.query("insert into public.gamification_ranking_preferences(user_id,weekly_ranking_enabled) values($1,true)", [users[1]])));
    await denied(asUser(users[0], () => db.query("select * from private.weekly_ranking_calendar(statement_timestamp())")));
    await denied(home(null)); await denied(asUser(null, () => db.query("select public.weekly_gamification_home()"), "anon"));
    await denied(asUser(null, () => db.query("select public.weekly_gamification_set_ranking(true)"), "anon"));
    assert.equal((await db.query("select prosecdef from pg_proc where oid='public.weekly_gamification_home(text,integer,integer)'::regprocedure")).rows[0].prosecdef, false);
    assert.equal((await db.query("select prosecdef from pg_proc where oid='public.weekly_gamification_set_ranking(boolean,text,integer,integer)'::regprocedure")).rows[0].prosecdef, false);
  });

  test("invalid period and absent consent are rejected atomically", async () => {
    for (const [year, term, week] of [["2026-2028", 1, 1], ["bad", 1, 1], ["2026-2027", 0, 1], ["2026-2027", 3, 1], ["2026-2027", 1, 0], ["2026-2027", 1, 15]]) {
      await denied(home(users[0], year, term, week), ["22023"]);
      await denied(toggle(users[0], true, year, term, week), ["22023"]);
      assert.equal((await home()).me.ranking_enabled, false);
    }
    await denied(toggle(users[0], null), ["22004"]);
  });

  test("growth ties are resolved by paired current GPA and then paired credits", async () => {
    await addBook(users[0], "weekly-rank-3", { 1: 75, 2: 85 });
    await addBook(users[1], "weekly-rank-2", { 1: 75, 2: 85 });
    await addBook(users[2], "weekly-rank-5", { 1: 60, 2: 70 });
    for (const user of users.slice(0, 3)) await toggle(user);
    const data = await home(users[0], "2026-2027", 1, 2);
    assert.deepEqual(data.rankings.growth.map((row) => row.user_id), users.slice(0, 3));
    assert.deepEqual(data.rankings.growth.map((row) => row.growth), [0.66, 0.66, 0.66]);
  });

  test("top 100 is deterministic and tied positions are ordered by user ID", async () => {
    // Owner fixtures scale the public ranking without making 103 unrelated UI saves.
    for (let index = 1; index <= 103; index++) {
      const id = `92000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${index}@example.invalid`]);
      await db.query("insert into public.gamification_ranking_preferences(user_id,weekly_ranking_enabled) values($1,true)", [id]);
      const subject = await asUser(id, async () => (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('weekly-rank-3','2026-2027',5) returning id")).rows[0].id);
      await db.query("insert into public.weekly_gradebooks(student_subject_id) values($1)", [subject]);
      await db.query("insert into public.weekly_assessments(student_subject_id,week_number,lecture,practice,srsp) values($1,1,40,40,40),($1,2,80,80,80)", [subject]);
    }
    const data = await home(users[0], "2026-2027", 1, 2);
    assert.equal(data.rankings.gpa.length, 100); assert.equal(data.rankings.growth.length, 100);
    for (const name of ["gpa", "growth"]) {
      assert.equal(data.rankings[name][0].user_id, "92000000-0000-4000-8000-000000000001");
      assert.equal(data.rankings[name][99].user_id, "92000000-0000-4000-8000-000000000100");
      assert.deepEqual(data.rankings[name].map((row) => row.rank), Array.from({ length: 100 }, (_, i) => i + 1));
    }
    assert.deepEqual(await home(users[0], "2026-2027", 1, 2), data);
  });
});
