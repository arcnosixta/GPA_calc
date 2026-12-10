import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const requestId = "70000000-0000-4000-8000-000000000001";
const userId = "70000000-0000-4000-8000-000000000002";
const item = {
  id: "frame-mono", kind: "avatar_frame", title: "Рамка «Контур»", description: "Контур",
  price_coins: 30, asset_key: "frame_mono", is_active: true,
};
function state(overrides = {}) {
  return { wallet: { coins: 60, xp: 50 }, items: [{ ...item }], owned_item_ids: [], ...overrides };
}
function purchase(overrides = {}) {
  return {
    status: "purchased",
    receipt: { id: requestId, item_id: item.id, price_coins: 30, purchased_at: "2026-12-02T12:00:00Z" },
    state: state({ wallet: { coins: 30, xp: 50 }, owned_item_ids: [item.id] }),
    ...overrides,
  };
}

// The transport is mocked; the real economy parser, errors and asset registry run.
function fixture(options = {}) {
  const calls = [], authCalls = [], accountCalls = [];
  const session = { access_token: "account-token" };
  const client = {
    auth: {
      async getSession() {
        authCalls.push(["getSession"]);
        return { data: { session: options.noSession ? null : session }, error: options.sessionError ?? null };
      },
      async getUser(token) {
        authCalls.push(["getUser", token]);
        await options.onVerify?.(session);
        return { data: { user: options.noUser ? null : { id: options.verifiedUserId ?? userId } }, error: options.userError ?? null };
      },
    },
    rpc(name, args) {
      const call = { name, args, headers: {} }; calls.push(call);
      const builder = {
        setHeader(key, value) { call.headers[key] = value; return builder; },
        abortSignal(signal) { call.signal = signal; return builder; },
        then(success, failure) {
          if (options.transportError) return Promise.reject(options.transportError).then(success, failure);
          return Promise.resolve(options.result ?? { data: name === "shop_home" ? state() : purchase(), error: null }).then(success, failure);
        },
      };
      return builder;
    },
  };
  const modules = new Map();
  function load(path) {
    if (modules.has(path)) return modules.get(path).exports;
    const loadedModule = { exports: {} }; modules.set(path, loadedModule);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const require = (name) => {
      if (name === "@/lib/supabase/client") return { createBrowserSupabaseClient: () => client };
      if (name === "./profile") return { readAccount: async (signal) => {
        accountCalls.push(signal);
        if (options.accountError) throw options.accountError;
        return options.signedOut ? null : { user: { id: userId } };
      } };
      const target = name.startsWith("@/") ? resolve(root, "src", name.slice(2)) : resolve(dirname(path), name);
      return load(target + ".ts");
    };
    new Script(`(function(require,module,exports){${code}\n})`, { filename: path })
      .runInThisContext()(require, loadedModule, loadedModule.exports);
    return loadedModule.exports;
  }
  return { api: load(resolve(root, "src/lib/data/economy.ts")),
    assets: load(resolve(root, "src/lib/cosmetics.ts")), calls, authCalls, accountCalls };
}

test("shop reads its own RPC and preserves the confirmed server wallet", async () => {
  const { api, calls } = fixture();
  const signal = new AbortController().signal;
  assert.deepEqual(await api.readShop(signal), state());
  assert.equal(calls[0].name, "shop_home");
  assert.equal(calls[0].args, undefined);
  assert.equal(calls[0].signal, signal);
});

test("purchase sends only item, request key and confirmed price; never owner, XP or balance", async () => {
  const { api, calls } = fixture();
  const result = await api.purchaseCosmetic(item.id, requestId, 30);
  assert.deepEqual(result, purchase());
  assert.equal(calls[0].name, "shop_purchase");
  assert.deepEqual(calls[0].args, { p_item_id: item.id, p_request_id: requestId, p_expected_price_coins: 30 });
});

test("invalid purchase parameters fail without sending an RPC", async () => {
  for (const args of [[" ", requestId, 30], [item.id, "not-a-uuid", 30], [item.id, requestId, 0],
    [item.id, requestId, -30], [item.id, requestId, 1.5], [item.id, requestId, Number.MAX_SAFE_INTEGER + 1]]) {
    const { api, calls } = fixture();
    await assert.rejects(api.purchaseCosmetic(...args), /SHOP_INVALID_REQUEST/);
    assert.equal(calls.length, 0);
  }
});

