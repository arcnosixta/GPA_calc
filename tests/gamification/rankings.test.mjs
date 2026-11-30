import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const users = {
  alpha: "20000000-0000-4000-8000-000000000001",
  beta: "20000000-0000-4000-8000-000000000002",
  gamma: "20000000-0000-4000-8000-000000000003",
  rounded: "20000000-0000-4000-8000-000000000004",
};
let db;

async function asUser(id, action, role = "authenticated") {
  await db.exec("savepoint ranking_actor");
  try {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [id ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint ranking_actor");
    throw error;
  } finally {
    await db.exec("release savepoint ranking_actor");
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

async function denied(sql, params = [], codes = ["42501"]) {
  await db.exec("savepoint ranking_denied");
  let failure;
  try {
    await db.query(sql, params);
  } catch (error) {
    failure = error;
  } finally {
    await db.exec("rollback to savepoint ranking_denied");
    await db.exec("release savepoint ranking_denied");
  }
  assert.ok(failure, `Expected rejection: ${sql}`);
  assert.ok(codes.includes(failure.code), `${failure.code}: ${failure.message}`);
}

async function home() {
  return (await db.query("select public.gamification_home() as data")).rows[0].data;
}

async function optIn(enabled = true) {
  return (await db.query("select public.gamification_set_ranking($1) as data", [enabled])).rows[0].data;
}

async function addSubject(subjectId, semester = 3) {
  return (await db.query(`insert into public.student_subjects(subject_id, academic_year, semester)
    values ($1, '2026-2027', $2) returning id`, [subjectId, semester])).rows[0].id;
}

async function score(subjectId, value) {
  await db.query(`insert into public.assessments(student_subject_id, rk1, rk2, exam)
    values ($1, $2, $2, $2) on conflict (student_subject_id) do update
    set rk1 = excluded.rk1, rk2 = excluded.rk2, exam = excluded.exam`, [subjectId, value]);
}

async function snapshots(id) {
  return (await db.query(`select snapshot_id, gpa, graded_credits, recorded_at
    from public.gamification_gpa_snapshots where user_id = $1 order by recorded_at, snapshot_id`, [id])).rows;
}

// Owner-only fixtures represent historical observations without changing time
// globally. Every application operation below still uses SET LOCAL ROLE.
async function history(id, points) {
  await db.query("delete from public.gamification_gpa_snapshots where user_id = $1", [id]);
  for (const [daysAgo, gpa, credits = 5] of points) {
    await db.query(`insert into public.gamification_gpa_snapshots(user_id, recorded_at, gpa, graded_credits)
      values ($1, statement_timestamp() - $2::integer * interval '1 day', $3, $4)`,
    [id, daysAgo, gpa, gpa === null ? 0 : credits]);
  }
}

async function seedBeforeRankings() {
  for (const [name, id] of Object.entries(users)) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, `${name}@example.invalid`]);
  }
  await db.exec(`
    insert into public.universities(id, name) values ('ranking-university', 'Ranking University');
    insert into public.programs(id, university_id, name) values ('ranking-program', 'ranking-university', 'Ranking Program');
    insert into public.study_groups(id, program_id, name, year) values ('ranking-group', 'ranking-program', 'RG-1', 2);
    insert into public.subjects(id, program_id, code, title, credits) values
      ('ranking-three', 'ranking-program', 'R3', 'Three credits', 3),
      ('ranking-two', 'ranking-program', 'R2', 'Two credits', 2),
      ('ranking-five', 'ranking-program', 'R5', 'Five credits', 5),
      ('ranking-one', 'ranking-program', 'R1', 'One credit', 1),
      ('ranking-thirty-a', 'ranking-program', 'R30A', 'Thirty A', 30),
      ('ranking-thirty-b', 'ranking-program', 'R30B', 'Thirty B', 30),
      ('ranking-thirty-c', 'ranking-program', 'R30C', 'Thirty C', 30);
    update public.profiles set first_name = 'Example', last_name = 'Student', group_id = 'ranking-group';
  `);
  await db.exec("begin");
  await asUser(users.alpha, async () => {
    const first = await addSubject("ranking-three");
    const second = await addSubject("ranking-two");
    await addSubject("ranking-five");
    await db.query(`insert into public.assessments(student_subject_id, rk1, rk2, exam)
      values ($1, 95, 95, 95), ($2, 80, 80, 80)`, [first, second]);
  });
  await db.exec("commit");
}

