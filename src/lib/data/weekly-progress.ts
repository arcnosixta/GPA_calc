import { SessionExpiredError } from "./errors";
import { requireUser } from "./profile";

async function readAll<T>(page: (start: number, end: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const rows: T[] = [];
  for (let start = 0; ; start += 200) {
    const result = await page(start, start + 199);
    if (result.error) throw result.error;
    if (!result.data) throw new Error("Weekly progress unavailable");
    rows.push(...result.data);
    if (result.data.length < 200) return rows;
  }
}

export async function readWeeklyProgress(subjectIds: string[], expectedUserId?: string) {
  const { client, user } = await requireUser();
  if (expectedUserId !== undefined && user.id !== expectedUserId) throw new SessionExpiredError();
  if (!subjectIds.length) return { books: [], weeks: [] };
  const unique = [...new Set(subjectIds)];
  const batches = await Promise.all(Array.from({ length: Math.ceil(unique.length / 100) }, (_, batch) => {
    const ids = unique.slice(batch * 100, (batch + 1) * 100);
    return Promise.all([
      readAll((start, end) => client.from("weekly_gradebooks").select("*").in("student_subject_id", ids).order("student_subject_id").range(start, end)),
      readAll((start, end) => client.from("weekly_assessments").select("*").in("student_subject_id", ids).order("student_subject_id").order("week_number").range(start, end)),
    ]);
  }));
  const books = batches.flatMap(([items]) => items);
  const weeks = batches.flatMap(([, items]) => items);
  const current = await requireUser();
  if (current.user.id !== user.id) throw new SessionExpiredError();
  return { books, weeks };
}
