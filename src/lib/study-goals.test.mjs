import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = createContext({ exports: {}, require(name) { assert.ok(name in dependencies, name); return dependencies[name]; } });
  new Script(code).runInContext(context);
  return context.exports;
}
const grading = load("../components/student/integration-adapter.ts");
const weekly = load("./weekly-grading.ts", { "@/components/student/integration-adapter": grading });
const analytics = load("./learning-analytics.ts", { "@/components/student/integration-adapter": grading, "./weekly-grading": weekly });
const { minimumScoreForGoal, isValidGoalGpa, calculateSubjectGoal: subjectGoal, calculateSemesterGoal: semesterGoal } = load("./study-goals.ts", {
  "@/components/student/integration-adapter": grading, "./weekly-grading": weekly, "./learning-analytics": analytics,
});
const plain = (value) => JSON.parse(JSON.stringify(value));
const weeks = (score = null) => weekly.createEmptyWeeks().map((row) => ({ ...row, lecture: score, practice: score, srsp: score }));
const book = (score = null, rk1 = null, rk2 = null, exam = null) => ({ weeks: weeks(score), rk1, rk2, exam });
const resultOf = (rows, plan) => weekly.calculateWeeklyAssessment(rows, ...["rk1", "rk2", "exam"].map((key) => plan.assessments[key].score));
function lowerPlan(book, score) {
  return ["rk1", "rk2", "exam"].map((key) => book[key] ?? score);
}
function assertMinimalSubject(input, result) {
  assert.ok(result.plan, "a reachable goal must include a reconstructable plan");
  const exact = resultOf(result.scenario.projectedWeeks, result.plan);
  assert.equal(exact.final_score, result.plan.outcome.score);
  assert.equal(exact.grade_points, result.plan.outcome.gpa);
  assert.ok(exact.grade_points >= input.targetGpa);
  const t = result.plan.commonRequiredScore;
  if (t !== null && t > 0) {
    const below = weekly.calculateWeeklyAssessment(result.scenario.projectedWeeks, ...lowerPlan(input.gradebook, t - 1));
    assert.ok(below.grade_points < input.targetGpa, "the preceding integer common score must fail");
  }
}

test("GPA 3.4 maps to score 90 and the next attainable grade, not an invented 3.4 grade", () => {
  assert.equal(minimumScoreForGoal(3.4), 90);
  assert.equal(grading.gradePoints[grading.gradeFromScore(minimumScoreForGoal(3.4))], 3.67);
  assert.equal(minimumScoreForGoal(0), 0);
  assert.equal(minimumScoreForGoal(4), 95);
});

test("a reachable subject plan reproduces the real final calculation and the previous integer fails", () => {
  for (const score of [70, 85, 90, 100]) for (const targetGpa of [0.5, 2, 3, 3.4, 4]) {
    const input = { targetGpa, gradebook: book(score) };
    const result = subjectGoal(input);
    if (result.status === "reachable") assertMinimalSubject(input, result);
    else assert.equal(result.plan, null);
  }
});

test("saved zero controls and weekly cells are locked, not replaced by recommendations", () => {
  const input = { targetGpa: 3, gradebook: book(100, 0, null, null) };
  const result = subjectGoal(input);
  assert.equal(result.status, "reachable");
  assert.equal(result.plan.assessments.rk1.source, "saved");
  assert.equal(result.plan.assessments.rk1.score, 0);
  assertMinimalSubject(input, result);
  const partial = book(); partial.weeks[0].lecture = 0;
  const specified = subjectGoal({ targetGpa: 3, gradebook: partial, futureWeeklyScore: 100 });
  assert.equal(specified.scenario.projectedWeeks[0].lecture, 0);
  assert.equal(specified.scenario.projectedWeeks[0].practice, 100);
});

