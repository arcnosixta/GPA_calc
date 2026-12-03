import { calculateWeeklyAssessment, FIRST_PERIOD_WEEKS, WEEK_COUNT, type WeeklyRow } from "./weekly-grading";

export type ProgressSubject = { id: string; semester: number; credits: number | null };
export type ProgressBook = { student_subject_id: string; rk1: number | null; rk2: number | null; exam: number | null };
export type ProgressWeek = WeeklyRow & { student_subject_id: string };
export type WeeklyProgressPoint = { label: string; gpa: number | null; subjects: number; credits: number };

export function calculateWeeklyProgress(subjects: readonly ProgressSubject[], books: readonly ProgressBook[], weeks: readonly ProgressWeek[], semester: number): WeeklyProgressPoint[] {
  const entries = subjects.filter((subject) => subject.semester === semester && subject.credits !== null && subject.credits > 0).flatMap((subject) => {
    const book = books.find((item) => item.student_subject_id === subject.id);
    if (!book) return [];
    return [{ credits: subject.credits!, result: calculateWeeklyAssessment(weeks.filter((item) => item.student_subject_id === subject.id), book.rk1, book.rk2, book.exam) }];
  });
  const slots = Array.from({ length: WEEK_COUNT }, (_, index) => ({ label: `Неделя ${index + 1}`, key: index }));
  const order = [...slots.slice(0, FIRST_PERIOD_WEEKS), { label: "РК1", key: WEEK_COUNT }, ...slots.slice(FIRST_PERIOD_WEEKS), { label: "РК2", key: WEEK_COUNT + 1 }, { label: "Сессия", key: WEEK_COUNT + 2 }];
  return order.map(({ label, key }) => {
    let credits = 0, points = 0, count = 0;
    for (const entry of entries) {
      const value = key < WEEK_COUNT ? entry.result.weekly[key]?.grade_points : key === WEEK_COUNT ? entry.result.standalone.rk1.grade_points : key === WEEK_COUNT + 1 ? entry.result.standalone.rk2.grade_points : entry.result.standalone.exam.grade_points;
      if (value == null) continue;
      credits += entry.credits; points += value * entry.credits; count++;
    }
    return { label, gpa: credits > 0 ? points / credits : null, subjects: count, credits };
  });
}
