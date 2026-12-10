import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const user = "73000000-0000-4000-8000-000000000001";
const other = "73000000-0000-4000-8000-000000000002";
let db;

async function asUser(action) {
  await db.exec("savepoint snapshot_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    await db.exec("set local role authenticated");
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint snapshot_user");
    throw error;
  } finally {
    await db.exec("release savepoint snapshot_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

before(async () => {
  db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth to anon,authenticated,service_role;
    grant execute on function auth.uid() to anon,authenticated,service_role;`);
  const directory = new URL("../../supabase/migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
    await db.exec(await readFile(new URL(file, directory), "utf8"));
  }
  await db.query("insert into auth.users(id) values ($1),($2)", [user, other]);
  await loadTestCatalog(db);
});
after(async () => { await db?.close(); });
beforeEach(async () => { await db.exec("begin"); });
afterEach(async () => { await db.exec("rollback"); });

test("history capture holds a namespaced per-user transaction advisory lock and remains VOLATILE", async () => {
  await db.exec("select private.capture_gpa_snapshot(null)");
  assert.equal((await db.query("select count(*)::int as count from pg_locks where locktype='advisory'")).rows[0].count, 0);
  await db.query("select private.capture_gpa_snapshot($1::uuid)", [user]);
  const held = await db.query(`with expected as (
      select hashtextextended('scholarpath:gpa:' || $1::text,0) as key
    ) select count(*)::int as count from pg_locks l cross join expected
    where l.locktype='advisory' and l.mode='ExclusiveLock' and l.granted
      and l.classid::bigint=((expected.key >> 32) & 4294967295)
      and l.objid::bigint=(expected.key & 4294967295) and l.objsubid=1`, [user]);
  assert.equal(held.rows[0].count, 1);
  await db.query("select private.capture_gpa_snapshot($1::uuid)", [other]);
  assert.equal((await db.query("select count(*)::int as count from pg_locks where locktype='advisory'")).rows[0].count, 2);
  assert.equal((await db.query("select provolatile from pg_proc where oid='private.capture_gpa_snapshot(uuid)'::regprocedure")).rows[0].provolatile, "v");
  await assert.rejects(asUser(() => db.query("select private.capture_gpa_snapshot($1::uuid)", [other])), { code: "42501" });
});

test("sequential saves of two different books capture the combined actual GPA", async () => {
  const subjects = await asUser(async () => (await db.query(`
    insert into public.student_subjects(subject_id,academic_year,semester)
    values ('math','2026-2027',3),('english','2026-2027',3) returning id,subject_id`)).rows);
  for (const [index, subject] of subjects.entries()) {
    const mark = index === 0 ? 100 : 0;
    const weeks = Array.from({ length: 14 }, (_, i) => ({ week_number: i+1, lecture: mark, practice: mark, srsp: mark }));
    await asUser(() => db.query("select public.weekly_gradebook_save($1,$2::jsonb,$3,$3,$3)", [subject.id, JSON.stringify(weeks), mark]));
  }
  const history = (await db.query("select gpa,graded_credits from public.gamification_gpa_snapshots where user_id=$1 order by snapshot_id", [user])).rows;
  assert.equal(history.length, 2);
  assert.equal(Number(history[0].gpa), 4);
  assert.equal(Number(history[1].gpa), 2);
  assert.equal(Number(history[1].graded_credits), 6);
  const current = (await db.query("select sum(grade_points*credits)/sum(credits) as gpa from public.student_results where student_id=$1", [user])).rows[0];
  assert.equal(Number(current.gpa), Number(history[1].gpa));
});
