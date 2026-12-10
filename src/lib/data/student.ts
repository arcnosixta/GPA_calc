import type { Insert, LetterGrade } from "@/lib/database";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { assessmentComponentKeys, isAssessmentScore, type SubjectAssessment } from "@/components/student/integration-adapter";
import { invalid, SessionExpiredError } from "./errors";
import { requireUser } from "./profile";
import {
  calendarTerm, calendarTermColumns, legacyCalendarTerm, legacyCalendarTermColumns, missingCalendarPeriods, type CalendarDatabase,
} from "./calendar-periods";

export type GroupPlanSync = {
  academic_year: string;
  group_id: string | null;
  semesters: number[];
  added_count: number;
  pending_count: number;
};

function groupPlanSync(value: unknown): GroupPlanSync {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid group plan response");
  const result = value as Record<string, unknown>;
  if (typeof result.academic_year !== "string" || !/^\d{4}-\d{4}$/.test(result.academic_year) || Number(result.academic_year.slice(5)) !== Number(result.academic_year.slice(0, 4)) + 1 ||
    !(result.group_id === null || typeof result.group_id === "string") ||
    !Array.isArray(result.semesters) || !result.semesters.every((item) => Number.isInteger(item) && item >= 1 && item <= 8) ||
    !Number.isInteger(result.added_count) || (result.added_count as number) < 0 ||
    !Number.isInteger(result.pending_count) || (result.pending_count as number) < 0) throw new Error("Invalid group plan response");
  return result as GroupPlanSync;
}

export async function readStudyData() {
  const { client, user } = await requireUser();
  const synced = await client.rpc("sync_group_plan");
  if (synced.error) throw synced.error;
  const groupSync = groupPlanSync(synced.data);
  const [results, forecasts, subjects, semesters, plans] = await Promise.all([
    client.from("student_results").select("*").eq("student_id", user.id).order("academic_year").order("semester"),
    client.from("grade_forecasts").select("*"),
    client.from("subjects").select("*").is("archived_at", null).order("title"),
    client.from("semesters").select("*").eq("is_active", true).order("number"),
    client.from("study_plan_items").select("*"),
  ]);
  if (results.error) throw results.error;
  if (forecasts.error) throw forecasts.error;
  if (subjects.error) throw subjects.error;
  if (semesters.error) throw semesters.error;
  if (plans.error) throw plans.error;
  const current = await requireUser();
  if (current.user.id !== user.id) throw new SessionExpiredError();
  return { results: results.data, forecasts: forecasts.data, subjects: subjects.data, semesters: semesters.data, plans: plans.data, groupSync };
}
export type StudyData = Omit<Awaited<ReturnType<typeof readStudyData>>, "groupSync"> & { groupSync: GroupPlanSync | null };
export type StudentResult = StudyData["results"][number];

export function validateYear(year: string) {
  if (!/^\d{4}-\d{4}$/.test(year) || Number(year.slice(5)) !== Number(year.slice(0, 4)) + 1) invalid("Учебный год указывается как 2026-2027.");
}

export async function addSubject(subject_id: string, academic_year: string, semester: number) {
  validateYear(academic_year);
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) invalid("Выберите семестр.");
  const { client, user } = await requireUser();
  // Generated types cannot describe BEFORE INSERT defaults. These three fields
  // are the complete insert grant; the trigger supplies owner and snapshots.
  const payload = { subject_id, academic_year, semester } as Insert<"student_subjects">;
  const result = await client.from("student_subjects").insert(payload).select("*").single();
  if (!result.error) return result.data;
  if (result.error.code !== "23505") throw result.error;
  const existing = await client.from("student_subjects").select("*").eq("student_id", user.id)
    .eq("subject_id", subject_id).eq("academic_year", academic_year).eq("semester", semester).single();
  if (existing.error) throw existing.error;
  return existing.data;
}

export type AssessmentInput = Pick<SubjectAssessment, "exam"> & Partial<Omit<SubjectAssessment, "exam">>;

export async function saveAssessment(id: string, scores: AssessmentInput) {
  const payload: Partial<SubjectAssessment> = {};
  for (const key of ["rk1", "rk2", "exam", ...assessmentComponentKeys] as const) {
    if (!Object.hasOwn(scores, key)) continue;
    const value = scores[key];
    if (value !== null && !isAssessmentScore(value)) invalid("Баллы должны быть от 0 до 100 или пустыми.");
    payload[key] = value;
  }
  const { client, user } = await requireUser();
  const inserted = await client.from("assessments").insert({ student_subject_id: id, ...payload });
  if (inserted.error) {
    if (inserted.error.code !== "23505") throw inserted.error;
    // Upsert would also UPDATE the primary key, which the column grants forbid.
    const updated = await client.from("assessments").update(payload).eq("student_subject_id", id).select("student_subject_id").single();
    if (updated.error) throw updated.error;
  }
  const result = await client.from("student_results").select("*").eq("id", id).eq("student_id", user.id).single();
  if (result.error) throw result.error;
  return result.data;
}

export async function saveForecast(id: string, grade: LetterGrade | null) {
  const { client } = await requireUser();
  if (grade === null) {
    const deleted = await client.from("grade_forecasts").delete().eq("student_subject_id", id);
    if (deleted.error) throw deleted.error;
    return null;
  }
  const inserted = await client.from("grade_forecasts").insert({ student_subject_id: id, grade }).select("*").single();
  if (!inserted.error) return inserted.data;
  if (inserted.error.code !== "23505") throw inserted.error;
  const updated = await client.from("grade_forecasts").update({ grade }).eq("student_subject_id", id).select("*").single();
  if (updated.error) throw updated.error;
  return updated.data;
}

export async function readCalendars(universityId: string, academicYear: string) {
  validateYear(academicYear);
  const client = createBrowserSupabaseClient() as SupabaseClient<CalendarDatabase>;
  const calendars = await client.from("academic_calendars").select("*").eq("university_id", universityId).eq("academic_year", academicYear).in("status", ["official", "local"]);
  if (calendars.error) throw calendars.error;
  if (!calendars.data.length) return { calendars: [], terms: [], sources: [] };
  const calendarIds = calendars.data.map((item) => item.id);
  const [terms, sources] = await Promise.all([
    client.from("calendar_terms").select(calendarTermColumns).in("calendar_id", calendarIds),
    client.from("academic_sources").select("*").eq("university_id", universityId).eq("academic_year", academicYear),
  ]);
  if (sources.error) throw sources.error;
  if (!terms.error) return { calendars: calendars.data, terms: terms.data.map(calendarTerm), sources: sources.data };
  if (!missingCalendarPeriods(terms.error)) throw terms.error;
  const legacy = await client.from("calendar_terms").select(legacyCalendarTermColumns).in("calendar_id", calendarIds);
  if (legacy.error) throw legacy.error;
  return { calendars: calendars.data, terms: legacy.data.map(legacyCalendarTerm), sources: sources.data };
}
