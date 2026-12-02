import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Script } from "node:vm";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";

const user = "97000000-0000-4000-8000-000000000001", other = "97000000-0000-4000-8000-000000000002";
const id = "98000000-0000-4000-8000-000000000001";
const path = `${user}/${id}/original.png`, foreign = `${other}/${id}/original.png`;
const secret = "fixture-only-gateway-secret-0123456789";
const digest = createHash("sha256").update(secret).digest("hex");
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const compile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("gateway digest and cleanup checks are service-only; no role can read or replace the credential", async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create schema private; create table private.profile_media(original_path text,poster_path text)");
    const directory = new URL("../../supabase/migrations/", import.meta.url);
    const name = readdirSync(directory).find((file) => file.endsWith("_profile_media_gateway.sql")); assert.ok(name);
    await db.exec(readFileSync(new URL(name, directory), "utf8"));
    await db.query("insert into private.media_gateway_keys(digest) values($1)", [digest]);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query("select * from private.media_gateway_keys"), (error) => error.code === "42501");
      await assert.rejects(db.query("update private.media_gateway_keys set digest=$1", ["0".repeat(64)]), (error) => error.code === "42501");
      if (role !== "service_role") await assert.rejects(db.query("select public.profile_media_gateway_verify($1)", [digest]), (error) => error.code === "42501");
      else {
        assert.equal((await db.query("select public.profile_media_gateway_verify($1) as valid", [digest])).rows[0].valid, true);
        assert.equal((await db.query("select public.profile_media_gateway_verify($1) as valid", ["0".repeat(64)])).rows[0].valid, false);
        assert.equal((await db.query("select public.profile_media_gateway_can_remove($1,$2) as allowed", [user, foreign])).rows[0].allowed, false);
      }
      await db.exec("reset role");
    }
    await db.query("insert into private.profile_media(original_path) values($1)", [path]);
    await db.exec("set role service_role");
    assert.equal((await db.query("select public.profile_media_gateway_can_remove($1,$2) as allowed", [user, path])).rows[0].allowed, false);
  } finally { await db.close(); }
});

test("Node-to-Edge requires both credentials, binds writes and cleanup to the user, and signs only registered consented paths", async () => {
  const calls = [], state = { anonymous: false, registered: false, published: false };
  const metadata = (original = path) => ({ id, format: "png", purpose: "avatar", original_path: original, poster_path: null });
  const admin = {
    auth: { getUser: async () => ({ data: { user: { id: user, is_anonymous: state.anonymous } }, error: null }) },
    rpc: async (name, args) => {
      if (name === "profile_media_gateway_verify") return { data: args.p_digest === digest, error: null };
      calls.push([name, args]);
      if (name === "profile_media_gateway_can_remove") return { data: !state.registered, error: null };
      assert.equal(args.p_user_id, user);
      if (name === "profile_media_register_v2") { state.registered = true; return { data: { media_id: id }, error: null }; }
      if (name === "profile_media_discard") { state.registered = false; return { data: metadata(), error: null }; }
      throw new Error(name);
    },
    storage: { from: () => ({
      upload: async (...args) => { calls.push(["upload", ...args]); return { error: null }; },
      remove: async (paths) => { calls.push(["remove", paths]); return { error: null }; },
      createSignedUrl: async (value, seconds) => { calls.push(["sign", value, seconds]); return { data: { signedUrl: "https://fixture.supabase.co/storage/v1/object/sign/profile-avatars/" + value }, error: null }; },
    }) },
  };
  const scoped = { rpc: async (name, args) => {
    if (name === "profile_customization_home") return { data: { user_id: user, gif_allowed: false, banner_allowed: false, media: state.registered ? [metadata()] : [] }, error: null };
    if (name === "public_profile_media") return state.published && args.p_user_id === other && args.p_media_id === id
      ? { data: metadata(foreign), error: null } : { data: null, error: { message: "PROFILE_NOT_PUBLIC" } };
    throw new Error(name);
  } };
  const edge = { exports: {} };
  const deno = { env: { get: (name) => ({ SUPABASE_URL: "https://fixture.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "fixture-service-key", SUPABASE_ANON_KEY: "fixture-anon" })[name] }, serve: () => {} };
  new Script(`(function(require,exports,Deno,crypto){${compile("../../supabase/functions/profile-media/index.ts")}\n})`).runInThisContext()(
    () => ({ createClient: (_url, key) => key === "fixture-service-key" ? admin : scoped }), edge.exports, deno, webcrypto);
  const request = (body, headers = {}) => new Request("https://fixture.supabase.co/functions/v1/profile-media", {
    method: "POST", headers: { Authorization: "Bearer fixture.user.jwt", "X-Profile-Media-Secret": secret, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await edge.exports.handleMediaRequest(request({ action: "home" }, { Authorization: "" }))).status, 401);
  assert.equal((await edge.exports.handleMediaRequest(request({ action: "home" }, { "X-Profile-Media-Secret": "wrong".repeat(9) }))).status, 401);
  state.anonymous = true; assert.equal((await edge.exports.handleMediaRequest(request({ action: "home" }))).status, 401); state.anonymous = false;
  assert.equal(calls.length, 0);
  assert.equal((await edge.exports.handleMediaRequest(request({ action: "upload", path: foreign, bytes_base64: png.toString("base64"), content_type: "image/png" }))).status, 400);
  const node = { exports: {} };
  class AvatarError extends Error { constructor(status, message) { super(message); this.status = status; } }
  new Script(`(function(require,exports,fetch){${compile("../../src/lib/profile-avatar/gateway.ts")}\n})`).runInThisContext()(
    (name) => name === "server-only" ? {} : { AvatarError }, node.exports,
    async (url, options) => edge.exports.handleMediaRequest(new Request(url, options)));
  const services = node.exports.createGatewayAvatarServices({ supabaseUrl: "https://fixture.supabase.co", anonKey: "fixture-anon", accessToken: "fixture.user.jwt", gatewaySecret: secret, actorId: user });
  await assert.rejects(services.remove([path]), (error) => error.status === 403);
  await services.upload(path, png, "image/png");
  await assert.rejects(services.register(other, id, metadata(), { format: "png" }), (error) => error.status === 401);
  await services.register(user, id, metadata(), { bytes: png, format: "png", animated: false, width: 8, height: 8, frameCount: 1 });
  await assert.rejects(services.remove([path]), (error) => error.status === 403);
  await services.sign(path, 99999); assert.equal(calls.find((call) => call[0] === "sign")[2], 300);
  await assert.rejects(services.sign(foreign, 300), (error) => error.status === 403);
  state.published = true; await services.publicMedia(other, id); await services.sign(foreign, 300);
  await assert.rejects(services.sign(`${other}/${id}/poster.png`, 300), (error) => error.status === 404);
  const disposable = await services.discard(user, id); assert.equal(disposable.original_path, path);
  await services.remove([path]); assert.deepEqual(calls.find((call) => call[0] === "remove")[1], [path]);
});
