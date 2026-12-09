import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const code = ts.transpileModule(await readFile(new URL("./study-goals.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const id = (n) => `93000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const alice = id(1), bob = id(2), personal = id(10);
const scope = { kind: "subject", studentSubjectId: personal };
const now = "2026-12-09T12:00:00.123456+00:00";
function row(n = 20, target = 3) {
  return { id: id(n), student_id: alice, student_subject_id: id(n - 10), target_gpa: target, created_at: now, updated_at: now };
}
function dto(value, kind = "subject") {
  return { id: value.id, userId: value.student_id, targetGpa: value.target_gpa, createdAt: value.created_at, updatedAt: value.updated_at,
    scope: kind === "subject" ? { kind, studentSubjectId: value.student_subject_id } : { kind, academicYearId: value.academic_year, semester: value.semester } };
}
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

function fixture(initial = [row()]) {
  const rows = { subject_goals: structuredClone(initial), semester_goals: [] };
  const calls = [], listeners = new Set();
  let owner = alice, revision = 123457, nextId = 1000;
  const controls = { beforeQuery: null, afterQuery: null, beforeVerify: null, fail: null, malformed: null, lost: false };
  class SessionExpiredError extends Error { constructor() { super("Сеанс истёк"); } }
  const client = {
    auth: {
      async getSession() { return { data: { session: owner ? { access_token: `token:${owner}`, user: { id: owner } } : null }, error: null }; },
      async getUser(token) { await controls.beforeVerify?.(); return { data: { user: owner ? { id: token?.slice(6) ?? owner } : null }, error: null }; },
      onAuthStateChange(callback) { listeners.add(callback); return { data: { subscription: { unsubscribe() { listeners.delete(callback); } } } }; },
    },
    from(table) { return request({ table, filters: {}, range: [0, 199], headers: {} }); },
    rpc(name, args) { return request({ name, args: structuredClone(args), headers: {} }); },
  };
  function request(call) {
    const chain = {
      select() { return chain; }, eq(column, value) { call.filters[column] = value; return chain; }, order() { return chain; },
      range(start, end) { call.range = [start, end]; return chain; }, setHeader(name, value) { call.headers[name] = value; return chain; },
      abortSignal(signal) { call.signal = signal; return chain; },
      then(resolve, reject) { return execute(call).then(resolve, reject); },
    };
    return chain;
  }
  async function execute(call) {
    calls.push(call);
    await controls.beforeQuery?.(call);
    if (controls.fail) return { data: null, error: controls.fail };
    const user = call.headers.Authorization?.slice("Bearer token:".length);
    let data;
    if (call.table) {
      const selected = rows[call.table].filter((entry) => entry.student_id === user && Object.entries(call.filters).every(([key, value]) => entry[key] === value));
      data = structuredClone(selected.slice(call.range[0], call.range[1] + 1));
    } else if (call.name === "save_study_goal") {
      const a = call.args;
      const table = a.p_kind === "subject" ? "subject_goals" : "semester_goals";
      let saved = rows[table].find((entry) => entry.student_id === user && (a.p_kind === "subject" ? entry.student_subject_id === a.p_student_subject_id : entry.academic_year === a.p_academic_year && entry.semester === a.p_semester));
      if (saved && ((a.p_expected_id && saved.id !== a.p_expected_id) || (saved.target_gpa !== a.p_target_gpa && saved.updated_at !== a.p_expected_updated_at))) {
        return { data: null, error: { code: "40001", message: "STUDY_GOAL_CONFLICT" } };
      }
      if (!saved) {
        if (a.p_expected_id) return { data: null, error: { code: "40001", message: "STUDY_GOAL_CONFLICT" } };
        saved = { id: id(nextId++), student_id: user, target_gpa: a.p_target_gpa, created_at: now, updated_at: now,
          ...(a.p_kind === "subject" ? { student_subject_id: a.p_student_subject_id } : { academic_year: a.p_academic_year, semester: a.p_semester }) };
        rows[table].push(saved);
      }
      if (saved.target_gpa !== a.p_target_gpa) { saved.target_gpa = a.p_target_gpa; saved.updated_at = `2026-12-09T12:00:00.${revision++}+00:00`; }
      data = dto(saved, a.p_kind);
    } else if (call.name === "delete_study_goal") {
      const table = Object.keys(rows).find((name) => rows[name].some((entry) => entry.id === call.args.p_goal_id && entry.student_id === user));
      if (!table) return { data: null, error: { code: "P0002", message: "STUDY_GOAL_NOT_FOUND" } };
      const saved = rows[table].find((entry) => entry.id === call.args.p_goal_id);
      if (saved.updated_at !== call.args.p_expected_updated_at) return { data: null, error: { code: "40001", message: "STUDY_GOAL_CONFLICT" } };
      rows[table] = rows[table].filter((entry) => entry.id !== saved.id); data = saved.id;
    } else throw new Error("Unexpected write");
    await controls.afterQuery?.(call);
    if (controls.lost && call.name) return { data: null, error: { code: "NETWORK", message: "Lost response" } };
    return { data: controls.malformed ? controls.malformed(call, data) : data, error: null };
  }
  const context = createContext({ exports: {}, structuredClone, Error, DOMException, AbortController, require(name) {
    if (name === "./errors") return { SessionExpiredError };
    if (name === "./profile") return { requireUser: async () => {
      if (!owner) throw new SessionExpiredError();
      return { client, user: { id: owner } };
    } };
    throw new Error(`Unexpected dependency: ${name}`);
  } });
  new Script(code).runInContext(context);
  return { api: context.exports.studyGoalRepository, rows, calls, controls, listeners,
    setOwner(value, notify = true) { owner = value; if (notify) for (const callback of listeners) callback(value ? "SIGNED_IN" : "SIGNED_OUT", value ? { user: { id: value } } : null); } };
}

test("list reads both own tables once for simultaneous panels; one abort does not cancel another", async () => {
  const f = fixture();
  const gate = deferred(); f.controls.beforeQuery = () => gate.promise;
  const controller = new AbortController();
  const first = f.api.list(alice, controller.signal);
  const second = f.api.list(alice);
  const rejected = assert.rejects(first, { name: "AbortError" });
  controller.abort(); gate.resolve();
  const records = await second; await rejected;
  assert.equal(records.length, 1); assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((call) => call.headers.Authorization === `Bearer token:${alice}` && call.filters.student_id === alice));
  assert.equal(f.listeners.size, 0);
});

test("list pages all goals and refuses cross-owner or malformed replies", async () => {
  const f = fixture(Array.from({ length: 205 }, (_, i) => row(i + 20)));
  assert.equal((await f.api.list(alice)).length, 205);
  assert.equal(f.calls.filter((call) => call.table === "subject_goals").length, 2);
  for (const alter of [(entry) => ({ ...entry, student_id: bob }), (entry) => ({ ...entry, target_gpa: "3" }), (entry) => ({ ...entry, updated_at: "bad" })]) {
    const bad = fixture(); bad.controls.malformed = (call, data) => call.table === "subject_goals" ? data.map(alter) : data;
    await assert.rejects(bad.api.list(alice), /проверить/);
  }
});

test("save preserves exact contract, microsecond revision and other goals; zero is a real target", async () => {
  const f = fixture([row(), row(21)]);
  await f.api.list(alice);
  const saved = await f.api.save(alice, { scope, targetGpa: 0, futureWeeklyScore: 90 });
  assert.equal(saved.targetGpa, 0); assert.equal(f.rows.subject_goals[1].target_gpa, 3);
  const call = f.calls.find((entry) => entry.name === "save_study_goal");
  assert.deepEqual(call.args, { p_kind: "subject", p_student_subject_id: personal, p_academic_year: null,
    p_semester: null, p_target_gpa: 0, p_expected_id: id(20), p_expected_updated_at: now });
  assert.ok(f.calls.every((entry) => !entry.name || ["save_study_goal", "delete_study_goal"].includes(entry.name)));
});

test("semester goals retain the actual year ID and semester and retry without duplicates", async () => {
  const f = fixture();
  const draft = { scope: { kind: "semester", academicYearId: "2026-2027", semester: 5 }, targetGpa: 3.4 };
  const first = await f.api.save(alice, draft), second = await f.api.save(alice, draft);
  assert.equal(first.id, second.id); assert.equal(f.rows.semester_goals.length, 1);
  assert.deepEqual(second.scope, draft.scope);
});

test("invalid input never sends a request or converts blanks, NaN or Infinity to GPA", async () => {
  const f = fixture();
  for (const targetGpa of [null, "", "3", NaN, Infinity, -0.01, 4.001, 3.123]) {
    await assert.rejects(f.api.save(alice, { scope, targetGpa }));
  }
  for (const bad of [{ kind: "subject", studentSubjectId: "math" }, { kind: "semester", academicYearId: "2099-2101", semester: 1 }, { kind: "semester", academicYearId: "2026-2027", semester: 0 }]) {
    await assert.rejects(f.api.save(alice, { scope: bad, targetGpa: 3 }));
  }
  assert.equal(f.calls.length, 0);
});

test("optimistic save rejects a stale edit; explicit reload permits a new decision", async () => {
  const f = fixture(); await f.api.list(alice);
  f.rows.subject_goals[0].target_gpa = 3.8; f.rows.subject_goals[0].updated_at = "2026-12-09T12:00:01.000001+00:00";
  await assert.rejects(f.api.save(alice, { scope, targetGpa: 2 }), /другом окне/);
  assert.equal(f.rows.subject_goals[0].target_gpa, 3.8);
  await f.api.list(alice); assert.equal((await f.api.save(alice, { scope, targetGpa: 2 })).targetGpa, 2);
});

test("a lost save response remains an error; retry returns the same server goal", async () => {
  const f = fixture([]); f.controls.lost = true;
  await assert.rejects(f.api.save(alice, { scope, targetGpa: 3.4 }), /подтвердить/);
  assert.equal(f.rows.subject_goals.length, 1);
  f.controls.lost = false;
  const saved = await f.api.save(alice, { scope, targetGpa: 3.4 });
  assert.equal(saved.id, f.rows.subject_goals[0].id); assert.equal(f.rows.subject_goals.length, 1);
});

test("save requires a matching reread instead of trusting an RPC acknowledgement", async () => {
  const f = fixture(); await f.api.list(alice);
  f.controls.afterQuery = (call) => { if (call.name === "save_study_goal") f.rows.subject_goals[0].target_gpa = 1; };
  await assert.rejects(f.api.save(alice, { scope, targetGpa: 4 }), /другом окне/);
  const malformed = fixture(); await malformed.api.list(alice);
  malformed.controls.malformed = (call, data) => call.name ? null : data;
  await assert.rejects(malformed.api.save(alice, { scope, targetGpa: 4 }), /проверить/);
});

test("delete checks affected ID and absence, preserves other scopes and explains a repeated missing goal", async () => {
  const f = fixture([row(), row(21)]); await f.api.list(alice);
  await f.api.remove(alice, id(20));
  assert.deepEqual(f.rows.subject_goals.map((entry) => entry.id), [id(21)]);
  await assert.rejects(f.api.remove(alice, id(20)), /удалена или недоступна/);
  await assert.rejects(f.api.remove(alice, id(999)), /удалена или недоступна/);
  assert.equal(f.calls.filter((entry) => entry.name === "delete_study_goal").length, 1);
});

test("zero-row delete or an unconfirmed delete never reports success", async () => {
  const f = fixture(); await f.api.list(alice);
  f.controls.malformed = (call, data) => call.name === "delete_study_goal" ? null : data;
  await assert.rejects(f.api.remove(alice, id(20)), /не подтверждено/);
  const missing = fixture(); await missing.api.list(alice); missing.rows.subject_goals = [];
  await assert.rejects(missing.api.remove(alice, id(20)), /удалена или недоступна/);
});

test("account change before an operation is rejected without a table request", async () => {
  const f = fixture(); f.setOwner(bob);
  await assert.rejects(f.api.list(alice), /Сеанс/);
  await assert.rejects(f.api.save(alice, { scope, targetGpa: 4 }), /Сеанс/);
  await assert.rejects(f.api.remove(alice, id(20)), /Сеанс/);
  assert.equal(f.calls.length, 0);
});

test("late responses after A -> B -> A sign-in are rejected and the subscription is released", async () => {
  const f = fixture();
  f.controls.afterQuery = () => { f.setOwner(bob); f.setOwner(alice); };
  await assert.rejects(f.api.list(alice), /Сеанс/);
  assert.equal(f.listeners.size, 0);
});

test("late save and cancellation keep server data but do not confirm it for a changed editor", async () => {
  const f = fixture(); await f.api.list(alice);
  const abort = new AbortController();
  f.controls.afterQuery = (call) => { if (call.name) abort.abort(); };
  await assert.rejects(f.api.save(alice, { scope, targetGpa: 4 }, abort.signal), { name: "AbortError" });
  assert.equal(f.rows.subject_goals[0].target_gpa, 4); assert.equal(f.listeners.size, 0);
});

test("a failed second table does not replace the last complete snapshot", async () => {
  const f = fixture(); await f.api.list(alice);
  f.controls.malformed = (call, data) => call.table === "semester_goals" ? null : data;
  await assert.rejects(f.api.list(alice), /список/);
  f.controls.malformed = null;
  const saved = await f.api.save(alice, { scope, targetGpa: 3.2 });
  assert.equal(saved.id, id(20));
});
