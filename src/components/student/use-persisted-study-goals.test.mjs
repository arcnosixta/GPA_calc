import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./use-persisted-study-goals.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const subject = { kind: "subject", studentSubjectId: "personal-one" };
const semester = { kind: "semester", academicYearId: "2026-2027", semester: 3 };
const plain = (value) => JSON.parse(JSON.stringify(value));
const record = (scope = subject, userId = "one", targetGpa = 3, updatedAt = "2026-12-09T10:00:00Z") => ({
  id: `${userId}:${JSON.stringify(scope)}`, userId, scope, targetGpa, createdAt: "2026-12-09T10:00:00Z", updatedAt,
});

function renderHook(repository) {
  const hooks = [];
  let cursor = 0, effects = [], lastArgs = ["one", subject, repository];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [hooks[index], (value) => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useCallback(callback, dependencies) {
      const index = cursor++;
      if (!hooks[index] || dependencies.some((value, i) => !Object.is(value, hooks[index].dependencies[i]))) hooks[index] = { callback, dependencies };
      return hooks[index].callback;
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = hooks[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) effects.push(() => {
        previous?.cleanup?.();
        hooks[index] = { dependencies, cleanup: effect() };
      });
    },
  };
  const context = createContext({ exports: {}, AbortController, setTimeout, clearTimeout, Error,
    require: (name) => { assert.equal(name, "react"); return react; } });
  new Script(code).runInContext(context);
  return {
    render(...args) {
      if (args.length) lastArgs = [args[0], args[1], args[2] ?? repository];
      cursor = 0; effects = [];
      const result = context.exports.usePersistedStudyGoals(...lastArgs);
      for (const effect of effects) effect();
      return result;
    },
    dispose() { for (const hook of hooks) hook?.cleanup?.(); },
  };
}

function memory(initial = []) {
  let records = structuredClone(initial), revision = 0;
  const calls = [];
  return {
    calls, records: () => records, replace: (value) => { records = value; },
    repository: {
      async list(userId) { calls.push({ kind: "list", userId }); return structuredClone(records.filter((item) => item.userId === userId)); },
      async save(userId, draft) {
        calls.push({ kind: "save", userId, draft: plain(draft) });
        const saved = record(draft.scope, userId, draft.targetGpa, `revision-${++revision}`);
        records = [...records.filter((item) => item.id !== saved.id), saved];
        return structuredClone(saved);
      },
      async remove(userId, id) { calls.push({ kind: "remove", userId, id }); records = records.filter((item) => item.userId !== userId || item.id !== id); },
    },
  };
}

test("load, confirmed save and remove affect one scope and preserve other goals", async () => {
  const data = memory([record(subject), record(semester, "one", 3.4), record(subject, "two", 4)]);
  const hook = renderHook(data.repository);
  try {
    let state = hook.render();
    assert.equal(state.busy, true);
    assert.equal((await state.load()).ok, true);
    state = hook.render();
    assert.equal(state.record.targetGpa, 3);
    assert.equal(state.loaded, true);
    assert.equal((await state.save(3.67)).ok, true);
    state = hook.render();
    assert.equal(state.record.targetGpa, 3.67);
    assert.deepEqual(data.calls.find((call) => call.kind === "save").draft, { scope: subject, targetGpa: 3.67 });
    assert.equal((await state.remove()).ok, true);
    assert.equal(hook.render().record, null);
    assert.deepEqual(data.records().map((item) => [item.userId, item.targetGpa]), [["one", 3.4], ["two", 4]]);
  } finally { hook.dispose(); }
});

test("a changed goal is rejected before writing and reload is required", async () => {
  const data = memory([record()]);
  const hook = renderHook(data.repository);
  try {
    await hook.render().load();
    const editor = hook.render();
    data.replace([record(subject, "one", 4, "another-window")]);
    assert.equal((await editor.save(2)).ok, false);
    assert.equal(data.calls.some((call) => call.kind === "save"), false);
    let state = hook.render();
    assert.match(state.error, /другом окне/);
    assert.equal(state.loaded, false);
    await state.load();
    state = hook.render();
    assert.equal(state.record.targetGpa, 4);
    assert.equal((await state.save(2)).ok, true);
  } finally { hook.dispose(); }
});

test("missing saved goal is not silently recreated or reported deleted", async () => {
  const data = memory([record()]);
  const hook = renderHook(data.repository);
  try {
    await hook.render().load();
    data.replace([]);
    assert.equal((await hook.render().remove()).ok, false);
    assert.equal(data.calls.some((call) => call.kind === "remove"), false);
    await hook.render().load();
    assert.equal((await hook.render().remove()).ok, false);
    assert.match(hook.render().error, /отсутствует/);
  } finally { hook.dispose(); }
});

test("an unknown save outcome keeps the previous record and never claims success", async () => {
  const data = memory([record()]);
  data.repository.save = async () => { throw new Error("Network failed after commit"); };
  const hook = renderHook(data.repository);
  try {
    await hook.render().load();
    assert.equal((await hook.render().save(4)).ok, false);
    const state = hook.render();
    assert.equal(state.record.targetGpa, 3);
    assert.equal(state.loaded, false);
    assert.match(state.error, /Network/);
  } finally { hook.dispose(); }
});

test("a successful write followed by failed readback is not confirmed", async () => {
  const data = memory([record()]);
  const original = data.repository.save;
  data.repository.save = async (...args) => {
    const saved = await original(...args);
    data.repository.list = async () => { throw new Error("Readback unavailable"); };
    return saved;
  };
  const hook = renderHook(data.repository);
  try {
    await hook.render().load();
    assert.equal((await hook.render().save(4)).ok, false);
    assert.equal(hook.render().record.targetGpa, 3);
    assert.equal(data.records()[0].targetGpa, 4);
  } finally { hook.dispose(); }
});

test("late responses are ignored after account or semester changes", async () => {
  for (const [userId, scope] of [["two", subject], ["one", semester]]) {
    let complete;
    const repository = { list: () => new Promise((resolve) => { complete = resolve; }) };
    const hook = renderHook(repository);
    try {
      const previous = hook.render().load();
      const next = hook.render(userId, scope);
      assert.equal(next.record, null);
      complete([record()]);
      assert.equal((await previous).ok, false);
      assert.equal(hook.render().record, null);
    } finally { hook.dispose(); }
  }
});

test("foreign or duplicate goal records never enter visible state", async () => {
  for (const records of [[record(subject, "two")], [record(), record()]]) {
    const hook = renderHook({ async list() { return records; } });
    try {
      assert.equal((await hook.render().load()).ok, false);
      const state = hook.render();
      assert.equal(state.record, null);
      assert.equal(state.loaded, false);
      assert.ok(state.error);
    } finally { hook.dispose(); }
  }
});

test("late save completion after unmount cannot report success", async () => {
  const data = memory([record()]);
  let complete;
  data.repository.save = () => new Promise((resolve) => { complete = resolve; });
  const hook = renderHook(data.repository);
  await hook.render().load();
  const request = hook.render().save(4);
  // The preflight list must complete before the delayed mutation starts.
  await new Promise((resolve) => setTimeout(resolve, 0));
  hook.dispose();
  complete(record(subject, "one", 4));
  assert.equal((await request).ok, false);
});
