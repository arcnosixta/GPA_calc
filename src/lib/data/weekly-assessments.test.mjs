import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const rows = () => Array.from({ length: 15 }, (_, i) => ({ week_number: i + 1, lecture: null, practice: null, srsp: null }));
const empty = (enabled = false) => ({ enabled, weeks: rows(), rk1: null, rk2: null, exam: null, half1: null, half2: null, final_score: null, grade: null, grade_points: null });
const ok = (data) => ({ data, error: null });

function fixture(responses, identities = ["student-a", "student-a"]) {
  const calls = [], cache = new Map(); let authCalls = 0;
  const client = {
    rpc(name, args) {
      const call = { name, args, signal: undefined }; calls.push(call);
      const query = { abortSignal(signal) { call.signal = signal; return query; },
        then(success, failure) { assert.ok(responses.length, `Unexpected RPC ${name}`); return Promise.resolve(responses.shift()).then(success, failure); } };
      return query;
    },
  };
  function load(path) {
    if (cache.has(path)) return cache.get(path).exports;
    const loaded = { exports: {} }; cache.set(path, loaded);
    const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const require = (name) => {
      if (name === "./profile") return { requireUser: async () => {
        const id = identities[Math.min(authCalls++, identities.length - 1)];
        if (!id) throw new (load(resolve(root, "src/lib/data/errors.ts")).SessionExpiredError)();
        return { client, user: { id } };
      } };
      const base = name.startsWith("@/") ? resolve(root, "src", name.slice(2)) : resolve(dirname(path), name);
      const resolved = [base + ".ts", base + ".tsx"].find(existsSync);
      assert.ok(resolved, name); return load(resolved);
    };
    new Script(`(function(require,module,exports){${compiled}\n})`, { filename: path }).runInThisContext()(require, loaded, loaded.exports);
    return loaded.exports;
  }
  return { calls, api: load(resolve(root, "src/lib/data/weekly-assessments.ts")), authCalls: () => authCalls };
}

test("get uses the owned-subject RPC, preserves unknown and known zero, binds cancellation", async () => {
  const data = empty(); data.weeks[0].lecture = 0;
  const f = fixture([ok(data)]), abort = new AbortController();
  const result = await f.api.readWeeklyAssessment("personal-subject", abort.signal);
  assert.equal(result.enabled, false); assert.equal(result.weeks[0].lecture, 0); assert.equal(result.weeks[0].practice, null);
  assert.equal(result.final_score, null);
  assert.deepEqual(f.calls[0].args, { p_student_subject_id: "personal-subject" });
  assert.equal(f.calls[0].name, "weekly_gradebook_get"); assert.equal(f.calls[0].signal, abort.signal);
  assert.equal(f.authCalls(), 2);
});

test("save sends one complete book and uses fresh server readback, never client owner or result", async () => {
  const data = empty(true); data.weeks[0].lecture = 0;
  const f = fixture([ok(data)]);
  const input = { ...data, student_id: "other-user", final_score: 100, grade: "A", weeks: data.weeks.map((row) => ({ ...row, student_id: "forged" })) };
  const result = await f.api.saveWeeklyAssessment("personal-subject", input);
  assert.equal(result.final_score, null); assert.equal(result.weeks[0].lecture, 0);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].name, "weekly_gradebook_save");
  assert.deepEqual(Object.keys(f.calls[0].args).sort(), ["p_exam", "p_rk1", "p_rk2", "p_student_subject_id", "p_weeks"]);
  assert.deepEqual(Object.keys(f.calls[0].args.p_weeks[0]).sort(), ["lecture", "practice", "srsp", "week_number"]);
  assert.equal(f.calls[0].args.p_rk1, null); assert.equal(f.calls[0].args.p_rk2, null); assert.equal(f.calls[0].args.p_exam, null);
  assert.equal(f.authCalls(), 2);
});

test("invalid full-book input fails before auth and network requests", async () => {
  for (const change of [
    (book) => book.weeks.pop(), (book) => { book.weeks[14].week_number = 1; },
    (book) => { book.weeks[0].lecture = 101; }, (book) => { book.rk1 = NaN; },
    (book) => { book.exam = undefined; },
  ]) {
    const book = empty(), f = fixture([]); change(book);
    await assert.rejects(f.api.saveWeeklyAssessment("subject", book));
    assert.equal(f.calls.length, 0); assert.equal(f.authCalls(), 0);
  }
});

test("an account change after a get or save rejects stale personal data", async () => {
  const read = fixture([ok(empty())], ["student-a", "student-b"]);
  await assert.rejects(read.api.readWeeklyAssessment("subject"), /Сеанс истёк/);
  const save = fixture([ok(empty(true))], ["student-a", "student-b"]);
  await assert.rejects(save.api.saveWeeklyAssessment("subject", empty()), /Сеанс истёк/);
});

test("session loss and aborted requests never return a confirmed book", async () => {
  const lost = fixture([ok(empty(true))], ["student-a", null]);
  await assert.rejects(lost.api.saveWeeklyAssessment("subject", empty()), /Сеанс истёк/);
  const before = fixture([]), abort = new AbortController(); abort.abort();
  await assert.rejects(before.api.readWeeklyAssessment("subject", abort.signal), { name: "AbortError" });
  assert.equal(before.calls.length, 0);
  const after = fixture([ok(empty())], ["student-a", "student-a"]), during = new AbortController();
  const reading = after.api.readWeeklyAssessment("subject", during.signal); during.abort();
  await assert.rejects(reading, { name: "AbortError" });
});

test("SQL and network failures are surfaced without a second request or false success", async () => {
  for (const error of [{ code: "42501" }, { code: "NETWORK" }]) {
    const f = fixture([{ data: null, error }]);
    await assert.rejects(f.api.saveWeeklyAssessment("subject", empty()), error);
    assert.equal(f.calls.length, 1); assert.equal(f.authCalls(), 1);
  }
  for (const error of [{ status: 401 }, { code: "PGRST301" }]) {
    const f = fixture([{ data: null, error }]);
    await assert.rejects(f.api.saveWeeklyAssessment("subject", empty()), /Сеанс истёк/);
    assert.equal(f.calls.length, 1);
  }
});

test("malformed and inconsistent SQL replies cannot confirm saves", async () => {
  for (const data of [null, {}, empty(false), { ...empty(true), weeks: [] }, { ...empty(true), final_score: 25, grade: "A", grade_points: 4 }]) {
    const f = fixture([ok(data)]);
    await assert.rejects(f.api.saveWeeklyAssessment("subject", empty()));
    assert.equal(f.authCalls(), 1);
  }
});
