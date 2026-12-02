import type { Grade, Subject } from "@/lib/types";

export const gradeScaleSource = "https://www.gov.kz/org/control/documents/details/39111?lang=ru";

// Общая шкала из приложения 1 к типовым правилам деятельности ОВПО.
const gradeScale: Record<Grade, { minimum: number; points: number }> = {
  A: { minimum: 95, points: 4 },
  "A−": { minimum: 90, points: 3.67 },
  "B+": { minimum: 85, points: 3.33 },
  B: { minimum: 80, points: 3 },
  "B−": { minimum: 75, points: 2.67 },
  "C+": { minimum: 70, points: 2.33 },
  C: { minimum: 65, points: 2 },
  "C−": { minimum: 60, points: 1.67 },
  "D+": { minimum: 55, points: 1.33 },
  D: { minimum: 50, points: 1 },
  FX: { minimum: 25, points: 0.5 },
  F: { minimum: 0, points: 0 },
};

export const gradeOptions = Object.keys(gradeScale) as Grade[];
export const gradePoints = Object.fromEntries(gradeOptions.map((grade) => [grade, gradeScale[grade].points])) as Record<Grade, number>;

export function isAssessmentScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function gradeFromScore(score: number): Grade | null {
  if (!isAssessmentScore(score) || !Number.isInteger(score)) return null;
  return gradeOptions.find((grade) => score >= gradeScale[grade].minimum) ?? null;
}

export const assessmentWeights = { rk1: 30, rk2: 30, exam: 40 } as const;
export const assessmentComponentKeys = ["practice_rk1", "srsp_rk1", "practice_rk2", "srsp_rk2"] as const;
export type AssessmentComponents = Partial<Record<typeof assessmentComponentKeys[number], number | null>>;
export type SubjectAssessment = { rk1: number | null; rk2: number | null; exam: number | null } & AssessmentComponents;

function decimalScoreParts(score: number) {
  const [mantissa, exponent = "0"] = String(score).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { units: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
}

export function sameAssessmentScores(scores: SubjectAssessment, previous?: SubjectAssessment) {
  return (["rk1", "rk2", "exam", ...assessmentComponentKeys] as const)
    .every((key) => (scores[key] ?? null) === (previous?.[key] ?? null));
}

function effectiveRk(legacy: number | null, practice: number | null | undefined, srsp: number | null | undefined) {
  if (practice == null && srsp == null) return isAssessmentScore(legacy) ? legacy : null;
  return isAssessmentScore(practice) && isAssessmentScore(srsp) ? (practice + srsp) / 2 : null;
}

export function effectiveAssessmentRk(assessment: SubjectAssessment) {
  return {
    rk1: effectiveRk(assessment.rk1, assessment.practice_rk1, assessment.srsp_rk1),
    rk2: effectiveRk(assessment.rk2, assessment.practice_rk2, assessment.srsp_rk2),
  };
}

export function calculateAssessmentResult(assessment?: SubjectAssessment) {
  if (!assessment) return null;
  const { rk1, rk2 } = effectiveAssessmentRk(assessment);
  if (rk1 === null || rk2 === null || !isAssessmentScore(assessment.exam)) return null;

  // Split each complete RK pair into 15% terms. Averaging with binary floats
  // before decimal conversion would lose the exact PostgreSQL numeric result.
  const firstRk: [number, number][] = assessment.practice_rk1 == null && assessment.srsp_rk1 == null
    ? [[rk1, assessmentWeights.rk1]] : [[assessment.practice_rk1!, 15], [assessment.srsp_rk1!, 15]];
  const secondRk: [number, number][] = assessment.practice_rk2 == null && assessment.srsp_rk2 == null
    ? [[rk2, assessmentWeights.rk2]] : [[assessment.practice_rk2!, 15], [assessment.srsp_rk2!, 15]];
  const terms = [...firstRk, ...secondRk, [assessment.exam, assessmentWeights.exam]]
    .map(([value, weight]) => ({ ...decimalScoreParts(value), weight }));
  const places = Math.max(...terms.map((term) => term.places));
  const ten = BigInt(10);
  const unitsPerPoint = ten ** BigInt(places);
  const total = terms.reduce((sum, term) =>
    sum + term.units * ten ** BigInt(places - term.places) * BigInt(term.weight), BigInt(0));
  const score = Number((total + BigInt(50) * unitsPerPoint) / (BigInt(100) * unitsPerPoint));
  const grade = gradeFromScore(score);
  return grade === null ? null : { score, grade };
}

export function earnsCredits(grade: Grade | null) {
  return grade !== null && gradePoints[grade] >= gradePoints.D;
}

export function calculateGpa(subjects: readonly { credits: number; grade: Grade | null }[]): number | null {
  let credits = 0;
  let points = 0;
  for (const subject of subjects) {
    if (subject.grade === null) continue;
    credits += subject.credits;
    points += subject.credits * gradePoints[subject.grade];
  }
  return credits ? points / credits : null;
}

export type GpaHistoryPoint = {
  semester: number;
  semesterGpa: number | null;
  cumulativeGpa: number | null;
};

export function calculateGpaHistory(subjects: readonly Pick<Subject, "semester" | "credits" | "grade">[]): GpaHistoryPoint[] {
  const semesters = [...new Set(subjects.map(({ semester }) => semester))].sort((a, b) => a - b);
  return semesters.map((semester) => ({
    semester,
    semesterGpa: calculateGpa(subjects.filter((subject) => subject.semester === semester)),
    cumulativeGpa: calculateGpa(subjects.filter((subject) => subject.semester <= semester)),
  }));
}
