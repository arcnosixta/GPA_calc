import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { addUsers, applyFixture, counts, fund, users, wallet } from "../gamification/shop-fixture.mjs";

let db;

async function asUser(user, action, role = "authenticated") {
  await db.exec("savepoint profile_user");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
    await db.exec(`set local role ${role}`);
    return await action();
  } catch (error) {
    await db.exec("rollback to savepoint profile_user");
    throw error;
  } finally {
    await db.exec("release savepoint profile_user; reset role");
    await db.query("select set_config('request.jwt.claim.sub','',true)");
  }
}

const state = (user = users[0]) => asUser(user,
  async () => (await db.query("select public.profile_customization_home() as data")).rows[0].data);
const set = (avatar = null, frame = null, board = null, user = users[0]) => asUser(user,
  async () => (await db.query("select public.profile_customization_set($1,$2,$3) as data", [avatar, frame, board])).rows[0].data);
const buy = (item, price, user = users[0]) => asUser(user,
  async () => (await db.query("select public.shop_purchase($1,$2,$3) as data", [item, randomUUID(), price])).rows[0].data);
const discard = (id, user = users[0]) => asUser(null,
  async () => (await db.query("select public.profile_media_discard($1,$2) as data", [user, id])).rows[0].data, "service_role");
const rejected = (action, message, code = "42501") => assert.rejects(action,
  (error) => error.code === code && (!message || error.message.includes(message)));

function mediaOptions(user = users[0], format = "png", extras = {}) {
  const id = extras.id ?? randomUUID();
  return {
    user, id, original: `${user}/${id}/original.${format === "jpeg" ? "jpg" : format}`,
    poster: format === "gif" ? `${user}/${id}/poster.png` : null,
    format, animated: format === "gif", width: 100, height: 100,
    frames: format === "gif" ? 2 : 1, bytes: 300, ...extras,
  };
}
async function register(options = mediaOptions(), role = "service_role") {
  const { user, id, original, poster, format, animated, width, height, frames, bytes } = options;
  return asUser(role === "service_role" ? null : user, async () => {
    const result = await db.query("select public.profile_media_register($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as data",
      [user, id, original, poster, format, animated, width, height, frames, bytes]);
    return result.rows[0].data.media_id;
  }, role);
}

