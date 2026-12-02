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

export async function readWeeklyProgress(subjectIds: string[]) {
  const { client, user } = await requireUser();
  if (!subjectIds.length) return { books: [], weeks: [] };
  const [books, weeks] = await Promise.all([
    readAll((start, end) => client.from("weekly_gradebooks").select("*").in("student_subject_id", subjectIds).order("student_subject_id").range(start, end)),
    readAll((start, end) => client.from("weekly_assessments").select("*").in("student_subject_id", subjectIds).order("student_subject_id").order("week_number").range(start, end)),
  ]);
  const current = await requireUser();
  if (current.user.id !== user.id) throw new SessionExpiredError();
  return { books, weeks };
}
