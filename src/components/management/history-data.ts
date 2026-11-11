import type { Grade } from "@/lib/types";
import { gradePoints } from "../student/integration-adapter";

type HistoryRecord = {
  id: string;
  groupId: string;
  year: string;
  semester: number;
  code: string;
  title: string;
  credits: number;
  grade: Grade | null;
};

// Снимки учебных записей. Каталог не является источником старых оценок и кредитов.
// Это вымышленные примеры для выбранной группы, а не записи других пользователей.
export type HistorySort = "credits-asc" | "credits-desc" | "grade-asc" | "grade-desc";

export type HistoryQuery = {
  year?: string;
  semester?: number;
  credits?: number;
  grade?: Grade | null;
  sort?: HistorySort;
};

export function selectHistoryRecords(records: readonly HistoryRecord[], query: HistoryQuery) {
  const visible = records.filter((record) =>
    (query.year === undefined || record.year === query.year) &&
    (query.semester === undefined || record.semester === query.semester) &&
    (query.credits === undefined || record.credits === query.credits) &&
    (query.grade === undefined || record.grade === query.grade),
  );

  if (!query.sort) return visible;

  const direction = query.sort.endsWith("-asc") ? 1 : -1;
  if (query.sort.startsWith("credits-")) {
    return visible.sort((a, b) => (a.credits - b.credits) * direction);
  }
  return visible.sort((a, b) => {
    if (a.grade === null || b.grade === null) return Number(a.grade === null) - Number(b.grade === null);
    return (gradePoints[a.grade] - gradePoints[b.grade]) * direction;
  });
}
