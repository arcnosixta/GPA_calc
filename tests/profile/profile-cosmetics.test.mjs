import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../../src/lib/data/profile-cosmetics.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const mediaId = "12345678-1234-4123-8123-123456789abc";
const initial = { user_id: "account-a", avatar_media_id: null, frame_item_id: null, board_item_id: null, updated_at: null, media: [], gif_allowed: false };
const media = { id: mediaId, original_path: "account-a/media/avatar.gif", poster_path: "account-a/media/poster.png", format: "gif", animated: true, width: 20, height: 20, frame_count: 2 };

function adapter(options = {}) {
  const calls = [], http = [];
  let user = "account-a";
  class SessionExpiredError extends Error { constructor() { super("Сеанс истёк. Войдите снова."); } }
  const client = {
    auth: {
      async getSession() { return { data: { session: user ? { access_token: `token-${user}` } : null }, error: null }; },
      async getUser(token = `token-${user}`) {
        const authenticated = token.slice("token-".length);
        options.onVerify?.({ user: authenticated, changeUser(value) { user = value; } });
        return { data: { user: { id: authenticated } }, error: null };
      },
    },
    rpc(name, args) {
      const call = { name, args, headers: {} }; calls.push(call);
      const response = {
        abortSignal(signal) { call.signal = signal; return response; },
        setHeader(name, value) { call.headers[name] = value; return response; },
        then(resolve, reject) {
          return Promise.resolve(options.rpc?.(call, calls.length) ?? { data: initial, error: null }).then(resolve, reject);
        },
      };
      return response;
    },
  };
  const context = createContext({
    exports: {}, Error, DOMException, Date, fetch: async (url, init) => {
      http.push({ url, init });
      return options.fetch?.(url, init, (value) => { user = value; }) ?? { status: 200, ok: true, json: async () => ({ media_id: mediaId }) };
    },
    require: (name) => name.includes("supabase/client") ? { createBrowserSupabaseClient: () => client } : {
      SessionExpiredError,
      invalid(message) { const error = new Error(message); error.name = "ValidationError"; throw error; },
      dataErrorMessage(error) { return error.name === "ValidationError" || error instanceof SessionExpiredError ? error.message : "unavailable"; },
    },
  });
  new Script(outputText).runInContext(context);
  return { ...context.exports, calls, http, changeUser(value) { user = value; } };
}

test("apply sends the full nullable selection with pinned identity and confirms using a fresh DB read", async () => {
  const confirmed = { ...initial, frame_item_id: "frame-mono", updated_at: "2026-12-02T12:00:00Z" };
  const api = adapter({ rpc: (call) => ({ data: call.name.endsWith("_set") ? initial : confirmed, error: null }) });
  const signal = new AbortController().signal;
  const result = await api.saveProfileCustomization("account-a", { avatar_media_id: null, frame_item_id: "frame-mono", board_item_id: null }, signal);
  assert.equal(result.frame_item_id, "frame-mono");
  assert.deepEqual(api.calls.map((call) => call.name), ["profile_customization_set_v2", "profile_customization_home"]);
  assert.deepEqual(JSON.parse(JSON.stringify(api.calls[0].args)), { p_avatar_media_id: null, p_frame_item_id: "frame-mono", p_banner_media_id: null, p_display_item_ids: [] });
  assert.ok(api.calls.every((call) => call.headers.Authorization === "Bearer token-account-a" && call.signal === signal));
});

test("account switch after verification cannot redirect a mutation into the new account", async () => {
  const api = adapter({ onVerify({ user, changeUser }) { if (user === "account-a") changeUser("account-b"); } });
  await assert.rejects(api.saveProfileCustomization("account-a", { avatar_media_id: null, frame_item_id: null, board_item_id: null }), /Сеанс истёк/);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].headers.Authorization, "Bearer token-account-a");
});

