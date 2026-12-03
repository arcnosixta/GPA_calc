import { gradeFromScore, gradePoints, isAssessmentScore } from "@/components/student/integration-adapter";
import type { Grade } from "./types";

export const weeklyCategories = ["lecture", "practice", "srsp"] as const;
export const WEEK_COUNT = 15;
export const FIRST_PERIOD_WEEKS = 7;
export const SECOND_PERIOD_WEEKS = 8;
export type WeeklyCategory = typeof weeklyCategories[number];
export type WeeklyRow = { week_number: number; lecture: number | null; practice: number | null; srsp: number | null };
export type ScoreSummary = { average: number | null; score: number | null; grade: Grade | null; grade_points: number | null };
export type WeeklySummary = ScoreSummary & { week_number: number };
type Term = { value: number | null; weight: number };

export function createEmptyWeeks(): WeeklyRow[] {
  return Array.from({ length: WEEK_COUNT }, (_, index) => ({ week_number: index + 1, lecture: null, practice: null, srsp: null }));
}

export function isValidWeeklyRows(value: unknown): value is WeeklyRow[] {
  if (!Array.isArray(value) || value.length !== WEEK_COUNT) return false;
  const valid = value.every((row: unknown): row is WeeklyRow => {
    if (row === null || typeof row !== "object") return false;
    const item = row as Partial<WeeklyRow>;
    return Number.isInteger(item.week_number) && Number(item.week_number) >= 1 && Number(item.week_number) <= WEEK_COUNT &&
      weeklyCategories.every((key) => item[key] === null || isAssessmentScore(item[key]));
  });
  return valid && new Set(value.map((row: WeeklyRow) => row.week_number)).size === WEEK_COUNT;
}

function decimalParts(value: number) {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { units: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
}

function summarize(terms: readonly Term[], divisor: number): ScoreSummary {
  const known = terms.map(({ value, weight }) => isAssessmentScore(value) ? { ...decimalParts(value), value, weight } : null);
  if (known.some((term) => term === null)) return { average: null, score: null, grade: null, grade_points: null };
  const complete = known.filter((term) => term !== null);
  const places = Math.max(0, ...complete.map((term) => term.places));
  const numerator = complete.reduce((sum, term) => sum + term.units * BigInt(10) ** BigInt(places - term.places) * BigInt(term.weight), BigInt(0));
  const denominator = BigInt(divisor) * BigInt(10) ** BigInt(places);
  // Nonnegative decimal rational, rounded once, with exact half-up behavior.
  const score = Number((numerator * BigInt(2) + denominator) / (denominator * BigInt(2)));
  const grade = gradeFromScore(score);
  return {
    average: complete.reduce((sum, term) => sum + term.value * term.weight, 0) / divisor,
    score, grade, grade_points: grade === null ? null : gradePoints[grade],
  };
}

function values(rows: readonly WeeklyRow[]): Term[] {
  return rows.flatMap((row) => weeklyCategories.map((key) => ({ value: row[key], weight: 1 })));
}

function period(rows: readonly WeeklyRow[], rk: number | null) {
  const marks = rows.length * 3;
  return {
    lecture: summarize(rows.map((row) => ({ value: row.lecture, weight: 1 })), rows.length),
    practice: summarize(rows.map((row) => ({ value: row.practice, weight: 1 })), rows.length),
    srsp: summarize(rows.map((row) => ({ value: row.srsp, weight: 1 })), rows.length),
    overall: summarize(values(rows), marks),
    half: summarize([...values(rows), { value: rk, weight: marks }], marks * 2),
  };
}

export function calculateWeeklyAssessment(weeks: readonly WeeklyRow[], rk1: number | null, rk2: number | null, exam: number | null) {
  const structureValid = weeks.length <= WEEK_COUNT && new Set(weeks.map((row) => row.week_number)).size === weeks.length &&
    weeks.every((row) => Number.isInteger(row.week_number) && row.week_number >= 1 && row.week_number <= WEEK_COUNT);
  const rows = createEmptyWeeks().map((empty) => structureValid ? weeks.find((row) => row.week_number === empty.week_number) ?? empty : empty);
  const firstRows = rows.slice(0, FIRST_PERIOD_WEEKS);
  const secondRows = rows.slice(FIRST_PERIOD_WEEKS);
  const period1 = period(firstRows, rk1);
  const period2 = period(secondRows, rk2);
  // Different week counts still contribute exactly 15% of the final each;
  // independent RK1/RK2 contribute 15% each and the session contributes 40%.
  const final = summarize([
    ...values(firstRows).map((term) => ({ ...term, weight: 8 })),
    ...values(secondRows).map((term) => ({ ...term, weight: 7 })),
    { value: rk1, weight: 168 }, { value: rk2, weight: 168 }, { value: exam, weight: 448 },
  ], 1120);
  return {
    final_score: final.score, grade: final.grade, grade_points: final.grade_points,
    half1: period1.half.average, half2: period2.half.average, period1, period2,
    weekly: rows.map((row): WeeklySummary => ({ week_number: row.week_number, ...summarize(values([row]), 3) })),
    standalone: {
      rk1: summarize([{ value: rk1, weight: 1 }], 1),
      rk2: summarize([{ value: rk2, weight: 1 }], 1),
      exam: summarize([{ value: exam, weight: 1 }], 1),
    },
  };
}

export function summarizeCompleteWeeks(weeks: readonly WeeklyRow[]): ScoreSummary {
  const complete = weeks.filter((row) => weeklyCategories.every((key) => isAssessmentScore(row[key])));
  return complete.length ? summarize(values(complete), complete.length * 3) : { average: null, score: null, grade: null, grade_points: null };
}
