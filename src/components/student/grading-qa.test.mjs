import assert from "node:assert/strict";
import { test } from "node:test";
import { browser } from "../../lib/browser-test-runtime.mjs";

const studentPath = "src/components/student/";
const emptyScores = { rk1: null, rk2: null, exam: null };

// Приказ № 595, приложение 1 к Типовым правилам деятельности ОВПО.
// https://www.gov.kz/org/control/documents/details/39111?lang=ru
const officialScale = [
  ["A", 95, 100, 4],
  ["A−", 90, 94, 3.67],
  ["B+", 85, 89, 3.33],
  ["B", 80, 84, 3],
  ["B−", 75, 79, 2.67],
  ["C+", 70, 74, 2.33],
  ["C", 65, 69, 2],
  ["C−", 60, 64, 1.67],
  ["D+", 55, 59, 1.33],
  ["D", 50, 54, 1],
  ["FX", 25, 49, 0.5],
  ["F", 0, 24, 0],
];

test("границы, баллы и зачёт кредитов соответствуют опубликованной шкале", () => {
  const { gradeFromScore, gradeOptions, gradePoints, earnsCredits } = browser().loadProject(studentPath + "integration-adapter.ts");

  assert.deepEqual([...gradeOptions], officialScale.map(([grade]) => grade));
  for (const [grade, minimum, maximum, points] of officialScale) {
    assert.equal(gradeFromScore(minimum), grade, `${minimum}%`);
    assert.equal(gradeFromScore(maximum), grade, `${maximum}%`);
    assert.equal(gradePoints[grade], points, grade);
    assert.equal(earnsCredits(grade), grade !== "FX" && grade !== "F", grade);
  }
  assert.equal(earnsCredits(null), false);
  for (const invalid of [-1, 101, 94.5, NaN, Infinity, "95", null]) {
    assert.equal(gradeFromScore(invalid), null, String(invalid));
  }
});

test("итоговая оценка учитывает оба РК и экзамен с весами 30/30/40", () => {
  const { calculateAssessmentResult } = browser().loadProject(studentPath + "integration-adapter.ts");
  const cases = [
    [{ rk1: 0, rk2: 0, exam: 0 }, { score: 0, grade: "F" }],
    [{ rk1: 0, rk2: 0, exam: 1e-7 }, { score: 0, grade: "F" }],
    [{ rk1: 100, rk2: 0, exam: 0 }, { score: 30, grade: "FX" }],
    [{ rk1: 0, rk2: 100, exam: 0 }, { score: 30, grade: "FX" }],
    [{ rk1: 0, rk2: 0, exam: 100 }, { score: 40, grade: "FX" }],
    [{ rk1: 0, rk2: 0, exam: 30 }, { score: 12, grade: "F" }],
    [{ rk1: 4.1, rk2: 66.1, exam: 8.59 }, { score: 24, grade: "F" }],
    [{ rk1: 4.1, rk2: 66.1, exam: 8.6 }, { score: 25, grade: "FX" }],
    [{ rk1: 4.1, rk2: 66.1, exam: 8.61 }, { score: 25, grade: "FX" }],
    [{ rk1: 80, rk2: 90, exam: 100 }, { score: 91, grade: "A−" }],
    [{ rk1: 88.5, rk2: 88.5, exam: 91 }, { score: 90, grade: "A−" }],
    [{ rk1: 100, rk2: 100, exam: 100 }, { score: 100, grade: "A" }],
  ];
  for (const [scores, expected] of cases) {
    assert.deepEqual({ ...calculateAssessmentResult(scores) }, expected);
  }
});

test("итог появляется только с тремя допустимыми баллами", () => {
  const { calculateAssessmentResult } = browser().loadProject(studentPath + "integration-adapter.ts");
  const scores = { rk1: 0, rk2: 0, exam: 30 };

  assert.equal(calculateAssessmentResult(), null);
  assert.equal(calculateAssessmentResult(emptyScores), null);
  for (const field of Object.keys(scores)) {
    for (const invalid of [null, undefined, -1, 101, "0", "", NaN, Infinity]) {
      assert.equal(calculateAssessmentResult({ ...scores, [field]: invalid }), null, `${field}: ${invalid}`);
    }
  }
});

test("практика и СРСП дают РК без промежуточного округления", () => {
  const { calculateAssessmentResult, effectiveAssessmentRk } = browser().loadProject(studentPath + "integration-adapter.ts");
  const scores = { rk1: null, rk2: null, exam: 15.25, practice_rk1: 0, srsp_rk1: 1, practice_rk2: 60, srsp_rk2: 61 };
  assert.deepEqual({ ...effectiveAssessmentRk(scores) }, { rk1: 0.5, rk2: 60.5 });
  assert.deepEqual({ ...calculateAssessmentResult(scores) }, { score: 24, grade: "F" });
  const boundary = { ...scores, practice_rk1: 4, srsp_rk1: 4.2, practice_rk2: 66, srsp_rk2: 66.2, exam: 8.6 };
  assert.deepEqual({ ...calculateAssessmentResult(boundary) }, { score: 25, grade: "FX" });
});

test("неполная новая пара не подменяется старым РК; две пустоты восстанавливают старый РК", () => {
  const { calculateAssessmentResult, effectiveAssessmentRk, sameAssessmentScores } = browser().loadProject(studentPath + "integration-adapter.ts");
  const legacy = { rk1: 80, rk2: 90, exam: 100 };
  const empty = { ...legacy, practice_rk1: null, srsp_rk1: null, practice_rk2: null, srsp_rk2: null };
  assert.deepEqual({ ...calculateAssessmentResult(empty) }, { score: 91, grade: "A−" });
  assert.equal(sameAssessmentScores(legacy, empty), true);
  for (const field of ["practice_rk1", "srsp_rk1", "practice_rk2", "srsp_rk2"]) {
    const partial = { ...empty, [field]: 0 };
    assert.equal(calculateAssessmentResult(partial), null);
    assert.equal(sameAssessmentScores(partial, legacy), false);
  }
  assert.deepEqual({ ...effectiveAssessmentRk({ ...empty, practice_rk1: 0, srsp_rk1: 0 }) }, { rk1: 0, rk2: 90 });
  assert.deepEqual({ ...calculateAssessmentResult({ ...empty, practice_rk1: 0, srsp_rk1: 0, practice_rk2: 0, srsp_rk2: 0, exam: 0 }) }, { score: 0, grade: "F" });
});

test("неверные компоненты не дают итоговой оценки", () => {
  const { calculateAssessmentResult } = browser().loadProject(studentPath + "integration-adapter.ts");
  const scores = { rk1: 100, rk2: 100, exam: 100, practice_rk1: 100, srsp_rk1: 100, practice_rk2: 100, srsp_rk2: 100 };
  for (const field of ["practice_rk1", "srsp_rk1", "practice_rk2", "srsp_rk2"]) {
    for (const invalid of [-1, 101, NaN, Infinity, "100", null]) assert.equal(calculateAssessmentResult({ ...scores, [field]: invalid }), null);
  }
});
