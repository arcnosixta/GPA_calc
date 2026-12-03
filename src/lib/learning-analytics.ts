import type { Grade } from "./types";
import { gradePoints, isAssessmentScore } from "@/components/student/integration-adapter";
import { calculateWeeklyAssessment, createEmptyWeeks, summarizeCompleteWeeks, weeklyCategories, FIRST_PERIOD_WEEKS, WEEK_COUNT, type WeeklyRow } from "./weekly-grading";
import type { ProgressBook, ProgressWeek } from "./weekly-progress";

export type LearningSubject = { id: string; title: string; semester: number; credits: number; grade: Grade | null };
export type SubjectLearning = ReturnType<typeof analyzeSubject>;
const clamp = (value: number) => Math.min(100, Math.max(0, value));
const categoryLabels = { lecture: "лекциям", practice: "практике", srsp: "СРСП" };

export function forecastSubject(weeks: readonly WeeklyRow[], rk1: number | null, rk2: number | null, exam: number | null) {
  const actual = calculateWeeklyAssessment(weeks, rk1, rk2, exam);
  const observed = actual.weekly.filter((row) => row.average !== null);
  if (!observed.length) return null;
  const recent = observed.slice(-8);
  const last = recent[recent.length - 1];
  const meanX = recent.reduce((sum, row) => sum + row.week_number, 0) / recent.length;
  const meanY = recent.reduce((sum, row) => sum + row.average!, 0) / recent.length;
  const denominator = recent.reduce((sum, row) => sum + (row.week_number - meanX) ** 2, 0);
  const rawSlope = denominator ? recent.reduce((sum, row) => sum + (row.week_number - meanX) * (row.average! - meanY), 0) / denominator : 0;
  const slope = Math.max(-4, Math.min(4, rawSlope * 0.6));
  function predict(week: number) {
    if (week >= last.week_number) return clamp(last.average! + slope * Math.min(4, week - last.week_number));
    const before = [...observed].reverse().find((row) => row.week_number <= week);
    const after = observed.find((row) => row.week_number >= week);
    if (!before) return observed[0].average!;
    if (!after || after.week_number === before.week_number) return before.average!;
    return clamp(before.average! + (after.average! - before.average!) * (week - before.week_number) / (after.week_number - before.week_number));
  }
  const projectedWeeks = createEmptyWeeks().map((empty) => {
    const known = weeks.find((row) => row.week_number === empty.week_number) ?? empty;
    const projected = predict(empty.week_number);
    return { ...known, lecture: known.lecture ?? projected, practice: known.practice ?? projected, srsp: known.srsp ?? projected };
  });
  const assumptions = {
    rk1: rk1 ?? predict(FIRST_PERIOD_WEEKS),
    rk2: rk2 ?? predict(WEEK_COUNT),
    exam: exam ?? predict(WEEK_COUNT + 1),
  };
  const result = calculateWeeklyAssessment(projectedWeeks, assumptions.rk1, assumptions.rk2, assumptions.exam);
  return { score: result.final_score!, grade: result.grade!, gpa: result.grade_points!, observedWeeks: observed.length,
    confidence: observed.length < 4 ? "low" : observed.length < 8 ? "medium" : "high",
    trend: slope > 0.25 ? "rising" : slope < -0.25 ? "declining" : "stable", slope,
    projectedWeeks, assumptions } as const;
}

export function analyzeSubject(subject: LearningSubject, book: ProgressBook | undefined, inputWeeks: readonly ProgressWeek[], selectedWeek?: number) {
  const weeks = createEmptyWeeks().map((empty) => inputWeeks.find((row) => row.student_subject_id === subject.id && row.week_number === empty.week_number) ?? { ...empty, student_subject_id: subject.id });
  const result = calculateWeeklyAssessment(weeks, book?.rk1 ?? null, book?.rk2 ?? null, book?.exam ?? null);
  const complete = result.weekly.filter((week) => week.score !== null);
  const hasSecondPeriod = book?.rk1 != null || weeks.some((row) => row.week_number > FIRST_PERIOD_WEEKS && weeklyCategories.some((key) => row[key] !== null));
  const periodStart = selectedWeek === undefined ? hasSecondPeriod ? FIRST_PERIOD_WEEKS + 1 : 1 : selectedWeek > FIRST_PERIOD_WEEKS ? FIRST_PERIOD_WEEKS + 1 : 1;
  const lastObserved = weeks.filter((row) => row.week_number >= periodStart && weeklyCategories.some((key) => row[key] !== null)).at(-1)?.week_number ?? periodStart;
  const currentWeek = Math.max(periodStart, Math.min(periodStart === 1 ? FIRST_PERIOD_WEEKS : WEEK_COUNT, selectedWeek ?? lastObserved));
  const activeWeeks = weeks.filter((row) => row.week_number >= periodStart && row.week_number <= currentWeek);
  const current = summarizeCompleteWeeks(activeWeeks);
  const categoryMeans = weeklyCategories.map((category) => {
    const values = activeWeeks.map((row) => row[category]).filter(isAssessmentScore);
    return { category, average: values.length ? values.reduce((sum, mark) => sum + mark, 0) / values.length : null };
  }).filter((item): item is { category: typeof weeklyCategories[number]; average: number } => item.average !== null).sort((a, b) => a.average - b.average);
  const weakest = categoryMeans[0];
  const recommendation = !weakest ? "Заполните лекцию, практику и СРСП первой недели, чтобы увидеть рекомендации."
    : weakest.average >= 85 ? "Сохраняйте текущий темп и закрепляйте темы перед следующим РК."
    : `Уделите внимание ${categoryLabels[weakest.category]}: средний балл ${weakest.average.toFixed(1)}. ${weakest.category === "lecture" ? "Повторите темы лекций и проверьте понимание конспекта." : weakest.category === "practice" ? "Решите дополнительные практические задачи и разберите ошибки." : "Завершите самостоятельные задания и уточните требования у преподавателя."}`;
  const latest = complete.at(-1);
  return { subject, weeks, result, current, currentWeek, periodStart, completedPeriodWeeks: activeWeeks.filter((row) => weeklyCategories.every((key) => row[key] !== null)).length,
    latestWeek: latest?.week_number ?? null, latestGpa: latest?.grade_points ?? null,
    forecast: forecastSubject(weeks, book?.rk1 ?? null, book?.rk2 ?? null, book?.exam ?? null), recommendation };
}

export function aggregateLearning(items: readonly SubjectLearning[]) {
  function weighted(get: (item: SubjectLearning) => number | null) {
    let credits = 0, points = 0, count = 0;
    for (const item of items) {
      const value = get(item);
      if (value === null || item.subject.credits <= 0) continue;
      credits += item.subject.credits; points += value * item.subject.credits; count++;
    }
    return { gpa: credits ? points / credits : null, credits, subjects: count };
  }
  const latestWeek = items.reduce<number | null>((latest, item) => item.latestWeek === null ? latest : Math.max(latest ?? 0, item.latestWeek), null);
  return {
    actual: weighted((item) => item.subject.grade === null ? null : gradePoints[item.subject.grade]),
    current: weighted((item) => item.current.grade_points),
    latest: weighted((item) => latestWeek === null ? null : item.result.weekly.find((week) => week.week_number === latestWeek)?.grade_points ?? null),
    forecast: weighted((item) => item.subject.grade === null ? item.forecast?.gpa ?? null : gradePoints[item.subject.grade]),
    latestWeek, totalSubjects: items.length, totalCredits: items.reduce((sum, item) => sum + item.subject.credits, 0),
  };
}
