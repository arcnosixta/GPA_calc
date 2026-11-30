import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const users = [
  "60000000-0000-4000-8000-000000000001",
  "60000000-0000-4000-8000-000000000002",
  "60000000-0000-4000-8000-000000000003",
];
let db;

async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint as_quiz_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint as_quiz_user");
    throw error;
  } finally {
    await db.exec("release savepoint as_quiz_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', true)");
  }
}

async function rpc(user, name, parameters = []) {
  const args = parameters.map((_, index) => `$${index + 1}`).join(", ");
  return asUser(user, async () => (await db.query(`select public.${name}(${args}) as state`, parameters)).rows[0].state);
}

function denied(action, code = "42501") {
  return assert.rejects(action, (error) => error.code === code);
}

async function startMatch() {
  const waiting = await rpc(users[0], "quiz_join");
  const active = await rpc(users[1], "quiz_join");
  assert.equal(active.match.id, waiting.match.id);
  assert.equal(active.match.status, "active");
  return active.match;
}

async function openRound(matchId) {
  await db.query(`update private.quiz_matches set round_starts_at = clock_timestamp() - interval '1 second',
    round_ends_at = clock_timestamp() + interval '20 seconds' where id = $1`, [matchId]);
}

async function correctChoice(matchId, round) {
  return (await db.query("select correct_choice from private.quiz_match_questions where match_id = $1 and round_number = $2", [matchId, round])).rows[0].correct_choice;
}

async function answerCorrect(user, matchId, round) {
  await openRound(matchId);
  return rpc(user, "quiz_answer", [matchId, round, await correctChoice(matchId, round)]);
}

function assertState(state) {
  assert.deepEqual(Object.keys(state).sort(), ["server_now", "online_count", "wallet", "match"].sort());
  assert.ok(Number.isFinite(Date.parse(state.server_now)));
  assert.equal(typeof state.online_count, "number");
  assert.equal(typeof state.wallet.coins, "number");
  assert.equal(typeof state.wallet.xp, "number");
  if (state.match) {
    assert.equal(state.match.rounds_total, 10);
    assert.equal(typeof state.match.my_answered, "boolean");
    if (state.match.question) {
      assert.deepEqual(Object.keys(state.match.question).sort(), ["options", "prompt"]);
      assert.equal(state.match.question.options.length, 4);
      assert.ok(state.match.question.options.every((option) => typeof option === "string"));
    }
    assert.equal(JSON.stringify(state).includes("correct_choice"), false);
    assert.equal(JSON.stringify(state).includes("@example.com"), false);
  }
}

