import type { StudyGoalScope } from "@/lib/data/study-goal-contract";
import type { LearningSubject } from "@/lib/learning-analytics";
import { isValidGoalGpa, type SemesterGoalSubject, type StudyGoalStatus } from "@/lib/study-goals";
import { createEmptyWeeks } from "@/lib/weekly-grading";
import type { ProgressBook, ProgressWeek } from "@/lib/weekly-progress";

export function parseGoalInput(text: string): number | null {
  const normalized = text.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const value = Number(normalized);
  return isValidGoalGpa(value) ? value : null;
}

export function parseWeeklyScenario(text: string): number | null | undefined {
  const normalized = text.trim().replace(",", ".");
  if (!normalized) return undefined;
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export function goalScopeKey(scope: StudyGoalScope): string {
  return JSON.stringify(scope.kind === "subject" ? [scope.kind, scope.studentSubjectId] : [scope.kind, scope.academicYearId, scope.semester]);
}

export function goalSubjects(subjects: readonly LearningSubject[], books: readonly ProgressBook[], weeks: readonly ProgressWeek[]): SemesterGoalSubject[] {
  return subjects.map((subject) => {
    if (subject.grade !== null) return { id: subject.id, credits: subject.credits, kind: "completed", grade: subject.grade };
    const book = books.find((item) => item.student_subject_id === subject.id);
    return { id: subject.id, credits: subject.credits, kind: "weekly", gradebook: {
      weeks: createEmptyWeeks().map((empty) => {
        const row = weeks.find((item) => item.student_subject_id === subject.id && item.week_number === empty.week_number);
        return row ? { week_number: row.week_number, lecture: row.lecture, practice: row.practice, srsp: row.srsp } : empty;
      }),
      rk1: book?.rk1 ?? null, rk2: book?.rk2 ?? null, exam: book?.exam ?? null,
    } };
  });
}

export const goalStatusText: Record<StudyGoalStatus, { title: string; description: string }> = {
  achieved: { title: "Цель достигнута", description: "Все результаты завершены. Фактический GPA уже обеспечивает цель." },
  reachable: { title: "Цель достижима при указанном сценарии", description: "План работает при показанных недельных результатах. Это условие, а не гарантия будущей оценки." },
  needs_weekly_improvement: { title: "Нужно улучшить будущие недели", description: "При текущем недельном сценарии даже 100 на оставшихся РК и сессии недостаточно. Улучшение ещё неизвестных недель может сделать цель достижимой." },
  unreachable: { title: "Цель недостижима", description: "Даже 100 во всех неизвестных полях не позволяют достичь цели. Сохранённые результаты остаются неизменными." },
  insufficient_data: { title: "Недостаточно данных", description: "Заполните недельные баллы незавершённых предметов. Отсутствующие результаты не считаются нулями." },
};
