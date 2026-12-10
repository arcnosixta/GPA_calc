import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { browser } from "../../src/lib/browser-test-runtime.mjs";

const { calculateAssessmentResult, effectiveAssessmentRk } = browser().loadProject("src/components/student/integration-adapter.ts");
const student = "80000000-0000-4000-8000-000000000001";
const other = "80000000-0000-4000-8000-000000000002";
const admin = "80000000-0000-4000-8000-000000000003";
const componentKeys = ["practice_rk1", "srsp_rk1", "practice_rk2", "srsp_rk2"];
let db;
let personalId;
let baseline;
let historyBefore;

async function asUser(id, action, role = "authenticated") {
  await db.exec("savepoint component_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [id ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint component_user");
    throw error;
  } finally {
    await db.exec("release savepoint component_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

async function facts() {
  return (await db.query("select * from public.student_results where id = $1", [personalId])).rows[0];
}

async function updateScores(scores) {
  const keys = Object.keys(scores);
  return asUser(student, () => db.query(`update public.assessments set ${keys.map((key, index) => `${key} = $${index + 2}`).join(", ")} where student_subject_id = $1`, [personalId, ...keys.map((key) => scores[key])]));
}

const nullComponents = Object.fromEntries(componentKeys.map((key) => [key, null]));

describe("assessment practice and SRSP additive migration", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to anon, authenticated, service_role;
      grant execute on function auth.uid() to anon, authenticated, service_role;
    `);
    const directory = new URL("../../supabase/migrations/", import.meta.url);
    const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    const migration = names.find((name) => name.endsWith("_assessment_components.sql"));
    assert.ok(migration);
    for (const name of names.filter((name) => name < migration)) await db.exec(await readFile(new URL(name, directory), "utf8"));
    await loadTestCatalog(db);
    for (const id of [student, other, admin]) await db.query("insert into auth.users(id,email) values ($1,$2)", [id, `${id}@example.com`]);
    await db.query("update public.user_roles set role='admin' where user_id=$1", [admin]);
    await db.exec("begin");
    personalId = await asUser(student, async () => {
      const record = (await db.query("insert into public.student_subjects(subject_id,academic_year,semester) values ('math','2026-2027',3) returning id")).rows[0];
      await db.query("insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,80,90,100)", [record.id]);
      return record.id;
    });
    baseline = await facts();
    historyBefore = Number((await db.query("select count(*) from public.gamification_gpa_snapshots where user_id=$1", [student])).rows[0].count);
    await db.exec("commit");
    await db.exec(await readFile(new URL(migration, directory), "utf8"));
    for (const name of names.filter((name) => name > migration)) await db.exec(await readFile(new URL(name, directory), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("existing grades, credit snapshots and GPA history survive without invented component scores", async () => {
    const result = await facts();
    for (const key of ["rk1", "rk2", "exam", "final_score", "grade", "grade_points", "credits", "title"]) {
      assert.equal(result[key], baseline[key], key);
    }
    for (const key of componentKeys) assert.equal(result[key], null);
    assert.equal(Number(result.legacy_rk1), 80);
    assert.equal(Number(result.legacy_rk2), 90);
    assert.equal(Number((await db.query("select count(*) from public.gamification_gpa_snapshots where user_id=$1", [student])).rows[0].count), historyBefore);
    const column = (await db.query("select attgenerated from pg_attribute where attrelid='public.assessments'::regclass and attname='final_score'")).rows[0];
    assert.equal(column.attgenerated, "s");
  });

  test("SQL and exact JS agree for component averages, mixed legacy values, partial pairs, zeros and rounding boundaries", async () => {
    const cases = [
      { rk1: 80, rk2: 90, exam: 100, ...nullComponents },
      { rk1: 100, rk2: 100, exam: 100, practice_rk1: 80, srsp_rk1: 90, practice_rk2: 90, srsp_rk2: 100 },
      { rk1: 100, rk2: 80, exam: 40, ...nullComponents, practice_rk1: 20, srsp_rk1: 40 },
      { rk1: 100, rk2: 100, exam: 100, ...nullComponents, practice_rk1: 0 },
      { rk1: 100, rk2: 100, exam: 100, ...nullComponents, srsp_rk2: 100 },
      { rk1: null, rk2: null, exam: 0, practice_rk1: 0, srsp_rk1: 0, practice_rk2: 0, srsp_rk2: 0 },
      { rk1: null, rk2: null, exam: null, practice_rk1: 100, srsp_rk1: 100, practice_rk2: 100, srsp_rk2: 100 },
      { rk1: null, rk2: null, exam: 8.6, practice_rk1: 4.1, srsp_rk1: 4.1, practice_rk2: 66.1, srsp_rk2: 66.1 },
      { rk1: null, rk2: null, exam: 8.59, practice_rk1: 4.1, srsp_rk1: 4.1, practice_rk2: 66.1, srsp_rk2: 66.1 },
      { rk1: null, rk2: null, exam: 91, practice_rk1: 88.4, srsp_rk1: 88.6, practice_rk2: 88.2, srsp_rk2: 88.8 },
      { rk1: null, rk2: null, exam: 15.25, practice_rk1: 0, srsp_rk1: 1, practice_rk2: 60, srsp_rk2: 61 },
      { rk1: null, rk2: null, exam: 0.5, practice_rk1: 0, srsp_rk1: 1, practice_rk2: 0, srsp_rk2: 1 },
    ];
    for (const scores of cases) {
      await updateScores(scores);
      const sql = await facts();
      const js = calculateAssessmentResult(scores);
      const effective = effectiveAssessmentRk(scores);
      assert.equal(sql.final_score === null ? null : Number(sql.final_score), js?.score ?? null, JSON.stringify(scores));
      assert.equal(sql.grade, js?.grade ?? null, JSON.stringify(scores));
      assert.equal(sql.rk1 === null ? null : Number(sql.rk1), effective.rk1);
      assert.equal(sql.rk2 === null ? null : Number(sql.rk2), effective.rk2);
    }
  });

  test("starting a pair removes its legacy fallback until the pair is complete; clearing both restores the untouched original", async () => {
    await updateScores({ practice_rk1: 100 });
    assert.equal((await facts()).rk1, null);
    assert.equal((await facts()).final_score, null);
    await updateScores({ srsp_rk1: 80 });
    assert.equal(Number((await facts()).rk1), 90);
    assert.equal(Number((await facts()).final_score), 94);
    await updateScores({ practice_rk1: null, srsp_rk1: null });
    const restored = await facts();
    assert.equal(Number(restored.rk1), 80);
    assert.equal(Number(restored.legacy_rk1), 80);
    assert.equal(Number(restored.final_score), 91);
  });

  test("new scores remain private and component grants cannot write the generated result or another user's scores", async () => {
    for (const id of [other, admin]) await asUser(id, async () => {
      assert.equal((await db.query("select * from public.student_results where id=$1", [personalId])).rows.length, 0);
      assert.equal((await db.query("select * from public.assessments where student_subject_id=$1", [personalId])).rows.length, 0);
      assert.equal((await db.query("update public.assessments set practice_rk1=100 where student_subject_id=$1 returning student_subject_id", [personalId])).rows.length, 0);
    });
    await assert.rejects(() => asUser(student, () => db.query("update public.assessments set final_score=100 where student_subject_id=$1", [personalId])), (error) => ["42501", "428C9"].includes(error.code));
    await assert.rejects(() => asUser(null, () => db.query("select * from public.student_results"), "anon"), (error) => error.code === "42501");
  });

  test("all four component columns reject invalid numeric values and accept null or zero", async () => {
    for (const key of componentKeys) {
      for (const value of [-1, 101, "NaN", "Infinity"]) {
        await assert.rejects(() => updateScores({ [key]: value }), (error) => ["23514", "22003"].includes(error.code));
      }
      await updateScores({ [key]: 0 });
      assert.equal(Number((await facts())[key]), 0);
      await updateScores({ [key]: null });
    }
  });

  test("component changes automatically update factual GPA snapshots and the exact 4.0 achievement", async () => {
    await updateScores({ practice_rk1: 100, srsp_rk1: 100, practice_rk2: 100, srsp_rk2: 100, exam: 100 });
    const perfect = await asUser(student, async () => (await db.query("select public.gamification_home() as data")).rows[0].data);
    assert.equal(perfect.me.gpa, 4);
    assert.equal(perfect.me.perfect_gpa, true);
    const latest = (await db.query("select * from public.gamification_gpa_snapshots where user_id=$1 order by snapshot_id desc limit 1", [student])).rows[0];
    assert.equal(Number(latest.gpa), 4);
    await updateScores({ srsp_rk1: null });
    const partial = await asUser(student, async () => (await db.query("select public.gamification_home() as data")).rows[0].data);
    assert.equal(partial.me.gpa, null);
    assert.equal(partial.me.perfect_gpa, false);
    assert.equal(partial.me.graded_credits, 0);
  });
});
