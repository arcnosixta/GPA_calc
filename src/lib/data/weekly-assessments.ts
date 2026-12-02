import { gradeFromScore, gradeOptions, gradePoints, isAssessmentScore } from "@/components/student/integration-adapter";
import { isValidWeeklyRows, type WeeklyRow } from "@/lib/weekly-grading";
import type { Grade } from "@/lib/types";
import type { Database } from "@/lib/database.types";
import { invalid, SessionExpiredError } from "./errors";
import { requireUser } from "./profile";

export type WeeklyAssessmentInput = { weeks: WeeklyRow[]; rk1: number | null; rk2: number | null; exam: number | null };
export type WeeklyGradebook = WeeklyAssessmentInput & {
  enabled: boolean; final_score: number | null; grade: Grade | null; grade_points: number | null;
  half1: number | null; half2: number | null;
};

function score(value: unknown): value is number | null { return value === null || isAssessmentScore(value); }

function parseGradebook(value: unknown): WeeklyGradebook {
  if (value === null || typeof value !== "object") throw new Error("Invalid weekly gradebook");
  const book = value as Partial<WeeklyGradebook>;
  if (typeof book.enabled !== "boolean" || !isValidWeeklyRows(book.weeks) || !score(book.rk1) || !score(book.rk2) || !score(book.exam) ||
      !score(book.half1) || !score(book.half2) || !score(book.final_score) || (book.final_score !== null && !Number.isInteger(book.final_score)) ||
      !(book.grade === null || gradeOptions.some((grade) => grade === book.grade)) ||
      !(book.grade_points === null || (typeof book.grade_points === "number" && Number.isFinite(book.grade_points)))) {
    throw new Error("Invalid weekly gradebook");
  }
  const grade = book.grade ?? null;
  if (grade !== gradeFromScore(book.final_score ?? NaN) || book.grade_points !== (grade === null ? null : gradePoints[grade])) {
    throw new Error("Inconsistent weekly result");
  }
  return {
    enabled: book.enabled, weeks: book.weeks.map((week) => ({ week_number: week.week_number, lecture: week.lecture, practice: week.practice, srsp: week.srsp })),
    rk1: book.rk1, rk2: book.rk2, exam: book.exam,
    final_score: book.final_score, grade, grade_points: book.grade_points,
    half1: book.half1, half2: book.half2,
  };
}

async function sameAccount(expectedId: string) {
  const { user } = await requireUser();
  if (user.id !== expectedId) throw new SessionExpiredError();
}

function requestFailed(error: { status?: number; code?: string }): never {
  if (error.status === 401 || error.code === "PGRST301") throw new SessionExpiredError();
  throw error;
}

export async function readWeeklyAssessment(id: string, signal?: AbortSignal): Promise<WeeklyGradebook> {
  const { client, user } = await requireUser();
  signal?.throwIfAborted();
  let request = client.rpc("weekly_gradebook_get", { p_student_subject_id: id });
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) requestFailed(result.error);
  const book = parseGradebook(result.data);
  await sameAccount(user.id);
  signal?.throwIfAborted();
  return book;
}

export async function saveWeeklyAssessment(id: string, input: WeeklyAssessmentInput, signal?: AbortSignal): Promise<WeeklyGradebook> {
  if (!isValidWeeklyRows(input.weeks) || ![input.rk1, input.rk2, input.exam].every(score)) {
    invalid("Проверьте 14 недель и отдельные баллы РК1, РК2 и сессии. Допустимы числа от 0 до 100 или пустые поля.");
  }
  const { client, user } = await requireUser();
  signal?.throwIfAborted();
  const payload = {
    p_student_subject_id: id,
    p_weeks: input.weeks.map((week) => ({ week_number: week.week_number, lecture: week.lecture, practice: week.practice, srsp: week.srsp })),
    p_rk1: input.rk1, p_rk2: input.rk2, p_exam: input.exam,
  };
  // Postgres accepts NULL numeric arguments; generated RPC Args omit that nullability.
  // Input is validated above. Keep explicit nulls so clearing a saved score reaches SQL.
  let request = client.rpc("weekly_gradebook_save", payload as Database["public"]["Functions"]["weekly_gradebook_save"]["Args"]);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) requestFailed(result.error);
  const book = parseGradebook(result.data);
  if (!book.enabled) throw new Error("Weekly save was not confirmed");
  await sameAccount(user.id);
  signal?.throwIfAborted();
  return book;
}
