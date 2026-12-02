import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("./experience.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const user = "71000000-0000-4000-8000-000000000001";
const date = "2026-12-02T12:00:00Z";

const valid = {
  basis: "weekly_v1", academic_year: "2026-2027", term: 1, week: 7,
  user_id: user, total_xp: 550, quiz_xp: 50, gpa_xp: 500, current_gpa: 4, graded_credits: 3,
  milestones: [2, 3, 3.5, 4].map((threshold, index) => ({
    milestone_key: String(threshold), threshold, xp: [50, 100, 150, 200][index], awarded_at: date,
  })),
};

function fixture(data = valid, error = null) {
  const calls = [];
  const client = {
    rpc(...args) {
      calls.push(args);
      const result = Promise.resolve({ data, error });
      result.abortSignal = (signal) => { calls.push(signal); return result; };
      return result;
    },
  };
  class SessionExpiredError extends Error {}
  const moduleExports = {};
  new Script(`(function (require, exports) {${code}\n})`).runInThisContext()((path) =>
    path === "./errors" ? { SessionExpiredError } : { createBrowserSupabaseClient: () => client }, moduleExports);
  return { read: moduleExports.readExperienceSummary, calls, SessionExpiredError };
}

test("XP reads only the self-service RPC, supports abort, and preserves earned dates", async () => {
  const { read, calls } = fixture();
  const controller = new AbortController();
  assert.deepEqual(await read(user, controller.signal), valid);
  assert.deepEqual(calls, [["experience_summary"], controller.signal]);
  controller.abort();
  await assert.rejects(read(user, controller.signal), { name: "AbortError" });
  assert.equal(calls.length, 2);
});

test("no graded credits and no recorded XP remain valid empty data", async () => {
  const empty = { ...valid, total_xp: 0, quiz_xp: 0, gpa_xp: 0,
    current_gpa: null, graded_credits: 0, week: null, milestones: valid.milestones.map((item) => ({ ...item, awarded_at: null })) };
  assert.deepEqual(await fixture(empty).read(user), empty);
});

test("weekly basis and a valid active period are required, including unknown week", async () => {
  for (const patch of [{ basis: undefined }, { basis: "semester" }, { academic_year: "2026-2028" }, { term: 0 },
    { term: "1" }, { week: 0 }, { week: 15 }, { week: 7.5 }, { week: null },
    { graded_credits: 0, current_gpa: null }, { current_gpa: null }]) {
    await assert.rejects(fixture({ ...valid, ...patch }).read(user), /Unexpected experience response/);
  }
  const spring = { ...valid, term: 2, week: 14 };
  assert.deepEqual(await fixture(spring).read(user), spring);
});

test("previously earned once-per-account rewards survive an empty current period", async () => {
  const emptyPeriod = { ...valid, academic_year: "2027-2028", current_gpa: null, graded_credits: 0, week: null };
  assert.deepEqual(await fixture(emptyPeriod).read(user), emptyPeriod);
  const overCap = { ...valid, gpa_xp: 600, total_xp: 650,
    milestones: valid.milestones.map((item, index) => index === 3 ? { ...item, xp: 300 } : item) };
  await assert.rejects(fixture(overCap).read(user), /Unexpected experience response/);
});

test("a session switch, API failure and inconsistent balances cannot become displayed XP", async () => {
  const other = fixture({ ...valid, user_id: "another-account" });
  await assert.rejects(other.read(user), other.SessionExpiredError);
  const error = { code: "PGRST202", message: "Migration unavailable" };
  await assert.rejects(fixture(null, error).read(user), (cause) => cause === error);
  for (const bad of [{ ...valid, total_xp: 600 }, { ...valid, quiz_xp: -1 }, { ...valid, milestones: [] },
    { ...valid, milestones: valid.milestones.map((item) => ({ ...item, awarded_at: "unknown" })) },
    { ...valid, gpa_xp: 0, total_xp: 50 }]) {
    await assert.rejects(fixture(bad).read(user), /Unexpected experience response/);
  }
});
