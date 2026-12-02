import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = [1, 2, 3, 4].map((id) => `93000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
let db, period, semester, historyBefore;
async function asUser(id, action, role = "authenticated") {
  await db.exec("savepoint weekly_xp_actor");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [id ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) { await db.exec("rollback to savepoint weekly_xp_actor"); throw error; }
  finally {
    await db.exec("release savepoint weekly_xp_actor; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
async function summary(user = users[2]) {
  return asUser(user, async () => (await db.query("select public.experience_summary() as data")).rows[0].data);
}
async function wallet(user) {
  const row = (await db.query("select coins,xp from private.quiz_wallets where user_id=$1", [user])).rows[0];
  return { coins: Number(row?.coins ?? 0), xp: Number(row?.xp ?? 0) };
}
const rows = (scores) => Array.from({ length: 14 }, (_, index) => {
  const value = scores[index + 1];
  const [lecture, practice, srsp] = Array.isArray(value) ? value : [value ?? null, value ?? null, value ?? null];
  return { week_number: index + 1, lecture, practice, srsp };
});
async function save(user, id, scores, controls = [null, null, null]) {
  return asUser(user, async () => (await db.query("select public.weekly_gradebook_save($1,$2,$3,$4,$5) as data", [id, JSON.stringify(rows(scores)), ...controls])).rows[0].data);
}
async function add(user, subject = "weekly-xp-3a", year = period.academic_year, termSemester = semester) {
  return asUser(user, async () => (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values($1,$2,$3) returning id", [subject, year, termSemester])).rows[0].id);
}
const awards = (result) => result.milestones.filter((item) => item.awarded_at !== null).map((item) => item.milestone_key);
const denied = (action) => assert.rejects(action, (error) => error.code === "42501");

describe("historical 14-week model before 16: GPA experience, lifetime milestones and game wallet", { concurrency: false }, () => {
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
    const ranking = names.find((name) => name.endsWith("_weekly_gamification_rankings.sql"));
    const experience = names.find((name) => name.endsWith("_weekly_gpa_experience.sql"));
    assert.ok(ranking); assert.ok(experience);
    for (const name of names.filter((name) => name !== ranking && name !== experience)) await db.exec(await readFile(new URL(name, directory), "utf8"));
    await db.exec(await readFile(new URL(ranking, directory), "utf8"));
    period = (await db.query("select * from private.weekly_ranking_calendar(statement_timestamp())")).rows[0];
    semester = period.term === 1 ? 5 : 6;
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.invalid`]);
    await db.exec(`
      insert into public.universities(id,name) values('weekly-xp-university','Weekly XP University');
      insert into public.programs(id,university_id,name) values('weekly-xp-program','weekly-xp-university','Weekly XP Program');
      insert into public.subjects(id,program_id,title,credits) values
        ('weekly-xp-3a','weekly-xp-program','Three A',3),('weekly-xp-3b','weekly-xp-program','Three B',3),
        ('weekly-xp-30a','weekly-xp-program','Thirty A',30),('weekly-xp-30b','weekly-xp-program','Thirty B',30),
        ('weekly-xp-30c','weekly-xp-program','Thirty C',30),('weekly-xp-10','weekly-xp-program','Ten',10),
        ('weekly-xp-1','weekly-xp-program','One',1);
    `);
    await db.exec("begin");
    const old = await add(users[0]);
    await asUser(users[0], () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,100,100,100)", [old]));
    const current = await add(users[1]);
    await save(users[1], current, { 1: 100, 2: 80 });
    const duel = (await db.query("insert into private.quiz_matches(player1,player2,status,round_number,score1,score2,round_starts_at,round_ends_at) values($1,$2,'active',10,9,0,clock_timestamp()-interval '1 second',clock_timestamp()+interval '20 seconds') returning id", users.slice(0, 2))).rows[0].id;
    await db.query("select private.quiz_finish($1)", [duel]);
    historyBefore = (await db.query("select user_id,gpa,graded_credits,recorded_at from public.gamification_gpa_snapshots order by snapshot_id")).rows;
    await db.exec("commit");
    await db.exec(await readFile(new URL(experience, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("rollout rewards any existing complete active-period week while summary uses the latest one", async () => {
    const data = await summary(users[1]);
    assert.equal(data.basis, "weekly_v1"); assert.equal(data.academic_year, period.academic_year); assert.equal(data.term, period.term);
    assert.equal(data.week, 2); assert.equal(data.current_gpa, 3); assert.equal(data.graded_credits, 3);
    assert.equal(data.gpa_xp, 500); assert.equal(data.quiz_xp, 20); assert.equal(data.total_xp, 520);
    assert.deepEqual(awards(data), ["2", "3", "3.5", "4"]);
    assert.deepEqual(await wallet(users[1]), { coins: 10, xp: 520 });
    assert.deepEqual((await db.query("select user_id,gpa,graded_credits,recorded_at from public.gamification_gpa_snapshots order by snapshot_id")).rows, historyBefore);
    assert.equal(Number((await db.query("select count(*) from public.gamification_ranking_preferences")).rows[0].count), 0);
  });

  test("prior final-GPA milestones and quiz rewards remain earned without requiring a weekly book", async () => {
    const data = await summary(users[0]);
    assert.equal(data.current_gpa, null); assert.equal(data.graded_credits, 0); assert.equal(data.week, null);
    assert.equal(data.gpa_xp, 500); assert.equal(data.quiz_xp, 50); assert.equal(data.total_xp, 550);
    assert.deepEqual(await wallet(users[0]), { coins: 30, xp: 550 });
    const id = (await db.query("select id from public.student_subjects where student_id=$1", [users[0]])).rows[0].id;
    await save(users[0], id, { 1: 100, 2: 100 });
    assert.deepEqual(await wallet(users[0]), { coins: 30, xp: 550 });
    assert.equal(Number((await db.query("select count(*) from private.gpa_xp_rewards where user_id=$1", [users[0]])).rows[0].count), 4);
  });

  test("new rewards follow weekly thresholds 2/3/3.5/4 once and add XP without coins or publication", async () => {
    const first = await add(users[2]);
    await save(users[2], first, { 1: 64 });
    assert.equal((await summary()).gpa_xp, 0);
    await save(users[2], first, { 1: 65 });
    assert.equal((await summary()).gpa_xp, 50);
    await save(users[2], first, { 1: 80 });
    assert.equal((await summary()).gpa_xp, 150);
    const second = await add(users[2], "weekly-xp-3b");
    await save(users[2], second, { 1: 80 });
    await save(users[2], first, { 1: 95 });
    assert.equal((await summary()).current_gpa, 3.5); assert.equal((await summary()).gpa_xp, 300);
    await save(users[2], second, { 1: 95 });
    const result = await summary();
    assert.equal(result.gpa_xp, 500); assert.equal(result.quiz_xp, 0); assert.deepEqual(awards(result), ["2", "3", "3.5", "4"]);
    assert.deepEqual(await wallet(users[2]), { coins: 0, xp: 500 });
    assert.equal(Number((await db.query("select count(*) from public.gamification_ranking_preferences where user_id=$1", [users[2]])).rows[0].count), 0);
  });

  test("empty and partial weeks remain unknown, zero is factual, and final-only scores no longer award new XP", async () => {
    const id = await add(users[2]);
    await asUser(users[2], () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,100,100,100)", [id]));
    assert.equal((await summary()).gpa_xp, 0); assert.equal((await summary()).current_gpa, null);
    await save(users[2], id, { 1: [100, 100, null] });
    assert.equal((await summary()).week, null); assert.equal((await summary()).graded_credits, 0);
    await save(users[2], id, { 1: 0 });
    const result = await summary();
    assert.equal(result.week, 1); assert.equal(result.current_gpa, 0); assert.equal(result.graded_credits, 3); assert.equal(result.gpa_xp, 0);
  });

  test("old years and the opposite term do not qualify for current weekly XP", async () => {
    const start = Number(period.academic_year.slice(0, 4));
    const oldYear = `${start - 1}-${start}`;
    const old = await add(users[2], "weekly-xp-3a", oldYear);
    await save(users[2], old, { 1: 100 });
    const otherTerm = await add(users[2], "weekly-xp-3a", period.academic_year, semester === 5 ? 6 : 5);
    await save(users[2], otherTerm, { 1: 100 });
    const result = await summary();
    assert.equal(result.current_gpa, null); assert.equal(result.week, null); assert.equal(result.gpa_xp, 0);
  });

  test("retries, later weeks, decreases and removals never re-award or revoke an earned threshold", async () => {
    const id = await add(users[2]);
    await save(users[2], id, { 1: 100 });
    const awarded = (await db.query("select * from private.gpa_xp_rewards where user_id=$1 order by milestone_key", [users[2]])).rows;
    await save(users[2], id, { 1: 100 });
    await save(users[2], id, { 1: 100, 2: 100 });
    await save(users[2], id, { 1: 0, 2: 0 });
    assert.equal((await summary()).current_gpa, 0);
    await db.query("delete from public.student_subjects where id=$1", [id]);
    assert.equal((await summary()).week, null); assert.deepEqual(await wallet(users[2]), { coins: 0, xp: 500 });
    assert.deepEqual((await db.query("select * from private.gpa_xp_rewards where user_id=$1 order by milestone_key", [users[2]])).rows, awarded);
  });

  test("exact weighted 4.0 is required even when the displayed GPA rounds to 4.00", async () => {
    // Put the small non-perfect subject first: no intermediate all-A save earns
    // the lifetime perfect milestone before the intended aggregate exists.
    const small = await add(users[2], "weekly-xp-1");
    await save(users[2], small, { 1: 90 });
    for (const subject of ["weekly-xp-30a", "weekly-xp-30b", "weekly-xp-30c", "weekly-xp-10"]) {
      await save(users[2], await add(users[2], subject), { 1: 100 });
    }
    let result = await summary();
    assert.equal(result.current_gpa.toFixed(2), "4.00"); assert.equal(result.gpa_xp, 300);
    await save(users[2], small, { 1: 100 });
    result = await summary(); assert.equal(result.current_gpa, 4); assert.equal(result.gpa_xp, 500);
  });

  test("weekly and ranking values agree, while shop purchases preserve accumulated XP", async () => {
    const id = await add(users[2]);
    await save(users[2], id, { 1: 80, 3: 100 });
    const result = await summary();
    const ranking = await asUser(users[2], async () => (await db.query("select public.weekly_gamification_home($1,$2,null) as data", [period.academic_year, period.term])).rows[0].data);
    assert.equal(ranking.period.week, result.week); assert.equal(ranking.me.gpa, result.current_gpa); assert.equal(ranking.me.graded_credits, result.graded_credits);
    await db.query("update private.quiz_wallets set coins=100 where user_id=$1", [users[2]]);
    await asUser(users[2], () => db.query("select public.shop_purchase('frame-mono',$1,30)", ["94000000-0000-4000-8000-000000000001"]));
    assert.deepEqual(await wallet(users[2]), { coins: 70, xp: 500 });
  });

  test("private award helpers and the ledger cannot be called or rewritten by students, admins or anonymous roles", async () => {
    await db.query("update public.user_roles set role='admin' where user_id=$1", [users[3]]);
    for (const user of [users[2], users[3]]) {
      await denied(asUser(user, () => db.query("select private.award_weekly_gpa_xp($1)", [users[0]])));
      await denied(asUser(user, () => db.query("select * from private.weekly_gpa_totals($1,$2,$3)", [users[0], period.academic_year, period.term])));
      await denied(asUser(user, () => db.query("update private.gpa_xp_rewards set xp=200 where user_id=$1", [users[0]])));
      await denied(asUser(user, () => db.query("update private.quiz_wallets set xp=10000 where user_id=$1", [user])));
      assert.equal((await summary(user)).user_id, user);
    }
    await denied(summary(null)); await denied(asUser(null, () => db.query("select public.experience_summary()"), "anon"));
    const source = (await db.query("select prosrc from pg_proc where oid='private.capture_gpa_snapshot(uuid)'::regprocedure")).rows[0].prosrc;
    assert.ok(source.indexOf("pg_advisory_xact_lock") < source.indexOf("select sum"));
    assert.equal((await db.query("select prosecdef from pg_proc where oid='public.experience_summary()'::regprocedure")).rows[0].prosecdef, false);
  });
});