test("known RK1 and RK2 reduce the plan to an exact minimum exam at the 89.5 rounding boundary", () => {
  const input = { targetGpa: 3.4, gradebook: book(85, 100, 100, null) };
  const result = subjectGoal(input);
  assert.equal(result.status, "reachable");
  assert.equal(result.plan.commonRequiredScore, 85);
  assert.equal(result.plan.assessments.exam.score, 85);
  assert.equal(result.plan.assessments.exam.source, "recommended");
  assert.equal(result.plan.assessments.rk1.source, "saved");
  assert.equal(result.plan.assessments.rk2.source, "saved");
  assert.equal(result.plan.outcome.score, 90);
  assert.equal(weekly.calculateWeeklyAssessment(input.gradebook.weeks, 100, 100, 84).final_score, 89);
  assertMinimalSubject(input, result);
});

test("weak projected weeks require weekly improvement even when perfect future marks could reach the goal", () => {
  const input = book(); input.weeks[0] = { week_number: 1, lecture: 0, practice: 0, srsp: 0 };
  const result = subjectGoal({ targetGpa: 3.4, gradebook: input });
  assert.equal(result.status, "needs_weekly_improvement");
  assert.ok(result.bestPossible.gpa >= 3.4);
  assert.ok(result.scenarioMaximum.gpa < 3.4);
  assert.equal(result.plan, null);
});

test("absolute impossibility never fabricates a plan or changes saved controls", () => {
  const result = subjectGoal({ targetGpa: 3.4, gradebook: book(100, 0, null, null) });
  assert.equal(result.status, "unreachable");
  assert.equal(result.bestPossible.score, 85);
  assert.equal(result.plan, null);
});

test("no complete observations stay insufficient, including a zero GPA target", () => {
  for (const targetGpa of [0, 3.4]) {
    const result = subjectGoal({ targetGpa, gradebook: book() });
    assert.equal(result.status, "insufficient_data");
    assert.equal(result.scenario.basis, "unavailable");
    assert.equal(result.scenario.observedWeeks, 0);
    assert.equal(result.scenario.unknownWeeklyMarks, 45);
    assert.equal(result.actual, null); assert.equal(result.forecast, null);
    assert.equal(result.scenarioMaximum, null); assert.equal(result.plan, null);
  }
  const partial = book(); partial.weeks[0].lecture = 0;
  assert.equal(subjectGoal({ targetGpa: 3, gradebook: partial }).status, "insufficient_data");
});

test("only complete actual grades are achieved; pending inputs remain a conditional plan", () => {
  const complete = subjectGoal({ targetGpa: 4, gradebook: book(100, 100, 100, 100) });
  assert.equal(complete.status, "achieved"); assert.equal(complete.plan, null);
  const pending = subjectGoal({ targetGpa: 4, gradebook: book(100, 100, 100, null) });
  assert.equal(pending.status, "reachable"); assert.equal(pending.actual, null);
  assertMinimalSubject({ targetGpa: 4, gradebook: book(100, 100, 100, null) }, pending);
  const finishedLow = subjectGoal({ targetGpa: 3.4, gradebook: book(80, 80, 80, 80) });
  assert.equal(finishedLow.status, "unreachable"); assert.equal(finishedLow.plan, null);
});

test("the goal scenario reuses the existing last-eight-week forecast without overwriting saved cells", () => {
  const input = book();
  for (let i = 0; i < 10; i++) input.weeks[i] = { ...input.weeks[i], lecture: i < 2 ? 100 : 40 + i * 3, practice: 45 + i * 2, srsp: 50 + i };
  input.weeks[10].lecture = 0;
  const expected = analytics.forecastSubject(input.weeks, input.rk1, input.rk2, input.exam);
  const result = subjectGoal({ targetGpa: 3, gradebook: input });
  assert.equal(result.scenario.basis, "trend_last_8");
  assert.deepEqual(plain(result.scenario.projectedWeeks), plain(expected.projectedWeeks));
  assert.deepEqual(plain(result.forecast), { score: expected.score, grade: expected.grade, gpa: expected.gpa });
  assert.equal(result.scenario.projectedWeeks[10].lecture, 0);
});

