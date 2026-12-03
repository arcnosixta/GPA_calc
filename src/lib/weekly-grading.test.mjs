import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = createContext({ exports: {}, require: (name) => {
    assert.ok(name in dependencies, name); return dependencies[name];
  } });
  new Script(compiled).runInContext(context);
  return context.exports;
}
const grading = load("../components/student/integration-adapter.ts");
const { createEmptyWeeks, isValidWeeklyRows, calculateWeeklyAssessment: calculate } = load("./weekly-grading.ts", { "@/components/student/integration-adapter": grading });
const fill = (score) => createEmptyWeeks().map((row) => ({ ...row, lecture: score, practice: score, srsp: score }));

test("complete zero and maximum records produce the existing grade scale", () => {
  const zero = calculate(fill(0), 0, 0, 0);
  assert.equal(zero.final_score, 0); assert.equal(zero.grade, "F"); assert.equal(zero.grade_points, 0);
  const max = calculate(fill(100), 100, 100, 100);
  assert.equal(max.final_score, 100); assert.equal(max.grade, "A"); assert.equal(max.grade_points, 4);
});

test("missing is unknown, including each of all 48 required input positions", () => {
  assert.equal(calculate(createEmptyWeeks(), null, null, null).final_score, null);
  for (let i = 0; i < 48; i++) {
    const rows = fill(100), standalone = [100, 100, 100];
    if (i < 45) rows[Math.floor(i / 3)][["lecture", "practice", "srsp"][i % 3]] = null;
    else standalone[i - 45] = null;
    assert.equal(calculate(rows, ...standalone).final_score, null, `missing position ${i}`);
  }
  const partial = createEmptyWeeks(); partial[0].lecture = 0;
  assert.equal(calculate(partial, 0, 0, 0).weekly[0].score, null);
  assert.equal(calculate(partial, 0, 0, 0).period1.lecture.score, null);
});

test("first period needs seven category entries, 21 weekly marks and a separate RK", () => {
  const rows = createEmptyWeeks();
  for (const row of rows.slice(0, 7)) row.lecture = 70;
  let value = calculate(rows, 60, null, null);
  assert.equal(value.period1.lecture.average, 70);
  assert.equal(value.period1.overall.average, null); assert.equal(value.half1, null);
  for (const row of rows.slice(0, 7)) { row.practice = 80; row.srsp = 90; }
  value = calculate(rows, 60, null, null);
  assert.equal(value.period1.overall.average, 80); assert.equal(value.half1, 70);
  assert.equal(value.standalone.rk1.average, 60); assert.equal(value.period1.practice.average, 80);
  assert.equal(value.half2, null); assert.equal(value.final_score, null);
});

test("standalone controls are distinct from period and weekly GPA", () => {
  const value = calculate(fill(80), 60, 100, 90);
  assert.equal(value.half1, 70); assert.equal(value.half2, 90);
  assert.equal(value.final_score, 84); assert.equal(value.grade, "B");
  assert.equal(value.weekly[0].grade_points, 3);
  assert.equal(value.standalone.rk1.grade_points, 1.67);
  assert.equal(value.period1.half.grade_points, 2.33);
});

test("seven-week and eight-week periods preserve equal contributions with asymmetric marks", () => {
  const firstHigh = createEmptyWeeks().map((row) => ({ ...row, lecture: row.week_number <= 7 ? 100 : 0, practice: row.week_number <= 7 ? 100 : 0, srsp: row.week_number <= 7 ? 100 : 0 }));
  const secondHigh = firstHigh.map((row) => ({ ...row, lecture: 100 - row.lecture, practice: 100 - row.practice, srsp: 100 - row.srsp }));
  const first = calculate(firstHigh, 0, 0, 0), second = calculate(secondHigh, 0, 0, 0);
  assert.equal(first.period1.overall.average, 100); assert.equal(first.period2.overall.average, 0);
  assert.equal(second.period1.overall.average, 0); assert.equal(second.period2.overall.average, 100);
  assert.equal(first.final_score, 15); assert.equal(second.final_score, 15);
  assert.equal(calculate(firstHigh, 100, 0, 0).final_score, 30);
  assert.equal(calculate(secondHigh, 0, 100, 0).final_score, 30);
});

test("final decimal half boundaries round once without rounded halves", () => {
  const value = calculate(fill(49.9), 49.9, 49.9, 51.4);
  assert.equal(value.final_score, 51);
  const boundary = calculate(fill(24.5), 24.5, 24.5, 24.5);
  assert.equal(boundary.final_score, 25); assert.equal(boundary.grade, "FX");
  const week = fill(0); week[0] = { week_number: 1, lecture: 24.4, practice: 24.5, srsp: 24.6 };
  assert.equal(calculate(week, 0, 0, 0).weekly[0].score, 25);
});

test("a decimal just below 74.5 does not round up through intermediate division", () => {
  const rows = fill(0);
  rows[0].lecture = 0.09999999999999999;
  rows[0].practice = 69.9;
  for (let i = 2; i < 9; i++) rows[Math.floor(i / 3)][["lecture", "practice", "srsp"][i % 3]] = 80;
  const below = calculate(rows, 100, 100, 100);
  assert.equal(below.final_score, 74); assert.equal(below.grade, "C+");
  rows[0].lecture = 0.1;
  const exact = calculate(rows, 100, 100, 100);
  assert.equal(exact.final_score, 75); assert.equal(exact.grade, "B−");
});

test("1000 decimal fixtures match an independent integer formula", () => {
  let seed = 2387;
  const next = () => { seed = (seed * 48271) % 2147483647; return seed % 1001; };
  for (let sample = 0; sample < 1000; sample++) {
    const tenths = Array.from({ length: 48 }, next);
    const rows = createEmptyWeeks().map((row, i) => ({ ...row, lecture: tenths[i * 3] / 10, practice: tenths[i * 3 + 1] / 10, srsp: tenths[i * 3 + 2] / 10 }));
    const numerator = 8 * tenths.slice(0, 21).reduce((sum, value) => sum + value, 0) + 7 * tenths.slice(21, 45).reduce((sum, value) => sum + value, 0) + 168 * (tenths[45] + tenths[46]) + 448 * tenths[47];
    const expected = Math.floor((numerator + 5600) / 11200);
    assert.equal(calculate(rows, ...tenths.slice(45).map((n) => n / 10)).final_score, expected, `sample ${sample}`);
  }
});

test("row identity validation rejects duplicates, missing entries and invalid scores", () => {
  assert.equal(isValidWeeklyRows(fill(0)), true);
  assert.equal(isValidWeeklyRows(fill(0).reverse()), true);
  const duplicate = fill(0); duplicate[13].week_number = 1;
  assert.equal(isValidWeeklyRows(duplicate), false);
  assert.equal(calculate(duplicate, 100, 100, 100).final_score, null);
  for (const invalid of [undefined, NaN, Infinity, -1, 101, "20"]) {
    const rows = fill(0); rows[0].lecture = invalid;
    assert.equal(isValidWeeklyRows(rows), false);
  }
});
