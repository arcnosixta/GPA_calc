import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { loadTestCatalog } from "../fixtures/catalog.mjs";

const directory = new URL("../../supabase/migrations/", import.meta.url);
const cleanupName = "20261210120000_remove_prototype_catalog.sql";
const cleanup = await readFile(new URL(cleanupName, directory), "utf8");

async function database({ legacy = false } = {}) {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create schema auth;
      create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      grant usage on schema auth to anon,authenticated,service_role;
      grant execute on function auth.uid() to anon,authenticated,service_role;
    `);
    for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
      if (legacy && name === cleanupName) continue;
      await db.exec(await readFile(new URL(name, directory), "utf8"));
    }
    if (legacy) {
      await loadTestCatalog(db);
      // Reproduce an existing deployment's original seed, including retired status.
      await db.exec(`update public.academic_calendars set
        scope='Демонстрационный пример для учебного проекта',status='demo'
        where id='central-2026-2027-example'`);
    }
    return db;
  } catch (error) { await db.close(); throw error; }
}

async function rows(db, table) {
  return (await db.query(`select to_jsonb(row) as data from ${table} row order by to_jsonb(row)::text`)).rows;
}

test("fresh production migrations contain only the real catalogue and reject retired calendar status", async () => {
  const db = await database();
  try {
    assert.deepEqual((await db.query("select id from public.universities order by id")).rows, [{ id: "aiu" }]);
    assert.equal((await db.query("select count(*)::int as count from public.semesters")).rows[0].count, 8);
    assert.equal((await db.query("select count(*)::int as count from public.subjects where program_id='aiu-vtipo'")).rows[0].count, 5);
    assert.equal((await db.query("select count(*)::int as count from public.academic_calendars")).rows[0].count, 0);
    assert.equal((await db.query("select count(*)::int as count from auth.users")).rows[0].count, 0);
    await assert.rejects(db.query("insert into public.academic_calendars(university_id,academic_year,scope,status) values('aiu','2026-2027','Invalid retired state','demo')"),
      (error) => error.code === "23514");
  } finally { await db.close(); }
});

test("existing untouched unused prototype branches are removed without changing the AIU catalogue", async () => {
  const db = await database({ legacy: true });
  try {
    const aiu = (await db.query("select to_jsonb(s) as data from public.subjects s where program_id='aiu-vtipo' order by id")).rows;
    await db.exec(cleanup);
    assert.deepEqual((await db.query("select id from public.universities order by id")).rows, [{ id: "aiu" }]);
    assert.equal((await db.query("select count(*)::int as count from public.calendar_terms")).rows[0].count, 0);
    assert.equal((await db.query("select count(*)::int as count from public.calendar_periods")).rows[0].count, 0);
    assert.deepEqual((await db.query("select to_jsonb(s) as data from public.subjects s where program_id='aiu-vtipo' order by id")).rows, aiu);
    const before = await rows(db, "public.subjects");
    await db.exec(cleanup);
    assert.deepEqual(await rows(db, "public.subjects"), before);
  } finally { await db.close(); }
});

test("real profiles, personal scores, forecasts and GPA history preserve their referenced catalogue branch", async () => {
  const db = await database({ legacy: true });
  try {
    const owner = "be000000-0000-4000-8000-000000000001";
    await db.query("insert into auth.users(id,email) values($1,'preservation@example.invalid')", [owner]);
    await db.query("update public.profiles set first_name='Saved',last_name='Student',group_id='is-24-1' where id=$1", [owner]);
    await db.exec("begin");
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [owner]);
    await db.exec("set local role authenticated");
    const personal = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values('math','2026-2027',3) returning id")).rows[0].id;
    await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values($1,80,90,100)", [personal]);
    await db.query("insert into public.grade_forecasts(student_subject_id,grade) values($1,'A')", [personal]);
    await db.exec("commit");
    const tables = ["auth.users", "public.profiles", "public.user_roles", "public.student_subjects",
      "public.assessments", "public.grade_forecasts", "public.gamification_gpa_snapshots", "private.quiz_wallets"];
    const before = Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rows(db, table)])));
    const periods = await rows(db, "public.calendar_periods");
    await db.exec(cleanup);
    for (const table of tables) assert.deepEqual(await rows(db, table), before[table], table);
    assert.deepEqual(await rows(db, "public.calendar_periods"), periods);
    assert.deepEqual((await db.query("select id,status from public.academic_calendars")).rows,
      [{ id: "central-2026-2027-example", status: "local" }]);
    assert.deepEqual((await db.query("select id from public.universities order by id")).rows, [{ id: "aiu" }, { id: "central" }]);
  } finally { await db.close(); }
});

test("customized dates and repurposed catalogue names are retained even without personal records", async () => {
  const db = await database({ legacy: true });
  try {
    await db.exec("update public.calendar_terms set rk1=null where id='central-2026-2027-example-autumn'");
    await db.exec("update public.universities set name='University entered by staff' where id='digital'");
    const subjects = await rows(db, "public.subjects");
    const terms = await rows(db, "public.calendar_terms");
    await db.exec(cleanup);
    assert.deepEqual(await rows(db, "public.subjects"), subjects);
    assert.deepEqual(await rows(db, "public.calendar_terms"), terms);
    assert.equal((await db.query("select name from public.universities where id='digital'")).rows[0].name, "University entered by staff");
    assert.equal((await db.query("select status from public.academic_calendars where id='central-2026-2027-example'")).rows[0].status, "local");
  } finally { await db.close(); }
});