test("foreign identity, malformed media and a failed reread do not become confirmed profile state", async () => {
  const api = adapter();
  assert.throws(() => api.parseProfileCustomization({ ...initial, user_id: "account-b" }, "account-a"), /Сеанс истёк/);
  assert.throws(() => api.parseProfileCustomization({ ...initial, media: [{ ...media, poster_path: null }] }, "account-a"), /Unexpected profile/);
  assert.throws(() => api.parseProfileCustomization({ ...initial, media: [{ ...media, frame_count: -1 }] }, "account-a"), /Unexpected profile/);
  assert.equal(api.parseProfileCustomization({ ...initial, media: [media], gif_allowed: true }, "account-a").media[0].id, mediaId);
  const failedRead = adapter({ rpc: (_call, index) => index === 1 ? { data: initial, error: null } : { data: null, error: new Error("network") } });
  await assert.rejects(failedRead.saveProfileCustomization("account-a", initial), /network/);
});

test("server rejection and aborted sessions never report success or call the shop wallet APIs", async () => {
  const failure = { code: "42501", message: "PROFILE_FRAME_NOT_OWNED" };
  const api = adapter({ rpc: () => ({ data: null, error: failure }) });
  await assert.rejects(api.saveProfileCustomization("account-a", { ...initial, frame_item_id: "frame-ruby" }), (error) => error === failure);
  assert.deepEqual(api.calls.map((call) => call.name), ["profile_customization_set_v2"]);
  assert.match(api.profileCosmeticsError(failure), /ещё не куплена/);
  const aborted = adapter(); const controller = new AbortController(); controller.abort();
  await assert.rejects(aborted.saveProfileCustomization("account-a", initial, controller.signal), /Aborted/);
  assert.equal(aborted.calls.length, 0);
  aborted.changeUser(null);
  await assert.rejects(aborted.readProfileCustomization("account-a"), /Сеанс истёк/);
});

test("upload is byte-size bounded and sends only the authenticated profile identity to the protected endpoint", async () => {
  const api = adapter();
  await assert.rejects(api.uploadProfileAvatar("account-a", { size: 0 }), /5 МиБ/);
  await assert.rejects(api.uploadProfileAvatar("account-a", { size: 5 * 1024 * 1024 + 1 }), /5 МиБ/);
  assert.equal(api.http.length, 0);
  const file = { size: 10, type: "image/png" };
  assert.equal(await api.uploadProfileAvatar("account-a", file), mediaId);
  assert.equal(api.http[0].url, "/api/profile/avatar");
  assert.equal(api.http[0].init.body, file);
  assert.equal(api.http[0].init.headers["X-Profile-User"], "account-a");
  assert.equal(api.http[0].init.cache, "no-store");
});

test("safe server validation messages are actionable, GIF permission codes are translated, and changed accounts discard URL results", async () => {
  const message = "JPEG/PNG: максимум 1024 × 1024.";
  const api = adapter({ fetch: async () => ({ status: 400, ok: false, json: async () => ({ error: message }) }) });
  await assert.rejects(api.uploadProfileAvatar("account-a", { size: 10, type: "image/png" }), (error) => api.profileCosmeticsError(error) === message);
  assert.match(api.profileCosmeticsError(new Error("PROFILE_GIF_PERMISSION_REQUIRED")), /постоянное разрешение/);
  const switched = adapter({ fetch: async (_url, _init, changeUser) => {
    changeUser("account-b");
    return { status: 200, ok: true, json: async () => ({ media_id: mediaId, url: "https://storage.test/signed", poster_url: null, expires_at: "2026-12-02T12:00:00Z" }) };
  } });
  await assert.rejects(switched.readProfileAvatarUrls("account-a", mediaId), /Сеанс истёк/);
});

test("a plain-text hosting 413 is actionable without lowering the 5 MiB avatar contract", async () => {
  let parsedJson = false;
  const api = adapter({ fetch: async () => ({ status: 413, ok: false, json: async () => {
    parsedJson = true;
    throw new SyntaxError("Request Entity Too Large");
  } }) });
  await assert.rejects(api.uploadProfileAvatar("account-a", { size: 5 * 1024 * 1024, type: "image/png" }),
    (error) => /изображение меньшего размера/.test(api.profileCosmeticsError(error)) && /Прежний аватар сохранён/.test(api.profileCosmeticsError(error)));
  assert.equal(api.http.length, 1);
  assert.equal(parsedJson, false);
});
