// Real independent PostgreSQL sessions. PGlite tests do not prove lock races.
// Run only against a disposable localhost cluster (never the shared Supabase DB):
// SHOP_PG_URL=postgresql://postgres@127.0.0.1:55432/postgres
// SHOP_PG_CLIENT=<absolute path to a temporary pg package> node --test this-file
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { addUsers, applyFixture, counts, fund, pendingFinalRound, users, wallet } from "./shop-fixture.mjs";

const enabled = Boolean(process.env.SHOP_PG_URL && process.env.SHOP_PG_CLIENT);
const databaseName = `shop_qa_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
let Client;
let owner;
let maintenance;
let databaseUrl;
const clients = [];

async function connect(name) {
  const client = new Client({ connectionString: databaseUrl.toString(), application_name: name });
  await client.connect();
  await client.query("set statement_timeout='10s'; set lock_timeout='8s'");
  clients.push(client);
  return client;
}

async function beginUser(name, user = users[0]) {
  const client = await connect(name);
  await client.query("begin");
  await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
  await client.query("set local role authenticated");
  return client;
}

const purchase = async (client, item = "frame-mono", key = randomUUID(), price = 30) =>
  (await client.query("select public.shop_purchase($1,$2,$3) as result", [item, key, price])).rows[0].result;

async function saveGradebook(client, subjectId, mark = 100) {
  const weeks = Array.from({ length: 14 }, (_, week) => ({
    week_number: week + 1, lecture: mark, practice: mark, srsp: mark,
  }));
  return (await client.query("select public.weekly_gradebook_save($1,$2,$3,$3,$3) as gradebook",
    [subjectId, JSON.stringify(weeks), mark])).rows[0].gradebook;
}

// Assert genuine overlap: second backend must be waiting on a database lock.
async function waitForLock(client) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const row = (await owner.query("select state,wait_event_type from pg_stat_activity where pid=$1", [client.processID])).rows[0];
    if (row?.state === "active" && row.wait_event_type === "Lock") return;
    await delay(20);
  }
  assert.fail("Concurrent backend never waited on a PostgreSQL lock");
}

describe("coin shop real PostgreSQL transaction races", { skip: !enabled, concurrency: false }, () => {
  before(async () => {
    const url = new URL(process.env.SHOP_PG_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Race tests only accept a disposable local server");
    assert.match(databaseName, /^shop_qa_\d+_[a-f0-9]+$/);
    const require = createRequire(import.meta.url);
    ({ Client } = require(process.env.SHOP_PG_CLIENT));
    maintenance = new Client({ connectionString: url.toString() });
    await maintenance.connect();
    await maintenance.query(`create database ${databaseName}`);
    databaseUrl = new URL(url);
    databaseUrl.pathname = `/${databaseName}`;
    owner = await connect("shop-qa-owner");
    // Roles belong to the disposable cluster; schemas/data belong to the new DB.
    const adapter = { query: (sql, params) => owner.query(sql.replaceAll(/create role (anon|authenticated|service_role) ([^;]+);/g,
      (_statement, name, attributes) => `do $$ begin create role ${name} ${attributes}; exception when duplicate_object then null; end $$;`), params) };
    await applyFixture(adapter);
  });
  beforeEach(async () => {
    for (const id of users) await owner.query("delete from auth.users where id=$1", [id]);
    await addUsers(owner);
    await owner.query("update public.cosmetic_items set is_active=true,price_coins=30 where id='frame-mono'");
  });
  afterEach(async () => {
    for (const client of clients.filter((client) => client !== owner)) {
      await client.query("rollback").catch(() => {});
      await client.end();
      clients.splice(clients.indexOf(client), 1);
    }
  });
  after(async () => {
    for (const client of clients) await client.end().catch(() => {});
    if (maintenance) {
      await maintenance.query(`drop database if exists ${databaseName}`);
      await maintenance.end();
    }
  });

  test("simultaneous identical requests create one receipt and one debit", async () => {
    await fund(owner, users[0], 100, 75);
    const key = randomUUID();
    const first = await beginUser("shop-identical-first");
    const second = await beginUser("shop-identical-second");
    const original = await purchase(first, "frame-mono", key);
    const pending = purchase(second, "frame-mono", key);
    await waitForLock(second);
    await first.query("commit");
    const replay = await pending;
    await second.query("commit");
    assert.equal(original.status, "purchased");
    assert.equal(replay.status, "replayed");
    assert.deepEqual(replay.receipt, original.receipt);
    assert.deepEqual(await wallet(owner), { coins: 70, xp: 75 });
    assert.deepEqual(await counts(owner), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
  });

  test("different simultaneous keys for the same item record already_owned without a second debit", async () => {
    await fund(owner, users[0], 100, 75);
    const first = await beginUser("shop-owned-first");
    const second = await beginUser("shop-owned-second");
    const original = await purchase(first);
    const key = randomUUID();
    const pending = purchase(second, "frame-mono", key);
    await waitForLock(second);
    await first.query("commit");
    const owned = await pending;
    await second.query("commit");
    assert.equal(owned.status, "already_owned");
    assert.deepEqual(owned.receipt, original.receipt);
    assert.deepEqual(await wallet(owner), { coins: 70, xp: 75 });
    assert.deepEqual(await counts(owner), { user_inventory: 1, shop_purchases: 1, shop_requests: 2 });
    const retry = await beginUser("shop-owned-retry");
    assert.equal((await purchase(retry, "frame-mono", key)).status, "replayed");
  });

  test("two distinct items cannot spend more than their common balance", async () => {
    await fund(owner, users[0], 60, 75);
    const first = await beginUser("shop-budget-first");
    const second = await beginUser("shop-budget-second");
    await purchase(first, "frame-silver", randomUUID(), 60);
    const pending = purchase(second, "board-notebook", randomUUID(), 60).then(
      (result) => ({ result }), (error) => ({ error }));
    await waitForLock(second);
    await first.query("commit");
    const rejected = await pending;
    assert.equal(rejected.error?.message, "SHOP_INSUFFICIENT_COINS");
    await second.query("rollback");
    assert.deepEqual(await wallet(owner), { coins: 0, xp: 75 });
    assert.deepEqual(await counts(owner), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
  });

  test("concurrent reuse of a key with another product or price is rejected", async () => {
    await fund(owner, users[0], 200, 75);
    for (const [otherItem, otherPrice] of [["frame-silver", 60], ["frame-mono", 31]]) {
      const key = randomUUID();
      const first = await beginUser("shop-conflict-first");
      const second = await beginUser("shop-conflict-second");
      await purchase(first, "frame-mono", key);
      const pending = purchase(second, otherItem, key, otherPrice).then(
        (result) => ({ result }), (error) => ({ error }));
      await waitForLock(second);
      await first.query("commit");
      assert.equal((await pending).error?.message, "SHOP_REQUEST_CONFLICT");
      await second.query("rollback");
    }
    assert.deepEqual(await wallet(owner), { coins: 170, xp: 75 });
    assert.deepEqual(await counts(owner), { user_inventory: 1, shop_purchases: 1, shop_requests: 2 });
  });

  test("an unfinished first wallet insert cannot leak starting money to a simultaneous purchase", async () => {
    const first = await connect("shop-wallet-insert");
    await first.query("begin");
    await first.query("insert into private.quiz_wallets(user_id) values ($1)", [users[0]]);
    const second = await beginUser("shop-wallet-purchase");
    const pending = purchase(second).then((result) => ({ result }), (error) => ({ error }));
    await waitForLock(second);
    await first.query("rollback");
    assert.equal((await pending).error?.message, "SHOP_INSUFFICIENT_COINS");
    await second.query("rollback");
    assert.equal(await wallet(owner), null);
    assert.deepEqual(await counts(owner), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
  });

  test("game finish waits for purchase and its 30 coin / 50 XP award is preserved exactly once", async () => {
    await fund(owner, users[0], 30, 75);
    const match = await pendingFinalRound(owner);
    const first = await beginUser("shop-before-game");
    const second = await connect("shop-game-finish");
    await second.query("begin");
    await purchase(first);
    const pending = second.query("select private.quiz_finish($1)", [match]);
    await waitForLock(second);
    await first.query("commit");
    await pending;
    await second.query("commit");
    await owner.query("select private.quiz_finish($1)", [match]);
    assert.deepEqual(await wallet(owner), { coins: 30, xp: 125 });
    assert.equal(Number((await owner.query("select count(*) from private.quiz_rewards where match_id=$1", [match])).rows[0].count), 2);
  });

  test("purchase waits for game finish and sees the newly earned coin without losing XP", async () => {
    await fund(owner, users[0], 0, 75);
    const match = await pendingFinalRound(owner);
    const first = await connect("shop-game-first");
    await first.query("begin");
    await first.query("select private.quiz_finish($1)", [match]);
    const second = await beginUser("shop-after-game");
    const pending = purchase(second);
    await waitForLock(second);
    await first.query("commit");
    assert.equal((await pending).status, "purchased");
    await second.query("commit");
    assert.deepEqual(await wallet(owner), { coins: 0, xp: 125 });
  });

  for (const firstAction of ["purchase", "grades"]) {
    test(`real purchase and weekly GPA award preserve the wallet when ${firstAction} locks it first`, async () => {
      const match = await pendingFinalRound(owner);
      await owner.query("select private.quiz_finish($1)", [match]);
      assert.deepEqual(await wallet(owner), { coins: 30, xp: 50 });
      const setup = await beginUser("shop-gpa-subject");
      const subject = (await setup.query(`
        insert into public.student_subjects (subject_id, academic_year, semester)
        values ('math','2026-2027',3) returning id
      `)).rows[0];
      await setup.query("commit");

      const shopper = await beginUser("shop-gpa-purchase");
      const grader = await beginUser("shop-gpa-gradebook");
      const buy = async () => {
        const result = await purchase(shopper);
        assert.equal(result.status, "purchased");
        assert.equal(result.state.wallet.coins, 0);
        assert.equal(result.state.wallet.xp, firstAction === "purchase" ? 50 : 550);
      };
      const grade = async () => {
        const result = await saveGradebook(grader, subject.id);
        assert.equal(result.grade_points, 4);
      };
      const [[firstClient, first], [secondClient, second]] = firstAction === "purchase"
        ? [[shopper, buy], [grader, grade]]
        : [[grader, grade], [shopper, buy]];
      await first();
      const pending = second();
      await waitForLock(secondClient);
      await firstClient.query("commit");
      await pending;
      await secondClient.query("commit");

      const retry = await beginUser("shop-gpa-gradebook-retry");
      await saveGradebook(retry, subject.id);
      const { result } = (await retry.query("select public.experience_summary() as result")).rows[0];
      assert.deepEqual(
        [result.total_xp, result.quiz_xp, result.gpa_xp, result.current_gpa],
        [550, 50, 500, 4],
      );
      assert.ok(result.milestones.every((milestone) => milestone.awarded_at));
      await retry.query("commit");
      assert.deepEqual(await wallet(owner), { coins: 0, xp: 550 });
      assert.deepEqual(await counts(owner), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
    });
  }

  test("concurrent grades for two subjects evaluate the combined GPA and award each milestone once", async () => {
    const setup = await beginUser("gpa-subjects");
    const { rows } = await setup.query(`
      insert into public.student_subjects(subject_id, academic_year, semester)
      values ('math','2026-2027',3),('english','2026-2027',3) returning id, subject_id
    `);
    await setup.query("commit");
    const math = rows.find((row) => row.subject_id === "math").id;
    const english = rows.find((row) => row.subject_id === "english").id;

    const first = await beginUser("gpa-math");
    const second = await beginUser("gpa-english");
    await saveGradebook(first, math, 80);
    const pending = saveGradebook(second, english);
    await waitForLock(second);
    await first.query("commit");
    await pending;
    await second.query("commit");

    const retry = await beginUser("gpa-retry");
    await saveGradebook(retry, english);
    const { result } = (await retry.query("select public.experience_summary() as result")).rows[0];
    assert.equal(result.current_gpa, 3.5);
    assert.equal(result.graded_credits, 6);
    assert.deepEqual(result.milestones.filter((item) => item.awarded_at).map((item) => item.milestone_key),
      ["2", "3", "3.5"]);
    await retry.query("commit");
    assert.deepEqual(await wallet(owner), { coins: 0, xp: 300 });
  });

  test("a concurrent price update commits first and requires fresh confirmation without debit", async () => {
    await fund(owner, users[0], 100, 75);
    const first = await connect("shop-price-editor");
    await first.query("begin");
    await first.query("update public.cosmetic_items set price_coins=40 where id='frame-mono'");
    const second = await beginUser("shop-stale-price");
    const pending = purchase(second).then((result) => ({ result }), (error) => ({ error }));
    await waitForLock(second);
    await first.query("commit");
    assert.equal((await pending).error?.message, "SHOP_PRICE_CHANGED");
    await second.query("rollback");
    assert.deepEqual(await wallet(owner), { coins: 100, xp: 75 });
    assert.deepEqual(await counts(owner), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
  });

  test("purchase locks its current price until commit, and replay survives subsequent archive", async () => {
    await fund(owner, users[0], 100, 75);
    const key = randomUUID();
    const first = await beginUser("shop-price-snapshot");
    const bought = await purchase(first, "frame-mono", key);
    const second = await connect("shop-archive-editor");
    await second.query("begin");
    const pending = second.query("update public.cosmetic_items set price_coins=40,is_active=false where id='frame-mono'");
    await waitForLock(second);
    await first.query("commit");
    await pending;
    await second.query("commit");
    const retry = await beginUser("shop-after-archive");
    const replay = await purchase(retry, "frame-mono", key);
    assert.equal(replay.status, "replayed");
    assert.deepEqual(replay.receipt, bought.receipt);
    assert.deepEqual(await wallet(owner), { coins: 70, xp: 75 });
  });
});
