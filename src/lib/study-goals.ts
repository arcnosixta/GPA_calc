import { gradeFromScore, gradePoints, isAssessmentScore } from "@/components/student/integration-adapter";
import { forecastSubject } from "./learning-analytics";
import { calculateWeeklyAssessment, isValidWeeklyRows, weeklyCategories, type WeeklyRow } from "./weekly-grading";
import type { Grade } from "./types";

export const STUDY_GOAL_BASIS = "study_goal_v1" as const;
export const goalAssessmentKeys = ["rk1", "rk2", "exam"] as const;
export type GoalAssessmentKey = typeof goalAssessmentKeys[number];
export type GoalAssessments = Record<GoalAssessmentKey, number | null>;
export type GoalGradebook = GoalAssessments & { weeks: WeeklyRow[] };
export type StudyGoalStatus = "achieved" | "reachable" | "needs_weekly_improvement" | "unreachable" | "insufficient_data";
export type GoalOutcome = { score: number | null; grade: Grade; gpa: number };
export type GoalScenario = {
  basis: "actual_weeks" | "trend_last_8" | "specified_average" | "unavailable";
  observedWeeks: number;
  unknownWeeklyMarks: number;
  specifiedWeeklyScore: number | null;
  projectedWeeks: WeeklyRow[] | null;
};
export type GoalPlan = {
  assessments: Record<GoalAssessmentKey, { source: "saved" | "recommended"; score: number }>;
  commonRequiredScore: number | null;
  outcome: GoalOutcome;
};
export type SubjectGoalInput = { targetGpa: number; gradebook: GoalGradebook; futureWeeklyScore?: number };
export type SubjectGoalResult = {
  basis: typeof STUDY_GOAL_BASIS;
  targetGpa: number;
  requiredFinalScore: number;
  status: StudyGoalStatus;
  actual: GoalOutcome | null;
  forecast: GoalOutcome | null;
  bestPossible: GoalOutcome;
  scenarioMaximum: GoalOutcome | null;
  scenario: GoalScenario;
  plan: GoalPlan | null;
};
export type SemesterGoalSubject = { id: string; credits: number } & (
  { kind: "weekly"; gradebook: GoalGradebook; futureWeeklyScore?: number }
  | { kind: "completed"; grade: Grade }
);
export type SemesterGoalInput = { targetGpa: number; subjects: readonly SemesterGoalSubject[] };
export type SemesterGoalResult = {
  basis: typeof STUDY_GOAL_BASIS;
  targetGpa: number;
  status: StudyGoalStatus;
  totalCredits: number;
  subjectCount: number;
  actualGpa: number | null;
  forecastGpa: number | null;
  bestPossibleGpa: number | null;
  scenarioMaximumGpa: number | null;
  unavailableSubjectIds: string[];
  plan: { commonRequiredScore: number | null; gpa: number; subjects: { subjectId: string; outcome: GoalOutcome; plan: GoalPlan | null }[] } | null;
};

export function isValidGoalGpa(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 4 && Number(value.toFixed(2)) === value;
}

function validateTarget(target: number) {
  if (!isValidGoalGpa(target)) throw new RangeError("Цель GPA должна быть от 0 до 4 с точностью до двух знаков.");
}

export function minimumScoreForGoal(targetGpa: number): number {
  validateTarget(targetGpa);
  for (let score = 0; score <= 100; score++) {
    const grade = gradeFromScore(score);
    if (grade !== null && gradePoints[grade] >= targetGpa) return score;
  }
  throw new RangeError("Цель GPA недоступна в шкале оценивания.");
}

function outcome(weeks: WeeklyRow[], scores: GoalAssessments): GoalOutcome | null {
  const result = calculateWeeklyAssessment(weeks, scores.rk1, scores.rk2, scores.exam);
  return result.final_score === null || result.grade === null || result.grade_points === null ? null
    : { score: result.final_score, grade: result.grade, gpa: result.grade_points };
}

function fillWeeks(weeks: WeeklyRow[], value: number) {
  return weeks.map((row) => ({ ...row, lecture: row.lecture ?? value, practice: row.practice ?? value, srsp: row.srsp ?? value }));
}

