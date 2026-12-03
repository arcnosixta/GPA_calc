import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = createContext({ exports: {}, require: (name) => { if (!(name in dependencies)) throw new Error(`Unknown import ${name}`); return dependencies[name]; } });
  new Script(compiled).runInContext(context);
  return context.exports;
}
const grading = load("../components/student/integration-adapter.ts");
const weekly = load("./weekly-grading.ts", { "@/components/student/integration-adapter": grading });
const { calculateWeeklyProgress } = load("./weekly-progress.ts", { "./weekly-grading": weekly });
const subjects = [{ id: "a", semester: 5, credits: 3 }, { id: "b", semester: 5, credits: 2 }];
const books = subjects.map((subject) => ({ student_subject_id: subject.id, rk1: null, rk2: null, exam: null }));
function weeks(id, score) { return weekly.createEmptyWeeks().map((row) => ({ ...row, student_subject_id: id, ...(row.week_number === 1 ? { lecture: score, practice: score, srsp: score } : {}) })); }

test("weekly GPA weights actual weekly grades by saved subject credits", () => {
  const points = calculateWeeklyProgress(subjects, books, [...weeks("a", 100), ...weeks("b", 80)], 5);
  assert.equal(points[0].gpa, 3.6);
  assert.equal(points[0].subjects, 2);
  assert.equal(points[0].credits, 5);
  assert.equal(points[1].gpa, null);
});
test("zero and F count while a missing component excludes the incomplete subject", () => {
  const incomplete = weeks("b", 100).map((row) => row.week_number === 1 ? { ...row, srsp: null } : row);
  const points = calculateWeeklyProgress(subjects, books, [...weeks("a", 0), ...incomplete], 5);
  assert.equal(points[0].gpa, 0);
  assert.equal(points[0].subjects, 1);
  assert.equal(points[0].credits, 3);
});
test("standalone RK and session points are separate from weekly and final grades", () => {
  const known = [{ ...books[0], rk1: 100, rk2: 80, exam: 70 }];
  const points = calculateWeeklyProgress(subjects, known, [], 5);
  assert.equal(points.length, 18);
  assert.equal(points[6].label, "Неделя 7");
  assert.equal(points[7].label, "РК1");
  assert.equal(points[7].gpa, 4);
  assert.equal(points[8].label, "Неделя 8");
  assert.equal(points[15].label, "Неделя 15");
  assert.equal(points[16].gpa, 3);
  assert.equal(points[17].gpa, 2.33);
  assert.equal(points[0].gpa, null);
});
test("another semester, missing book and missing credits never enter a period", () => {
  const input = [...subjects, { id: "other-semester", semester: 6, credits: 30 }, { id: "unassigned", semester: 5, credits: null }];
  const allBooks = [...books, { student_subject_id: "other-semester", rk1: 100, rk2: 100, exam: 100 }, { student_subject_id: "unassigned", rk1: 100, rk2: 100, exam: 100 }];
  const points = calculateWeeklyProgress(input, allBooks, [...weeks("a", 100), ...weeks("other-semester", 0), ...weeks("unassigned", 0)], 5);
  assert.equal(points[0].gpa, 4);
  assert.equal(points[0].credits, 3);
  assert.equal(calculateWeeklyProgress(input, [], weeks("a", 100), 5)[0].gpa, null);
});