describe("online quiz PostgreSQL RPC and private accounting", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      grant usage on schema auth to anon, authenticated, service_role;
      grant execute on function auth.uid() to anon, authenticated, service_role;
    `);
    const directory = new URL("../../supabase/migrations/", import.meta.url);
    for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(name, directory), "utf8"));
    }
    for (const [index, id] of users.entries()) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, `quiz-${index}@example.com`]);
      await db.query("update public.profiles set first_name = $1, last_name = 'Participant' where id = $2", [`Player ${index + 1}`, id]);
    }
    await db.query("update public.user_roles set role = 'admin' where user_id = $1", [users[2]]);
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("all four authenticated RPCs return the agreed state and wrappers run as invokers", async () => {
    assertState(await rpc(users[0], "quiz_state"));
    assertState(await rpc(users[0], "quiz_join"));
    const joined = await rpc(users[1], "quiz_join");
    assertState(joined);
    assertState(await rpc(users[0], "quiz_answer", [joined.match.id, 1, 0]));
    assertState(await rpc(users[0], "quiz_leave"));
    const functions = (await db.query(`select proname, prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and proname in ('quiz_state','quiz_join','quiz_leave','quiz_answer')`)).rows;
    assert.equal(functions.length, 4);
    assert.ok(functions.every((row) => row.prosecdef === false));
  });

  test("anonymous callers and authenticated roles without a user cannot play", async () => {
    for (const name of ["quiz_state", "quiz_join", "quiz_leave"]) {
      await denied(() => asUser(null, () => db.query(`select public.${name}()`), "anon"));
      await denied(() => rpc(null, name));
    }
    await denied(() => asUser(null, () => db.query("select public.quiz_answer($1,1,0)", [users[0]]), "anon"));
  });

  test("same-user retries resume one queue slot and cannot match the player to themself", async () => {
    const first = await rpc(users[0], "quiz_join");
    const retry = await rpc(users[0], "quiz_join");
    assert.equal(first.match.status, "waiting");
    assert.equal(retry.match.id, first.match.id);
    assert.equal(retry.match.player2, null);
    assert.equal(Number((await db.query("select count(*) from private.quiz_memberships where user_id = $1", [users[0]])).rows[0].count), 1);
    const opponent = await rpc(users[1], "quiz_join");
    assert.equal(opponent.match.id, first.match.id);
    const activeRetry = await rpc(users[0], "quiz_join");
    assert.equal(activeRetry.match.id, first.match.id);
    assert.equal(activeRetry.match.status, "active");
    assert.notEqual(activeRetry.match.player1.id, activeRetry.match.player2.id);
    assert.equal(Number((await db.query("select count(*) from private.quiz_matches")).rows[0].count), 1);
  });

  test("match contains ten distinct random questions and correct choices follow shuffled options", async () => {
    const match = await startMatch();
    assert.equal(match.question.options.length, 4);
    const { rows } = await db.query(`select d.*, b.options as original_options, b.correct_choice as original_choice
      from private.quiz_match_questions d join private.quiz_questions b on b.id = d.question_id where match_id = $1 order by round_number`, [match.id]);
    assert.equal(rows.length, 10);
    assert.equal(new Set(rows.map((row) => row.question_id)).size, 10);
    assert.ok(Number((await db.query("select count(*) from private.quiz_questions")).rows[0].count) >= 20);
    for (const row of rows) {
      assert.equal(row.options[row.correct_choice], row.original_options[row.original_choice]);
      assert.deepEqual([...row.options].sort(), [...row.original_options].sort());
    }
    assert.deepEqual(match.question, { prompt: rows[0].prompt, options: rows[0].options });
  });

  test("question bank, deck, answers, ledger and wallets are inaccessible even to an admin client", async () => {
    await startMatch();
    for (const user of [users[0], users[2]]) {
      for (const table of ["quiz_questions", "quiz_matches", "quiz_presence", "quiz_match_questions", "quiz_answers", "quiz_wallets", "quiz_rewards", "quiz_memberships"]) {
        await denied(() => asUser(user, () => db.query(`select * from private.${table}`)));
      }
      await denied(() => asUser(user, () => db.query("insert into private.quiz_wallets(user_id,coins,xp) values ($1,999,999)", [user])));
      await denied(() => asUser(user, () => db.query("select private.quiz_payload($1)", [users[0]])));
      await denied(() => asUser(user, () => db.query("select private.quiz_finish($1)", [users[0]])));
    }
  });

  test("outsiders cannot inspect or answer a match and invalid answer indexes are rejected", async () => {
    const match = await startMatch();
    assert.equal((await rpc(users[2], "quiz_state")).match, null);
    await denied(() => rpc(users[2], "quiz_answer", [match.id, 1, 0]));
    await denied(() => rpc(users[0], "quiz_answer", [match.id, 1, -1]), "22023");
    await denied(() => rpc(users[0], "quiz_answer", [match.id, 1, 4]), "22023");
    await denied(() => rpc(users[0], "quiz_answer", [match.id, 0, 0]), "22023");
    assert.equal(Number((await db.query("select count(*) from private.quiz_answers")).rows[0].count), 0);
  });

  test("three-second preparation rejects early answers without consuming an attempt", async () => {
    const match = await startMatch();
    assert.ok(Date.parse(match.round_starts_at) > Date.now());
    assert.equal(Date.parse(match.round_ends_at) - Date.parse(match.round_starts_at), 20_000);
    const early = await rpc(users[0], "quiz_answer", [match.id, 1, await correctChoice(match.id, 1)]);
    assert.equal(early.match.round_number, 1);
    assert.equal(early.match.my_answered, false);
    const correct = await answerCorrect(users[0], match.id, 1);
    assert.equal(correct.match.player1.score, 1);
    assert.equal(correct.match.round_number, 2);
    assert.ok(Date.parse(correct.match.round_starts_at) > Date.now());
  });

  test("one wrong attempt cannot be corrected and two wrong attempts advance without a point", async () => {
    const match = await startMatch();
    await openRound(match.id);
    const correct = await correctChoice(match.id, 1);
    const wrong = (correct + 1) % 4;
    const first = await rpc(users[0], "quiz_answer", [match.id, 1, wrong]);
    assert.equal(first.match.my_answered, true);
    assert.equal(first.match.round_number, 1);
    const retry = await rpc(users[0], "quiz_answer", [match.id, 1, correct]);
    assert.equal(retry.match.player1.score, 0);
    assert.equal(retry.match.round_number, 1);
    const second = await rpc(users[1], "quiz_answer", [match.id, 1, wrong]);
    assert.equal(second.match.round_number, 2);
    assert.equal(second.match.player1.score + second.match.player2.score, 0);
    assert.equal(Number((await db.query("select count(*) from private.quiz_answers where match_id = $1 and round_number = 1", [match.id])).rows[0].count), 2);
  });

  test("first correct transaction scores exactly once and a late opponent response cannot score the next round", async () => {
    const match = await startMatch();
    const correct = await correctChoice(match.id, 1);
    const first = await answerCorrect(users[0], match.id, 1);
    const late = await rpc(users[1], "quiz_answer", [match.id, 1, correct]);
    const replay = await rpc(users[0], "quiz_answer", [match.id, 1, correct]);
    for (const state of [first, late, replay]) {
      assert.equal(state.match.round_number, 2);
      assert.equal(state.match.player1.score, 1);
      assert.equal(state.match.player2.score, 0);
    }
    assert.equal(Number((await db.query("select count(*) from private.quiz_answers where match_id = $1", [match.id])).rows[0].count), 1);
  });

  test("expired rounds advance once per state request and a late answer earns no point", async () => {
    const match = await startMatch();
    await db.query("update private.quiz_matches set round_starts_at = clock_timestamp() - interval '1 hour', round_ends_at = clock_timestamp() - interval '59 minutes' where id = $1", [match.id]);
    const late = await rpc(users[0], "quiz_answer", [match.id, 1, await correctChoice(match.id, 1)]);
    assert.equal(late.match.round_number, 2);
    assert.equal(late.match.player1.score, 0);
    assert.ok(Date.parse(late.match.round_starts_at) > Date.now());
    assert.equal((await rpc(users[1], "quiz_state")).match.round_number, 2);
    assert.equal(Number((await db.query("select count(*) from private.quiz_answers")).rows[0].count), 0);
  });

  test("ten rounds award winner and loser atomically once, including replayed final answers", async () => {
    const match = await startMatch();
    let final;
    for (let round = 1; round <= 10; round++) final = await answerCorrect(users[0], match.id, round);
    assert.equal(final.match.status, "finished");
    assert.equal(final.match.player1.score, 10);
    assert.equal(final.match.winner_id, users[0]);
    assert.equal(final.match.question, null);
    assert.deepEqual(final.wallet, { coins: 30, xp: 50 });
    assert.deepEqual(final.match.reward, { coins: 30, xp: 50 });
    const loser = await rpc(users[1], "quiz_state");
    assert.deepEqual(loser.wallet, { coins: 10, xp: 20 });
    assert.deepEqual(loser.match.reward, { coins: 10, xp: 20 });
    for (let attempt = 0; attempt < 3; attempt++) {
      const repeat = await rpc(users[0], "quiz_answer", [match.id, 10, 0]);
      assert.deepEqual(repeat.wallet, { coins: 30, xp: 50 });
      await db.query("select private.quiz_finish($1)", [match.id]);
    }
    assert.equal(Number((await db.query("select count(*) from private.quiz_rewards where match_id = $1", [match.id])).rows[0].count), 2);
    assert.equal(Number((await db.query("select count(*) from private.quiz_memberships")).rows[0].count), 0);
  });

  test("a tied match awards both players 20 coins and 30 XP and balances survive a new match", async () => {
    const match = await startMatch();
    for (let round = 1; round <= 10; round++) await answerCorrect(users[round % 2], match.id, round);
    for (const user of users.slice(0, 2)) {
      const state = await rpc(user, "quiz_state");
      assert.equal(state.match.winner_id, null);
      assert.deepEqual(state.wallet, { coins: 20, xp: 30 });
      assert.deepEqual(state.match.reward, { coins: 20, xp: 30 });
    }
    const waiting = await rpc(users[0], "quiz_join");
    assert.equal(waiting.match.status, "waiting");
    assert.notEqual(waiting.match.id, match.id);
    assert.deepEqual(waiting.wallet, { coins: 20, xp: 30 });
    const stale = await rpc(users[0], "quiz_answer", [match.id, 10, 0]);
    assert.equal(stale.match.id, waiting.match.id);
    assert.deepEqual(stale.wallet, { coins: 20, xp: 30 });
  });

  test("waiting cancellation can be repeated and a new join starts a fresh queue entry", async () => {
    const waiting = await rpc(users[0], "quiz_join");
    const leave = await rpc(users[0], "quiz_leave");
    assert.equal(leave.match.status, "abandoned");
    assert.equal(leave.match.reward, null);
    assert.deepEqual((await rpc(users[0], "quiz_leave")).wallet, { coins: 0, xp: 0 });
    const retry = await rpc(users[0], "quiz_join");
    assert.equal(retry.match.status, "waiting");
    assert.notEqual(retry.match.id, waiting.match.id);
  });

  test("active cancellation abandons both players and never finalizes an expired last round", async () => {
    const match = await startMatch();
    await db.query("update private.quiz_matches set round_number = 10, score1 = 8, round_starts_at = clock_timestamp() - interval '30 seconds', round_ends_at = clock_timestamp() - interval '10 seconds' where id = $1", [match.id]);
    const leave = await rpc(users[0], "quiz_leave");
    assert.equal(leave.match.status, "abandoned");
    const opponent = await rpc(users[1], "quiz_state");
    assert.equal(opponent.match.status, "abandoned");
    assert.deepEqual(opponent.wallet, { coins: 0, xp: 0 });
    assert.equal(Number((await db.query("select count(*) from private.quiz_rewards")).rows[0].count), 0);
  });

  test("expired waiting players leave the online count and cannot be matched until they return", async () => {
    const waiting = await rpc(users[0], "quiz_join");
    await db.query("update private.quiz_presence set last_seen = clock_timestamp() - interval '36 seconds' where user_id = $1", [users[0]]);
    const fresh = await rpc(users[1], "quiz_join");
    assert.equal(fresh.match.status, "waiting");
    assert.notEqual(fresh.match.id, waiting.match.id);
    assert.equal(fresh.online_count, 1);
    assert.equal((await rpc(users[0], "quiz_state")).match.status, "abandoned");
    const rematch = await rpc(users[0], "quiz_join");
    assert.equal(rematch.match.id, fresh.match.id);
    assert.equal(rematch.match.status, "active");
  });

  test("a disconnected opponent or returning disconnected caller abandons an active match without rewards", async () => {
    const match = await startMatch();
    await db.query("update private.quiz_presence set last_seen = clock_timestamp() - interval '56 seconds' where user_id = $1", [users[1]]);
    const returning = await rpc(users[1], "quiz_state");
    assert.equal(returning.match.status, "abandoned");
    assert.equal(returning.match.id, match.id);
    assert.deepEqual(returning.wallet, { coins: 0, xp: 0 });
    assert.equal(Number((await db.query("select count(*) from private.quiz_rewards")).rows[0].count), 0);
    const retry = await rpc(users[0], "quiz_join");
    assert.equal(retry.match.status, "waiting");
    const second = await rpc(users[1], "quiz_join");
    await db.query("update private.quiz_presence set last_seen = clock_timestamp() - interval '56 seconds' where user_id = $1", [users[1]]);
    assert.equal((await rpc(users[0], "quiz_state")).match.status, "abandoned");
    assert.notEqual(second.match.id, match.id);
  });

  test("server heartbeat is refreshed by polling and online totals expire idle visitors", async () => {
    assert.equal((await rpc(users[0], "quiz_state")).online_count, 1);
    assert.equal((await rpc(users[1], "quiz_state")).online_count, 2);
    await db.query("update private.quiz_presence set last_seen = clock_timestamp() - interval '36 seconds' where user_id = $1", [users[0]]);
    assert.equal((await rpc(users[1], "quiz_state")).online_count, 1);
    assert.equal((await rpc(users[0], "quiz_state")).online_count, 2);
    const presence = (await db.query("select last_seen from private.quiz_presence where user_id = $1", [users[0]])).rows[0];
    assert.ok(Date.now() - Date.parse(presence.last_seen) < 2000);
  });
});
