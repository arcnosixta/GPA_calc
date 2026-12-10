import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const student = "71000000-0000-4000-8000-000000000001";
const moderator = "71000000-0000-4000-8000-000000000002";
const admin = "71000000-0000-4000-8000-000000000003";
const draftId = "aiu-vtipo-java";
let db;
let migration;

async function asUser(id, action) {
  await db.exec("savepoint aiu_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [id]);
    await db.exec("set local role authenticated");
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint aiu_user");
    throw error;
  } finally {
    await db.exec("release savepoint aiu_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

async function addSubject(id) {
  return asUser(student, async () => (await db.query(`
    insert into public.student_subjects(subject_id, academic_year, semester)
    values ($1, '2026-2027', 3) returning *`, [id])).rows[0]);
}

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key, email text,
      raw_user_meta_data jsonb not null default '{}'::jsonb);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant execute on function auth.uid() to anon, authenticated, service_role;
  `);
  const directory = new URL("../../supabase/migrations/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  for (const name of names) {
    const sql = await readFile(new URL(name, directory), "utf8");
    if (name.endsWith("_aiu_catalog_draft_credits.sql")) migration = sql;
    await db.exec(sql);
  }
  assert.ok(migration, "AIU draft-credit migration exists");
  await loadTestCatalog(db);
  for (const id of [student, moderator, admin]) await db.query("insert into auth.users(id) values ($1)", [id]);
  await db.query("update public.user_roles set role = 'admin' where user_id = $1", [admin]);
  await db.query("update public.user_roles set role = 'moderator' where user_id = $1", [moderator]);
  await db.query("insert into public.moderator_groups(moderator_id, group_id) values ($1, 'vt-24-1')", [moderator]);
});
after(async () => { await db?.close(); });
beforeEach(async () => { await db.exec("begin"); });
afterEach(async () => { await db.exec("rollback"); });

test("AIU has five drafts in confirmed group ВТиПО 24А, course 3 and semester 5", async () => {
  const subjects = await asUser(student, async () => (await db.query(`
    select s.title, s.credits, s.code from public.subjects s
    join public.programs p on p.id = s.program_id
    join public.universities u on u.id = p.university_id
    where u.name = 'Astana International University' and p.name = 'ВТиПО'
    order by s.title`)).rows);
  assert.deepEqual(subjects.map((row) => row.title).sort(), [
    "Frontend и Backend разработка", "Программирование на языке Java",
    "Системное администрирование", "Системное программирование", "Машинное обучение",
  ].sort());
  assert.ok(subjects.every((row) => row.credits === null && row.code === ""));
  assert.deepEqual((await db.query("select name,year from public.study_groups where program_id = 'aiu-vtipo'")).rows, [{ name: "ВТиПО 24А", year: 3 }]);
  const plan = (await db.query("select semester,group_id from public.study_plan_items where program_id = 'aiu-vtipo'")).rows;
  assert.equal(plan.length, 5);
  assert.ok(plan.every((item) => item.semester === 5 && item.group_id === "aiu-vtipo-24a"));
});

test("rerunning migration preserves staff credits and all private data", async () => {
  await asUser(admin, () => db.query("update public.subjects set credits = 7 where id = $1", [draftId]));
  const counts = async () => (await db.query(`select
    (select count(*) from auth.users) as users,
    (select count(*) from public.study_groups) as groups,
    (select count(*) from public.subjects) as subjects,
    (select count(*) from public.student_subjects) as personal,
    (select count(*) from public.assessments) as assessments`)).rows[0];
  const before = await counts();
  await db.exec(migration);
  await db.exec(migration);
  assert.deepEqual(await counts(), before);
  assert.equal((await db.query("select credits from public.subjects where id = $1", [draftId])).rows[0].credits, 7);
});

test("migration reuses named university, program and group even with other IDs", async () => {
  await db.exec(`delete from public.study_plan_items where program_id = 'aiu-vtipo';
    delete from public.study_groups where program_id = 'aiu-vtipo';
    delete from public.subjects where program_id = 'aiu-vtipo';
    delete from public.programs where id = 'aiu-vtipo'; delete from public.universities where id = 'aiu';
    insert into public.universities(id,name) values ('existing-aiu','Astana International University');
    insert into public.programs(id,university_id,name) values ('existing-vtipo','existing-aiu','ВТиПО');
    insert into public.study_groups(id,program_id,name,year) values ('existing-24a','existing-vtipo','ВТиПО 24А',3);`);
  await db.exec(migration);
  assert.equal(Number((await db.query("select count(*) from public.subjects where program_id='existing-vtipo'")).rows[0].count), 5);
  assert.equal(Number((await db.query("select count(*) from public.universities where name='Astana International University'")).rows[0].count), 1);
  assert.equal(Number((await db.query("select count(*) from public.study_plan_items where group_id='existing-24a' and semester=5")).rows[0].count), 5);
});

test("AIU four-course cap survives renaming while other universities retain six courses", async () => {
  assert.equal((await db.query("select max_study_years from public.universities where id='aiu'")).rows[0].max_study_years, 4);
  assert.equal((await db.query("select max_study_years from public.universities where id='central'")).rows[0].max_study_years, 6);
  await db.exec("update public.universities set name='AIU renamed' where id='aiu'");
  await assert.rejects(asUser(admin, () => db.query("update public.study_groups set year=5 where id='aiu-vtipo-24a'")), { code: "23514" });
  await assert.rejects(asUser(admin, () => db.query("insert into public.study_groups(program_id,name,year) values ('aiu-vtipo','Invalid fifth course',5)")), { code: "23514" });
  await asUser(admin, () => db.query("update public.study_groups set year=4 where id='aiu-vtipo-24a'"));
  await asUser(admin, () => db.query("update public.study_groups set year=6 where id='vt-24-1'"));
  await assert.rejects(asUser(admin, () => db.query("update public.universities set max_study_years=6 where id='aiu'")), { code: "42501" });
});

test("migration refuses a differently assigned group course instead of silently overwriting it", async () => {
  await db.exec("update public.study_groups set year=2 where id='aiu-vtipo-24a'; savepoint conflicting_group");
  await assert.rejects(db.exec(migration), (error) => error.code === "23514" && /другим курсом/.test(error.message));
  await db.exec("rollback to savepoint conflicting_group; release savepoint conflicting_group");
  assert.equal((await db.query("select year from public.study_groups where id='aiu-vtipo-24a'")).rows[0].year, 2);
});

test("NULL catalogue credits are allowed; zero and out-of-range credits are rejected", async () => {
  for (const credits of [0, -1, 31]) {
    await assert.rejects(asUser(admin, () => db.query("update public.subjects set credits=$1 where id=$2", [credits, draftId])), { code: "23514" });
  }
  await asUser(admin, () => db.query("update public.subjects set credits=null where id=$1", [draftId]));
});

test("student cannot add a draft to personal plan or assign catalogue credits", async () => {
  await assert.rejects(addSubject(draftId), (error) => error.code === "23514" && /Кредиты предмета не заданы/.test(error.message));
  const result = await asUser(student, () => db.query("update public.subjects set credits=5 where id=$1 returning id", [draftId]));
  assert.equal(result.rows.length, 0);
  assert.equal((await db.query("select credits from public.subjects where id=$1", [draftId])).rows[0].credits, null);
});

test("existing moderator scope can assign and clear credits without gaining unrelated AIU access", async () => {
  const assigned = await asUser(moderator, () => db.query("update public.subjects set credits=null where id='networks' returning credits"));
  assert.deepEqual(assigned.rows, [{ credits: null }]);
  const restored = await asUser(moderator, () => db.query("update public.subjects set credits=6 where id='networks' returning credits"));
  assert.deepEqual(restored.rows, [{ credits: 6 }]);
  const unrelated = await asUser(moderator, () => db.query("update public.subjects set credits=5 where id=$1 returning id", [draftId]));
  assert.equal(unrelated.rows.length, 0);
});

test("catalogue changes never rewrite required immutable student snapshots or actual GPA", async () => {
  await asUser(admin, () => db.query("update public.subjects set credits=5 where id=$1", [draftId]));
  const personal = await addSubject(draftId);
  assert.equal(personal.credits, 5);
  await asUser(student, () => db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,100,100,100)", [personal.id]));
  const before = (await db.query("select credits,grade,grade_points from public.student_results where id=$1", [personal.id])).rows[0];
  await asUser(admin, () => db.query("update public.subjects set credits=null,title='Изменённый каталог' where id=$1", [draftId]));
  await db.exec(migration);
  const after = (await db.query("select credits,grade,grade_points from public.student_results where id=$1", [personal.id])).rows[0];
  assert.deepEqual(after, before);
  assert.equal(after.credits, 5);
  assert.equal(Number(after.grade_points), 4);
  await assert.rejects(asUser(student, () => db.query("update public.student_subjects set credits=9 where id=$1", [personal.id])), { code: "42501" });
  assert.equal((await db.query("select is_nullable from information_schema.columns where table_schema='public' and table_name='student_subjects' and column_name='credits'")).rows[0].is_nullable, "NO");
});
