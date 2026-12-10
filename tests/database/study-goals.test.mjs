import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = [1, 2, 3].map((id) => `a9000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
const migration = "20261209104725_study_goals.sql";
let db, year, otherYear, personal, secondSubject, baseline;

async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint goal_actor");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) { await db.exec("rollback to savepoint goal_actor"); throw error; }
  finally {
    await db.exec("release savepoint goal_actor; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
const subjectDraft = (index = 0, target = 3.4) => ["subject", personal[index], null, null, target];
const semesterDraft = (target = 3.4, selectedYear = year, semester = 1) => ["semester", null, selectedYear, semester, target];
async function save(user = users[0], draft = subjectDraft(), expected = null) {
  return asUser(user, async () => (await db.query(
    "select public.save_study_goal($1,$2,$3,$4,$5,$6,$7) as goal",
    [...draft, expected?.id ?? null, expected?.updatedAt ?? null],
  )).rows[0].goal);
}
const remove = (user, record) => asUser(user, async () => (await db.query(
  "select public.delete_study_goal($1,$2) as id", [record.id, record.updatedAt],
)).rows[0].id);
const denied = (action, code = "42501") => assert.rejects(action, (error) => error.code === code);

async function facts() {
  const snapshot = {};
  for (const table of ["public.student_subjects", "public.weekly_gradebooks", "public.weekly_assessments",
    "public.assessments", "public.grade_forecasts", "private.quiz_wallets", "private.quiz_rewards",
    "private.gpa_xp_rewards", "public.gamification_ranking_preferences", "public.gamification_gpa_snapshots"]) {
    snapshot[table] = (await db.query(`select to_jsonb(row) as row from ${table} row order by to_jsonb(row)::text`)).rows;
  }
  return snapshot;
}

describe("persisted study goals, ownership and conflict-safe PostgreSQL writes", { concurrency: false }, () => {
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
    for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sql") && name !== migration).sort()) {
      await db.exec(await readFile(new URL(name, directory), "utf8"));
    }
    const periods = (await db.query("select id from public.academic_years order by id")).rows;
    await loadTestCatalog(db);
    year = periods[0].id; otherYear = periods[1].id;
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.invalid`]);
    await db.query("update public.user_roles set role='moderator' where user_id=$1", [users[1]]);
    await db.query("update public.user_roles set role='admin' where user_id=$1", [users[2]]);
    await db.exec("begin");
    personal = [];
    for (const id of users) personal.push(await asUser(id, async () => (await db.query(
      "insert into public.student_subjects(subject_id,academic_year,semester) values('math',$1,1) returning id", [year],
    )).rows[0].id));
    secondSubject = await asUser(users[0], async () => (await db.query(
      "insert into public.student_subjects(subject_id,academic_year,semester) values('english',$1,2) returning id", [otherYear],
    )).rows[0].id);
    const weeks = Array.from({ length: 15 }, (_, index) => ({ week_number: index + 1, lecture: index < 4 ? 75 : null, practice: index < 4 ? 80 : null, srsp: index < 4 ? 85 : null }));
    await asUser(users[0], () => db.query("select public.weekly_gradebook_save($1,$2,80,null,null)", [personal[0], JSON.stringify(weeks)]));
    await asUser(users[0], () => db.query("insert into public.grade_forecasts values($1,'A')", [personal[0]]));
    await db.query("insert into private.quiz_wallets(user_id,coins,xp) values($1,55,77) on conflict(user_id) do update set coins=55,xp=77", [users[0]]);
    baseline = await facts();
    await db.exec("commit");
    await db.exec(await readFile(new URL(migration, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("migration adds only empty goals and preserves saved facts, forecast, rewards and preferences", async () => {
    assert.deepEqual(await facts(), baseline);
    assert.equal((await db.query("select count(*)::int as n from public.subject_goals")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int as n from public.semester_goals")).rows[0].n, 0);
  });

  test("student, moderator and administrator perform only their own CRUD with exact DTO", async () => {
    for (let index = 0; index < users.length; index++) {
      const user = users[index], goal = await save(user, subjectDraft(index));
      assert.deepEqual(Object.keys(goal).sort(), ["id", "userId", "scope", "targetGpa", "createdAt", "updatedAt"].sort());
      assert.equal(goal.userId, user); assert.equal(goal.targetGpa, 3.4);
      assert.deepEqual(goal.scope, { kind: "subject", studentSubjectId: personal[index] });
      assert.ok(Number.isFinite(Date.parse(goal.updatedAt)));
      const changed = await save(user, subjectDraft(index, 0), goal);
      assert.equal(changed.id, goal.id); assert.equal(changed.targetGpa, 0);
      assert.equal(changed.createdAt, goal.createdAt); assert.notEqual(changed.updatedAt, goal.updatedAt);
      const visible = await asUser(user, () => db.query("select * from public.subject_goals"));
      assert.deepEqual(visible.rows.map((row) => row.id), [goal.id]);
      assert.equal(await remove(user, changed), goal.id);
      await denied(() => remove(user, changed), "P0002");
    }
  });

  test("natural keys isolate personal subjects, years, semesters and owners without deleting other goals", async () => {
    const first = await save();
    await save(users[0], ["subject", secondSubject, null, null, 2.5]);
    const semester = await save(users[0], semesterDraft());
    await save(users[0], semesterDraft(2.1, otherYear));
    await save(users[0], semesterDraft(1.2, year, 2));
    await save(users[1], semesterDraft(4));
    assert.equal((await save(users[0], semesterDraft(), semester)).id, semester.id);
    await remove(users[0], first);
    assert.equal((await db.query("select count(*)::int as n from public.subject_goals")).rows[0].n, 1);
    assert.equal((await db.query("select count(*)::int as n from public.semester_goals")).rows[0].n, 4);
  });

  test("same create/save retry returns one record and does not invent a new timestamp", async () => {
    const original = await save();
    assert.deepEqual(await save(), original);
    const updated = await save(users[0], subjectDraft(0, 3.5), original);
    assert.deepEqual(await save(users[0], subjectDraft(0, 3.5), original), updated);
    assert.equal((await db.query("select count(*)::int as n from public.subject_goals")).rows[0].n, 1);
  });

  test("stale editing and deletion conflict; deleted goals are not resurrected by old requests", async () => {
    const old = await save(), current = await save(users[0], subjectDraft(0, 3.6), old);
    await denied(() => save(users[0], subjectDraft(0, 4), old), "40001");
    await denied(() => remove(users[0], old), "40001");
    await remove(users[0], current);
    await denied(() => save(users[0], subjectDraft(0, 4), current), "P0002");
    const replacement = await save();
    assert.notEqual(replacement.id, old.id);
    await denied(() => save(users[0], subjectDraft(0, 3.4), old), "40001");
  });

  test("anonymous and absent users cannot read or execute writes", async () => {
    await denied(() => asUser(null, () => db.query("select * from public.subject_goals"), "anon"));
    await denied(() => asUser(null, () => db.query("select public.save_study_goal('subject',$1,null,null,3,null,null)", [personal[0]]), "anon"));
    await denied(() => save(null));
  });

  test("known foreign IDs stay unreadable and cannot be updated or removed, including by admin", async () => {
    const first = await save(), semester = await save(users[0], semesterDraft());
    for (const user of users.slice(1)) {
      assert.equal((await asUser(user, () => db.query("select * from public.subject_goals where id=$1", [first.id]))).rows.length, 0);
      assert.equal((await asUser(user, () => db.query("select * from public.semester_goals where id=$1", [semester.id]))).rows.length, 0);
      await denied(() => save(user, subjectDraft(), first));
      await denied(() => remove(user, first), "P0002");
      await denied(() => remove(user, semester), "P0002");
    }
    assert.deepEqual(await save(), first);
  });

  test("raw GPA, unknown year/semester and mismatched scope are rejected before numeric rounding", async () => {
    for (const target of [null, "NaN", "Infinity", "-Infinity", -0.001, 4.001, 3.401]) {
      await denied(() => save(users[0], subjectDraft(0, target)), "22023");
    }
    await denied(() => save(users[0], semesterDraft(3.4, "1990-1991")), "23503");
    await denied(() => save(users[0], semesterDraft(3.4, year, 99)), "23503");
    await denied(() => save(users[0], ["subject", personal[0], year, null, 3]), "22023");
    await denied(() => save(users[0], ["semester", personal[0], year, 1, 3]), "22023");
    await denied(() => save(users[0], ["unknown", null, year, 1, 3]), "22023");
    assert.equal((await db.query("select count(*)::int as n from public.subject_goals")).rows[0].n, 0);
  });

  test("direct write privileges cannot bypass validation, conflict checks or server timestamps", async () => {
    const goal = await save();
    for (const user of users) {
      await denied(() => asUser(user, () => db.query("update public.subject_goals set target_gpa=4.001 where id=$1", [goal.id])));
      await denied(() => asUser(user, () => db.query("delete from public.subject_goals where id=$1", [goal.id])));
      await denied(() => asUser(user, () => db.query("insert into public.semester_goals(academic_year,semester,target_gpa) values($1,1,3)", [year])));
    }
  });

  test("actual USING and WITH CHECK still protect both sides if DML is temporarily granted", async () => {
    const first = await save(), semester = await save(users[0], semesterDraft());
    // Temporary test grant rolls back after this test, never part of the migration.
    await db.exec("grant insert, update, delete on public.subject_goals,public.semester_goals to authenticated");
    for (const user of users.slice(1)) {
      const result = await asUser(user, () => db.query("update public.subject_goals set target_gpa=4 where id=$1 returning id", [first.id]));
      assert.equal(result.rows.length, 0);
      assert.equal((await asUser(user, () => db.query("delete from public.semester_goals where id=$1 returning id", [semester.id]))).rows.length, 0);
      await denied(() => asUser(user, () => db.query("insert into public.subject_goals(student_id,student_subject_id,target_gpa) values($1,$2,4)", [user, personal[0]])));
      await denied(() => asUser(user, () => db.query("insert into public.semester_goals(student_id,academic_year,semester,target_gpa) values($1,$2,2,4)", [users[0], year])));
    }
    const own = await asUser(users[0], () => db.query("update public.subject_goals set target_gpa=3.7 where id=$1 returning id", [first.id]));
    assert.equal(own.rows[0].id, first.id);
    await denied(() => asUser(users[0], () => db.query("update public.subject_goals set student_subject_id=$1 where id=$2", [secondSubject, first.id])), "23514");
    await denied(() => asUser(users[0], () => db.query("update public.semester_goals set student_id=$1 where id=$2", [users[1], semester.id])), "23514");
    await denied(() => asUser(users[0], () => db.query("update public.semester_goals set academic_year=$1 where id=$2", [otherYear, semester.id])), "23514");
  });

  test("FK ownership and immutable keys protect privileged writes too", async () => {
    const goal = await save(), semester = await save(users[0], semesterDraft());
    await denied(() => asUser(null, () => db.query("insert into public.subject_goals(student_id,student_subject_id,target_gpa) values($1,$2,3)", [users[0], personal[1]]), "postgres"), "23503");
    // Owner writes are isolated in a savepoint after expected errors.
    for (const [sql, args] of [
      ["update public.subject_goals set id=gen_random_uuid() where id=$1", [goal.id]],
      ["update public.subject_goals set created_at=clock_timestamp() where id=$1", [goal.id]],
      ["update public.semester_goals set semester=2 where id=$1", [semester.id]],
    ]) await denied(() => asUser(null, () => db.query(sql, args), "postgres"), "23514");
  });

  test("deleting and changing goals leaves facts, credit snapshots, forecasts, XP and ranking untouched", async () => {
    const subject = await save(), semester = await save(users[0], semesterDraft());
    const changed = await save(users[0], subjectDraft(0, 4), subject);
    await remove(users[0], changed); await remove(users[0], semester);
    assert.deepEqual(await facts(), baseline);
  });
});
