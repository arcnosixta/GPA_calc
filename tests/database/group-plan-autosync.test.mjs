import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const student = "72000000-0000-4000-8000-000000000001";
const other = "72000000-0000-4000-8000-000000000002";
const admin = "72000000-0000-4000-8000-000000000003";
const group = "aiu-vtipo-24a";
let db;
let year;

async function asUser(id, action, role = "authenticated") {
  await db.exec("savepoint group_sync_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [id ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint group_sync_user");
    throw error;
  } finally {
    await db.exec("release savepoint group_sync_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}
async function sync(id) {
  return asUser(id, async () => (await db.query("select public.sync_group_plan() as state")).rows[0].state);
}
async function setGroup(id, groupId = group) {
  return asUser(id, () => db.query("update public.profiles set group_id=$1 where id=$2", [groupId, id]));
}
async function rows(id) {
  return asUser(id, async () => (await db.query("select * from public.student_results order by semester,subject_id")).rows);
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
  for (const id of [student, other, admin]) await db.query("insert into auth.users(id) values ($1)", [id]);
  await loadTestCatalog(db);
  await db.query("update public.user_roles set role='admin' where user_id=$1", [admin]);
  await db.exec(`update public.subjects set credits=case id
    when 'aiu-vtipo-frontend-backend' then 5 when 'aiu-vtipo-java' then 3
    when 'aiu-vtipo-system-administration' then 6 else 3 end where program_id='aiu-vtipo';`);
  year = (await db.query(`select
    (extract(year from local_today)::int-case when extract(month from local_today)<8 then 1 else 0 end)::text
    || '-' || (extract(year from local_today)::int+case when extract(month from local_today)<8 then 0 else 1 end)::text as year
    from (select (current_timestamp at time zone 'Asia/Almaty')::date as local_today) d`)).rows[0].year;
});
after(async () => { await db?.close(); });
beforeEach(async () => { await db.exec("begin"); });
afterEach(async () => { await db.exec("rollback"); });

test("own profile group selection creates five private snapshots for current year and semester 5", async () => {
  await setGroup(student);
  const first = await rows(student);
  assert.equal(first.length, 5);
  assert.ok(first.every((row) => row.student_id === student && row.academic_year === year && row.semester === 5 && row.grade === null));
  assert.deepEqual(first.map((row) => row.credits).sort((a,b) => a-b), [3,3,3,5,6]);
  assert.equal((await rows(other)).length, 0);
  await setGroup(other);
  const second = await rows(other);
  assert.equal(second.length, 5);
  assert.ok(second.every((row) => !first.some((item) => item.id === row.id)));
  await asUser(student, () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,100,100,100)", [first[0].id]));
  assert.equal((await rows(student)).find((row) => row.id === first[0].id).grade, "A");
  assert.ok((await rows(other)).every((row) => row.grade === null));
});

test("anonymous callers and missing auth cannot sync, and there is no target-user argument", async () => {
  await assert.rejects(asUser(null, () => db.query("select public.sync_group_plan()"), "anon"), { code: "42501" });
  await assert.rejects(asUser(null, () => db.query("select private.sync_current_group_plan()"), "anon"), { code: "42501" });
  await assert.rejects(sync(null), { code: "42501" });
  await assert.rejects(asUser(student, () => db.query("select public.sync_group_plan($1::uuid)", [other])), { code: "42883" });
  const denied = await asUser(student, () => db.query("update public.profiles set group_id=$1 where id=$2 returning id", [group, other]));
  assert.equal(denied.rows.length, 0);
});

test("admin RPC still syncs only the caller, and owner SQL does not impersonate another profile", async () => {
  await setGroup(admin);
  assert.equal((await rows(admin)).length, 5);
  assert.equal((await rows(student)).length, 0);
  await db.query("select set_config('request.jwt.claim.sub',$1,true)", [student]);
  await db.query("update public.profiles set group_id=$1 where id=$2", [group, other]);
  await db.query("select set_config('request.jwt.claim.sub','',true)");
  assert.equal((await rows(other)).length, 0);
  assert.equal((await rows(student)).length, 0);
  assert.equal((await sync(other)).added_count, 5);
});

test("existing members repair on next sync; newly published subjects appear on next sync", async () => {
  await db.query("update public.profiles set group_id=$1 where id=$2", [group, student]);
  assert.equal((await rows(student)).length, 0);
  const initial = await sync(student);
  assert.equal(initial.added_count, 5);
  assert.deepEqual(initial.semesters, [5,6]);
  await db.exec(`insert into public.subjects(id,program_id,title,credits) values ('sync-new','aiu-vtipo','New published subject',4);
    insert into public.study_plan_items(group_id,subject_id,semester) values ('aiu-vtipo-24a','sync-new',6);`);
  assert.equal((await sync(student)).added_count, 1);
  assert.equal((await rows(student)).length, 6);
});

test("catalogue edits, repeated sync and removed plan entries never rewrite snapshots or grades", async () => {
  await setGroup(student);
  const initial = await rows(student);
  await asUser(student, () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,100,100,100)", [initial[0].id]));
  const expected = await rows(student);
  await db.exec("update public.subjects set credits=9,title='Edited catalogue title' where program_id='aiu-vtipo'; delete from public.study_plan_items where group_id='aiu-vtipo-24a'");
  assert.equal((await sync(student)).added_count, 0);
  assert.deepEqual(await rows(student), expected);
});

test("group switching preserves old graded and archive records and adds the new course pair", async () => {
  await setGroup(student);
  const first = (await rows(student))[0];
  await asUser(student, () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,100,100,100)", [first.id]));
  await asUser(student, () => db.query("insert into public.student_subjects(subject_id,academic_year,semester) values ('math','1999-2000',1)"));
  await setGroup(student, "vt-24-1");
  const saved = await rows(student);
  assert.equal(saved.length, 8);
  assert.equal(saved.find((row) => row.id === first.id).grade, "A");
  assert.equal(saved.filter((row) => row.academic_year === "1999-2000").length, 1);
  assert.equal(saved.filter((row) => row.semester === 3 && row.academic_year === year).length, 2);
  assert.equal((await sync(student)).academic_year, year);
});

test("drafts, archive and closed semesters are skipped; credits becoming ready clear pending", async () => {
  await db.exec(`update public.subjects set credits=null where id='aiu-vtipo-java';
    update public.subjects set archived_at=now() where id='aiu-vtipo-frontend-backend';
    update public.semesters set is_active=false where number=5;
    insert into public.study_plan_items(group_id,subject_id,semester) values
      ('aiu-vtipo-24a','aiu-vtipo-java',6),('aiu-vtipo-24a','aiu-vtipo-machine-learning',6);`);
  await setGroup(student);
  assert.equal((await rows(student)).length, 1);
  const pending = await sync(student);
  assert.equal(pending.pending_count, 1);
  assert.deepEqual(pending.semesters, [6]);
  await db.exec(`update public.subjects set credits=3 where id='aiu-vtipo-java';
    update public.subjects set archived_at=null where id='aiu-vtipo-frontend-backend';
    update public.semesters set is_active=true where number=5;`);
  const repaired = await sync(student);
  assert.equal(repaired.pending_count, 0);
  assert.equal(repaired.added_count, 6);
  assert.equal((await rows(student)).length, 7);
});

test("a later draft catalogue state does not mark an already saved snapshot as pending", async () => {
  await setGroup(student);
  const original = (await rows(student)).find((row) => row.subject_id === "aiu-vtipo-java");
  await db.exec("update public.subjects set credits=null where id='aiu-vtipo-java'");
  assert.equal((await sync(student)).pending_count, 0);
  assert.equal((await rows(student)).find((row) => row.id === original.id).credits, 3);
});

test("concurrently submitted retries are idempotent (PGlite serializes SQL; live two-session check remains separate)", async () => {
  await db.query("update public.profiles set group_id=$1 where id=$2", [group, student]);
  const results = await asUser(student, () => Promise.all([
    db.query("select public.sync_group_plan() as state"),
    db.query("select public.sync_group_plan() as state"),
  ]));
  assert.equal(results.reduce((sum, result) => sum+result.rows[0].state.added_count, 0), 5);
  assert.equal((await rows(student)).length, 5);
});
