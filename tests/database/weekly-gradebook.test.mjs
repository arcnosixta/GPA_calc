import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = ["90000000-0000-4000-8000-000000000001", "90000000-0000-4000-8000-000000000002", "90000000-0000-4000-8000-000000000003"];
let db;
let subjectId;

const weeks = (lecture = null, practice = lecture, srsp = lecture) => Array.from({ length: 14 }, (_, index) => ({ week_number: index + 1, lecture, practice, srsp }));
async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint weekly_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint weekly_user");
    throw error;
  } finally {
    await db.exec("release savepoint weekly_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
async function get(user = users[0], id = subjectId) {
  return asUser(user, async () => (await db.query("select public.weekly_gradebook_get($1) as data", [id])).rows[0].data);
}
async function save(rows, rk1 = null, rk2 = null, exam = null, user = users[0], id = subjectId) {
  return asUser(user, async () => (await db.query("select public.weekly_gradebook_save($1,$2,$3,$4,$5) as data", [id, JSON.stringify(rows), rk1, rk2, exam])).rows[0].data);
}
async function history() {
  return (await db.query("select * from public.gamification_gpa_snapshots where user_id=$1 order by snapshot_id", [users[0]])).rows;
}
async function result(user = users[0]) {
  return asUser(user, async () => (await db.query("select * from public.student_results where id=$1", [subjectId])).rows[0]);
}
const denied = (action, codes = ["42501"]) => assert.rejects(action, (error) => codes.includes(error.code));

describe("historical 14-week model before 16: gradebook SQL and atomic owner-only RPC", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      grant usage on schema auth to anon,authenticated,service_role;
      grant execute on function auth.uid() to anon,authenticated,service_role;
    `);
    const directory = new URL("../../supabase/migrations/", import.meta.url);
    const names = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
    const cutoff = names.find((file) => file.endsWith("_sixteen_week_academic_years.sql"));
    assert.ok(cutoff, "The 16-week transition must remain a separate migration");
    // Archived 14-week contract. Current behaviour is covered by sixteen-week.test.mjs.
    for (const file of names.filter((file) => file < cutoff)) {
      await db.exec(await readFile(new URL(file, directory), "utf8"));
    }
    for (const id of users) await db.query("insert into auth.users(id,email) values($1,$2)", [id, `${id}@example.com`]);
    await loadTestCatalog(db);
    await db.query("update public.user_roles set role='admin' where user_id=$1", [users[2]]);
    await db.exec("begin");
    subjectId = await asUser(users[0], async () => {
      const row = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('math','2026-2027',3) returning id")).rows[0];
      await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam,practice_rk1,srsp_rk1) values($1,70,90,100,80,80)", [row.id]);
      return row.id;
    });
    await db.exec("commit");
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("reading an unenabled book returns fourteen empty weeks without inventing old weekly scores", async () => {
    const state = await get();
    assert.equal(state.enabled, false);
    assert.deepEqual(state.weeks, weeks());
    for (const key of ["rk1", "rk2", "exam", "half1", "half2", "final_score", "grade", "grade_points"]) assert.equal(state[key], null);
    const legacy = await result();
    assert.equal(legacy.grading_model, "legacy");
    assert.equal(Number(legacy.rk1), 80);
    assert.equal(Number(legacy.final_score), 91);
    assert.equal(Number((await db.query("select count(*) from public.weekly_gradebooks")).rows[0].count), 0);
  });

  test("first full save opts in while leaving original legacy assessments intact", async () => {
    const before = (await db.query("select * from public.assessments where student_subject_id=$1", [subjectId])).rows[0];
    const state = await save(weeks(100), 100, 100, 100);
    assert.equal(state.enabled, true);
    assert.equal(state.weeks.length, 14);
    assert.equal(state.half1, 100);
    assert.equal(state.half2, 100);
    assert.equal(state.final_score, 100);
    assert.equal(state.grade, "A");
    assert.equal(state.grade_points, 4);
    assert.deepEqual(await get(), state);
    assert.deepEqual((await db.query("select * from public.assessments where student_subject_id=$1", [subjectId])).rows[0], before);
    const current = await result();
    assert.equal(current.grading_model, "weekly_v1");
    assert.equal(Number(current.rk1), 100);
    assert.equal(Number(current.legacy_rk1), 70);
    assert.equal(Number(current.final_score), 100);
  });

  test("each half uses its own twenty-one marks and standalone RK, with the approved denominator 140", async () => {
    const input = weeks(100, 80, 60).map((row) => row.week_number <= 7 ? row : { ...row, lecture: 0, practice: 20, srsp: 40 });
    const state = await save(input, 70, 90, 50);
    assert.equal(state.half1, 75);
    assert.equal(state.half2, 55);
    assert.equal(state.final_score, 59);
    assert.equal(state.grade, "D+");
    assert.equal(state.grade_points, 1.33);
    const current = await result();
    assert.equal(Number(current.half1), 75);
    assert.equal(Number(current.half2), 55);
  });

  test("zero is a result while one missing weekly score, RK or session prevents the affected result", async () => {
    const zero = await save(weeks(0), 0, 0, 0);
    assert.equal(zero.final_score, 0);
    assert.equal(zero.grade, "F");
    assert.equal(zero.grade_points, 0);
    const missing = weeks(0); missing[13].srsp = null;
    const partial = await save(missing, 0, 0, 0);
    assert.equal(partial.half1, 0);
    assert.equal(partial.half2, null);
    assert.equal(partial.final_score, null);
    assert.equal((await result()).grade, null);
    assert.equal((await save(weeks(100), null, 100, 100)).half1, null);
    const noSession = await save(weeks(100), 100, 100, null);
    assert.equal(noSession.half1, 100);
    assert.equal(noSession.half2, 100);
    assert.equal(noSession.final_score, null);
    const empty = await save(weeks());
    assert.equal(empty.enabled, true);
    assert.equal(empty.final_score, null);
    assert.equal((await result()).final_score, null);
  });

  test("decimal arithmetic rounds only the final total at exact grade boundaries", async () => {
    const low = await save(weeks(4.1), 66.1, 66.1, 8.6);
    // (42*4.1 + 21*(66.1+66.1) + 56*8.6) / 140 = 24.5
    assert.equal(low.final_score, 25);
    assert.equal(low.grade, "FX");
    const below = await save(weeks(4.1), 66.1, 66.1, 8.59);
    assert.equal(below.final_score, 24);
    assert.equal(below.grade, "F");
    const fractional = await save(weeks(0), 1, 1, 0);
    assert.equal(fractional.half1, 0.5);
    assert.equal(fractional.final_score, 0);
  });

  test("decimal tails below a half point never round up during numeric division", async () => {
    const scores = [0.09999999999999999, 69.9, ...Array(7).fill(80), ...Array(33).fill(0)];
    const input = weeks(0).map((row, index) => ({ ...row,
      lecture: scores[index * 3], practice: scores[index * 3 + 1], srsp: scores[index * 3 + 2],
    }));
    const below = await save(input, 100, 100, 100);
    assert.equal(below.final_score, 74);
    assert.equal(below.grade, "C+");
    assert.equal(Number((await result()).final_score), 74);
    input[0].lecture = 0.1;
    const exact = await save(input, 100, 100, 100);
    assert.equal(exact.final_score, 75);
    assert.equal(exact.grade, "B−");
    assert.equal(Number((await result()).final_score), 75);
  });

  test("rejects malformed, duplicate, missing and out-of-range week payloads atomically", async () => {
    const original = await save(weeks(80), 80, 80, 80);
    const snapshots = (await history()).length;
    const invalid = [null, {}, [], weeks().slice(1), [...weeks(), weeks()[0]], weeks().map((row) => ({ ...row, week_number: 1 }))];
    const extra = weeks(); extra[0].unexpected = "field"; invalid.push(extra);
    const missingKey = weeks(); delete missingKey[0].srsp; invalid.push(missingKey);
    for (const value of [0, 15, 1.5, "1", null]) {
      const rows = weeks(); rows[0].week_number = value; invalid.push(rows);
    }
    for (const key of ["lecture", "practice", "srsp"]) for (const value of [-1, 101, "100", false, {}, []]) {
      const rows = weeks(); rows[13][key] = value; invalid.push(rows);
    }
    for (const rows of invalid) {
      await denied(() => save(rows, 80, 80, 80), ["22023", "22003"]);
      assert.deepEqual(await get(), original);
    }
    for (const mark of [-1, 101, "NaN", "Infinity"]) await denied(() => save(weeks(80), mark, 80, 80), ["22023"]);
    assert.equal((await history()).length, snapshots);
  });

  test("no-op retries and reordered weeks preserve timestamps and create no extra history", async () => {
    const state = await save(weeks(80), 80, 80, 80);
    const snapshots = (await history()).length;
    const timestamp = (await db.query("select updated_at from public.weekly_gradebooks where student_subject_id=$1", [subjectId])).rows[0].updated_at;
    assert.deepEqual(await save([...weeks(80)].reverse(), 80, 80, 80), state);
    assert.equal((await history()).length, snapshots);
    assert.deepEqual((await db.query("select updated_at from public.weekly_gradebooks where student_subject_id=$1", [subjectId])).rows[0].updated_at, timestamp);
    assert.equal(Number((await db.query("select count(*) from public.weekly_assessments where student_subject_id=$1", [subjectId])).rows[0].count), 14);
  });

  test("one full save captures one factual GPA and never records a transient perfect GPA", async () => {
    await save(weeks(100), 0, 0, 0);
    const previous = (await history()).length;
    const final = await save(weeks(0), 100, 100, 100);
    assert.equal(final.final_score, 70);
    const rows = await history();
    assert.equal(rows.length, previous + 1);
    assert.equal(Number(rows.at(-1).gpa), 2.33);
    assert.equal(rows.some((row) => Number(row.gpa) === 4), false);
    const home = await asUser(users[0], async () => (await db.query("select public.gamification_home() as data")).rows[0].data);
    assert.equal(home.me.gpa, 2.33);
    assert.equal(home.me.perfect_gpa, false);
  });

  test("legacy writes are rejected only for enabled books, preserving the historical data", async () => {
    await save(weeks(80), 80, 80, 80);
    await assert.rejects(() => asUser(users[0], () => db.query("update public.assessments set exam=0 where student_subject_id=$1", [subjectId])),
      (error) => error.code === "23514" && /недельн/i.test(error.message));
    await denied(() => asUser(users[0], () => db.query("insert into public.assessments(student_subject_id,exam) values($1,0)", [subjectId])), ["23514"]);
    const another = await asUser(users[0], async () => (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('programming','2026-2027',3) returning id")).rows[0].id);
    await asUser(users[0], () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,100,100,100)", [another]));
    assert.equal((await get(users[0], another)).enabled, false);
  });

  test("other students, administrators and anonymous users cannot read or mutate another gradebook", async () => {
    await save(weeks(80), 80, 80, 80);
    for (const user of users.slice(1)) {
      await denied(() => get(user));
      await denied(() => save(weeks(100), 100, 100, 100, user));
      await assert.rejects(() => asUser(user, () => db.query("insert into public.assessments(student_subject_id,exam) values($1,100)", [subjectId])),
        (error) => error.code === "42501" && !/недельн/i.test(error.message));
      await asUser(user, async () => {
        for (const table of ["weekly_gradebooks", "weekly_assessments", "student_results"]) {
          const key = table === "student_results" ? "id" : "student_subject_id";
          assert.equal((await db.query(`select * from public.${table} where ${key}=$1`, [subjectId])).rows.length, 0);
        }
        assert.equal((await db.query("select * from private.weekly_gradebook_totals where student_subject_id=$1", [subjectId])).rows.length, 0);
      });
    }
    await denied(() => get(null));
    await denied(() => asUser(null, () => db.query("insert into public.assessments(student_subject_id,exam) values($1,100)", [subjectId])));
    await denied(() => asUser(null, () => db.query("select public.weekly_gradebook_get($1)", [subjectId]), "anon"));
    await denied(() => asUser(null, () => db.query("select public.weekly_gradebook_save($1,$2,null,null,null)", [subjectId, JSON.stringify(weeks())]), "anon"));
  });

  test("owner has SELECT only, helpers are closed and public wrappers are invokers", async () => {
    await save(weeks(80), 80, 80, 80);
    for (const sql of [
      "insert into public.weekly_gradebooks(student_subject_id) values($1)",
      "update public.weekly_gradebooks set rk1=100 where student_subject_id=$1",
      "delete from public.weekly_gradebooks where student_subject_id=$1",
      "insert into public.weekly_assessments(student_subject_id,week_number) values($1,1)",
      "update public.weekly_assessments set lecture=100 where student_subject_id=$1",
      "delete from public.weekly_assessments where student_subject_id=$1",
      "select private.weekly_gradebook_payload($1)",
    ]) await denied(() => asUser(users[0], () => db.query(sql, [subjectId])));
    const wrappers = (await db.query("select prosecdef from pg_proc where oid in ('public.weekly_gradebook_get(uuid)'::regprocedure,'public.weekly_gradebook_save(uuid,jsonb,numeric,numeric,numeric)'::regprocedure)")).rows;
    assert.equal(wrappers.length, 2);
    assert.ok(wrappers.every((row) => !row.prosecdef));
    assert.equal((await result()).credits, 3);
  });
});