test("malformed wallets, unknown assets and inconsistent inventory cannot become a displayed balance", () => {
  const { api } = fixture();
  const invalidStates = [null, {}, state({ wallet: { coins: -1, xp: 50 } }),
    state({ wallet: { coins: 1, xp: 1.5 } }), state({ wallet: { coins: 2 ** 53, xp: 50 } }),
    state({ items: [{ ...item, price_coins: 0 }] }), state({ items: [{ ...item, asset_key: "https://bad.example/item.svg" }] }),
    state({ items: [{ ...item, asset_key: "unknown", kind: undefined }] }),
    state({ items: [{ ...item, kind: "profile_board" }] }), state({ items: [{ ...item }, { ...item }] }),
    state({ owned_item_ids: ["missing-item"] }), state({ owned_item_ids: [item.id, item.id] }),
    state({ owned_item_ids: [5] })];
  for (const value of invalidStates) assert.throws(() => api.parseShopState(value), /SHOP_INVALID_RESPONSE/);
});

test("archived purchased cosmetics remain available but unrelated archived items are rejected", () => {
  const { api } = fixture();
  const archived = state({ items: [{ ...item, is_active: false }], owned_item_ids: [item.id] });
  assert.deepEqual(api.parseShopState(archived), archived);
  assert.throws(() => api.parseShopState({ ...archived, owned_item_ids: [] }), /SHOP_INVALID_RESPONSE/);
});

test("a replay keeps the original receipt price even after the catalog price changes", async () => {
  const oldReceipt = purchase({ status: "replayed", state: state({
    items: [{ ...item, price_coins: 90, is_active: false }], owned_item_ids: [item.id],
  }) });
  const { api } = fixture({ result: { data: oldReceipt, error: null } });
  const result = await api.purchaseCosmetic(item.id, requestId, 30);
  assert.equal(result.status, "replayed");
  assert.equal(result.receipt.price_coins, 30);
  assert.equal(result.state.items[0].price_coins, 90);
});

test("already-owned results are accepted and invalid receipts never report purchase success", async () => {
  const owned = fixture({ result: { data: purchase({ status: "already_owned" }), error: null } });
  assert.equal((await owned.api.purchaseCosmetic(item.id, requestId, 30)).status, "already_owned");
  for (const result of [purchase({ status: "unknown" }), purchase({ status: ["purchased"] }), purchase({ state: state() }),
    purchase({ receipt: { ...purchase().receipt, id: "" } }),
    purchase({ receipt: { ...purchase().receipt, item_id: "another-item" } }),
    purchase({ receipt: { ...purchase().receipt, price_coins: -1 } }),
    purchase({ receipt: { ...purchase().receipt, purchased_at: "yesterday" } })]) {
    const { api } = fixture({ result: { data: result, error: null } });
    await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30), /SHOP_INVALID_RESPONSE/);
  }
});

test("server errors are propagated and distinguish changed price from an unknown outcome", async () => {
  const failure = { code: "22023", message: "SHOP_PRICE_CHANGED" };
  const { api } = fixture({ result: { data: null, error: failure } });
  await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30), (error) => error === failure);
  assert.equal(api.isShopPriceChanged(failure), true);
  assert.match(api.shopErrorMessage(failure), /подтвердите покупку ещё раз/);
  assert.match(api.shopErrorMessage({ code: "PGRST202" }), /ещё не подключён/);
});

test("only definite purchase rejections may discard the pending request key", () => {
  const { api } = fixture();
  for (const message of ["SHOP_PRICE_CHANGED", "SHOP_INSUFFICIENT_COINS", "SHOP_ITEM_UNAVAILABLE",
    "SHOP_REQUEST_CONFLICT", "SHOP_INVALID_REQUEST"]) {
    assert.equal(api.isDefiniteShopFailure({ code: "22023", message }), true);
  }
  for (const error of [new TypeError("Failed to fetch"), new DOMException("Timeout", "AbortError"),
    new Error("SHOP_INVALID_RESPONSE"), { code: "PGRST000" }, { code: "42501" },
    new Error("SHOP_ACCOUNT_CHANGED")]) {
    assert.equal(api.isDefiniteShopFailure(error), false);
  }
});