test("specified future weekly marks are an explicit scenario while the automatic forecast stays unchanged", () => {
  const input = book(); input.weeks[0] = { week_number: 1, lecture: 60, practice: 60, srsp: 60 };
  const automatic = analytics.forecastSubject(input.weeks, null, null, null);
  const result = subjectGoal({ targetGpa: 3.4, gradebook: input, futureWeeklyScore: 100 });
  assert.equal(result.scenario.basis, "specified_average");
  assert.equal(result.scenario.specifiedWeeklyScore, 100);
  assert.equal(result.forecast.score, automatic.score);
  assert.equal(result.scenario.projectedWeeks[0].lecture, 60);
  assert.equal(result.scenario.projectedWeeks[14].lecture, 100);
});

test("semester plans weight completed and planned grades by all saved credits", () => {
  const subjects = [{ id: "completed", credits: 3, kind: "completed", grade: "B+" },
    { id: "planned", credits: 2, kind: "weekly", gradebook: book(100) }];
  const result = semesterGoal({ targetGpa: 3.4, subjects });
  assert.equal(result.status, "reachable");
  assert.equal(result.totalCredits, 5); assert.equal(result.subjectCount, 2);
  assert.ok(result.plan.gpa >= 3.4);
  const plan = result.plan.subjects.find((item) => item.subjectId === "planned");
  const actual = resultOf(subjects[1].gradebook.weeks, plan.plan);
  const weighted = (3.33 * 3 + actual.grade_points * 2) / 5;
  assert.ok(Math.abs(weighted - result.plan.gpa) < 1e-12);
  assert.equal(result.plan.subjects[0].outcome.gpa, 3.33);
  assert.equal(result.plan.subjects[0].plan, null);
  const t = result.plan.commonRequiredScore;
  assert.ok(t > 0);
  const below = weekly.calculateWeeklyAssessment(subjects[1].gradebook.weeks, t-1, t-1, t-1);
  assert.ok((3.33 * 3 + below.grade_points * 2) / 5 < 3.4);
});

test("an unknown subject is never dropped to inflate a semester forecast or claim achievement", () => {
  const result = semesterGoal({ targetGpa: 3.4, subjects: [
    { id: "complete", credits: 3, kind: "completed", grade: "A" },
    { id: "unknown", credits: 2, kind: "weekly", gradebook: book() },
  ] });
  assert.equal(result.status, "insufficient_data");
  assert.equal(result.totalCredits, 5); assert.equal(result.subjectCount, 2);
  assert.equal(result.actualGpa, null); assert.equal(result.forecastGpa, null);
  assert.equal(result.scenarioMaximumGpa, null); assert.equal(result.plan, null);
  assert.deepEqual(plain(result.unavailableSubjectIds), ["unknown"]);
});

test("all unknown semester subjects retain their credits and stay insufficient rather than zero", () => {
  const subjects = [{ id: "a", credits: 3, kind: "weekly", gradebook: book() }, { id: "b", credits: 2, kind: "weekly", gradebook: book() }];
  for (const targetGpa of [0, 3.4]) {
    const result = semesterGoal({ targetGpa, subjects });
    assert.equal(result.status, "insufficient_data");
    assert.equal(result.totalCredits, 5); assert.equal(result.subjectCount, 2);
    assert.equal(result.actualGpa, null); assert.equal(result.forecastGpa, null);
    assert.deepEqual(plain(result.unavailableSubjectIds), ["a", "b"]);
    assert.equal(result.plan, null);
  }
});