describe("profile customization against canonical shop and PostgreSQL access rules", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    const adapter = { query: (sql, params) => params ? db.query(sql, params) : db.exec(sql) };
    await applyFixture(adapter, { beforeShop: async () => {
      // Only the managed Storage tables are modeled. All app tables, RPCs and grants are real migrations.
      await db.exec(`
        create schema storage;
        create table storage.buckets(id text primary key,name text not null,public boolean not null default false,
          file_size_limit bigint,allowed_mime_types text[]);
        create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text references storage.buckets(id),name text not null);
        alter table storage.objects enable row level security;
        grant usage on schema storage to anon,authenticated,service_role;
        grant select,insert,update,delete on storage.objects to anon,authenticated,service_role;
        create policy unrelated_broad_policy on storage.objects for all to anon,authenticated using (true) with check (true);
      `);
    } });
    await addUsers(db);
    await db.exec("insert into storage.buckets(id,name) values ('other-bucket','other-bucket')");
  });
  after(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });

  test("empty home is own-only, has no side effects and grants no starting currency", async () => {
    const home = await state();
    assert.deepEqual(home, {
      user_id: users[0], avatar_media_id: null, frame_item_id: null, board_item_id: null,
      updated_at: null, media: [], gif_allowed: false, banner_allowed: false, banner_media_id: null, display_item_ids: [],
    });
    assert.equal(await wallet(db), null);
    assert.deepEqual(await counts(db), { user_inventory: 0, shop_purchases: 0, shop_requests: 0 });
    assert.equal((await db.query("select count(*)::int as n from private.profile_customizations")).rows[0].n, 0);
  });

  test("real purchases equip, persist on a new authenticated call and reset without further coin or XP changes", async () => {
    await fund(db, users[0], 300, 150);
    await buy("frame-mono", 30);
    await buy("board-notebook", 60);
    const beforeWallet = await wallet(db), beforeCounts = await counts(db);
    const applied = await set(null, "frame-mono", "board-notebook");
    assert.equal(applied.frame_item_id, "frame-mono");
    assert.equal(applied.board_item_id, "board-notebook");
    assert.ok(Number.isFinite(Date.parse(applied.updated_at)));
    assert.deepEqual(await state(), applied);
    const reset = await set();
    assert.equal(reset.frame_item_id, null);
    assert.equal(reset.board_item_id, null);
    assert.deepEqual(await wallet(db), beforeWallet);
    assert.deepEqual(await counts(db), beforeCounts);
  });

  test("owned archived items stay selectable and available after reloading", async () => {
    await fund(db, users[0]);
    await buy("frame-silver", 60);
    await buy("board-graphite", 90);
    await db.exec("update public.cosmetic_items set is_active=false where id in ('frame-silver','board-graphite')");
    const applied = await set(null, "frame-silver", "board-graphite");
    assert.equal(applied.frame_item_id, "frame-silver");
    assert.equal(applied.board_item_id, "board-graphite");
    assert.deepEqual(await state(), applied);
  });

  test("students and moderators require purchases and customize only themselves", async () => {
    for (const user of [users[0], users[2]]) {
      await rejected(() => set(null, "frame-ruby", null, user), "PROFILE_FRAME_NOT_OWNED");
      await fund(db, user);
      await buy("frame-ruby", 90, user);
      const applied = await set(null, "frame-ruby", null, user);
      assert.equal(applied.user_id, user);
      assert.equal(applied.frame_item_id, "frame-ruby");
      assert.equal((await wallet(db, user)).coins, 110);
    }
    assert.equal((await state(users[1])).frame_item_id, null);
    assert.deepEqual((await db.query("select role from public.user_roles order by user_id")).rows.map((row) => row.role),
      ["student", "student", "moderator", "admin"]);
  });

  test("unowned, nonexistent and wrong-category items cannot replace the last confirmed profile", async () => {
    await fund(db, users[0], 300);
    await buy("frame-mono", 30);
    await buy("board-notebook", 60);
    const confirmed = await set(null, "frame-mono", "board-notebook");
    for (const frame of ["frame-ruby", "missing", "board-notebook"]) {
      await rejected(() => set(null, frame, "board-notebook"), "PROFILE_FRAME_NOT_OWNED");
    }
    for (const board of ["board-aurora", "missing", "frame-mono"]) {
      await rejected(() => set(null, "frame-mono", board), "PROFILE_BOARD_NOT_OWNED");
    }
    assert.deepEqual(await state(), confirmed);
    assert.deepEqual(await wallet(db), { coins: 210, xp: 75 });
  });

  test("free static avatars stage separately, persist when applied, and NULL removes the selection", async () => {
    const first = mediaOptions(), second = mediaOptions(users[0], "jpeg");
    await register(first);
    assert.equal((await state()).avatar_media_id, null);
    const applied = await set(first.id);
    assert.equal(applied.avatar_media_id, first.id);
    await register(second);
    assert.equal((await state()).avatar_media_id, first.id, "Uploading does not replace the active avatar");
    assert.equal((await set(second.id)).avatar_media_id, second.id);
    assert.equal((await state()).avatar_media_id, second.id);
    assert.equal((await set()).avatar_media_id, null);
    assert.equal(await wallet(db), null);
  });

  test("foreign media and IDs are invisible and cannot be applied, registered by the client, or discarded", async () => {
    const mine = await register(), theirs = await register(mediaOptions(users[1]));
    const confirmed = await set(mine);
    assert.deepEqual(confirmed.media.map((item) => item.id), [mine]);
    await rejected(() => set(theirs), "PROFILE_MEDIA_NOT_OWNED");
    await rejected(() => set(randomUUID()), "PROFILE_MEDIA_NOT_OWNED");
    assert.deepEqual(await state(), confirmed);
    assert.equal(await discard(theirs), null);
    assert.equal((await state(users[1])).media[0].id, theirs);
    await rejected(() => register(mediaOptions(), "authenticated"));
  });

  test("GIF is denied at registration and apply; permit remains reusable and no extra coin or XP is charged", async () => {
    const first = mediaOptions(users[0], "gif"), second = mediaOptions(users[0], "gif");
    await rejected(() => register(first), "PROFILE_GIF_PERMISSION_REQUIRED");
    await fund(db, users[0], 300, 123);
    await buy("permit-gif-avatar", 100);
    await register(first);
    await set(first.id);
    await register(second);
    const applied = await set(second.id);
    assert.equal(applied.gif_allowed, true);
    assert.equal(applied.media.find((item) => item.id === second.id).poster_path, second.poster);
    assert.deepEqual(await wallet(db), { coins: 200, xp: 123 });
    assert.deepEqual(await counts(db), { user_inventory: 1, shop_purchases: 1, shop_requests: 1 });
    // Defensive revocation simulation: permanent purchases normally stay in inventory.
    await db.query("delete from private.user_inventory where user_id=$1", [users[0]]);
    await rejected(() => set(first.id), "PROFILE_GIF_PERMISSION_REQUIRED");
    const withoutPermit = await state();
    assert.equal(withoutPermit.gif_allowed, false);
    assert.equal(withoutPermit.avatar_media_id, null);
    assert.deepEqual(withoutPermit.media, []);
    assert.deepEqual(await wallet(db), { coins: 200, xp: 123 });
  });

  test("single-frame GIF still requires the permanent permit", async () => {
    await rejected(() => register(mediaOptions(users[0], "gif", { animated: false, frames: 1 })), "PROFILE_GIF_PERMISSION_REQUIRED");
  });

  test("service metadata constraints reject oversized, unsafe, mislabeled and unsupported resources", async () => {
    await fund(db, users[0]);
    await buy("permit-gif-avatar", 100);
    const cases = [
      mediaOptions(users[0], "png", { bytes: 5242881 }),
      mediaOptions(users[0], "png", { bytes: 0 }),
      mediaOptions(users[0], "png", { width: 1025 }),
      mediaOptions(users[0], "png", { height: 0 }),
      mediaOptions(users[0], "png", { animated: true, frames: 2 }),
      mediaOptions(users[0], "webp"),
      mediaOptions(users[0], "svg"),
      mediaOptions(users[0], "gif", { width: 513 }),
      mediaOptions(users[0], "gif", { height: 513 }),
      mediaOptions(users[0], "gif", { frames: 101 }),
      mediaOptions(users[0], "gif", { poster: null }),
      mediaOptions(users[0], "gif", { animated: false }),
      mediaOptions(users[0], "png", { original: "../../another-user/avatar.png" }),
      mediaOptions(users[0], "gif", { poster: `${users[1]}/poster.png` }),
    ];
    for (const options of cases) await rejected(() => register(options), null, "23514");
    assert.deepEqual((await state()).media, []);
  });

  test("registration is idempotent but cannot overwrite an existing verified resource", async () => {
    const options = mediaOptions();
    assert.equal(await register(options), options.id);
    assert.equal(await register(options), options.id);
    await rejected(() => register({ ...options, width: 50 }), "PROFILE_MEDIA_INVALID", "22023");
    assert.equal((await state()).media.length, 1);
    assert.equal((await state()).media[0].width, 100);
  });

  test("discard only claims own never-applied uploads; selected and historical avatars are retained", async () => {
    const active = mediaOptions(), staged = mediaOptions();
    await register(active); await register(staged);
    await set(active.id);
    await rejected(() => discard(active.id), "PROFILE_MEDIA_IN_USE");
    assert.deepEqual(await discard(staged.id), { original_path: staged.original, poster_path: null });
    assert.equal(await discard(staged.id), null);
    await rejected(() => set(staged.id), "PROFILE_MEDIA_NOT_OWNED");
    assert.equal((await state()).avatar_media_id, active.id);
    await set();
    await rejected(() => discard(active.id), "PROFILE_MEDIA_IN_USE");
    assert.equal((await state()).media.length, 1);
  });

  test("private table writes and helper access are denied to every application role", async () => {
    for (const user of [users[0], users[2]]) {
      for (const sql of [
        "select * from private.profile_media", "select * from private.profile_customizations",
        "insert into private.profile_customizations(user_id) values(auth.uid())",
        "delete from private.profile_media", "select private.profile_customization_payload(auth.uid())",
        "select private.profile_media_discard(auth.uid(),gen_random_uuid())",
      ]) await rejected(() => asUser(user, () => db.query(sql)));
    }
    await rejected(() => asUser(null, () => db.query("select public.profile_customization_home()"), "anon"));
    await rejected(() => state(null), "PROFILE_AUTH_REQUIRED");
    await rejected(() => state(randomUUID()), "PROFILE_AUTH_REQUIRED");
    await rejected(() => asUser(users[0], () => db.query("select private.profile_customization_rpc('invalid')")), "PROFILE_INVALID_ACTION", "22023");
  });

  test("public RPCs are invokers, private entrypoints are fixed-search-path definers and helpers are closed", async () => {
    const procedures = (await db.query(`select n.nspname as schema,p.proname as name,p.prosecdef as definer,p.proconfig as config
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where p.proname like 'profile_%' and n.nspname in ('public','private')`)).rows;
    for (const proc of procedures) {
      assert.ok(proc.config.some((setting) => setting.startsWith("search_path=")));
      if (proc.schema === "public") assert.equal(proc.definer, false, proc.name);
      if (proc.schema === "private" && !["profile_customization_payload", "profile_can_view"].includes(proc.name)) assert.equal(proc.definer, true, proc.name);
    }
    assert.equal((await db.query("select has_function_privilege('authenticated','private.profile_customization_payload(uuid)','execute') as allowed")).rows[0].allowed, false);
  });

  test("Storage bucket is private and restrictive guard blocks reads/writes despite an unrelated permissive policy", async () => {
    const bucket = (await db.query("select public,file_size_limit,allowed_mime_types from storage.buckets where id='profile-avatars'")).rows[0];
    assert.equal(bucket.public, false);
    assert.equal(Number(bucket.file_size_limit), 5242880);
    assert.deepEqual(bucket.allowed_mime_types, ["image/jpeg", "image/png", "image/gif"]);
    await db.exec("insert into storage.objects(bucket_id,name) values ('profile-avatars','private.png'),('other-bucket','public.png')");
    for (const role of ["anon", "authenticated"]) {
      const visible = await asUser(role === "authenticated" ? users[0] : null,
        async () => (await db.query("select name from storage.objects order by name")).rows, role);
      assert.deepEqual(visible, [{ name: "public.png" }]);
      await rejected(() => asUser(users[0], () => db.query("insert into storage.objects(bucket_id,name) values ('profile-avatars','forged.png')"), role));
      const removed = await asUser(users[0], () => db.query("delete from storage.objects where bucket_id='profile-avatars' returning name"), role);
      assert.deepEqual(removed.rows, []);
      await rejected(() => asUser(users[0], () => db.query("update storage.objects set bucket_id='profile-avatars' where bucket_id='other-bucket'"), role));
    }
    const service = await asUser(null, () => db.query("select name from storage.objects where bucket_id='profile-avatars'"), "service_role");
    assert.deepEqual(service.rows, [{ name: "private.png" }]);
  });
});