test("a lost response remains a failure to confirm instead of an invented success", async () => {
  const failure = new TypeError("Network connection lost");
  const { api } = fixture({ transportError: failure });
  await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30), (error) => error === failure);
  assert.equal(api.isDefiniteShopFailure(failure), false);
});

test("account identity comes from the protected account endpoint, including signed-out/error states", async () => {
  const { api, accountCalls } = fixture();
  const signal = new AbortController().signal;
  assert.equal(await api.readShopAccount(signal), userId);
  assert.equal(accountCalls[0], signal);
  await assert.rejects(fixture({ signedOut: true }).api.readShopAccount(), /Сеанс истёк/);
  const failure = new Error("Unavailable");
  await assert.rejects(fixture({ accountError: failure }).api.readShopAccount(), (error) => error === failure);
});

test("a changed or missing account cannot submit the old account's pending purchase", async () => {
  for (const options of [{ verifiedUserId: "another-user" }, { noUser: true }, { noSession: true }]) {
    const { api, calls } = fixture(options);
    await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30, undefined, userId));
    assert.equal(calls.length, 0);
  }
});

test("purchase is pinned to the verified token despite another account signing in during preparation", async () => {
  const { api, calls, authCalls } = fixture({ onVerify(session) { session.access_token = "other-account-token"; } });
  const signal = new AbortController().signal;
  await api.purchaseCosmetic(item.id, requestId, 30, signal, userId);
  assert.deepEqual(authCalls, [["getSession"], ["getUser", "account-token"]]);
  assert.equal(calls[0].headers.Authorization, "Bearer account-token");
  assert.equal(calls[0].signal, signal);
});

test("profile inventory reads are pinned to the profile owner despite a session switch", async () => {
  const { api, calls, authCalls } = fixture({ onVerify(session) { session.access_token = "other-account-token"; } });
  const signal = new AbortController().signal;
  await api.readShop(signal, userId);
  assert.deepEqual(authCalls, [["getSession"], ["getUser", "account-token"]]);
  assert.equal(calls[0].name, "shop_home");
  assert.equal(calls[0].headers.Authorization, "Bearer account-token");
  assert.equal(calls[0].signal, signal);
});

test("foreign, missing and aborted profile inventory reads never reach the database", async () => {
  for (const options of [{ verifiedUserId: "another-user" }, { noUser: true }, { noSession: true }]) {
    const { api, calls } = fixture(options);
    await assert.rejects(api.readShop(undefined, userId));
    assert.equal(calls.length, 0);
  }
  const controller = new AbortController();
  const { api, calls } = fixture({ onVerify() { controller.abort(); } });
  await assert.rejects(api.readShop(controller.signal, userId), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("authentication failures and aborted preparation do not send a purchase", async () => {
  for (const options of [{ sessionError: new Error("Session unavailable") }, { userError: new Error("Token invalid") }]) {
    const { api, calls } = fixture(options);
    await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30, undefined, userId));
    assert.equal(calls.length, 0);
  }
  const controller = new AbortController();
  const { api, calls } = fixture({ onVerify() { controller.abort(); } });
  await assert.rejects(api.purchaseCosmetic(item.id, requestId, 30, controller.signal, userId), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("the closed cosmetic registry matches the published asset contract and refuses arbitrary keys", () => {
  const { assets } = fixture();
  // Allowed kind/key pairs from the profile_public_customization migration.
  const published = {
    frame_mono: "avatar_frame", frame_silver: "avatar_frame", frame_ruby: "avatar_frame",
    gif_avatar_permission: "gif_avatar_permission", banner_permission: "banner_permission",
    board_notebook: "profile_board", board_graphite: "profile_board", board_aurora: "profile_board",
    board_grid: "profile_board", board_paper: "profile_board",
    chart_line: "profile_chart", chart_bars: "profile_chart", chart_summary: "profile_chart",
  };
  assert.deepEqual(Object.fromEntries(Object.entries(assets.cosmeticAssets).map(([key, asset]) => [key, asset.kind])), published);
  assert.equal(assets.getCosmeticAsset("frame_mono").kind, "avatar_frame");
  assert.equal(assets.getCosmeticAsset("board_aurora").kind, "profile_board");
  for (const key of ["__proto__", "constructor", "https://bad.example/x", "<style>"])
    assert.equal(assets.getCosmeticAsset(key), undefined);
});
