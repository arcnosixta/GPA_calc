import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./student.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const ready = { academic_year: "2026-2027", group_id: "group", semesters: [5,6], added_count: 5, pending_count: 0 };
function fixture(syncResult = Promise.resolve({ data: ready, error: null }), identities = ["own-user", "own-user"]) {
  const calls = [];
  let started;
  let authReads = 0;
  const syncing = new Promise((resolve) => { started = resolve; });
  const client = {
    rpc(name, args) { calls.push({ name, args }); started(); return syncResult; },
    from(table) {
      calls.push({ table });
      const query = {};
      for (const method of ["select", "eq", "is", "order"]) query[method] = () => query;
      query.then = (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject);
      return query;
    },
  };
  class SessionExpiredError extends Error { constructor() { super("Сеанс истёк"); } }
  const context = createContext({ exports: {}, require: (name) => name === "./profile"
    ? { requireUser: async () => ({ client, user: { id: identities[Math.min(authReads++, identities.length-1)] } }) }
    : name === "./errors" ? { SessionExpiredError } : {} });
  new Script(outputText).runInContext(context);
  return { ...context.exports, calls, syncing };
}

test("study reads wait for the own no-argument sync RPC before querying private rows", async () => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const api = fixture(pending);
  const reading = api.readStudyData();
  await api.syncing;
  assert.deepEqual(api.calls, [{ name: "sync_group_plan", args: undefined }]);
  finish({ data: ready, error: null });
  const data = await reading;
  assert.equal(data.groupSync, ready);
  assert.deepEqual(api.calls.slice(1).map((call) => call.table), ["student_results","grade_forecasts","subjects","semesters","study_plan_items"]);
});

test("sync errors and malformed responses stop subsequent study reads", async () => {
  const failure = { code: "42501" };
  const denied = fixture(Promise.resolve({ data: null, error: failure }));
  await assert.rejects(denied.readStudyData(), (error) => error === failure);
  assert.equal(denied.calls.length, 1);
  for (const data of [null, { ...ready, pending_count: -1 }, { ...ready, academic_year: "2026-2028" }, { ...ready, semesters: [99] }]) {
    const malformed = fixture(Promise.resolve({ data, error: null }));
    await assert.rejects(malformed.readStudyData(), /Invalid group plan response/);
    assert.equal(malformed.calls.length, 1);
  }
});

test("pending status is supplied afresh and clears when the server reports ready credits", async () => {
  const waiting = fixture(Promise.resolve({ data: { ...ready, added_count: 4, pending_count: 1 }, error: null }));
  assert.equal((await waiting.readStudyData()).groupSync.pending_count, 1);
  assert.equal((await fixture().readStudyData()).groupSync.pending_count, 0);
});

test("account changes during sync and study reads cannot return a mixed-owner result", async () => {
  const api = fixture(Promise.resolve({ data: ready, error: null }), ["old-account", "new-account"]);
  await assert.rejects(api.readStudyData(), /Сеанс истёк/);
});
