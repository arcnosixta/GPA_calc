import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = createContext({ exports: {}, require(name) { assert.ok(name in dependencies, name); return dependencies[name]; } });
  new Script(code).runInContext(context);
  return context.exports;
}
const grading = load("./integration-adapter.ts");
const weekly = load("../../lib/weekly-grading.ts", { "@/components/student/integration-adapter": grading });
const analytics = load("../../lib/learning-analytics.ts", { "@/components/student/integration-adapter": grading, "./weekly-grading": weekly });
const goals = load("../../lib/study-goals.ts", { "@/components/student/integration-adapter": grading, "./weekly-grading": weekly, "./learning-analytics": analytics });
const ui = load("./study-goal-ui.ts", { "@/lib/study-goals": goals, "@/lib/weekly-grading": weekly });
const plain = (value) => JSON.parse(JSON.stringify(value));

test("GPA text distinguishes empty and malformed values from a real zero", () => {
  for (const value of ["", " ", "1e0", "0x2", "3,4.0", "NaN", "4.01", "-1", "3.401", "3.400"]) assert.equal(ui.parseGoalInput(value), null, value);
  for (const [value, expected] of [["0", 0], [" 3,40 ", 3.4], ["3.40", 3.4], ["4", 4]]) assert.equal(ui.parseGoalInput(value), expected);
});

test("optional weekly scenario does not silently coerce blank input into zero", () => {
  assert.equal(ui.parseWeeklyScenario(" "), undefined);
  assert.equal(ui.parseWeeklyScenario("0"), 0);
  assert.equal(ui.parseWeeklyScenario("85,5"), 85.5);
  for (const value of ["101", "-1", "1e2", "no", "1,2,3"]) assert.equal(ui.parseWeeklyScenario(value), null);
});

test("adapter preserves partial facts, saved zero, all credits and completed subjects", () => {
  const subjects = [
    { id: "personal-one", title: "One", credits: 5, semester: 1, grade: null },
    { id: "personal-two", title: "Two", credits: 7, semester: 1, grade: null },
    { id: "personal-three", title: "Three", credits: 3, semester: 1, grade: "A" },
  ];
  const books = [{ student_subject_id: "personal-one", rk1: 0, rk2: null, exam: null }];
  const weeks = [{ student_subject_id: "personal-one", week_number: 1, lecture: 0, practice: 80, srsp: null }];
  for (const list of [subjects, books, weeks]) { list.forEach(Object.freeze); Object.freeze(list); }
  const before = JSON.stringify({ subjects, books, weeks });
  const inputs = ui.goalSubjects(subjects, books, weeks);
  assert.equal(inputs.length, 3);
  assert.equal(inputs[0].gradebook.rk1, 0);
  assert.deepEqual(plain(inputs[0].gradebook.weeks[0]), { week_number: 1, lecture: 0, practice: 80, srsp: null });
  assert.equal(inputs[1].gradebook.weeks.length, 15);
  assert.equal(inputs[1].gradebook.weeks[0].lecture, null);
  assert.equal(inputs[2].kind, "completed");
  const result = goals.calculateSemesterGoal({ targetGpa: 3, subjects: inputs });
  assert.equal(result.totalCredits, 15);
  assert.equal(result.status, "insufficient_data");
  assert.equal(result.forecastGpa, null);
  assert.equal(JSON.stringify({ subjects, books, weeks }), before);
});

test("missing credits are rejected, never removed to inflate a semester GPA", () => {
  const inputs = ui.goalSubjects([{ id: "personal", credits: 0, title: "Unknown credits", semester: 1, grade: "A" }], [], []);
  assert.equal(inputs.length, 1);
  assert.throws(() => goals.calculateSemesterGoal({ targetGpa: 3, subjects: inputs }), /кредиты/);
});

test("scope keys separate year, semester, subject and scope kind", () => {
  const scopes = [
    { kind: "semester", academicYearId: "2026-2027", semester: 1 },
    { kind: "semester", academicYearId: "2026-2027", semester: 2 },
    { kind: "semester", academicYearId: "2025-2026", semester: 1 },
    { kind: "subject", studentSubjectId: "personal-one" },
    { kind: "subject", studentSubjectId: "personal-two" },
  ];
  assert.equal(new Set(scopes.map(ui.goalScopeKey)).size, scopes.length);
  assert.equal(ui.goalScopeKey(scopes[0]), ui.goalScopeKey({ semester: 1, academicYearId: "2026-2027", kind: "semester" }));
});

test("each contract status has distinct explanatory text", () => {
  assert.equal(new Set(Object.values(ui.goalStatusText).map((item) => item.title)).size, 5);
  assert.match(ui.goalStatusText.needs_weekly_improvement.description, /текущем недельном сценарии/);
  assert.match(ui.goalStatusText.unreachable.description, /всех неизвестных полях/);
});
