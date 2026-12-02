import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { addUsers, applyFixture, counts, fund, migrationDirectory, pendingFinalRound, shopMigration, users, wallet } from "./shop-fixture.mjs";

let db;
let legacyWallet;
let legacyRewards;
let legacyMatch;

async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint shop_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint shop_user");
    throw error;
  } finally {
    await db.exec("release savepoint shop_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

const home = (user = users[0]) => asUser(user, async () => (await db.query("select public.shop_home() as state")).rows[0].state);
const buy = (item = "frame-mono", price = 30, key = randomUUID(), user = users[0]) => asUser(user,
  async () => (await db.query("select public.shop_purchase($1,$2,$3) as result", [item, key, price])).rows[0].result);
const rejects = (action, message, code = "22023") => assert.rejects(action,
  (error) => error.code === code && (!message || error.message.includes(message)));

async function ownerReject(sql, params = [], code = "23514") {
  await db.exec("savepoint owner_check");
  try { await assert.rejects(() => db.query(sql, params), (error) => error.code === code); }
  finally { await db.exec("rollback to savepoint owner_check; release savepoint owner_check"); }
}

describe("coin shop PostgreSQL transactions, RLS and legacy wallet", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    const adapter = { query: (sql, params) => params ? db.query(sql, params) : db.exec(sql) };
    await applyFixture(adapter, { beforeShop: async () => {
      await addUsers(db);
      legacyMatch = await pendingFinalRound(db);
      await db.query("select private.quiz_finish($1)", [legacyMatch]);
      legacyWallet = await wallet(db);
      legacyRewards = (await db.query("select * from private.quiz_rewards order by user_id")).rows;
    } });
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("migration preserves earned coin, XP and exact legacy reward records", async () => {
    assert.deepEqual(legacyWallet, { coins: 30, xp: 50 });
    assert.deepEqual(await wallet(db), legacyWallet);
    assert.deepEqual((await db.query("select * from private.quiz_rewards order by user_id")).rows, legacyRewards);
    await db.query("select private.quiz_finish($1)", [legacyMatch]);
    assert.deepEqual(await wallet(db), legacyWallet);
    assert.deepEqual(await counts(db), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
  });

  test("seven exact catalog resources and prices; repeat seed preserves edits and purchases", async () => {
    const expected = [
      ["board-aurora", "profile_board", 120, "board_aurora"],
      ["board-graphite", "profile_board", 90, "board_graphite"],
      ["board-notebook", "profile_board", 60, "board_notebook"],
      ["frame-mono", "avatar_frame", 30, "frame_mono"],
      ["frame-ruby", "avatar_frame", 90, "frame_ruby"],
      ["frame-silver", "avatar_frame", 60, "frame_silver"],
      ["permit-gif-avatar", "gif_avatar_permission", 100, "gif_avatar_permission"],
    ];
    assert.deepEqual((await db.query("select id,kind,price_coins,asset_key from public.cosmetic_items order by id")).rows.map(Object.values), expected);
    const purchased = await buy();
    await db.query("update public.cosmetic_items set title='Изменённый товар',price_coins=45,is_active=false where id='frame-mono'");
    const migration = await readFile(new URL(shopMigration, migrationDirectory), "utf8");
    const seed = migration.match(/insert into public\.cosmetic_items[\s\S]*?on conflict\s*\(id\)\s*do nothing\s*;/i)?.[0];
    assert.ok(seed, "Seed must be INSERT ... ON CONFLICT (id) DO NOTHING");
    await db.exec(seed);
    assert.deepEqual((await db.query("select title,price_coins,is_active from public.cosmetic_items where id='frame-mono'")).rows[0], {
      title: "Изменённый товар", price_coins: 45, is_active: false,
    });
    assert.equal((await home()).owned_item_ids[0], purchased.receipt.item_id);
    assert.equal(Number((await db.query("select count(*) from public.cosmetic_items")).rows[0].count), 7);
    assert.deepEqual(await counts(db), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
  });

  test("home is read-only, no starting money or game heartbeat, and has the agreed DTO", async () => {
    const state = await home(users[2]);
    assert.deepEqual(Object.keys(state).sort(), ["items", "owned_item_ids", "wallet"]);
    assert.deepEqual(state.wallet, { coins: 0, xp: 0 });
    assert.equal(await wallet(db, users[2]), null);
    assert.deepEqual(state.owned_item_ids, []);
    assert.equal(state.items.length, 7);
    for (const item of state.items) assert.deepEqual(Object.keys(item).sort(), ["asset_key", "description", "id", "is_active", "kind", "price_coins", "title"]);
    assert.equal(Number((await db.query("select count(*) from private.quiz_presence")).rows[0].count), 0);
  });

  test("purchase debits exact server price, preserves XP, returns a real immutable receipt", async () => {
    await fund(db, users[0], 85, 150);
    const key = randomUUID();
    const result = await buy("frame-silver", 60, key);
    assert.equal(result.status, "purchased");
    assert.deepEqual(result.state.wallet, { coins: 25, xp: 150 });
    assert.deepEqual(await wallet(db), result.state.wallet);
    assert.equal(result.receipt.item_id, "frame-silver");
    assert.equal(result.receipt.price_coins, 60);
    assert.ok(Number.isFinite(Date.parse(result.receipt.purchased_at)));
    const receipt = (await db.query("select * from private.shop_purchases where id=$1", [result.receipt.id])).rows[0];
    assert.equal(receipt.user_id, users[0]);
    assert.equal(receipt.request_id, key);
    assert.deepEqual(result.state.owned_item_ids, ["frame-silver"]);
    assert.deepEqual(await counts(db), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
  });

  test("insufficient balance rolls back receipt, inventory, requests and a missing wallet", async () => {
    await rejects(() => buy("frame-silver", 60), "SHOP_INSUFFICIENT_COINS");
    assert.deepEqual(await wallet(db), legacyWallet);
    assert.deepEqual(await counts(db), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
    await rejects(() => buy("frame-mono", 30, randomUUID(), users[2]), "SHOP_INSUFFICIENT_COINS");
    assert.equal(await wallet(db, users[2]), null);
  });

  test("stale or forged prices do not write; fresh confirmation uses a new key", async () => {
    await fund(db, users[0]);
    const key = randomUUID();
    await db.query("update public.cosmetic_items set price_coins=40 where id='frame-mono'");
    await rejects(() => buy("frame-mono", 30, key), "SHOP_PRICE_CHANGED");
    await rejects(() => buy("frame-mono", 1, randomUUID()), "SHOP_PRICE_CHANGED");
    assert.deepEqual(await counts(db), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
    assert.deepEqual(await wallet(db), { coins: 200, xp: 75 });
    assert.equal((await home()).items.find((item) => item.id === "frame-mono").price_coins, 40);
    assert.equal((await buy("frame-mono", 40, randomUUID())).receipt.price_coins, 40);
  });

  test("same intent replays original receipt even after price change and archive", async () => {
    await fund(db, users[0]);
    const key = randomUUID();
    const original = await buy("frame-mono", 30, key);
    await db.query("update public.cosmetic_items set price_coins=100,is_active=false where id='frame-mono'");
    const replay = await buy("frame-mono", 30, key);
    assert.equal(replay.status, "replayed");
    assert.deepEqual(replay.receipt, original.receipt);
    assert.deepEqual(replay.state.wallet, { coins: 170, xp: 75 });
    assert.equal(replay.state.items.find((item) => item.id === "frame-mono").is_active, false);
    await rejects(() => buy("frame-silver", 60, key), "SHOP_REQUEST_CONFLICT");
    await rejects(() => buy("frame-mono", 100, key), "SHOP_REQUEST_CONFLICT");
    assert.deepEqual(await counts(db), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
  });

  test("already_owned records the new request and cannot be rebound to another item or price", async () => {
    await fund(db, users[0]);
    const original = await buy();
    const duplicateKey = randomUUID();
    const owned = await buy("frame-mono", 30, duplicateKey);
    assert.equal(owned.status, "already_owned");
    assert.deepEqual(owned.receipt, original.receipt);
    assert.deepEqual(owned.state.wallet, original.state.wallet);
    const request = (await db.query("select outcome,purchase_id from private.shop_requests where user_id=$1 and request_id=$2", [users[0], duplicateKey])).rows[0];
    assert.deepEqual(request, { outcome: "already_owned", purchase_id: original.receipt.id });
    assert.equal((await buy("frame-mono", 30, duplicateKey)).status, "replayed");
    await rejects(() => buy("frame-silver", 60, duplicateKey), "SHOP_REQUEST_CONFLICT");
    await rejects(() => buy("frame-mono", 31, duplicateKey), "SHOP_REQUEST_CONFLICT");
    assert.deepEqual(await counts(db), { user_inventory: 1, shop_purchases: 1, shop_requests: 2 });
  });

  test("archive hides unowned items but keeps purchased inventory and server ownership", async () => {
    const original = await buy();
    await db.query("update public.cosmetic_items set is_active=false where id in ('frame-mono','frame-ruby')");
    const state = await home();
    assert.equal(state.items.some((item) => item.id === "frame-mono"), true);
    assert.equal(state.items.some((item) => item.id === "frame-ruby"), false);
    assert.equal((await home(users[1])).items.some((item) => item.id === "frame-mono"), false);
    await rejects(() => buy("frame-ruby", 90), "SHOP_ITEM_UNAVAILABLE");
    assert.equal((await buy("frame-mono", 30)).receipt.id, original.receipt.id);
    assert.equal((await db.query("select private.owns_cosmetic($1,'frame-mono','avatar_frame') as owns", [users[0]])).rows[0].owns, true);
    assert.equal((await db.query("select private.owns_cosmetic($1,'frame-mono','profile_board') as owns", [users[0]])).rows[0].owns, false);
    assert.equal((await db.query("select private.owns_cosmetic($1,'frame-mono','avatar_frame') as owns", [users[1]])).rows[0].owns, false);
  });

  test("all roles pay identically and matching request UUIDs are isolated by account", async () => {
    const key = randomUUID();
    for (const user of [users[0], users[2], users[3]]) {
      await fund(db, user, 100, 20);
      const result = await buy("frame-mono", 30, key, user);
      assert.equal(result.status, "purchased");
      assert.deepEqual(result.state.wallet, { coins: 70, xp: 20 });
      assert.deepEqual(result.state.owned_item_ids, ["frame-mono"]);
    }
    assert.deepEqual((await home(users[1])).owned_item_ids, []);
    assert.deepEqual(await counts(db, users[1]), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
  });

  test("purchase consumes the existing game's coin and new win still awards exactly once", async () => {
    assert.deepEqual((await buy()).state.wallet, { coins: 0, xp: 50 });
    const matchId = await pendingFinalRound(db);
    await db.query("select private.quiz_finish($1)", [matchId]);
    await db.query("select private.quiz_finish($1)", [matchId]);
    assert.deepEqual((await home()).wallet, { coins: 30, xp: 100 });
    assert.equal(Number((await db.query("select count(*) from private.quiz_rewards where match_id=$1", [matchId])).rows[0].count), 2);
  });

  test("anonymous and no-user sessions cannot read shop or purchase", async () => {
    for (const role of ["anon", "authenticated"]) {
      await rejects(() => asUser(null, () => db.query("select public.shop_home()"), role), null, "42501");
      await rejects(() => asUser(null, () => db.query("select public.shop_purchase('frame-mono',$1,30)", [randomUUID()]), role), null, "42501");
    }
    await rejects(() => asUser(null, () => db.query("select * from public.cosmetic_items"), "anon"), null, "42501");
  });

  test("student, moderator and admin clients cannot read private records or write catalog/accounting", async () => {
    await buy();
    for (const user of [users[0], users[2], users[3]]) {
      assert.equal((await asUser(user, () => db.query("select id from public.cosmetic_items where is_active"))).rows.length, 7);
      for (const table of ["quiz_wallets", "quiz_rewards", "user_inventory", "shop_purchases", "shop_requests"]) {
        await rejects(() => asUser(user, () => db.query(`select * from private.${table}`)), null, "42501");
        await rejects(() => asUser(user, () => db.query(`delete from private.${table}`)), null, "42501");
      }
      await rejects(() => asUser(user, () => db.query("update private.quiz_wallets set coins=9999,xp=9999 where user_id=$1", [user])), null, "42501");
      await rejects(() => asUser(user, () => db.query("insert into private.user_inventory(user_id,item_id) values ($1,'frame-silver')", [user])), null, "42501");
      await rejects(() => asUser(user, () => db.query("update public.cosmetic_items set price_coins=1")), null, "42501");
      await rejects(() => asUser(user, () => db.query("delete from public.cosmetic_items")), null, "42501");
      await rejects(() => asUser(user, () => db.query("select private.shop_payload($1)", [users[0]])), null, "42501");
      await rejects(() => asUser(user, () => db.query("select private.owns_cosmetic($1,'frame-mono','avatar_frame')", [users[0]])), null, "42501");
    }
  });

  test("invalid item, key, price and injected RPC owner are rejected without writes", async () => {
    for (const [item, price, key] of [[null, 30, randomUUID()], ["", 30, randomUUID()], ["frame-mono", null, randomUUID()], ["frame-mono", 0, randomUUID()], ["frame-mono", -1, randomUUID()], ["frame-mono", 30, null]]) {
      await rejects(() => buy(item, price, key), "SHOP_INVALID_REQUEST");
    }
    await rejects(() => buy("not-an-item", 30), "SHOP_ITEM_UNAVAILABLE");
    await rejects(() => buy("frame-mono", 30, "not-a-uuid"), null, "22P02");
    await rejects(() => asUser(users[0], () => db.query("select public.shop_purchase('frame-mono',$1,30,$2)", [randomUUID(), users[1]])), null, "42883");
    await rejects(() => asUser(users[0], () => db.query("select private.shop_rpc('grant','frame-mono',$1,30)", [randomUUID()])), "SHOP_INVALID_REQUEST");
    assert.deepEqual(await counts(db), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
  });

  test("schema restricts assets, positive prices, types, matching receipts and FK deletion", async () => {
    await ownerReject("update public.cosmetic_items set asset_key='https://evil.invalid/payload' where id='frame-mono'");
    await ownerReject("update public.cosmetic_items set asset_key='board_aurora' where id='frame-mono'");
    await ownerReject("update public.cosmetic_items set price_coins=0 where id='frame-mono'");
    await ownerReject("update public.cosmetic_items set kind='arbitrary_css' where id='frame-mono'");
    const purchased = await buy();
    await ownerReject("delete from public.cosmetic_items where id='frame-mono'", [], "23503");
    await ownerReject("insert into private.shop_requests(user_id,request_id,item_id,expected_price_coins,purchase_id,outcome) values ($1,$2,'frame-silver',60,$3,'already_owned')", [users[0], randomUUID(), purchased.receipt.id], "23503");
    const columns = (await db.query(`select table_name,column_name,data_type from information_schema.columns where
      (table_schema='public' and table_name='cosmetic_items' and column_name='created_at') or
      (table_schema='private' and table_name in ('user_inventory','shop_purchases','shop_requests') and column_name in ('acquired_at','purchased_at','completed_at'))`)).rows;
    assert.equal(columns.length, 4);
    assert.ok(columns.every((column) => column.data_type === "timestamp with time zone"));
  });

  test("RLS enabled, public wrappers invoker, private entry point fixed path and only required grants", async () => {
    const tables = (await db.query(`select relname,relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where (n.nspname='public' and relname='cosmetic_items') or (n.nspname='private' and relname in ('user_inventory','shop_purchases','shop_requests'))`)).rows;
    assert.equal(tables.length, 4);
    assert.ok(tables.every((table) => table.relrowsecurity));
    const functions = (await db.query(`select n.nspname,p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('authenticated',p.oid,'EXECUTE') as allowed,
      has_function_privilege('anon',p.oid,'EXECUTE') as anon_allowed
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname in
      ('shop_home','shop_purchase','shop_rpc','shop_payload','owns_cosmetic')`)).rows;
    assert.equal(functions.length, 5);
    for (const fn of functions) {
      assert.equal(fn.anon_allowed, false);
      if (fn.nspname === "public") assert.equal(fn.prosecdef, false);
      if (fn.proname === "shop_rpc") assert.equal(fn.prosecdef, true);
      assert.ok(fn.proconfig.some((entry) => entry === 'search_path=""' || entry === "search_path="));
      assert.equal(fn.allowed, ["shop_home", "shop_purchase", "shop_rpc"].includes(fn.proname));
    }
  });
});
