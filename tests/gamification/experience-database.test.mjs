import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadTestCatalog } from "../fixtures/catalog.mjs";
import { after, afterEach, before, beforeEach, test as nodeTest } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { addUsers, migrationDirectory, pendingFinalRound, shopMigration, users, wallet } from "./shop-fixture.mjs";

// Archived installation policy: final GPA earned XP before weekly GPA became
// the source. Current behaviour is covered by weekly-experience.test.mjs.
const test = (title, run) => nodeTest("historical final-GPA policy before weekly: " + title, run);

async function applyHistoricalFixture(adapter, { beforeShop }) {
  await adapter.query(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
    $$;
    grant usage on schema auth to anon,authenticated,service_role;
    grant execute on function auth.uid() to anon,authenticated,service_role;
  `);
  const names = (await readdir(migrationDirectory)).filter((name) => name.endsWith(".sql")).sort();
  const historicalEnd = names.find((name) => name.endsWith("_gpa_experience.sql") && !name.endsWith("_weekly_gpa_experience.sql"));
  assert.ok(historicalEnd, "The original final-GPA XP migration must remain covered");
  for (const name of names.filter((name) => name <= historicalEnd)) {
    if (name === shopMigration) {
      await loadTestCatalog(adapter);
      await beforeShop(adapter);
    }
    await adapter.query(await readFile(new URL(name, migrationDirectory), "utf8"));
  }
  assert.equal((await adapter.query("select to_regprocedure('public.weekly_gamification_home(text,integer,integer)') as weekly_rpc")).rows[0].weekly_rpc, null,
    "This fixture intentionally stops before the weekly ranking and XP migrations");
}

const [existing, student, moderator, admin] = users;
const year = "2026-2027";
let db, historyCount;

function query(sql, args) {
  return args ? db.query(sql, args) : db.exec(sql).then((results) => results.at(-1));
}

async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint experience_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint experience_user");
    throw error;
  } finally {
    await db.exec("release savepoint experience_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

async function subject(code, academicYear = year) {
  return (await db.query(`insert into public.student_subjects(subject_id,academic_year,semester)
    values ($1,$2,3) returning id`, [code, academicYear])).rows[0].id;
}

function mark(id, score) {
  return db.query(`insert into public.assessments(student_subject_id,rk1,rk2,exam) values ($1,$2,$2,$2)
    on conflict (student_subject_id) do update set rk1=excluded.rk1,rk2=excluded.rk2,exam=excluded.exam`, [id, score]);
}

const countHistory = async () => (await db.query(
  "select count(*)::int as n from public.gamification_gpa_snapshots where user_id=$1", [existing])).rows[0].n;

async function summary(user) {
  return asUser(user, async () => (await db.query("select public.experience_summary() as value")).rows[0].value);
}

function awards(result) {
  assert.equal(result.total_xp, result.quiz_xp + result.gpa_xp);
  const recorded = result.milestones.filter((step) => step.awarded_at);
  for (const item of recorded) assert.ok(Number.isFinite(Date.parse(item.awarded_at)));
  return recorded.map((item) => item.milestone_key);
}

before(async () => {
  db = new PGlite();
  await applyHistoricalFixture({ query }, { beforeShop: async (adapter) => {
    await addUsers(adapter);
    await db.exec("begin");
    await asUser(existing, async () => mark(await subject("math"), 100));
    await db.exec("commit");
    const duel = await pendingFinalRound(adapter, existing, admin);
    await db.query("select private.quiz_finish($1)", [duel]);
    historyCount = await countHistory();
  } });
});
after(async () => db?.close());
beforeEach(async () => db.exec("begin"));
afterEach(async () => db.exec("rollback"));

test("installation awards existing factual GPA once without altering prior quiz coins, XP or GPA history", async () => {
  const initial = await summary(existing);
  assert.deepEqual(awards(initial), ["2", "3", "3.5", "4"]);
  assert.equal(initial.current_gpa, 4);
  assert.equal(initial.quiz_xp, 50);
  assert.equal(initial.gpa_xp, 500);
  assert.deepEqual(await wallet({ query }, existing), { coins: 30, xp: 550 });
  assert.deepEqual(await wallet({ query }, admin), { coins: 10, xp: 20 });
  assert.equal(await countHistory(), historyCount);
  assert.equal((await db.query("select count(*)::int as n from public.gamification_ranking_preferences")).rows[0].n, 0);

  await db.query("select private.capture_gpa_snapshot($1)", [existing]);
  assert.deepEqual(await summary(existing), initial);
});

test("deleting an opponent can remove the match journal but leaves earned quiz XP visible", async () => {
  const beforeDeletion = await summary(existing);
  await db.query("delete from auth.users where id=$1", [admin]);
  assert.equal((await db.query("select count(*)::int as n from private.quiz_rewards where user_id=$1", [existing])).rows[0].n, 0);
  assert.deepEqual(await summary(existing), beforeDeletion);
  assert.deepEqual(await wallet({ query }, existing), { coins: 30, xp: 550 });
});

test("actual grades earn each exact threshold and never re-earn after a decrease or subject removal", async () => {
  const math = await asUser(student, () => subject("math"));
  const english = await asUser(student, () => subject("english"));
  await asUser(student, () => mark(math, 64));
  assert.deepEqual(awards(await summary(student)), []);
  await asUser(student, () => mark(math, 65));
  const first = await summary(student);
  assert.deepEqual([first.current_gpa, first.gpa_xp], [2, 50]);
  await asUser(student, () => mark(math, 80));
  assert.deepEqual(awards(await summary(student)), ["2", "3"]);
  await asUser(student, async () => {
    await mark(english, 80);
    await mark(math, 95);
  });
  const third = await summary(student);
  assert.deepEqual([third.current_gpa, third.gpa_xp], [3.5, 300]);
  assert.deepEqual(awards(third), ["2", "3", "3.5"]);
  await asUser(student, () => mark(english, 95));
  const perfect = await summary(student);
  assert.deepEqual([perfect.current_gpa, perfect.graded_credits, perfect.gpa_xp], [4, 6, 500]);
  assert.deepEqual(awards(perfect), ["2", "3", "3.5", "4"]);

  await asUser(student, () => mark(english, 0));
  assert.equal((await summary(student)).gpa_xp, 500);
  await db.query("delete from public.student_subjects where id=$1", [math]);
  await asUser(student, async () => {
    await mark(await subject("math"), 95);
    await mark(english, 95);
    await mark(english, 95);
  });
  assert.deepEqual(await summary(student), perfect);
  assert.deepEqual(await wallet({ query }, student), { coins: 0, xp: 500 });
});

test("GPA displayed as 3.50 or 4.00 below the exact threshold does not earn that milestone", async () => {
  await db.exec("update public.subjects set credits=case id when 'math' then 29 else 30 end where id in ('math','english')");
  await asUser(moderator, async () => {
    const higher = await subject("math");
    const lower = await subject("english");
    await db.query(`insert into public.assessments(student_subject_id,rk1,rk2,exam)
      values ($1,90,90,90),($2,85,85,85)`, [higher, lower]);
  });
  const nearThird = await summary(moderator);
  assert.equal(nearThird.current_gpa.toFixed(2), "3.50");
  assert.ok(nearThird.current_gpa < 3.5);
  assert.deepEqual(awards(nearThird), ["2", "3"]);

  await db.exec("update public.subjects set credits=30 where id='math'; update public.subjects set credits=1 where id='english'");
  await asUser(admin, async () => {
    const lower = await subject("english");
    const high = [await subject("math"), await subject("math", "2025-2026"), await subject("math", "2024-2025")];
    await db.query(`insert into public.assessments(student_subject_id,rk1,rk2,exam)
      select x, 95,95,95 from unnest($1::uuid[]) x
      union all select $2::uuid, 90,90,90`, [high, lower]);
  });
  const nearFourth = await summary(admin);
  assert.equal(nearFourth.current_gpa.toFixed(2), "4.00");
  assert.ok(nearFourth.current_gpa < 4);
  assert.deepEqual(awards(nearFourth), ["2", "3", "3.5"]);
  assert.deepEqual(await wallet({ query }, admin), { coins: 10, xp: 320 });
});

test("forecasts and unfinished weeks do not earn XP; a complete weekly save awards all due steps once", async () => {
  const id = await asUser(student, () => subject("math"));
  const weeks = Array.from({ length: 14 }, (_, index) => ({ week_number: index + 1, lecture: 100, practice: 100, srsp: 100 }));
  const save = (exam) => asUser(student, () => db.query(
    "select public.weekly_gradebook_save($1,$2::jsonb,100,100,$3)", [id, JSON.stringify(weeks), exam]));
  await asUser(student, () => db.query("insert into public.grade_forecasts(student_subject_id,grade) values ($1,'A')", [id]));
  await save(null);
  const pending = await summary(student);
  assert.deepEqual([pending.current_gpa, pending.graded_credits, pending.gpa_xp], [null, 0, 0]);
  assert.deepEqual(awards(pending), []);
  assert.equal(await wallet({ query }, student), null);

  await save(100);
  const earned = await summary(student);
  assert.equal(earned.gpa_xp, 500);
  await save(100);
  assert.deepEqual(await summary(student), earned);
  assert.equal((await asUser(student, () => db.query("select grade from public.grade_forecasts where student_subject_id=$1", [id]))).rows[0].grade, "A");
});

test("RPC is self-scoped for student, moderator and admin; direct reward and wallet access is denied", async () => {
  assert.equal((await summary(existing)).user_id, existing);
  for (const actor of [student, moderator, admin]) {
    const own = await summary(actor);
    assert.equal(own.user_id, actor);
    assert.equal(own.gpa_xp, 0);
    for (const sql of ["select * from private.gpa_xp_rewards",
      "update private.quiz_wallets set xp=500", "delete from private.quiz_rewards",
      "select private.award_gpa_xp($1::uuid,4,1)", "select private.capture_gpa_snapshot($1::uuid)"]) {
      const params = sql.includes("$1") ? [existing] : undefined;
      await assert.rejects(asUser(actor, () => db.query(sql, params)), { code: "42501" });
    }
  }
  for (const role of ["anon", "authenticated"]) {
    await assert.rejects(asUser(null, () => db.query("select public.experience_summary()"), role), { code: "42501" });
  }
});