test("one shared semester recommendation reconstructs every weekly subject and is globally minimal", () => {
  const subjects = [{ id: "a", credits: 3, kind: "weekly", gradebook: book(90, 80, null, null) },
    { id: "b", credits: 2, kind: "weekly", gradebook: book(100, null, 85, null) }];
  const result = semesterGoal({ targetGpa: 3.4, subjects });
  assert.equal(result.status, "reachable");
  const total = result.plan.subjects.reduce((sum, planned, index) => {
    const exact = resultOf(subjects[index].gradebook.weeks, planned.plan);
    assert.equal(exact.grade_points, planned.outcome.gpa);
    return sum + exact.grade_points * subjects[index].credits;
  }, 0) / 5;
  assert.ok(total >= 3.4); assert.ok(Math.abs(total - result.plan.gpa) < 1e-12);
  const t = result.plan.commonRequiredScore;
  assert.ok(t > 0);
  const below = subjects.reduce((sum, subject) => sum + subject.credits * weekly.calculateWeeklyAssessment(
    subject.gradebook.weeks, ...lowerPlan(subject.gradebook, t - 1)).grade_points, 0) / 5;
  assert.ok(below < 3.4);
});

test("a completed semester uses exact weighted grade points and has no hypothetical plan", () => {
  const subjects = [{ id: "a", credits: 3, kind: "completed", grade: "A" }, { id: "b", credits: 2, kind: "completed", grade: "B" }];
  const result = semesterGoal({ targetGpa: 3.4, subjects });
  assert.equal(result.actualGpa, 3.6); assert.equal(result.status, "achieved"); assert.equal(result.plan, null);
  assert.equal(semesterGoal({ targetGpa: 3.61, subjects }).status, "unreachable");
  assert.equal(semesterGoal({ targetGpa: 0, subjects: [] }).status, "insufficient_data");
});

test("invalid targets, duplicate weeks, malformed controls and invalid scenarios are rejected", () => {
  for (const target of [-1, 4.01, 3.401, NaN, Infinity, "3.4", null]) {
    assert.equal(isValidGoalGpa(target), false);
    assert.throws(() => subjectGoal({ targetGpa: target, gradebook: book() }));
    assert.throws(() => semesterGoal({ targetGpa: target, subjects: [] }));
  }
  for (const mutate of [(value) => { value.weeks[14].week_number = 1; }, (value) => value.weeks.pop(),
    (value) => { value.weeks[0].lecture = -1; }, (value) => { value.rk1 = undefined; }, (value) => { value.exam = 101; }]) {
    const value = book(); mutate(value);
    assert.throws(() => subjectGoal({ targetGpa: 3, gradebook: value }));
  }
  for (const futureWeeklyScore of [-1, 101, NaN, "90"]) assert.throws(() => subjectGoal({ targetGpa: 3, gradebook: book(), futureWeeklyScore }));
});

test("semester validation rejects bad credits, duplicate subject IDs and unsupported grades", () => {
  const subject = { id: "a", credits: 3, kind: "completed", grade: "A" };
  for (const credits of [0, -1, 1.5, NaN, Infinity, "3", Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => semesterGoal({ targetGpa: 3, subjects: [{ ...subject, credits }] }));
  }
  assert.throws(() => semesterGoal({ targetGpa: 3, subjects: [subject, subject] }));
  assert.throws(() => semesterGoal({ targetGpa: 3, subjects: [{ ...subject, id: " " }] }));
  assert.throws(() => semesterGoal({ targetGpa: 3, subjects: [{ ...subject, grade: "Z" }] }));
});

test("all goal calculations preserve frozen caller inputs and row order", () => {
  function freeze(value) { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
  const input = { targetGpa: 3.4, gradebook: book(90, 0, null, null) };
  input.gradebook.weeks.reverse();
  const before = JSON.stringify(input); freeze(input);
  subjectGoal(input);
  assert.equal(JSON.stringify(input), before);
  const semester = freeze({ targetGpa: 3.4, subjects: [{ id: "a", credits: 3, kind: "completed", grade: "A" },
    { id: "b", credits: 2, kind: "weekly", gradebook: book(80) }] });
  assert.doesNotThrow(() => semesterGoal(semester));
});