describe("Gamification factual GPA rankings", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      grant usage on schema auth to anon, authenticated, service_role;
      grant execute on function auth.uid() to anon, authenticated, service_role;
    `);
    const directory = join(root, "supabase/migrations");
    const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    for (const name of names.filter((name) => name.includes("_scholarpath_"))) {
      await db.exec(await readFile(join(directory, name), "utf8"));
    }
    await seedBeforeRankings();
    const rankingMigration = names.find((name) => name.endsWith("_gamification_rankings.sql"));
    assert.ok(rankingMigration);
    await db.exec(await readFile(join(directory, rankingMigration), "utf8"));
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("migration backfills one real baseline and defaults everyone to opted out", async () => {
    const recorded = await snapshots(users.alpha);
    assert.equal(recorded.length, 1);
    assert.equal(Number(recorded[0].gpa), 3.6);
    assert.equal(Number(recorded[0].graded_credits), 5);
    await asUser(users.alpha, async () => {
      const data = await home();
      assert.equal(data.period_days, 30);
      assert.equal(data.me.gpa, 3.6);
      assert.equal(data.me.graded_credits, 5);
      assert.equal(data.me.ranking_enabled, false);
      assert.equal(data.me.growth, null);
      assert.equal(data.me.baseline_gpa, null);
      assert.ok(data.me.history_started_at);
      assert.deepEqual(data.rankings, { gpa: [], growth: [] });
    });
    await asUser(users.beta, async () => {
      const data = await home();
      assert.equal(data.me.gpa, null);
      assert.equal(data.me.graded_credits, 0);
      assert.equal(data.me.perfect_gpa, false);
      assert.equal(data.me.history_started_at, null);
    });
  });

  test("actual credits, FX, F and incomplete scores determine GPA, while forecasts do not", async () => {
    await asUser(users.alpha, async () => {
      const { rows } = await db.query("select id, subject_id from public.student_subjects");
      const math = rows.find((row) => row.subject_id === "ranking-three").id;
      const pending = rows.find((row) => row.subject_id === "ranking-five").id;
      await db.query("insert into public.grade_forecasts(student_subject_id, grade) values ($1, 'F'), ($2, 'A')", [math, pending]);
      assert.equal((await home()).me.gpa, 3.6);
      await score(math, 25);
      assert.equal((await home()).me.gpa, 1.5);
      await score(math, 0);
      assert.equal((await home()).me.gpa, 1.2);
      await db.query("update public.assessments set exam = null where student_subject_id = $1", [math]);
      const data = await home();
      assert.equal(data.me.gpa, 3);
      assert.equal(data.me.graded_credits, 2);
    });
    await asUser(users.beta, async () => {
      const id = await addSubject("ranking-three");
      await db.query("insert into public.grade_forecasts(student_subject_id, grade) values ($1, 'A')", [id]);
      const data = await optIn();
      assert.equal(data.me.gpa, null);
      assert.equal(data.me.perfect_gpa, false);
      assert.equal(data.rankings.gpa.length, 0);
    });
  });

  test("consent is own, reversible and idempotent; leaderboard fields stay aggregated", async () => {
    await asUser(users.alpha, async () => {
      const first = await optIn();
      const repeated = await optIn();
      assert.deepEqual(first, repeated);
      assert.equal(first.me.ranking_enabled, true);
      const [row] = first.rankings.gpa;
      assert.deepEqual(Object.keys(row).sort(), ["rank", "user_id", "display_name", "group_name", "university_name", "gpa", "graded_credits", "perfect_gpa", "growth", "baseline_gpa"].sort());
      assert.equal(row.user_id, users.alpha);
      assert.equal(row.display_name, "Example Student");
      assert.equal(row.group_name, "RG-1");
      assert.equal(row.university_name, "Ranking University");
      assert.equal(row.rank, 1);
      assert.equal(row.gpa, 3.6);
      assert.equal(row.graded_credits, 5);
      assert.ok(!JSON.stringify(first).includes("@"));
      assert.ok(!JSON.stringify(first).includes("Three credits"));
    });
    await asUser(users.beta, async () => {
      const data = await home();
      assert.equal(data.me.user_id, users.beta);
      assert.equal(data.me.ranking_enabled, false);
      assert.equal(data.rankings.gpa[0].user_id, users.alpha);
      assert.equal((await db.query("select * from public.profiles where id = $1", [users.alpha])).rows.length, 0);
      assert.equal((await db.query("select * from public.student_results where student_id = $1", [users.alpha])).rows.length, 0);
    });
    await asUser(users.alpha, async () => {
      const data = await optIn(false);
      assert.deepEqual(data.rankings, { gpa: [], growth: [] });
      assert.equal(data.me.ranking_enabled, false);
      await denied("select public.gamification_set_ranking(null)", [], ["22004"]);
    });
    assert.equal((await db.query("select count(*)::integer as n from public.gamification_ranking_preferences")).rows[0].n, 1);
  });

  test("RLS hides other history and no direct writes or anonymous RPCs are granted", async () => {
    await asUser(users.alpha, () => optIn());
    await asUser(users.beta, async () => {
      assert.equal((await db.query("select * from public.gamification_gpa_snapshots")).rows.length, 0);
      assert.equal((await db.query("select * from public.gamification_ranking_preferences")).rows.length, 0);
      await denied("update public.gamification_ranking_preferences set ranking_enabled = false where user_id = $1", [users.alpha]);
      await denied("insert into public.gamification_ranking_preferences(user_id) values ($1)", [users.beta]);
      await denied("insert into public.gamification_gpa_snapshots(user_id, gpa, graded_credits) values ($1, 4, 1)", [users.beta]);
      await denied("update public.gamification_gpa_snapshots set gpa = 4 where user_id = $1", [users.alpha]);
      await denied("delete from public.gamification_gpa_snapshots where user_id = $1", [users.alpha]);
      await denied("select private.capture_gpa_snapshot($1)", [users.alpha]);
    });
    await asUser(null, async () => {
      await denied("select public.gamification_home()");
      await denied("select public.gamification_set_ranking(true)");
      await denied("select * from public.gamification_gpa_snapshots");
    }, "anon");
    await asUser(null, () => denied("select public.gamification_home()"));
    const { rows } = await db.query(`select proname, prosecdef from pg_proc
      where oid in ('public.gamification_home()'::regprocedure, 'public.gamification_set_ranking(boolean)'::regprocedure)`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.prosecdef === false));
  });

  test("GPA 4 badge requires exact factual points, not a rounded display of 4.00", async () => {
    await asUser(users.rounded, async () => {
      for (const subject of ["ranking-thirty-a", "ranking-thirty-b", "ranking-thirty-c"]) {
        await score(await addSubject(subject), 95);
      }
      const last = await addSubject("ranking-one");
      await score(last, 90);
      const almost = await optIn();
      assert.equal(almost.me.gpa.toFixed(2), "4.00");
      assert.ok(almost.me.gpa < 4);
      assert.equal(almost.me.perfect_gpa, false);
      assert.equal(almost.rankings.gpa[0].perfect_gpa, false);
      await score(last, 95);
      assert.equal((await home()).me.perfect_gpa, true);
      await score(last, 0);
      assert.equal((await home()).me.perfect_gpa, false);
    });
  });

  test("batch assessments produce one observation and single measurements have unknown growth", async () => {
    await asUser(users.beta, async () => {
      const first = await addSubject("ranking-three");
      const second = await addSubject("ranking-two");
      await db.query(`insert into public.assessments(student_subject_id, rk1, rk2, exam)
        values ($1, 95, 95, 95), ($2, 80, 80, 80)`, [first, second]);
      const records = await snapshots(users.beta);
      assert.equal(records.length, 1);
      assert.equal(Number(records[0].gpa), 3.6);
      const data = await optIn();
      assert.equal(data.me.growth, null);
      assert.equal(data.me.baseline_gpa, null);
      assert.equal(data.rankings.growth.length, 0);
    });
    await history(users.beta, [[40, 3.6]]);
    await asUser(users.beta, async () => {
      assert.equal((await home()).me.growth, null);
    });
  });

  test("assessment insert/update/delete and subject deletion capture factual credits and null results", async () => {
    let first;
    let second;
    await asUser(users.beta, async () => {
      first = await addSubject("ranking-three");
      second = await addSubject("ranking-two");
      await score(first, 95);
      await score(second, 80);
      await score(first, 0);
      const records = await snapshots(users.beta);
      assert.equal(records.length, 3);
      assert.equal(Number(records.at(-1).gpa), 1.2);
      assert.equal(Number(records.at(-1).graded_credits), 5);
    });
    await db.query("delete from public.assessments where student_subject_id = $1", [first]);
    assert.equal(Number((await snapshots(users.beta)).at(-1).gpa), 3);
    await db.query("delete from public.student_subjects where id = $1", [second]);
    const last = (await snapshots(users.beta)).at(-1);
    assert.equal(last.gpa, null);
    assert.equal(Number(last.graded_credits), 0);
    await asUser(users.beta, async () => {
      const data = await home();
      assert.equal(data.me.gpa, null);
      assert.equal(data.me.growth, null);
      assert.equal(data.me.perfect_gpa, false);
    });
  });

  test("catalog credit changes preserve saved GPA and later selections take the new credits", async () => {
    await db.exec("update public.subjects set credits = 30 where id = 'ranking-three'");
    await asUser(users.alpha, async () => {
      const data = await home();
      assert.equal(data.me.gpa, 3.6);
      assert.equal(data.me.graded_credits, 5);
      await denied("update public.student_subjects set credits = 30");
    });
    await asUser(users.beta, async () => {
      await score(await addSubject("ranking-three"), 95);
      const data = await home();
      assert.equal(data.me.gpa, 4);
      assert.equal(data.me.graded_credits, 30);
    });
  });

  test("30-day growth uses the latest valid observation at or before the cutoff", async () => {
    await history(users.alpha, [[60, 1], [31, 2], [29, 2.5], [1, 3.6]]);
    await asUser(users.alpha, async () => {
      const data = await optIn();
      assert.equal(data.me.baseline_gpa, 2);
      assert.equal(data.me.growth, 1.6);
      assert.equal(data.rankings.growth[0].growth, 1.6);
    });
  });

  test("new history uses its earliest valid observation and excludes zero or negative growth", async () => {
    await history(users.alpha, [[25, null], [20, 2], [1, 3.6]]);
    await asUser(users.alpha, () => optIn());
    await asUser(users.beta, async () => {
      await score(await addSubject("ranking-three"), 80);
      await optIn();
    });
    await history(users.beta, [[10, 4, 3], [1, 3, 3]]);
    await asUser(users.gamma, async () => {
      await score(await addSubject("ranking-three"), 95);
      await optIn();
    });
    await history(users.gamma, [[10, 4, 3], [1, 4, 3]]);
    await asUser(users.alpha, async () => {
      const data = await home();
      assert.equal(data.me.baseline_gpa, 2);
      assert.equal(data.me.growth, 1.6);
      assert.deepEqual(data.rankings.growth.map((row) => row.user_id), [users.alpha]);
      assert.deepEqual(data.rankings.gpa.map((row) => row.user_id), [users.gamma, users.alpha, users.beta]);
    });
    await asUser(users.beta, async () => { assert.equal((await home()).me.growth, -1); });
    await asUser(users.gamma, async () => { assert.equal((await home()).me.growth, 0); });
    await asUser(users.alpha, async () => { assert.equal((await optIn(false)).rankings.growth.length, 0); });
  });
});
