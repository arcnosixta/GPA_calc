import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./shop-pending.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const intent = { userId: "student", itemId: "frame-mono", requestId: "10000000-0000-4000-8000-000000000001", expectedPrice: 30 };

function browser(data = new Map(), failWrite = false) {
  const localStorage = {
    get length() { return data.size; },
    key(index) { return [...data.keys()][index] ?? null; },
    getItem(key) { return data.get(key) ?? null; },
    setItem(key, value) { if (failWrite) throw new Error("Blocked"); data.set(key, value); },
    removeItem(key) { data.delete(key); },
  };
  const context = createContext({ exports: {}, localStorage });
  new Script(code).runInContext(context);
  return { api: context.exports, data };
}

test("reload restores the same request, account, item and confirmed price", () => {
  const first = browser();
  first.api.rememberPurchase(intent);
  const next = browser(first.data);
  assert.equal(JSON.stringify(next.api.readPendingPurchases("student")), JSON.stringify([intent]));
  const saved = [...first.data.values()][0];
  assert.equal(saved.includes("wallet"), false);
  assert.equal(saved.includes("owned_item_ids"), false);
});

test("different accounts do not read or remove each other's unresolved purchases", () => {
  const { api, data } = browser();
  api.rememberPurchase(intent);
  const other = { ...intent, userId: "other", requestId: "10000000-0000-4000-8000-000000000002" };
  api.rememberPurchase(other);
  assert.equal(api.readPendingPurchases("other").length, 1);
  assert.equal(api.readPendingPurchases("student")[0].userId, "student");
  api.forgetPurchase(other);
  assert.equal(data.size, 1);
  assert.equal(api.readPendingPurchases("student").length, 1);
});

test("parallel tabs preserve all independent pending request IDs", () => {
  const first = browser();
  const second = browser(first.data);
  first.api.rememberPurchase(intent);
  const next = { ...intent, itemId: "frame-silver", requestId: "10000000-0000-4000-8000-000000000002", expectedPrice: 60 };
  second.api.rememberPurchase(next);
  assert.equal(first.api.readPendingPurchases("student").length, 2);
  first.api.forgetPurchase(intent);
  assert.equal(second.api.readPendingPurchases("student")[0].requestId, next.requestId);
});

test("same key cannot silently change its item or price", () => {
  const { api } = browser();
  api.rememberPurchase(intent);
  assert.throws(() => api.rememberPurchase({ ...intent, expectedPrice: 60 }));
  assert.throws(() => api.rememberPurchase({ ...intent, itemId: "frame-silver" }));
  assert.equal(api.readPendingPurchases("student")[0].expectedPrice, 30);
});

test("unavailable storage prevents sending a nonrecoverable purchase", () => {
  assert.throws(() => browser(new Map(), true).api.rememberPurchase(intent), /Coin не списаны/);
});

test("malformed pending record fails closed instead of dropping its key", () => {
  const { api, data } = browser();
  const key = api.pendingPurchasePrefix("student") + intent.requestId;
  data.set(key, "broken");
  assert.throws(() => api.readPendingPurchases("student"));
  assert.equal(data.has(key), true);
  data.set(key, JSON.stringify({ ...intent, userId: "other" }));
  assert.throws(() => api.readPendingPurchases("student"));
});

test("successful request cleanup is idempotent", () => {
  const { api, data } = browser();
  api.rememberPurchase(intent);
  api.forgetPurchase(intent);
  api.forgetPurchase(intent);
  assert.equal(data.size, 0);
});

test("a stale tab cannot remove a changed request", () => {
  const { api, data } = browser();
  api.rememberPurchase(intent);
  data.set(api.pendingPurchasePrefix("student") + intent.requestId, JSON.stringify({ ...intent, expectedPrice: 90 }));
  assert.throws(() => api.forgetPurchase(intent));
  assert.equal(data.size, 1);
});