function fillAssessments(book: GoalGradebook, value: number): Record<GoalAssessmentKey, number> {
  return { rk1: book.rk1 ?? value, rk2: book.rk2 ?? value, exam: book.exam ?? value };
}

function firstSufficientScore(sufficient: (score: number) => boolean): number | null {
  if (!sufficient(100)) return null;
  let low = 0, high = 100;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sufficient(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

function prepareSubject(book: GoalGradebook, futureWeeklyScore?: number) {
  if (!book || !isValidWeeklyRows(book.weeks) || !goalAssessmentKeys.every((key) => book[key] === null || isAssessmentScore(book[key])) ||
    (futureWeeklyScore !== undefined && !isAssessmentScore(futureWeeklyScore))) {
    throw new RangeError("Проверьте 15 недель и баллы РК/сессии: от 0 до 100, пустое значение — null.");
  }
  const weeks = [...book.weeks].sort((a, b) => a.week_number - b.week_number).map((row) => ({ ...row }));
  const unknownWeeklyMarks = weeks.reduce((count, row) => count + weeklyCategories.filter((key) => row[key] === null).length, 0);
  const predicted = forecastSubject(weeks, book.rk1, book.rk2, book.exam);
  const projectedWeeks = unknownWeeklyMarks === 0 ? weeks : futureWeeklyScore !== undefined ? fillWeeks(weeks, futureWeeklyScore) : predicted?.projectedWeeks ?? null;
  const scenario: GoalScenario = {
    basis: unknownWeeklyMarks === 0 ? "actual_weeks" : futureWeeklyScore !== undefined ? "specified_average" : predicted ? "trend_last_8" : "unavailable",
    observedWeeks: weeks.filter((row) => weeklyCategories.every((key) => row[key] !== null)).length,
    unknownWeeklyMarks,
    specifiedWeeklyScore: unknownWeeklyMarks > 0 && futureWeeklyScore !== undefined ? futureWeeklyScore : null,
    projectedWeeks,
  };
  const pending = goalAssessmentKeys.some((key) => book[key] === null);
  const evaluate = (score: number) => projectedWeeks === null ? null : outcome(projectedWeeks, fillAssessments(book, score));
  const actual = outcome(weeks, book);
  const bestPossible = outcome(fillWeeks(weeks, 100), fillAssessments(book, 100))!;
  const forecast = predicted ? { score: predicted.score, grade: predicted.grade, gpa: predicted.gpa } : null;
  function plan(score: number): GoalPlan {
    const result = evaluate(score);
    if (!result) throw new Error("Невозможно составить план без недельного сценария.");
    const scores = fillAssessments(book, score);
    return {
      assessments: {
        rk1: { source: book.rk1 === null ? "recommended" : "saved", score: scores.rk1 },
        rk2: { source: book.rk2 === null ? "recommended" : "saved", score: scores.rk2 },
        exam: { source: book.exam === null ? "recommended" : "saved", score: scores.exam },
      },
      commonRequiredScore: pending ? score : null,
      outcome: result,
    };
  }
  return { scenario, actual, bestPossible, forecast, evaluate, pending, plan };
}

export function calculateSubjectGoal({ targetGpa, gradebook, futureWeeklyScore }: SubjectGoalInput): SubjectGoalResult {
  const requiredFinalScore = minimumScoreForGoal(targetGpa);
  const subject = prepareSubject(gradebook, futureWeeklyScore);
  const scenarioMaximum = subject.evaluate(100);
  let status: StudyGoalStatus, plan: GoalPlan | null = null;
  if (subject.actual !== null) status = subject.actual.gpa >= targetGpa ? "achieved" : "unreachable";
  else if (subject.bestPossible.gpa < targetGpa) status = "unreachable";
  else if (scenarioMaximum === null) status = "insufficient_data";
  else {
    const score = firstSufficientScore((candidate) => subject.evaluate(candidate)!.gpa >= targetGpa);
    status = score === null ? "needs_weekly_improvement" : "reachable";
    if (score !== null) plan = subject.plan(score);
  }
  return { basis: STUDY_GOAL_BASIS, targetGpa, requiredFinalScore, status, actual: subject.actual,
    forecast: subject.forecast, bestPossible: subject.bestPossible, scenarioMaximum, scenario: subject.scenario, plan };
}

type WeightedOutcome = { points: bigint; credits: number; gpa: number };

function weightedOutcomes(subjects: readonly SemesterGoalSubject[], outcomes: readonly (GoalOutcome | null)[]): WeightedOutcome | null {
  if (subjects.length === 0 || outcomes.some((result) => result === null)) return null;
  const credits = subjects.reduce((sum, subject) => sum + subject.credits, 0);
  const points = subjects.reduce((sum, subject, index) => sum + BigInt(Math.round(outcomes[index]!.gpa * 100)) * BigInt(subject.credits), BigInt(0));
  return { points, credits, gpa: Number(points) / (credits * 100) };
}

function meetsGoal(result: WeightedOutcome, targetGpa: number) {
  return result.points >= BigInt(Math.round(targetGpa * 100)) * BigInt(result.credits);
}

export function calculateSemesterGoal({ targetGpa, subjects }: SemesterGoalInput): SemesterGoalResult {
  validateTarget(targetGpa);
  if (!Array.isArray(subjects)) throw new RangeError("Передайте список предметов семестра.");
  const entries = Array.from<SemesterGoalSubject>(subjects);
  if (entries.some((subject) => !subject) || new Set(entries.map((subject) => subject.id)).size !== entries.length ||
    entries.some((subject) => typeof subject.id !== "string" || !subject.id.trim() || !Number.isSafeInteger(subject.credits) || subject.credits < 1 ||
      (subject.kind !== "weekly" && subject.kind !== "completed") ||
      (subject.kind === "completed" && !Object.hasOwn(gradePoints, subject.grade))) ||
    !Number.isSafeInteger(entries.reduce((sum, subject) => sum + subject.credits, 0) * 400)) {
    throw new RangeError("Проверьте уникальные предметы семестра, их сохранённые кредиты и оценки.");
  }
  const prepared = entries.map((subject) => subject.kind === "weekly" ? prepareSubject(subject.gradebook, subject.futureWeeklyScore) : null);
  const fixed = (index: number): GoalOutcome => {
    const subject = entries[index];
    if (subject.kind !== "completed") throw new Error("Ожидался завершённый предмет.");
    return { score: null, grade: subject.grade, gpa: gradePoints[subject.grade] };
  };
  const read = (kind: "actual" | "forecast" | "bestPossible") => weightedOutcomes(subjects, prepared.map((subject, index) => subject === null ? fixed(index) : subject[kind]));
  const evaluate = (score: number) => weightedOutcomes(subjects, prepared.map((subject, index) => subject === null ? fixed(index) : subject.evaluate(score)));
  const actual = read("actual"), forecast = read("forecast"), bestPossible = read("bestPossible"), maximum = evaluate(100);
  const unavailableSubjectIds = subjects.filter((_, index) => prepared[index]?.scenario.basis === "unavailable").map((subject) => subject.id);
  let status: StudyGoalStatus, plan: SemesterGoalResult["plan"] = null;
  if (subjects.length === 0) status = "insufficient_data";
  else if (actual !== null) status = meetsGoal(actual, targetGpa) ? "achieved" : "unreachable";
  else if (bestPossible !== null && !meetsGoal(bestPossible, targetGpa)) status = "unreachable";
  else if (maximum === null) status = "insufficient_data";
  else {
    const score = firstSufficientScore((candidate) => meetsGoal(evaluate(candidate)!, targetGpa));
    status = score === null ? "needs_weekly_improvement" : "reachable";
    if (score !== null) plan = {
      commonRequiredScore: prepared.some((subject) => subject?.pending) ? score : null,
      gpa: evaluate(score)!.gpa,
      subjects: subjects.map((subject, index) => {
        const item = prepared[index];
        return { subjectId: subject.id, outcome: item === null ? fixed(index) : item.evaluate(score)!, plan: item === null ? null : item.plan(score) };
      }),
    };
  }
  return { basis: STUDY_GOAL_BASIS, targetGpa, status, totalCredits: subjects.reduce((sum, subject) => sum + subject.credits, 0),
    subjectCount: subjects.length, actualGpa: actual?.gpa ?? null, forecastGpa: forecast?.gpa ?? null,
    bestPossibleGpa: bestPossible?.gpa ?? null, scenarioMaximumGpa: maximum?.gpa ?? null, unavailableSubjectIds, plan };
}
