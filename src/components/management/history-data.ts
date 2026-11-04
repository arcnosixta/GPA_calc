import type { Grade } from "@/lib/types";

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
